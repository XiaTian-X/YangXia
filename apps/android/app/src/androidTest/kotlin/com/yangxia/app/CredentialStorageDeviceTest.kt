package com.yangxia.app

import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import androidx.lifecycle.viewModelScope
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.ConsentFlowDeviceTest.FakeServer
import com.yangxia.app.data.SaveResult
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.day.owner
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.CredentialKeys
import com.yangxia.app.security.CredentialState
import com.yangxia.app.security.SecureTokenStore
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.PendingSessionEntity
import com.yangxia.app.storage.StartTicket
import com.yangxia.app.ui.AppScreen
import com.yangxia.app.ui.AppViewModel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.security.ProviderException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/** 空白隔离包，回环假服务。只在测试中注入密钥故障，不改设备的系统密钥。 */
@RunWith(AndroidJUnit4::class)
class CredentialStorageDeviceTest {
    private val inst = InstrumentationRegistry.getInstrumentation()
    private val app = inst.targetContext.applicationContext as Application
    private val id = "00000000-0000-4000-8000-00000000000a"
    private val keys = TestKeys()
    private lateinit var repo: YangXiaRepository
    private lateinit var server: FakeServer
    @Volatile private var profiles: (() -> Pair<Int, String>)? = null
    @Volatile private var today: (() -> Pair<Int, String>)? = null
    private var vm: AppViewModel? = null
    private val store get() = repo.tokenStore
    private val prefs get() = app.getSharedPreferences("yangxia_secure_prefs", Context.MODE_PRIVATE)
    private val credentials get() = AuthCredentials(server.url, "fixture-token", "mobile_account", null, null, "a").verified(id)

    private class TestKeys : CredentialKeys {
        @Volatile var key: SecretKey? = null
        @Volatile var unavailable = false
        @Volatile var failGeneration = false
        val creations = AtomicInteger()
        override fun existing(): SecretKey? {
            if (unavailable) throw ProviderException("synthetic-provider-error")
            return key
        }
        override fun create(): SecretKey {
            creations.incrementAndGet()
            if (failGeneration) throw ProviderException("synthetic-provider-error")
            return KeyGenerator.getInstance("AES").apply { init(256) }.generateKey().also { key = it }
        }
    }

    @Before fun setUp() {
        assumeTrue(app.packageName != "com.yangxia.app")
        assumeTrue(SecureTokenStore(app).readState() is CredentialState.Empty)
        val target = YangXiaRepository(app, SecureTokenStore(app, keys))
        assumeTrue("需要没有个人记录的空白隔离包", target.isEmptyFixture())
        repo = target
        server = FakeServer { req ->
            when (req.path) {
                "/api/auth/login" -> 200 to """{"ok":true,"token":"fixture-token"}"""
                "/api/auth/pair" -> 201 to """{"ok":true,"token":"fixture-token","profileId":"$id","profileCode":"样例"}"""
                "/api/mobile/profiles" -> profiles?.invoke() ?: directory(id)
                "/api/auth/refresh", "/api/auth/logout" -> 200 to """{"ok":true}"""
                "/api/mobile/today" -> today?.invoke() ?: (503 to """{"code":"BUSY","message":"稍后再试"}""")
                else -> 503 to """{"code":"BUSY","message":"稍后再试"}"""
            }
        }
    }

    @After fun tearDown() {
        if (::server.isInitialized) server.close()
        if (!::repo.isInitialized) return
        vm?.let { v -> inst.runOnMainSync { v.viewModelScope.cancel() } }
        runBlocking { repo.clearFixture() }
        repo.quickJsProvider.close()
    }

    private suspend fun open(): AppViewModel {
        inst.runOnMainSync { vm = AppViewModel(app, repo) }
        return checkNotNull(vm).also { v -> waitFor("启动核对") { v.screen.value != AppScreen.CHECKING && !v.busy.value } }
    }

