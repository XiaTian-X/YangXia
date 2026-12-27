package com.yangxia.app

import com.sun.net.httpserver.HttpServer
import com.yangxia.app.consent.ConsentNoticeDto
import com.yangxia.app.network.*
import java.net.InetSocketAddress
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class ConsentRequestTest {
    @Test fun withdrawalMustMatchThisProfileThisRequestAndACommittedReceipt() = runBlocking {
        val id = "00000000-0000-4000-8000-00000000000a"
        val posts = AtomicInteger()
        val scenario = java.util.concurrent.atomic.AtomicReference("")
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val timestamp = "2026-12-27T02:00:00.000Z"
        server.createContext("/api/mobile/withdraw") { r ->
            val sent = kotlinx.serialization.json.Json.parseToJsonElement(r.requestBody.bufferedReader().use { it.readText() })
                as kotlinx.serialization.json.JsonObject
            posts.incrementAndGet()
            val kind = scenario.get()
            val code = kind.toIntOrNull() ?: 200
            val complete = """{"ok":true,"requestId":${sent["requestId"]},"profileId":"$id","withdrawRequestedAt":"$timestamp","invalidatedCourses":0}"""
            val body = when (kind) {
                "ok" -> complete
                "wrong profile" -> complete.replace(id, "another")
                "wrong operation" -> complete.replace(sent["requestId"].toString(), "\"previous\"")
                "wrong date" -> complete.replace(timestamp, "invalid")
                "negative" -> complete.replace("true", "false")
                "count" -> complete.replace(":0}", ":-1}")
                "legacy" -> """{"ok":true,"invalidatedCourses":1}"""
                else -> "<html>gateway</html>"
            }.toByteArray()
            if (code == 503) r.responseHeaders.add("Retry-After", "0")
            if (code == 200) {
                r.sendResponseHeaders(code, body.size.toLong())
                r.responseBody.use { it.write(body) }
            } else if (code > 0) r.sendResponseHeaders(code, -1L)
            r.close()
        }
        server.start()
        try {
            val url = "http://127.0.0.1:${server.address.port}"
            val api = YangXiaApiClient(allowTailscale = { false }, httpTrust = trustedHttp(url))
            for (kind in listOf("ok", "wrong profile", "wrong operation", "wrong date", "negative", "count",
                "legacy", "html", "204", "408", "503", "502", "0")) {
                scenario.set(kind)
                posts.set(0)
                val result = runCatching { api.withdraw(url, "token", id) }
                assertEquals(kind, 1, posts.get())
                if (kind == "ok") assertEquals(timestamp, result.getOrThrow()) else assertTrue(kind, result.isFailure)
            }
        } finally { server.stop(0) }
    }

    @Test fun uncertaintyNeverResubmitsAnAcknowledgement() = runBlocking {
        val id = "00000000-0000-4000-8000-00000000000a"
        val sample = ChangeNoticeDto(id, 4, listOf("另一版"), "另一版", "a13",
            ChangeNeedDto("风险告知", "本人", true, ConsentNoticeDto("风险告知", "本人", version = "test")))
        val count = AtomicInteger()
        val code = AtomicInteger()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { r ->
            r.requestBody.use { it.readBytes() }
            count.incrementAndGet()
            if (code.get() == 503) r.responseHeaders.add("Retry-After", "0")
            if (code.get() != 0) r.sendResponseHeaders(code.get(), -1L)
            r.close()
        }
        server.start()
        try {
            val url = "http://127.0.0.1:${server.address.port}"
            val api = YangXiaApiClient(allowTailscale = { false }, httpTrust = trustedHttp(url))
            for (status in listOf(408, 503, 502, 0, 200)) for (scope in listOf("训练", "菜单", "换版")) {
                count.set(0)
                code.set(status)
                val error = runCatching {
                    if (scope == "换版") api.changeNotice(url, "token", id, "另一版", sample)
                    else api.confirmConsent(url, "token", id, "风险告知", "test", scope)
                }.exceptionOrNull()
                assertNotNull(error)
                if (status >= 400) assertEquals(status, (error as ApiHttpException).status)
                assertEquals("HTTP $status $scope", 1, count.get())
            }
        } finally { server.stop(0) }
    }
}
