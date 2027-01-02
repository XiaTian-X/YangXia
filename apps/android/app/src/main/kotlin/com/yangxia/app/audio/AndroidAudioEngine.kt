package com.yangxia.app.audio

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import com.yangxia.app.data.VoiceScriptSpec
import com.yangxia.app.data.VoiceScripts
import java.io.Closeable
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import kotlin.math.max
import kotlin.math.min

/**
 * 架构 6.4 音频焦点防抖管理器：
 * - 申请 AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK 压低外部音乐；
 * - 带有 350ms 释放防抖尾窗，杜绝 1 秒一次报数节拍导致外部音乐反复抽搐。
 */
class AudioFocusHelper(context: Context, private val onLoss: () -> Unit = {}) {
    private val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private val handler = Handler(Looper.getMainLooper())
    private var active: AudioFocusRequest? = null
    private var releaseAt = 0L
    private val releaseRunnable = Runnable { abandonNow() }

    @Synchronized
    fun requestDuckFor(durationMs: Long): Boolean {
        if (active == null) {
            lateinit var request: AudioFocusRequest
            request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build(),
                )
                .setAcceptsDelayedFocusGain(false)
                .setWillPauseWhenDucked(true)
                .setOnAudioFocusChangeListener({ change ->
                    // 旧请求的迟到回调不能暂停下一段，重新获得焦点也不能替用户继续。
                    if (change < 0 && synchronized(this) { active === request }) {
                        abandonNow()
                        onLoss()
                    }
                }, handler)
                .build()
            val granted = runCatching { audioManager.requestAudioFocus(request) }.getOrNull()
            if (granted != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return false
            active = request
        }
        // 同拍的短提示音不能提前交还长讲解所需的焦点。
        releaseAt = max(releaseAt, SystemClock.uptimeMillis() + max(200L, durationMs) + 350L)
        handler.removeCallbacks(releaseRunnable)
        handler.postAtTime(releaseRunnable, releaseAt)
        return true
    }

    @Synchronized
    fun abandonNow() {
        handler.removeCallbacks(releaseRunnable)
        releaseAt = 0
        val previous = active ?: return
        active = null
        runCatching { audioManager.abandonAudioFocusRequest(previous) }
    }
}

/**
 * 架构 6.4 离线音效 + 27 词元兜底语音 + 系统中文 TTS 融合播报引擎：
 * - 启动一次解压 assets/audio/audio_pcm.gz 到内存 ShortArray（约 613 KB），播报零磁盘 I/O；
 * - 离线兜底采用 12ms 余弦交叉淡化拼接与高 BPM 采样率倍率加速，新语音到达立即打断旧语音防叠音；
 * - 系统 TTS 播报前强制 `text.replace("，", "")`，自动检测中文发音人并支持错误/超时降级与手动切换离线兜底。
 */
class AndroidAudioEngine(context: Context, enableTts: Boolean = true, onFocusLost: () -> Unit = {}) : Closeable {

    private val appContext = context.applicationContext
    private val focusHelper = AudioFocusHelper(appContext, onFocusLost)

    internal fun prepareRecording(pcm: ByteArray, spec: VoiceScriptSpec = VoiceScripts.T022_R1) =
        RecordedPcmTrack.prepare(pcm, focusHelper, spec)