    private suspend fun waitFor(phase: String = "等待状态变化", ready: () -> Boolean) {
        val completed = withTimeoutOrNull(10_000) {
            while (!ready()) delay(20)
            true
        }
        if (completed == null) {
            val v = checkNotNull(vm)
            fail("$phase 超时，页面 ${v.screen.value}，忙碌 ${v.busy.value}，锁定类型 ${v.lostKind.value}，" +
                "本机受阻 ${store.problem.value != null}，回环请求数 ${server.log.size}")
        }
    }

    private fun session() = PendingSessionEntity("key", id, "record", "course", null,
        "2026-01-01T00:00:00Z", """{"symptoms":{}}""", null, null, 0, 1L, owner = credentials.owner(id))

    private suspend fun seed() {
        store.saveCredentials(credentials)
        val owner = credentials.owner(id)
        repo.prefsStore.setActiveProfileId(id)
        repo.prefsStore.setLookOk(id, true)
        repo.db.profileDao().upsert(CachedProfileEntity(id, "样例", "a18", "样例", true, false, null, null, "t"))
        repo.db.dayDao().store(dayFixture(id, "a18", owner).cache)
        repo.db.dayDao().reserve(StartTicket(id, owner, "fixture"))
        repo.db.pendingSessionDao().insertIgnore(session())
    }

    @Test fun preflightFailureSendsNeitherPasswordNorPairCode() = runBlocking {
        keys.failGeneration = true
        val v = open()
        assertEquals(AppScreen.CONNECT, v.screen.value)
        for (pair in listOf(false, true)) {
            inst.runOnMainSync {
                if (pair) v.loginWithPairCode(server.url, "fixture-code")
                else v.loginWithPassword(server.url, "a", "fixture-password")
            }
            waitFor { !v.busy.value && v.error.value != null }
            assertEquals(AppScreen.CONNECT, v.screen.value)
            val message = v.error.value.orEmpty()
            assertTrue("应说明尚未发出登录请求", message.contains("尚未发送"))
            assertFalse(message.contains("synthetic-provider-error"))
            assertTrue(server.log.isEmpty())
            assertTrue(store.readState() is CredentialState.Empty)
        }
        assertEquals(2, keys.creations.get())
        keys.failGeneration = false
        // 取课服务暂时不可用仍应保留新凭据。
        inst.runOnMainSync { v.loginWithPassword(server.url, "a", "fixture-password") }
        waitFor { v.screen.value == AppScreen.TODAY && !v.busy.value }
        assertTrue(store.loadCredentials() == credentials)
        assertEquals(1, server.log.count { it.path == "/api/auth/login" })
        assertTrue(server.log.none { it.path == "/api/auth/logout" })
    }

    @Test fun failureAfterSuccessfulRedemptionRevokesCandidateAndNeverRetriesPairing() = runBlocking {
        val v = open()
        profiles = {
            // 已用掉配对码，准备新凭据时系统密钥才变得不可用。
            keys.unavailable = true
            directory(id)
        }
        inst.runOnMainSync { v.loginWithPairCode(server.url, "fixture") }
        waitFor { !v.busy.value && v.error.value != null }
        assertEquals(AppScreen.CONNECT, v.screen.value)
        assertTrue(server.log.map { it.path } == listOf("/api/auth/pair", "/api/auth/me", "/api/mobile/profiles", "/api/auth/logout"))
        assertNull(v.creds.value)
        assertNull(repo.access.value)
        assertTrue(store.readState() is CredentialState.Empty)
        assertTrue(repo.db.profileDao().listAll().isEmpty())
        assertFalse(v.error.value.orEmpty().contains("尚未发送"))
    }

