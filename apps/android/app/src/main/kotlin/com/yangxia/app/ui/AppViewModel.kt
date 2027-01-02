package com.yangxia.app.ui

import com.yangxia.app.service.finishedIndices
import android.app.Application
import com.yangxia.app.day.*
import com.yangxia.app.service.RelaxTimerService
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.yangxia.app.audio.AndroidAudioEngine
import com.yangxia.app.consent.ConsentLogic
import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.consent.ConsentStep
import com.yangxia.app.consent.TodayGate
import com.yangxia.app.data.LoginRefreshException
import com.yangxia.app.data.matchesPresentation
import com.yangxia.app.data.PendingSafetyReport
import com.yangxia.app.data.ProfileConsent
import com.yangxia.app.data.TodayRefresh
import com.yangxia.app.data.hasConfirmedSelf
import com.yangxia.app.data.UnverifiedConsent
import com.yangxia.app.data.UploadCount
import com.yangxia.app.data.ordinaryCount
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.data.VoiceSetting
import com.yangxia.app.data.OnlineShortAction
import com.yangxia.app.data.OnlineShortChoice
import com.yangxia.app.audio.OnlineShortPlayback
import com.yangxia.app.data.voiceScope
import com.yangxia.app.data.samePlayback
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.network.HttpApprovalRequired
import com.yangxia.app.network.serverBase
import com.yangxia.app.ui.screens.holdsCollection
import com.yangxia.app.ui.screens.ConsentMode
import com.yangxia.app.ui.screens.legacyEmergencyHelp
import com.yangxia.app.ui.screens.forRequiredTraining
import com.yangxia.app.ui.screens.DayWrites
import com.yangxia.app.ui.screens.guideIdentity
import com.yangxia.app.ui.screens.SummaryDraft
import com.yangxia.app.deeplink.DeepLinkParseResult
import com.yangxia.app.deeplink.DeepLinkResolution
import com.yangxia.app.deeplink.DeepLinkRouter
import com.yangxia.app.deeplink.DeepLinkRuntimeContext
import com.yangxia.app.deeplink.DeepLinkTarget
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.MotionClipMetaDto
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.player.TimelineDto
import com.yangxia.app.security.*
import com.yangxia.app.data.PendingWithdrawal
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.storage.LocalCollection
import com.yangxia.app.storage.PendingSessionEntity
import com.yangxia.app.storage.WorkoutProgressCheckpoint
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.Instant

enum class AppScreen { CHECKING, CONNECT, TODAY, WORKOUT, SUMMARY, SETTINGS, CONSENT, UPGRADE, LOST }

/** 每次读取使用独立实例，迟到的失败不能替换较新的设置。 */
internal class SettingsConsentRead(val profileId: String, val failed: Boolean = false)

/** 确认页现在看的是哪几条、看到第几条、看完回哪。 */
data class ConsentView(
    val profileId: String,
    val profileCode: String,
    val steps: List<ConsentStep>,
    val index: Int,
    val mode: ConsentMode,
    val big: Boolean,
    val backTo: AppScreen,
    val firstRecord: Boolean = false,
    val assistantUpdate: Boolean = false,
)

data class DeepLinkDialogState(
    val title: String,
    val message: String,
    val confirmTargetProfileId: String? = null,
    val confirmTarget: DeepLinkTarget? = null,
)

private const val DAY_QUEUED = "已经记在本机，联网后同步。"
private const val DAY_SYNCED = "已保存并同步"

@OptIn(ExperimentalCoroutinesApi::class)
class AppViewModel internal constructor(application: Application, val repo: YangXiaRepository) : AndroidViewModel(application) {
    constructor(application: Application) : this(application, YangXiaRepository(application))

    private val _screen = MutableStateFlow(AppScreen.CHECKING)
    val screen: StateFlow<AppScreen> = _screen.asStateFlow()

    // 主线程在切页、换档时立即使先前的异步操作失效。即使很快回到原页也要重新核对。
    internal val connection = ConnectionForm()
    private val _httpReview = MutableStateFlow<HttpReview?>(null)
    internal val httpReview = _httpReview.asStateFlow()
    private var scanInterrupted = false
    private var visit = 0L
    private var settingsVisit = 0L

    private fun invalidateVisit(keepSettings: Boolean = false) {
        visit++
        _httpReview.value = null
        if (!keepSettings) {
            settingsVisit = visit
            _settingsRead.value = null
            _playbackEditor.value = null
            stopVoiceSample()
            _withdrawLeft.value = null
        }
    }

    private fun navigate(next: AppScreen) {
        // 旧请求不能在凭据锁定后切回普通页面。只允许本次练习进入总结。
        if (storageLocked && next != AppScreen.LOST && next != AppScreen.SUMMARY && next != AppScreen.CHECKING) return
        if (_screen.value != next) {
            endListening()
            if (_screen.value == AppScreen.CONNECT) connection.reset()
            if (next == AppScreen.CONNECT) {
                connection.reset(repo.tokenStore.getServerUrl())
                if (scanInterrupted) connection.interrupted()
            }
            scanInterrupted = false
            invalidateVisit()
            if (_screen.value.isWorkout() && !next.isWorkout()) clearWorkoutViews()
        }
        if (next != AppScreen.SUMMARY) {
            _gripPrompt.value = null
            summaryDraft = null
        }
        _screen.value = next
        if (next == AppScreen.SETTINGS && _playbackEditor.value == null) beginPlaybackEdit()
    }

    private val _creds = MutableStateFlow<AuthCredentials?>(null)
    val creds: StateFlow<AuthCredentials?> = _creds.asStateFlow()

    private val _busy = MutableStateFlow(false)
    val busy: StateFlow<Boolean> = _busy.asStateFlow()

    private val _message = MutableStateFlow<String?>(null)
    private val _uploadCount = MutableStateFlow<UploadCount?>(null)
    internal val uploadCount = _uploadCount.asStateFlow()
    // 后发的一批不沿用上批条数。已入队的原件照常同步，迟到的回包不能覆盖新一批提示。
    private var uploadTurn = 0L
    private fun beginUploadFeedback(): Long {
        _uploadCount.value = null
        // 上一项的通用回执不能和新一项的失败并列。其他提示、待传原件和已保存的限制不变。
        _message.value?.takeIf { it == DAY_QUEUED || it == DAY_SYNCED }?.let { _message.compareAndSet(it, null) }
        return ++uploadTurn
    }
    val message: StateFlow<String?> = _message.asStateFlow()

    private val _error = MutableStateFlow<String?>(null)
    val error: StateFlow<String?> = _error.asStateFlow()

    private val _deepLinkDialog = MutableStateFlow<DeepLinkDialogState?>(null)
    val deepLinkDialog: StateFlow<DeepLinkDialogState?> = _deepLinkDialog.asStateFlow()

    private val _deferredDeepLink = MutableStateFlow<DeepLinkTarget?>(null)

    /** 外部链接指到的那节课："今天"页选中它，练前确认照样要答完才能开练（不从链接直接开练）。 */
    private val _focusCourseId = MutableStateFlow<String?>(null)
    val focusCourseId: StateFlow<String?> = _focusCourseId.asStateFlow()

    private val _motionRawMap = MutableStateFlow<Map<String, String>>(emptyMap())
    val motionRawMap: StateFlow<Map<String, String>> = _motionRawMap.asStateFlow()

    private val _motionMetaMap = MutableStateFlow<Map<String, MotionClipMetaDto>>(emptyMap())
    val motionMetaMap: StateFlow<Map<String, MotionClipMetaDto>> = _motionMetaMap.asStateFlow()

    private val _summarySetsDone = MutableStateFlow<List<Int>>(emptyList())
    val summarySetsDone: StateFlow<List<Int>> = _summarySetsDone.asStateFlow()
    private var summaryDraft: SummaryDraft? = null

    internal fun summaryFor(state: WorkoutSessionState): SummaryDraft? =
        summaryDraft?.takeIf { _screen.value == AppScreen.SUMMARY && it.matches(state) }

    internal fun discardSummary(draft: SummaryDraft) {
        if (draft !== summaryFor(workoutState.value) || draft.submitting || draft.symptoms.isNotEmpty() || _busy.value) return
        WorkoutPlaybackBus.clearSession(getApplication(), workoutState.value.startEventId.takeIf { it.isNotBlank() })
        backToToday()
    }
    private var offerGripOnce: String? = null
    private val _gripPrompt = MutableStateFlow<GripPrompt?>(null)
    val gripPrompt = _gripPrompt.asStateFlow()

    /** 这节课练完页能标"当场退回"的动作（服务端给的；null 是没给）。 */
    private val _revertibleItems = MutableStateFlow<Set<Int>?>(null)
    val revertibleItems: StateFlow<Set<Int>?> = _revertibleItems.asStateFlow()

    val devicePrefs: StateFlow<DevicePrefs> = repo.prefsStore.prefsFlow.stateIn(
        viewModelScope,
        SharingStarted.Eagerly,
        DevicePrefs(),
    )

    val profiles = _creds.flatMapLatest { c ->
        if (c == null) flowOf(emptyList()) else repo.db.profileDao().observeAll().map { rows ->
            rows.filter { it.profileId in c.grants }
        }
    }.stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    private val selected = combine(devicePrefs, _creds) { p, c ->
        val id = p.activeProfileId.ifBlank { c?.boundProfileId.orEmpty() }
        id to c?.ownerOrNull(id)
    }.distinctUntilChanged()

    internal val shortSetting = combine(screen, devicePrefs, _creds) { page, prefs, login ->
        if ((page == AppScreen.SETTINGS || page == AppScreen.TODAY) && login != null)
            login.voiceScope(prefs.activeProfileId.ifBlank { login.boundProfileId.orEmpty() }) else null
    }.distinctUntilChanged().flatMapLatest { key ->
        if (key == null) flowOf(null) else repo.voices.online.settings(repo, key).map { key to it }
    }.stateIn(viewModelScope, SharingStarted.Eagerly, null)

    internal val voiceSetting = combine(screen, devicePrefs, _creds) { page, prefs, login ->
        if (page == AppScreen.SETTINGS && login != null)
            login.voiceScope(prefs.activeProfileId.ifBlank { login.boundProfileId.orEmpty() }) else null
    }.distinctUntilChanged().flatMapLatest { key ->
        if (key == null) flowOf(null) else repo.voices.settings(repo, key)
    }.stateIn(viewModelScope, SharingStarted.Eagerly, null)

    val courses = selected.flatMapLatest { (id, owner) ->
        if (owner == null) flowOf(emptyList()) else repo.db.courseDao().observeByProfile(id)
    }.stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    internal val pendingDays = selected.flatMapLatest { (id, owner) ->
        if (owner == null) flowOf(emptyList()) else repo.db.dayDao().observePending(id)
            .map { rows -> rows.filter { it.offline && it.owner == owner } }
    }.stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    val pendingSessions = selected.flatMapLatest { (id, owner) ->
        if (owner == null) flowOf(emptyList()) else repo.db.pendingSessionDao().observeByProfile(id)
            .map { rows -> rows.filter { it.owner == owner } }
    }.stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    val clockSkewAlert = selected.flatMapLatest { (id, owner) ->
        if (owner == null) flowOf(null) else repo.db.pendingSessionDao().observeClockSkewAlert(id, owner)
    }.stateIn(viewModelScope, SharingStarted.Eagerly, null)

    // 不向当前登录人披露其他身份或已失权档案的数量。
    // 撤回必须涵盖当天事件和练习；失去可练缓存时仍按原授权查两条队列。
    internal val withdrawalCount = selected.flatMapLatest { (id, owner) ->
        if (owner == null) flowOf(null) else combine(
            repo.db.pendingSessionDao().observeByProfile(id), repo.db.dayDao().countMine(id, owner),
        ) { rows, days -> Triple(id, owner, rows.count { it.owner == owner } + days) }
    }.stateIn(viewModelScope, SharingStarted.Eagerly, null)

    val pendingTotal = _creds.flatMapLatest { c ->
        if (c == null || c.grants.isEmpty()) flowOf(0) else combine(c.grants.keys.map { id ->
            val owner = c.owner(id)
            combine(repo.db.pendingSessionDao().observeByProfile(id), repo.db.dayDao().countMine(id, owner)) { rows, n ->
                rows.count { it.owner == owner } + n
            }
        }) { it.sum() }
    }.stateIn(viewModelScope, SharingStarted.Eagerly, 0)

    private val _consentView = MutableStateFlow<ConsentView?>(null)
    val consentView: StateFlow<ConsentView?> = _consentView.asStateFlow()

    /** 设置里看的：这份档案的确认。 */
    private var settingsProfileId: String? = null
    private val _settingsConsent = MutableStateFlow<ConsentStatusDto?>(null)
    val settingsConsent: StateFlow<ConsentStatusDto?> = _settingsConsent.asStateFlow()
    private val _settingsRead = MutableStateFlow<SettingsConsentRead?>(null)
    internal val settingsRead = _settingsRead.asStateFlow()

    /** 撤回之前还有几条传不上去；null 是没在问。 */
    class WithdrawalDialog(val visit: Long, val pending: PendingWithdrawal)
    private val _withdrawLeft = MutableStateFlow<WithdrawalDialog?>(null)
    val withdrawLeft = _withdrawLeft.asStateFlow()

    private val _upgradeMin = MutableStateFlow<Int?>(null)
    val upgradeMin: StateFlow<Int?> = _upgradeMin.asStateFlow()

    /** 绑定或账号失效、档案失权、升级待核或本机凭据受阻。 */
    private val _lostKind = MutableStateFlow("")
    val lostKind: StateFlow<String> = _lostKind.asStateFlow()
    private val storageLocked get() = _lostKind.value == "storage" || repo.tokenStore.problem.value != null
    private var loginVisit = 0L
    private var startupLink: DeepLinkParseResult? = null
    private var pendingLost = false
    private var pendingUpgrade: Int? = null

