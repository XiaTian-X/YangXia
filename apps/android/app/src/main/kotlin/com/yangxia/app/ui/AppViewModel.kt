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
import com.yangxia.app.data.ProfileConsent
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.ui.screens.ConsentMode
import com.yangxia.app.deeplink.DeepLinkParseResult
import com.yangxia.app.deeplink.DeepLinkResolution
import com.yangxia.app.deeplink.DeepLinkRouter
import com.yangxia.app.deeplink.DeepLinkRuntimeContext
import com.yangxia.app.deeplink.DeepLinkTarget
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.MotionClipMetaDto
import com.yangxia.app.player.TimelineDto
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.storage.PendingSessionEntity
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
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
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import java.time.Instant

enum class AppScreen { CONNECT, TODAY, WORKOUT, SUMMARY, SETTINGS, CONSENT, UPGRADE, LOST }

/** 确认页现在看的是哪几条、看到第几条、看完回哪。 */
data class ConsentView(
    val profileId: String,
    val profileCode: String,
    val steps: List<ConsentStep>,
    val index: Int,
    val mode: ConsentMode,
    val big: Boolean,
    val backTo: AppScreen,
)

data class DeepLinkDialogState(
    val title: String,
    val message: String,
    val confirmTargetProfileId: String? = null,
    val confirmTarget: DeepLinkTarget? = null,
)

@OptIn(ExperimentalCoroutinesApi::class)
class AppViewModel(application: Application) : AndroidViewModel(application) {
    val repo = YangXiaRepository(application)

    private val _screen = MutableStateFlow(AppScreen.CONNECT)
    val screen: StateFlow<AppScreen> = _screen.asStateFlow()

    // 主线程在切页、换档时立即使先前的异步操作失效。即使很快回到原页也要重新核对。
    private var visit = 0L

    private fun navigate(next: AppScreen) {
        if (_screen.value != next) visit++
        if (next != AppScreen.SUMMARY) _gripPrompt.value = null
        _screen.value = next
    }

    private val _creds = MutableStateFlow<AuthCredentials?>(repo.tokenStore.loadCredentials())
    val creds: StateFlow<AuthCredentials?> = _creds.asStateFlow()

    private val _busy = MutableStateFlow(false)
    val busy: StateFlow<Boolean> = _busy.asStateFlow()

    private val _message = MutableStateFlow<String?>(null)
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
    private var gripStopId: String? = null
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

    val profiles: StateFlow<List<CachedProfileEntity>> = repo.db.profileDao().observeAll().stateIn(
        viewModelScope,
        SharingStarted.Eagerly,
        emptyList(),
    )

    val courses: StateFlow<List<CachedCourseEntity>> = devicePrefs.flatMapLatest { p ->
        val pid = p.activeProfileId.ifBlank { _creds.value?.boundProfileId.orEmpty() }
        if (pid.isBlank()) flowOf(emptyList()) else repo.db.courseDao().observeByProfile(pid)
    }.stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    val pendingSessions: StateFlow<List<PendingSessionEntity>> = devicePrefs.flatMapLatest { p ->
        val pid = p.activeProfileId.ifBlank { _creds.value?.boundProfileId.orEmpty() }
        if (pid.isBlank()) flowOf(emptyList()) else repo.db.pendingSessionDao().observeByProfile(pid)
            .map { rows -> rows.filter { it.owner == _creds.value?.owner() } }
    }.stateIn(viewModelScope, SharingStarted.Eagerly, emptyList())

    val clockSkewAlert: StateFlow<PendingSessionEntity?> = devicePrefs.flatMapLatest { p ->
        val pid = p.activeProfileId.ifBlank { _creds.value?.boundProfileId.orEmpty() }
        if (pid.isBlank()) flowOf(null) else repo.db.pendingSessionDao().observeClockSkewAlert(pid).map { it?.takeIf { row -> row.owner == _creds.value?.owner() } }
    }.stateIn(
        viewModelScope,
        SharingStarted.Eagerly,
        null,
    )

    /** 没传上的练习记录一共几条（请升级、绑定失效那两屏用）。 */
    val pendingTotal: StateFlow<Int> = combine(repo.db.pendingSessionDao().observeCount(), repo.db.dayDao().count()) { a,b -> a+b }.stateIn(viewModelScope, SharingStarted.Eagerly, 0)

    private val _consentView = MutableStateFlow<ConsentView?>(null)
    val consentView: StateFlow<ConsentView?> = _consentView.asStateFlow()

