package com.yangxia.app.service

import android.os.SystemClock
import com.yangxia.app.audio.AndroidAudioEngine
import com.yangxia.app.audio.OnlineShortPlayback
import com.yangxia.app.audio.OfflinePhrase
import com.yangxia.app.player.LiveViewMath
import com.yangxia.app.player.PlaybackSettingsDto
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.player.TimelineEventDto
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlin.math.roundToInt
import kotlin.math.roundToLong

/** 只有新版动作口令保留微小的非零音量。旧课、休息及教学沿用原取整和方向音兜底。 */
internal fun workoutVoiceVolume(volume: Int, scale: Double, newAction: Boolean): Int =
    if (volume <= 0 || scale <= 0.0 || !scale.isFinite()) 0
    else (volume * scale).roundToInt().coerceIn(if (newAction) 1 else 0, 100)

internal fun TimelineEventDto.shouldVibrate(enabled: Boolean): Boolean =
    enabled && cueType != "none" && (cueType == "rep" || cueType == "count-go" || isSetFinalRep)

/** 试听和跟练共用同一拍，计次、讲解和振动仍只由跟练服务处理。 */
internal fun playWorkoutSound(
    engine: AndroidAudioEngine,
    plan: PlayerPlanResultDto,
    index: Int,
    settings: PlaybackSettingsDto,
    forceOffline: Boolean,
    elapsed: Double,
    failed: (() -> Unit)? = null,
    stillOnBeat: () -> Boolean,
) {
    val events = plan.timeline.events
    val ev = events[index]
    val late = (elapsed - ev.time).coerceAtLeast(0.0)
    if (plan.speech != null && ev.state == "action" && late > 0.15) {
        failed?.invoke()
        return
    }
    if (ev.cueType != "none") {
        engine.playCue(ev.cueType, ev.style.ifBlank { settings.sound },
            ev.isLastThree, ev.isSetFinalRep, settings.soundVolume)
    }
    val vol = workoutVoiceVolume(settings.voiceVolume, ev.voiceVolScale, plan.speech != null && ev.state == "action")
    val wantsVoice = vol > 0 && (!ev.voice.isNullOrBlank() || !ev.voiceTokens.isNullOrEmpty())
    val canSpeak = wantsVoice && engine.activeShort() != null
    val signal = workoutBreathCue(plan, ev, settings.breathVolume, !canSpeak)
    if (signal != null) engine.playBreathPluck(signal.direction, signal.rest, signal.volume)
    if (!canSpeak) {
        if (wantsVoice) failed?.invoke()
        return
    }
    val backup = if (signal == null) workoutBreathCue(plan, ev, settings.breathVolume, true) else null
    val unavailable: (() -> Unit)? = if (failed == null && backup == null) null else {
        {
            if (backup != null && stillOnBeat()) {
                engine.playBreathPluck(backup.direction, backup.rest, backup.volume)
            }
            failed?.invoke()
        }
    }
    val bpm = if (ev.bpm > 0) ev.bpm else settings.bpm
    val second = ev.voice2
    val online = engine.activeOnlineShort()
    if (online != null) {
        // 单个短词可用至下一处人声；同拍两句只用既有的组间留白。不能把无声细拍错当截字点。
        val end = if (second != null) events.getOrNull(index + 1)?.time else {
            var i = index + 1
            while (i < events.size && events[i].voiceTokens.isNullOrEmpty() &&
                events[i].voice.isNullOrBlank() && events[i].narration.isNullOrBlank()) i++
            events.getOrNull(i)?.time
        }
        val window = (end ?: plan.timeline.totalDuration) - ev.time
        val accepted = engine.speakOnlineBeat(online, (late * 1000).roundToLong(), window, stillOnBeat, unavailable) { bank ->
            if (second == null) OfflinePhrase.prepare(bank.clips, ev.voiceTokens.orEmpty(), bank.sampleRate, bpm, vol, ev.voice)
            else OfflinePhrase.separated(bank.clips, ev.voiceTokens.orEmpty(), second.tokens, bank.sampleRate,
                bpm, vol, settings.voiceVolume, second.delay, window, ev.voice)
        }
        if (!accepted) unavailable?.invoke()
    } else if (second != null) {
        // 只有未领呼时的末次数字和“本组完成”可以共用组间留白。
        val window = (events.getOrNull(index + 1)?.time ?: plan.timeline.totalDuration) - ev.time
        if (!engine.speakSeparated(ev.voiceTokens.orEmpty(), second.tokens, bpm, vol,
                settings.voiceVolume, second.delay, window, (late * 1000).roundToLong(), unavailable, ev.voice)) {
            unavailable?.invoke()
        }
    } else {
        // 领呼和紧接着的倒数必须用可预核长度的原声，不能让系统队列抢占前后口令。
        val fixed = plan.speech != null && ev.state == "action" && (ev.view.lead || ev.isTimedMode)
        engine.speak(ev.voice, ev.voiceTokens, bpm, vol, forceOffline || settings.voiceEngine == "embedded" || fixed,
            unavailable)
    }
}

