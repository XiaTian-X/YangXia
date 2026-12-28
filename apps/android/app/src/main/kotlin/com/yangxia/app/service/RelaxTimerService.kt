package com.yangxia.app.service

import android.app.*
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.*
import androidx.core.app.NotificationCompat
import androidx.core.net.toUri
import com.yangxia.app.R
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.day.permitsTimer
import java.util.UUID
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first

/** 散步到点只提醒，不生成练习或打卡。系统可能在息屏后暂停持有唤醒锁的前台服务。 */
class RelaxTimerService : Service() {
    data class Timer(val left: Int, val phase: String, val walking: Boolean, val exactEnd: Boolean, val total: Int = left, val assignmentId: String? = null)
    companion object {
        private const val CHANNEL = "relax_timer"
        private const val ID = 481
        private val active = MutableStateFlow<Timer?>(null)
        val timer = active.asStateFlow()
        // 仅主线程读写。进程重建后不恢复计时，迟到的广播也不能重新开计时。
        private var running: RelaxTimerService? = null
        internal val occupied get() = running != null

        fun canScheduleEnd(context: Context) = Build.VERSION.SDK_INT < 31 ||
            context.getSystemService(AlarmManager::class.java).canScheduleExactAlarms()

        fun start(context: Context, profile: String, date: String, seconds: Int, inhale: Int, exhale: Int, item: String, assignmentId: String? = null) {
            require(seconds > 0)
            RelaxationPreview.stop()
            context.startForegroundService(Intent(context, RelaxTimerService::class.java)
                .putExtra("item", item).putExtra("assignment", assignmentId).putExtra("profile", profile).putExtra("date",date)
                .putExtra("seconds", seconds).putExtra("in", inhale).putExtra("out", exhale))
        }
        fun stop(context: Context) { context.stopService(Intent(context, RelaxTimerService::class.java)) }
    }