    /** 设置里看的：这份档案的确认。 */
    private val _settingsConsent = MutableStateFlow<ConsentStatusDto?>(null)
    val settingsConsent: StateFlow<ConsentStatusDto?> = _settingsConsent.asStateFlow()

    /** 撤回之前还有几条传不上去；null 是没在问。 */
    private val _withdrawLeft = MutableStateFlow<Int?>(null)
    val withdrawLeft: StateFlow<Int?> = _withdrawLeft.asStateFlow()

    private val _upgradeMin = MutableStateFlow<Int?>(null)
    val upgradeMin: StateFlow<Int?> = _upgradeMin.asStateFlow()

    /** bound、account（登录失效），gone（档案从账号里消失了）。 */
    private val _lostKind = MutableStateFlow("")
    val lostKind: StateFlow<String> = _lostKind.asStateFlow()
    private val _goneCodes = MutableStateFlow<List<String>>(emptyList())
    val goneCodes: StateFlow<List<String>> = _goneCodes.asStateFlow()
    private val _goneKept = MutableStateFlow(0)
    val goneKept: StateFlow<Int> = _goneKept.asStateFlow()

    /** 换了服务商的提示点了"以后再说"的（这次打开不再提）。 */
    private val _suggestDismissed = MutableStateFlow<Set<String>>(emptySet())

    private val activePid: String get() = devicePrefs.value.activeProfileId.ifBlank { _creds.value?.boundProfileId.orEmpty() }
    private suspend fun storedPid() = repo.prefsStore.prefsFlow.first().activeProfileId.ifBlank { _creds.value?.boundProfileId }

    /** 现在这份档案的确认：拦着的、要不要提示重新看。 */
    val activeConsent: StateFlow<Pair<ProfileConsent, Boolean>> = combine(repo.consents, devicePrefs, _suggestDismissed) { m, p, dismissed ->
        val pid = p.activeProfileId.ifBlank { _creds.value?.boundProfileId.orEmpty() }
        val c = m[pid] ?: ProfileConsent()
        c to (pid !in dismissed && c.suggested?.let { ConsentLogic.steps(it).isNotEmpty() } == true)
    }.stateIn(viewModelScope, SharingStarted.Eagerly, ProfileConsent() to false)

    val workoutState = WorkoutPlaybackBus.state

    val dayScreen = combine(devicePrefs, _creds) { p,c -> p.activeProfileId.ifBlank { c?.boundProfileId.orEmpty() } to c?.token }
        .distinctUntilChanged().flatMapLatest { (id,token) ->
            if (id.isBlank() || token == null) flowOf(DayScreen()) else repo.dayScreen(id)
        }.stateIn(viewModelScope, SharingStarted.Eagerly, DayScreen())

    private val dayWrite = Mutex()

    private fun record(v: DayView, saved: () -> Unit = {}, make: suspend () -> DayEvent) {
        if (activePid != v.profileId) return
        viewModelScope.launch {
            _busy.value = true
            try {
                dayWrite.withLock { repo.recordDay(v, make()) }
                saved()
                if (activePid == v.profileId) _message.value = "已经记在本机，联网后同步。"
            } catch (e: Exception) {
                if (activePid == v.profileId) _error.value = readable(e) ?: "没有记好，请核对后重试"
                return@launch
            } finally {
                _busy.value = false
            }
            runCatching { repo.flushPendingSessions() }.onSuccess { report ->
                if (activePid != v.profileId) return@onSuccess
                if (report.authLost) lost()
                else if (report.lastError != null) _error.value = report.lastError
                else _message.value = "已保存并同步"
            }
        }
    }

    fun recordSymptom(label: String) {
        _gripPrompt.value = null
        val v = dayScreen.value.view?.takeIf { it.profileId == workoutState.value.profileId } ?: return
        val symptom = Symptoms(label == "疼痛", label == "头晕", label == "胸闷")
        saveDay(v, DayEvent(v.date, symptom, decision = "今天不练"))
    }

    fun appendSafety(v: DayView, event: DayEvent, saved: () -> Unit) = record(v, saved) { event }

    fun saveDay(v: DayView, event: DayEvent) = record(v) { event }

    fun answerDay(v: DayView, yes: Set<String>, fall: String?, day: String) = record(v) {
        val result = repo.dayRules.decide(v.cache.spec, yes, day)
        val decision = if (fall != null) "今天不练" else result.decision
        val stop = decision == "今天不练" || decision == "生病停练"
        if (stop) RelaxTimerService.stop(getApplication())
        DayEvent(v.date, result.symptoms, decision = decision, fall = fall, recovery = result.recovery, medical = true.takeIf { result.medical },
            pending = true.takeIf { stop },
            allowedRelax = result.relax.takeIf { decision != "照常" },
            allowedVariants = result.variants.takeIf { decision == "精简版" || decision == "最低可行" })
    }