    private val voiceExecutor = Executors.newSingleThreadExecutor { r -> Thread(r, "yangxia-voice").apply { isDaemon = true } }
    private val cueExecutor = Executors.newSingleThreadExecutor { r -> Thread(r, "yangxia-cue").apply { isDaemon = true } }
    private val releaseScheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "yangxia-audio-reap").apply { isDaemon = true }
    }

    private val voices = shortVoiceLibrary(appContext)
    private val baseline = voices.baseline
    private var selection: ShortContentSelection? = null
    private fun selected() = selection ?: voices.selection(appContext, null).also { selection = it }
    private var playingShort: ShortOutput? = null
    @Volatile private var systemShort: String? = null
    private val sampleRate get() = baseline.sampleRate
    private var activeVoiceTrack: AudioTrack? = null
    private val playingTracks = mutableSetOf<AudioTrack>()
    @Volatile private var generation = 0L

    val loadedClipCount: Int @Synchronized get() = (selection?.current()?.audio?.bank ?: baseline).clips.size

    /** 真机核对用。只读本机播放头，不能作为完成动作或听清口令的依据。 */
    @Synchronized
    internal fun shortVoiceFrames(): Int? = activeVoiceTrack?.let {
        if (it.playState == AudioTrack.PLAYSTATE_PLAYING) it.playbackHeadPosition else null
    }

    @Volatile private var tts: TextToSpeech? = null
    @Volatile var ttsChineseAvailable: Boolean = false
        private set

    /** 系统语音初始化有结果了（成功、失败或者不用系统语音）：培训期的课等它再开始计时，开头的原文才念得出来。 */
    @Volatile var ttsInitDone: Boolean = !enableTts
        private set

    private val vibrator: Vibrator? = runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            (appContext.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            appContext.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }
    }.getOrNull()

    init {
        if (enableTts) initTts()
    }

    private fun clearShort() {
        shortSpeech.clear()
        pcmGate.clear()
        activeVoiceTrack?.let { releaseTrack(it) }
        if (systemShort != null && !narrating) runCatching { tts?.stop() }
        systemShort = null
    }

    /** 仅在试听或开练前选择。单独重开一轮才能变更作用域。 */
    @Synchronized
    fun selectShortVoice(timbre: String?): Boolean {
        clearShort()
        selection = voices.selection(appContext, timbre)
        return selected().local()?.audio?.bank?.timbre != null
    }

    @Synchronized
    internal fun selectOnlineShort(playback: OnlineShortPlayback?): Boolean {
        clearShort()
        return selected().bind(playback)
    }

    /** 换用根基线后不能借原选项声称同声。去掉已失效的人声时不截断独立的提示音。 */
    @Synchronized
    internal fun activeShort(): ShortOutput? {
        val choice = selected()
        val playing = playingShort
        if (playing != null && !choice.retains(playing)) activeVoiceTrack?.let { releaseTrack(it) }
        return choice.current()
    }

    internal fun activeOnlineShort(): OnlineShortPlayback? = activeShort()?.source

    // 设置试听没有课程时钟。检查实际出声的本地或下载音轨，旧回调不能停止新音轨。
    private fun monitorShort(track: AudioTrack) {
        main.postDelayed({
            synchronized(this) {
                if (activeVoiceTrack === track) {
                    activeShort()
                    if (activeVoiceTrack === track) monitorShort(track)
                }
            }
        }, 33L)
    }

    private fun monitorSystemShort(id: String, output: ShortOutput) {
        main.postDelayed({
            synchronized(this) {
                if (systemShort == id && !narrating) {
                    if (selected().retains(output)) monitorSystemShort(id, output)
                    else {
                        systemShort = null
                        shortSpeech.clear()
                        runCatching { tts?.stop() }
                    }
                }
            }
        }, 33L)
    }

    private fun initTts() {
        runCatching {
            tts = TextToSpeech(appContext) { status ->
                if (status == TextToSpeech.SUCCESS) {
                    val engine = tts ?: return@TextToSpeech
                    val res = engine.setLanguage(Locale.SIMPLIFIED_CHINESE)
                    ttsChineseAvailable = res != TextToSpeech.LANG_MISSING_DATA && res != TextToSpeech.LANG_NOT_SUPPORTED
                    ttsInitDone = true
                    engine.setAudioAttributes(
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                            .build(),
                    )
                } else {
                    ttsChineseAvailable = false
                    ttsInitDone = true
                }
            }
        }.onFailure { ttsInitDone = true }
    }

    fun playCue(
        cueType: String,
        soundStyle: String,
        isLastThree: Boolean,
        isSetFinalRep: Boolean,
        volumePct: Int,
    ) {
        if (volumePct <= 0 || cueType == "none") return
        val key = when (cueType) {
            "intro-cue", "side-switch" -> "cue_intro"
            "count-321" -> "cue_count_321"
            "count-go" -> "cue_count_go"
            "up" -> when (soundStyle) {
                "marimba" -> "cue_up_marimba"
                "perc" -> "cue_up_perc"
                else -> "cue_up_bell"
            }
            "hold" -> "cue_hold"
            "sub" -> "cue_sub"
            "rep" -> when {
                isSetFinalRep -> "cue_rep_final"
                isLastThree -> "cue_rep_last3"
                else -> "cue_rep"
            }
            "rest-tick" -> "cue_rest_tick"
            else -> return
        }
        val pcm = baseline.clips[key] ?: return
        playShortPcmAsync(cueExecutor, pcm, sampleRate, volumePct / 100f)
    }

    fun playBreathPluck(direction: String, isRestPhase: Boolean, volumePct: Int) {
        if (volumePct <= 0) return
        val key = when {
            isRestPhase && direction == "inhale" -> "breath_rest_inhale"
            isRestPhase -> "breath_rest_exhale"
            direction == "inhale" -> "breath_action_inhale"
            else -> "breath_action_exhale"
        }
        val pcm = baseline.clips[key] ?: return
        playShortPcmAsync(cueExecutor, pcm, sampleRate, (volumePct / 100f).coerceIn(0f, 1f))
    }

    /** 正在用系统语音念讲解或呼吸练习的原文：这时短口令（吸、呼、数字）改走离线音频，不打断原文。 */
    @Volatile var narrating: Boolean = false
        private set
    @Volatile private var narrationId: String? = null
    private val shortSpeech = ShortSpeechGate()
    private val pcmGate = ShortPcmGate()
    private val main = Handler(Looper.getMainLooper())
    @Volatile internal var narrationCompleted = false
        private set

    @Synchronized
    private fun endNarration(id: String?, success: Boolean) {
        if (id == null || id != narrationId) return
        narrationId = null
        narrationCompleted = success
        narrating = false
    }

    /**
     * 阶段 9：念讲解、呼吸练习的原文（只有系统中文语音能念；没有就返回 false，画面照样显示、时间照留）。
     * 语速照常（1.0），不跟报数的节拍走。
     */
    @Synchronized
    fun speakNarration(text: String, volumePct: Int): Boolean {
        if (volumePct <= 0 || !ttsChineseAvailable || text.isBlank()) return false
        val engine = tts ?: return false
        val id = "narration-" + UUID.randomUUID().toString()
        shortSpeech.clear()
        pcmGate.clear()
        narrationCompleted = false
        if (systemShort != null) runCatching { engine.stop() }
        systemShort = null
        narrationId = id
        narrating = true
        engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {}
            override fun onDone(utteranceId: String?) = endNarration(utteranceId, true)
            override fun onStop(utteranceId: String?, interrupted: Boolean) = endNarration(utteranceId, false)
            @Deprecated("Deprecated in Android API")
            override fun onError(utteranceId: String?) = endNarration(utteranceId, false)
            override fun onError(utteranceId: String?, errorCode: Int) = endNarration(utteranceId, false)
        })
        engine.setSpeechRate(1.0f)
        if (!focusHelper.requestDuckFor(max(1000L, text.length * 250L))) {
            endNarration(id, false)
            return false
        }
        val bundle = android.os.Bundle().apply {
            putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, (volumePct / 100f).coerceIn(0f, 1f))
        }
        val ok = engine.speak(text.trim(), TextToSpeech.QUEUE_FLUSH, bundle, id) == TextToSpeech.SUCCESS
        if (!ok) endNarration(id, false)
        return ok
    }

    /** 讲解、呼吸练习那一段结束了，原文还没念完：停掉，不拖进下一组的准备和报数。 */
    @Synchronized
    fun stopNarration() {
        shortSpeech.clear()
        pcmGate.clear()
        narrationCompleted = false
        if (!narrating) return
        narrationId = null
        narrating = false
        runCatching { tts?.stop() }
    }

    /** 人声音量为零时不补播。调用方按原拍是否必须有换气提示决定是否传入兜底。 */
    @Synchronized
    fun speak(
        text: String?,
        tokens: List<String>?,
        bpm: Int,
        volumePct: Int,
        forceOffline: Boolean,
        onUnavailable: (() -> Unit)? = null,
    ) {
        shortSpeech.clear()
        pcmGate.clear()
        if (volumePct <= 0) return
        val since = SystemClock.elapsedRealtime()
        fun offline() {
            if (tokens.isNullOrEmpty() || !enqueuePhrase(tokens, bpm, volumePct, since, onUnavailable, text)) onUnavailable?.invoke()
        }
        val cleanText = text?.replace("，", "")?.trim().orEmpty()
        val engine = tts
        val output = activeShort()
        if (output == null) {
            onUnavailable?.invoke()
            return
        }
        if (output.source != null || output.audio.bank.useOffline(forceOffline, ttsChineseAvailable, narrating) ||
            cleanText.isEmpty() || engine == null) {
            offline()
            return
        }
        val utteranceId = UUID.randomUUID().toString()
        shortSpeech.begin(utteranceId, since)
        fun rejected(synchronous: Boolean) = synchronized(this) {
            when (shortSpeech.takeFailure(utteranceId, SystemClock.elapsedRealtime(), synchronous)) {
                ShortSpeechGate.Failure.FALLBACK -> offline()
                ShortSpeechGate.Failure.UNAVAILABLE -> onUnavailable?.invoke()
                ShortSpeechGate.Failure.IGNORE -> Unit
            }
        }
        val accepted = runCatching {
            val listener = object : UtteranceProgressListener() {
                override fun onStart(id: String?) = shortSpeech.consumed(id)
                override fun onDone(id: String?) = finished(id)
                override fun onStop(id: String?, interrupted: Boolean) = finished(id)
                private fun finished(id: String?) {
                    shortSpeech.consumed(id)
                    main.post { if (systemShort == id) systemShort = null }
                }
                @Deprecated("Deprecated in Android API")
                override fun onError(id: String?) = reject(id)
                override fun onError(id: String?, errorCode: Int) = reject(id)
                private fun reject(id: String?) {
                    if (id == utteranceId) main.post {
                        if (systemShort == id) systemShort = null
                        rejected(synchronous = false)
                    }
                }
            }
            check(engine.setOnUtteranceProgressListener(listener) == TextToSpeech.SUCCESS)
            val rate = (1.0 / OfflineAudioMixer.tempoScaleForBpm(bpm)).toFloat().coerceIn(0.95f, 1.35f)
            engine.setSpeechRate(rate)
            focusHelper.requestDuckFor(max(450L, cleanText.length * 160L))
            val bundle = android.os.Bundle().apply {
                putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, (volumePct / 100f).coerceIn(0f, 1f))
            }
            check(selected().retains(output))
            engine.speak(cleanText, TextToSpeech.QUEUE_FLUSH, bundle, utteranceId) == TextToSpeech.SUCCESS
        }.getOrDefault(false)
        if (accepted) {
            systemShort = utteranceId
            monitorSystemShort(utteranceId, output)
        } else rejected(synchronous = true)
    }

    /** true 仅表示整句已入队。停止与入队串行，停止前的异步准备不能跨过 generation 校验。 */
    @Synchronized
    fun speakOfflineTokens(
        tokens: List<String>, bpm: Int, volumePct: Int, onFailure: (() -> Unit)? = null,
    ): Boolean {
        shortSpeech.clear()
        pcmGate.clear()
        return enqueuePhrase(tokens, bpm, volumePct, SystemClock.elapsedRealtime(), onFailure)
    }

    private fun enqueuePhrase(
        tokens: List<String>,
        bpm: Int,
        volumePct: Int,
        since: Long,
        onFailure: (() -> Unit)?,
        wholeText: String? = null,
    ): Boolean {
        if (voiceExecutor.isShutdown) return false
        val output = activeShort() ?: return false
        val clips = output.audio.bank.clips
        val phrase = OfflinePhrase.prepare(clips, tokens, sampleRate, bpm, volumePct, wholeText) ?: return false
        return enqueuePrepared(phrase, since, onFailure, output)
    }

    /** 同拍的两段口令只申请一次播放。系统朗读没有可靠句长，不能连续两次 FLUSH。 */
    @Synchronized
    internal fun speakSeparated(
        first: List<String>, second: List<String>, bpm: Int,
        firstVolume: Int, secondVolume: Int, delay: Double, window: Double, lateMs: Long,
        onFailure: (() -> Unit)?, firstText: String? = null,
    ): Boolean {
        val since = SystemClock.elapsedRealtime() - lateMs
        if (voiceExecutor.isShutdown || lateMs !in 0L..150L) return false
        val output = selected().local() ?: return false
        val phrase = OfflinePhrase.separated(output.audio.bank.clips, first, second, sampleRate, bpm,
            firstVolume, secondVolume, delay, window, firstText) ?: return false
        shortSpeech.clear()
        val availableMs = ((window - phrase.pcm.size.toDouble() / phrase.rate) * 1000).toLong()
        return enqueuePrepared(phrase, since, onFailure, output, deadline = since + min(150L, availableMs))
    }

    /** 只在 play 前失败且本拍能容下完整内置时重试一次，绝不在已开声后重念。 */
    @Synchronized
    internal fun speakOnlineBeat(
        source: OnlineShortPlayback, lateMs: Long, window: Double, stillOnBeat: () -> Boolean,
        failed: (() -> Unit)?, prepare: (ShortVoiceBank) -> OfflinePhrase?,
    ): Boolean {
        if (voiceExecutor.isShutdown || lateMs !in 0L..150L) return false
        val since = SystemClock.elapsedRealtime() - lateMs
        shortSpeech.clear()
        pcmGate.clear()
        fun submit(output: ShortOutput, failure: (() -> Unit)?): Boolean {
            val phrase = prepare(output.audio.bank) ?: return false
            val deadline = since + (phrase.latestShortStart(window) ?: return false)
            if (SystemClock.elapsedRealtime() > deadline) return false
            return enqueuePrepared(phrase, since, failure, output, deadline)
        }
        fun fallback(): Boolean = stillOnBeat() && selected().local()?.let { submit(it, failed) } == true
        val output = activeShort() ?: return false
        if (output.source !== source) return output.source == null && fallback()
        return submit(output) {
            if (!fallback()) failed?.invoke()
        } || fallback()
    }

    private fun enqueuePrepared(
        phrase: OfflinePhrase, since: Long, onFailure: (() -> Unit)?, output: ShortOutput,
        deadline: Long? = null,
    ): Boolean {
        return try {
            if (!selected().retains(output)) return false
            val request = pcmGate.issue(generation, since)
            playShortPcmAsync(voiceExecutor, phrase.pcm, phrase.rate, phrase.gain, request, onFailure, deadline, output)
            true
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            pcmGate.clear()
            false
        }
    }

    fun vibrateTick(strong: Boolean = false) {
        val v = vibrator ?: return
        runCatching {
            val ms = if (strong) 45L else 20L
            val amp = if (strong) 180 else 110
            v.vibrate(VibrationEffect.createOneShot(ms, amp))
        }
    }

    @Synchronized
    fun stopAllPlayback() {
        generation++
        systemShort = null
        shortSpeech.clear()
        pcmGate.clear()
        narrationId = null
        narrating = false
        narrationCompleted = false
        runCatching { tts?.stop() }
        playingTracks.toList().forEach { releaseTrack(it) }
        focusHelper.abandonNow()
    }

    @Synchronized
    private fun releaseTrack(track: AudioTrack) {
        if (!playingTracks.remove(track)) return
        if (activeVoiceTrack === track) {
            activeVoiceTrack = null
            playingShort = null
        }
        runCatching { track.stop() }
        runCatching { track.release() }
    }

    private fun playShortPcmAsync(
        executor: java.util.concurrent.ExecutorService,
        pcm: ShortArray,
        playSampleRate: Int,
        gain: Float,
        voice: ShortPcmGate.Request? = null,
        onFailure: (() -> Unit)? = null,
        deadline: Long? = null,
        output: ShortOutput? = null,
    ) {
        if (pcm.isEmpty()) return
        val durationMs = ((pcm.size.toDouble() / playSampleRate.toDouble()) * 1000.0).toLong()
        val issued = generation
        focusHelper.requestDuckFor(durationMs)
        executor.execute {
            if (issued != generation) return@execute
            runCatching {
                val byteSize = pcm.size * 2
                val minBuf = AudioTrack.getMinBufferSize(
                    playSampleRate,
                    AudioFormat.CHANNEL_OUT_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                )
                val track = AudioTrack.Builder()
                    .setAudioAttributes(
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
                            .setContentType(if (voice != null) AudioAttributes.CONTENT_TYPE_SPEECH else AudioAttributes.CONTENT_TYPE_SONIFICATION)
                            .build(),
                    )
                    .setAudioFormat(
                        AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(playSampleRate)
                            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                            .build(),
                    )
                    .setTransferMode(AudioTrack.MODE_STATIC)
                    .setBufferSizeInBytes(max(byteSize, minBuf))
                    .build()
                try {
                    val adjusted = track.setVolume(min(1f, max(0f, gain)))
                    if (voice != null) check(adjusted == AudioTrack.SUCCESS)
                    val written = track.write(pcm, 0, pcm.size)
                    voice?.verifyWrite(written, pcm.size, track.state == AudioTrack.STATE_INITIALIZED)
                    synchronized(this) {
                        // 预备短词元期间可能已暂停、跳段或切到真人录音。
                        if (issued != generation || (voice != null && !pcmGate.isCurrent(voice, generation))) {
                            track.release()
                            return@execute
                        }
                        if (voice != null) {
                            // 异步准备超时不能让组末口令侵入下一拍。
                            check(output != null && selected().retains(output))
                            check(deadline == null || SystemClock.elapsedRealtime() <= deadline)
                            activeVoiceTrack?.let { releaseTrack(it) }
                            activeVoiceTrack = track
                            playingShort = output
                        }
                        playingTracks.add(track)
                        // play 一旦被调用就不能确定未发声。即便此后抛错也不重播。
                        if (voice != null) pcmGate.clear()
                        track.play()
                        if (voice != null) monitorShort(track)
                        releaseScheduler.schedule({ releaseTrack(track) }, durationMs + 45L, TimeUnit.MILLISECONDS)
                    }
                } catch (e: Exception) {
                    synchronized(this) {
                        if (track in playingTracks) releaseTrack(track) else track.release()
                    }
                    throw e
                }
            }.onFailure {
                if (voice != null && onFailure != null) {
                    main.post {
                        synchronized(this@AndroidAudioEngine) {
                            if (pcmGate.takeFailure(voice, generation, SystemClock.elapsedRealtime())) onFailure()
                        }
                    }
                }
            }
        }
    }

    @Synchronized
    override fun close() {
        stopAllPlayback()
        selection = null
        runCatching { tts?.shutdown() }
        voiceExecutor.shutdownNow()
        cueExecutor.shutdownNow()
        releaseScheduler.shutdownNow()
    }
}
