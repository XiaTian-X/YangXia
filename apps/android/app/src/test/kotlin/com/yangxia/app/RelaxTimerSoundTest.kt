package com.yangxia.app

import android.media.ToneGenerator
import com.yangxia.app.day.Readiness
import com.yangxia.app.day.dayJson
import com.yangxia.app.service.*
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.screens.relaxBreathNotice
import com.yangxia.app.ui.screens.relaxEndNotice
import com.yangxia.app.ui.screens.DayWrites
import java.io.File
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test

/** 只记录计时输出请求，不把发出请求当作听到、完成或登记。 */
class RelaxTimerSoundTest {
    private data class Pulse(val volume: Int, val tone: Int, val ms: Int)
    private class Probe : TimerOutput {
        val heard = mutableListOf<Pulse>()
        var attempts = 0
        var ready = true
        var vibrating = 0
        var stops = 0
        var closed = 0
        var prepare = {}
        var valid: () -> Boolean = { false }
        override fun play(volume: Int, tone: Int, duration: Int, current: () -> Boolean): Boolean {
            attempts++
            valid = current
            prepare()
            if (!ready || !current()) return false
            heard += Pulse(volume, tone, duration)
            return true
        }
        override fun stopTone() { stops++ }
        override fun vibrate() { vibrating++ }
        override fun close() { closed++ }
    }

    private val source = File("../../../contracts/fixtures/data/rules.json").readText().let {
        val raw = dayJson.parseToJsonElement(it).jsonObject.getValue("readiness").jsonObject
            .getValue("byProduct").jsonObject.getValue("18-39岁-居家版")
        dayJson.decodeFromJsonElement(Readiness.serializer(), raw).relax
    }
    private val breathing = source.single { it.id == "breathe" }
    private val speaker = Probe()
    private var selected = true
    private var clock = 0L
    private val timer = RelaxTimerSound(speaker) { selected }.apply { update(TimerVolumes(DevicePrefs())) }
    private fun tick(time: Long): String {
        clock = time
        return timer.phase(time, breathing.inhaleSeconds, breathing.exhaleSeconds) { clock }
    }

    @Test fun originalBreathClockUsesFullDoubleAndSeparateEndLevelWithVoiceOff() {
        timer.update(TimerVolumes(DevicePrefs(voiceVol = 0, breathVol = 23, cueVol = 47, vibrate = false)))
        assertEquals(4, breathing.inhaleSeconds)
        assertEquals(6, breathing.exhaleSeconds)
        val seconds = checkNotNull(breathing.seconds)
        assertEquals(300, seconds)
        for (ms in 0L until seconds * 1000L step 125) {
            assertEquals(if (ms % 10000 < 4000) "吸气" else "呼气", tick(ms))
        }
        assertEquals(List(30) { listOf(
            Pulse(23, ToneGenerator.TONE_PROP_BEEP, 140), Pulse(23, ToneGenerator.TONE_PROP_BEEP2, 300),
        ) }.flatten(), speaker.heard)
        repeat(3) { timer.finish() }
        assertEquals(61, speaker.attempts)
        assertEquals(Pulse(47, ToneGenerator.TONE_PROP_ACK, 450), speaker.heard.last())
        assertEquals(1, speaker.vibrating)
    }

    @Test fun walkingHasNoPhasesEvenWithBreathingEnabledAndOnlyOneReminder() {
        val walks = source.filter { it.kind == "walk" && it.seconds != null }
        assertTrue(walks.any { it.id == "lunch" })
        for (walk in walks) {
            assertEquals("", timer.phase(0L, walk.inhaleSeconds, walk.exhaleSeconds) { 0L })
        }
        assertEquals(0, speaker.attempts)
        assertEquals(TimerVolumes(60, 70), TimerVolumes(DevicePrefs()))
        timer.update(TimerVolumes(DevicePrefs(breathVol = -1, cueVol = 101)))
        repeat(2) { timer.finish() }
        assertEquals(listOf(Pulse(100, ToneGenerator.TONE_PROP_ACK, 450)), speaker.heard)
        assertEquals(1, speaker.vibrating)
    }

