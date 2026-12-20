package com.yangxia.app

import com.yangxia.app.audio.ExplanationOutput
import com.yangxia.app.audio.RecordedExplanation
import com.yangxia.app.audio.permitsNarration
import com.yangxia.app.player.PlaybackSettingsDto
import com.yangxia.app.player.TimelineEventDto
import org.junit.Assert.*
import org.junit.Test

class RecordedExplanationTest {
    private val start = 60.08
    private val first = TimelineEventDto(time = start, state = "explain", phaseGroup = "ex-0-explain",
        itemIndex = 0, narration = "讲解样例")
    private var allowed = true
    private val output = object : ExplanationOutput {
        var frames: Int? = 0
        var pauses = 0
        var stops = 0
        var canPlay = true
        var canPause = true
        val requests = mutableListOf<Int?>()
        override fun play(fromSecond: Int?, volume: Int): Boolean {
            requests.add(fromSecond)
            return canPlay
        }
        override fun pause(): Boolean {
            pauses++
            return canPause
        }
        override fun playedFrames() = frames
        override fun stop() { stops++ }
        override fun close() {}
    }
    private val voice = RecordedExplanation("rev", first, output) { allowed }

    @Test fun settingsAndPermissionPrecedeLocalPlayback() {
        val standard = PlaybackSettingsDto()
        assertTrue(permitsNarration(standard, false))
        assertFalse(permitsNarration(standard, true))
        assertFalse(permitsNarration(standard.copy(voiceVolume = 0), false))
        assertFalse(permitsNarration(standard.copy(voiceEngine = "embedded"), false))
        assertFalse(voice.start(first, start, 0))
        assertFalse(voice.start(first.copy(state = "breathing"), start, 70))
        assertFalse(voice.start(first.copy(itemIndex = 1), start, 70))
        assertFalse(voice.start(first.copy(phaseGroup = "ex-1-explain"), start, 70))
        assertFalse(voice.start(first.copy(narration = null), start, 70))
        assertFalse(voice.start(first, start + 0.8, 70))
        allowed = false
        assertFalse(voice.start(first, start, 70))
        assertTrue(output.requests.isEmpty())
    }

    @Test fun pauseResumesOriginalHeadAndNeverRewindsTheSentence() {
        assertTrue(voice.start(first, start, 50))
        output.frames = 36 * RecordedExplanation.RATE
        voice.tick(start + 36.0)
        assertEquals("playing", voice.state)
        voice.pause(start + 36.1)
        assertEquals("paused", voice.state)
        voice.resume()
        assertEquals(listOf(0, null), output.requests)
        assertEquals(1, output.pauses)
        voice.leave()
        assertNull(voice.state)
        assertEquals(1, output.stops)
        voice.resume()
        assertEquals(2, output.requests.size)
    }

    @Test fun lostPermissionDoesNotReleasePausedAudioOnContinue() {
        assertTrue(voice.start(first, start, 50))
        voice.pause(start + 0.1)
        allowed = false
        voice.resume()
        assertEquals("revoked", voice.state)
        assertEquals(listOf(0), output.requests)
    }

    @Test fun recoveryNeverStartsAtTheLevelConditionOrInsideANegation() {
        for ((elapsed, expected) in listOf(3.0 to 18, 17.5 to 18, 24.5 to 30, 32.0 to 35, 36.5 to 40, 42.0 to 43)) {
            output.frames = 0
            output.requests.clear()
            voice.restorePaused(start + elapsed, 70)
            assertEquals("paused", voice.state)
            voice.resume()
            assertEquals("waiting", voice.state)
            voice.tick(start + expected - 0.1)
            assertTrue(output.requests.isEmpty())
            voice.tick(start + expected + 0.04)
            assertEquals(listOf(expected), output.requests)
            assertEquals("playing", voice.state)
            voice.leave()
        }
        voice.restorePaused(start + 46, 70)
        voice.resume()
        assertEquals("text", voice.state)
    }

    @Test fun missingPausedTrackAndLateFrameCannotSpliceOrRush() {
        assertTrue(voice.start(first, start, 80))
        output.canPause = false
        voice.pause(start + 36)
        voice.resume()
        voice.tick(start + 41.3) // 错过 40 秒整句，不从“脚跟发力”的中间起播
        assertEquals("waiting", voice.state)
        voice.tick(start + 43.01)
        assertEquals(listOf(0, 43), output.requests)
        output.frames = null
        voice.tick(start + 43.2)
        assertEquals("text", voice.state)
        voice.tick(start + 49.2)
        assertEquals("text", voice.state)
    }

    @Test fun emptyStartupAndStalledOutputDoNotReportCompletion() {
        output.canPlay = false
        assertFalse(voice.start(first, start, 70))
        assertNull(voice.state)
        output.canPlay = true
        assertTrue(voice.start(first, start, 70))
        voice.tick(start + 1.0)
        assertEquals("text", voice.state)
        assertEquals(1, output.stops)
    }

    @Test fun anEarlyPlaybackHeadCannotFinishBeforeTheReminderWindowEnds() {
        // K60 在中断后从 40 秒整句恢复。设备已读到留白，但原课仍处于结束提醒。
        voice.restorePaused(start + 35.5, 60)
        voice.resume()
        voice.tick(start + 40.01)
        output.frames = RecordedExplanation.RATE * 9
        voice.tick(start + 48.97)
        assertEquals("playing", voice.state)
        assertEquals(0, output.stops)
        voice.tick(start + 49.01)
        assertEquals("finished", voice.state)
        assertEquals(1, output.stops)
        assertEquals(listOf(40), output.requests)
    }

    @Test fun onlyActualAudioFramesCompleteTheNarrationAndLeaveTheFinalSecondQuiet() {
        voice.restorePaused(start + 42.0, 60)
        voice.resume()
        voice.tick(start + 43.01)
        output.frames = RecordedExplanation.RATE * 6 - 1
        voice.tick(start + 49.03)
        assertEquals("playing", voice.state)
        output.frames = RecordedExplanation.RATE * 6
        voice.tick(start + 49.07)
        assertEquals("finished", voice.state)
        assertEquals(1, output.stops)
        voice.tick(start + 49.9)
        assertEquals("finished", voice.state)
        assertEquals(listOf(43), output.requests)
    }
}