    @Test fun grantChangeDuringFirstRefreshKeepsOnlyTheRestrictedLogin() = runBlocking {
        val v = open()
        today = { 409 to """{"code":"GRANT_CHANGED","message":"授权已变更"}""" }
        inst.runOnMainSync { v.loginWithPassword(server.url, "a", "fixture") }
        waitFor { !v.busy.value && server.log.any { it.path == "/api/mobile/today" } }
        assertEquals(AppScreen.LOST, v.screen.value)
        assertEquals("gone", v.lostKind.value)
        val restricted = credentials.copy(grants = emptyMap())
        assertTrue(v.creds.value == restricted && store.loadCredentials() == restricted)
        assertTrue(repo.db.profileDao().listAll().isEmpty())
        profiles = { directory() }
        inst.runOnMainSync { v.leaveLost() }
        waitFor("重新读取") { v.screen.value == AppScreen.TODAY && !v.busy.value }
        assertTrue(v.creds.value == restricted)
        assertEquals(1, server.log.count { it.path == "/api/mobile/today" })
        inst.runOnMainSync { v.openSettings(); v.logout() }
        waitFor { v.screen.value == AppScreen.CONNECT && !v.busy.value }
        assertTrue(store.readState() is CredentialState.Empty)
        assertEquals(1, server.log.count { it.path == "/api/auth/logout" })
    }

    @Test fun concurrentStoresCreateOneKeyAndReadOneCredentialSnapshot() = runBlocking {
        val start = CountDownLatch(2)
        val stores = listOf(store, SecureTokenStore(app, keys))
        stores.map { target -> async(Dispatchers.IO) {
            start.countDown()
            check(start.await(5, TimeUnit.SECONDS))
            target.preflight()
        } }.awaitAll()
        assertEquals(1, keys.creations.get())
        store.saveCredentials(credentials)
        assertTrue(stores.last().loadCredentials() == credentials)
        assertFalse(prefs.all.values.any { it.toString().contains(credentials.token) })
    }

    @Test fun missingKeyAtStartupDoesNotCreateOrForgetAnything() = runBlocking {
        seed()
        val original = keys.key
        val encrypted = prefs.getString("token_enc", null)
        assertNotNull(encrypted)
        keys.key = null
        val v = open()
        assertEquals(AppScreen.LOST, v.screen.value)
        assertEquals("storage", v.lostKind.value)
        assertNull(v.creds.value)
        assertFalse(repo.isEmptyFixture())
        assertTrue(runCatching { repo.loginWithPairCode(server.url, "fixture") }.isFailure)
        assertTrue(runCatching { repo.loginWithPassword(server.url, "a", "fixture") }.isFailure)
        repo.finishDisconnect()
        assertNotNull(repo.db.profileDao().getById(id))
        assertNotNull(repo.db.dayDao().cache(id))
        assertTrue(repo.db.pendingSessionDao().listAll().single() == session())
        assertTrue(encrypted == prefs.getString("token_enc", null))
        assertEquals(1, keys.creations.get())
        assertTrue(server.log.isEmpty())
        keys.key = original
        assertTrue(SecureTokenStore(app, keys).readState() is CredentialState.Locked)
        assertTrue(runCatching { repo.requireDay(id) }.isFailure)
        inst.runOnMainSync { v.leaveLost() }
        waitFor("重新读取") { v.screen.value == AppScreen.TODAY && !v.busy.value }
        assertTrue(v.creds.value == credentials)
        assertTrue(server.log.none { it.path == "/api/auth/login" || it.path == "/api/auth/pair" })
    }

    @Test fun reopeningWhileStorageIsAlreadyLockedAlwaysOffersRecovery() = runBlocking {
        seed()
        keys.unavailable = true
        assertTrue(store.readState() is CredentialState.Locked)
        // 已锁定时读取会立即返回。页面重建不能停在启动核对，也不能自己解除锁定。
        keys.unavailable = false
        repeat(3) {
            val v = open()
            assertEquals(AppScreen.LOST, v.screen.value)
            assertEquals("storage", v.lostKind.value)
            assertNull(v.creds.value)
            assertFalse(v.busy.value)
            inst.runOnMainSync { v.viewModelScope.cancel() }
        }
        assertTrue(server.log.isEmpty())
        assertTrue(store.readState() is CredentialState.Locked)
        assertTrue(repo.db.pendingSessionDao().listAll().single() == session())
    }

