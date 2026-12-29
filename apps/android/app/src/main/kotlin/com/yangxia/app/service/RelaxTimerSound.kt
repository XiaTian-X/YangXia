package com.yangxia.app.service

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import com.yangxia.app.storage.DevicePrefs

/** 独立计时没有跟练课的 coaching，既不借用正式课的下限，也不修改跟练设置。 */
internal data class TimerVolumes(val breath: Int, val end: Int) {
    constructor(prefs: DevicePrefs) : this(prefs.breathVol.coerceIn(0, 100), prefs.cueVol.coerceIn(0, 100))
}

internal interface TimerOutput {
    fun play(volume: Int, tone: Int, duration: Int, current: () -> Boolean): Boolean
    fun stopTone()
    fun vibrate()
    fun close()
}

/** 每个计时独有。计时仍按单调时钟走，迟到、静音、拒播的换气拍都不重试。 */
internal class RelaxTimerSound(
    private val output: TimerOutput,
    private val live: () -> Boolean,
) {
    private var lastBoundary = -1L
    private var finished = false
    private var closed = false
    private var levels: TimerVolumes? = null
    var unavailable = false
        private set

    fun update(next: TimerVolumes) {
        if (closed || levels == next) return
        if (levels != null && (if (finished) levels?.end != next.end else levels?.breath != next.breath)) {
            output.stopTone()
            unavailable = false
        }
        levels = next
    }

    /** 只在新相位的首个计时秒发声。唤醒跨过整轮时，即使文字相同也按当前轮判断。 */
    fun phase(elapsed: Long, inhale: Int, exhale: Int, clock: () -> Long): String {
        if (inhale <= 0 || exhale <= 0) return ""
        val within = elapsed % ((inhale.toLong() + exhale) * 1000)
        val breathingIn = within < inhale * 1000L
        val boundary = elapsed - within + if (breathingIn) 0 else inhale * 1000L
        if (!closed && !finished && live() && boundary > lastBoundary) {
            lastBoundary = boundary
            val volume = levels?.breath ?: 0
            val tone = if (breathingIn) ToneGenerator.TONE_PROP_BEEP else ToneGenerator.TONE_PROP_BEEP2
            // AOSP ToneGenerator.cpp 的双声为 40 + 200 + 40 ms，预留 300 ms，迟到截止也按此计算。
            val duration = if (breathingIn) 140 else 300
            fun current() = !closed && !finished && live() && levels?.breath == volume &&
                clock() - boundary in 0L..(1000L - duration)
            unavailable = volume > 0 && (!current() || !output.play(volume, tone, duration, ::current))
        }
        return if (breathingIn) "吸气" else "呼气"
    }

    /** 只在到点且已复核当前时段、身份之后调用。系统可能迟唤醒，原到点提醒仍只能发一次。 */
    fun finish() {
        if (closed || finished || !live()) return
        finished = true
        val volume = levels?.end ?: 0
        unavailable = volume > 0 && !output.play(volume, ToneGenerator.TONE_PROP_ACK, 450) {
            !closed && live() && levels?.end == volume
        }
        // 沿用独立计时的到点振动，不跟随正式跟练的「关键节拍震动反馈」。
        if (!closed && live()) output.vibrate()
    }

    fun close() {
        if (closed) return
        closed = true
        output.close()
    }
}

/** 只在出声时短暂申请焦点。打断即停，不排队、不在恢复焦点时补播。 */
internal class AndroidTimerOutput(context: Context) : TimerOutput {
    private val main = Handler(Looper.getMainLooper())
    private val audio = context.getSystemService(AudioManager::class.java)
    @Suppress("DEPRECATION")
    private val vibrator = context.getSystemService(Vibrator::class.java)
    private var vibrating = false
    private var focus: AudioFocusRequest? = null
    private var speaker: ToneGenerator? = null
    private var level = 0

    override fun play(volume: Int, tone: Int, duration: Int, current: () -> Boolean): Boolean {
        stopTone()
        val started = runCatching {
            if (level != volume) releaseSpeaker()
            val generator = speaker ?: ToneGenerator(AudioManager.STREAM_MUSIC, volume).also {
                speaker = it
                level = volume
            }
            if (!current()) return@runCatching false
            lateinit var request: AudioFocusRequest
            request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
                .setWillPauseWhenDucked(true)
                .setOnAudioFocusChangeListener({ change ->
                    if (change < 0 && focus === request) stopTone()
                }, main).build()
            focus = request
            if (audio.requestAudioFocus(request) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED ||
                focus !== request || !current() || !generator.startTone(tone, duration)) return@runCatching false
            main.postDelayed({ if (focus === request) stopTone() }, duration + 100L)
            true
        }.getOrDefault(false)
        if (!started) stopTone()
        return started
    }

    override fun stopTone() {
        main.removeCallbacksAndMessages(null)
        val previous = focus
        focus = null
        runCatching { speaker?.stopTone() }
        if (previous != null) runCatching { audio.abandonAudioFocusRequest(previous) }
    }

    private fun releaseSpeaker() {
        runCatching { speaker?.release() }
        speaker = null
    }

    override fun vibrate() {
        runCatching {
            vibrator?.vibrate(VibrationEffect.createOneShot(450, VibrationEffect.DEFAULT_AMPLITUDE))
            vibrating = true
        }
    }

    override fun close() {
        stopTone()
        releaseSpeaker()
        if (vibrating) runCatching { vibrator?.cancel() }
    }
}
