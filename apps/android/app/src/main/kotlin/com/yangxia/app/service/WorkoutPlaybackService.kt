package com.yangxia.app.service

import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.day.isGripRow
import com.yangxia.app.day.currentGymChecks
import com.yangxia.app.day.SeniorPolicy
import com.yangxia.app.day.canPlay
import com.yangxia.app.day.seniorPolicy
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.withContext
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import com.yangxia.app.MainActivity
import com.yangxia.app.R
import com.yangxia.app.audio.AndroidAudioEngine
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.LiveViewMath
import com.yangxia.app.player.PlaybackSettingsDto
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.player.TimelineEventDto
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.time.Instant
import kotlin.math.roundToInt

enum class WorkoutPhaseStatus { IDLE, PLAYING, PAUSED, COMPLETED }

data class WorkoutSessionState(
    val status: WorkoutPhaseStatus = WorkoutPhaseStatus.IDLE,
    val profileId: String = "",
    val profileCode: String = "",
    val courseRecordId: String = "",
    val courseSnapshotHash: String = "",
    val course: CourseDto? = null,
    val courseJson: String = "",
    val plan: PlayerPlanResultDto? = null,
    val settings: PlaybackSettingsDto? = null,
    val startedAtIso: String = "",
    val elapsedSec: Double = 0.0,
    val lastEventIndex: Int = -1,
    val playedEventIndices: List<Int> = emptyList(),
    val ttsChineseAvailable: Boolean = false,
    /** 阶段 9：讲解、呼吸练习的原文念不念（本机有中文语音、没选内置语音）；不念就只显示，时间照留。 */
    val narrationOn: Boolean = false,
    /** 这一刻系统语音正在念讲解、呼吸练习的原文（念完、暂停以后是 false：界面不再写"正在念"）。 */
    val narrating: Boolean = false,
    val startEventId: String = "",
    val originalOwner: String? = null,
    val early: Boolean = false,
    val gripText: String? = null,
    val gear: List<String> = emptyList(),
    val specific: Map<Int, String> = emptyMap(),
    val specificPending: Int? = null,
    val standPending: Boolean = false,
    val standRecheck: Long = 0,
    val seniorPolicy: SeniorPolicy? = null,
    val supervision: String? = null,
    val stopReason: String? = null,
    val jumped: Boolean = false,
    val sets: PlayedSets = PlayedSets(),
    val originalTimezone: String = "",
    // 只随这次播放保留停止信号，不把感受或备注留在播放服务里。
    val reportedSymptoms: Set<String> = emptySet(),
) {
    /** 已播过的划船不能再换。循环中只要还有未播的一轮，就保留暂停时的手动替换入口。 */
    fun remainingGripText(): String? {
        val text = gripText ?: return null
        val c = course ?: return null
        val played = playedEventIndices.toSet()
        val remaining = plan?.timeline?.events?.withIndex()?.any { (index, e) ->
            e.time >= elapsedSec && e.isSetFinalRep && e.cueType == "rep" && index !in played && c.isGripRow(e.itemIndex)
        }
        return text.takeIf { remaining == true && stopReason == null }
    }
}

/** 界面和服务都在主线程核对。新请求、撤销或离开页面后，旧回执不能继续播放。 */
internal class ResumeChecks {
    private var revision = 0L
    private var check: (() -> Boolean)? = null

    fun issue(current: () -> Boolean): Long {
        check = current
        return ++revision
    }

    fun valid(id: Long): Boolean = revision == id && check?.invoke() == true

    fun cancel() {
        check = null
    }
}

object WorkoutPlaybackBus {
    internal val resumeChecks = ResumeChecks()
    private val _state = MutableStateFlow(WorkoutSessionState())
    val state: StateFlow<WorkoutSessionState> = _state.asStateFlow()

    @Volatile internal var pendingStartPayload: StartPayload? = null

