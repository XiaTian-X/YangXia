package com.yangxia.app.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.AudioRouting
import android.media.MediaMetadataRetriever
import android.media.MediaPlayer
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import androidx.core.content.ContextCompat

/** 调用方在 IO 线程核验 APK 里的只读资源。只接受可直接打开的本地文件描述符。 */
internal fun readPreviewPack(context: Context): Map<PreviewTrack, PreviewClip> = PreviewPack.load(
    open = { context.assets.open("relaxation/$it") },
    duration = { name ->
        val metadata = MediaMetadataRetriever()
        try {
            context.assets.openFd("relaxation/$name").use {
                metadata.setDataSource(it.fileDescriptor, it.startOffset, it.length)
            }
            metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)!!.toLong()
        } finally {
            metadata.release()
        }
    },
)

/** 每次播放（包括继续）独有解码器、焦点、路由监听、通知和回调。暂停只保留媒体位置。 */
internal class AndroidPreviewOutput(
    private val context: Context,
    private val track: PreviewTrack,
) : PreviewOutput {
    private val main = Handler(Looper.getMainLooper())
    private val audio = context.getSystemService(AudioManager::class.java)
    private val attributes = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
    private lateinit var turn: PreviewPlayback.Turn
    private var player: MediaPlayer? = null
    private var lease: RelaxationPreviewService.Lease? = null
    private var focus: AudioFocusRequest? = null
    private var registered = false
    private var route: Int? = null
    private val routing = AudioRouting.OnRoutingChangedListener { source ->
        if (turn.live && source === player) {
            val previous = route
            route = source.routedDevice?.id
            if (previous != null && route != previous) turn.interrupted()
        }
    }
    private val noisy = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) turn.interrupted()
        }
    }
    private val timeout = Runnable {
        if (turn.fromMs > 0) turn.seekFailed() else turn.fail("准备时间过长，请重试。")
    }

    override fun prepare(turn: PreviewPlayback.Turn) {
        this.turn = turn
        main.postDelayed(timeout, 10_000)
        ContextCompat.registerReceiver(context, noisy, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
            ContextCompat.RECEIVER_NOT_EXPORTED)
        registered = true
        val mp = MediaPlayer()
        player = mp
        mp.setAudioAttributes(attributes)
        mp.setWakeMode(context, PowerManager.PARTIAL_WAKE_LOCK)
        mp.addOnRoutingChangedListener(routing, main)
        mp.setOnErrorListener { _, _, _ -> turn.fail(); true }
        mp.setOnCompletionListener { turn.ended() }
        mp.setOnPreparedListener {
            if (turn.live) runCatching {
                check(track.acceptsDuration(it.duration.toLong()))
                if (turn.fromMs == 0) requestControls()
                else {
                    it.setOnSeekCompleteListener { ready ->
                        if (turn.live) runCatching {
                            check(turn.seek.accepts(ready.currentPosition))
                            requestControls()
                        }.onFailure { turn.seekFailed() }
                    }
                    runCatching { it.seekTo(turn.seek.seekTo.toLong(), MediaPlayer.SEEK_CLOSEST) }
                        .onFailure { turn.seekFailed() }
                }
            }.onFailure { turn.fail() }
        }
        context.assets.openFd("relaxation/${track.file}").use { mp.setDataSource(it) }
        mp.prepareAsync()
    }

    private fun requestControls() {
        val notice = RelaxationPreviewService.Lease(context, turn)
        lease = notice
        notice.request()
    }

    override fun start(): Boolean {
        main.removeCallbacks(timeout)
        val mp = player ?: return false
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(attributes)
            .setWillPauseWhenDucked(true)
            .setOnAudioFocusChangeListener({ change ->
                if (change < 0) turn.interrupted()
            }, main).build()
        focus = request
        if (audio.requestAudioFocus(request) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED || !turn.live) return false
        // 申请后台控制和焦点不一定同步。出声前再次检查实际落点，含从音轨头直放的盲听首轮。
        if (!runCatching { turn.seek.accepts(mp.currentPosition) }.getOrDefault(false)) {
            turn.seekFailed()
            return false
        }
        mp.start()
        route = mp.routedDevice?.id
        main.post(ticker)
        return true
    }

    private val ticker = object : Runnable {
        var checks = 0
        override fun run() {
            if (!turn.live) return
            if (lease?.service != null && ++checks % 10 == 0 && !RelaxationPreviewService.available(context)) {
                turn.interrupted()
                return
            }
            turn.tick()
            if (turn.live) main.postDelayed(this, 100)
        }
    }

    override fun position() = checkNotNull(player).currentPosition

    override fun release() {
        main.removeCallbacksAndMessages(null)
        player?.let { mp ->
            player = null
            runCatching { mp.removeOnRoutingChangedListener(routing) }
            runCatching { mp.release() }
        }
        focus?.let { runCatching { audio.abandonAudioFocusRequest(it) } }
        if (registered) runCatching { context.unregisterReceiver(noisy) }
        lease?.close()
    }
}
