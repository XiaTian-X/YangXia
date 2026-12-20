package com.yangxia.app.audio

import com.yangxia.app.player.PlaybackSettingsDto
import com.yangxia.app.player.TimelineEventDto
import java.io.Closeable

/** 只读播放位置和状态。暂停保留原轨，跳段、撤回和进程恢复决不能沿用一个猜测的位置。 */
internal interface ExplanationOutput : Closeable {
    fun play(fromSecond: Int?, volume: Int): Boolean
    fun playedFrames(): Int?
    fun pause(): Boolean
    fun stop()
}

internal fun permitsNarration(settings: PlaybackSettingsDto, forceOffline: Boolean) =
    settings.voiceVolume > 0 && !forceOffline && settings.voiceEngine != "embedded"

/**
 * 只接已按课程快照和段表核准的 T022-r1。时间均从原课讲解首拍起算，不能在此发开练事件或改课时。
 * 进程恢复后放弃不完整的上句。6 秒处依赖标准版与其他级别的对照，不能独立接入。
 */
internal class RecordedExplanation(
    val pin: String,
    private val first: TimelineEventDto,
    private val output: ExplanationOutput,
    private val allowed: () -> Boolean,
) : Closeable {
    private var volume = 0
    private var waitingFor: Int? = null
    private var offset = 0
    var state: String? = null
        private set

    fun matches(event: TimelineEventDto) = event.state == "explain" &&
        event.phaseGroup == first.phaseGroup && event.itemIndex == first.itemIndex

    fun valid() = runCatching { allowed() }.getOrDefault(false)

    /** 只在原首拍调用。未出声就失败，允许沿用原来的系统朗读或文字。 */
    fun start(event: TimelineEventDto, elapsed: Double, gain: Int): Boolean {
        if (!matches(event) || event != first || gain <= 0 || !valid() ||
            elapsed - first.time !in 0.0..START_TOLERANCE) return false
        volume = gain
        offset = 0
        waitingFor = null
        if (!output.play(0, gain)) return false
        state = "playing"
        return true
    }

    fun restorePaused(elapsed: Double, gain: Int) {
        volume = gain
        val local = elapsed - first.time
        waitingFor = if (local in 0.0..<50.0 && gain > 0) nextSentence(local) else null
        state = if (waitingFor == null) "text" else "paused"
    }

    fun pause(elapsed: Double) {
        if (state != null && elapsed - first.time !in 0.0..<50.0) return leave()
        if (state == "waiting") state = "paused"
        if (state != "playing") return
        if (output.pause()) state = "paused"
        else {
            output.stop()
            restorePaused(elapsed, volume)
        }
    }

    fun resume() {
        if (state != "paused") return
        state = when {
            !valid() -> "revoked"
            waitingFor != null -> "waiting"
            output.play(null, volume) -> "playing"
            else -> "text"
        }
    }

    /** 服务先检查许可。音频失败后本段不拼接系统朗读，不变速追赶，不改动播放游标。 */
    fun tick(elapsed: Double) {
        val local = elapsed - first.time
        if (state == "waiting") {
            val boundary = waitingFor ?: return
            if (local < boundary) return
            if (local - boundary > START_TOLERANCE) {
                waitingFor = nextSentence(local)
                if (waitingFor == null) state = "text"
                return
            }
            waitingFor = null
            offset = boundary
            state = if (valid() && output.play(boundary, volume)) "playing" else "text"
        }
        if (state != "playing") return
        // AudioTrack 的播放头只统计播过的帧，setPlaybackHeadPosition 的静态偏移需另加。
        val played = output.playedFrames()?.let { offset + it.toDouble() / RATE }
        state = when {
            played == null || local !in 0.0..<50.0 || kotlin.math.abs(played - local) > MAX_DRIFT -> "text"
            // K60 的播放头可能先于课程时钟进入静音区。两个时间都越过口播末尾才显示已播完。
            local >= 49.0 && played >= 49.0 -> "finished"
            else -> return
        }
        output.stop()
    }

    fun leave() {
        if (state != null) output.stop()
        state = null
        waitingFor = null
    }

    override fun close() = output.close()

    companion object {
        const val RATE = 44_100
        // 普通首拍的调度误差只容忍很短一段。超过此范围不允许推迟整句挤进下一段。
        private const val START_TOLERANCE = 0.15
        private const val MAX_DRIFT = 0.5
        private val INDEPENDENT_SENTENCES = intArrayOf(18, 30, 35, 40, 43)
        private fun nextSentence(local: Double) = INDEPENDENT_SENTENCES.firstOrNull { it > local }
    }
}
