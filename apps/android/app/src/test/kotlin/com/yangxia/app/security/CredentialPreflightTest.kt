package com.yangxia.app.security

import com.yangxia.app.data.preflightCredentials
import com.sun.net.httpserver.HttpServer
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.network.YangXiaApiClient
import com.yangxia.app.trustedHttp
import java.net.InetSocketAddress
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.*
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class CredentialPreflightTest {
    private fun failure(retryable: Boolean) = CredentialException(CredentialProblem("本机存储不可用", retryable))

    @Test fun timeoutAndImmediateRetryResponsesNeverResendCredentials() = runBlocking {
        val requests = CopyOnWriteArrayList<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { exchange ->
            exchange.requestBody.use { it.readBytes() }
            val path = exchange.requestURI.path
            requests.add(path)
            val status = if (path.endsWith("/login")) 408 else 503
            if (status == 503) exchange.responseHeaders.add("Retry-After", "0")
            exchange.sendResponseHeaders(status, -1)
            exchange.close()
        }
        server.start()
        try {
            val url = "http://127.0.0.1:${server.address.port}"
            val api = YangXiaApiClient(allowTailscale = { false }, httpTrust = trustedHttp(url))
            val login = runCatching { api.login(url, "fixture", "sample", "test") }.exceptionOrNull()
            val pair = runCatching { api.redeemPairCode(url, "sample", "test") }.exceptionOrNull()
            assertEquals(408, (login as ApiHttpException).status)
            assertEquals(503, (pair as ApiHttpException).status)
            assertEquals(listOf("/api/auth/login", "/api/auth/pair"), requests)
        } finally {
            server.stop(0)
        }
    }

    @Test fun onlyAnExplicitBackoffRetriesOnce() = runTest {
        var calls = 0
        preflightCredentials { if (++calls == 1) throw failure(true) }
        assertEquals(2, calls)
        assertEquals(5_000L, currentTime)

        calls = 0
        val cause = failure(true)
        val error = runCatching { preflightCredentials { calls++; throw cause } }.exceptionOrNull()
        assertSame(cause, error)
        assertEquals(2, calls)
        assertEquals(10_000L, currentTime)
    }

    @Test fun unclassifiedFailureDoesNotLoopOrProceed() = runTest {
        var calls = 0
        val cause = failure(false)
        val error = runCatching { preflightCredentials { calls++; throw cause } }.exceptionOrNull()
        assertSame(cause, error)
        assertEquals(1, calls)
        assertEquals(0L, currentTime)
    }

    @Test fun cancellationDuringBackoffStopsBeforeSecondAttempt() = runTest {
        var calls = 0
        val job = launch { preflightCredentials { calls++; throw failure(true) } }
        runCurrent()
        job.cancel()
        advanceUntilIdle()
        assertEquals(1, calls)
    }
}