    @Test fun bothVolumesZeroKeepTextAndIndependentVibrationWithoutAudioSetup() {
        val silent = DevicePrefs(breathVol = 0, cueVol = 0, vibrate = false)
        timer.update(TimerVolumes(silent))
        assertEquals("吸气", tick(1))
        assertEquals("呼气", tick(4010))
        timer.finish()
        assertEquals(0, speaker.attempts)
        assertFalse(timer.unavailable)
        assertEquals(1, speaker.vibrating)
        assertTrue(relaxEndNotice(silent).contains("到点提示音已关"))
        assertTrue(relaxEndNotice(silent).contains("关键节拍震动反馈"))
        assertFalse(relaxBreathNotice(silent).contains("双声"))
        assertTrue(relaxBreathNotice(silent).contains("亮屏"))
        assertTrue(relaxBreathNotice(silent.copy(breathVol = 1)).contains("双声呼气"))
    }

    @Test fun changingVolumeStopsTheActiveToneWithoutReplayingIt() {
        tick(0)
        timer.update(TimerVolumes(0, 70))
        assertEquals(1, speaker.stops)
        assertFalse(speaker.valid())
        tick(4000)
        timer.update(TimerVolumes(1, 0))
        tick(4001)
        assertEquals(1, speaker.attempts)
        tick(10000)
        assertEquals(1, speaker.heard.last().volume)
        timer.finish()
        assertEquals(2, speaker.attempts)
        assertEquals(1, speaker.vibrating)
    }

    @Test fun slowInitialReadAndMissedPhasesAreNotCaughtUp() {
        assertEquals("吸气", tick(3900))
        assertTrue(timer.unavailable)
        // 第一个计时秒剩 299 ms 不播，下一轮恰好剩 300 ms 可以播。
        assertEquals("呼气", tick(4701))
        assertEquals("呼气", tick(9600))
        assertEquals(0, speaker.attempts)
        assertEquals("呼气", tick(14700))
        assertEquals(Pulse(60, ToneGenerator.TONE_PROP_BEEP2, 300), speaker.heard.single())
        assertFalse(timer.unavailable)
        tick(14701)
        assertEquals(1, speaker.attempts)
        tick(24010)
        assertEquals(2, speaker.attempts)
    }

    @Test fun preparingAudioAcrossAnEdgeCannotIssueTheOldDirection() {
        speaker.prepare = { clock = 4001 }
        tick(10)
        assertTrue(speaker.heard.isEmpty())
        assertTrue(timer.unavailable)
        tick(4001)
        assertEquals(ToneGenerator.TONE_PROP_BEEP2, speaker.heard.single().tone)
        assertFalse(timer.unavailable)
        // 排入前还有 300 ms，准备完只剩 299 ms，不能再起音或在同一相位重试。
        speaker.prepare = { clock = 14701 }
        tick(14700)
        assertTrue(timer.unavailable)
        tick(14702)
        assertEquals(3, speaker.attempts)
        assertEquals(1, speaker.heard.size)
    }

    @Test fun focusDeniedOrInterruptedNeverRearmsTheSamePhaseOrRepeatsEnd() {
        speaker.ready = false
        tick(0)
        assertTrue(timer.unavailable)
        speaker.ready = true
        tick(200)
        assertTrue(speaker.heard.isEmpty())
        tick(4000)
        speaker.stopTone()
        tick(4010)
        assertEquals(1, speaker.heard.size)
        speaker.ready = false
        timer.finish()
        assertTrue(timer.unavailable)
        speaker.ready = true
        timer.finish()
        assertEquals(1, speaker.heard.size)
        assertEquals(1, speaker.vibrating)
    }

    @Test fun closedOrSupersededSessionsDropEvenPreparedTonesAndVibrations() {
        speaker.prepare = { selected = false }
        tick(0)
        timer.finish()
        assertTrue(speaker.heard.isEmpty())
        assertEquals(0, speaker.vibrating)
        repeat(2) { timer.close() }
        selected = true
        tick(4000)
        timer.finish()
        assertEquals(1, speaker.closed)
        assertEquals(1, speaker.attempts)
        assertEquals(0, speaker.vibrating)
    }