    @Test fun brokenMetadataOrCiphertextCannotBeSilentlyOverwritten() {
        store.saveCredentials(credentials)
        for (field in listOf("identity", "grants", "token_enc")) {
            val original = checkNotNull(prefs.getString(field, null))
            check(prefs.edit().putString(field, "broken").commit())
            assertTrue(store.readState() is CredentialState.Locked)
            assertNull(store.loadCredentials())
            assertFalse(repo.isEmptyFixture())
            assertTrue(runCatching { store.saveCredentials(credentials) }.isFailure)
            assertEquals("broken", prefs.getString(field, null))
            check(prefs.edit().putString(field, original).commit())
            assertTrue(store.readState() is CredentialState.Locked)
            assertTrue(store.retryRead() is CredentialState.Ready)
        }
        assertEquals(1, keys.creations.get())
        assertTrue(server.log.isEmpty())
    }

    @Test fun writeFailureDoesNotPublishFromMemoryEvenAfterRetry() {
        val original = prefs
        val failing = object : SharedPreferences by original {
            override fun edit(): SharedPreferences.Editor {
                val editor = original.edit()
                return object : SharedPreferences.Editor by editor {
                    override fun commit(): Boolean {
                        // 模拟偏好已对本进程生效，但无法确认写盘。
                        editor.apply()
                        return false
                    }
                }
            }
        }
        val writer = SecureTokenStore(keys) { failing }
        assertTrue(runCatching { writer.saveCredentials(credentials) }.isFailure)
        assertTrue(prefs.contains("token_enc"))
        assertTrue(store.readState() is CredentialState.Locked)
        assertTrue(store.retryRead() is CredentialState.Locked)
        assertNull(store.loadCredentials())
        store.clearToken()
        assertTrue(store.readState() is CredentialState.Empty)
        assertFalse(prefs.contains("token_enc"))
    }

    @Test fun lostAccessMidSessionHidesViewsUntilExplicitLocalLogout() = runBlocking {
        seed()
        val v = open()
        waitFor { v.profiles.value.size == 1 && v.pendingTotal.value == 1 && v.devicePrefs.value.activeProfileId == id }
        inst.runOnMainSync { v.openSettings() }
        waitFor { v.screen.value == AppScreen.SETTINGS && server.log.any { it.path == "/api/mobile/consents" } }
        keys.unavailable = true
        assertTrue(SecureTokenStore(app, keys).readState() is CredentialState.Locked)
        waitFor { v.screen.value == AppScreen.LOST && v.profiles.value.isEmpty() && v.pendingTotal.value == 0 }
        inst.runOnMainSync {
            v.handleDeepLink("yangxia://today")
            v.backToToday()
            v.reconnect()
        }
        assertEquals(AppScreen.LOST, v.screen.value)
        assertEquals("storage", v.lostKind.value)
        assertNull(v.creds.value)
        assertNull(v.deepLinkDialog.value)
        assertTrue(runCatching { repo.requireDay(id) }.isFailure)
        assertNotNull(repo.db.profileDao().getById(id))
        assertEquals(0, repo.flushPendingSessions().syncedCount)
        inst.runOnMainSync { v.logout() }
        waitFor { v.screen.value == AppScreen.CONNECT && !v.busy.value }
        assertTrue(v.message.value.orEmpty().contains("设备管理"))
        assertTrue(store.readState() is CredentialState.Empty)
        assertTrue(repo.db.profileDao().listAll().isEmpty())
        assertTrue(repo.db.pendingSessionDao().listAll().single() == session())
        val owner = credentials.owner(id)
        assertNotNull(repo.db.dayDao().ticket(id, owner))
        assertEquals(owner, repo.db.dayDao().holds(id).single().owner)
        assertTrue(server.log.none { it.path == "/api/auth/logout" || it.path == "/api/mobile/sessions" })
    }