    data class StartPayload(
        val profileId: String,
        val profileCode: String,
        val courseRecordId: String,
        val courseSnapshotHash: String,
        val course: CourseDto,
        val courseJson: String,
        val plan: PlayerPlanResultDto,
        val deviceVoiceVol: Int = 92,
        val deviceCueVol: Int = 70,
        val deviceBreathVol: Int = 65,
        val deviceSoundStyle: String = "woodblock",
        val forceOfflineVoice: Boolean,
        val vibrate: Boolean,
        val startEventId: String,
        val originalOwner: String? = null,
        val gripText: String? = null,
        val gear: List<String> = emptyList(),
        val supervision: String? = null,
        val originalTimezone: String = "",
        val specific: Map<Int, String> = emptyMap(),
    )

    internal fun update(transform: (WorkoutSessionState) -> WorkoutSessionState) {
        _state.value = transform(_state.value)
    }

    fun isActiveWorkout(): Boolean {
        val st = _state.value.status
        return st == WorkoutPhaseStatus.PLAYING || st == WorkoutPhaseStatus.PAUSED
    }

    fun startWorkout(context: Context, payload: StartPayload) {
        pendingStartPayload = payload
        val intent = Intent(context, WorkoutPlaybackService::class.java).apply { action = ACTION_START }
        context.startForegroundService(intent)
    }

    fun togglePause(context: Context, checkedStart: String? = null, supervision: String? = null,
        standRevision: Long = -1, stillConfirmed: (() -> Boolean)? = null) {
        val intent = Intent(context, WorkoutPlaybackService::class.java).apply {
            action = ACTION_TOGGLE_PAUSE
            putExtra("checkedStart",checkedStart)
            putExtra("supervision",supervision)
            putExtra("standRevision", standRevision)
            if (stillConfirmed != null) putExtra("resumeCheck", resumeChecks.issue(stillConfirmed))
        }
        context.startService(intent)
    }

    fun jumpStage(context: Context, delta: Int) {
        val intent = Intent(context, WorkoutPlaybackService::class.java).apply {
            action = ACTION_JUMP_STAGE
            putExtra(EXTRA_STAGE_DELTA, delta)
        }
        context.startService(intent)
    }

    fun stopAndFinish(context: Context) {
        val intent = Intent(context, WorkoutPlaybackService::class.java).apply { action = ACTION_FINISH }
        context.startService(intent)
    }

    fun abortAndStop(context: Context) {
        pendingStartPayload = null
        resetToIdle()
        runCatching { context.stopService(Intent(context, WorkoutPlaybackService::class.java)) }
    }

    fun resetToIdle() {
        _state.value = WorkoutSessionState()
    }

    const val ACTION_START = "com.yangxia.app.action.START"
    const val ACTION_TOGGLE_PAUSE = "com.yangxia.app.action.TOGGLE_PAUSE"
    const val ACTION_JUMP_STAGE = "com.yangxia.app.action.JUMP_STAGE"
    const val ACTION_FINISH = "com.yangxia.app.action.FINISH"
    const val EXTRA_STAGE_DELTA = "stage_delta"
}

/**
 * 架构 6.4 targetSdk = 35 合规前台跟练语音播报服务：
 * - foregroundServiceType="mediaPlayback"；
 * - 播放态持有带 90 分钟安全上限的 PARTIAL_WAKE_LOCK（暂停/完成/销毁立即释放），保障小米 6 锁屏息屏 15 分钟持续纯语音不休眠；
 * - 课程时钟强制使用单调时钟 SystemClock.elapsedRealtime()，免疫系统校时跳变与后台漂移。
 */
class WorkoutPlaybackService : Service() {

    private val repo by lazy { YangXiaRepository(this) }
    private var permissionJob: Job? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    @Volatile private var tickerJob: Job? = null
    /** 开练前等系统语音初始化的那一小会儿：时间轴还没开始走（这时暂停、跳段不把等的时间算成练过的）。 */
    @Volatile private var waitingForVoice = false
    private lateinit var audioEngine: AndroidAudioEngine
    private var wakeLock: PowerManager.WakeLock? = null

