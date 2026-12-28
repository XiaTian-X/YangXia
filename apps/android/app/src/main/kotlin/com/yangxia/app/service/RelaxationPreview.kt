package com.yangxia.app.service

import android.content.Context
import androidx.annotation.MainThread
import com.yangxia.app.audio.LessonReader
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

/** 和原服务在同一进程的主线程交接，不调用开练、计时、缓存、录音授权或写入接口。 */
@MainThread
object RelaxationPreview {
    private var owner: String? = null
    private var blocked = true
    private var visible = false
    private val playback = PreviewPlayback { !blocked && !owner.isNullOrBlank() && occupiedReason() == null }
    internal val state = playback.state
    private val exit = MutableStateFlow(false)
    internal val exitRequested = exit.asStateFlow()

    internal fun occupiedReason(): String? = when {
        WorkoutPlaybackBus.isActiveWorkout() || WorkoutPlaybackBus.pendingStartPayload != null ->
            "正在跟练，请先回到原练习处理。"
        RelaxTimerService.occupied -> "已有计时进行中，请先回到原活动。"
        LessonReader.active -> "课前讲解还没有停止，请先回到原练习处理。"
        else -> null
    }

    internal fun update(key: String, limited: Boolean) {
        if (owner != key || limited || key.isBlank()) playback.stop()
        owner = key
        blocked = limited || key.isBlank()
    }

    internal fun foreground(value: Boolean) {
        visible = value
        if (!value && state.value.foregroundOnly) playback.pause()
    }

    internal fun select(track: PreviewTrack) = playback.stop(track)
    internal fun pause() = playback.pause()

    internal fun play(context: Context, key: String, clip: PreviewClip) {
        if (!visible || key != owner || exit.value) return
        playback.play(clip) { AndroidPreviewOutput(context.applicationContext, clip.track) }
    }

    internal fun exitFromNotification() {
        stop()
        exit.value = true
    }

    /** 换档、收回资格或切入正式训练时，先使原请求失效，再同步释放解码器与焦点。 */
    fun stop() {
        blocked = true
        owner = null
        playback.stop()
    }

    internal fun detach() {
        stop()
        visible = false
        exit.value = false
    }
}