    /** 换了服务商的提示点了"以后再说"的（这次打开不再提）。 */
    private val _suggestDismissed = MutableStateFlow<Set<String>>(emptySet())

    private val activePid: String get() = devicePrefs.value.activeProfileId.ifBlank { _creds.value?.boundProfileId.orEmpty() }
    private suspend fun storedPid() = repo.prefsStore.prefsFlow.first().activeProfileId.ifBlank { _creds.value?.boundProfileId }

    /** 现在这份档案的确认：拦着的、要不要提示重新看。 */
    val activeConsent: StateFlow<Pair<ProfileConsent, Boolean>> = combine(repo.consents, devicePrefs, _suggestDismissed, _creds) { m, p, dismissed, creds ->
        val pid = p.activeProfileId.ifBlank { creds?.boundProfileId.orEmpty() }
        if (creds?.ownerOrNull(pid) == null) return@combine ProfileConsent() to false
        val c = m[pid] ?: ProfileConsent()
        c to (pid !in dismissed && c.suggested?.let { ConsentLogic.steps(it).isNotEmpty() } == true)
    }.stateIn(viewModelScope, SharingStarted.Eagerly, ProfileConsent() to false)

    val workoutState = WorkoutPlaybackBus.state

    val dayScreen = combine(devicePrefs, _creds) { p,c -> p.activeProfileId.ifBlank { c?.boundProfileId.orEmpty() } to c?.token }
        .distinctUntilChanged().flatMapLatest { (id,token) ->
            if (id.isBlank() || token == null) flowOf(DayScreen()) else repo.dayScreen(id)
        }.stateIn(viewModelScope, SharingStarted.Eagerly, DayScreen())

    internal val dayWrites = DayWrites { view, event ->
        clearDayFailure(DayWriteKey(view.identity, action = event.copy(id = "")))
    }
    // 独立于 Activity 的生命周期。首次未读到时仍按核对中处理，旋转不丢失已核结果。
    internal val collectionLimits = repo.prefsStore.collectionLimits.retainedLimits(viewModelScope)
    private val _listening = MutableStateFlow<ListeningVisit?>(null)
    internal val listening = _listening.asStateFlow()

