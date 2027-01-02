package com.yangxia.app.service

import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.storage.WorkoutCheckpointStore
import com.yangxia.app.storage.WorkoutProgressCheckpoint
import com.yangxia.app.storage.WorkoutSessionRecord
import com.yangxia.app.storage.strictestSupervision
import com.yangxia.app.day.isGripRow
import com.yangxia.app.day.lessonName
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
import com.yangxia.app.audio.NarrationChoice
import com.yangxia.app.audio.OnlineShortPlayback
import com.yangxia.app.audio.permitsNarration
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

enum class WorkoutPhaseStatus { IDLE, PLAYING, PAUSED, COMPLETED }

/** 跟练服务只取标准课名。最低可行课的标题取自动作原文，也须服从自由文本限制。 */
internal fun CourseDto?.notificationTitle(prefix: String, includeOriginal: Boolean = true): String =
    listOfNotNull(prefix.takeIf(String::isNotBlank), this?.takeUnless {
        !includeOriginal && it.source.variant.orEmpty().startsWith("minimum-")
    }?.lessonName()?.label
        ?: this?.name?.takeIf { includeOriginal && it.isNotBlank() }).joinToString(" · ")

internal fun WorkoutPhaseStatus.publicNotificationText() = when (this) {
    WorkoutPhaseStatus.PLAYING -> "正在跟练"
    WorkoutPhaseStatus.PAUSED -> "跟练已暂停"
    WorkoutPhaseStatus.IDLE, WorkoutPhaseStatus.COMPLETED -> "正在准备结束"
}

internal const val WORKOUT_CHANNEL_NAME = "跟练状态"
internal const val WORKOUT_CHANNEL_DESCRIPTION = "在锁屏或后台显示跟练状态，可返回养夏查看或操作。声音按播放设置和设备情况提供。"

internal data class WorkoutNotice(
    val title: String,
    val text: String,
    val returnAction: String? = null,
)

