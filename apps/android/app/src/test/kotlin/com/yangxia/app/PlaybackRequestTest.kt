package com.yangxia.app

import com.sun.net.httpserver.HttpServer
import com.yangxia.app.data.PlaybackPreferences
import com.yangxia.app.data.PlaybackSnapshot
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.network.YangXiaApiClient
import java.net.InetSocketAddress
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class PlaybackRequestTest {
    private val id = "00000000-0000-4000-8000-00000000000a"
    private val base = PlaybackSnapshot(id, "grant", 9, PlaybackPreferences(JsonPrimitive(60)))
    private val change = PlaybackPreferences(timing = "on-rep")
    private val success = """{"ok":true,"version":10,"playback":{"breathLead":60,"countTiming":"on-rep"},"warnings":[]}"""

    @Test fun onlyChangedFieldsAndTheOriginalVersionGoOverTheWire() = runBlocking {
        val calls = CopyOnWriteArrayList<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { exchange ->
            calls.add(exchange.requestMethod + " " + exchange.requestURI.path)
            exchange.requestBody.use { input ->
                input.readBytes().decodeToString().takeIf { it.isNotEmpty() }?.let(calls::add)
            }
            val response = if (exchange.requestMethod == "PATCH") success else
                """{"profiles":[{"id":"$id","code":"小树","grantId":"grant","grantChanged":false,"version":9,"age":"a18","product":"样例","playback":{"breathLead":60}}]}"""
            val bytes = response.toByteArray()
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val url = "http://127.0.0.1:${server.address.port}"
            val api = YangXiaApiClient(allowTailscale = { false }, httpTrust = trustedHttp(url))
            val item = api.listProfiles(url, "test").single()
            assertEquals(9, item.version)
            assertEquals(base.values, PlaybackPreferences.parse(item.playback!!))
            for (invalid in listOf(PlaybackPreferences(), base.values, PlaybackPreferences(JsonPrimitive(11)))) {
                assertTrue(runCatching { api.patchPlayback(url, "test", base, invalid) }.isFailure)
            }
            val receipt = api.patchPlayback(url, "test", base, change)
            assertEquals(10, receipt.version)
            assertEquals(base.values.applying(change), receipt.values)
            assertEquals(3, calls.size)
            assertEquals("GET /api/mobile/profiles", calls[0])
            assertEquals("PATCH /api/mobile/playback", calls[1])
            assertEquals(Json.parseToJsonElement("""{"profileId":"$id","expectedVersion":9,"playback":{"countTiming":"on-rep"}}"""),
                Json.parseToJsonElement(calls[2]))
        } finally { server.stop(0) }
    }

    @Test fun timeoutDropAndInvalidReceiptsAreNotSuccessfulAndNotRetried() = runBlocking {
        val received = CopyOnWriteArrayList<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        val cases = listOf(408 to "", 503 to "", 0 to "", 200 to "{}",
            200 to success.replace("true", "false"), 200 to success.replace("10", "9"), 200 to success.replace("60", "3"))
        server.createContext("/") { exchange ->
            exchange.requestBody.use { received.add(it.readBytes().decodeToString()) }
            val (code, response) = cases.getOrNull(received.lastIndex) ?: (500 to "")
            if (code == 503) exchange.responseHeaders.add("Retry-After", "0")
            if (code > 0) {
                val bytes = response.toByteArray()
                exchange.sendResponseHeaders(code, if (bytes.isEmpty()) -1L else bytes.size.toLong())
                if (bytes.isNotEmpty()) exchange.responseBody.use { it.write(bytes) }
            }
            exchange.close()
        }
        server.start()
        try {
            val url = "http://127.0.0.1:${server.address.port}"
            val api = YangXiaApiClient(allowTailscale = { false }, httpTrust = trustedHttp(url))
            for ((index, item) in cases.withIndex()) {
                val error = runCatching { api.patchPlayback(url, "test", base, change) }.exceptionOrNull()
                assertNotNull(error)
                if (item.first >= 400) assertEquals(item.first, (error as ApiHttpException).status)
                assertEquals(index + 1, received.size)
            }
        } finally { server.stop(0) }
    }
}
