package com.yangxia.app.ui.screens

import android.media.AudioManager
import android.media.ToneGenerator
import com.yangxia.app.day.StretchStep
import com.yangxia.app.storage.DevicePrefs

internal data class StretchMoment(val checked: Long, val elapsed: Long, val phase: String, val end: Boolean)

/** 读回前的时钟只决定是否要核对。读回可能跨换气拍甚至跨结束点，不能补播过期相位。 */
internal suspend fun stretchMoment(
    step: StretchStep, base: Long, checked: Long, running: Boolean,
    clock: () -> Long, allowed: suspend () -> Boolean,
): StretchMoment? {
    val before = clock()
    val limit = step.seconds?.times(1000L)
    val check = checked < 0 || before - checked >= 1000 || running && limit != null && before - base >= limit
    if (check && !allowed()) return null
    val now = if (check) clock() else before
    val elapsed = if (running && limit != null) (now - base).coerceIn(0L, limit) else 0L
    val end = limit != null && elapsed >= limit
    val phase = if (!running || end) "" else step.phase((elapsed / 1000).toInt())
    return StretchMoment(if (check) now else checked, elapsed, phase, end)
}

/** 保留原计时器的音色。旧课及热身不参与本次章节与偏好适配。 */
internal data class StretchVolumes(val end: Int, val breath: Int, val original: Boolean = false) {
    companion object {
        fun select(chaptered: Boolean, device: DevicePrefs?, breathFloor: Boolean): StretchVolumes {
            if (!chaptered) return StretchVolumes(65, 65, original = true)
            return StretchVolumes(
                (device?.cueVol ?: 0).coerceIn(0, 100),
                (device?.breathVol ?: 0).coerceIn(if (breathFloor) 15 else 0, 100),
            )
        }
    }
}

internal interface StretchOutput {
    fun play(tone: Int, milliseconds: Int): Boolean
    fun stop()
    fun release()
}

private class AndroidStretchOutput(volume: Int) : StretchOutput {
    private val generator = ToneGenerator(AudioManager.STREAM_MUSIC, volume)
    override fun play(tone: Int, milliseconds: Int) = generator.startTone(tone, milliseconds)
    override fun stop() = generator.stopTone()
    override fun release() = generator.release()
}

/** 每个位置独有。暂停后在同一呼吸相位继续时不重播，退出后迟到的核对也不能出声。 */
internal class StretchGuideSound(
    private val volumes: StretchVolumes,
    private val output: (Int) -> StretchOutput = ::AndroidStretchOutput,
) {
    private var playing: Any? = null
    private var lastPhase = ""
    private var closed = false
    private var speaker: StretchOutput? = null
    private var level = 0

    fun begin(): Any? {
        if (closed) return null
        return Any().also { playing = it }
    }

    fun current(turn: Any) = playing === turn

    fun pause() {
        playing = null
        runCatching { speaker?.stop() }
    }

    fun close() {
        if (closed) return
        closed = true
        pause()
        release()
    }

    private fun release() {
        runCatching { speaker?.release() }
        speaker = null
    }

    /** false 只表示实际尝试发声失败，静音、过期和本来没有方向均不补播。 */
    fun tick(turn: Any, phase: String, ended: Boolean): Boolean {
        if (turn !== playing) return true
        if (ended) {
            playing = null
            return emit(volumes.end, ToneGenerator.TONE_PROP_ACK, 450)
        }
        if (phase == lastPhase) return true
        lastPhase = phase
        return when (phase) {
            "吸气" -> emit(volumes.breath, ToneGenerator.TONE_PROP_BEEP, 140)
            // 原生双声为 35 + 200 + 35 毫秒。只给既定的呼气拍留完整双声。
            "呼气" -> emit(volumes.breath, ToneGenerator.TONE_PROP_BEEP2, if (volumes.original) 140 else 270)
            else -> true
        }
    }

    private fun emit(volume: Int, tone: Int, duration: Int): Boolean {
        if (volume == 0) return true
        return runCatching {
            if (level != volume) release()
            val player = speaker ?: output(volume).also { speaker = it; level = volume }
            player.play(tone, duration)
        }.getOrDefault(false)
    }
}
