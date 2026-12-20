package com.yangxia.app.audio

import com.yangxia.app.audio.ShortSpeechGate.Failure
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ShortSpeechGateTest {
    @Test fun eitherSynchronousOrAsyncRejectionClaimsTheOnlyFallback() {
        val gate = ShortSpeechGate()
        for (sync in listOf(false, true)) for (delay in listOf(0L, 1L, 150L)) {
            gate.begin("a", 1_000)
            assertEquals(Failure.FALLBACK, gate.takeFailure("a", 1_000 + delay, sync))
            assertEquals(Failure.IGNORE, gate.takeFailure("a", 1_000 + delay, !sync))
        }
    }

    @Test fun lateAsyncFailureIsIgnoredButBlockingRefusalReturnsControlWithoutReplaying() {
        val gate = ShortSpeechGate()
        gate.begin("a", 100)
        assertEquals(Failure.IGNORE, gate.takeFailure("a", 251, false))
        gate.begin("b", 100)
        assertEquals(Failure.UNAVAILABLE, gate.takeFailure("b", 251, true))
        assertEquals(Failure.IGNORE, gate.takeFailure("b", 252, false))
    }

    @Test fun aStartedCancelledOrSupersededUtteranceCannotBeReplayed() {
        val gate = ShortSpeechGate()
        gate.begin("a", 0)
        gate.consumed("a")
        assertEquals(Failure.IGNORE, gate.takeFailure("a", 1, false))
        gate.begin("b", 20)
        gate.clear()
        assertEquals(Failure.IGNORE, gate.takeFailure("b", 21, false))
        gate.begin("c", 40)
        gate.begin("d", 50)
        gate.consumed("c")
        assertEquals(Failure.IGNORE, gate.takeFailure("c", 51, false))
        assertEquals(Failure.FALLBACK, gate.takeFailure("d", 52, false))
        gate.begin("e", 300)
        assertEquals(Failure.IGNORE, gate.takeFailure("e", 299, false))
    }
}

class ShortPcmGateTest {
    @Test fun rejectedBuildAndShortWriteCanOnlyReportBeforePlayAndOnlyOnce() {
        for (failure in listOf("build", "short", "error", "empty", "uninitialized", "play")) {
            val gate = ShortPcmGate()
            val request = gate.issue(7, 100)
            val result = runCatching {
                if (failure == "build") error("模拟建轨失败")
                val written = when (failure) {
                    "short" -> 9
                    "error" -> -1
                    "empty" -> 0
                    else -> 10
                }
                request.verifyWrite(written, 10, failure != "uninitialized")
                gate.clear()
                error("模拟 play 调用后异常")
            }
            assertTrue(result.isFailure)
            assertEquals(failure, failure != "play", gate.takeFailure(request, 7, 250))
            assertFalse(gate.takeFailure(request, 7, 250))
        }
    }

    @Test fun mainThreadRechecksGenerationReplacementAndElapsedTime() {
        val gate = ShortPcmGate()
        val first = gate.issue(7, 100)
        val next = gate.issue(7, 100)
        assertFalse(gate.isCurrent(first, 7))
        assertFalse(gate.takeFailure(first, 7, 101))
        assertTrue(gate.isCurrent(next, 7))
        assertFalse(gate.takeFailure(next, 8, 102))
        gate.clear()
        assertFalse(gate.takeFailure(next, 7, 103))
        assertFalse(gate.takeFailure(gate.issue(8, 120), 8, 271))
        assertFalse(gate.takeFailure(gate.issue(8, 300), 8, 299))
    }
}
