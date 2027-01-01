package com.yangxia.app.audio

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import com.yangxia.app.audio.RecordedExplanation.Companion.RATE
import com.yangxia.app.data.VoiceScriptSpec

/** 与真机建轨共用的检查。进程恢复只能从该稿本的独立句首进入，不能从尾部留白起播。 */
internal class RecordingWindow(private val spec: VoiceScriptSpec, pcmBytes: Int) {
    init { require(pcmBytes == spec.pcmBytes) { "讲解与受控稿本的采样数不符" } }

    fun startFrame(second: Int): Int {
        require(second == 0 || second in spec.independentSentences)
        return second * RATE
    }

    fun remainingMillis(firstSecond: Int, playedFrames: Int): Long {
        val remaining = spec.totalSeconds.toLong() * RATE - startFrame(firstSecond) - playedFrames
        require(playedFrames >= 0 && remaining > 0)
        return (remaining * 1000 + RATE - 1) / RATE
    }
}

/** 单独的原速静态长音轨。创建及完整写入均在 IO 线程，之后只在播放服务主线程操作。 */
internal class RecordedPcmTrack private constructor(
    private val track: AudioTrack,
    private val focus: AudioFocusHelper,
    private val window: RecordingWindow,
) : ExplanationOutput {
    private var firstSecond = 0
    private var closed = false
    private var ownsFocus = false

    override fun play(fromSecond: Int?, volume: Int): Boolean {
        if (closed || volume <= 0) return false
        return runCatching {
            if (fromSecond == null) {
                check(track.playState == AudioTrack.PLAYSTATE_PAUSED)
            } else {
                check(track.setPlaybackHeadPosition(window.startFrame(fromSecond)) == AudioTrack.SUCCESS)
                firstSecond = fromSecond
            }
            check(track.setVolume((volume / 100f).coerceIn(0f, 1f)) == AudioTrack.SUCCESS)
            val remaining = window.remainingMillis(firstSecond, track.playbackHeadPosition)
            check(focus.requestDuckFor(remaining))
            ownsFocus = true
            track.play()
            check(track.playState == AudioTrack.PLAYSTATE_PLAYING)
            true
        }.onFailure { stop() }.getOrDefault(false)
    }

    override fun playedFrames(): Int? = runCatching {
        if (track.playState == AudioTrack.PLAYSTATE_PLAYING) track.playbackHeadPosition else null
    }.getOrNull()

    override fun pause() = runCatching {
        track.pause()
        track.playState == AudioTrack.PLAYSTATE_PAUSED
    }.getOrDefault(false)

    override fun stop() {
        if (closed) return
        runCatching { track.stop() }
        if (ownsFocus) focus.abandonNow()
        ownsFocus = false
    }

    override fun close() {
        if (closed) return
        if (ownsFocus) stop()
        closed = true
        runCatching { track.release() }
    }

    companion object {
        fun prepare(pcm: ByteArray, focus: AudioFocusHelper, spec: VoiceScriptSpec): RecordedPcmTrack {
            val window = RecordingWindow(spec, pcm.size)
            val track = AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build(),
                )
                .setAudioFormat(
                    AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(RATE).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build(),
                )
                .setTransferMode(AudioTrack.MODE_STATIC)
                .setBufferSizeInBytes(pcm.size)
                .build()
            try {
                check(track.write(pcm, 0, pcm.size) == pcm.size)
                return RecordedPcmTrack(track, focus, window)
            } catch (e: Throwable) {
                track.release()
                throw e
            }
        }
    }
}
