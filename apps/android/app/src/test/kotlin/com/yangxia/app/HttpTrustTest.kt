package com.yangxia.app

import android.content.SharedPreferences
import com.sun.net.httpserver.HttpServer
import com.yangxia.app.day.unreachable
import com.yangxia.app.network.*
import java.io.IOException
import java.lang.reflect.Proxy
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.URI
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.runBlocking
import okhttp3.Dns
import org.junit.Assert.*
import org.junit.Test

// 与 Android 一样模拟 commit 即使失败仍可能修改进程内值。
private class MemoryTrust {
    val fields = mutableMapOf<String, Any>()
    var fail = false
    var changed = false
    private val prefs = Proxy.newProxyInstance(javaClass.classLoader, arrayOf(SharedPreferences::class.java)) { _, m, _ ->
        when (m.name) {
            "getAll" -> fields.toMap()
            "edit" -> editor()
            else -> error(m.name)
        }
    } as SharedPreferences

    fun open() = HttpTrust { prefs }

    private fun editor(): Any {
        val changes = mutableMapOf<String, Any?>()
        return Proxy.newProxyInstance(javaClass.classLoader, arrayOf(SharedPreferences.Editor::class.java)) { editor, m, a ->
            when (m.name) {
                "putString", "putBoolean", "remove" -> editor.also { changes[a[0] as String] = a.getOrNull(1) }
                "commit" -> {
                    changed = changes.any { (k, v) -> fields[k] != v }
                    changes.forEach { (k, v) -> if (v == null) fields.remove(k) else fields[k] = v }
                    !fail
                }
                else -> error(m.name)
            }
        }
    }
}

internal fun trustedHttp(url: String) = MemoryTrust().open().also { check(it.approve(url)) }

class HttpTrustTest {
    @Test fun normalizedBasePreservesTheReverseProxyPath() {
        assertEquals("http://lan.test/House", serverBase(" HTTP://LAN.test:80/House/ "))
        assertEquals("https://host", serverBase("https://HOST:443/"))
        assertEquals("http://[::1]:8888/home", serverBase("http://[0:0:0:0:0:0:0:1]:8888/home"))
        assertEquals("https://home/%E5%85%BB%E5%A4%8F", serverBase("https://home/养夏"))
        for (raw in listOf(
            "", "host", "file://host", "http:host", "https:///path", "http://", "http://:80/",
            "http://@host", "http://user:pass@host", "http://host?", "https://host#x", "http://host\\other",
            "http://host:", "http://host:0", "http://host:65536", "http://127.1", "http://010.1.2.3",
            "http://a\nb", "\thttp://a", "http://host/a\u202eb", "http://host/%0d", "http://host/a//b",
            "http://host/a/../b", "http://host/%2E%2e/b", "http://host/a%2Fb", "http://host/a%5cb",
        )) assertNull(raw, serverBase(raw))
    }

    @Test fun remembersOneExactHttpBaseAcrossRestartWithoutStoringTheAddress() {
        val memory = MemoryTrust()
        val trust = memory.open()
        val original = "http://home.test/House"
        assertFalse(trust.state.value.remembered)
        assertFalse(trust.state.value.allows(original))
        assertTrue(trust.state.value.allows("https://home.test"))
        assertFalse(trust.approve("https://home.test"))
        assertFalse(trust.approve("http://home.test/?secret"))
        assertTrue(trust.approve(original))
        assertTrue(memory.fields.values.filterIsInstance<String>().single().matches(Regex("[a-f0-9]{64}")))
        val restored = memory.open()
        assertTrue(restored.state.value.remembered)
        assertTrue(restored.state.value.allows("HTTP://HOME.TEST:80/House/"))
        for (change in listOf("http://other.test/House", "http://home.test:81/House", "http://home.test/house",
            "http://home.test", "http://home.test/House/sub", "http://home.test/House?x")) {
            assertFalse(change, restored.state.value.allows(change))
        }
        assertTrue(restored.approve("http://other.test"))
        assertFalse(restored.state.value.allows(original))
        assertTrue(restored.state.value.allows("http://other.test"))
        assertTrue(restored.forget())
        assertFalse(memory.open().state.value.remembered)
    }

    @Test fun failureNeverPublishesMemoryAndRetryReallyChangesTheFile() {
        val memory = MemoryTrust()
        val trust = memory.open()
        val url = "http://home.test"
        memory.fail = true
        assertFalse(trust.approve(url))
        assertFalse(trust.state.value.allows(url))
        memory.fail = false
        assertTrue(trust.approve(url))
        assertTrue(memory.changed)
        assertTrue(trust.state.value.allows(url))
        memory.fail = true
        assertFalse(trust.forget())
        assertFalse(trust.state.value.allows(url))
        assertTrue(trust.state.value.remembered)
        memory.fail = false
        assertTrue(trust.forget())
        assertTrue(memory.changed)
        assertFalse(trust.state.value.remembered)
    }

