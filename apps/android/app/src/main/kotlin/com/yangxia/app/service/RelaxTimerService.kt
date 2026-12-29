package com.yangxia.app.service

import android.app.*
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.*
import androidx.activity.ComponentActivity
import androidx.lifecycle.Lifecycle
import androidx.core.app.NotificationCompat
import androidx.core.net.toUri
import com.yangxia.app.R
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.day.permitsTimer
import java.util.UUID
import java.lang.ref.WeakReference
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first

internal enum class TimerStartResult { RUNNING, DECLINED, CANCELLED }

/** 每次请求只可领取一次。派发、服务领取、第一帧倒计时分别核实。 */
internal class TimerRequests {
    private var sequence = 0L
    private var pending: Long? = null
    private var accepted: Long? = null

    private var reply: ((TimerStartResult) -> Unit)? = null

    private fun settle(result: TimerStartResult) {
        val send = reply
        reply = null
        send?.invoke(result)
    }

    @Synchronized fun request(visible: Boolean, result: (TimerStartResult) -> Unit = {}, dispatch: (Long) -> Boolean): Boolean {
        if (!visible) return false
        val id = ++sequence
        if (!dispatch(id)) return false
        settle(TimerStartResult.CANCELLED)
        reply = result
        accepted = null
        pending = id
        return true
    }

    @Synchronized fun take(id: Long, visible: Boolean): Boolean {
        if (pending != id) return false
        pending = null
        if (!visible) {
            settle(TimerStartResult.DECLINED)
            return false
        }
        accepted = id
        return true
    }

    // 只撤尚未被领取的请求。已在运行的散步仍可在后台正常到点。
    @Synchronized fun declinePending(id: Long? = pending) {
        if (id == null || pending != id) return
        pending = null
        settle(TimerStartResult.DECLINED)
    }

    @Synchronized fun started(id: Long) {
        if (accepted == id) settle(TimerStartResult.RUNNING)
    }

    @Synchronized fun ended(id: Long) {
        if (accepted != id) return
        accepted = null
        // 已有第一帧时回执已经发出，正常结束和用户停止不再提示启动失败。
        settle(TimerStartResult.DECLINED)
    }

    @Synchronized fun active(id: Long) = accepted == id
    @Synchronized fun cancel() {
        pending = null
        accepted = null
        settle(TimerStartResult.CANCELLED)
    }
}