    internal fun beginListening(original: DayView, selection: ListeningSlot? = null) {
        val current = dayScreen.value.view ?: return
        if (_screen.value != AppScreen.TODAY || _listening.value != null || _busy.value ||
            current.identity != original.identity || activePid != current.profileId ||
            collectionLimits.value?.forOwner(current.profileId, current.cache.owner) != LocalCollection.OPEN ||
            !current.canListenHere(profiles.value.firstOrNull { it.profileId == activePid }, _creds.value) ||
            !current.isCurrentListeningDay(System.currentTimeMillis(), android.os.SystemClock.elapsedRealtime()) ||
            com.yangxia.app.service.RelaxationPreview.occupiedReason() != null) return
        val visit = ListeningVisit(current.identity, selection)
        _listening.value = visit
        // 息屏时也继续观察当前身份和限制。不能依赖界面重绘来停止旧声音。
        val allowed = combine(dayScreen, activeConsent, _creds, profiles, repo.access) { day, consent, login, list, access ->
            val v = day.view
            v != null && v.identity == visit.identity && activePid == v.profileId &&
                consent.first.required == null && consent.first.firstLook == null &&
                login != null && access?.sameAccess(login, v.profileId) == true &&
                v.canListenHere(list.firstOrNull { it.profileId == v.profileId }, login)
        }
        listeningWatch = viewModelScope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            collectionLimits.awaitListeningBlock(current.profileId, current.cache.owner, allowed)
            endListening(visit)
        }
        listeningWatch?.start()
    }

    private var listeningWatch: kotlinx.coroutines.Job? = null

    internal fun endListening(visit: ListeningVisit? = _listening.value) {
        if (visit == null || !_listening.compareAndSet(visit, null)) return
        listeningWatch?.cancel()
        listeningWatch = null
        com.yangxia.app.service.RelaxationPreview.stop()
    }
    private val dayWrite = Mutex()
    // 有重试入口的用原编号；普通按钮每次点选都会生成新编号，按同一档案日和同一操作认领错误。
    private data class DayWriteKey(val identity: List<String>, val id: String? = null, val action: DayEvent? = null)
    private val writing = mutableSetOf<DayWriteKey>()
    private var failedDayWrite: Pair<DayWriteKey, String>? = null

    private fun clearDayFailure(key: DayWriteKey) {
        failedDayWrite?.takeIf { it.first == key }?.let { (_, previous) ->
            _error.compareAndSet(previous, null)
            failedDayWrite = null
        }
    }

    internal suspend fun activityAction(view: DayView, slot: Assignment, action: String): DayView {
        if (activePid == view.profileId && _creds.value?.ownerOrNull(view.profileId) == view.cache.owner)
            beginUploadFeedback()
        return repo.activityAction(view, slot, action)
    }

    private fun record(v: DayView, key: DayWriteKey, saved: () -> Unit = {}, report: PendingSafetyReport? = null, make: suspend () -> DayEvent) {
        if (activePid != v.profileId) return
        val expected = _creds.value ?: return
        viewModelScope.launch {
            if (!writing.add(key)) return@launch
            val turn = beginUploadFeedback()
            val held = report?.let { dayWrites.safetyReports.getOrPut(it.id) { it } }
            var eventId = held?.id
            _busy.value = true
            try {
                dayWrite.withLock {
                    if (held != null && held.original.identity != v.identity) {
                        repo.recordHeldSafety(v, held) { dayWrites.safetyReports[held.id] === held }
                        return@withLock
                    }
                    val event = make()
                    eventId = event.id
                    val stop = dayWrites.guideStops[v.guideIdentity]
                    if (stop != null && event === stop.event && event.date < v.date) {
                        repo.recordHeldGuideStop(v, stop) { dayWrites.guideStops[v.guideIdentity] === stop }
                    } else repo.recordDay(v, event)
                }
                if (held != null) dayWrites.safetyReports.remove(held.id, held)
                saved()
                clearDayFailure(key)
                if (turn == uploadTurn && activePid == v.profileId) _message.value = DAY_QUEUED
            } catch (e: Exception) {
                if (e is com.yangxia.app.data.SportSafetySaved) {
                    dayWrites.sportStops.remove(held?.original?.identity ?: v.identity, e.report)
                    if (held != null) dayWrites.safetyReports.remove(held.id, held)
                }
                if (activePid == v.profileId) {
                    key.action?.takeIf { it.recoveryAssignmentId != null && eventId != null &&
                        _creds.value?.sameAccess(expected, v.profileId) == true }?.let {
                        dayWrites.failedCompletions[v.identity + checkNotNull(it.recoveryAssignmentId)] = it.copy(id = checkNotNull(eventId))
                    }
                    val reason = readable(e) ?: "没有记好，请核对后重试"
                    failedDayWrite = key to reason
                    _error.value = reason
                }
                return@launch
            } finally {
                writing.remove(key)
                _busy.value = writing.isNotEmpty()
            }
            runCatching { repo.flushPendingSessions() }.onSuccess { report ->
                if (turn != uploadTurn || activePid != v.profileId || report.authLost || !report.appliesTo(v.profileId, v.cache.owner) ||
                    _creds.value?.sameAccess(expected, v.profileId) != true) return@onSuccess
                if (report.lastError != null) _error.value = report.lastError
                // 同批可能还有其他记录。只用本条回执报成功，部分收件交给「今天」的收件结果解释。
                val ack = report.receipts.singleOrNull {
                    it.profileId == v.profileId && it.owner == v.cache.owner &&
                        !it.practice && eventId != null && it.eventId == eventId
                }
                _uploadCount.value = report.ordinaryCount(v.profileId, v.cache.owner, separateEvent = eventId)
                if (ack != null) _message.compareAndSet(DAY_QUEUED,
                    if (ack.restricted || ack.safetyOnly || ack.recheckRequired) null else DAY_SYNCED)
            }
        }
    }

    internal fun recordSymptom(draft: SummaryDraft, label: String) {
        val state = workoutState.value
        if (draft !== summaryFor(state) || state.status != WorkoutPhaseStatus.COMPLETED || label in state.reportedSymptoms) return
        val symptom = Symptoms(label == "疼痛", label == "头晕", label == "胸闷")
        if (!symptom.any) return
        _gripPrompt.value = null
        if (label !in draft.symptoms) draft.symptoms.add(label)
        // 先同步保留原身份和报告时刻。即使总结已经上传，也不能随总结删除这个独立信号。
        val stop = repo.symptomInbox.prepare(state, label)
        val captured = runCatching { repo.symptomInbox.capture(stop) }
        // 同一进程与断点重开总结时仍须保留勾选。离开本次练习时随总线与断点一并清空。
        WorkoutPlaybackBus.recordReportedSymptom(getApplication(), state.startEventId, label)
        val result = draft.supplement()
        viewModelScope.launch {
            // 锁定后没有今天页，仍按开练时的身份单独落盘。提交中的补报只等本机写入。
            try {
                withContext(NonCancellable) {
                    if (captured.isFailure) repo.symptomInbox.capture(stop)
                    repo.persistWorkoutSymptoms()
                }
                result?.complete(true)
            } catch (e: Exception) {
                result?.complete(false)
                // 提交后新增的补报由 awaitSupplements 单独提示，不能再要求保存已入队的总结。
                if (result == null && !draft.submitting && isActive && draft === summaryFor(workoutState.value)) {
                    _error.value = "未能单独记下不适，请先停练并保存本次记录。"
                }
                return@launch
            }
            if (isActive && !storageLocked && _creds.value?.ownerOrNull(state.profileId) == state.originalOwner) {
                runCatching { repo.flushPendingSessions() }
            }
        }
    }

    fun appendSafety(v: DayView, event: DayEvent, saved: () -> Unit) {
        val key = when {
            dayWrites.guideStops[v.guideIdentity]?.event === event -> DayWriteKey(v.guideIdentity, event.id)
            event.guide != null -> DayWriteKey(v.identity, action = event.copy(id = ""))
            else -> DayWriteKey(v.identity, event.id)
        }
        val report = if (dayWrites.guideStops[v.guideIdentity]?.event === event) null
            else dayWrites.safetyReports[event.id] ?: PendingSafetyReport.capture(v, event)
        record(v, report?.let { DayWriteKey(it.original.identity, it.id) } ?: key, saved, report) { event }
    }

    fun saveDay(v: DayView, event: DayEvent) = record(v, DayWriteKey(v.identity, action = event.copy(id = "")),
        saved = { event.recoveryAssignmentId?.let { dayWrites.failedCompletions.remove(v.identity + it) } }) { event }

    fun answerDay(v: DayView, choice: DaySelection, saved: () -> Unit) {
        val report = dayWrites.safetyReports[choice.id] ?: PendingSafetyReport.capture(v, choice)
        record(v, DayWriteKey(report?.original?.identity ?: v.identity, choice.id), saved, report) {
            repo.dayRules.answerEvent(v, choice.yes, choice.fall, choice.day, choice.id).also {
                if (it.pending == true) RelaxTimerService.stop(getApplication())
            }
        }
    }

    /** 试听专用纯离线音频引擎（复用单实例、不绑定 TTS，onCleared 统一释放，避免反复点击泄漏线程/服务）。 */
    private val sampleAudioEngine by lazy { AndroidAudioEngine(getApplication(), enableTts = false) }
    private var sampleEngineInitialized = false
    private val _sampleError = MutableStateFlow<String?>(null)
    internal val sampleError = _sampleError.asStateFlow()
    private val _playbackEditor = MutableStateFlow<PlaybackEditor?>(null)
    internal val playbackEditor = _playbackEditor.asStateFlow()

    // 普通换档和深链共用。写入期间不开播，写完后界面状态也可能还没跟上。
    private var switchingProfile = false

    /**
     * "今天"页显示一节课时先在后台把时间轴算好，点"开始跟练"直接用（小米 6 上第一次算要 300ms 左右，之后约 160ms）。
     * 课程、信封、本机设置、播放偏好任何一样变了，键就不一样，开练时照常重算。
     */
    // 同一编号可能换批次或预计算。连课程原件、快照、预计算一起比对，不使用可能碰撞的字符串散列。
    private data class PlanKey(val owner: String, val course: CachedCourseEntity, val prefs: DevicePrefs, val playbackJson: String?)
    private val preparedPlan = java.util.concurrent.atomic.AtomicReference<Pair<PlanKey, Triple<com.yangxia.app.player.DeliveryEnvelopeDto, String, com.yangxia.app.player.PlayerPlanResultDto>>?>(null)
    private var prepareJob: kotlinx.coroutines.Job? = null

    // 密钥查询可能在构造期间就返回。锁定时要清理的页面和预备课程必须已初始化。
    init {
        viewModelScope.launch {
            repo.access.collect { current ->
                val old = _creds.value ?: return@collect
                if (current == null || current.token != old.token || current == old) return@collect
                _creds.value = current
                if (old.grants.any { (id, grant) -> current.grants[id] != grant }) {
                    // 其他档案失权也要清除深链和预备课程，但不打断本档正在核对的告知或撤回。
                    val shown = when (_screen.value) {
                        AppScreen.SETTINGS -> settingsProfileId
                        AppScreen.CONSENT -> _consentView.value?.profileId
                        else -> null
                    }
                    val keepPage = shown != null && shown == activePid && current.sameAccess(old, shown)
                    clearPrivateViews(keepPage)
                    if (!keepPage && !inWorkout()) {
                        _lostKind.value = "gone"
                        navigate(AppScreen.LOST)
                    }
                }
            }
        }
        // 今日清单和单课预计算都可能在记录撤回后正常返回，不能只靠保存请求抛错来清稿。
        viewModelScope.launch {
            repo.consents.collect {
                if (_screen.value != AppScreen.SETTINGS) return@collect
                val id = activePid
                val revoked = withdrawal(id)
                if (revoked == null) {
                    reloadRecoveredSettings(id)
                    return@collect
                }
                _playbackEditor.value?.takeIf { it.profileId == id }?.let { editor ->
                    _playbackEditor.value = null
                    editor.clearAfterWithdrawal()
                }
                // 另一端可能在设置重试成功后撤回。旧的办理指引和放弃待传的弹窗不能继续显示。
                _message.value = null
                _withdrawLeft.value = null
                _settingsRead.value = null
                _settingsConsent.value = revoked
            }
        }
        viewModelScope.launch {
            repo.tokenStore.problem.collect { problem ->
                if (problem != null && _screen.value != AppScreen.CHECKING) lockStorage(problem.message)
            }
        }
        viewModelScope.launch {
            devicePrefs.map { it.voiceVol }.distinctUntilChanged().collect { if (it == 0) stopVoiceSample() }
        }
        restoreLogin()
        // 登录失效时先停播，保留练完页保存机会。
        viewModelScope.launch {
            repo.authLost.collect { token -> if (token == _creds.value?.token) lost() }
        }
        viewModelScope.launch {
            _screen.collect { s ->
                if (s != AppScreen.TODAY) return@collect
                // 没有凭据到不了今天页（锁的过程中有别的步骤正好切过来的，也挡住）
                if (_creds.value == null) navigate(if (_lostKind.value == "bound" || _lostKind.value == "account") AppScreen.LOST else AppScreen.CONNECT)
                else if (pendingLost) lost()
                else pendingUpgrade?.let { min ->
                    pendingUpgrade = null
                    showUpgrade(min)
                }
            }
        }
        viewModelScope.launch {
            combine(dayScreen, courses, gripPrompt) { day, rows, prompt -> Triple(day.view, rows, prompt) }
                .collectLatest { (view, rows, prompt) ->
                    if (prompt == null) return@collectLatest
                    if (view == null || gripRemainder(workoutState.value, view, rows) != prompt.guide) {
                        _gripPrompt.compareAndSet(prompt, null)
                        return@collectLatest
                    }
                    while (true) {
                        val date = runCatching {
                            view.cache.profileDate(System.currentTimeMillis(), android.os.SystemClock.elapsedRealtime())
                        }.getOrNull()
                        if (date != view.date) {
                            _gripPrompt.compareAndSet(prompt, null)
                            break
                        }
                        delay(1_000)
                    }
                }
        }
        viewModelScope.launch {
            workoutState.collect { st ->
                if (st.status == WorkoutPhaseStatus.COMPLETED && _screen.value == AppScreen.WORKOUT) {
                    prepareSummaryAndShow()
                }
                // 练完了、存好了（服务停了）才锁
                if (st.status == WorkoutPhaseStatus.IDLE && pendingLost && !inWorkout()) lost()
            }
        }
    }

    private fun AppScreen.isWorkout() = this == AppScreen.WORKOUT || this == AppScreen.SUMMARY
    private fun inWorkout() = _screen.value.isWorkout() || WorkoutPlaybackBus.isActiveWorkout()

    private fun showUpgrade(min: Int) {
        clearBanner()
        _upgradeMin.value = min.takeIf { it > 0 }
        navigate(AppScreen.UPGRADE)
    }

    /** 接口出错：太旧要升级、登录失效各去各的页；其余写在横幅上（网络出错的英文原文不给人看）。 */
    private suspend fun onFailure(e: Throwable, fallback: String, refresh: TodayRefresh? = null) {
        if (storageLocked) return
        when {
            e is CredentialException -> _error.value = e.problem.message
            e is ApiHttpException && e.isUpgradeRequired -> (e.minVersionCode ?: 0).let { if (inWorkout()) pendingUpgrade = it else showUpgrade(it) }
            // 401 由带原令牌的 authLost 订阅处理。旧请求不能锁住新的登录。
            e is ApiHttpException && e.isAuthLost -> Unit
            refresh?.courseFailure === e && e !is HttpApprovalRequired &&
                (e.unreachable() || e is ApiHttpException && e.status in setOf(408, 500, 502, 503, 504) &&
                    e.code !in setOf("READINESS_UNAVAILABLE", "CONSENT_WITHDRAWN", "CONSENT_REQUIRED")) ->
                _error.value = if (_screen.value == AppScreen.TODAY) "没取到今天的课程。请联网后点右上角「刷新」。"
                    else "没取到今天的课程。请联网后回「今天」点「刷新」。"
            else -> _error.value = readable(e) ?: fallback
        }
    }

    private fun readable(e: Throwable): String? = readable(e.message)
    private fun readable(m: String?): String? = m?.takeIf { t -> t.any { it in '\u4e00'..'\u9fa5' } }

    /** 锁住。正在练、在练完页的先记着，存好回到今天页（或者服务停了）再锁。 */
    private suspend fun lost() {
        val c = _creds.value ?: return
        if (inWorkout()) {
            // 仓库已锁课并移除可读副本，练完页仍可按开练时身份保存实际练习。
            pendingLost = true
            return
        }
        pendingLost = false
        val kind = if (c.sessionKind == "mobile_bound") "bound" else "account"
        _creds.value = null
        clearPrivateViews()
        _lostKind.value = kind
        navigate(AppScreen.LOST)
    }

    private fun clearPrivateViews(keepConsentPage: Boolean = false) {
        endListening()
        invalidateVisit(keepConsentPage)
        if (_creds.value == null) dayWrites.clear()
        if (!keepConsentPage || _consentView.value?.profileId != activePid) _consentView.value = null
        if (!keepConsentPage || settingsProfileId != activePid) {
            settingsProfileId = null
            _settingsConsent.value = null
        }
        prepareJob?.cancel()
        preparedPlan.set(null)
        _suggestDismissed.value = emptySet()
        _deepLinkDialog.value = null
        startupLink = null
        _deferredDeepLink.value = null
        _focusCourseId.value = null
        // 名单变化会清掉旧档案页面。正在练或尚未保存的这一节仍按开练身份记实，离开后再清。
        if (!inWorkout()) clearWorkoutViews()
        clearBanner()
    }

    private fun clearWorkoutViews() {
        _motionRawMap.value = emptyMap()
        _motionMetaMap.value = emptyMap()
        _summarySetsDone.value = emptyList()
        _revertibleItems.value = null
    }

    private suspend fun loadWorkoutPresentation(session: WorkoutSessionState) {
        val course = session.course ?: return
        val original = runCatching {
            repo.db.courseDao().getByRecordId(session.courseRecordId)?.let { row ->
                repo.json.decodeFromString(com.yangxia.app.player.DeliveryEnvelopeDto.serializer(), row.envelopeJson)
                    .takeIf { row.matchesPresentation(session.profileId, session.courseRecordId, session.courseSnapshotHash, course, it) }
            }
        }.getOrNull()
        val revertible = session.revertible ?: original?.revertible?.toSet()
        val clipIds = course.allItems().mapNotNull { it.figure }.distinct()
        val (rawMap, metaMap) = runCatching { repo.loadMotionClips(clipIds, original?.motionHashes.orEmpty()) }
            .getOrElse { emptyMap<String, String>() to emptyMap() }
        _revertibleItems.value = revertible
        _motionRawMap.value = rawMap
        _motionMetaMap.value = metaMap
    }

    /** 凭据受阻冷启动时若有尚未入队的本机断点，转入总结供按开练原身份保存，不启动后台续播。 */
    private suspend fun hydrateLockedCheckpointIfIdle() {
        if (workoutState.value.status != WorkoutPhaseStatus.IDLE) return
        val stored = withContext(Dispatchers.IO) { repo.checkpointStore.load() } ?: return
        val rec = stored.record
        if (repo.savedWorkout(rec.profileId, rec.originalOwner, rec.startEventId)) {
            repo.checkpointStore.clear(rec.startEventId)
            return
        }
        val completed = stored.toCompletedSessionState(
            defaultStopReason = if (stored.progress.status != WorkoutProgressCheckpoint.STATUS_COMPLETED) {
                "上次跟练因应用退出已中断。"
            } else null,
        )
        repo.checkpointStore.updateProgress(
            stored.progress.copy(
                status = WorkoutProgressCheckpoint.STATUS_COMPLETED,
                early = completed.early,
                stopReason = completed.stopReason,
            ),
        )
        WorkoutPlaybackBus.restoreCompleted(completed)
    }

    /**
     * Activity 重建或进程回收重开后接回正在进行的跟练或未保存的总结：
     * 1. 进程内服务仍在运行或刚播完：核对归属未变且未入队后直接回到 WORKOUT / SUMMARY；
     * 2. 进程曾被系统回收：从本机断点核对归属、未入队与未结案状态，可续播时以暂停态拉起服务回 WORKOUT，
     *    已播完或不再满足当日可播条件时转入 SUMMARY 保存已练部分。
     */
    private suspend fun resumeOrRestoreWorkout(creds: AuthCredentials): Boolean {
        val inMemory = workoutState.value
        if (inMemory.status != WorkoutPhaseStatus.IDLE) {
            val owner = inMemory.originalOwner
            if (owner.isNullOrBlank() || creds.ownerOrNull(inMemory.profileId) != owner) {
                WorkoutPlaybackBus.abortAndStop(getApplication())
                return false
            }
            if (repo.savedWorkout(inMemory.profileId, owner, inMemory.startEventId)) {
                WorkoutPlaybackBus.clearSession(getApplication(), inMemory.startEventId)
                return false
            }
            if (storedPid() != inMemory.profileId) repo.selectProfile(inMemory.profileId, creds)
            loadWorkoutPresentation(inMemory)
            val latest = workoutState.value
            return when (latest.status) {
                WorkoutPhaseStatus.PLAYING, WorkoutPhaseStatus.PAUSED -> {
                    navigate(AppScreen.WORKOUT)
                    if (workoutState.value.status == WorkoutPhaseStatus.COMPLETED) {
                        prepareSummaryAndShow(AppScreen.WORKOUT)
                    }
                    true
                }
                WorkoutPhaseStatus.COMPLETED -> {
                    prepareSummaryAndShow(from = _screen.value)
                    _screen.value == AppScreen.SUMMARY
                }
                WorkoutPhaseStatus.IDLE -> false
            }
        }

        val stored = withContext(Dispatchers.IO) { repo.checkpointStore.load() } ?: return false
        val rec = stored.record
        val prog = stored.progress
        if (creds.ownerOrNull(rec.profileId) != rec.originalOwner) {
            repo.checkpointStore.clear(rec.startEventId)
            return false
        }
        if (repo.savedWorkout(rec.profileId, rec.originalOwner, rec.startEventId)) {
            repo.checkpointStore.clear(rec.startEventId)
            return false
        }
        val dayView = try { repo.requireDay(rec.profileId) }
            catch (e: CancellationException) { throw e }
            catch (_: Exception) { null }
        if (dayView != null && (rec.startEventId in dayView.state.closedStartIds || rec.startEventId in dayView.state.completedStartIds)) {
            repo.checkpointStore.clear(rec.startEventId)
            return false
        }
        if (storedPid() != rec.profileId) repo.selectProfile(rec.profileId, creds)
        // 即使仍能查到同一课次的缓存，换日也只允许按原日期保存实际练习。
        val originalDay = practiceTime(rec.startedAtIso, rec.originalTimezone)
        val previous = originalDay != null && (originalDay.day != originalDay.today ||
            dayView != null && dayView.date != originalDay.day.toString())
        val playable = !previous && stored.canResume && try {
            repo.stillPlayable(rec.profileId, rec.courseRecordId, rec.courseSnapshotHash, rec.startEventId, rec.gear)
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { false }
        return if (playable) {
            val prefs = repo.prefsStore.prefsFlow.first()
            val payload = stored.toResumeStartPayload(prefs).copy(
                onlineShort = if (prefs.forceOfflineVoice) null else repo.voices.short(repo, rec.profileId,
                    rec.courseRecordId, rec.courseSnapshotHash, rec.originalOwner, rec.shortTimbre, rec.onlineShortPin, true),
            )
            if (rec.onlineShortPin != null && payload.onlineShort == null) {
                repo.checkpointStore.removeShortPin(rec)
            }
            RelaxTimerService.stop(getApplication())
            try {
                WorkoutPlaybackBus.startWorkout(getApplication(), payload)
            } catch (e: CancellationException) {
                throw e
            } catch (_: RuntimeException) {
                // 本次开练已经发生，启动失败也不能重新领取一次。
                val stopped = stored.toCompletedSessionState("未能恢复播放，请先保存上次实际已练部分。")
                repo.checkpointStore.updateProgressField(rec.startEventId) {
                    it.copy(status = WorkoutProgressCheckpoint.STATUS_COMPLETED, early = true, stopReason = stopped.stopReason)
                }
                WorkoutPlaybackBus.restoreCompleted(stopped)
            }
            loadWorkoutPresentation(workoutState.value)
            navigate(AppScreen.WORKOUT)
            if (workoutState.value.status == WorkoutPhaseStatus.COMPLETED) {
                prepareSummaryAndShow(AppScreen.WORKOUT)
            }
            true
        } else {
            val completed = stored.toCompletedSessionState(
                defaultStopReason = if (prog.status != WorkoutProgressCheckpoint.STATUS_COMPLETED) {
                    if (stored.lacksTeenSafety) "上次开练时没有新版撞头和天气核对，不能续练。请保存实际已练部分，回到今天页联网刷新。"
                    else if (previous) "训练日期已变，不能继续上次的课。请保存实际已练部分。"
                    else "档案、日期或可练范围有变化。请先保存上次实际已练部分。"
                } else null,
            )
            repo.checkpointStore.updateProgress(
                prog.copy(
                    status = WorkoutProgressCheckpoint.STATUS_COMPLETED,
                    early = completed.early,
                    stopReason = completed.stopReason,
                ),
            )
            WorkoutPlaybackBus.restoreCompleted(completed)
            loadWorkoutPresentation(completed)
            prepareSummaryAndShow(from = _screen.value)
            _screen.value == AppScreen.SUMMARY
        }
    }

    /** 读取失败与真正退出分开处理。保留可读副本和队列，只撤掉界面的访问权。 */
    private fun lockStorage(reason: String) {
        loginVisit++
        pendingLost = false
        pendingUpgrade = null
        _lostKind.value = "storage"
        _creds.value = null
        clearPrivateViews()
        _gripPrompt.value = null
        _busy.value = false
        _error.value = reason
        RelaxTimerService.stop(getApplication())
        // 服务订阅同一个锁并负责停播。现有跟练页等它发出完成事件，练完页保留原草稿。
        if (_screen.value.isWorkout()) return
        val session = workoutState.value
        if (session.status == WorkoutPhaseStatus.COMPLETED && _screen.value != AppScreen.CHECKING) {
            // 已经回到普通页面，不能因稍后其他档案读取失败而打开以前的总结。
            WorkoutPlaybackBus.clearSession(getApplication(), session.startEventId.takeIf { it.isNotBlank() })
            navigate(AppScreen.LOST)
            return
        }
        if (session.status == WorkoutPhaseStatus.IDLE || session.originalOwner.isNullOrBlank() ||
            session.startEventId.isBlank() || session.course == null || session.plan == null) {
            navigate(AppScreen.LOST)
            return
        }
        // 活动重开时，服务可能刚结束本节。只接回进程内的这一次，已入队的不再提交。
        navigate(AppScreen.CHECKING)
        viewModelScope.launch {
            val finished = workoutState.first { it.status == WorkoutPhaseStatus.COMPLETED || it.startEventId != session.startEventId }
            if (finished.startEventId != session.startEventId || finished.originalOwner != session.originalOwner) {
                navigate(AppScreen.LOST)
                return@launch
            }
            val queued = try {
                repo.savedWorkout(finished.profileId, checkNotNull(finished.originalOwner), finished.startEventId)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                return@launch navigate(AppScreen.LOST)
            }
            if (workoutState.value != finished || queued) {
                if (queued && workoutState.value == finished) {
                    WorkoutPlaybackBus.clearSession(getApplication(), finished.startEventId.takeIf { it.isNotBlank() })
                }
                navigate(AppScreen.LOST)
            } else {
                loadWorkoutPresentation(finished)
                prepareSummaryAndShow(AppScreen.CHECKING)
            }
        }
    }

    private fun restoreLogin(retry: Boolean = false) = viewModelScope.launch {
        val attempt = ++loginVisit
        navigate(AppScreen.CHECKING)
        _busy.value = true
        val state: CredentialState
        val kind = try {
            state = repo.restoreCredentials(retry)
            if (state == CredentialState.Empty) {
                withContext(Dispatchers.IO) { repo.finishDisconnect() }
                repo.prefsStore.lostFlow.first()
            } else ""
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (attempt == loginVisit) {
                hydrateLockedCheckpointIfIdle()
                lockStorage((e as? CredentialException)?.problem?.message ?: "未能核对本机登录信息，请重试。")
            }
            return@launch
        }
        if (attempt != loginVisit) return@launch
        repo.tokenStore.problem.value?.let {
            hydrateLockedCheckpointIfIdle()
            return@launch lockStorage(it.message)
        }
        clearBanner()
        _busy.value = false
        _lostKind.value = kind
        when (state) {
            is CredentialState.Locked -> {
                hydrateLockedCheckpointIfIdle()
                return@launch lockStorage(state.problem.message)
            }
            CredentialState.Empty -> {
                if (workoutState.value.status != WorkoutPhaseStatus.IDLE) {
                    WorkoutPlaybackBus.abortAndStop(getApplication())
                }
                navigate(if (kind.isBlank()) AppScreen.CONNECT else AppScreen.LOST)
            }
            is CredentialState.Ready -> if (state.needsVerification || state.credentials.identity == null) {
                _lostKind.value = "upgrade"
                navigate(AppScreen.LOST)
                verifyUpgrade()
            } else {
                _creds.value = state.credentials
                if (!resumeOrRestoreWorkout(state.credentials)) {
                    navigate(AppScreen.TODAY)
                }
                requestHttpIfNeeded(state.credentials.serverUrl)
                // 即使未批准网络，仍须先从本机恢复已知撤回和离线限制。
                refreshAll()
            }
        }
        val link = startupLink
        startupLink = null
        if (link != null && _screen.value != AppScreen.LOST) applyLink(link)
    }

    private fun verifyUpgrade() = viewModelScope.launch {
        val address = serverBase(repo.tokenStore.getServerUrl())
        if (address == null) {
            _error.value = "原服务端地址格式无效，无法发送请求。请先在网页核对原登录和待传记录。"
            return@launch
        }
        if (requestHttpIfNeeded(address)) return@launch
        val attempt = loginVisit
        _busy.value = true
        try {
            repo.refreshAllProfilesAndToday()
            val state = repo.restoreCredentials()
            if (attempt != loginVisit || storageLocked) return@launch
            if (state == CredentialState.Empty) {
                _lostKind.value = repo.prefsStore.lostFlow.first().ifBlank { "account" }
            } else if (state is CredentialState.Ready && !state.needsVerification && state.credentials.identity != null) {
                _creds.value = state.credentials
                _lostKind.value = ""
                if (!resumeOrRestoreWorkout(state.credentials)) {
                    navigate(AppScreen.TODAY)
                    syncPendingNow()
                    openConsentIfNeeded()
                } else {
                    syncPendingNow()
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (attempt != loginVisit || storageLocked) return@launch
            if (withContext(Dispatchers.IO) { repo.tokenStore.readState() } == CredentialState.Empty) {
                _lostKind.value = repo.prefsStore.lostFlow.first().ifBlank { "account" }
            }
            if (attempt == loginVisit && !storageLocked) _error.value = VERIFY_IDENTITY
        } finally { if (attempt == loginVisit) _busy.value = false }
    }

    fun leaveLost() {
        if (_screen.value != AppScreen.LOST || _busy.value) return
        clearBanner()
        if (storageLocked) restoreLogin(retry = true)
        else if (_lostKind.value == "upgrade") verifyUpgrade()
        else if (_creds.value != null) {
            navigate(AppScreen.TODAY)
            refreshAll()
        } else navigate(AppScreen.CONNECT)
    }

    /** 刷新、登录以后：拦着、这台手机能确认的，或者第一次练之前要先看的，直接打开确认页。 */
    private suspend fun openConsentIfNeeded(expectedId: String? = null) {
        if (_screen.value != AppScreen.TODAY) return
        val opened = visit
        // 刚登录时 devicePrefs 还没跟上：直接读存的
        val pid = storedPid().orEmpty()
        if (_screen.value != AppScreen.TODAY || opened != visit || expectedId != null && expectedId != pid) return
        val c = repo.consents.value[pid] ?: return
        // 受限补传和未核收件优先显示在今天页。本人点当前缺项继续，不用先签一遍才能看收件结果。
        val owner = _creds.value?.ownerOrNull(pid) ?: return
        if (repo.receipts.value.any { it.profileId == pid && it.owner == owner && (it.restricted || it.safetyOnly || it.recheckRequired) } ||
            pendingDays.value.any { it.profileId == pid && it.owner == owner } ||
            pendingSessions.value.any { it.profileId == pid && it.owner == owner }) return
        if (ConsentLogic.gate(c.required) == TodayGate.CONFIRM || c.firstLook != null) openConsent(pid)
    }

    /** 要看才能练的：拦着的 → 这台手机第一次练之前的。没有返回 false。 */
    fun openConsent(pid: String = activePid): Boolean {
        val c = repo.consents.value[pid] ?: return false
        val steps = c.required?.let { ConsentLogic.steps(it.forRequiredTraining()) }.orEmpty()
        val look = c.firstLook
        return when {
            steps.isNotEmpty() -> showConsent(pid, c.required!!.age, steps, ConsentMode.RECORD)
            c.required == null && look != null -> showConsent(pid, look.age, listOf(look.step), if (look.record) ConsentMode.RECORD else ConsentMode.LOCAL, firstRecord = look.record)
            else -> false
        }
    }

    /** 换了服务商的提示卡点"看一遍、确认"：不看也不影响练。 */
    fun openSuggested() {
        val pid = activePid
        val s = repo.consents.value[pid]?.suggested ?: return
        val steps = ConsentLogic.steps(s)
        val origin = _screen.value
        if (origin == AppScreen.SETTINGS) {
            val current = _settingsConsent.value?.takeIf { it.profileId == pid && it.withdrawRequestedAt == null } ?: return
            if (!ConsentLogic.canOpenAssistantUpdate(current, s)) return
        } else if (origin != AppScreen.TODAY) return
        if (steps.isNotEmpty()) showConsent(pid, s.age, steps, ConsentMode.RECORD, origin, assistantUpdate = true)
    }

    private var submittingConsentFor: String? = null
    private var deferredSettingsVisit: Long? = null

    private fun showConsent(pid: String, age: String, steps: List<ConsentStep>, mode: ConsentMode,
        backTo: AppScreen = AppScreen.TODAY, firstRecord: Boolean = false, assistantUpdate: Boolean = false): Boolean {
        // 可以随时返回。原档的提交或核对尚未结束时，先不让只读全文替换接收结果的设置页。
        if (storageLocked || _creds.value == null || submittingConsentFor != null &&
            (mode != ConsentMode.READ || submittingConsentFor == pid)) return false
        clearBanner()
        val code = profiles.value.firstOrNull { it.profileId == pid }?.code ?: _creds.value?.takeIf { it.boundProfileId == pid }?.boundProfileCode.orEmpty()
        _consentView.value = ConsentView(pid, code, steps, 0, mode, age == "a65", backTo, firstRecord, assistantUpdate)
        navigate(AppScreen.CONSENT)
        return true
    }

    /** 设置里"再看一遍全文"。 */
    fun readConsent() {
        val s = _settingsConsent.value ?: return
        if (s.profileId != activePid) return
        val steps = s.notices.filter { it.audience == "本人" && it.scope == "训练" }.map { ConsentStep(it.kind, it.version, it.text) }
        if (steps.isNotEmpty()) showConsent(activePid, s.age, steps, ConsentMode.READ, AppScreen.SETTINGS)
    }

    fun openMenuConsent() {
        val s = _settingsConsent.value ?: return
        if (s.profileId != activePid) return
        val step = ConsentLogic.menuStep(s) ?: return
        val read = s.items.any { it.scope == "菜单" && it.by == "本人" && it.status == "齐" }
        showConsent(s.profileId, s.age, listOf(step), if (read) ConsentMode.READ else ConsentMode.RECORD, AppScreen.SETTINGS)
    }

    fun suggestLater() {
        _suggestDismissed.value = _suggestDismissed.value + activePid
    }

    fun closeConsent() {
        val v = _consentView.value
        // 再看一遍有两条的：返回先看下一条
        if (v != null && v.mode == ConsentMode.READ && v.index + 1 < v.steps.size) {
            _consentView.value = v.copy(index = v.index + 1)
            return
        }
        _consentView.value = null
        clearBanner()
        // 重读须知期间也可能收到撤回，返回设置时不要恢复旧入口。
        if (v?.backTo == AppScreen.SETTINGS && v.profileId == activePid) {
            withdrawal(v.profileId)?.let { _settingsConsent.value = it }
        }
        navigate(v?.backTo ?: AppScreen.TODAY)
        if (v?.backTo == AppScreen.SETTINGS) reloadRecoveredSettings(v.profileId)
    }

    // “今天”不含完整菜单。确认恢复后只重读原档设置，不复用撤回前的内容。
    private fun reloadRecoveredSettings(id: String) {
        if (_screen.value != AppScreen.SETTINGS || activePid != id || _settingsRead.value != null) return
        val old = _settingsConsent.value ?: return
        val current = repo.consents.value[id] ?: return
        if (old.profileId == id && old.withdrawRequestedAt != null && current.required?.withdrawRequestedAt == null) {
            loadSettingsConsent()
        }
    }

    /** 只有原待办仍有效时才保留本人健康页。风险须知的本机首阅另行办理。 */
    private fun closeStaleHealth(): Boolean {
        val form = _consentView.value ?: return false
        if (_screen.value != AppScreen.CONSENT || form.profileId != activePid ||
            form.mode != ConsentMode.RECORD || submittingConsentFor != null) return false
        val step = form.steps[form.index]
        if (step.kind != "健康信息" || step.scope != "训练") return false
        val latest = repo.consents.value[form.profileId] ?: return false
        val pending = latest.required
        if (pending?.withdrawRequestedAt != null) {
            if (ConsentLogic.steps(pending).contains(step)) return false
            showWithdrawal()
            _error.value = if (pending.notices.isEmpty()) "还没核实最新确认状态。请联网后点「刷新」，不用重复提交。"
                else "确认状态已变化。请按「今天」的提示核对仍缺的项目。"
            return true
        }
        if (latest.confirmedHealthVersion != step.version &&
            latest.required?.hasConfirmedSelf(step.kind, step.version, step.scope) != true) return false
        closeConsent()
        if (form.backTo == AppScreen.SETTINGS) loadSettingsConsent()
        _message.value = "这份健康信息已确认，不用重复提交。请按本页提示继续。"
        return true
    }

    /** 已经看过的条目只用于显示进度。后面的待办或本机首阅必须取自刚核实的状态。 */
    private fun nextConsent(v: ConsentView): ConsentView? {
        if (v.index + 1 >= v.steps.size || v.assistantUpdate) return null
        val current = repo.consents.value[v.profileId] ?: return null
        val status = current.required
        val look = current.firstLook?.takeIf { status == null }
        val next = when {
            status != null && status.withdrawRequestedAt == null -> ConsentLogic.steps(status.forRequiredTraining())
            look != null -> listOf(look.step)
            else -> emptyList()
        }
        if (next.isEmpty()) return null
        val completed = v.steps.take(v.index + 1)
        return v.copy(steps = completed + next, index = completed.size,
            mode = if (look?.record == false) ConsentMode.LOCAL else ConsentMode.RECORD,
            firstRecord = look?.record == true)
    }

    /** 看完、勾上、点确认。一条一条来；告知在看过以后变了的，重新取、重新看。 */
    fun confirmConsentStep(displayed: ConsentView? = _consentView.value): kotlinx.coroutines.Job? {
        val v = _consentView.value ?: return null
        if (displayed !== v || _busy.value || submittingConsentFor != null || v.mode == ConsentMode.READ ||
            v.profileId != activePid || closeStaleHealth()) return null
        val step = v.steps[v.index]
        if (step.legacyEmergencyHelp() != null) return null
        val expected = _creds.value ?: return null
        val menu = step.scope == "菜单"
        val opened = visit
        val login = loginVisit
        fun sameOwner() = !storageLocked && v.profileId == activePid &&
            login == loginVisit &&
            _creds.value?.sameAccess(expected, v.profileId) == true && repo.access.value?.sameAccess(expected, v.profileId) == true
        fun onForm() = _screen.value == AppScreen.CONSENT && _consentView.value === v
        fun returned() = _screen.value == v.backTo && visit == opened + 1 && _consentView.value == null
        fun reopenedSettings() = _screen.value == AppScreen.SETTINGS && deferredSettingsVisit == settingsVisit
        submittingConsentFor = v.profileId
        deferredSettingsVisit = null
        _busy.value = true
        return viewModelScope.launch {
            clearBanner()
            runCatching {
                if (v.mode == ConsentMode.LOCAL) repo.markSeen(v.profileId, step.version, expected)
                else {
                    val res = repo.confirmConsent(v.profileId, step.kind, step.version, step.scope, expected)
                    if (menu && sameOwner() && (onForm() || returned() || reopenedSettings()))
                        _settingsConsent.value = withdrawal(v.profileId) ?: res.status
                }
            }.onSuccess {
                submittingConsentFor = null
                if (!sameOwner()) return@onSuccess
                if (withdrawal(v.profileId) != null) {
                    if (onForm()) showWithdrawal()
                    return@onSuccess
                }
                if (!onForm()) {
                    if (returned()) {
                        if (!menu && v.backTo == AppScreen.SETTINGS) loadSettingsConsent()
                        _message.value = if (menu) "已记下你对菜单安全须知的确认" else "已记下这份确认，请按当前提示继续。"
                    }
                    return@onSuccess
                }
                val next = nextConsent(v)
                if (next != null) {
                    _consentView.value = next
                } else if (v.backTo == AppScreen.SETTINGS) {
                    closeConsent()
                    if (!menu) loadSettingsConsent()
                    _message.value = if (menu) "已记下你对菜单安全须知的确认" else "已记下这份健康信息确认。"
                } else {
                    _consentView.value = null
                    navigate(AppScreen.TODAY)
                    val todayVisit = visit
                    val result = runCatching { repo.refreshTodayForProfile(v.profileId) }
                    // 新档案可能还在读自己的课程或提交另一份确认，不要连它的忙状态也收掉。
                    if (login != loginVisit || activePid != v.profileId || submittingConsentFor != null) return@launch
                    if (!sameOwner() || visit != todayVisit || _screen.value != AppScreen.TODAY) return@onSuccess
                    result.onFailure { onFailure(it, "确认好了，但没取到课：点刷新再试") }
                    if (_screen.value == AppScreen.TODAY && _error.value == null && v.mode == ConsentMode.RECORD &&
                        withdrawal(v.profileId) == null) _message.value = "已记下本人的确认"
                    openConsentIfNeeded(v.profileId)
                }
            }.onFailure { e ->
                val changed = e is ApiHttpException && e.code == "CONSENT_CHANGED"
                if (v.mode == ConsentMode.RECORD && (changed || e is UnverifiedConsent ||
                    e is kotlinx.serialization.SerializationException ||
                    e is java.io.IOException && (e !is ApiHttpException || e.status == 408 || e.status in 500..599))) {
                    // 返回只关闭页面，不取消原身份下的只读核对。不得把另一端已办当成本机已读。
                    if (menu && sameOwner()) _settingsConsent.value = _settingsConsent.value?.let(ConsentLogic::trainingOnly)
                    val fresh = runCatching { repo.recheckConsent(v.profileId, menu, expected) }.getOrNull()
                    if (!sameOwner() || (!onForm() && !returned() && !reopenedSettings())) return@onFailure
                    if (repo.consents.value[v.profileId]?.required?.withdrawRequestedAt != null) {
                        if (onForm()) showWithdrawal()
                        else if (_screen.value == AppScreen.SETTINGS) _settingsConsent.value = withdrawal(v.profileId)
                        return@onFailure
                    }
                    if (menu && fresh != null) _settingsConsent.value = fresh
                    if (changed && fresh != null && onForm()) {
                        val steps = when {
                            menu -> listOfNotNull(ConsentLogic.menuStep(fresh)?.takeUnless {
                                fresh.items.any { item -> item.scope == "菜单" && item.by == "本人" && item.status == "齐" }
                            })
                            v.assistantUpdate -> if (ConsentLogic.canOpenAssistantUpdate(fresh, repo.consents.value[v.profileId]?.suggested))
                                ConsentLogic.steps(fresh) else emptyList()
                            else -> ConsentLogic.steps(fresh.forRequiredTraining())
                        }
                        if (steps.isNotEmpty()) {
                            _consentView.value = v.copy(steps = steps, index = 0, firstRecord = false)
                            _error.value = "告知刚刚变了，请重新看一遍再确认"
                            return@onFailure
                        }
                    }
                    if (onForm()) closeConsent()
                    if (!menu && v.backTo == AppScreen.SETTINGS && fresh != null && !reopenedSettings()) loadSettingsConsent()
                    if (fresh?.hasConfirmedSelf(step.kind, step.version, step.scope) == true)
                        _message.value = if (menu) "已核实本人的菜单安全须知确认。"
                            else "已核实本人这份确认。回「今天」刷新，按实际提示继续。"
                    else _error.value = if (menu) "未核实菜单确认。请联网后返回「今天」，再进「设置」核对。"
                        else "未核实本次确认。请在原档案回「今天」联网点「刷新」，只办仍缺的项。"
                } else if (sameOwner() && onForm()) {
                    if (e is ApiHttpException && e.code == "CONSENT_WITHDRAWN") showWithdrawal()
                    else onFailure(e, "没记上：检查网络再试一次")
                }
            }
            submittingConsentFor = null
            if (reopenedSettings() && sameOwner() && (!menu || _settingsConsent.value == null && _error.value == null))
                loadSettingsConsent()
            deferredSettingsVisit = null
            if (login == loginVisit) _busy.value = false
        }
    }

    private fun showWithdrawal() {
        _settingsConsent.value = null
        _consentView.value = null
        clearBanner()
        navigate(AppScreen.TODAY)
    }

    /** 撤回同意：先把没传的记录传上去；传不上去的先问一句。 */
    fun withdraw(dialog: WithdrawalDialog? = null) {
        val pid = activePid
        val expected = _creds.value ?: return
        val known = _settingsConsent.value?.takeIf { it.profileId == pid } ?: return
        // 弹窗关闭前已排队的点击也不能在撤回生效后发起补传。
        if (known.withdrawRequestedAt != null || withdrawal(pid) != null || !ConsentLogic.isSelf(known)) return
        val opened = settingsVisit
        fun current() = _screen.value == AppScreen.SETTINGS && settingsVisit == opened && activePid == pid &&
            _creds.value?.sameAccess(expected, pid) == true
        if (!current() || _busy.value || dialog !== _withdrawLeft.value || (dialog != null && dialog.visit != opened)) return
        _busy.value = true
        _withdrawLeft.value = null
        clearBanner()
        viewModelScope.launch {
            runCatching { repo.withdraw(pid, dialog?.pending, known, expected, ::current) }
                .onSuccess { left ->
                    if (!current()) return@onSuccess
                    if (left != null) _withdrawLeft.value = WithdrawalDialog(opened, left)
                    else {
                        _settingsConsent.value = null
                        navigate(AppScreen.TODAY)
                        _message.value = "已经撤回同意，停课、停助手"
                    }
                }
                .onFailure {
                    if (current()) {
                        if (expected.ownerOrNull(pid)?.let { key -> repo.prefsStore.withdrawalPending(pid, key) } == true && current()) {
                            _settingsConsent.value = null
                            navigate(AppScreen.TODAY)
                        } else if (current()) onFailure(it, "还没核实撤回结果，请联网刷新后核对。")
                    }
                }
            _busy.value = false
        }
    }

    fun cancelWithdraw() {
        _withdrawLeft.value = null
    }

    fun clearBanner() {
        beginUploadFeedback()
        dayWrites.justSaved = null
        failedDayWrite = null
        _error.value = null
        _message.value = null
    }

    fun openSettings() {
        if (storageLocked || _creds.value == null || _screen.value != AppScreen.TODAY) return
        clearBanner()
        navigate(AppScreen.SETTINGS)
        loadSettingsConsent()
        val key = _creds.value?.voiceScope(activePid) ?: return
        viewModelScope.launch {
            repo.voices.online.releaseUnused(repo, key) {
                screen.value == AppScreen.SETTINGS && !inWorkout() && !_busy.value && !storageLocked &&
                    WorkoutPlaybackBus.pendingStartPayload == null && _creds.value?.voiceScope(activePid) == key
            }
        }
    }

    private suspend fun pendingWithdrawalOwner(id: String): String? {
        val owner = _creds.value?.ownerOrNull(id) ?: return null
        return owner.takeIf { repo.prefsStore.withdrawalPending(id, owner) }
    }

    /** 只有原档由待核转成明确未撤回才提示。撤回生效时由专门的停课页面说明。 */
    private suspend fun showWithdrawalReadback(id: String, owner: String?, turn: Long): Boolean {
        if (owner == null || storedPid() != id) return false
        when (repo.prefsStore.collectionLimits.first().forOwner(id, owner)) {
            LocalCollection.OPEN, LocalCollection.HEALTH -> Unit
            else -> return false
        }
        if (turn != uploadTurn || activePid != id || repo.access.value?.ownerOrNull(id) != owner ||
            _creds.value?.ownerOrNull(id) != owner || withdrawal(id) != null) return false
        val target = when (_screen.value) {
            AppScreen.TODAY -> "设置 → 不想用了"
            AppScreen.SETTINGS -> "不想用了"
            else -> return false
        }
        _message.value = "服务器当前未显示撤回。如仍要撤回，请到「$target」办理。"
        return true
    }

    internal fun retrySettingsConsent() {
        val read = _settingsRead.value ?: return
        if (!read.failed || read.profileId != activePid || _busy.value || _settingsConsent.value != null ||
            submittingConsentFor != null || _withdrawLeft.value != null) return
        loadSettingsConsent(retry = true)
    }

    private fun loadSettingsConsent(retry: Boolean = false) {
        if (storageLocked || _screen.value != AppScreen.SETTINGS) return
        val pid = activePid
        _settingsRead.value = null
        _settingsConsent.value = withdrawal(pid)
        settingsProfileId = pid
        val opened = settingsVisit
        val expected = _creds.value ?: return
        if (pid.isBlank()) return
        // 提交后可随时离开。重进同档设置时，不能用早于确认落地的查询重新开放旧待办。
        if (submittingConsentFor == pid) {
            deferredSettingsVisit = opened
            return
        }
        val read = SettingsConsentRead(pid)
        _settingsRead.value = read
        fun current() = _settingsRead.value === read && settingsVisit == opened && pid == activePid &&
            _screen.value == AppScreen.SETTINGS && _creds.value?.sameAccess(expected, pid) == true &&
            repo.access.value?.sameAccess(expected, pid) == true
        viewModelScope.launch {
            val turn = uploadTurn
            val checking = pendingWithdrawalOwner(pid)
            if (!current()) return@launch
            val fresh = try {
                repo.fetchConsents(pid, includeMenu = true)?.status
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            if (!current()) return@launch
            val status = withdrawal(pid) ?: fresh
            _settingsConsent.value = status
            _settingsRead.value = if (status == null) SettingsConsentRead(pid, failed = true) else null
            if (status == null || status.withdrawRequestedAt != null) return@launch
            // 重新核对确认已经恢复时，必须从原授权下重新读取偏好，不能复用旧编辑器。
            if (_playbackEditor.value == null) beginPlaybackEdit()
            if (!showWithdrawalReadback(pid, checking, turn) && retry && turn == uploadTurn &&
                settingsVisit == opened && activePid == pid && _settingsConsent.value === status) {
                _message.value = if (ConsentLogic.isSelf(status)) "已加载确认状态。要撤回同意，请往下找「不想用了」。"
                    else "已加载确认状态。请往下查看「确认过的」。"
            }
        }
    }

    /** 请升级那一屏"再试一次"：登录着的刷新；没登录的（登录、绑定时被拦）回连接页重来。 */
    fun retryAfterUpgrade() {
        clearBanner()
        if (_creds.value != null) refreshAll() else navigate(AppScreen.CONNECT)
    }

    fun backToToday() {
        if (_screen.value == AppScreen.SUMMARY && !WorkoutPlaybackBus.isActiveWorkout()) {
            WorkoutPlaybackBus.clearSession(getApplication(), workoutState.value.startEventId.takeIf { it.isNotBlank() })
        }
        if (storageLocked) {
            navigate(AppScreen.LOST)
            return
        }
        clearBanner()
        navigate(if (_creds.value != null) AppScreen.TODAY else AppScreen.CONNECT)
    }

    fun setAllowTailscale(allow: Boolean) {
        repo.tokenStore.setAllowTailscaleCleartext(allow)
    }

    private fun canConnect() = !storageLocked && _screen.value == AppScreen.CONNECT &&
        !_busy.value && _creds.value == null && _httpReview.value == null && _deepLinkDialog.value == null

    internal fun beginScan() = canConnect() && connection.begin()

    internal fun finishScan(raw: String?) {
        // 空串来自已失去进程上下文的扫码页，不能自动绑定。null 表示用户取消。
        if (raw == "" && !connection.scanning) {
            if (_screen.value == AppScreen.CHECKING) scanInterrupted = true
            else if (canConnect()) connection.interrupted()
            return
        }
        val base = connection.finish(raw, canConnect()) ?: return
        if (!requestHttpIfNeeded(base)) loginWithPairCode(base, connection.code)
    }

    private fun currentServer(): String? {
        val raw = when (_screen.value) {
            AppScreen.CONNECT -> connection.address
            AppScreen.LOST -> if (_lostKind.value == "upgrade") repo.tokenStore.getServerUrl() else return null
            AppScreen.SETTINGS, AppScreen.TODAY -> _creds.value?.serverUrl ?: return null
            else -> return null
        }
        return serverBase(raw)
    }

    private fun requestHttpIfNeeded(raw: String): Boolean {
        val base = serverBase(raw) ?: return false
        if (repo.httpTrust.state.value.allows(base)) return false
        if (!storageLocked && base == currentServer() && _httpReview.value == null) {
            if (_screen.value == AppScreen.CONNECT) connection.bindCodeToAddress()
            _httpReview.value = HttpReview(base, _screen.value, visit)
        }
        return true
    }

    internal fun reviewHttp(forget: Boolean) {
        if (storageLocked || _httpReview.value != null || _busy.value) return
        // 原登录联网核验失败后仍可停止明文通信，无须退出或丢失迁移凭据。
        val awaitingVerification = _screen.value == AppScreen.LOST && _lostKind.value == "upgrade"
        if (_screen.value != AppScreen.CONNECT && _screen.value != AppScreen.SETTINGS && !(forget && awaitingVerification)) return
        if (forget) {
            if (repo.httpTrust.state.value.remembered) _httpReview.value = HttpReview(null, _screen.value, visit)
        } else currentServer()?.let { requestHttpIfNeeded(it) }
    }

    internal fun resolveHttp(prompt: HttpReview, agree: Boolean) {
        if (_httpReview.value !== prompt || prompt.saving || storageLocked) return
        fun current() = _httpReview.value === prompt && !storageLocked && prompt.visit == visit &&
            prompt.screen == _screen.value && (prompt.base == null || prompt.base == currentServer())
        if (!current() || !agree) {
            if (prompt.base != null && prompt.screen == AppScreen.CONNECT) connection.editCode("")
            _httpReview.value = null
            return
        }
        prompt.saving = true
        viewModelScope.launch {
            val ok = withContext(Dispatchers.IO) {
                if (prompt.base == null) repo.httpTrust.forget() else repo.httpTrust.approve(prompt.base)
            }
            prompt.saving = false
            if (!current()) return@launch
            if (!ok) {
                prompt.failed = true
                return@launch
            }
            _httpReview.value = null
            clearBanner()
            when {
                prompt.base == null -> _message.value = "已清除本机的明文许可，后续 HTTP 请求将暂停。"
                prompt.screen == AppScreen.CONNECT -> Unit
                prompt.screen == AppScreen.LOST -> verifyUpgrade()
                else -> {
                    refreshAll()
                    if (prompt.screen == AppScreen.SETTINGS) loadSettingsConsent()
                }
            }
        }
    }

    fun loginWithPassword(serverUrl: String, username: String, password: String) =
        signIn(serverUrl, "登录失败，请检查服务器地址与账密") { url, refresh ->
            repo.loginWithPassword(url, username, password, refresh)
        }

    fun loginWithPairCode(serverUrl: String, pairCode: String) =
        signIn(serverUrl, "绑定失败，请核对 5 分钟绑定码与局域网地址") { url, refresh ->
            repo.loginWithPairCode(url, pairCode, refresh)
        }

    private fun signIn(serverUrl: String, fallback: String,
        login: suspend (String, TodayRefresh) -> AuthCredentials) {
        if (!canConnect() || connection.scanning) return
        val base = serverBase(serverUrl)
        if (base == null) {
            _error.value = "请填写完整的 HTTPS 或局域网 HTTP 地址，不含用户信息、查询参数或片段。"
            return
        }
        if (requestHttpIfNeeded(base)) return
        connection.bindCodeToAddress()
        val attempt = ++loginVisit
        _busy.value = true
        viewModelScope.launch {
            clearBanner()
            val turn = uploadTurn
            val refresh = TodayRefresh()
            suspend fun showVerified(): Boolean {
                val (id, owner) = refresh.notWithdrawn ?: return false
                if (attempt != loginVisit || storageLocked || _screen.value != AppScreen.TODAY) return false
                return showWithdrawalReadback(id, owner, turn)
            }
            runCatching { login(base, refresh) }.onSuccess { c ->
                if (attempt != loginVisit || storageLocked || repo.access.value != c) return@onSuccess
                _creds.value = c
                navigate(AppScreen.TODAY)
                _lostKind.value = ""
                _message.value = if (c.boundProfileId == null) "已登录" else "已扫码绑定档案「${c.boundProfileCode.orEmpty()}」"
                if (!showVerified() && attempt == loginVisit && turn == uploadTurn) openConsentIfNeeded()
                if (attempt == loginVisit) resumeDeferredDeepLinkIfAny()
            }.onFailure { e ->
                if (attempt == loginVisit) {
                    onLoginFailure(e, fallback, attempt, refresh)
                    // 只有本次身份核实且凭据已落盘才会回到「今天」。
                    if (e is LoginRefreshException) showVerified()
                }
            }
            if (attempt == loginVisit) _busy.value = false
        }
    }

    /** 只有本次登录已写盘、随后取课失败，才允许恢复这一会话。 */
    private suspend fun onLoginFailure(e: Throwable, fallback: String, attempt: Long, refresh: TodayRefresh) {
        if (storageLocked) return
        val candidate = (e as? LoginRefreshException)?.credentials
        val cause = if (candidate != null) e.cause ?: e else e
        val saved = withContext(Dispatchers.IO) { repo.tokenStore.readState() }
        if (attempt != loginVisit || storageLocked) return
        // 顺带取确认或补传时收到的 401 可能已被处理，外层只剩身份不符的错误。
        val revoked = cause is ApiHttpException && cause.isAuthLost
        if (saved == CredentialState.Empty && (revoked || candidate != null)) {
            val kind = repo.prefsStore.lostFlow.first()
            if (attempt != loginVisit || storageLocked) return
            if (revoked || kind.isNotBlank()) {
                _lostKind.value = kind.ifBlank { "account" }
                navigate(AppScreen.LOST)
                return
            }
        }
        if (saved is CredentialState.Ready) {
            val latest = saved.credentials
            if (candidate == null || revoked || saved.needsVerification || repo.access.value != latest ||
                latest.serverUrl != candidate.serverUrl || latest.token != candidate.token ||
                latest.identity == null || latest.identity != candidate.identity ||
                latest.sessionKind != candidate.sessionKind || latest.boundProfileId != candidate.boundProfileId) {
                _lostKind.value = "upgrade"
                navigate(AppScreen.LOST)
                return
            }
            // 首次取课期间可能已经失去部分授权。只能发布仓库核对后的最新名单。
            _creds.value = latest
            if (latest.grants != candidate.grants && !(cause is ApiHttpException && cause.isUpgradeRequired)) {
                _lostKind.value = "gone"
                navigate(AppScreen.LOST)
                return
            }
            _lostKind.value = ""
            navigate(AppScreen.TODAY)
        }
        onFailure(cause, if (saved is CredentialState.Ready) "今天的内容还没核对完。请联网后点「刷新」。" else fallback, refresh)
    }

    fun logout() {
        endListening()
        if (_screen.value == AppScreen.CHECKING || _screen.value.isWorkout()) return
        val attempt = ++loginVisit
        RelaxTimerService.stop(getApplication())
        viewModelScope.launch {
            WorkoutPlaybackBus.abortAndStop(getApplication())
            _creds.value = null
            clearPrivateViews()
            _busy.value = true
            pendingLost = false
            pendingUpgrade = null
            navigate(AppScreen.CHECKING)
            try {
                val revoked = withContext(Dispatchers.IO) { repo.logout() }
                if (attempt != loginVisit) return@launch
                repo.tokenStore.problem.value?.let { return@launch lockStorage(it.message) }
                _lostKind.value = ""
                startupLink = null
                navigate(AppScreen.CONNECT)
                _message.value = if (revoked) "本机已退出。待传记录和限制已保留。"
                    else "本机已退出，服务端注销未确认。请到网页的设备管理撤销这次登录。"
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                lockStorage((e as? CredentialException)?.problem?.message ?: "未能确认本机退出，请重试，并到网页的设备管理撤销这次登录。")
            } finally {
                if (attempt == loginVisit) _busy.value = false
            }
        }
    }

    fun switchProfile(profileId: String) {
        endListening()
        viewModelScope.launch {
            if (selectProfile(profileId)) refreshAll()
        }
    }

    private suspend fun selectProfile(id: String): Boolean {
        if (switchingProfile || _creds.value == null || inWorkout()) return false
        invalidateVisit()
        val selection = visit
        switchingProfile = true
        try {
            val previous = storedPid()
            if (selection != visit) return false
            if (previous != id) {
                RelaxTimerService.stop(getApplication())
                if (!repo.selectProfile(id, _creds.value ?: return false)) return false
                // 外部链接切档后不会再走普通刷新。原档的撤回结果、报错和迟到回包不能带到新档。
                clearBanner()
            }
        } finally {
            switchingProfile = false
        }
        return selection == visit && !inWorkout() && _creds.value != null
    }

    /** 返回前台或网络切换后，重试未传记录。播放中也收取新的限制，不能切回今天页打断保存。 */
    fun reconnect() {
        if (storageLocked || _creds.value == null || _busy.value) return
        refreshAll()
    }

    fun refreshAll() {
        if (storageLocked) return
        val token = _creds.value?.token ?: return
        val attempt = loginVisit
        val toRecheck = dayWrites.awaitingReadback()
        fun current() = attempt == loginVisit && !storageLocked && _creds.value?.token == token
        viewModelScope.launch {
            _busy.value = true
            clearBanner()
            val turn = uploadTurn
            val feedback = TodayRefresh()
            runCatching {
                // 撤回可能已核实，取课才超时。补传也可能收到更新的撤回，按最后状态提示。
                val sync = runCatching {
                    repo.refreshAllProfilesAndToday(feedback)
                    if (current()) feedback.verifiedDay?.let { dayWrites.acceptReadback(toRecheck, it) }
                    if (current()) repo.flushPendingSessions() else null
                }
                if (!current() || sync.getOrNull()?.authLost == true) return@runCatching
                val failure = sync.exceptionOrNull()
                if (failure is CredentialException || failure is ApiHttpException &&
                    (failure.isAuthLost || failure.isUpgradeRequired)) throw failure
                if (turn == uploadTurn && closeStaleHealth()) return@runCatching
                val readback = feedback.notWithdrawn?.let { (id, owner) ->
                    showWithdrawalReadback(id, owner, turn)
                } == true
                val report = sync.getOrThrow() ?: return@runCatching
                if (!current()) return@runCatching
                val pid = activePid
                val owner = _creds.value?.ownerOrNull(pid)
                if (turn != uploadTurn || !report.appliesTo(pid, owner)) return@runCatching
                if (report.lastError != null && !inWorkout()) _error.value = report.lastError
                _uploadCount.value = report.ordinaryCount(pid, owner)
                if (_screen.value == AppScreen.UPGRADE) navigate(AppScreen.TODAY)
                // 这次先让本人看见结果，仍可在「今天」主动打开待办。
                if (!readback && !inWorkout() && _screen.value == AppScreen.TODAY) openConsentIfNeeded()
            }.onFailure { e ->
                if (current() && (turn == uploadTurn && !inWorkout() || e is CredentialException ||
                        (e is ApiHttpException && (e.isUpgradeRequired || e.isAuthLost)))) {
                    onFailure(e, "刷新失败，请检查网络和服务端版本", feedback)
                }
            }
            if (attempt == loginVisit) _busy.value = false
        }
    }

    fun syncPendingNow() {
        if (storageLocked) return
        val expected = _creds.value ?: return
        val attempt = loginVisit
        val pid = activePid
        viewModelScope.launch {
            _busy.value = true
            clearBanner()
            val turn = uploadTurn
            fun current() = attempt == loginVisit && !storageLocked && activePid == pid &&
                turn == uploadTurn && _creds.value?.sameAccess(expected, pid) == true
            runCatching {
                val report = repo.flushPendingSessions()
                if (!current() || report.authLost || !report.appliesTo(pid, expected.ownerOrNull(pid))) return@runCatching
                _uploadCount.value = report.ordinaryCount(pid, expected.ownerOrNull(pid))
                if (report.clockSkewBlocked) {
                    _error.value = "检测到手机系统时间比服务端超前，请先校准手机系统时间后再重试同步"
                } else if (report.lastError != null) {
                    _error.value = readable(report.lastError) ?: "没传上去：检查网络再试一次"
                } else if (report.syncedCount == 0) {
                    _message.value = "这份档案在当前授权下没有可补传的记录。旧身份的待核记录仍会保留。"
                }
            }.onFailure { e ->
                if (current()) _error.value = readable(e) ?: "同步失败"
            }
            if (attempt == loginVisit) _busy.value = false
        }
    }

    private suspend fun planKeyOf(courseEntity: CachedCourseEntity): PlanKey {
        val prof = repo.db.profileDao().getById(courseEntity.profileId)
        return PlanKey(checkNotNull(_creds.value).owner(courseEntity.profileId), courseEntity, devicePrefs.value, prof?.playbackJson)
    }

    fun prepareCourse(courseEntity: CachedCourseEntity) {
        if (storageLocked || courseEntity.status != "active") return
        prepareJob?.cancel()
        prepareJob = viewModelScope.launch {
            runCatching {
                val key = planKeyOf(courseEntity)
                if (preparedPlan.get()?.first == key) return@runCatching
                val built = repo.buildPlanForCachedCourse(courseEntity, key.prefs, key.playbackJson)
                if (isActive && _creds.value?.ownerOrNull(courseEntity.profileId) == key.owner) preparedPlan.set(key to built)
            }
        }
    }

    /** 只读课前说明和试听。显示一次、点试听再核一次，均不预约开练或补写确认。 */
    internal suspend fun speechPlan(
        course: CachedCourseEntity, shown: DayView, prefs: DevicePrefs, playback: String?,
    ): PlayerPlanResultDto? {
        val id = course.profileId
        val owner = shown.cache.owner
        val request = visit
        fun selected(): Boolean {
            val login = _creds.value ?: return false
            return !storageLocked && !pendingLost && !switchingProfile && !inWorkout() && request == visit &&
                !_busy.value && _screen.value == AppScreen.TODAY && activePid == id && devicePrefs.value == prefs &&
                login.ownerOrNull(id) == owner && repo.access.value?.sameAccess(login, id) == true &&
                repo.consents.value[id]?.let { it.firstLook != null || it.required != null } != true
        }
        if (!selected() || course.status != "active" || id != shown.profileId || shown.state.cannotStart) return null
        prepareJob?.join()
        val key = PlanKey(owner, course, prefs, playback)
        val plan = preparedPlan.get()?.takeIf { it.first == key }?.second?.third ?: return null
        val profile = repo.db.profileDao().getById(id) ?: return null
        if (!profile.supportedForWorkout || profile.hasConflict || profile.playbackJson != playback ||
            repo.db.courseDao().getByRecordId(course.courseRecordId) != course || storedPid() != id) return null
        val fresh = repo.requireDay(id)
        return plan.takeIf { fresh.identity == shown.identity && fresh.state == shown.state &&
            !fresh.hasConsumedUnclosedStart && fresh.pendingReportDates.isEmpty() && selected() }
    }

    fun startCourse(courseEntity: CachedCourseEntity, answers: DayAnswers? = null) {
        endListening()
        stopVoiceSample()
        if (storageLocked || _creds.value == null) return
        if (!com.yangxia.app.ui.screens.stopBreathingLesson()) {
            _error.value = "没能确认朗读已停止，请稍后回到「今天」重新核对。"
            return
        }
        if (courseEntity.status != "active") {
            _error.value = "该课程已作废（${courseEntity.invalidatedReason ?: "规则变更"}），禁止开练，请刷新获取新课"
            _busy.value = false
            return
        }
        val requested = visit
        viewModelScope.launch {
            _busy.value = true
            clearBanner()
            // 缺确认、本人撤回了、这台手机第一次练之前没看过安全须知：先看（没定的联网取一次）

            val block = repo.startBlock(courseEntity.profileId)
            if (requested != visit) {
                _busy.value = false
                return@launch
            }
            if (block != null || _creds.value == null || pendingLost || courseEntity.profileId != activePid) {
                _busy.value = false
                if (pendingLost) lost()
                if (courseEntity.profileId != activePid) return@launch
                if (_creds.value != null && _screen.value == AppScreen.TODAY && !openConsent(courseEntity.profileId)) {
                    _error.value = when {
                        repo.consents.value[courseEntity.profileId]?.required?.withdrawRequestedAt != null -> "已撤回同意，不能开练"
                        block == YangXiaRepository.StartBlock.OLD_SERVER -> "家里的服务器还是旧版，先升级服务器再练"
                        else -> "这台手机第一次练之前，要联网看一遍安全须知：连上家里的服务器，点刷新再试"
                    }
                }
                return@launch
            }
            runCatching {
                checkNotNull(answers) { "请先核对今天的安全情况" }
                val prof = repo.db.profileDao().getById(courseEntity.profileId)
                val prefs = devicePrefs.value
                val key = PlanKey(checkNotNull(_creds.value).owner(courseEntity.profileId), courseEntity, prefs, prof?.playbackJson)
                // 后台那一次还没算完就等它，不重复算
                prepareJob?.join()
                val (envelope, rawCourseJson, plan) = preparedPlan.get()?.takeIf { it.first == key }?.second
                    ?: repo.buildPlanForCachedCourse(courseEntity, prefs, prof?.playbackJson)
                val clipIds = envelope.course.allItems().mapNotNull { it.figure }.distinct()
                val (rawMap, metaMap) = repo.loadMotionClips(clipIds, envelope.motionHashes)

                val playbackNow = repo.db.profileDao().getById(courseEntity.profileId)?.playbackJson
                // 上面等时间轴、动图的时候登录失效了：不开
                if (requested != visit || _creds.value == null || pendingLost || courseEntity.profileId != activePid) {
                    if (pendingLost) lost()
                    return@runCatching
                }
                val playbackChanged = "播报设置已变化，请回到「今天」重新核对课程。"
                check(samePlayback(playbackNow, key.playbackJson)) { playbackChanged }
                val revertible = envelope.revertible?.toSet()
                _revertibleItems.value = revertible
                _motionRawMap.value = rawMap
                _motionMetaMap.value = metaMap
                val payload = WorkoutPlaybackBus.StartPayload(
                    profileId = courseEntity.profileId,
                    profileCode = prof?.code ?: envelope.profileCode,
                    courseRecordId = courseEntity.courseRecordId,
                    courseSnapshotHash = courseEntity.snapshotHash,
                    course = envelope.course,
                    courseJson = rawCourseJson,
                    plan = plan,
                    deviceVoiceVol = prefs.voiceVol,
                    deviceCueVol = prefs.cueVol,
                    deviceBreathVol = prefs.breathVol,
                    deviceSoundStyle = prefs.soundStyle,
                    forceOfflineVoice = prefs.forceOfflineVoice,
                    shortTimbre = prefs.shortTimbre,
                    sameVoiceTextOnly = prefs.sameVoiceTextOnly,
                    onlineShort = if (prefs.forceOfflineVoice) null else repo.voices.short(repo, courseEntity.profileId,
                        courseEntity.courseRecordId, courseEntity.snapshotHash, key.owner, prefs.shortTimbre),
                    vibrate = prefs.vibrate,
                    startEventId = "",
                    originalOwner = key.owner,
                    supervision = answers.supervision?.invoke(),
                    revertible = revertible,
                )
                val day = repo.requireDay(courseEntity.profileId)
                val grip = day.spec.gripNotice(envelope.course)
                val provided = answers.offeredLesson?.matches(day.identity, courseEntity) == true &&
                    plan.course.id == envelope.course.id && plan.course.coaching == envelope.course.coaching
                repo.startChecked(courseEntity, answers, stillSelected = {
                    // startChecked 持有 stateLock，取消预约后、交给播放器前还会再调一次。
                    val currentProfile = repo.db.profileDao().getById(courseEntity.profileId)
                    check(currentProfile != null && samePlayback(currentProfile.playbackJson, key.playbackJson)) { playbackChanged }
                    storedPid() == courseEntity.profileId && requested == visit && activePid == courseEntity.profileId &&
                        !switchingProfile && _creds.value?.ownerOrNull(courseEntity.profileId) == key.owner &&
                        !storageLocked && !pendingLost && _screen.value == AppScreen.TODAY && !inWorkout()
                }) { id ->
                    RelaxTimerService.stop(getApplication())
                    WorkoutPlaybackBus.startWorkout(getApplication(), payload.copy(startEventId = id, gripText = grip,
                        breathingLessonProvided = provided,
                        specific = day.spec.specificPrompts(courseEntity, envelope.course.allItems().map { it.exercise }),
                        originalTimezone = day.cache.timezone, gear = envelope.checks.filter { it.kind == "gear" }.map { it.ask }))
                    navigate(AppScreen.WORKOUT)
                }
            }.onFailure { e ->
                _error.value = readable(e) ?: "无法启动跟练引擎"
            }
            _busy.value = false
        }
    }

    fun finishWorkoutEarly() {
        WorkoutPlaybackBus.stopAndFinish(getApplication())
    }

    fun stopForGrip() {
        val st = workoutState.value
        if (st.status != WorkoutPhaseStatus.PAUSED || st.startEventId.isBlank() || st.remainingGripText() == null) return
        offerGripOnce = st.startEventId
        WorkoutPlaybackBus.markGripStopped(getApplication(), st.startEventId)
    }

    private suspend fun currentGrip(): GripRemainder? {
        val st = workoutState.value
        if (storageLocked || !st.gripStopped || pendingLost || pendingUpgrade != null) return null
        return runCatching {
            if (storedPid() != st.profileId) return null
            val rows = repo.db.courseDao().listByProfile(st.profileId)
            gripRemainder(st, repo.requireDay(st.profileId), rows)
        }.getOrNull()
    }

    fun closeGrip() { _gripPrompt.value = null }

    /** 每轮开始前重读日期、有效课程和当天限制。网络补回或切页期间不能恢复已关闭的卡。 */
    fun advanceGrip(prompt: GripPrompt) {
        viewModelScope.launch {
            val valid = currentGrip() == prompt.guide
            if (_gripPrompt.value != prompt || _screen.value != AppScreen.SUMMARY) return@launch
            _gripPrompt.value = if (valid && prompt.index < prompt.guide.rounds.size) prompt.copy(index = prompt.index + 1) else null
        }
    }

    private suspend fun prepareSummaryAndShow(from: AppScreen = AppScreen.WORKOUT) {
        val st = workoutState.value
        val course = st.course ?: return
        val tl = st.plan?.timeline ?: return
        val sets = runCatching {
            val cJson = st.courseJson.ifBlank { repo.json.encodeToString(CourseDto.serializer(), course) }
            val tJson = repo.json.encodeToString(TimelineDto.serializer(), tl)
            repo.quickJsProvider.computeSetsDone(cJson, tJson, st.finishedIndices())
        }.getOrElse { course.allItems().map { 0 } }
        // 仅允许本次主动停播打开一次。关闭、已做了几轮或重开总结后均不从头再带。
        val guide = if (offerGripOnce == st.startEventId) currentGrip() else null
        val draft = SummaryDraft(st)
        if (_screen.value != from || !draft.matches(workoutState.value)) return
        offerGripOnce = null
        _summarySetsDone.value = sets
        summaryDraft = draft
        navigate(AppScreen.SUMMARY)
        _gripPrompt.value = if (storageLocked) null else guide?.let { GripPrompt(it) }
    }

    /** 练完保存：完成组数照实际播放过的算（不手改）；perItem 是每个动作的感受、还能做几下、当场退回。 */
    fun submitSummary(
        symptoms: List<String>, feel: String, note: String, perItem: Map<Int, com.yangxia.app.ui.screens.ItemNote>,
        continueNextPart: Boolean = false, draft: SummaryDraft? = summaryDraft,
    ) {
        viewModelScope.launch {
            val st = workoutState.value
            if (draft == null || draft !== summaryFor(st) || draft.submitting || _busy.value) return@launch
            draft.submitting = true
            draft.saveFailed = false
            // 点击到回调之间也可能刚报告不适。照本次已选的全部情况保存。
            val reported = (symptoms + draft.symptoms).distinct()
            _busy.value = true
            clearBanner()
            val course = st.course
            val tl = st.plan?.timeline
            if (course == null || tl == null) {
                backToToday()
                _busy.value = false
                return@launch
            }
            runCatching {
                val cJson = st.courseJson.ifBlank { repo.json.encodeToString(CourseDto.serializer(), course) }
                val tJson = repo.json.encodeToString(TimelineDto.serializer(), tl)
                val adjusted = st.gripStopped
                val completed = !adjusted && !st.early && st.endedAtIso != null && st.elapsedSec >= tl.totalDuration - 0.5 && reported.isEmpty() &&
                    _summarySetsDone.value == course.plannedPerItem().map { it.first }
                val report = repo.enqueueAndSyncSession(
                    originalOwner = st.originalOwner,
                    startEventId = st.startEventId.takeIf { it.isNotBlank() },
                    completed = completed,
                    profileId = st.profileId,
                    courseRecordId = st.courseRecordId,
                    courseSnapshotHash = st.courseSnapshotHash,
                    courseJson = cJson,
                    timelineJson = tJson,
                    playedIndices = st.finishedIndices(),
                    adjusted = adjusted,
                    startedAtIso = st.startedAtIso.ifBlank { Instant.now().toString() },
                    endedAtIso = st.endedAtIso,
                    symptoms = reported,
                    feel = feel,
                    note = note,
                    perItemJson = com.yangxia.app.ui.screens.perItemToJson(perItem),
                )
                // 练习已入队。即便无法查询下一部分也不能重新保存同一次练习。
                if (draft !== summaryFor(workoutState.value)) return@runCatching
                draft.awaitSupplements()
                if (draft !== summaryFor(workoutState.value)) return@runCatching
                WorkoutPlaybackBus.clearSession(getApplication(), st.startEventId.takeIf { it.isNotBlank() })
                if (storageLocked) {
                    navigate(AppScreen.LOST)
                    return@runCatching
                }
                _focusCourseId.value = null
                navigate(AppScreen.TODAY)
                if (report.authLost || pendingLost) {
                    // 记录已按开练时身份保存，失效后不能重新打开原档案。
                    if (pendingLost) lost()
                    return@runCatching
                }
                // 保存成功与当前能否继续是两件事。回执可能同时带回撤回、整批作废或暂停。
                if (activePid != st.profileId || st.originalOwner == null ||
                    _creds.value?.ownerOrNull(st.profileId) != st.originalOwner) {
                    // 仍在总结上时本人可能已失权。不能把原档日期和课次带到其他档案。
                    _message.value = "本次记录已按开练时的身份保存。请在原设备核对原档案的同步状态，不用重记。"
                    return@runCatching
                }
                // 保存回执和当天去向分开。页面按正在显示的档案日、课表和课次定位，后台刷新不发起新选择。
                val result = st.savedPractice(
                    report.current, completed, continueNextPart, draft.leftTrainingDay,
                    draft.symptoms.isNotEmpty(), draft.warning != null,
                )
                dayWrites.justSaved = result
                _message.value = result.receipt
                runCatching { repo.refreshTodayForProfile(st.profileId) }
            }.onFailure { e ->
                if (draft === summaryFor(workoutState.value)) {
                    draft.submissionFailed()
                    _error.value = readable(e) ?: "如果仍无法保存，请检查手机存储空间。"
                }
            }
            _busy.value = false
        }
    }

    internal fun useRecording(value: VoiceSetting, enabled: Boolean) {
        if (storageLocked || screen.value != AppScreen.SETTINGS || value.profileId != activePid ||
            _creds.value?.voiceScope(activePid)?.key != value.scope) return
        val opened = settingsVisit
        viewModelScope.launch {
            try {
                repo.voices.setEnabled(repo, value, enabled)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                if (opened == settingsVisit && value.profileId == activePid)
                    _error.value = "没能保存自录讲解设置，请检查手机存储空间后重试。"
            }
        }
    }

    fun updateDevicePrefs(transform: (DevicePrefs) -> DevicePrefs) {
        viewModelScope.launch {
            val before = devicePrefs.value
            try {
                repo.prefsStore.update(transform)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                if (screen.value == AppScreen.SETTINGS) _error.value = "本机设置没有保存，请检查存储空间后重试。"
                return@launch
            }
            val now = repo.prefsStore.prefsFlow.first()
            if (before.shortTimbre != now.shortTimbre || before.forceOfflineVoice != now.forceOfflineVoice) {
                stopVoiceSample()
                repo.refreshVoice(activePid)
            }
        }
    }

    private fun withdrawal(id: String) = repo.consents.value[id]?.required?.takeIf { it.withdrawRequestedAt != null }

    private fun beginPlaybackEdit() {
        val login = _creds.value ?: return
        val id = activePid
        val opened = settingsVisit
        if (login.ownerOrNull(id) == null || withdrawal(id) != null) return
        lateinit var editor: PlaybackEditor
        fun current() = !storageLocked && _screen.value == AppScreen.SETTINGS && settingsVisit == opened &&
            activePid == id && _creds.value?.sameAccess(login, id) == true &&
            _playbackEditor.value === editor && withdrawal(id) == null
        editor = PlaybackEditor(
            profileId = id,
            scope = viewModelScope,
            current = ::current,
            read = { repo.readPlayback(login, id, ::current) },
            write = { base, changes -> repo.updateProfilePlayback(login, base, changes, ::current) },
            refresh = { if (current()) repo.refreshTodayForProfile(id, login) },
            upgrade = ::showUpgrade,
        )
        _playbackEditor.value = editor
        editor.reload()
    }

    private var sampleGeneration = 0L

    internal fun shortAction(choice: OnlineShortChoice, action: OnlineShortAction) {
        val dismiss = action == OnlineShortAction.DISMISS
        val login = _creds.value ?: return
        val opened = settingsVisit
        fun permitted() = !storageLocked && !inWorkout() && choice.profileId == activePid &&
            login.voiceScope(activePid)?.key == choice.scope && _creds.value == login &&
            (dismiss && screen.value == AppScreen.TODAY || screen.value == AppScreen.SETTINGS && opened == settingsVisit) &&
            devicePrefs.value.shortTimbre == choice.timbre && !activeConsent.value.first.required.holdsCollection() && withdrawal(activePid) == null
        if (!permitted()) return
        stopVoiceSample()
        val ticket = sampleGeneration
        viewModelScope.launch {
            try {
                val sample = repo.voices.online.act(repo, choice, action) ?: return@launch
                if (!permitted() || sampleGeneration != ticket || devicePrefs.value.forceOfflineVoice) return@launch
                if (!com.yangxia.app.ui.screens.stopBreathingLesson()) {
                    _sampleError.value = "请先停止上次朗读，再点试听。"
                    return@launch
                }
                _sampleError.value = voiceSampleError(devicePrefs.value.voiceVol) { playOfflineSample(it, sample) }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                if (permitted()) _error.value = "未能更新短口令。请联网刷新后重试。"
            }
        }
    }

    internal fun stopVoiceSample() {
        sampleGeneration++
        _sampleError.value = null
        if (sampleEngineInitialized) sampleAudioEngine.stopAllPlayback()
    }

    private fun playOfflineSample(volume: Int, online: OnlineShortPlayback? = null): Boolean {
        val opened = settingsVisit
        val login = _creds.value ?: return false
        val id = activePid
        val engine = sampleAudioEngine
        sampleEngineInitialized = true
        val timbre = devicePrefs.value.shortTimbre
        engine.selectShortVoice(timbre)
        if (!engine.selectOnlineShort(online) && online != null) return false
        val ticket = sampleGeneration
        return engine.speakOfflineTokens(listOf("3", "2", "1", "开始"), 60, volume) {
            if (ticket == sampleGeneration && settingsVisit == opened && screen.value == AppScreen.SETTINGS && id == activePid &&
                _creds.value == login && devicePrefs.value.voiceVol == volume &&
                devicePrefs.value.shortTimbre == timbre && !storageLocked && !inWorkout()) {
                _sampleError.value = "未能播放完整口令，请重试。"
            }
        }
    }

    fun testOfflineVoiceSample() {
        stopVoiceSample()
        if (storageLocked || screen.value != AppScreen.SETTINGS || _creds.value == null || inWorkout()) return
        if (!com.yangxia.app.ui.screens.stopBreathingLesson()) {
            _sampleError.value = "上次朗读尚未停止，请稍后再点试听。"
            return
        }
        _sampleError.value = voiceSampleError(devicePrefs.value.voiceVol) { playOfflineSample(it) }
    }

    /** M8 Deep Link / 外部拉起统一入口（覆盖全部 6 种安全边界）。 */
    fun handleDeepLink(rawUri: String?) {
        if (storageLocked || _lostKind.value == "upgrade" || pendingLost) return
        val parsed = DeepLinkRouter.parse(rawUri)
        if (_screen.value == AppScreen.CHECKING) {
            // 只在首次启动暂存已解析的目标，退出、锁定和待核验时一律丢弃。
            startupLink = parsed
        } else applyLink(parsed)
    }

    private fun applyLink(parsed: DeepLinkParseResult) {
        when (parsed) {
            is DeepLinkParseResult.Rejected -> {
                _deepLinkDialog.value = DeepLinkDialogState("无效的外部拉起链接", parsed.reason)
            }
            is DeepLinkParseResult.Valid -> {
                applyDeepLinkTarget(parsed.target)
            }
        }
    }

    private fun applyDeepLinkTarget(target: DeepLinkTarget) {
        viewModelScope.launch {
            // 冷启动时界面的档案列表和当前档案都可能仍是初值。直接读存储，避免漏掉跨档确认。
            val current = _creds.value
            val attempt = loginVisit
            val profs = repo.db.profileDao().listAll().filter { current?.ownerOrNull(it.profileId) != null }
            val allCourses = profs.flatMap { repo.db.courseDao().listByProfile(it.profileId) }
            val currentPid = storedPid()
            val stored = withContext(Dispatchers.IO) { repo.tokenStore.readState() }
            if (storageLocked || attempt != loginVisit || _creds.value != current ||
                (stored is CredentialState.Ready && stored.needsVerification) ||
                (stored as? CredentialState.Ready)?.credentials != current) return@launch
            val ctx = DeepLinkRuntimeContext(
                hasServerConfigured = repo.tokenStore.getServerUrl().isNotBlank(),
                isLoggedIn = _creds.value != null,
                isWorkoutInProgress = inWorkout(),
                currentProfileId = currentPid,
                knownProfileIds = profs.map { it.profileId }.toSet(),
                unsupportedWorkoutProfileIds = profs.filter { !it.supportedForWorkout }.map { it.profileId }.toSet(),
                activeCourseProfileById = allCourses.filter { it.status == "active" }.associate { it.courseRecordId to it.profileId },
                invalidatedCourseReasons = allCourses.filter { it.status != "active" }
                    .associate { it.courseRecordId to (it.invalidatedReason ?: "已作废") },
            )
            when (val res = DeepLinkRouter.resolve(target, ctx)) {
                is DeepLinkResolution.DeferUntilServerSetup -> {
                    _deferredDeepLink.value = res.target
                    navigate(AppScreen.CONNECT)
                    _message.value = "请先配置服务端地址并登录，完成后将自动跳转"
                }
                is DeepLinkResolution.DeferUntilLogin -> {
                    _deferredDeepLink.value = res.target
                    navigate(AppScreen.CONNECT)
                    _message.value = "请先登录账号或扫码绑定，完成后将自动跳转"
                }
                is DeepLinkResolution.BlockedDuringWorkout -> {
                    showWorkoutLinkBlock()
                }
                is DeepLinkResolution.CourseUnavailableOrInvalidated -> {
                    _deepLinkDialog.value = DeepLinkDialogState("课程不可用", res.reason)
                }
                is DeepLinkResolution.UnsupportedForMobileWorkout -> {
                    _deepLinkDialog.value = DeepLinkDialogState("该档案无手机跟练课程", res.message)
                }
                is DeepLinkResolution.AccessDenied -> {
                    _deepLinkDialog.value = DeepLinkDialogState("无法访问目标档案", res.message)
                }
                is DeepLinkResolution.RequireProfileSwitchConfirm -> {
                    val targetCode = profs.firstOrNull { it.profileId == res.targetProfileId }?.code ?: res.targetProfileId.take(8)
                    _deepLinkDialog.value = DeepLinkDialogState(
                        title = "确认切换训练档案",
                        message = "外部链接请求切换到档案「$targetCode」，请核对是否为本人，避免误练他人处方。",
                        confirmTargetProfileId = res.targetProfileId,
                        confirmTarget = res.target,
                    )
                }
                is DeepLinkResolution.NavigateNow -> {
                    executeDeepLinkNow(res.target)
                }
            }
        }
    }

    fun confirmDeepLinkSwitch(): Job? {
        if (storageLocked) return null
        val dlg = _deepLinkDialog.value ?: return null
        _deepLinkDialog.value = null
        val targetPid = dlg.confirmTargetProfileId
        val target = dlg.confirmTarget ?: return null
        return viewModelScope.launch {
            if (inWorkout()) return@launch showWorkoutLinkBlock()
            val confirmed = visit
            if (!targetPid.isNullOrBlank()) {
                runCatching { repo.refreshTodayForProfile(targetPid) }
            }
            if (confirmed == visit) executeDeepLinkNow(target)
            else if (inWorkout()) showWorkoutLinkBlock()
        }
    }

    fun dismissDeepLinkDialog() {
        _deepLinkDialog.value = null
    }

    private fun showWorkoutLinkBlock() {
        if (storageLocked) return
        _deepLinkDialog.value = if (_screen.value == AppScreen.SUMMARY) {
            DeepLinkDialogState("还有练习记录待处理", "请先保存或放弃这次记录，再打开链接。")
        } else DeepLinkDialogState("正在跟练中", "请先结束这次跟练并处理练习记录，再打开链接。")
    }

    private suspend fun executeDeepLinkNow(target: DeepLinkTarget) {
        if (storageLocked) return
        if (inWorkout()) return showWorkoutLinkBlock()
        if (_creds.value == null) return
        when (target) {
            is DeepLinkTarget.Today -> navigate(AppScreen.TODAY)
            is DeepLinkTarget.Profile -> {
                if (!selectProfile(target.profileId)) return
                navigate(AppScreen.TODAY)
            }
            is DeepLinkTarget.Course -> {
                val requested = visit
                val c = repo.db.courseDao().getByRecordId(target.courseRecordId)
                if (requested != visit) return
                if (c != null && c.status == "active") {
                    if (!selectProfile(c.profileId)) return
                    _focusCourseId.value = c.courseRecordId
                    navigate(AppScreen.TODAY)
                } else {
                    _deepLinkDialog.value = DeepLinkDialogState("课程不可用", "该课程已过期或尚未同步。请到「今天」页首点「刷新」，查看最新课程。")
                }
            }
        }
    }

    private fun resumeDeferredDeepLinkIfAny() {
        val deferred = _deferredDeepLink.value ?: return
        _deferredDeepLink.value = null
        applyDeepLinkTarget(deferred)
    }

    override fun onCleared() {
        endListening()
        if (sampleEngineInitialized) runCatching { sampleAudioEngine.close() }
        repo.quickJsProvider.close()
        super.onCleared()
    }
}