    @Test fun cancelledPendingStartAndOldRedeliveryCannotClearOrReviveAnotherTimer() {
        val requests = TimerRequests()
        var id = 0L
        fun enqueue(): Long {
            assertTrue(requests.request(true) { id = it; true })
            return id
        }
        val old = enqueue()
        requests.cancel()
        assertFalse(requests.take(old, true))
        val replaced = enqueue()
        val current = enqueue()
        assertFalse(requests.take(replaced, true))
        assertTrue(requests.take(current, true))
        assertFalse(requests.take(old, true))
        assertFalse(requests.take(current, true))
        assertTrue(requests.active(current))
        requests.cancel()
        assertFalse(requests.active(current))
        assertFalse(requests.take(current, true))
    }

    @Test fun backgroundOrFailedRequestsCannotLaunchEvenWhenVisibilityReturns() {
        val requests = TimerRequests()
        assertFalse(requests.request(false) { error("后台不应发启动命令") })
        var id = 0L
        assertTrue(requests.request(true) { id = it; true })
        assertFalse(requests.take(id, false))
        assertFalse(requests.take(id, true))
        assertFalse(requests.active(id))
        assertFalse(requests.request(true) { id = it; false })
        assertFalse(requests.take(id, true))
    }

    @Test fun sentIsNotRunningAndTheOriginalButtonCanRetryAfterLeaving() {
        val requests = TimerRequests()
        val writes = DayWrites()
        val day = listOf("owner", "profile", "2026-11-04")
        var id = 0L
        fun click() = writes.beginTimer(day, "noon", "lunch", true) { reply ->
            requests.request(true, reply) { id = it; true }
        }
        click()
        val old = id
        assertTrue(writes.timerAttempt!!.pending)
        assertTrue(writes.localStarts.isEmpty())
        requests.declinePending()
        assertFalse(writes.timerAttempt!!.pending)
        assertFalse(requests.take(old, true))
        assertTrue(writes.localStarts.isEmpty())
        click()
        requests.declinePending(old)
        requests.ended(old)
        assertTrue(requests.take(id, true))
        requests.declinePending()
        assertTrue(writes.timerAttempt!!.pending)
        requests.started(id)
        assertNull(writes.timerAttempt)
        assertEquals(setOf("noon"), writes.localStarts[day])
        requests.ended(id)
        assertNull(writes.timerAttempt)
    }

    @Test fun failedStartsCanBeReportedOnceButCancellationAndAStoppedCountdownAreSilent() {
        val requests = TimerRequests()
        val replies = mutableListOf<TimerStartResult>()
        var last = 0L
        fun send() = requests.request(true, { replies.add(it) }) { last = it; true }
        assertTrue(send())
        assertFalse(requests.take(last, false))
        assertFalse(requests.take(last, true))
        assertTrue(send())
        assertTrue(requests.take(last, true))
        requests.ended(last) // 前台服务或当天核对未通过，第一帧尚未出现
        requests.ended(last)
        assertTrue(send())
        requests.cancel()
        assertTrue(send())
        assertTrue(requests.take(last, true))
        requests.started(last)
        requests.started(last)
        requests.ended(last)
        assertEquals(listOf(TimerStartResult.DECLINED, TimerStartResult.DECLINED,
            TimerStartResult.CANCELLED, TimerStartResult.RUNNING), replies)
    }

    @Test fun differentActivityAndLogoutCannotInheritLateFeedbackOrOfflineStarts() {
        val writes = DayWrites()
        val day = listOf("owner", "profile", "2026-11-04")
        lateinit var first: (TimerStartResult) -> Unit
        lateinit var second: (TimerStartResult) -> Unit
        writes.beginTimer(day, "noon", "lunch", true) { first = it; true }
        writes.beginTimer(day, "night", "walk", true) { second = it; true }
        first(TimerStartResult.DECLINED)
        assertTrue(writes.timerAttempt!!.pending)
        assertEquals("night", writes.timerAttempt!!.slot)
        writes.clear()
        second(TimerStartResult.RUNNING)
        assertNull(writes.timerAttempt)
        assertTrue(writes.localStarts.isEmpty())
        writes.beginTimer(day, null, "breathe", false) { false }
        assertFalse(writes.timerAttempt!!.pending)
    }

    @Test fun stoppedDuringEndSetupDoesNotVibrateOrRestartOnLateAlarm() {
        speaker.prepare = { timer.close() }
        timer.finish()
        timer.finish()
        assertEquals(1, speaker.attempts)
        assertTrue(speaker.heard.isEmpty())
        assertEquals(0, speaker.vibrating)
    }
}