    @Test fun lostGrantAtTheMomentOfKeyFailureCannotReopenOffline() = runBlocking {
        seed()
        repo.restoreCredentials()
        profiles = {
            keys.unavailable = true
            directory()
        }
        assertTrue(runCatching { repo.refreshAllProfilesAndToday() }.isFailure)
        assertTrue(store.readState() is CredentialState.Locked)
        keys.unavailable = false
        val recovered = repo.restoreCredentials(retry = true)
        assertTrue(recovered is CredentialState.Ready && recovered.needsVerification)
        assertNull(repo.access.value)
        assertTrue(runCatching { repo.requireDay(id) }.isFailure)
        assertTrue(repo.db.pendingSessionDao().listAll().single() == session())
        assertTrue(server.log.none { it.path == "/api/mobile/sessions" })
    }

    @Test fun withdrawalArrivingWithKeyFailureCannotReopenOffline() = runBlocking {
        seed()
        repo.restoreCredentials()
        assertEquals(credentials.owner(id), repo.requireDay(id).cache.owner)
        today = {
            keys.unavailable = true
            409 to """{"code":"CONSENT_WITHDRAWN","message":"已经撤回"}"""
        }
        assertTrue(runCatching { repo.refreshTodayForProfile(id) }.isFailure)
        assertTrue(store.readState() is CredentialState.Locked)
        keys.unavailable = false
        val recovered = repo.restoreCredentials(retry = true)
        assertTrue(recovered is CredentialState.Ready)
        assertTrue(runCatching { repo.requireDay(id) }.isFailure)
        assertTrue(repo.db.pendingSessionDao().listAll().single() == session())
        assertTrue(server.log.none { it.path == "/api/mobile/sessions" })
    }

    @Test fun inFlightRevocationWhileLockedRequiresOnlineVerification() = runBlocking {
        seed()
        repo.restoreCredentials()
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        today = {
            entered.countDown()
            check(release.await(8, TimeUnit.SECONDS))
            401 to """{"code":"SESSION_REVOKED","message":"登录已失效"}"""
        }
        val pending = async(Dispatchers.IO) { runCatching { repo.refreshTodayForProfile(id) } }
        try {
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            keys.unavailable = true
            assertTrue(store.readState() is CredentialState.Locked)
            assertFalse(store.matchesSession(server.url, "stale-token"))
            assertTrue(store.matchesSession(server.url, credentials.token))
        } finally {
            release.countDown()
        }
        assertTrue(pending.await().isFailure)
        keys.unavailable = false
        val recovered = repo.restoreCredentials(retry = true)
        assertTrue(recovered is CredentialState.Ready && recovered.needsVerification)
        assertNull(repo.access.value)
        assertTrue(runCatching { repo.requireDay(id) }.isFailure)
        assertTrue(repo.db.pendingSessionDao().listAll().single() == session())
    }

    @Test fun staleDirectoryCannotClearVerificationAfterLockedRevocationAndRetry() = runBlocking {
        seed()
        repo.restoreCredentials()
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        profiles = {
            entered.countDown()
            check(release.await(8, TimeUnit.SECONDS))
            directory(id)
        }
        val old = async(Dispatchers.IO) { runCatching { repo.refreshAllProfilesAndToday() } }
        try {
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            // 名单读取持有 directoryLock。独立取今天收到 401 时，密钥已经受阻。
            today = {
                keys.unavailable = true
                401 to """{"code":"SESSION_REVOKED","message":"登录已失效"}"""
            }
            val denied = runCatching { repo.refreshTodayForProfile(id) }.exceptionOrNull()
            assertTrue(denied is ApiHttpException && denied.isAuthLost)
            assertTrue(store.readState() is CredentialState.Locked)
            today = null // 不让第二次 401 掩盖旧名单误清标记
            keys.unavailable = false
            val read = repo.restoreCredentials(retry = true)
            assertTrue(read is CredentialState.Ready && read.needsVerification)
        } finally {
            release.countDown()
        }
        old.await()
        val stored = store.readState()
        assertTrue(stored is CredentialState.Ready && stored.needsVerification)
        assertNull(repo.access.value)
        assertTrue(runCatching { repo.requireDay(id) }.isFailure)
        assertTrue(repo.db.pendingSessionDao().listAll().single() == session())
        assertEquals(1, server.log.count { it.path == "/api/mobile/today" })
        assertTrue(server.log.none { it.path == "/api/auth/refresh" || it.path == "/api/mobile/sessions" })
    }