/** 文字和操作从同一份会话状态产生。详情也不用档案代号、原始课名、病情和录音状态。 */
internal fun WorkoutSessionState.workoutNotice(): WorkoutNotice {
    val title = course.notificationTitle(if (status == WorkoutPhaseStatus.PAUSED) "已暂停" else "养夏跟练",
        includeOriginal = false)
    return when (status) {
        WorkoutPhaseStatus.PLAYING -> WorkoutNotice(title, "正在跟练，点此返回养夏")
        WorkoutPhaseStatus.PAUSED -> when {
            standPending -> WorkoutNotice(title, "请回到养夏查看坐站起提示", "查看坐站起提示")
            specificPending != null -> WorkoutNotice(title, "请回到养夏核对本项后再继续", "回到养夏核对热身")
            course?.age == "a65" -> WorkoutNotice(title, "请回到养夏重新核对这次陪护", "回到养夏核对陪护")
            gear.isNotEmpty() -> WorkoutNotice(title, "请回到养夏重新核对现场器材", "回到养夏核对器材")
            else -> WorkoutNotice(title, "跟练已暂停，点此返回养夏")
        }
        WorkoutPhaseStatus.IDLE, WorkoutPhaseStatus.COMPLETED -> WorkoutNotice("养夏跟练", status.publicNotificationText())
    }
}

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
    val revertible: Set<Int>? = null,
    val gripStopped: Boolean = false,
    val manualSets: Int = 0,
    val endedAtIso: String? = null,
    val standBreathingDone: Boolean = false,
    val standSets: Int = 0,
    val voicePin: String? = null,
    val voiceState: String? = null,
    val voiceScriptId: String? = null,
) {
    /** 只在实际停止播放时调用。进程重建直接读断点，不重算结束时刻。 */
    internal fun finished(early: Boolean, at: Instant = Instant.now()): WorkoutSessionState =
        if (status == WorkoutPhaseStatus.COMPLETED) this else copy(
            status = WorkoutPhaseStatus.COMPLETED,
            early = early,
            endedAtIso = at.toString(),
            voiceState = null,
            voicePin = null,
            voiceScriptId = null,
            narrating = false,
        )

    internal fun saveFinish(store: WorkoutCheckpointStore, nextEventIdx: Int? = null): WorkoutSessionState =
        if (store.finish(this, nextEventIdx)) this else copy(
            early = true,
            stopReason = listOfNotNull(stopReason,
                "已停播，未能完整保存进度。请勿继续原课或手动项目，先保存实际已练部分。").joinToString("\n"),
        )

    internal fun checkpoint(nextEventIdx: Int): WorkoutProgressCheckpoint {
        val activeVoice = voicePin != null && (voiceState == "playing" || voiceState == "paused" || voiceState == "waiting")
        return WorkoutProgressCheckpoint(
            startEventId = startEventId,
            status = if (status == WorkoutPhaseStatus.COMPLETED) WorkoutProgressCheckpoint.STATUS_COMPLETED
                else WorkoutProgressCheckpoint.STATUS_PAUSED,
            elapsedSec = elapsedSec,
            nextEventIdx = nextEventIdx,
            lastEventIndex = lastEventIndex,
            playedEventIndices = playedEventIndices,
            early = early,
            gripStopped = gripStopped,
            specific = specific,
            specificPending = specificPending,
            standPending = standPending,
            stopReason = stopReason,
            jumped = jumped,
            sets = sets,
            reportedSymptoms = reportedSymptoms,
            manualSets = manualSets,
            supervision = supervision,
            endedAtIso = endedAtIso,
            standBreathingDone = standBreathingDone,
            standSets = standSets,
            voicePin = voicePin,
            voiceWasActive = activeVoice,
            voiceScriptId = voiceScriptId.takeIf { activeVoice },
        )
    }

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

    data class ResumePayload(
        val startedAtIso: String,
        val enforcedSettings: PlaybackSettingsDto,
        val elapsedSec: Double,
        val nextEventIdx: Int,
        val lastEventIndex: Int,
        val playedEventIndices: List<Int>,
        val early: Boolean = false,
        val gripStopped: Boolean = false,
        val specificPending: Int? = null,
        val standPending: Boolean = false,
        val jumped: Boolean = false,
        val sets: PlayedSets = PlayedSets(),
        val reportedSymptoms: Set<String> = emptySet(),
        val manualSets: Int = 0,
        val standBreathingDone: Boolean = false,
        val standSets: Int = 0,
        val voicePin: String? = null,
        val voiceWasActive: Boolean = false,
        val voiceScriptId: String? = null,
    )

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
        val revertible: Set<Int>? = null,
        val resume: ResumePayload? = null,
        // 仅这次新开练有效，不写入断点。
        val breathingLessonProvided: Boolean = false,
        val shortTimbre: String? = null,
        val sameVoiceTextOnly: Boolean = false,
        val onlineShort: OnlineShortPlayback? = null,
    )

    internal fun update(transform: (WorkoutSessionState) -> WorkoutSessionState) {
        _state.value = transform(_state.value)
    }

    fun isActiveWorkout(): Boolean {
        val st = _state.value.status
        return st == WorkoutPhaseStatus.PLAYING || st == WorkoutPhaseStatus.PAUSED
    }

    fun startWorkout(context: Context, payload: StartPayload) {
        val previous = _state.value
        val resume = payload.resume
        if (resume != null) {
            check(!resume.gripStopped && !resume.early && resume.reportedSymptoms.isEmpty()) {
                "本次跟练已提前结束，不能继续播放。"
            }
            _state.value = WorkoutSessionState(
                status = WorkoutPhaseStatus.PAUSED,
                profileId = payload.profileId,
                profileCode = payload.profileCode,
                courseRecordId = payload.courseRecordId,
                courseSnapshotHash = payload.courseSnapshotHash,
                course = payload.course,
                courseJson = payload.courseJson,
                plan = payload.plan,
                settings = resume.enforcedSettings,
                startedAtIso = resume.startedAtIso,
                elapsedSec = resume.elapsedSec,
                lastEventIndex = resume.lastEventIndex,
                playedEventIndices = resume.playedEventIndices,
                startEventId = payload.startEventId,
                originalOwner = payload.originalOwner,
                early = resume.early,
                gripText = payload.gripText,
                gear = payload.gear,
                specific = payload.specific,
                specificPending = resume.specificPending,
                standPending = resume.standPending,
                standRecheck = if (resume.standPending) 1L else 0L,
                supervision = payload.supervision,
                jumped = resume.jumped,
                sets = resume.sets,
                originalTimezone = payload.originalTimezone,
                reportedSymptoms = resume.reportedSymptoms,
                revertible = payload.revertible,
                gripStopped = resume.gripStopped,
                manualSets = resume.manualSets,
                standBreathingDone = resume.standBreathingDone,
                standSets = resume.standSets,
                voicePin = resume.voicePin,
                voiceState = if (resume.voiceWasActive) "paused" else null,
                voiceScriptId = if (resume.voiceWasActive) (resume.voiceScriptId ?: com.yangxia.app.data.VoiceScripts.DEFAULT_SCRIPT_ID) else null,
            )
        }
        pendingStartPayload = payload
        RelaxationPreview.stop()
        try {
            val intent = Intent(context, WorkoutPlaybackService::class.java).apply { action = ACTION_START }
            checkNotNull(context.startForegroundService(intent)) { "跟练服务暂时无法启动，请重试。" }
        } catch (e: Exception) {
            if (pendingStartPayload === payload) {
                pendingStartPayload = null
                _state.value = previous
            }
            throw e
        }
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

    fun restoreCompleted(state: WorkoutSessionState) {
        _state.value = state.copy(status = WorkoutPhaseStatus.COMPLETED)
    }

    fun markGripStopped(context: Context, startEventId: String) {
        val st = _state.value
        if (startEventId.isBlank() || st.startEventId != startEventId || st.status != WorkoutPhaseStatus.PAUSED) return
        // 暂停时游标已落盘。结案和握力停止共用一次原子替换，不等第二个服务命令。
        val stopped = st.finished(early = true).copy(gripStopped = true)
        resumeChecks.cancel()
        if (pendingStartPayload?.startEventId == startEventId) pendingStartPayload = null
        _state.value = stopped.saveFinish(WorkoutCheckpointStore(context))
        runCatching { context.stopService(Intent(context, WorkoutPlaybackService::class.java)) }
    }

    /** 用户确认后在主线程串行落盘和更新界面，旧页面或失效的确认不能放行动作。 */
    internal fun retainSupervision(context: Context, expected: WorkoutSessionState, mode: String): Boolean {
        val st = _state.value
        if (st != expected || st.reportedSymptoms.isNotEmpty() || st.stopReason != null ||
            strictestSupervision(st.supervision, mode) != mode) return false
        when (st.status) {
            WorkoutPhaseStatus.PAUSED -> if (!st.standPending || st.seniorPolicy?.allows(mode) != true) return false
            WorkoutPhaseStatus.COMPLETED -> if (st.early || st.endedAtIso == null) return false
            else -> return false
        }
        if (!WorkoutCheckpointStore(context).retainSupervision(st, mode)) return false
        _state.value = st.copy(supervision = mode, seniorPolicy = st.seniorPolicy?.retaining(mode))
        return true
    }

    fun updateStandProgress(context: Context, startEventId: String, prepared: Boolean, count: Int) {
        val st = _state.value
        if (startEventId.isBlank() || st.startEventId != startEventId || !st.standPending ||
            st.status != WorkoutPhaseStatus.PAUSED) return
        val stand = st.course?.coaching?.manualStand ?: return
        if (count !in 0..stand.sets) return
        val updated = st.copy(standBreathingDone = st.standBreathingDone || prepared, standSets = count)
        WorkoutCheckpointStore(context).updateProgressField(startEventId) {
            it.copy(standBreathingDone = updated.standBreathingDone, standSets = count)
        }
        _state.value = updated
    }

    fun updateManualSets(context: Context, startEventId: String, count: Int) {
        if (startEventId.isBlank()) return
        update { if (it.startEventId == startEventId && it.manualSets != count) it.copy(manualSets = count) else it }
        WorkoutCheckpointStore(context).updateProgressField(startEventId) {
            if (it.manualSets == count) it else it.copy(manualSets = count)
        }
    }

    fun recordReportedSymptom(context: Context, startEventId: String, label: String) {
        update { if (it.startEventId == startEventId) it.copy(reportedSymptoms = it.reportedSymptoms + label) else it }
        if (startEventId.isNotBlank()) {
            WorkoutCheckpointStore(context).updateProgressField(startEventId) {
                it.copy(reportedSymptoms = it.reportedSymptoms + label)
            }
        }
    }

    fun clearSession(context: Context? = null, startEventId: String? = null) {
        if (context != null) WorkoutCheckpointStore(context).clear(startEventId)
        resetToIdle()
    }

    fun abortAndStop(context: Context) {
        pendingStartPayload = null
        clearSession(context)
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
    private val checkpointStore by lazy { WorkoutCheckpointStore(this) }
    private var permissionJob: Job? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    @Volatile private var tickerJob: Job? = null
    /** 开练前等系统语音初始化的那一小会儿：时间轴还没开始走（这时暂停、跳段不把等的时间算成练过的）。 */
    @Volatile private var waitingForVoice = false
    private lateinit var audioEngine: AndroidAudioEngine
    private var narration: WorkoutNarration? = null
    private var breathingLessonProvided = false
    private var voiceJob: Job? = null
    private var wakeLock: PowerManager.WakeLock? = null

    private var forceOfflineVoice: Boolean = false
    private var vibrateEnabled: Boolean = true
    private var baseElapsedRealtimeMs: Long = 0L
    private var lastCheckpointRealtimeMs: Long = 0L
    private var accumulatedSec: Double = 0.0
    private var nextEventIdx: Int = 0
    private val playedIndices = linkedSetOf<Int>()

    override fun onCreate() {
        super.onCreate()
        audioEngine = AndroidAudioEngine(this, onFocusLost = {
            if (WorkoutPlaybackBus.state.value.status == WorkoutPhaseStatus.PLAYING) {
                togglePause(null, null, -1, -1)
            }
        })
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
                        buildNotification(WorkoutSessionState()),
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

    private fun persistProgress(st: WorkoutSessionState = WorkoutPlaybackBus.state.value): Boolean {
        if (st.startEventId.isBlank() || st.originalOwner.isNullOrBlank()) return false
        val saved = checkpointStore.updateProgress(st.checkpoint(nextEventIdx))
        lastCheckpointRealtimeMs = SystemClock.elapsedRealtime()
        return saved
    }

    private fun closeNarration() {
        voiceJob?.cancel()
        narration?.close()
        narration = null
    }

    private fun startSession(payload: WorkoutPlaybackBus.StartPayload) {
        tickerJob?.cancel()
        closeNarration()
        breathingLessonProvided = payload.resume == null && payload.breathingLessonProvided
        audioEngine.stopAllPlayback()
        audioEngine.selectShortVoice(payload.shortTimbre)
        forceOfflineVoice = payload.forceOfflineVoice
        vibrateEnabled = payload.vibrate
        playedIndices.clear()

        val resume = payload.resume
        // 融合本机设备音量与音色偏好，再经安全下限硬覆盖（floor == "pluck" 时 breathVolume 恒 >= 15）
        val enforcedSettings = resume?.enforcedSettings ?: run {
            val mergedSettings = payload.plan.effectiveSettings.copy(
                sound = payload.deviceSoundStyle.ifBlank { payload.plan.effectiveSettings.sound },
                voiceVolume = payload.deviceVoiceVol.coerceIn(0, 100),
                soundVolume = payload.deviceCueVol.coerceIn(0, 100),
                breathVolume = payload.deviceBreathVol.coerceIn(0, 100),
            )
            LiveViewMath.enforceSafetyFloor(mergedSettings, payload.plan.floor)
        }
        val online = payload.onlineShort?.takeIf {
            !forceOfflineVoice && enforcedSettings.voiceVolume > 0 && it.audio.bank.timbre == payload.shortTimbre
        }
        audioEngine.selectOnlineShort(online)
        baseElapsedRealtimeMs = SystemClock.elapsedRealtime()

        // 先登记本次开练并核对可练范围。坐站起只显示原文，不启动计时、语音或自动记组。
        // 跨进程恢复统一进暂停态，需本人点击继续并完成适用复核后才恢复出声。
        val manual = resume?.standPending ?: (payload.course.coaching?.manualStand != null)
        val startedIso = resume?.startedAtIso ?: Instant.now().toString()
        if (resume != null) {
            accumulatedSec = resume.elapsedSec
            nextEventIdx = resume.nextEventIdx
            playedIndices.addAll(resume.playedEventIndices)
        } else {
            accumulatedSec = 0.0
            nextEventIdx = 0
        }
        val initialStatus = if (resume != null || manual) WorkoutPhaseStatus.PAUSED else WorkoutPhaseStatus.PLAYING
        // 同一内容可能另有内置别名。失去原配对不能借回退音轨继续严格同声讲解。
        val opening = audioEngine.activeShort()
        val choice = NarrationChoice(payload.sameVoiceTextOnly, online) {
            opening != null && opening.source === online && audioEngine.activeShort() === opening
        }
        val voice = WorkoutNarration(repo, audioEngine, enforcedSettings, forceOfflineVoice, resume,
            payload.plan.timeline.events, choice)
        narration = voice
        WorkoutPlaybackBus.update {
            WorkoutSessionState(
                specific = payload.specific,
                specificPending = resume?.specificPending,
                standPending = manual,
                standRecheck = if (resume != null && manual) 1L else 0L,
                status = initialStatus,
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
                startedAtIso = startedIso,
                elapsedSec = accumulatedSec,
                lastEventIndex = resume?.lastEventIndex ?: -1,
                playedEventIndices = playedIndices.toList(),
                ttsChineseAvailable = audioEngine.ttsChineseAvailable,
                early = resume?.early ?: false,
                gripStopped = resume?.gripStopped ?: false,
                jumped = resume?.jumped ?: false,
                sets = resume?.sets ?: PlayedSets(),
                reportedSymptoms = resume?.reportedSymptoms ?: emptySet(),
                revertible = payload.revertible,
                manualSets = resume?.manualSets ?: 0,
                standBreathingDone = resume?.standBreathingDone ?: false,
                standSets = resume?.standSets ?: 0,
                voicePin = resume?.voicePin,
                voiceState = if (resume?.voiceWasActive == true) "paused" else voice.state,
                voiceScriptId = if (resume?.voiceWasActive == true) (resume.voiceScriptId ?: com.yangxia.app.data.VoiceScripts.DEFAULT_SCRIPT_ID) else voice.scriptId,
            )
        }
        if (payload.startEventId.isNotBlank() && !payload.originalOwner.isNullOrBlank()) {
            if (resume == null) {
                checkpointStore.saveSession(
                    WorkoutSessionRecord(
                        startEventId = payload.startEventId,
                        profileId = payload.profileId,
                        profileCode = payload.profileCode,
                        originalOwner = payload.originalOwner,
                        originalTimezone = payload.originalTimezone,
                        courseRecordId = payload.courseRecordId,
                        courseSnapshotHash = payload.courseSnapshotHash,
                        course = payload.course,
                        courseJson = payload.courseJson,
                        plan = payload.plan,
                        settings = enforcedSettings,
                        startedAtIso = startedIso,
                        gripText = payload.gripText,
                        gear = payload.gear,
                        initialSupervision = payload.supervision,
                        revertible = payload.revertible,
                        forceOfflineVoice = payload.forceOfflineVoice,
                        shortTimbre = payload.shortTimbre,
                        sameVoiceTextOnly = payload.sameVoiceTextOnly,
                        onlineShortPin = audioEngine.activeOnlineShort()?.pin,
                        vibrate = payload.vibrate,
                        teenSafetyVersion = 1.takeIf { payload.course.age == "a13" },
                    ),
                    WorkoutPlaybackBus.state.value.checkpoint(nextEventIdx),
                )
                lastCheckpointRealtimeMs = SystemClock.elapsedRealtime()
            } else {
                persistProgress()
            }
        }

        startMediaPlaybackForeground(NOTIFICATION_ID, buildNotification(WorkoutPlaybackBus.state.value))
        if (initialStatus == WorkoutPhaseStatus.PLAYING) acquireWakeLock()
        // 预读只和课程许可核对并行，不等待网络，也不改变课程时间轴。
        voiceJob = scope.launch(Dispatchers.Main.immediate) {
            voice.prepare(payload) { nextEventIdx }
            val st = WorkoutPlaybackBus.state.value
            if (narration !== voice || st.startEventId != payload.startEventId || !WorkoutPlaybackBus.isActiveWorkout()) return@launch
            if (st.voicePin != voice.pin || st.voiceState != voice.state || st.voiceScriptId != voice.scriptId) {
                WorkoutPlaybackBus.update { it.copy(voicePin = voice.pin, voiceState = voice.state, voiceScriptId = voice.scriptId) }
                persistProgress()
            }
        }
        permissionJob?.cancel()
        permissionJob = scope.launch {
            launch { repo.watchCalendar(payload.profileId) }
            // 播放时每帧复核，暂停时也要释放已失权的音轨，不能等重新点继续才停用。
            launch(Dispatchers.Main) {
                voiceJob?.join()
                while (isActive && narration === voice && (voice.pin != null || audioEngine.activeOnlineShort() != null)) {
                    delay(500)
                    val st = WorkoutPlaybackBus.state.value
                    if (st.startEventId != payload.startEventId || st.status != WorkoutPhaseStatus.PAUSED) continue
                    audioEngine.activeOnlineShort()
                    voice.checkPermission()
                    if (voice.pin != st.voicePin || voice.state != st.voiceState || voice.scriptId != st.voiceScriptId) {
                        WorkoutPlaybackBus.update { it.copy(voicePin = voice.pin, voiceState = voice.state, voiceScriptId = voice.scriptId) }
                        persistProgress()
                    }
                }
            }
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
        val needVoice = plan.timeline.events.drop(nextEventIdx).any { !it.narration.isNullOrBlank() } &&
            permitsNarration(enforcedSettings, forceOfflineVoice)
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
            narration?.pause(accumulatedSec)
            audioEngine.stopAllPlayback()
            releaseWakeLock()
            WorkoutPlaybackBus.update {
                it.copy(status = WorkoutPhaseStatus.PAUSED, elapsedSec = accumulatedSec,
                    narrating = false, voiceState = narration?.state, voiceScriptId = narration?.scriptId,
                    playedEventIndices = playedIndices.toList())
            }
            persistProgress()
            updateNotification()
        } else if (st.status == WorkoutPhaseStatus.PAUSED) {
            if (st.specificPending != null && checkedStart != st.startEventId) {
                updateNotification()
                return
            }
            val senior = st.course?.age == "a65"
            if (senior && (checkedStart != st.startEventId || st.seniorPolicy?.allows(supervision) != true)) {
                updateNotification()
                return
            }
            if (st.gear.isNotEmpty() && checkedStart != st.startEventId) {
                updateNotification()
                return
            }
            // 通知栏、横竖屏共用这个入口。恢复前重新读取持久限制。
            scope.launch(Dispatchers.Main.immediate) {
                // 恢复时只等待本机断点引用的校验，不从网络补下，也不改用新版本。
                if (st.voicePin != null) voiceJob?.join()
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
                if (senior && current.seniorPolicy?.allows(supervision) != true) return@launch
                val nextSupervision = if (senior) supervision else (supervision ?: current.supervision)
                val playing = current.copy(status = WorkoutPhaseStatus.PLAYING, supervision = nextSupervision,
                    seniorPolicy = current.seniorPolicy?.retaining(nextSupervision), standPending = false,
                    specific = if (current.specificPending != null) current.specific - current.specificPending else current.specific,
                    specificPending = null)
                // 新陪护要求必须先写入，避免刚恢复就退出时按开练时较宽的条件续播。
                if (!persistProgress(playing) && senior) {
                    finishSession("本机未能保存本次陪护核对，已停止播放。请保存实际已练部分。")
                    return@launch
                }
                baseElapsedRealtimeMs = SystemClock.elapsedRealtime()
                WorkoutPlaybackBus.update { playing }
                acquireWakeLock()
                beginAudio(requireNotNull(current.plan), requireNotNull(current.settings))
                updateNotification()
            }
        }
    }

    /** 按段精准跳转（上一段 / 下一段）：落点对齐整段起点，不破坏呼吸节拍，暂停中跳段只刷新画面不播报。 */
    private fun jumpStage(delta: Int) {
        val st = WorkoutPlaybackBus.state.value
        if (!WorkoutPlaybackBus.isActiveWorkout() || st.standPending || st.specificPending != null) return
        val tl = st.plan?.timeline ?: return
        val cur = if (st.status == WorkoutPhaseStatus.PLAYING) currentElapsedSec() else accumulatedSec
        val (targetEvIdx, targetSec) = LiveViewMath.adjacentStageTarget(tl, cur, delta) ?: return
        accumulatedSec = targetSec
        nextEventIdx = targetEvIdx
        breathingLessonProvided = false
        narration?.leave()
        audioEngine.stopAllPlayback()
        WorkoutPlaybackBus.update {
            it.copy(elapsedSec = targetSec, lastEventIndex = targetEvIdx, jumped = true,
                voiceState = null, voiceScriptId = null, narrating = false, narrationOn = false,
                sets = it.sets.jump(tl.events, cur, targetEvIdx))
        }
        persistProgress()
        // 停旧音频和保存断点的耗时不计入新段，避免错过录音的句首。
        baseElapsedRealtimeMs = SystemClock.elapsedRealtime()
    }

    private fun finishSession(reason: String? = null) {
        permissionJob?.cancel()
        closeNarration()
        val st = WorkoutPlaybackBus.state.value
        if (st.status == WorkoutPhaseStatus.COMPLETED || st.status == WorkoutPhaseStatus.IDLE) return
        val completed = st.finished(early = true).copy(
            elapsedSec = if (st.status == WorkoutPhaseStatus.PLAYING) currentElapsedSec() else st.elapsedSec,
            stopReason = reason,
            playedEventIndices = playedIndices.toList(),
        )
        tickerJob?.cancel()
        audioEngine.stopAllPlayback()
        releaseWakeLock()
        WorkoutPlaybackBus.update { completed.saveFinish(checkpointStore, nextEventIdx) }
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
                if (WorkoutPlaybackBus.state.value.status == WorkoutPhaseStatus.PLAYING) narration?.resume()
                while (isActive) {
                    val st = WorkoutPlaybackBus.state.value
                    if (st.status != WorkoutPhaseStatus.PLAYING) break
                    val plan = st.plan ?: break
                    val settings = st.settings ?: plan.effectiveSettings
                    val tl = plan.timeline
                    val nowSec = currentElapsedSec()

                    var emittedNewEvent = false
                    while (nextEventIdx < tl.events.size && tl.events[nextEventIdx].time <= nowSec) {
                        val ev = tl.events[nextEventIdx]
                        // 不消耗当前事件。本人核对后从本拍继续，不把手动热身算成正式组。
                        if (ev.itemIndex in st.specific && ev.state in listOf("prep", "action")) {
                            accumulatedSec = ev.time
                            narration?.leave()
                            audioEngine.stopAllPlayback()
                            WorkoutPlaybackBus.update { it.copy(status = WorkoutPhaseStatus.PAUSED,
                                specificPending = ev.itemIndex, elapsedSec = accumulatedSec,
                                voiceState = null, voiceScriptId = null, narrating = false,
                                playedEventIndices = playedIndices.toList()) }
                            persistProgress()
                            updateNotification()
                            return@launch
                        }
                        playedIndices.add(nextEventIdx)
                        dispatchEventAudio(plan, ev, settings, nowSec)
                        nextEventIdx++
                        emittedNewEvent = true
                    }

                    audioEngine.activeOnlineShort()
                    narration?.tick(nowSec)
                    if (nowSec >= tl.totalDuration) {
                        closeNarration()
                        accumulatedSec = tl.totalDuration
                        val completed = st.finished(early = false).copy(
                            elapsedSec = tl.totalDuration,
                            lastEventIndex = tl.events.lastIndex,
                            playedEventIndices = playedIndices.toList(),
                        )
                        WorkoutPlaybackBus.update { completed.saveFinish(checkpointStore, nextEventIdx) }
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
                            narrationOn = narrationOn(settings) || narration?.state == "playing",
                            narrating = audioEngine.narrating || narration?.state == "playing",
                            voiceState = narration?.state,
                            voicePin = narration?.pin,
                            voiceScriptId = narration?.scriptId,
                        )
                    }
                    if (emittedNewEvent || SystemClock.elapsedRealtime() - lastCheckpointRealtimeMs >= 1_000L) {
                        persistProgress()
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
        audioEngine.ttsChineseAvailable && permitsNarration(settings, forceOfflineVoice)

    private fun dispatchEventAudio(plan: PlayerPlanResultDto, ev: TimelineEventDto, settings: PlaybackSettingsDto, elapsed: Double) {
        narration?.dispatch(ev, elapsed, suppressBreathingNarration = breathingLessonProvided)
        if (ev.shouldVibrate(vibrateEnabled)) {
            audioEngine.vibrateTick(strong = ev.isSetFinalRep)
        }
        playWorkoutSound(audioEngine, plan, nextEventIdx, settings, forceOfflineVoice, currentElapsedSec()) {
            val live = WorkoutPlaybackBus.state.value
            live.status == WorkoutPhaseStatus.PLAYING && live.plan === plan &&
                currentElapsedSec() - ev.time in 0.0..minOf(ev.beatDur, 0.15)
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
        val ch = NotificationChannel(CHANNEL_ID, WORKOUT_CHANNEL_NAME, NotificationManager.IMPORTANCE_LOW).apply {
            description = WORKOUT_CHANNEL_DESCRIPTION
            setSound(null, null)
        }
        nm.createNotificationChannel(ch)
    }

    private fun buildNotification(st: WorkoutSessionState): Notification {
        val notice = st.workoutNotice()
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
        // 隐藏详情时仅说明跟练状态，不透露档案或课程，也不把静音和暂停说成正在播报。
        val publicVersion = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("养夏跟练")
            .setContentText(st.status.publicNotificationText())
            .setOngoing(true)
            .build()
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(notice.title)
            .setContentText(notice.text)
            .setContentIntent(openIntent)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion)
            .setOngoing(true)
            .apply {
                if (notice.returnAction != null) addAction(0, notice.returnAction, openIntent)
                else if (st.status == WorkoutPhaseStatus.PLAYING || st.status == WorkoutPhaseStatus.PAUSED)
                    addAction(0, "暂停 / 继续", pauseIntent)
            }
            .build()
    }

    private fun updateNotification() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIFICATION_ID, buildNotification(WorkoutPlaybackBus.state.value))
    }

    override fun onDestroy() {
        tickerJob?.cancel()
        closeNarration()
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
