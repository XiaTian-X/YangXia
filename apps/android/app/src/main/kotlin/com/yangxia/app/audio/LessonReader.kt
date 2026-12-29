package com.yangxia.app.audio

import android.content.Context
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.service.RelaxationPreview
import java.util.Locale
import java.util.UUID

/** 每次点击使用一个独立的系统朗读实例。只在主线程切换，旧实例的初始化和结束通知不能影响新实例。 */
internal class LessonReader(private val context: Context, private var update: (State) -> Unit) {
    enum class State { IDLE, PREPARING, PLAYING, NO_VOICE, ERROR, STOP_FAILED }

    private val handler = Handler(Looper.getMainLooper())
    private val focus = AudioFocusHelper(context) { stop() }
    private var current: TextToSpeech? = null
    private var sent = false
    private val timeout = Runnable { stop(State.ERROR) }
    private fun workoutPending() = WorkoutPlaybackBus.pendingStartPayload != null || WorkoutPlaybackBus.isActiveWorkout()

    fun start(text: String, volume: Int) {
        if (volume <= 0 || text.isBlank() || workoutPending()) return
        if (!slot.begin(this) { stop() }) return update(State.ERROR)
        RelaxationPreview.stop()
        update(State.PREPARING)
        // 即使引擎在构造期间就返回失败，也等赋值完成再处理。
        val engine = runCatching {
            var instance: TextToSpeech? = null
            instance = TextToSpeech(context) { status ->
                handler.post {
                    val tts = instance ?: return@post
                    if (status == TextToSpeech.SUCCESS) ready(tts, text, volume)
                    else finish(tts, State.NO_VOICE)
                }
            }
            instance
        }.getOrNull()
        current = engine
        if (engine == null) release(State.NO_VOICE)
        else handler.postDelayed(timeout, 5_000)
    }

    private fun ready(engine: TextToSpeech, text: String, volume: Int) {
        if (current !== engine || !slot.owns(this)) return
        if (workoutPending()) return release(State.IDLE)
        runCatching {
            if (engine.setLanguage(Locale.SIMPLIFIED_CHINESE) < TextToSpeech.LANG_AVAILABLE ||
                engine.voice?.let { !it.isNetworkConnectionRequired && it.locale.language == Locale.CHINESE.language } != true)
                return release(State.NO_VOICE)
            val id = UUID.randomUUID().toString()
            val listener = object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String?) {
                    if (utteranceId != id) return
                    handler.post {
                        if (current === engine && slot.owns(this@LessonReader) && sent) {
                            update(State.PLAYING)
                            handler.removeCallbacks(timeout)
                            handler.postDelayed(timeout, 90_000)
                        }
                    }
                }
                override fun onDone(utteranceId: String?) = report(utteranceId, State.IDLE)
                override fun onStop(utteranceId: String?, interrupted: Boolean) = report(utteranceId, State.IDLE)
                @Deprecated("Deprecated in Android API")
                override fun onError(utteranceId: String?) = report(utteranceId, State.ERROR)
                override fun onError(utteranceId: String?, errorCode: Int) = report(utteranceId, State.ERROR)
                private fun report(utteranceId: String?, state: State) {
                    if (utteranceId == id) handler.post { finish(engine, state) }
                }
            }
            check(engine.setOnUtteranceProgressListener(listener) == TextToSpeech.SUCCESS)
            check(focus.requestDuckFor(95_000))
            val params = Bundle().apply {
                putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, volume.coerceAtMost(100) / 100f)
            }
            // 调用抛错时不能证明没有开始，须走同一个停止确认。
            sent = true
            if (engine.speak(text, TextToSpeech.QUEUE_FLUSH, params, id) != TextToSpeech.SUCCESS) release(State.ERROR)
        }.onFailure { stop(State.ERROR) }
    }

    private fun finish(engine: TextToSpeech, state: State) {
        if (current === engine) release(state)
    }

    private fun release(state: State) {
        handler.removeCallbacks(timeout)
        val old = current
        current = null
        sent = false
        slot.finished(this)
        focus.abandonNow()
        runCatching { old?.shutdown() }
        update(state)
    }

    fun stop(state: State = State.IDLE): Boolean {
        if (!slot.owns(this)) return true
        if (sent && !runCatching { current?.stop() == TextToSpeech.SUCCESS }.getOrDefault(false)) {
            update(State.STOP_FAILED)
            return false
        }
        release(state)
        return true
    }

    fun dispose() {
        // 离页只解绑界面。若 stop 失败，须等原实例终止回调或下次重试成功，不能放行新播放。
        update = {}
        stop()
    }

    companion object {
        // 课前口令试听和教学朗读共用，避免两个引擎同时说话。
        internal val slot = LessonSlot()
        val active get() = slot.occupied
        fun stopCurrent() = slot.stopCurrent()
    }
}
