package com.yangxia.app

import com.yangxia.app.service.*
import org.junit.Assert.*
import org.junit.Test

class PreviewPlaybackTest {
    private var allowed = true
    private val session = PreviewPlayback { allowed }
    private val state get() = session.state.value

    private class Output(var focus: Boolean = true) : PreviewOutput {
        lateinit var turn: PreviewPlayback.Turn
        var starts = 0
        var releases = 0
        var ms = 0
        override fun prepare(turn: PreviewPlayback.Turn) { this.turn = turn }
        override fun start(): Boolean {
            if (!focus) return false
            starts++
            ms = turn.fromMs
            return true
        }
        override fun position() = ms
        override fun release() { releases++ }
    }

    private fun prepare(focus: Boolean = true): Output = Output(focus).also {
        session.play(PreviewClip(state.track, ready = true)) { it }
    }

    @Test fun cancellationAndReplacementRejectEveryLateCallback() {
        val first = prepare()
        session.stop(PreviewTrack.SCAN)
        val second = prepare()
        second.turn.ready(true)
        first.turn.apply { ready(true); interrupted(); fail(); ended(); tick() }
        assertEquals(0, first.starts)
        assertEquals(1, first.releases)
        assertEquals(PreviewTrack.SCAN, state.track)
        assertEquals(PreviewPhase.PLAYING, state.phase)
        session.stop()
        second.turn.ended()
        assertEquals(1, second.releases)
        assertEquals(PreviewPhase.IDLE, state.phase)
        assertEquals(0, state.position)
    }

    @Test fun onlyOnePendingRequestAndNoImplicitRestart() {
        val output = prepare()
        session.play(PreviewClip(state.track, ready = true)) { error("duplicate") }
        output.turn.ready(false)
        output.turn.ready(false)
        assertEquals(1, output.starts)
        assertTrue(state.foregroundOnly)
        output.turn.interrupted()
        output.turn.ready(true)
        assertEquals(PreviewPhase.INTERRUPTED, state.phase)
        assertEquals(1, output.releases)
    }

    @Test fun permissionOrPracticeChangeNeverStartsOrContinuesOldClip() {
        val first = prepare()
        allowed = false
        first.turn.ready(true)
        assertEquals(0, first.starts)
        assertEquals(1, first.releases)
        session.play(PreviewClip(state.track, ready = true)) { error("blocked") }
        allowed = true
        session.play(PreviewClip(state.track)) { error("not verified") }
        session.play(PreviewClip(PreviewTrack.B, ready = true)) { error("stale selection") }
        val second = prepare()
        second.turn.ready(true)
        allowed = false
        second.turn.tick()
        assertEquals(PreviewPhase.IDLE, state.phase)
        assertEquals(1, second.releases)
    }

    @Test fun deniedFocusDoesNotAdvanceOrDeliverCompletion() {
        val output = prepare(focus = false)
        output.turn.ready(true)
        output.turn.ended()
        assertEquals(PreviewPhase.FAILED, state.phase)
        assertEquals(0, state.position)
        assertEquals(1, output.releases)
    }

    @Test fun journalAndScanPauseUseActualMediaPositionNotWallTime() {
        for ((track, paused) in listOf(PreviewTrack.JOURNAL to 80_000, PreviewTrack.SCAN to 520_000)) {
            session.stop(track)
            val first = prepare()
            first.turn.ready(true)
            first.ms = paused - 60
            first.turn.tick()
            first.ms = paused
            session.pause()
            first.ms += 45_000
            first.turn.tick()
            assertEquals(PreviewPhase.PAUSED, state.phase)
            assertEquals(paused, state.position)
            val second = prepare()
            assertEquals(paused, second.turn.fromMs)
            second.turn.ready(true)
            second.turn.ended()
            assertEquals(1, second.releases)
            assertEquals(track.length, state.position)
            assertEquals(PreviewPhase.ENDED, state.phase)
            assertEquals(0, prepare().turn.fromMs)
        }
    }

    @Test fun regressingSamplesCannotRewindTheCurrentTurnOrItsPauseAndInterruptPosition() {
        for (interrupted in listOf(false, true)) {
            session.stop()
            val audio = prepare()
            audio.turn.ready(true)
            for ((sample, expected) in listOf(-1 to 0, 810 to 810, 803 to 810, 0 to 810, 950 to 950)) {
                audio.ms = sample
                audio.turn.tick()
                assertEquals(expected, state.position)
            }
            audio.ms = 740
            if (interrupted) audio.turn.interrupted() else session.pause()
            assertEquals(if (interrupted) PreviewPhase.INTERRUPTED else PreviewPhase.PAUSED, state.phase)
            assertEquals(950, state.position)
            val next = prepare()
            assertEquals(950, next.turn.fromMs)
            next.turn.ready(true)
            next.ms = 900
            next.turn.tick()
            assertEquals(950, state.position)
            next.ms = 1_020
            session.pause()
            assertEquals(1_020, state.position)
        }
    }

    @Test fun onlyAnExplicitReplayReentersTheDirectionalLeadIn() {
        for (track in listOf(PreviewTrack.MORNING, PreviewTrack.A, PreviewTrack.B)) {
            session.stop(track)
            val start = if (track.blind) 10_000 else 60_000
            val first = prepare()
            first.turn.ready(true)
            first.ms = start + 7_000
            first.turn.tick()
            session.pause()
            val replay = prepare()
            assertEquals(start + 7_000, state.position)
            replay.turn.ready(true)
            replay.ms = start - 220
            replay.turn.tick()
            assertEquals(start, state.position)
            assertTrue(state.preRoll)
            replay.ms = start
            replay.turn.tick()
            assertFalse(state.preRoll)
            replay.ms = start - 1
            replay.turn.tick()
            assertFalse(state.preRoll)
            assertEquals(start, state.position)
            replay.ms = start + 220
            replay.turn.tick()
            replay.ms = start - 5
            replay.turn.interrupted()
            assertEquals(start + 220, state.position)
            assertEquals(start, state.resumeAt)
        }
    }

