package com.yangxia.app.security

import android.content.SharedPreferences
import java.lang.reflect.Proxy
import java.security.ProviderException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

class SecureTokenStoreTest {
    private class Keys : CredentialKeys {
        var key: SecretKey? = null
        var creates = 0
        var fault: Exception? = null
        var readFault: Exception? = null
        override fun existing(): SecretKey? {
            readFault?.let { throw it }
            return key
        }
        override fun create(): SecretKey {
            creates++
            fault?.let { throw it }
            return SecretKeySpec(ByteArray(32) { creates.toByte() }, "AES").also { key = it }
        }
    }

    // 与 SharedPreferences 一样，commit 即使报告失败也可能已经改了内存。
    private class Memory {
        val fields = mutableMapOf<String, Any>()
        var failCommit = false
        var lastChanged = false
        val prefs = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(SharedPreferences::class.java)) { _, m, a ->
            when (m.name) {
                "getAll" -> fields.toMap()
                "contains" -> fields.containsKey(a[0])
                "edit" -> editor()
                else -> error(m.name)
            }
        } as SharedPreferences

        private fun editor(): Any {
            val changes = mutableMapOf<String, Any?>()
            return Proxy.newProxyInstance(javaClass.classLoader, arrayOf(SharedPreferences.Editor::class.java)) { editor, m, a ->
                when (m.name) {
                    "putString", "putBoolean", "remove" -> editor.also { changes[a[0] as String] = a.getOrNull(1) }
                    "commit" -> {
                        lastChanged = changes.any { (k,v) -> fields[k] != v }
                        changes.forEach { (k,v) -> if (v == null) fields.remove(k) else fields[k] = v }
                        !failCommit
                    }
                    else -> error(m.name)
                }
            }
        }
    }

    private val keys = Keys()
    private val memory = Memory()
    private val store = SecureTokenStore(keys) { memory.prefs }
    private val other = SecureTokenStore(keys) { memory.prefs }
    private val login = AuthCredentials("https://home", "secret-sample", "mobile_account", null, null, "demo",
        MobileIdentity("instance", "person"), mapOf("id" to "grant"))

    @After fun release() {
        memory.failCommit = false
        store.clearToken()
    }

    @Test fun failedGenerationHasNoSessionOrSecretAndDoesNotGuessRetryFromVendorText() {
        keys.fault = ProviderException("ROOT_OF_TRUST_ALREADY_SET -1 secret-sample")
        val failure = assertThrows(CredentialException::class.java) { store.preflight() }
        assertFalse(failure.problem.retryable)
        assertTrue(failure.problem.message.contains("尚未发送"))
        assertFalse(failure.toString().contains("secret-sample"))
        assertNull(failure.cause)
        assertNull(store.problem.value)
        assertEquals(CredentialState.Empty, store.readState())
        assertTrue(memory.fields.isEmpty())

        keys.fault = CredentialException(CredentialProblem("test", true))
        val transient = assertThrows(CredentialException::class.java) { store.prepare(login) }
        assertTrue(transient.problem.retryable)
        assertFalse(transient.message!!.contains("尚未发送"))
        assertNull(store.problem.value)
        keys.fault = null
        store.preflight()
        assertEquals(CredentialState.Empty, store.readState())
    }

    @Test fun processWidePreflightCreatesOnlyOneKeyAndPublishesNothing() {
        val start = CountDownLatch(1)
        val pool = Executors.newFixedThreadPool(2)
        try {
            val calls = listOf(store, other).map { s -> pool.submit { start.await(); s.preflight() } }
            start.countDown()
            calls.forEach { it.get() }
            assertEquals(1, keys.creates)
            assertTrue(memory.fields.isEmpty())
        } finally { pool.shutdownNow() }
    }

    @Test fun missingKeyKeepsCiphertextAndLocksEveryReaderUntilExplicitRecovery() {
        store.saveCredentials(login)
        val original = memory.fields.toMap()
        val key = keys.key
        keys.key = null
        assertTrue(store.readState() is CredentialState.Locked)
        assertTrue(store.problem.value!!.message.contains("未找到原登录密钥"))
        assertTrue(other.needsVerification())
        assertNotNull(other.problem.value)
        assertTrue(other.matchesSession(login.serverUrl, login.token))
        assertFalse(other.matchesSession("https://elsewhere", login.token))
        assertThrows(CredentialException::class.java) { other.preflight() }
        assertThrows(CredentialException::class.java) { other.saveCredentials(login.copy(token = "replacement")) }
        assertTrue(store.retryRead() is CredentialState.Locked)
        assertEquals(1, keys.creates)
        assertEquals(original, memory.fields)
        keys.key = key
        assertNull(other.loadCredentials())
        other.beginAccessChange()
        assertEquals(CredentialState.Ready(login, true), store.retryRead())
        assertNull(other.problem.value)
        assertTrue(other.needsVerification())
    }

    @Test fun providerFailureLocksWithoutDisclosingTheErrorOrMutatingTheOriginal() {
        store.saveCredentials(login)
        val original = memory.fields.toMap()
        keys.readFault = ProviderException("secret-sample")
        assertFalse(other.needsVerification()) // 查询切换标记无需额外解密。
        val failure = assertThrows(CredentialException::class.java) { store.prepare(login) }
        assertEquals(store.problem.value, failure.problem)
        assertTrue(failure.problem.message.contains("暂时无法访问"))
        assertFalse(failure.problem.message.contains("secret-sample"))
        assertEquals(original, memory.fields)
        keys.readFault = null
        assertTrue(other.needsVerification())
        assertEquals(CredentialState.Ready(login, false), other.retryRead())
    }

    @Test fun invalidAuthTagAndDamagedMetadataRemainProtectedWhileLegacyRecordsCanBeVerified() {
        store.saveCredentials(login)
        val original = memory.fields.toMap()
        val encrypted = original.getValue("token_enc") as String
        val ct = encrypted.substringAfter(':')
        val tampered = encrypted.substringBefore(':') + ":" + (if (ct.first() == 'A') "B" else "A") + ct.drop(1)
        for ((key, value) in listOf("token_enc" to tampered, "token_enc" to "broken",
            "identity" to "{}", "grants" to null, "grants" to """{"id":"bad|grant"}""",
            "session_kind" to "invalid", "token_enc" to null, "changing_access" to "wrong")) {
            if (value == null) memory.fields.remove(key) else memory.fields[key] = value
            assertTrue(key, store.readState() is CredentialState.Locked)
            val reason = if (value == tampered) "密文校验" else "格式"
            assertTrue(key, store.problem.value!!.message.contains(reason))
            memory.fields.clear()
            memory.fields.putAll(original)
            assertNull(store.loadCredentials())
            assertEquals(CredentialState.Ready(login, false), store.retryRead())
        }
        memory.fields.remove("identity")
        memory.fields.remove("grants")
        val legacy = login.copy(identity = null, grants = emptyMap())
        assertEquals(CredentialState.Ready(legacy, true), store.readState())
    }

    @Test fun interruptedFirstLoginAndStaleWritesCannotReopenAnOldSession() {
        val first = store.prepare(login)
        store.beginAccessChange()
        assertEquals(CredentialState.Empty, other.readState())
        store.commit(first)
        val late = store.prepare(login)
        val next = login.copy(token = "next")
        other.clearToken()
        other.saveCredentials(next)
        assertFalse(store.matchesSession(login.serverUrl, login.token))
        assertTrue(store.matchesSession(next.serverUrl, next.token))
        assertThrows(IllegalStateException::class.java) { store.commit(late) }
        assertEquals(next, other.loadCredentials())
    }

    @Test fun memoryAfterFailedWriteCannotUnlockEvenOnExplicitRetry() {
        store.saveCredentials(login)
        val next = other.prepare(login.copy(token = "next"))
        other.beginAccessChange()
        memory.failCommit = true
        assertThrows(CredentialException::class.java) { other.commit(next) }
        assertNull(store.loadCredentials())
        assertTrue(other.retryRead() is CredentialState.Locked)
        assertFalse(store.matchesSession(login.serverUrl, "next"))
        assertThrows(CredentialException::class.java) { store.clearToken() }
        memory.failCommit = false
        assertTrue(other.retryRead() is CredentialState.Locked)
        other.clearToken()
        assertTrue(memory.lastChanged)
        assertFalse(store.matchesSession(login.serverUrl, login.token))
        assertEquals(CredentialState.Empty, store.readState())
    }
}