    class Signal : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val service = running ?: return
            val session = service.current ?: return
            if (intent.data != session.key) return
            when (intent.action) {
                "stop" -> service.end(session)
                "due" -> {
                    // 闹钟和前台倒计时共用同一条完成路径。保持广播直到复核和提醒结束。
                    val pending = goAsync()
                    session.scope.coroutineContext.job.invokeOnCompletion { pending.finish() }
                    session.tick.trySend(Unit)
                }
            }
        }
    }

    private inner class Session(val startId: Int) {
        val key = "timer:${UUID.randomUUID()}".toUri()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val tick = Channel<Unit>(Channel.CONFLATED)
        fun signal(action: String): PendingIntent = PendingIntent.getBroadcast(
            this@RelaxTimerService, ID,
            Intent(this@RelaxTimerService, Signal::class.java).setAction(action).setData(key),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val cancel = signal("stop")
        val due = signal("due")
        var wake: PowerManager.WakeLock? = null

        fun schedule(deadline: Long): Boolean {
            if (!canScheduleEnd(this@RelaxTimerService)) return false
            return try {
                alarms.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, deadline, due)
                true
            } catch (_: RuntimeException) {
                // 授权可能刚被撤销，或系统已限制闹钟数量。界面按实际结果提示。
                false
            }
        }
    }

    private val alarms by lazy { getSystemService(AlarmManager::class.java) }
    private val repo by lazy { YangXiaRepository(this) }
    private var current: Session? = null
    private var tone: ToneGenerator? = null
    override fun onBind(intent: Intent?) = null

    private fun clear() {
        val session = current ?: return
        current = null
        running = null
        session.scope.cancel()
        alarms.cancel(session.due)
        session.due.cancel()
        session.cancel.cancel()
        session.wake?.takeIf { it.isHeld }?.release()
        tone?.stopTone()
        active.value = null
    }

    private fun end(session: Session) {
        if (current !== session) return
        clear()
        stopSelfResult(session.startId)
    }

    // 与今天页一致。深链也能切换档案，原档的缓存可能仍然有效。
    private suspend fun selected(id: String, activeId: String): Boolean {
        val selected = activeId.ifBlank { repo.tokenStore.loadCredentials()?.boundProfileId.orEmpty() }
        return selected == id
    }

    private suspend fun allowedDay(profile: String, date: String?, item: String, assignmentId: String?, seconds: Int) = try {
        withTimeoutOrNull(4_000) {
            repo.requireDay(profile).takeIf {
                it.date == date && it.permitsTimer(item, assignmentId, seconds) && selected(profile, repo.prefsStore.prefsFlow.first().activeProfileId)
            }
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        // 换档、撤回或缓存失效时不再提醒。
        null
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        clear()
        val seconds = intent?.getIntExtra("seconds", 0) ?: 0
        if (seconds <= 0) { stopSelfResult(startId); return START_NOT_STICKY }
        val profile = intent?.getStringExtra("profile").orEmpty()
        val item = intent?.getStringExtra("item").orEmpty()
        val date = intent?.getStringExtra("date")
        val assignmentId = intent?.getStringExtra("assignment")
        val inhale = intent?.getIntExtra("in", 0) ?: 0
        val exhale = intent?.getIntExtra("out", 0) ?: 0
        val walking = inhale <= 0 || exhale <= 0
        val session = Session(startId)
        current = session
        running = this
        RelaxationPreview.stop()
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "放松计时", NotificationManager.IMPORTANCE_LOW))
        val notice = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("养夏正在计时").setOngoing(true).setOnlyAlertOnce(true)
            .setUsesChronometer(true).setChronometerCountDown(true).setWhen(System.currentTimeMillis() + seconds * 1000L)
            .addAction(0, "结束", session.cancel).build()
        startMediaPlaybackForeground(ID, notice)
        val start = SystemClock.elapsedRealtime()
        val deadline = start + seconds * 1000L
        val exact = walking && session.schedule(deadline)
        if (!exact) {
            session.wake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "YangXia:Relax")
                .also { it.acquire((seconds + 5L) * 1000) }
        }
        if (tone == null) tone = runCatching { ToneGenerator(AudioManager.STREAM_MUSIC, 68) }.getOrNull()
        session.scope.launch {
            try {
                launch { repo.watchCalendar(profile) }
                val initial = allowedDay(profile, date, item, assignmentId, seconds) ?: return@launch
                launch {
                    repo.prefsStore.prefsFlow.collect { if (!selected(profile, it.activeProfileId)) end(session) }
                }
                launch {
                    repo.dayScreen(profile).collect { screen ->
                        val v = screen.view
                        if (v == null || v.identity != initial.identity ||
                            (assignmentId != null && v.state.decision != initial.state.decision) ||
                            !v.permitsTimer(item, assignmentId, seconds)) end(session)
                    }
                }
                var lastPhase = ""
                while (isActive) {
                    val elapsed = ((SystemClock.elapsedRealtime() - start) / 1000).toInt()
                    if (elapsed >= seconds) break
                    val phase = if (walking) "" else if (elapsed % (inhale + exhale) < inhale) "吸气" else "呼气"
                    if (phase != lastPhase) tone?.startTone(if (phase == "吸气") ToneGenerator.TONE_PROP_BEEP else ToneGenerator.TONE_PROP_BEEP2, 140)
                    lastPhase = phase
                    active.value = Timer(seconds - elapsed, phase, walking, exact, total = seconds, assignmentId = assignmentId)
                    withTimeoutOrNull(125) { session.tick.receive() }
                }
                // 息屏时观察流可能也被暂停。按档案时区和当前身份再读一次。
                val latest = allowedDay(profile, date, item, assignmentId, seconds) ?: return@launch
                if (current !== session || latest.identity != initial.identity ||
                    (assignmentId != null && latest.state.decision != initial.state.decision)) return@launch
                active.value = Timer(0, "到时间了", walking, exact, total = seconds, assignmentId = assignmentId)
                tone?.startTone(ToneGenerator.TONE_PROP_ACK, 450)
                @Suppress("DEPRECATION")
                getSystemService(Vibrator::class.java)?.vibrate(VibrationEffect.createOneShot(450, VibrationEffect.DEFAULT_AMPLITUDE))
                delay(700)
            } finally {
                end(session)
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        clear()
        repo.quickJsProvider.close()
        tone?.release()
        super.onDestroy()
    }
}