/** 散步到点只提醒，不生成练习或打卡。系统可能在息屏后暂停持有唤醒锁的前台服务。 */
class RelaxTimerService : Service() {
    data class Timer(val left: Int, val phase: String, val walking: Boolean, val exactEnd: Boolean, val total: Int = left, val assignmentId: String? = null,
        val soundUnavailable: Boolean = false)
    companion object {
        private const val CHANNEL = "relax_timer"
        private const val ID = 481
        // stopService 到 onDestroy 之间仍可能收到挂起核验或旧 start 命令。
        private val requests = TimerRequests()
        private var source = WeakReference<ComponentActivity>(null)
        private fun visible(activity: ComponentActivity?) = activity != null &&
            !activity.isFinishing && !activity.isDestroyed && activity.lifecycle.currentState == Lifecycle.State.RESUMED &&
            activity.getSystemService(PowerManager::class.java).isInteractive &&
            !activity.getSystemService(KeyguardManager::class.java).isKeyguardLocked

        internal fun leftPage(activity: Activity?) {
            if (activity != null && source.get() === activity) requests.declinePending()
        }
        private val active = MutableStateFlow<Timer?>(null)
        val timer = active.asStateFlow()
        // 仅主线程读写。进程重建后不恢复计时，迟到的广播也不能重新开计时。
        private var running: RelaxTimerService? = null
        internal val occupied get() = running != null

        fun canScheduleEnd(context: Context) = Build.VERSION.SDK_INT < 31 ||
            context.getSystemService(AlarmManager::class.java).canScheduleExactAlarms()

        fun start(context: Context, profile: String, date: String, seconds: Int, inhale: Int, exhale: Int, item: String, assignmentId: String? = null) {
            tryStart(context, profile, date, seconds, inhale, exhale, item, assignmentId)
        }

        internal fun tryStart(context: Context, profile: String, date: String, seconds: Int, inhale: Int, exhale: Int,
            item: String, assignmentId: String?, result: (TimerStartResult) -> Unit = {}): Boolean {
            require(seconds > 0)
            val activity = context as? ComponentActivity ?: return false
            if (Looper.myLooper() != Looper.getMainLooper()) return false
            // 只允许可见页面发起普通服务。快速关闭可能先于 onStartCommand，
            // 此时不能留下 startForegroundService 的强制前台化义务。
            return requests.request(visible(activity), result) { request ->
                val intent = Intent(activity, RelaxTimerService::class.java)
                    .putExtra("request", request)
                    .putExtra("item", item).putExtra("assignment", assignmentId).putExtra("profile", profile).putExtra("date",date)
                    .putExtra("seconds", seconds).putExtra("in", inhale).putExtra("out", exhale)
                val sent = try { activity.startService(intent) != null }
                    catch (_: IllegalStateException) { false }
                    catch (_: SecurityException) { false }
                if (sent) {
                    running?.clear()
                    source = WeakReference(activity)
                    RelaxationPreview.stop()
                    // 系统若一直未交付启动命令，允许重试。旧命令迟到不能再领取。
                    Handler(Looper.getMainLooper()).postDelayed({ requests.declinePending(request) }, 5_000L)
                }
                sent
            }
        }
        fun stop(context: Context) {
            requests.cancel()
            if (Looper.myLooper() == Looper.getMainLooper()) running?.clear()
            context.stopService(Intent(context, RelaxTimerService::class.java))
        }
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

    private inner class Session(val request: Long) {
        fun live() = current === this && requests.active(request)
        val sound = RelaxTimerSound(AndroidTimerOutput(this@RelaxTimerService), ::live)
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
    private var lastCommand = 0
    override fun onBind(intent: Intent?) = null

    private fun clear() {
        val session = current ?: return
        current = null
        running = null
        requests.ended(session.request)
        session.sound.close()
        session.scope.cancel()
        alarms.cancel(session.due)
        session.due.cancel()
        session.cancel.cancel()
        session.wake?.takeIf { it.isHeld }?.release()
        active.value = null
    }

    private fun end(session: Session) {
        if (current !== session) return
        clear()
        stopSelfResult(lastCommand)
    }

    // 与今天页一致。深链也能切换档案，原档的缓存可能仍然有效。
    private suspend fun selected(id: String, activeId: String): Boolean {
        val selected = activeId.ifBlank { repo.tokenStore.loadCredentials()?.boundProfileId.orEmpty() }
        return selected == id
    }

    private suspend fun allowedDay(profile: String, date: String?, item: String, assignmentId: String?, seconds: Int) = try {
        withTimeoutOrNull(4_000) {
            val day = repo.requireDay(profile)
            val prefs = repo.prefsStore.prefsFlow.first()
            if (day.date == date && day.permitsTimer(item, assignmentId, seconds) && selected(profile, prefs.activeProfileId))
                day to TimerVolumes(prefs) else null
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        // 换档、撤回或缓存失效时不再提醒。
        null
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        lastCommand = startId
        val request = intent?.getLongExtra("request", -1) ?: -1
        val seconds = intent?.getIntExtra("seconds", 0) ?: 0
        if (seconds <= 0 || !requests.take(request, visible(source.get()))) {
            if (current == null) stopSelfResult(startId)
            return START_NOT_STICKY
        }
        clear()
        val profile = intent?.getStringExtra("profile").orEmpty()
        val item = intent?.getStringExtra("item").orEmpty()
        val date = intent?.getStringExtra("date")
        val assignmentId = intent?.getStringExtra("assignment")
        val inhale = intent?.getIntExtra("in", 0) ?: 0
        val exhale = intent?.getIntExtra("out", 0) ?: 0
        val walking = inhale <= 0 || exhale <= 0
        val session = Session(request)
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
        try {
            startMediaPlaybackForeground(ID, notice)
        } catch (_: IllegalStateException) {
            end(session)
            return START_NOT_STICKY
        } catch (_: SecurityException) {
            end(session)
            return START_NOT_STICKY
        }
        val start = SystemClock.elapsedRealtime()
        val deadline = start + seconds * 1000L
        val exact = walking && session.schedule(deadline)
        if (!exact) {
            session.wake = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "YangXia:Relax")
                .also { it.acquire((seconds + 5L) * 1000) }
        }
        session.scope.launch {
            try {
                launch { repo.watchCalendar(profile) }
                val (initial, levels) = allowedDay(profile, date, item, assignmentId, seconds) ?: return@launch
                if (!session.live()) return@launch
                session.sound.update(levels)
                launch {
                    repo.prefsStore.prefsFlow.collect {
                        if (!selected(profile, it.activeProfileId)) end(session)
                        else session.sound.update(TimerVolumes(it))
                    }
                }
                launch {
                    repo.dayScreen(profile).collect { screen ->
                        val v = screen.view
                        if (v == null || v.identity != initial.identity ||
                            (assignmentId != null && v.state.decision != initial.state.decision) ||
                            !v.permitsTimer(item, assignmentId, seconds)) end(session)
                    }
                }
                fun clock() = SystemClock.elapsedRealtime() - start
                while (isActive && session.live()) {
                    val elapsed = clock()
                    if (elapsed >= seconds * 1000L) break
                    val phase = session.sound.phase(elapsed, inhale, exhale, ::clock)
                    if (!session.live()) return@launch
                    active.value = Timer(seconds - (elapsed / 1000).toInt(), phase, walking, exact,
                        total = seconds, assignmentId = assignmentId, soundUnavailable = session.sound.unavailable)
                    requests.started(session.request)
                    withTimeoutOrNull(125) { session.tick.receive() }
                }
                // 息屏时观察流可能也被暂停。按档案时区和当前身份再读一次。
                if (!session.live()) return@launch
                val (latest, endLevels) = allowedDay(profile, date, item, assignmentId, seconds) ?: return@launch
                if (!session.live() || latest.identity != initial.identity ||
                    (assignmentId != null && latest.state.decision != initial.state.decision)) return@launch
                session.sound.update(endLevels)
                session.sound.finish()
                if (!session.live()) return@launch
                active.value = Timer(0, "到时间了", walking, exact,
                    total = seconds, assignmentId = assignmentId, soundUnavailable = session.sound.unavailable)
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
        super.onDestroy()
    }
}