    private var forceOfflineVoice: Boolean = false
    private var vibrateEnabled: Boolean = true
    private var baseElapsedRealtimeMs: Long = 0L
    private var accumulatedSec: Double = 0.0
    private var nextEventIdx: Int = 0
    private val playedIndices = linkedSetOf<Int>()

    override fun onCreate() {
        super.onCreate()
        audioEngine = AndroidAudioEngine(this)
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "YangXia:WorkoutPlaybackWakeLock").apply {
            setReferenceCounted(false)
        }
        ensureChannel()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            WorkoutPlaybackBus.ACTION_START -> {
                val payload = WorkoutPlaybackBus.pendingStartPayload
                if (payload == null) {
                    // Android 12–15 经 startForegroundService 拉起后必须先进入前台再停止，防 ForegroundServiceDidNotStartInTimeException
                    startMediaPlaybackForeground(
                        NOTIFICATION_ID,
                        buildNotification("养夏跟练", "正在准备结束"),
                    )
                    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
                    stopSelf()
                    return START_NOT_STICKY
                }
                WorkoutPlaybackBus.pendingStartPayload = null
                startSession(payload)
            }
            WorkoutPlaybackBus.ACTION_TOGGLE_PAUSE -> togglePause(intent.getStringExtra("checkedStart"), intent.getStringExtra("supervision"), intent.getLongExtra("standRevision", -1), intent.getLongExtra("resumeCheck", -1))
            WorkoutPlaybackBus.ACTION_JUMP_STAGE -> {
                val delta = intent.getIntExtra(WorkoutPlaybackBus.EXTRA_STAGE_DELTA, 0)
                if (delta != 0) jumpStage(delta)
            }
            WorkoutPlaybackBus.ACTION_FINISH -> finishSession()
        }
        return START_NOT_STICKY
    }

    private fun startSession(payload: WorkoutPlaybackBus.StartPayload) {
        tickerJob?.cancel()
        audioEngine.stopAllPlayback()
        forceOfflineVoice = payload.forceOfflineVoice
        vibrateEnabled = payload.vibrate
        playedIndices.clear()

        // 融合本机设备音量与音色偏好，再经安全下限硬覆盖（floor == "pluck" 时 breathVolume 恒 >= 15）
        val mergedSettings = payload.plan.effectiveSettings.copy(
            sound = payload.deviceSoundStyle.ifBlank { payload.plan.effectiveSettings.sound },
            voiceVolume = payload.deviceVoiceVol.coerceIn(0, 100),
            soundVolume = payload.deviceCueVol.coerceIn(0, 100),
            breathVolume = payload.deviceBreathVol.coerceIn(0, 100),
        )
        val enforcedSettings = LiveViewMath.enforceSafetyFloor(mergedSettings, payload.plan.floor)
        accumulatedSec = 0.0
        baseElapsedRealtimeMs = SystemClock.elapsedRealtime()
        nextEventIdx = 0

        // 先登记本次开练并核对可练范围。坐站起只显示原文，不启动计时、语音或自动记组。
        val manual = payload.course.coaching?.manualStand != null
        WorkoutPlaybackBus.update {
            WorkoutSessionState(
                specific = payload.specific,
                standPending = manual,
                status = if (manual) WorkoutPhaseStatus.PAUSED else WorkoutPhaseStatus.PLAYING,
                startEventId = payload.startEventId,
                originalOwner = payload.originalOwner,
                originalTimezone = payload.originalTimezone,
                gripText = payload.gripText,
                gear = payload.gear,
                supervision = payload.supervision,
                profileId = payload.profileId,
                profileCode = payload.profileCode,
                courseRecordId = payload.courseRecordId,
                courseSnapshotHash = payload.courseSnapshotHash,
                course = payload.course,
                courseJson = payload.courseJson,
                plan = payload.plan,
                settings = enforcedSettings,
                startedAtIso = Instant.now().toString(),
                elapsedSec = 0.0,
                lastEventIndex = -1,
                playedEventIndices = emptyList(),
                ttsChineseAvailable = audioEngine.ttsChineseAvailable,
            )
        }

        val notification = buildNotification(
            title = "${payload.profileCode} · ${payload.course.name}",
            text = if (manual) "坐站起请看手机提示，坐稳后再开始播放" else "正在跟练（息屏持续语音播报中）",
        )
        startMediaPlaybackForeground(NOTIFICATION_ID, notification)
        if (!manual) acquireWakeLock()
        permissionJob?.cancel()
        permissionJob = scope.launch {
            launch { repo.watchCalendar(payload.profileId) }
            var first = true
            combine(repo.dayScreen(payload.profileId), repo.db.courseDao().observeByProfile(payload.profileId)) { day, courses ->
                val active = day.view?.state?.active(payload.startEventId, payload.courseRecordId) == true &&
                    (payload.originalOwner == null || day.view.cache.owner == payload.originalOwner) &&
                    courses.any { it.courseRecordId == payload.courseRecordId && it.status == "active" &&
                        it.snapshotHash == payload.courseSnapshotHash && it.variant == payload.course.source.variant.orEmpty() &&
                        day.view.canPlay(it, payload.startEventId) && day.view.currentGymChecks(it, courses, payload.gear) }
                active to day.view?.seniorPolicy(payload.course)
            }.collect { (allowed, latestPolicy) ->
                withContext(Dispatchers.Main.immediate) {
                    val st = WorkoutPlaybackBus.state.value
                    if (st.startEventId != payload.startEventId || st.status == WorkoutPhaseStatus.COMPLETED) return@withContext
                    val policy = latestPolicy?.retaining(st.supervision)
                    if (policy != st.seniorPolicy) WorkoutPlaybackBus.update { it.copy(seniorPolicy = policy) }
                    if (!allowed || (payload.course.age == "a65" && policy?.allows(st.supervision) != true)) finishSession("档案、日期或可练范围有变化。请回到今天页核对。")
                    else if (first && st.status == WorkoutPhaseStatus.PLAYING) beginAudio(payload.plan, enforcedSettings)
                    first = false
                }
            }
        }
    }

    private fun beginAudio(plan: PlayerPlanResultDto, enforcedSettings: PlaybackSettingsDto) {
        baseElapsedRealtimeMs = SystemClock.elapsedRealtime()
        // 阶段 9：课里有要念的原文（呼吸练习、讲解）、本机用系统语音的，先等系统语音初始化（最多 2.5 秒）再开始计时，
        // 不然开头 0.08 秒那一拍的原文赶不上、整段只显示
        val needVoice = plan.timeline.events.any { !it.narration.isNullOrBlank() } &&
            !forceOfflineVoice && enforcedSettings.voiceEngine != "embedded" && enforcedSettings.voiceVolume > 0
        if (needVoice && !audioEngine.ttsInitDone) {
            waitingForVoice = true
            tickerJob = scope.launch(Dispatchers.Main) {
                val until = SystemClock.elapsedRealtime() + 2_500L
                while (!audioEngine.ttsInitDone && SystemClock.elapsedRealtime() < until) delay(50L)
                baseElapsedRealtimeMs = SystemClock.elapsedRealtime()
                tickerJob = null
                startTicker()
            }
        } else {
            startTicker()
        }
    }

    private fun togglePause(checkedStart: String?, supervision: String?, standRevision: Long, resumeCheck: Long) {
        val st = WorkoutPlaybackBus.state.value
        val checks = WorkoutPlaybackBus.resumeChecks
        if (checkedStart != null && (checkedStart != st.startEventId || st.status != WorkoutPhaseStatus.PAUSED ||
                !checks.valid(resumeCheck))) return
        if (st.standPending != (standRevision >= 0) || (st.standPending && standRevision != st.standRecheck)) return
        if (st.status == WorkoutPhaseStatus.PLAYING) {
            accumulatedSec = currentElapsedSec()
            tickerJob?.cancel()
            audioEngine.stopAllPlayback()
            releaseWakeLock()
            WorkoutPlaybackBus.update {
                it.copy(status = WorkoutPhaseStatus.PAUSED, elapsedSec = accumulatedSec, playedEventIndices = playedIndices.toList())
            }
            updateNotification("已暂停 · ${st.course?.name.orEmpty()}", "点击返回继续跟练")
        } else if (st.status == WorkoutPhaseStatus.PAUSED) {
            if (st.specificPending != null && checkedStart != st.startEventId) {
                updateNotification("专项热身", "请回到养夏核对本项后再继续")
                return
            }
            val senior = st.course?.age == "a65"
            if (senior && (checkedStart != st.startEventId || st.seniorPolicy?.allows(supervision) != true)) {
                updateNotification("已暂停", "请回到养夏重新核对这次陪护")
                return
            }
            if (st.gear.isNotEmpty() && checkedStart != st.startEventId) {
                updateNotification("已暂停", "请回到养夏重新核对现场器材")
                return
            }
            // 通知栏、横竖屏共用这个入口。恢复前重新读取持久限制。
            scope.launch(Dispatchers.Main.immediate) {
                val allowed = runCatching {
                    (!senior || repo.requireDay(st.profileId).seniorPolicy(requireNotNull(st.course))?.allows(supervision) == true) &&
                        repo.stillPlayable(st.profileId, st.courseRecordId, st.courseSnapshotHash, st.startEventId, st.gear)
                }.getOrDefault(false)
                val current = WorkoutPlaybackBus.state.value
                if (current.startEventId != st.startEventId || current.status != WorkoutPhaseStatus.PAUSED) return@launch
                if (current.standPending && current.standRecheck != standRevision) return@launch
                if (checkedStart != null) {
                    if (!checks.valid(resumeCheck)) return@launch
                    checks.cancel()
                }
                if (!allowed) { finishSession("当前不能继续，请重新核对今天的课。"); return@launch }
                baseElapsedRealtimeMs = SystemClock.elapsedRealtime()
                if (senior && current.seniorPolicy?.allows(supervision) != true) return@launch
                WorkoutPlaybackBus.update {
                    it.copy(status = WorkoutPhaseStatus.PLAYING, supervision = supervision,
                        seniorPolicy = it.seniorPolicy?.retaining(supervision), standPending = false,
                        specific = if (it.specificPending != null) it.specific - it.specificPending else it.specific,
                        specificPending = null)
                }
                acquireWakeLock()
                if (current.standPending) beginAudio(requireNotNull(current.plan), requireNotNull(current.settings)) else startTicker()
                updateNotification("${st.profileCode} · ${st.course?.name.orEmpty()}", "正在跟练（息屏持续语音播报中）")
            }
        }
    }

    /** 按段精准跳转（上一段 / 下一段）：落点对齐整段起点，不破坏呼吸节拍，暂停中跳段只刷新画面不播报。 */
    private fun jumpStage(delta: Int) {
        val st = WorkoutPlaybackBus.state.value
        if (st.standPending || st.specificPending != null) return
        val tl = st.plan?.timeline ?: return
        val cur = if (st.status == WorkoutPhaseStatus.PLAYING) currentElapsedSec() else accumulatedSec
        val (targetEvIdx, targetSec) = LiveViewMath.adjacentStageTarget(tl, cur, delta) ?: return
        accumulatedSec = targetSec
        baseElapsedRealtimeMs = SystemClock.elapsedRealtime()
        nextEventIdx = targetEvIdx
        audioEngine.stopAllPlayback()
        WorkoutPlaybackBus.update {
            it.copy(elapsedSec = targetSec, lastEventIndex = targetEvIdx, jumped = true,
                sets = it.sets.jump(tl.events, cur, targetEvIdx))
        }
    }

    private fun finishSession(reason: String? = null) {
        permissionJob?.cancel()
        val st = WorkoutPlaybackBus.state.value
        val finalElapsed = if (st.status == WorkoutPhaseStatus.PLAYING) currentElapsedSec() else st.elapsedSec
        tickerJob?.cancel()
        audioEngine.stopAllPlayback()
        releaseWakeLock()
        WorkoutPlaybackBus.update {
            it.copy(
                status = WorkoutPhaseStatus.COMPLETED,
                elapsedSec = finalElapsed,
                early = true,
                stopReason = reason,
                playedEventIndices = playedIndices.toList(),
            )
        }
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun currentElapsedSec(): Double {
        if (waitingForVoice) return accumulatedSec
        val deltaMs = SystemClock.elapsedRealtime() - baseElapsedRealtimeMs
        return accumulatedSec + (deltaMs.coerceAtLeast(0L) / 1000.0)
    }

    // 计时、暂停、跳段和结束共用同一组游标。和服务命令在主线程串行更新，
    // 避免后台发出的播放帧与界面切换同时生效。音频生成仍交给音频引擎。
    private fun startTicker() {
        waitingForVoice = false
        tickerJob?.cancel()
        tickerJob = scope.launch(Dispatchers.Main) {
            try {
                while (isActive) {
                    val st = WorkoutPlaybackBus.state.value
                    val plan = st.plan ?: break
                    val settings = st.settings ?: plan.effectiveSettings
                    val tl = plan.timeline
                    val nowSec = currentElapsedSec()

                    while (nextEventIdx < tl.events.size && tl.events[nextEventIdx].time <= nowSec) {
                        val ev = tl.events[nextEventIdx]
                        // 不消耗当前事件。本人核对后从本拍继续，不把手动热身算成正式组。
                        if (ev.itemIndex in st.specific && ev.state in listOf("prep", "action")) {
                            accumulatedSec = ev.time
                            audioEngine.stopAllPlayback()
                            WorkoutPlaybackBus.update { it.copy(status = WorkoutPhaseStatus.PAUSED,
                                specificPending = ev.itemIndex, elapsedSec = accumulatedSec,
                                playedEventIndices = playedIndices.toList()) }
                            updateNotification("专项热身", "请回到养夏核对本项后再继续")
                            return@launch
                        }
                        playedIndices.add(nextEventIdx)
                        dispatchEventAudio(ev, settings)
                        nextEventIdx++
                    }

                    if (nowSec >= tl.totalDuration) {
                        accumulatedSec = tl.totalDuration
                        WorkoutPlaybackBus.update {
                            it.copy(
                                status = WorkoutPhaseStatus.COMPLETED,
                                elapsedSec = tl.totalDuration,
                                lastEventIndex = tl.events.lastIndex,
                                playedEventIndices = playedIndices.toList(),
                            )
                        }
                        releaseWakeLock()
                        ServiceCompat.stopForeground(this@WorkoutPlaybackService, ServiceCompat.STOP_FOREGROUND_REMOVE)
                        stopSelf()
                        break
                    }

                    WorkoutPlaybackBus.update {
                        it.copy(
                            elapsedSec = nowSec,
                            lastEventIndex = (nextEventIdx - 1).coerceAtLeast(-1),
                            playedEventIndices = playedIndices.toList(),
                            ttsChineseAvailable = audioEngine.ttsChineseAvailable,
                            narrationOn = narrationOn(settings),
                            narrating = audioEngine.narrating,
                        )
                    }
                    delay(33L)
                }
            } finally {
                if (WorkoutPlaybackBus.state.value.status != WorkoutPhaseStatus.PLAYING) {
                    releaseWakeLock()
                }
            }
        }
    }

    private fun narrationOn(settings: PlaybackSettingsDto): Boolean =
        audioEngine.ttsChineseAvailable && !forceOfflineVoice && settings.voiceEngine != "embedded" && settings.voiceVolume > 0

    private fun dispatchEventAudio(ev: TimelineEventDto, settings: PlaybackSettingsDto) {
        // 讲解、呼吸练习那一段过去了，原文还没念完：停掉，不和下一组的准备、报数叠在一起
        if (ev.state != "explain" && ev.state != "breathing") audioEngine.stopNarration()
        // 讲解、呼吸练习的原文（第一个事件带）：有系统中文语音才念，先念原文，同一刻的短口令改走离线音频
        val narration = ev.narration
        if (!narration.isNullOrBlank() && narrationOn(settings)) {
            audioEngine.speakNarration(narration, (settings.voiceVolume * ev.voiceVolScale).roundToInt().coerceIn(0, 100))
        }
        if (ev.cueType != "none") {
            audioEngine.playCue(
                cueType = ev.cueType,
                soundStyle = ev.style.ifBlank { settings.sound },
                isLastThree = ev.isLastThree,
                isSetFinalRep = ev.isSetFinalRep,
                volumePct = settings.soundVolume,
            )
            if (vibrateEnabled && (ev.cueType == "rep" || ev.cueType == "count-go" || ev.isSetFinalRep)) {
                audioEngine.vibrateTick(strong = ev.isSetFinalRep)
            }
        }
        val bp = ev.breathPluck
        if (bp != null) {
            audioEngine.playBreathPluck(
                direction = bp.direction,
                isRestPhase = bp.isRestPhase,
                volumePct = settings.breathVolume,
            )
        }
        if (!ev.voice.isNullOrBlank() || !ev.voiceTokens.isNullOrEmpty()) {
            val vol = (settings.voiceVolume * ev.voiceVolScale).roundToInt().coerceIn(0, 100)
            audioEngine.speak(
                text = ev.voice,
                tokens = ev.voiceTokens,
                bpm = if (ev.bpm > 0) ev.bpm else settings.bpm,
                volumePct = vol,
                forceOffline = forceOfflineVoice || settings.voiceEngine == "embedded",
            )
        }
    }

    private fun acquireWakeLock() {
        runCatching {
            val wl = wakeLock ?: return
            if (!wl.isHeld) wl.acquire(90 * 60 * 1000L)
        }
    }

    private fun releaseWakeLock() {
        runCatching {
            val wl = wakeLock ?: return
            if (wl.isHeld) wl.release()
        }
    }

    private fun ensureChannel() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val ch = NotificationChannel(CHANNEL_ID, "跟练语音播报", NotificationManager.IMPORTANCE_LOW).apply {
            description = "锁屏及后台持续播报跟练报数与呼吸提示"
            setSound(null, null)
        }
        nm.createNotificationChannel(ch)
    }

    private fun buildNotification(title: String, text: String): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply { flags = Intent.FLAG_ACTIVITY_SINGLE_TOP },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val pauseIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, WorkoutPlaybackService::class.java).apply { action = WorkoutPlaybackBus.ACTION_TOGGLE_PAUSE },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val publicVersion = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("养夏跟练")
            .setContentText("正在语音播报中")
            .setOngoing(true)
            .build()
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(openIntent)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion)
            .setOngoing(true)
            .apply {
                val st = WorkoutPlaybackBus.state.value
                if (st.status == WorkoutPhaseStatus.PAUSED && st.course?.age == "a65")
                    addAction(0, "回到养夏核对陪护", openIntent)
                else if (st.gear.isNotEmpty() && st.status == WorkoutPhaseStatus.PAUSED)
                    addAction(0, "回到养夏核对器材", openIntent)
                else addAction(0, "暂停 / 继续", pauseIntent)
            }
            .build()
    }

    private fun updateNotification(title: String, text: String) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIFICATION_ID, buildNotification(title, text))
    }

    override fun onDestroy() {
        tickerJob?.cancel()
        releaseWakeLock()
        repo.quickJsProvider.close()
        audioEngine.close()
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL_ID = "yangxia_workout_playback"
        private const val NOTIFICATION_ID = 4201
    }
}