    @Test fun unapprovedOrStaleRequestsFailBeforeDnsAndOnlyMissingPermissionIsOffline() = runBlocking {
        val trust = MemoryTrust().open()
        val url = "http://fixture.test"
        val resolver = object : Dns {
            var count = 0
            override fun lookup(hostname: String): List<InetAddress> {
                count++
                throw IOException("不应查询 DNS")
            }
        }
        val api = YangXiaApiClient({ false }, trust, resolver)
        assertEquals(listOf(java.net.Proxy.NO_PROXY), api.cleartextNoProxySelector.select(URI(url)))
        assertTrue(runCatching { api.login(url, "test", "test", "test") }.exceptionOrNull() is HttpApprovalRequired)
        assertTrue(runCatching { api.redeemPairCode(url, "test", "test") }.exceptionOrNull() is HttpApprovalRequired)
        assertTrue(runCatching { api.logout(url, "test") }.exceptionOrNull() is HttpApprovalRequired)
        assertTrue(runCatching { api.health("http://127.0.0.1") }.exceptionOrNull() is HttpApprovalRequired)
        assertTrue(trust.approve(url))
        val beforePreflight = trust.state.value
        assertTrue(trust.forget())
        assertTrue(trust.approve(url))
        val late = runCatching { api.login(url, "test", "test", "test", beforePreflight) }.exceptionOrNull()
        assertTrue(late is HttpApprovalRequired && late.unreachable())
        assertFalse(runCatching { api.health("https://host?x") }.exceptionOrNull()!!.unreachable())
        assertFalse(ApiHttpException(403, "FORBIDDEN", "").unreachable())
        assertFalse(CleartextPublicHostException("").unreachable())
        assertFalse(IOException().unreachable())
        assertEquals(0, resolver.count)
        // HTTPS 无须明文许可，使用合成解析器终止，不连外网。
        assertTrue(runCatching { api.health("https://fixture.test") }.isFailure)
        assertEquals(1, resolver.count)
    }

    @Test fun revokedDuringDnsAndRedirectsNeverSendAndLate401KeepsOriginalAddress() = runBlocking {
        val requests = CopyOnWriteArrayList<String>()
        val lookups = CopyOnWriteArrayList<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val original = "HTTP://Fixture.Test:" + server.address.port + "/Home/"
        val trust = trustedHttp(original)
        val resolver = object : Dns {
            var revoke = true
            var stopAfterLookup = false
            override fun lookup(hostname: String): List<InetAddress> {
                lookups.add(hostname)
                if (stopAfterLookup) throw IOException("合成测试到 DNS 为止")
                if (revoke) {
                    trust.forget()
                    trust.approve(original)
                }
                return listOf(InetAddress.getByName("127.0.0.1"))
            }
        }
        server.createContext("/") { ex ->
            val path = ex.requestURI.path
            requests.add(path)
            when (path) {
                "/Home/api/auth/me" -> {
                    trust.forget()
                    val body = """{"code":"SESSION_EXPIRED"}""".toByteArray()
                    ex.sendResponseHeaders(401, body.size.toLong())
                    ex.responseBody.use { it.write(body) }
                }
                "/Home/api/health" -> {
                    ex.responseHeaders.add("Location", "http://unapproved.test/")
                    ex.sendResponseHeaders(302, -1)
                }
                "/Home/api/setup/status" -> {
                    trust.forget()
                    trust.approve(original)
                    ex.responseHeaders.add("Retry-After", "0")
                    ex.sendResponseHeaders(503, -1)
                }
                else -> ex.sendResponseHeaders(404, -1)
            }
            ex.close()
        }
        server.start()
        try {
            var lost: Pair<String, String>? = null
            val api = YangXiaApiClient({ false }, trust, resolver, onAuthLost = { s, t -> lost = s to t })
            assertTrue(runCatching { api.health(original) }.exceptionOrNull() is HttpApprovalRequired)
            assertTrue(requests.isEmpty())
            resolver.revoke = false
            val redirect = runCatching { api.health(original) }.exceptionOrNull() as ApiHttpException
            assertEquals(302, redirect.status)
            assertEquals(listOf("/Home/api/health"), requests)
            assertTrue(lookups.all { it == "fixture.test" })
            // 503 触发的同一请求自动重试不会再跑应用拦截器，网络拦截器仍须核对原许可。
            assertTrue(runCatching { api.setupStatus(original) }.isFailure)
            assertEquals(1, requests.count { it == "/Home/api/setup/status" })
            val expired = runCatching { api.identity(original, "test") }.exceptionOrNull() as ApiHttpException
            assertTrue(expired.isAuthLost)
            assertEquals(original to "test", lost)
            assertFalse(trust.state.value.allows(original))
            // HTTPS 使用自身的 DNS，不复用 HTTP 钉选或许可。
            val prior = lookups.size
            resolver.stopAfterLookup = true
            assertTrue(runCatching { api.health(original.replace("HTTP:", "https:")) }.isFailure)
            assertEquals(prior + 1, lookups.size)
        } finally {
            server.stop(0)
        }
    }
}
