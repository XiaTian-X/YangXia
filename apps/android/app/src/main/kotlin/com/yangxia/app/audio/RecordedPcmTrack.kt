package com.yangxia.app.audio

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import com.yangxia.app.audio.RecordedExplanation.Companion.RATE

/** 单独的原速静态长音轨。创建及完整写入均在 IO 线程，之后只在播放服务主线程操作。 */
internal class RecordedPcmTrack private constructor(
    private val track: AudioTrack,
    private val focus: AudioFocusHelper,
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
                check(fromSecond in 0..48)
                check(track.setPlaybackHeadPosition(fromSecond * RATE) == AudioTrack.SUCCESS)
                firstSecond = fromSecond
            }
            check(track.setVolume((volume / 100f).coerceIn(0f, 1f)) == AudioTrack.SUCCESS)
            val remaining = (50 - firstSecond) * 1000L - track.playbackHeadPosition * 1000L / RATE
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
        fun prepare(pcm: ByteArray, focus: AudioFocusHelper): RecordedPcmTrack {
            require(pcm.size == RATE * 50 * 2)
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
                return RecordedPcmTrack(track, focus)
            } catch (e: Throwable) {
                track.release()
                throw e
            }
        }
    }
}