    /** 试听专用纯离线音频引擎（复用单实例、不绑定 TTS，onCleared 统一释放，避免反复点击泄漏线程/服务）。 */
    private val sampleAudioEngine by lazy { AndroidAudioEngine(getApplication(), enableTts = false) }
    private var sampleEngineInitialized = false

    init {
        if (_creds.value != null) {
            navigate(AppScreen.TODAY)
            refreshAll()
        } else {
            viewModelScope.launch {
                val kind = repo.prefsStore.lostFlow.first()
                if (kind.isNotBlank() && _creds.value == null) {
                    _lostKind.value = kind
                    navigate(AppScreen.LOST)
                }
            }
        }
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

    private var pendingLost = false
    private var pendingUpgrade: Int? = null

    private fun inWorkout() = _screen.value == AppScreen.WORKOUT || _screen.value == AppScreen.SUMMARY || WorkoutPlaybackBus.isActiveWorkout()

    private fun showUpgrade(min: Int) {
        clearBanner()
        _upgradeMin.value = min.takeIf { it > 0 }
        navigate(AppScreen.UPGRADE)
    }

    /** 接口出错：太旧要升级、登录失效各去各的页；其余写在横幅上（网络出错的英文原文不给人看）。 */
    private suspend fun onFailure(e: Throwable, fallback: String) {
        when {
            e is ApiHttpException && e.isUpgradeRequired -> (e.minVersionCode ?: 0).let { if (inWorkout()) pendingUpgrade = it else showUpgrade(it) }
            e is ApiHttpException && e.isAuthLost && _creds.value != null -> lost()
            else -> _error.value = readable(e) ?: fallback
        }
    }

    private fun readable(e: Throwable): String? = readable(e.message)
    private fun readable(m: String?): String? = m?.takeIf { t -> t.any { it in '\u4e00'..'\u9fa5' } }

    /** 锁住。正在练、在练完页的先记着，存好回到今天页（或者服务停了）再锁。 */
    private suspend fun lost() {
        val c = _creds.value ?: return
        if (inWorkout()) {
            // 新的拒绝先让播放服务停下，练完页仍可保存已经实际练过的部分。
            repo.db.dayDao().block(workoutState.value.profileId, REFRESH_DAY)
            pendingLost = true
            return
        }
        pendingLost = false
        val kind = if (c.sessionKind == "mobile_bound") "bound" else "account"
        clearBanner()
        // 先在内存里锁，再存：中间别的步骤不能再开练
        _creds.value = null
        _lostKind.value = kind
        repo.markLost()
        _consentView.value = null
        _settingsConsent.value = null
        _lostKind.value = kind
        navigate(AppScreen.LOST)
    }

    /** 绑定失效 / 档案没了那一屏的按钮。 */
    fun leaveLost() {
        clearBanner()
        _goneCodes.value = emptyList()
        navigate(if (_creds.value != null) AppScreen.TODAY else AppScreen.CONNECT)
    }

    fun clearPendingAfterLost() {
        _goneKept.value = 0
        viewModelScope.launch { repo.clearPending() }
    }

    /** 别的档案没传的记录（以前绑的、以前登录的账号的）：问过才清。 */
    val orphanPending: StateFlow<Int> = _creds.flatMapLatest { repo.orphanCount(it) }
        .stateIn(viewModelScope, SharingStarted.Eagerly, 0)

    /** 没传的，除了别的档案的（请升级、绑定失效那两屏写的几条）。 */
    val pendingMine: StateFlow<Int> = combine(pendingTotal, orphanPending) { t, o -> (t - o).coerceAtLeast(0) }
        .stateIn(viewModelScope, SharingStarted.Eagerly, 0)
    private val _orphansLater = MutableStateFlow(false)
    val orphansLater: StateFlow<Boolean> = _orphansLater.asStateFlow()

    fun keepOrphans() {
        _orphansLater.value = true
    }

    fun clearOrphans() {
        viewModelScope.launch { runCatching { repo.clearOrphans() }.onFailure { _error.value = readable(it) ?: "没有清理记录" } }
    }

    /** 刷新、登录以后：拦着、这台手机能确认的，或者第一次练之前要先看的，直接打开确认页。 */
    private suspend fun openConsentIfNeeded() {
        if (_screen.value != AppScreen.TODAY) return
        // 刚登录时 devicePrefs 还没跟上：直接读存的
        val pid = storedPid().orEmpty()
        val c = repo.consents.value[pid] ?: return
        if (ConsentLogic.gate(c.required) == TodayGate.CONFIRM || c.firstLook != null) openConsent(pid)
    }

    /** 要看才能练的：拦着的 → 这台手机第一次练之前的。没有返回 false。 */
    fun openConsent(pid: String = activePid): Boolean {
        val c = repo.consents.value[pid] ?: return false
        val steps = c.required?.let { ConsentLogic.steps(it) }.orEmpty()
        val look = c.firstLook
        return when {
            steps.isNotEmpty() -> showConsent(pid, c.required!!.age, steps, ConsentMode.RECORD)
            c.required == null && look != null -> showConsent(pid, look.age, listOf(look.step), if (look.record) ConsentMode.RECORD else ConsentMode.LOCAL)
            else -> false
        }
    }

    /** 换了服务商的提示卡点"看一遍、确认"：不看也不影响练。 */
    fun openSuggested() {
        val pid = activePid
        val s = repo.consents.value[pid]?.suggested ?: return
        val steps = ConsentLogic.steps(s)
        if (steps.isNotEmpty()) showConsent(pid, s.age, steps, ConsentMode.RECORD)
    }

    private fun showConsent(pid: String, age: String, steps: List<ConsentStep>, mode: ConsentMode, backTo: AppScreen = AppScreen.TODAY): Boolean {
        clearBanner()
        val code = profiles.value.firstOrNull { it.profileId == pid }?.code ?: _creds.value?.takeIf { it.boundProfileId == pid }?.boundProfileCode.orEmpty()
        _consentView.value = ConsentView(pid, code, steps, 0, mode, age == "a65", backTo)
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
        navigate(v?.backTo ?: AppScreen.TODAY)
    }

    /** 看完、勾上、点确认。一条一条来；告知在看过以后变了的，重新取、重新看。 */
    fun confirmConsentStep() {
        val v = _consentView.value ?: return
        if (_busy.value || v.mode == ConsentMode.READ || v.profileId != activePid) return
        _busy.value = true
        val step = v.steps[v.index]
        viewModelScope.launch {
            clearBanner()
            runCatching {
                if (v.mode == ConsentMode.LOCAL) repo.markSeen(v.profileId, step.version)
                else {
                    val res = repo.confirmConsent(v.profileId, step.kind, step.version, step.scope)
                    if (step.scope == "菜单" && v.profileId == activePid) _settingsConsent.value = res.status
                }
            }.onSuccess {
                if (_consentView.value != v || v.profileId != activePid) return@onSuccess
                if (v.index + 1 < v.steps.size) {
                    _consentView.value = v.copy(index = v.index + 1)
                } else if (step.scope == "菜单") {
                    closeConsent()
                    _message.value = "已记下你对菜单安全须知的确认"
                } else {
                    _consentView.value = null
                    navigate(AppScreen.TODAY)
                    runCatching { repo.refreshTodayForProfile(v.profileId) }.onFailure { onFailure(it, "确认好了，但没取到课：点刷新再试") }
                    if (_screen.value == AppScreen.TODAY && _error.value == null && v.mode == ConsentMode.RECORD) _message.value = "确认好了"
                    openConsentIfNeeded()
                }
            }.onFailure { e ->
                if (e is ApiHttpException && e.code == "CONSENT_CHANGED") {
                    val menu = step.scope == "菜单"
                    val fresh = runCatching { repo.fetchConsents(v.profileId, includeMenu = menu)?.status }.getOrNull()
                    if (_consentView.value != v || v.profileId != activePid) return@onFailure
                    if (menu) _settingsConsent.value = fresh
                    val steps = fresh?.let { s ->
                        if (menu) listOfNotNull(ConsentLogic.menuStep(s))
                        else ConsentLogic.steps(s).ifEmpty { listOfNotNull(ConsentLogic.firstLook(s, emptySet())?.step) }
                    }.orEmpty()
                    if (steps.isNotEmpty()) _consentView.value = v.copy(steps = steps, index = 0) else closeConsent()
                    _error.value = "告知刚刚变了，请重新看一遍再确认"
                } else if (e is ApiHttpException && e.code == "CONSENT_WITHDRAWN") {
                    _settingsConsent.value = null
                    _consentView.value = null
                    navigate(AppScreen.TODAY)
                } else {
                    onFailure(e, "没记上：检查网络再试一次")
                }
            }
            _busy.value = false
        }
    }

    /** 撤回同意：先把没传的记录传上去；传不上去的先问一句。 */
    fun withdraw(force: Boolean = false) {
        val pid = activePid
        if (pid.isBlank() || _settingsConsent.value?.profileId != pid) return
        viewModelScope.launch {
            _busy.value = true
            clearBanner()
            _withdrawLeft.value = null
            runCatching { repo.withdraw(pid, force, _settingsConsent.value) }
                .onSuccess { left ->
                    if (left > 0) _withdrawLeft.value = left
                    else {
                        _settingsConsent.value = null
                        navigate(AppScreen.TODAY)
                        _message.value = "已经撤回同意：停课、停助手"
                    }
                }
                .onFailure { onFailure(it, "没撤回成：检查网络再试一次") }
            _busy.value = false
        }
    }

    fun cancelWithdraw() {
        _withdrawLeft.value = null
    }

    fun clearBanner() {
        _error.value = null
        _message.value = null
    }

    fun openSettings() {
        clearBanner()
        navigate(AppScreen.SETTINGS)
        _settingsConsent.value = null
        val pid = activePid
        if (pid.isBlank()) return
        viewModelScope.launch {
            runCatching { repo.fetchConsents(pid, includeMenu = true)?.status }.onSuccess {
                if (pid == activePid && _screen.value == AppScreen.SETTINGS) _settingsConsent.value = it
            }
        }
    }

    /** 请升级那一屏"再试一次"：登录着的刷新；没登录的（登录、绑定时被拦）回连接页重来。 */
    fun retryAfterUpgrade() {
        clearBanner()
        if (_creds.value != null) refreshAll() else navigate(AppScreen.CONNECT)
    }

    fun backToToday() {
        clearBanner()
        navigate(if (_creds.value != null) AppScreen.TODAY else AppScreen.CONNECT)
    }

    fun setAllowTailscale(allow: Boolean) {
        repo.tokenStore.setAllowTailscaleCleartext(allow)
    }

    fun loginWithPassword(serverUrl: String, username: String, password: String) {
        viewModelScope.launch {
            _busy.value = true
            clearBanner()
            runCatching {
                repo.loginWithPassword(serverUrl, username, password)
            }.onSuccess { c ->
                _creds.value = c
                navigate(AppScreen.TODAY)
                _lostKind.value = ""
                _message.value = "登录成功，已同步今日课程"
                openConsentIfNeeded()
                resumeDeferredDeepLinkIfAny()
            }.onFailure { e -> onLoginFailure(e, "登录失败，请检查服务器地址与账密") }
            _busy.value = false
        }
    }

    fun loginWithPairCode(serverUrl: String, pairCode: String) {
        viewModelScope.launch {
            _busy.value = true
            clearBanner()
            runCatching {
                repo.loginWithPairCode(serverUrl, pairCode)
            }.onSuccess { c ->
                _creds.value = c
                navigate(AppScreen.TODAY)
                _lostKind.value = ""
                _message.value = "已扫码绑定档案「${c.boundProfileCode ?: ""}」"
                openConsentIfNeeded()
                resumeDeferredDeepLinkIfAny()
            }.onFailure { e -> onLoginFailure(e, "绑定失败，请核对 5 分钟绑定码与局域网地址") }
            _busy.value = false
        }
    }

    /** 登录、绑定没成：太旧要升级的去那一屏；凭据已经存下、只是取课失败的照样进今天页。 */
    private suspend fun onLoginFailure(e: Throwable, fallback: String) {
        val saved = repo.tokenStore.loadCredentials()
        if (saved != null && _creds.value == null) {
            _creds.value = saved
            _lostKind.value = ""
            navigate(AppScreen.TODAY)
        }
        onFailure(e, fallback)
    }

    fun logout() {
        RelaxTimerService.stop(getApplication())
        viewModelScope.launch {
            WorkoutPlaybackBus.abortAndStop(getApplication())
            _deferredDeepLink.value = null
            _deepLinkDialog.value = null
            _motionRawMap.value = emptyMap()
            _motionMetaMap.value = emptyMap()
            _summarySetsDone.value = emptyList()
            repo.logout()
            pendingLost = false
            pendingUpgrade = null
            _orphansLater.value = false
            _consentView.value = null
            _settingsConsent.value = null
            _suggestDismissed.value = emptySet()
            _lostKind.value = ""
            _goneCodes.value = emptyList()
            _creds.value = null
            navigate(AppScreen.CONNECT)
            _message.value = "已退出当前账号并清理本机缓存"
        }
    }

    fun switchProfile(profileId: String) {
        viewModelScope.launch {
            if (selectProfile(profileId)) refreshAll()
        }
    }

    // 普通换档和深链共用。写入期间不开播，写完后界面状态也可能还没跟上。
    private var switchingProfile = false

    private suspend fun selectProfile(id: String): Boolean {
        if (switchingProfile || _creds.value == null || inWorkout()) return false
        val selection = ++visit
        switchingProfile = true
        try {
            val previous = storedPid()
            if (selection != visit) return false
            if (previous != id) {
                RelaxTimerService.stop(getApplication())
                repo.prefsStore.setActiveProfileId(id)
            }
        } finally {
            switchingProfile = false
        }
        return selection == visit && !inWorkout() && _creds.value != null
    }

    /** 返回前台或网络切换后，重试未传记录。播放中也收取新的限制，不能切回今天页打断保存。 */
    fun reconnect() {
        val id = activePid
        if (id.isBlank() || _creds.value == null || _busy.value) return
        if (id !in repo.offline.value && pendingTotal.value == 0 && !inWorkout()) return
        viewModelScope.launch {
            runCatching {
                val report = repo.flushPendingSessions()
                if (!report.authLost && id == activePid) repo.refreshTodayForProfile(id)
            }.onFailure { if (it is ApiHttpException) onFailure(it, "请联网刷新") }
        }
    }

    fun refreshAll() {
        viewModelScope.launch {
            _busy.value = true
            clearBanner()
            runCatching {
                // 先传没传的，再刷新（档案从账号里消失的，刷新时会清掉它没传的记录）
                val report = repo.flushPendingSessions()
                if (report.lastError != null) _error.value = report.lastError
                if (report.syncedCount > 0) {
                    _message.value = "已自动补传 ${report.syncedCount} 条离线记录"
                }
                if (report.authLost) {
                    lost()
                    return@runCatching
                }
                val gone = repo.refreshAllProfilesAndToday()
                if (_screen.value == AppScreen.UPGRADE) navigate(AppScreen.TODAY)
                if (gone.isNotEmpty()) {
                    _goneCodes.value = gone
                    _lostKind.value = "gone"
                    // 一份都不剩的：没传的没清，写几条、可清可留
                    _goneKept.value = if (repo.db.profileDao().listAll().isEmpty()) pendingTotal.value else 0
                    if (_screen.value == AppScreen.TODAY || _screen.value == AppScreen.SETTINGS) navigate(AppScreen.LOST)
                } else openConsentIfNeeded()
            }.onFailure { e -> onFailure(e, "刷新失败（离线状态下仍可练已缓存课程）") }
            _busy.value = false
        }
    }

    fun syncPendingNow() {
        viewModelScope.launch {
            _busy.value = true
            clearBanner()
            runCatching {
                val report = repo.flushPendingSessions()
                if (report.authLost) {
                    lost()
                } else if (report.clockSkewBlocked) {
                    _error.value = "检测到手机系统时间比服务端超前，请先校准手机系统时间后再重试同步"
                } else if (report.lastError != null) {
                    if (report.syncedCount > 0) _message.value = "已同步 ${report.syncedCount} 条，另有记录留在本机"
                    _error.value = readable(report.lastError) ?: "没传上去：检查网络再试一次"
                } else if (report.syncedCount > 0) {
                    _message.value = "已成功同步 ${report.syncedCount} 条记录"
                } else {
                    _message.value = "没有待同步的离线记录"
                }
            }.onFailure { e ->
                _error.value = readable(e) ?: "同步失败"
            }
            _busy.value = false
        }
    }

    /**
     * "今天"页显示一节课时先在后台把时间轴算好，点"开始跟练"直接用（小米 6 上第一次算要 300ms 左右，之后约 160ms）。
     * 课程、信封、本机设置、播放偏好任何一样变了，键就不一样，开练时照常重算。
     */
    private data class PlanKey(val courseRecordId: String, val envelopeHash: Int, val prefs: com.yangxia.app.storage.DevicePrefs, val playbackJson: String?)
    private val preparedPlan = java.util.concurrent.atomic.AtomicReference<Pair<PlanKey, Triple<com.yangxia.app.player.DeliveryEnvelopeDto, String, com.yangxia.app.player.PlayerPlanResultDto>>?>(null)
    private var prepareJob: kotlinx.coroutines.Job? = null

    private suspend fun planKeyOf(courseEntity: CachedCourseEntity): PlanKey {
        val prof = repo.db.profileDao().getById(courseEntity.profileId)
        return PlanKey(courseEntity.courseRecordId, courseEntity.envelopeJson.hashCode(), devicePrefs.value, prof?.playbackJson)
    }

    fun prepareCourse(courseEntity: CachedCourseEntity) {
        if (courseEntity.status != "active") return
        prepareJob?.cancel()
        prepareJob = viewModelScope.launch {
            runCatching {
                val key = planKeyOf(courseEntity)
                if (preparedPlan.get()?.first == key) return@runCatching
                val built = repo.buildPlanForCachedCourse(courseEntity, key.prefs, key.playbackJson)
                preparedPlan.set(key to built)
            }
        }
    }

    fun startCourse(courseEntity: CachedCourseEntity, answers: DayAnswers? = null) {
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
                val key = PlanKey(courseEntity.courseRecordId, courseEntity.envelopeJson.hashCode(), prefs, prof?.playbackJson)
                // 后台那一次还没算完就等它，不重复算
                prepareJob?.join()
                val (envelope, rawCourseJson, plan) = preparedPlan.get()?.takeIf { it.first == key }?.second
                    ?: repo.buildPlanForCachedCourse(courseEntity, prefs, prof?.playbackJson)
                val clipIds = envelope.course.allItems().mapNotNull { it.figure }.distinct()
                val (rawMap, metaMap) = repo.loadMotionClips(clipIds)
                _revertibleItems.value = envelope.revertible?.toSet()
                _motionRawMap.value = rawMap
                _motionMetaMap.value = metaMap

                // 上面等时间轴、动图的时候登录失效了：不开
                if (requested != visit || _creds.value == null || pendingLost || courseEntity.profileId != activePid) {
                    if (pendingLost) lost()
                    return@runCatching
                }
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
                    vibrate = prefs.vibrate,
                    startEventId = "",
                    supervision = answers.supervision?.invoke(),
                )
                val grip = repo.requireDay(courseEntity.profileId).spec.gripNotice(envelope.course)
                repo.startChecked(courseEntity, answers, stillSelected = {
                    storedPid() == courseEntity.profileId && requested == visit && activePid == courseEntity.profileId &&
                        !switchingProfile && _creds.value != null && !pendingLost && _screen.value == AppScreen.TODAY && !inWorkout()
                }) { id ->
                    RelaxTimerService.stop(getApplication())
                    WorkoutPlaybackBus.startWorkout(getApplication(), payload.copy(startEventId = id, gripText = grip, gear = envelope.checks.filter { it.kind == "gear" }.map { it.ask }))
                    navigate(AppScreen.WORKOUT)
                }
            }.onFailure { e ->
                _error.value = readable(e) ?: "无法启动跟练引擎"
            }
            _busy.value = false
        }
    }

    fun nextPartAsks(courseRecordId: String): Boolean = nextPartMinutes(courseRecordId) != null

    fun nextPartMinutes(courseRecordId: String): Int? {
        val list = courses.value
        val cur = list.firstOrNull { it.courseRecordId == courseRecordId } ?: return null
        val next = list.firstOrNull {
            it.status == "active" && it.sameGroup(cur) && it.part == cur.part + 1
        } ?: return null
        return runCatching { repo.json.decodeFromString(com.yangxia.app.player.DeliveryEnvelopeDto.serializer(), next.envelopeJson).minutes }.getOrNull()
    }

    fun finishWorkoutEarly() {
        WorkoutPlaybackBus.stopAndFinish(getApplication())
    }

    fun stopForGrip() {
        val st = workoutState.value
        if (st.status != WorkoutPhaseStatus.PAUSED || st.startEventId.isBlank() || st.remainingGripText() == null) return
        gripStopId = st.startEventId
        finishWorkoutEarly()
    }

    private suspend fun currentGrip(): GripRemainder? {
        val st = workoutState.value
        if (gripStopId != st.startEventId || pendingLost || pendingUpgrade != null) return null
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

    private suspend fun prepareSummaryAndShow() {
        val st = workoutState.value
        val course = st.course ?: return
        val tl = st.plan?.timeline ?: return
        val sets = runCatching {
            val cJson = st.courseJson.ifBlank { repo.json.encodeToString(CourseDto.serializer(), course) }
            val tJson = repo.json.encodeToString(TimelineDto.serializer(), tl)
            repo.quickJsProvider.computeSetsDone(cJson, tJson, st.finishedIndices())
        }.getOrElse { course.allItems().map { 0 } }
        _summarySetsDone.value = sets
        val guide = currentGrip()
        if (_screen.value != AppScreen.WORKOUT || workoutState.value.startEventId != st.startEventId) return
        navigate(AppScreen.SUMMARY)
        _gripPrompt.value = guide?.let { GripPrompt(it) }
    }

    /** 练完保存：完成组数照实际播放过的算（不手改）；perItem 是每个动作的感受、还能做几下、当场退回。 */
    fun submitSummary(symptoms: List<String>, feel: String, note: String, perItem: Map<Int, com.yangxia.app.ui.screens.ItemNote>, continueNextPart: Boolean = false) {
        viewModelScope.launch {
            _busy.value = true
            clearBanner()
            val st = workoutState.value
            val course = st.course
            val tl = st.plan?.timeline
            if (course == null || tl == null) {
                navigate(AppScreen.TODAY)
                _busy.value = false
                return@launch
            }
            runCatching {
                val cJson = st.courseJson.ifBlank { repo.json.encodeToString(CourseDto.serializer(), course) }
                val tJson = repo.json.encodeToString(TimelineDto.serializer(), tl)
                val adjusted = gripStopId == st.startEventId
                val completed = !adjusted && !st.early && st.elapsedSec >= tl.totalDuration - 0.5 && symptoms.isEmpty() &&
                    _summarySetsDone.value == course.plannedPerItem().map { it.first }
                val report = repo.enqueueAndSyncSession(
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
                    endedAtIso = Instant.now().toString(),
                    symptoms = symptoms,
                    feel = feel,
                    note = note,
                    perItemJson = com.yangxia.app.ui.screens.perItemToJson(perItem),
                )
                val part = course.coaching?.part?.takeIf { it.of > 1 }
                val cur = repo.db.courseDao().getByRecordId(st.courseRecordId)
                val nextPart = if (part != null && cur?.status == "active" && continueNextPart && completed && part.n < part.of) {
                    repo.db.courseDao().listByProfile(st.profileId).firstOrNull {
                        it.status == "active" && it.sameGroup(cur) && it.part == part.n + 1
                    }
                } else null
                WorkoutPlaybackBus.resetToIdle()
                navigate(AppScreen.TODAY)
                if (report.authLost) {
                    // 记录已经存在本机，登录失效：锁住，重新绑定或登录以后再传
                    lost()
                    return@runCatching
                }
                // 每一部分重新核对，不能自动跳过续练自查。
                if (nextPart != null) _focusCourseId.value = nextPart.courseRecordId
                _message.value = report.current.message(part?.n) + if (nextPart != null) "。继续前请重新核对安全情况。" else ""
                runCatching { repo.refreshTodayForProfile(st.profileId) }
            }.onFailure { e ->
                _error.value = readable(e) ?: "保存练习记录失败"
            }
            _busy.value = false
        }
    }

    fun updateDevicePrefs(transform: (DevicePrefs) -> DevicePrefs) {
        viewModelScope.launch {
            repo.prefsStore.update(transform)
        }
    }

    fun updateProfilePlayback(breathLead: JsonElement?, breathAfter: String?, countTiming: String?) {
        val pid = devicePrefs.value.activeProfileId.ifBlank { _creds.value?.boundProfileId.orEmpty() }
        if (pid.isBlank()) return
        viewModelScope.launch {
            _busy.value = true
            clearBanner()
            runCatching {
                repo.updateProfilePlayback(pid, breathLead, breathAfter, countTiming)
                _message.value = "已同步档案级播放偏好至服务端"
            }.onFailure { e -> onFailure(e, "同步偏好失败") }
            _busy.value = false
        }
    }

    fun testOfflineVoiceSample() {
        viewModelScope.launch {
            runCatching {
                sampleEngineInitialized = true
                sampleAudioEngine.speakOfflineTokens(listOf("3", "2", "1", "开始"), 60, devicePrefs.value.voiceVol.coerceAtLeast(50))
            }
        }
    }

    /** M8 Deep Link / 外部拉起统一入口（覆盖全部 6 种安全边界）。 */
    fun handleDeepLink(rawUri: String?) {
        when (val parsed = DeepLinkRouter.parse(rawUri)) {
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
            val profs = repo.db.profileDao().listAll()
            val allCourses = profs.flatMap { repo.db.courseDao().listByProfile(it.profileId) }
            val currentPid = storedPid()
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
        _deepLinkDialog.value = if (_screen.value == AppScreen.SUMMARY) {
            DeepLinkDialogState("还有练习记录待处理", "请先保存或放弃这次记录，再打开链接。")
        } else DeepLinkDialogState("正在跟练中", "请先结束这次跟练并处理练习记录，再打开链接。")
    }

    private suspend fun executeDeepLinkNow(target: DeepLinkTarget) {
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
                    _deepLinkDialog.value = DeepLinkDialogState("课程不可用", "该课程已过期或尚未同步，请下拉刷新。")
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
        if (sampleEngineInitialized) runCatching { sampleAudioEngine.close() }
        repo.quickJsProvider.close()
        super.onCleared()
    }
}
