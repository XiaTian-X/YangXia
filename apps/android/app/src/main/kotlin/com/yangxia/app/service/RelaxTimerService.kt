package com.yangxia.app.service

import android.app.*
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.*
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import com.yangxia.app.R
import com.yangxia.app.data.YangXiaRepository
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

/** 放松计时单独播放提示音。息屏用单调时钟，到时只提醒，不生成练习或打卡。 */
class RelaxTimerService : Service() {
    data class Timer(val left: Int, val phase: String)
    companion object {
        private const val CHANNEL = "relax_timer"
        private const val ID = 481
        private val active = MutableStateFlow<Timer?>(null)
        val timer = active.asStateFlow()
        fun start(context: Context, profile: String, date: String, seconds: Int, inhale: Int, exhale: Int) {
            require(seconds > 0)
            context.startForegroundService(Intent(context, RelaxTimerService::class.java)
                .putExtra("profile", profile).putExtra("date",date)
                .putExtra("seconds", seconds).putExtra("in", inhale).putExtra("out", exhale))
        }
        fun stop(context: Context) { context.stopService(Intent(context, RelaxTimerService::class.java)) }
    }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val repo by lazy { YangXiaRepository(this) }
    private var guard: Job? = null
    private var job: Job? = null
    private var wake: PowerManager.WakeLock? = null
    private var tone: ToneGenerator? = null
    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == "stop") { stopSelf(); return START_NOT_STICKY }
        val seconds = intent?.getIntExtra("seconds", 0) ?: 0
        val inhale = intent?.getIntExtra("in", 0) ?: 0
        val exhale = intent?.getIntExtra("out", 0) ?: 0
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "放松计时", NotificationManager.IMPORTANCE_LOW))
        val cancel = PendingIntent.getService(this, ID, Intent(this, javaClass).setAction("stop"), PendingIntent.FLAG_IMMUTABLE)
        val notice = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("养夏正在计时").setOngoing(true).setOnlyAlertOnce(true)
            .setUsesChronometer(true).setChronometerCountDown(true).setWhen(System.currentTimeMillis() + seconds * 1000L)
            .addAction(0, "结束", cancel).build()
        ServiceCompat.startForeground(this, ID, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
        if (seconds <= 0) { stopSelf(); return START_NOT_STICKY }
        val profile = intent?.getStringExtra("profile").orEmpty()
        val date = intent?.getStringExtra("date")
        guard?.cancel()
        guard = scope.launch {
            repo.dayScreen(profile).collect { screen ->
                val v = screen.view
                if (v == null || v.date != date || v.state.cannotRelax) {
                    stopSelfResult(startId)
                }
            }
        }
        job?.cancel()
        wake?.takeIf { it.isHeld }?.release()
        wake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "YangXia:Relax")
            .also { it.acquire((seconds + 5L) * 1000) }
        if (tone == null) tone = runCatching { ToneGenerator(AudioManager.STREAM_MUSIC, 68) }.getOrNull()
        job = scope.launch {
            val start = SystemClock.elapsedRealtime()
            var lastPhase = ""
            while (isActive) {
                val elapsed = ((SystemClock.elapsedRealtime() - start) / 1000).toInt()
                if (elapsed >= seconds) break
                val phase = if (inhale <= 0 || exhale <= 0) "" else if (elapsed % (inhale + exhale) < inhale) "吸气" else "呼气"
                if (phase != lastPhase) tone?.startTone(if (phase == "吸气") ToneGenerator.TONE_PROP_BEEP else ToneGenerator.TONE_PROP_BEEP2, 140)
                lastPhase = phase
                active.value = Timer(seconds - elapsed, phase)
                delay(125)
            }
            active.value = Timer(0, "到时间了")
            tone?.startTone(ToneGenerator.TONE_PROP_ACK, 450)
            @Suppress("DEPRECATION")
            getSystemService(Vibrator::class.java)?.vibrate(VibrationEffect.createOneShot(450, VibrationEffect.DEFAULT_AMPLITUDE))
            delay(700)
            stopSelfResult(startId)
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        scope.cancel()
        repo.quickJsProvider.close()
        tone?.release()
        wake?.takeIf { it.isHeld }?.release()
        active.value = null
        super.onDestroy()
    }
}