/** 首项首侧最多两次完整动作。按秒项仅取开头 6 秒，避开最后倒数和结束提示。 */
internal fun courseOpening(plan: PlayerPlanResultDto): IntRange? {
    val events = plan.timeline.events
    val start = events.indexOfFirst { it.state == "action" }
    val first = events.getOrNull(start) ?: return null
    if (first.itemIndex != 0 || plan.course.coaching?.manualStand != null) return null
    var end = start - 1
    var reps = 0
    for (i in start..events.lastIndex) {
        val e = events[i]
        if (e.itemIndex != first.itemIndex || e.phaseGroup != first.phaseGroup ||
            e.state != "action" || e.view.side != first.view.side || e.view.sideSwitch ||
            e.view.done || e.isSetFinalRep || e.time + e.beatDur - first.time > 12.0001) break
        if (first.isTimedMode) {
            if ((e.view.secLeft ?: 0) <= 5 || e.time + e.beatDur - first.time > 6.0001) break
            end = i
        } else if (e.cueType == "rep") {
            end = i
            if (++reps == 2) break
        }
    }
    return (start..end).takeIf { range -> range.any { !events[it].voiceTokens.isNullOrEmpty() } }
}

internal fun hasCourseOpening(plan: PlayerPlanResultDto): Boolean = courseOpening(plan) != null

/** 课前页独立的本机音频引擎。调用方在主线程持有朗读占用，离页、失焦或开练时取消。 */
internal suspend fun playCourseOpening(
    engine: AndroidAudioEngine, plan: PlayerPlanResultDto, settings: PlaybackSettingsDto,
    online: OnlineShortPlayback? = null,
): Boolean {
    val range = courseOpening(plan) ?: return false
    val prefs = LiveViewMath.enforceSafetyFloor(settings, plan.floor)
    if (prefs.voiceVolume <= 0) return false
    val opening = engine.activeShort() ?: return false
    if (opening.source !== online) return false
    val events = plan.timeline.events
    val context = currentCoroutineContext()
    val began = SystemClock.elapsedRealtime()
    val first = events[range.first].time
    fun elapsed() = (SystemClock.elapsedRealtime() - began) / 1000.0 + first
    var ok = true
    try {
        for (i in range) {
            val ev = events[i]
            delay(((ev.time - elapsed()) * 1000.0).roundToLong().coerceAtLeast(0L))
            context.ensureActive()
            if (!ok || elapsed() - ev.time > 0.15 || engine.activeShort() !== opening) return false
            playWorkoutSound(engine, plan, i, prefs, true, elapsed(), failed = { ok = false }) {
                context.isActive && elapsed() - ev.time in 0.0..0.15
            }
        }
        val last = events[range.last]
        delay(((last.time + last.beatDur - elapsed()) * 1000).roundToLong().coerceAtLeast(0L))
        return ok && engine.activeShort() === opening
    } finally {
        engine.stopAllPlayback()
    }
}