    @Test fun withdrawalAfterRetryWhileVerificationPendingLocksOnlyOriginalGrant() = runBlocking {
        seed()
        val other = "00000000-0000-4000-8000-00000000000b"
        val removed = "00000000-0000-4000-8000-00000000000c"
        val original = credentials.verified(id, other, removed)
        store.saveCredentials(original)
        repo.prefsStore.setLookOk(other, true)
        repo.db.profileDao().upsert(CachedProfileEntity(other, "另一个样例", "a18", "样例", true, false, null, null, "t"))
        repo.db.dayDao().store(dayFixture(other, "a18", original.owner(other)).cache)
        repo.restoreCredentials()
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        today = {
            entered.countDown()
            check(release.await(8, TimeUnit.SECONDS))
            409 to """{"code":"CONSENT_WITHDRAWN","message":"已经撤回"}"""
        }
        val pending = async(Dispatchers.IO) { runCatching { repo.refreshTodayForProfile(id) } }
        try {
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            // 第三份档案失权。重读密钥成功后，原来的两份授权仍在等待新名单核对。
            profiles = { keys.unavailable = true; directory(id, other) }
            assertTrue(runCatching { repo.refreshAllProfilesAndToday() }.isFailure)
            assertTrue(store.readState() is CredentialState.Locked)
            keys.unavailable = false
            val read = repo.restoreCredentials(retry = true)
            assertTrue(read is CredentialState.Ready && read.needsVerification)
            assertNull(store.problem.value)
        } finally {
            release.countDown()
        }
        val denied = pending.await().exceptionOrNull()
        assertTrue(denied is ApiHttpException && denied.code == "CONSENT_WITHDRAWN")
        assertEquals(setOf(id), repo.prefsStore.withdrawnFlow.first())
        assertNotNull(repo.db.dayDao().cache(id)?.blocked)
        // 只核对名单，不再次取今天，排除第二个撤回回执导致的假通过。
        profiles = { directory(id, other) }
        today = null
        repo.flushPendingSessions()
        assertFalse(store.needsVerification())
        assertTrue(runCatching { repo.requireDay(id) }.isFailure)
        assertEquals(original.owner(other), repo.requireDay(other).cache.owner)
        assertTrue(repo.db.pendingSessionDao().listAll().single() == session())
        assertEquals(1, server.log.count { it.path == "/api/mobile/today" })
        assertTrue(server.log.none { it.path == "/api/mobile/sessions" })
    }

    @Test fun withdrawalWithoutDayCacheStillProtectsOlderPendingRecords() = runBlocking {
        seed()
        repo.db.dayDao().clearCache()
        repo.restoreCredentials()
        today = {
            keys.unavailable = true
            409 to """{"code":"CONSENT_WITHDRAWN","message":"已经撤回"}"""
        }
        val denied = runCatching { repo.refreshTodayForProfile(id) }.exceptionOrNull()
        assertTrue(denied is ApiHttpException && denied.code == "CONSENT_WITHDRAWN")
        assertTrue(store.readState() is CredentialState.Locked)
        assertTrue(id in repo.prefsStore.withdrawnFlow.first())
        keys.unavailable = false
        assertTrue(repo.restoreCredentials(retry = true) is CredentialState.Ready)
        today = null
        repo.flushPendingSessions()
        assertTrue(repo.db.pendingSessionDao().listAll().single() == session())
        assertTrue(server.log.none { it.path == "/api/mobile/sessions" })
    }

    @Test fun newSessionWhileLockedRetainsItsOriginalOwnerExactlyOnce() = runBlocking {
        store.saveCredentials(credentials)
        val item = session()
        keys.unavailable = true
        val report = repo.enqueueAndFlush(item)
        assertEquals(SaveResult.PENDING, report.current)
        assertTrue(store.readState() is CredentialState.Locked)
        assertTrue(repo.db.pendingSessionDao().listAll().single() == item)
        assertTrue(server.log.isEmpty())
    }
}
