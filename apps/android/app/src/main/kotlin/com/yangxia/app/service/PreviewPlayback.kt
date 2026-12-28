package com.yangxia.app.service

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

internal enum class PreviewPhase { IDLE, PREPARING, PLAYING, PAUSED, INTERRUPTED, ENDED, FAILED }

/** 方向提示最短只有 40 ms。提前落在上一轮末尾的纯配乐区，不能把落在提示之后也算成功。 */
internal class PreviewSeek(track: PreviewTrack, val target: Int) {
    // 完整稿开场最后 300 ms 内暂停，也须保住 00:50 的第一声。盲听首轮从文件头直放。
    private val cue = when {
        track.blind && target in 1 until track.length -> target
        track == PreviewTrack.MORNING && target in 49_700 until 230_000 -> maxOf(50_000, target)
        else -> null
    }
    val seekTo = cue?.minus(300) ?: target
    val preRoll get() = cue != null
    fun accepts(actual: Int): Boolean = when {
        target == 0 -> actual == 0
        else -> actual >= 0 && actual in (seekTo - 150)..(seekTo + 150)
    }
}

internal data class PreviewState(
    val track: PreviewTrack = PreviewTrack.JOURNAL,
    val phase: PreviewPhase = PreviewPhase.IDLE,
    val position: Int = 0,
    val foregroundOnly: Boolean = false,
    val message: String? = null,
    val preRoll: Boolean = false,
    val restartOnly: Boolean = false,
) {
    val resumeAt get() = if (phase == PreviewPhase.ENDED || restartOnly) 0 else track.resumeAt(position)
    val active get() = phase == PreviewPhase.PLAYING || phase == PreviewPhase.PREPARING
}

/** 解码、通知、焦点的回调都在主线程，且只对发起它们的那次播放有效。 */
internal interface PreviewOutput {
    fun prepare(turn: PreviewPlayback.Turn)
    fun start(): Boolean
    fun position(): Int
    fun release()
}

internal class PreviewPlayback(private val allowed: () -> Boolean) {
    private val mutable = MutableStateFlow(PreviewState())
    val state = mutable.asStateFlow()
    private var now: PreviewState
        get() = mutable.value
        set(value) { mutable.value = value }

    private var current: Turn? = null

    fun stop(track: PreviewTrack = PreviewTrack.JOURNAL) {
        retire(PreviewState(track))
    }

    private fun retire(next: PreviewState) {
        val turn = current
        current = null
        turn?.output?.release()
        now = next
    }

    fun play(clip: PreviewClip, create: () -> PreviewOutput) {
        if (now.active || clip.track != now.track || !clip.ready || !allowed()) return
        val turn = Turn(create(), now.resumeAt)
        current = turn
        now = now.copy(phase = PreviewPhase.PREPARING, message = null, foregroundOnly = true, restartOnly = false)
        try {
            turn.output.prepare(turn)
        } catch (_: Exception) {
            turn.fail()
        }
    }

    // ready() 将进度设为本次起点。此后解码器回报的旧位置不能回拨已显示的进度或断点。
    private fun progress(sample: Int) = sample.coerceIn(now.position, now.track.length)

    fun pause(interrupted: Boolean = false) {
        val turn = current ?: return
        val at = if (now.phase == PreviewPhase.PLAYING) {
            runCatching { turn.output.position() }.getOrDefault(now.position)
        } else now.position
        retire(now.copy(
            position = progress(at),
            preRoll = false,
            phase = if (interrupted) PreviewPhase.INTERRUPTED else PreviewPhase.PAUSED,
        ))
    }

    inner class Turn(val output: PreviewOutput, val fromMs: Int) {
        val live get() = current === this
        val seek = PreviewSeek(now.track, fromMs)

        fun seekFailed() {
            if (!live) return
            val why = if (seek.preRoll) "无法保证听到完整的方向提示。" else "无法准确回到暂停位置。"
            retire(PreviewState(now.track, PreviewPhase.FAILED, message = why + "已停止，请从头试听。", restartOnly = true))
        }

        fun ready(background: Boolean) {
            if (!live || now.phase != PreviewPhase.PREPARING) return
            if (!allowed()) return stop(now.track)
            val started = runCatching { output.start() }.getOrDefault(false)
            if (!live) return
            if (!started) return fail("暂时无法播放，请检查声音输出后重试。")
            now = now.copy(phase = PreviewPhase.PLAYING, position = fromMs, foregroundOnly = !background, preRoll = seek.preRoll)
        }

        fun tick() {
            if (!live || now.phase != PreviewPhase.PLAYING) return
            if (!allowed()) return stop(now.track)
            val ms = runCatching { output.position() }.getOrElse { return fail() }
            // 只在第一次到达起点之前隐藏上一轮的字幕。越过起点后不再进入预备段。
            now = now.copy(position = progress(ms), preRoll = now.preRoll && ms < fromMs)
        }

        fun interrupted() {
            if (live) pause(interrupted = true)
        }

        fun fail(message: String = "这份样音暂时无法播放。") {
            if (live) retire(now.copy(phase = PreviewPhase.FAILED, message = message, preRoll = false))
        }

        fun ended() {
            if (live && now.phase == PreviewPhase.PLAYING) {
                retire(now.copy(phase = PreviewPhase.ENDED, position = now.track.length, preRoll = false))
            }
        }
    }
}