    @Test fun clampingAtTheEndDoesNotCompleteOrConstrainTheNextSession() {
        val audio = prepare()
        audio.turn.ready(true)
        audio.ms = Int.MAX_VALUE
        audio.turn.tick()
        audio.ms = Int.MIN_VALUE
        audio.turn.tick()
        assertEquals(PreviewTrack.JOURNAL.length, state.position)
        assertEquals(PreviewPhase.PLAYING, state.phase)
        audio.turn.ended()
        val restart = prepare()
        restart.turn.ready(true)
        assertEquals(0, state.position)
        restart.ms = 8_000
        restart.turn.tick()
        session.stop(PreviewTrack.SCAN)
        restart.turn.tick()
        assertEquals(PreviewState(PreviewTrack.SCAN), state)
        val scan = prepare()
        scan.turn.ready(true)
        scan.ms = 2_300
        scan.turn.tick()
        allowed = false
        scan.turn.tick()
        assertEquals(PreviewState(PreviewTrack.SCAN, PreviewPhase.IDLE, position = 0), state)
        assertEquals(1, scan.releases)
    }

    @Test fun morningSeekIsOnlyOnExplicitResumeAndNeverJumpsBackAnExtraCycle() {
        for (track in listOf(PreviewTrack.MORNING, PreviewTrack.A, PreviewTrack.B)) {
            val offset = if (track.blind) 0 else 50_000
            session.stop(track)
            val output = prepare()
            output.turn.ready(true)
            output.ms = offset + 17_000
            output.turn.interrupted()
            assertEquals(offset + 17_000, state.position)
            assertEquals(offset + 10_000, prepare().turn.fromMs)
            for (i in 0..17) {
                val start = offset + i * 10_000
                assertEquals(start, track.resumeAt(start))
                assertEquals(start, track.resumeAt(start + 9_999))
            }
        }
        assertEquals(49_999, PreviewTrack.MORNING.resumeAt(49_999))
        assertEquals(230_000, PreviewTrack.MORNING.resumeAt(230_000))
        assertEquals(232_111, PreviewTrack.MORNING.resumeAt(232_111))
    }

    @Test fun allDirectionalStartsKeepTheFirstFortyMilliseconds() {
        for (track in listOf(PreviewTrack.MORNING, PreviewTrack.A, PreviewTrack.B)) {
            for (cycle in 0..17) {
                val start = (if (track.blind) 0 else 50_000) + cycle * 10_000
                val seek = PreviewSeek(track, track.resumeAt(start + 7_000))
                assertEquals(start, seek.target)
                if (start == 0) {
                    assertEquals(0, seek.seekTo)
                    assertTrue(seek.accepts(0))
                    assertFalse(seek.accepts(1))
                } else {
                    assertEquals(start - 300, seek.seekTo)
                    assertTrue(seek.accepts(start - 450))
                    assertTrue(seek.accepts(start - 150))
                    assertFalse(seek.accepts(start - 451))
                    assertFalse(seek.accepts(start - 149))
                    assertFalse(seek.accepts(start))
                }
                for (late in listOf(1, 40, 149, 150)) assertFalse(seek.accepts(start + late))
            }
        }
        assertFalse(PreviewSeek(PreviewTrack.MORNING, 49_999).accepts(50_001))
        assertEquals(231_000, PreviewSeek(PreviewTrack.MORNING, 231_000).seekTo)
        assertEquals(80_000, PreviewSeek(PreviewTrack.JOURNAL, 80_000).seekTo)
        assertEquals(520_000, PreviewSeek(PreviewTrack.SCAN, 520_000).seekTo)
    }

    @Test fun interruptingTheMusicLeadInDoesNotJumpToThePreviousCycle() {
        session.stop(PreviewTrack.MORNING)
        val first = prepare()
        first.turn.ready(true)
        first.ms = 67_000
        session.pause()
        val again = prepare()
        again.turn.ready(true)
        again.ms = 59_801
        again.turn.tick()
        assertTrue(state.preRoll)
        assertEquals(60_000, state.position)
        again.turn.interrupted()
        assertEquals(60_000, state.resumeAt)
        val next = prepare()
        next.turn.ready(true)
        next.ms = 60_000
        next.turn.tick()
        assertFalse(state.preRoll)
        assertEquals(60_000, state.position)
    }

    @Test fun unsafeLandingReleasesOutputAndOnlyAllowsAnExplicitRestart() {
        session.stop(PreviewTrack.B)
        val first = prepare()
        first.turn.ready(true)
        first.ms = 17_000
        session.pause()
        val bad = prepare()
        assertEquals(9_700, bad.turn.seek.seekTo)
        bad.turn.seekFailed()
        bad.turn.ready(true)
        assertEquals(0, bad.starts)
        assertEquals(1, bad.releases)
        assertTrue(state.restartOnly)
        assertEquals(PreviewPhase.FAILED, state.phase)
        val restart = prepare()
        bad.turn.seekFailed()
        assertEquals(0, restart.turn.fromMs)
        assertEquals(0, restart.starts)
        assertFalse(state.restartOnly)
    }
}
