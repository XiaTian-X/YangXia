package com.yangxia.app.data

import android.content.Context
import androidx.room.withTransaction
import com.yangxia.app.day.*
import com.yangxia.app.network.ChangeNoticeDto
import com.yangxia.app.storage.PendingDay
import com.yangxia.app.storage.PersonalReminderStore
import com.yangxia.app.storage.StartTicket
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.delay
import kotlinx.serialization.decodeFromString
import android.os.Build
import com.yangxia.app.consent.ConsentLogic
import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.consent.MobileConsentResponse
import com.yangxia.app.consent.TodayGate
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.network.HttpTrust
import com.yangxia.app.network.HttpTrustState
import com.yangxia.app.network.YangXiaApiClient
import com.yangxia.app.network.serverBase
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.DeliveryEnvelopeDto
import com.yangxia.app.player.forPlayback
import com.yangxia.app.player.MotionClipMetaDto
import com.yangxia.app.player.PlaybackSettingsDto
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.player.QuickJsTimelineProvider
import com.yangxia.app.player.ServerPrecomputedTimelineProvider
import com.yangxia.app.player.TimelineProvider
import com.yangxia.app.security.*
import com.yangxia.app.storage.WorkoutSymptomInbox
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.storage.DevicePrefsStore
import com.yangxia.app.storage.PendingSessionEntity
import com.yangxia.app.storage.WorkoutCheckpointStore
import com.yangxia.app.storage.YangXiaDatabase
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.IOException
import java.time.Instant
import java.util.UUID

internal class SportSafetySaved(val report: DayEvent) : IllegalStateException("这项运动不能计入，已保留不适")

/** 只接受引导页的一次直接点选。不能传入事件、编号或日期，也不能把旧页面当作补填入口。 */
internal class GuideStop(view: DayView, symptom: Symptoms) {
    val owner = view.cache.owner
    val profileId = view.profileId
    val capturedAt = System.currentTimeMillis()
    val original = view.state
    val event = DayEvent(view.date, symptom, decision = "今天不练", pending = true)
    val dateVerified = runCatching {
        view.cache.profileDate(capturedAt, android.os.SystemClock.elapsedRealtime()) == event.date
    }.getOrDefault(false)

    init {
        require(listOf(symptom.pain, symptom.dizzy, symptom.chest).count { it } == 1)
    }
}

internal const val REVIEW_CONFLICT = "请先停练，安全后同步所有设备。请有管理权限的人到网页「排课」，按页首提示核对原周，再回「今天」刷新。"

data class SyncReport(
    val syncedCount: Int,
    val clockSkewBlocked: Boolean,
    val lastError: String?,
    /** 登录失效了（401）：要重新绑定或登录，没传的留着。 */
    val authLost: Boolean = false,
    /** 只在刚练完时填写，跟整批成功数无关。 */
    val current: SaveResult = SaveResult.PENDING,
    val receipts: List<SyncReceipt> = emptyList(),
    /** lastError 与 clockSkewBlocked 的归属。整批计数仍用于核对队列，不直接用于显示。 */
    internal val feedbackTarget: Pair<String, String>? = null,
) {
    internal fun appliesTo(id: String, owner: String?): Boolean =
        feedbackTarget == null || (feedbackTarget.first == id && feedbackTarget.second == owner)
}

/** 二次确认只对当时核过的会话、档案、授权和具体记录有效。 */
class PendingWithdrawal internal constructor(
    private val login: AuthCredentials, private val id: String,
    internal val sessions: Set<String>, internal val events: Set<String>,
) {
    val count get() = sessions.size + events.size
    internal fun matches(current: AuthCredentials, profileId: String) =
        id == profileId && current.sameAccess(login, id)
}

enum class SaveResult {
    SYNCED, PENDING, CLOCK, WITHDRAWN;

    fun message(part: Int?): String {
        val label = if (part == null) "本节" else "第 ${part} 部分"
        return when (this) {
            SYNCED -> "${label}记录已保存并同步至服务端"
            CLOCK -> "${label}记录留在本机。手机时间超前，请校准后同步"
            WITHDRAWN -> "已经撤回同意，${label}记录留在本机"
            PENDING -> "${label}记录留在本机，还没同步"
        }
    }
}

/** 一份档案现在的确认（只在内存里，不落库）：拦着的、可以顺便重新确认的、这台手机第一次练之前要看的。 */
data class ProfileConsent(
    val required: ConsentStatusDto? = null,
    val suggested: ConsentStatusDto? = null,
    val firstLook: ConsentLogic.FirstLook? = null,
    // 只在内存中核对仍打开的本人健康确认页，不代替风险须知的本机首阅。
    val confirmedHealthVersion: String? = null,
)

/** 已发布的本次登录在取课时出错，不能将任意旧凭据当作这次的登录结果。 */
internal class LoginRefreshException(val credentials: AuthCredentials, cause: Exception) : Exception(cause)

/** 只随本次登录或刷新使用。取课失败时仍能区分已核实的撤回状态，不把名单、补传等错误当成取课失败。 */
class TodayRefresh internal constructor() {
    internal var verifiedDay: com.yangxia.app.storage.DayCache? = null
    internal var notWithdrawn: Pair<String, String>? = null
    internal var courseFailure: Throwable? = null
}

/** 只重试本地预检。等待期间不占用会话锁，兑换与登录请求永远不在这里重试。 */
internal suspend fun preflightCredentials(checkLocal: suspend () -> Unit) {
    try {
        checkLocal()
    } catch (e: CredentialException) {
        if (!e.problem.retryable) throw e
        delay(5_000)
        checkLocal()
    }
}

class YangXiaRepository internal constructor(context: Context, val tokenStore: SecureTokenStore) {
    constructor(context: Context) : this(context, SecureTokenStore(context.applicationContext))

    // 只串行落地，不让慢网络拖住撤回。收到撤回时换代，丢弃之前发出的刷新和确认回应。
    private companion object {
        val stateLock = Mutex()
        val syncLock = Mutex()
        val directoryLock = Mutex()
        // 偏好和今天清单可并发读取。保存后迟到的旧清单仍可收紧限制，不能覆盖新偏好。
        val playbackLock = Mutex()
        val playbackWrites = mutableMapOf<String, Any>()
        var loginGeneration = 0L
        val orders = mutableMapOf<String, ProfileResponseOrder>()
        // 同一原授权的提交中不以并行的旧读数重开课或解除待核。仅在 stateLock 内访问。
        val withdrawing = mutableSetOf<Pair<String, String>>()
        const val VERIFY_WITHDRAWAL = "撤回结果还没核实。待传记录保留在本机，请回「今天」联网点「刷新」核对。"
        // 跟练服务和界面可以各自补传，仅在本次登录共享已提交的收件结果。
        val recentReceipts = MutableStateFlow<List<SyncReceipt>>(emptyList())
        fun order(id: String) = orders.getOrPut(id) { ProfileResponseOrder() }
    }

    private val appContext = context.applicationContext
    internal val voices by lazy { VoiceSync.get(appContext, stateLock) }

    internal suspend fun prepareVoice(
        profileId: String, courseRecordId: String, snapshotHash: String, owner: String?,
        plan: PlayerPlanResultDto, pin: String?,
    ) = voices.prepare(this, profileId, courseRecordId, snapshotHash, owner, plan, pin)

    internal suspend fun prepareVoices(
        profileId: String, courseRecordId: String, snapshotHash: String, owner: String?,
        plan: PlayerPlanResultDto, pins: Set<String>?,
        shortTimbre: String? = null, shortContentId: String? = null, sameVoiceTextOnly: Boolean = false, shortCompatId: String? = null, shortPin: String? = null,
    ) = voices.prepareAll(this, profileId, courseRecordId, snapshotHash, owner, plan, pins,
        shortTimbre, shortContentId, sameVoiceTextOnly, shortCompatId, shortPin)

    internal fun voiceAllowed(pin: String) = tokenStore.problem.value == null && voices.allowed(pin)
    internal fun voiceRevoked(pin: String) = voices.revoked(pin)

    internal suspend fun refreshVoice(id: String) = withContext(Dispatchers.IO) {
        stateLock.withLock {
            val login = tokenStore.loadCredentials() ?: return@withLock
            if (currentAccess(login, id) != null) voices.request(this@YangXiaRepository, login, id, replace = true)
        }
    }

    val prefsStore = DevicePrefsStore(appContext)
    val checkpointStore = WorkoutCheckpointStore(appContext)
    internal val symptomInbox = WorkoutSymptomInbox(appContext)
    val db = YangXiaDatabase.getInstance(appContext)
    private val _access = MutableStateFlow<AuthCredentials?>(null)
    val access = _access.asStateFlow()
    private val _offline = MutableStateFlow<Set<String>>(emptySet())
    val offline = _offline.asStateFlow()
    private fun offline(id: String, value: Boolean) {
        _offline.update { if (value) it + id else it - id }
        if (value) _scheduleNotice.update { it?.takeUnless { old -> old.profileId == id } }
    }
    val receipts = recentReceipts.asStateFlow()
    private val _scheduleNotice = MutableStateFlow<ScheduleNotice?>(null)
    val scheduleNotice = _scheduleNotice.asStateFlow()

    private val _authLost = MutableSharedFlow<String>(extraBufferCapacity = 8)

    /** 登录失效的令牌（随便哪个请求碰上的）：界面收到就锁。 */
    val authLost: SharedFlow<String> = _authLost.asSharedFlow()

    internal val httpTrust = HttpTrust(appContext)
    val api = YangXiaApiClient(allowTailscale = { tokenStore.isAllowTailscaleCleartext() }, httpTrust = httpTrust, onAuthLost = { server, token ->
        // 先持久撤掉可读权限，即使界面暂时还在保存实际练习、进程随即重启也不会解锁。
        invalidateSession(server, token)
    })

    @OptIn(ExperimentalSerializationApi::class)
    val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
    }

    val quickJsProvider = QuickJsTimelineProvider(
        runtimeJsLoader = {
            appContext.assets.open("player-runtime.js").bufferedReader().use { it.readText() }
        },
        json = json,
    )

    val dayRules = DayRules(quickJsProvider)
    private val ledger = DayLedger(db, dayRules)
    // 由 stateLock 保护。计时开始尚在途中时发出的完整读取也可能早于服务器登记。
    private val sendingStarts = mutableMapOf<Pair<String, String>, String>()
    private val days get() = db.dayDao()

    private val entryHints = MutableStateFlow<Map<String, EntryGuidance>>(emptyMap())
    // 原周提示只属于当前档案的最后一次「今天」。新请求即使失败，先前的迟到响应也不能恢复旧提示。
    private val _review = MutableStateFlow<ReviewGuidance?>(null)
    internal val review = _review.asStateFlow()
    private var reviewRequest: ProfileResponseOrder.Request? = null
    private fun clearReview() {
        reviewRequest = null
        _review.value = null
        _scheduleNotice.value = null
    }
    private val _consents = MutableStateFlow<Map<String, ProfileConsent>>(emptyMap())
    val consents: StateFlow<Map<String, ProfileConsent>> = _consents.asStateFlow()

    fun deviceDisplayName(): String = "${Build.MANUFACTURER} ${Build.MODEL}".trim()

    suspend fun loginWithPassword(serverUrl: String, username: String, password: String,
        refresh: TodayRefresh? = null): AuthCredentials =
        signIn(serverUrl, refresh) { url, approval ->
            val r = api.login(url, username, password, deviceDisplayName(), approval)
            AuthCredentials(url, r.token, "mobile_account", null, null, username.trim(), r.mobileIdentity, sessionId = r.sessionId.takeIf(::validId))
        }

    suspend fun loginWithPairCode(serverUrl: String, pairCode: String,
        refresh: TodayRefresh? = null): AuthCredentials =
        signIn(serverUrl, refresh) { url, approval ->
            val r = api.redeemPairCode(url, pairCode.trim(), deviceDisplayName(), approval)
            AuthCredentials(url, r.token, "mobile_bound", r.profileId, r.profileCode, null, r.mobileIdentity, sessionId = r.sessionId.takeIf(::validId))
        }

    internal suspend fun restoreCredentials(retry: Boolean = false): CredentialState = withContext(Dispatchers.IO) {
        stateLock.withLock {
            // 先把已发生的停止信号交给原授权，再核对登录、恢复总结或清理旧断点。
            symptomInbox.transfer(days, checkpointStore)
            // 在 IO 线程首次打开录音缓存，断网或登录锁定也要回收上次进程中断的暂存文件。
            // 可选录音目录不可用时，仍继续原有的身份和待传记录核对。
            runCatching { VoiceSync.get(appContext, stateLock) }
            val state = if (retry) tokenStore.retryRead() else tokenStore.readState()
            val verified = (state as? CredentialState.Ready)?.takeUnless { it.needsVerification }?.credentials
            if (verified == null) contentStops(appContext).lock()
            else selectShortScope(verified, prefsStore.prefsFlow.first().activeProfileId)
            _access.value = verified
            state
        }
    }

    private fun selectShortScope(login: AuthCredentials, profileId: String) {
        val key = login.voiceScope(profileId.ifBlank { login.boundProfileId.orEmpty() })
        if (key != null) activateShortContentScope(appContext, key)
        else contentStops(appContext).lock()
    }

    /** 锁住的凭据不能当成空凭据，特别是清理、切换、覆盖之前。 */
    private fun storedLogin(): AuthCredentials? = when (val state = tokenStore.readState()) {
        is CredentialState.Ready -> state.credentials
        is CredentialState.Locked -> throw CredentialException(state.problem)
        CredentialState.Empty -> null
    }

    private suspend fun signIn(serverUrl: String, feedback: TodayRefresh?,
        login: suspend (String, HttpTrustState) -> AuthCredentials): AuthCredentials {
        val base = requireNotNull(serverBase(serverUrl)) { "服务端地址无效，请核对地址" }
        val approval = httpTrust.state.value
        httpTrust.check(base, approval)
        val attempt = stateLock.withLock { ++loginGeneration }
        return withContext(Dispatchers.IO) {
            preflightCredentials {
                stateLock.withLock {
                    check(attempt == loginGeneration && storedLogin() == null) { "登录状态已变化，请重新核对" }
                    httpTrust.check(base, approval)
                    tokenStore.preflight()
                }
            }
            val candidate = login(base, approval)
            val current = try {
                directoryLock.withLock { installDirectory(null, candidate, newLogin = true, attempt = attempt).first }
            } catch (e: Exception) {
                // 配对码此时可能已消费。发布前失败只撤销本次候选，不重发兑换请求。
                withContext(NonCancellable) { runCatching { api.logout(candidate.serverUrl, candidate.token) } }
                throw e
            }
            try {
                val refresh = runCatching { refreshSelected(current, feedback) }
                if (tokenStore.loadCredentials() == current) runCatching { flushPendingSessions() }
                refresh.getOrThrow()
                checkNotNull(storedLogin()?.takeIf { it.token == current.token && it.serverUrl == current.serverUrl }) { VERIFY_IDENTITY }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                throw LoginRefreshException(current, e)
            }
        }
    }

    /** 只清可读副本。不同授权的预约、未传事实和恢复限制分别保留。调用方持有 stateLock。 */
    private suspend fun forgetExcept(keep: List<String>, all: Boolean = false) {
        clearReview()
        recentReceipts.update { list -> list.filter { it.profileId in keep } }
        voices.forgetExcept(if (keep.isEmpty()) null else tokenStore.loadCredentials(), keep)
        val removed = db.profileDao().listAll().map { it.profileId }.filterNot { it in keep }.toSet()
        orders.keys.filter { it !in keep }.forEach { orders.remove(it)?.forget() }
        playbackWrites.keys.retainAll(keep.toSet())
        val courses = db.courseDao().idsNotIn(keep).toSet()
        if (all) prefsStore.forgetAll() else prefsStore.forget(courses, removed)
        if (prefsStore.prefsFlow.first().activeProfileId !in keep) prefsStore.setActiveProfileId("")
        _consents.update { m -> m.filterKeys { it in keep } }
        entryHints.update { m -> m.filterKeys { it in keep } }
        _offline.update { it.intersect(keep.toSet()) }
        db.withTransaction {
            ledger.holdBeforeSwitch(keep)
            days.prune(keep)
            db.profileDao().pruneMissing(keep)
            db.courseDao().pruneProfiles(keep)
        }
        PersonalReminderStore.forgetExcept(appContext, if (all) emptyList() else keep)
    }

    /** 调用方已持有 stateLock。清理仅限明确退出或已核对的会话失效。 */
    private suspend fun clearLogin(lost: AuthCredentials?) {
        loginGeneration++
        contentStops(appContext).lock()
        tokenStore.clearToken()
        _access.value = null
        forgetExcept(emptyList(), all = true)
        if (lost != null) prefsStore.setLost(if (lost.sessionKind == "mobile_bound") "bound" else "account")
    }

    private suspend fun invalidateSession(server: String, token: String): Boolean = withContext(NonCancellable + Dispatchers.IO) {
        stateLock.withLock {
            when (val state = tokenStore.readState()) {
                CredentialState.Empty -> return@withLock false
                is CredentialState.Ready -> {
                    val current = state.credentials
                    if (current.serverUrl != server || current.token != token) return@withLock false
                    try {
                        // 若随后清除凭据时写盘失败，原登录下次启动也不得离线解锁。
                        tokenStore.beginAccessChange()
                        clearLogin(current)
                    } finally {
                        _authLost.tryEmit(token)
                    }
                }
                is CredentialState.Locked -> {
                    // 已核对的会话收到 401，即便当下无法解密，重启或重读也必须联网核实。
                    if (!tokenStore.matchesSession(server, token)) return@withLock false
                    loginGeneration++
                    contentStops(appContext).lock()
                    voices.forgetExcept(null, emptyList())
                    tokenStore.beginAccessChange()
                    _access.value = null
                    recentReceipts.value = emptyList()
                    clearReview()
                }
            }
            true
        }
    }

    /** 仅确认无登录时才补完上次中断的清理。解密失败时保留原件及迁移依据。 */
    suspend fun finishDisconnect() = withContext(Dispatchers.IO) {
        stateLock.withLock {
            if (tokenStore.readState() != CredentialState.Empty) return@withLock
            checkpointStore.clear()
            val lost = prefsStore.lostFlow.first()
            forgetExcept(emptyList(), all = true)
            if (lost.isNotBlank()) prefsStore.setLost(lost)
        }
    }

    suspend fun markLost(expected: AuthCredentials? = tokenStore.loadCredentials()) =
        expected != null && invalidateSession(expected.serverUrl, expected.token)

    suspend fun logout(): Boolean = withContext(Dispatchers.IO) {
        val previous = stateLock.withLock {
            val state = tokenStore.readState()
            checkpointStore.clear()
            withContext(NonCancellable) { clearLogin(null) }
            state
        }
        when (previous) {
            CredentialState.Empty -> true
            is CredentialState.Locked -> false // 无法证明服务器已经注销
            is CredentialState.Ready -> runCatching { api.logout(previous.credentials.serverUrl, previous.credentials.token) }.isSuccess
        }
    }

    // 名单读取串行。切换身份和撤回不等慢网络，落地时再次核对发起的会话。
    private suspend fun verify(expected: AuthCredentials, refreshList: Boolean = false) = directoryLock.withLock {
        // 受阻后重读可能读到完全相同的凭据。只有失效通知之后发出的名单请求才能解除核验。
        val (current, attempt) = stateLock.withLock {
            val login = storedLogin()?.takeIf { it.token == expected.token && it.serverUrl == expected.serverUrl }
                ?: error(VERIFY_IDENTITY)
            // 断网可能连身份查询都无法完成，冷启动先恢复已知撤回。
            if (refreshList) clearReview()
            if (refreshList) for (id in login.grants.keys) restoreLock(id)
            login to loginGeneration
        }
        try {
            installDirectory(current, current, newLogin = false, refreshList = refreshList, attempt = attempt)
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) {
            stateLock.withLock {
                if (attempt == loginGeneration && tokenStore.loadCredentials() == current) {
                    entryHints.value = emptyMap()
                    clearReview()
                    for (p in db.profileDao().listAll()) {
                        if (e.unreachable()) offline(p.profileId, true)
                        else days.block(p.profileId, VERIFY_IDENTITY)
                    }
                }
            }
            throw e
        }
    }

    private suspend fun installDirectory(before: AuthCredentials?, candidate: AuthCredentials, newLogin: Boolean, attempt: Long, refreshList: Boolean = true): Pair<AuthCredentials, Boolean> {
        val me = api.identity(candidate.serverUrl, candidate.token)
        val bound = candidate.boundProfileId
        if (me.session.kind != candidate.sessionKind || me.session.boundProfileId != bound ||
            (candidate.identity != null && candidate.identity != me.mobileIdentity)) {
            if (!newLogin) invalidateSession(candidate.serverUrl, candidate.token)
            error(VERIFY_IDENTITY)
        }
        val beforeRead = stateLock.withLock { playbackWrites.toMap() }
        val profiles = api.listProfiles(candidate.serverUrl, candidate.token)
        val next = candidate.copy(identity = me.mobileIdentity, grants = profiles.associate { it.id to it.grantId },
            sessionId = me.session.id?.takeIf(::validId)?.takeIf { candidate.sessionId == null || candidate.sessionId == it })
        if (bound != null && profiles.singleOrNull()?.id != bound) {
            if (!newLogin) invalidateSession(candidate.serverUrl, candidate.token)
            error(VERIFY_IDENTITY)
        }
        check(profiles.size == next.grants.size && profiles.all { next.ownerOrNull(it.id) != null }) { VERIFY_IDENTITY }
        return stateLock.withLock {
            val original = try {
                storedLogin()
            } catch (e: CredentialException) {
                // 名单作废已到达，不能因同时读不到原令牌而在恢复时沿用旧授权。
                if (before != null && before.grants != next.grants) markVerificationIfLocked(before)
                throw e
            }
            check(original == before && attempt == loginGeneration) { VERIFY_IDENTITY }
            withContext(NonCancellable) {
                val existing = db.profileDao().listAll().associateBy { it.profileId }
                _review.value?.let { guide ->
                    if (next != before || profiles.none { it.id == guide.id && it.version == guide.version && !it.hasConflict })
                        clearReview()
                }
                if (!refreshList && !tokenStore.needsVerification() && next == before && existing.keys == next.grants.keys) return@withContext next to false
                val keep = existing.keys.filter { id ->
                    !newLogin && next.ownerOrNull(id) != null && next.owner(id) == before?.ownerOrNull(id)
                }
                // 收到失权后先标记原授权需核验。新登录则先准备密文，失败不开始切换。
                val switching = newLogin || before != next || tokenStore.needsVerification() || existing.keys != next.grants.keys
                if (switching && !newLogin) tokenStore.beginAccessChange()
                val prepared = if (switching) tokenStore.prepare(next) else null
                if (newLogin) tokenStore.beginAccessChange()
                // 只有升级前同一凭据仍有效、同档案旧归属可核对、从未换过授权时才能继承。
                // 空归属、已失效凭据、刚重新登录、旧库残留的其他身份均隔离。重复执行是安全的。
                if (!newLogin && candidate.identity == null) db.withTransaction {
                    val old = candidate.legacyOwner()
                    for (p in profiles) {
                        val id = p.id
                        if (p.grantChanged || id !in existing || days.cache(id)?.owner != old) continue
                        val owner = next.owner(id)
                        db.pendingSessionDao().migrateOwner(id, old, owner)
                        days.migrateEvents(id, old, owner)
                        days.migrateTicket(id, old, owner)
                        days.migrateHold(id, old, owner)
                        days.migrateCache(id, old, owner, VERIFY_IDENTITY)
                    }
                }
                if (before?.sessionId != next.sessionId) voices.forgetExcept(null, emptyList())
                if (newLogin || candidate.identity == null || existing.keys.any { it !in keep }) {
                    forgetExcept(keep, all = newLogin || candidate.identity == null)
                }
                val now = Instant.now().toString()
                db.profileDao().upsertAll(profiles.map { p ->
                    val old = existing[p.id]?.takeIf { p.id in keep }
                    CachedProfileEntity(
                        profileId = p.id, code = p.code, age = p.age, product = p.product,
                        supportedForWorkout = p.hasWorkoutCourses && p.age != "a06",
                        // 名单只有冲突标记，没有原周或收件证据。等本次「今天」核权后再显示具体内容。
                        hasConflict = p.hasConflict, conflictMessage = null,
                        playbackJson = if (old != null && playbackWrites[p.id] !== beforeRead[p.id]) old.playbackJson
                            else p.playback?.toString() ?: old?.playbackJson, updatedAt = now,
                        trainingSegment = old?.trainingSegment, trainingWeek = old?.trainingWeek,
                        trainingAttempt = old?.trainingAttempt, trainingAfterMax = old?.trainingAfterMax ?: false,
                    )
                })
                val active = prefsStore.prefsFlow.first().activeProfileId
                val destination = active.takeIf { it in next.grants } ?: profiles.firstOrNull()?.id.orEmpty()
                if (active != destination) {
                    contentStops(appContext).lock()
                    prefsStore.setActiveProfileId(destination)
                }
                // 名单与本机选择均已写入。发布新凭据后不再挂起，避免清理已发布的候选。
                if (prepared != null) tokenStore.commit(prepared)
                selectShortScope(next, destination)
                _access.value = next
                next to existing.keys.any { it !in next.grants }
            }
        }
    }

    private fun currentAccess(expected: AuthCredentials, id: String): AuthCredentials? {
        val state = tokenStore.readState() as? CredentialState.Ready ?: return null
        return state.credentials.takeIf { !state.needsVerification && it.sameAccess(expected, id) }
    }

    /** 调用方持有 stateLock。密钥受阻或重读后仍需核验时，新的失权通知也要作废在途名单。 */
    private fun markVerificationIfLocked(expected: AuthCredentials) {
        if (tokenStore.needsVerification() && tokenStore.matchesSession(expected.serverUrl, expected.token)) {
            loginGeneration++
            tokenStore.beginAccessChange()
        }
    }

    /**
     * 已经发出的请求可能在密钥受阻后才返回。这时既不能发布内容，也不能遗漏原授权的撤回与限制。
     * 调用方持有 stateLock。只限制原档案原授权，重读凭据不能代替重新取今天。
     */
    private suspend fun acceptResponse(
        expected: AuthCredentials, id: String, request: ProfileResponseOrder.Request, withdrawn: Boolean = false,
    ): Boolean {
        when (val state = tokenStore.readState()) {
            CredentialState.Empty -> return false
            is CredentialState.Ready -> {
                if (!state.credentials.sameAccess(expected, id)) return false
                if (!state.needsVerification) return true
            }
            is CredentialState.Locked -> if (!tokenStore.matchesSession(expected.serverUrl, expected.token)) return false
        }
        val owner = expected.ownerOrNull(id) ?: return false
        // 旧待传可能还没有当天缓存。换授权后旧请求已被 forget，不能影响另一份缓存。
        val cache = days.cache(id)
        if (cache != null && cache.owner != owner) return false
        if (withdrawn && request.acceptWithdrawal()) {
            request.withdraw()
            days.block(id, REFRESH_DAY)
            prefsStore.setWithdrawn(id, true, owner, owner in days.pendingOwners(id))
        } else if (request.current()) {
            request.invalidateOthers()
            days.block(id, REFRESH_DAY)
        }
        return false
    }

    /** 今天与名单不符，或服务端明确拒收旧授权。持锁取最新名单，只移除出错的原授权。 */
    private suspend fun dropGrant(expected: AuthCredentials, id: String) {
        val creds = currentAccess(expected, id)
        if (creds == null) {
            markVerificationIfLocked(expected)
            return
        }
        val reduced = creds.copy(grants = creds.grants - id)
        loginGeneration++
        tokenStore.beginAccessChange()
        val prepared = tokenStore.prepare(reduced)
        forgetExcept(reduced.grants.keys.toList())
        tokenStore.commit(prepared)
        if (prefsStore.prefsFlow.first().activeProfileId.isBlank()) {
            prefsStore.setActiveProfileId(reduced.grants.keys.firstOrNull().orEmpty())
        }
        selectShortScope(reduced, prefsStore.prefsFlow.first().activeProfileId)
        _access.value = reduced
    }

    /** 读取摘要本身被拒绝才算失去整档权限。单项操作被拒绝时另查名单，不猜错误文案。 */
    private suspend fun <T> profileCall(
        creds: AuthCredentials, id: String, readsProfile: Boolean = false, call: suspend () -> T,
    ): T {
        check(currentAccess(creds, id) != null) { VERIFY_IDENTITY }
        return try { call() }
        catch (e: ApiHttpException) {
            val forbidden = e.status == 403 && e.code == "FORBIDDEN"
            val gone = (e.status == 404 && e.code == "PROFILE_NOT_FOUND") ||
                (e.status == 409 && e.code == "GRANT_CHANGED") || (forbidden && readsProfile)
            if (gone) withContext(NonCancellable) {
                stateLock.withLock { dropGrant(creds, id) }
            } else if (forbidden) runCatching { verify(creds) }
            throw e
        }
    }

    suspend fun changeNotice(c: AuthCredentials, id: String, product: String?, confirm: ChangeNoticeDto?): ChangeNoticeDto {
        val request = begin(id)
        return try {
            profileCall(c, id) { api.changeNotice(c.serverUrl, c.token, id, product, confirm) }
        } catch (e: ApiHttpException) {
            noticeRejected(c, id, request, e, currentTraining = false)
            throw e
        }
    }

    // 换版告知也可能先收到撤回。当前训练的旧确认被拒时，重取中断也不能继续用旧规则开练。
    private suspend fun noticeRejected(
        creds: AuthCredentials, id: String, request: ProfileResponseOrder.Request, e: ApiHttpException, currentTraining: Boolean,
    ) = withContext(NonCancellable) {
        stateLock.withLock {
            if (!acceptResponse(creds, id, request, e.code == "CONSENT_WITHDRAWN")) return@withLock
            if (e.code == "CONSENT_WITHDRAWN" && request.acceptWithdrawal()) stopForWithdrawal(id)
            if (currentTraining && e.code == "CONSENT_CHANGED" && request.current()) {
                request.invalidateOthers()
                days.block(id, REFRESH_DAY)
            }
        }
    }

    private suspend fun refreshSelected(c: AuthCredentials, feedback: TodayRefresh?) {
        val id = prefsStore.prefsFlow.first().activeProfileId
        if (id in c.grants) refreshTodayForProfile(id, c, feedback)
    }

    suspend fun refreshAllProfilesAndToday(feedback: TodayRefresh? = null): Boolean {
        val old = withContext(Dispatchers.IO) { storedLogin() } ?: return false
        val (current, gone) = verify(old, refreshList = true)
        runCatching { api.refreshToken(current.serverUrl, current.token) }
        refreshSelected(current, feedback)
        return gone
    }

    suspend fun selectProfile(id: String, expected: AuthCredentials) = stateLock.withLock {
        if (currentAccess(expected, id) == null) return@withLock false
        clearReview()
        contentStops(appContext).lock()
        prefsStore.setActiveProfileId(id)
        selectShortScope(expected, id)
        true
    }

    private fun setConsent(profileId: String, transform: (ProfileConsent) -> ProfileConsent) {
        _consents.update { it + (profileId to transform(it[profileId] ?: ProfileConsent())) }
        if (_consents.value[profileId]?.required != null) {
            entryHints.update { it - profileId }
            _scheduleNotice.update { it?.takeUnless { old -> old.profileId == profileId } }
            if (_review.value?.id == profileId) clearReview()
        }
    }

    /** 持有 stateLock，在已核对档案和当前授权后调用。菜单或残缺的旧回执只可收紧。 */
    private suspend fun rememberCollection(id: String, held: Boolean?, canRelease: Boolean) {
        if (held == null || !held && !canRelease) return
        val owner = tokenStore.loadCredentials()?.ownerOrNull(id) ?: return
        if (held || prefsStore.collectionHeld(id, owner)) prefsStore.holdCollection(id, owner, held)
        if (held) recentReceipts.update { rows -> rows.filterNot { it.profileId == id } }
    }

    /** 在 stateLock 内调用。先持久锁课，再清这一份的可练课。其他设备撤回不丢本机待传。 */
    private suspend fun stopForWithdrawal(id: String, status: ConsentStatusDto? = null, request: ProfileResponseOrder.Request? = null) {
        if (request != null) request.withdraw() else order(id).invalidate()
        recentReceipts.update { rows -> rows.filterNot { it.profileId == id } }
        voices.drop(tokenStore.loadCredentials(), id)
        tokenStore.loadCredentials()?.ownerOrNull(id)?.let { days.cancel(id, it) }
        days.block(id, REFRESH_DAY)
        val owner = tokenStore.loadCredentials()?.ownerOrNull(id)
        prefsStore.setWithdrawn(id, true, owner, owner != null && owner in days.pendingOwners(id))
        prefsStore.forgetGuidance(setOf(id))
        val s = status ?: ConsentStatusDto(profileId = id, withdrawRequestedAt = Instant.now().toString())
        setConsent(id) { ProfileConsent(required = s) }
        db.courseDao().deleteAllActiveForProfile(id)
        PersonalReminderStore.forget(appContext, id)
    }

    /** 旧版只给待传记录记过撤回错误。升级或重启后先恢复锁，重新确认后清掉该错误，保留记录。 */
    private suspend fun restoreLock(id: String) {
        val owner = tokenStore.loadCredentials()?.ownerOrNull(id) ?: return
        if (_consents.value[id]?.required?.withdrawRequestedAt == null &&
            (id in prefsStore.withdrawnFlow.first() || db.pendingSessionDao().hadWithdrawal(id, owner))) {
            stopForWithdrawal(id)
        }
    }

    private suspend fun begin(id: String, today: Boolean = false) = stateLock.withLock {
        restoreLock(id)
        if (today) entryHints.update { it - id }
        order(id).begin(today).also {
            if (today && prefsStore.prefsFlow.first().activeProfileId == id) {
                clearReview()
                reviewRequest = it
            }
        }
    }

    /** 只在收到本轮训练确认状态时解除撤回锁。是否能练还要另查训练确认和本机阅读。 */
    private suspend fun resumeUploads(id: String, request: ProfileResponseOrder.Request) {
        if (id !in prefsStore.withdrawnFlow.first()) return
        request.markRecovery()
        tokenStore.loadCredentials()?.ownerOrNull(id)?.let { db.pendingSessionDao().clearWithdrawalErrors(id, it) }
        prefsStore.setWithdrawn(id, false, tokenStore.loadCredentials()?.ownerOrNull(id))
    }

    /** 这份档案的确认（"确认过的"、再看一遍、第一次练之前要看的都从这里取）。 */
    suspend fun fetchConsents(profileId: String, includeMenu: Boolean = false): MobileConsentResponse? {
        val creds = tokenStore.loadCredentials() ?: return null
        if (creds.ownerOrNull(profileId) == null) return null
        return fetchConsents(profileId, includeMenu, begin(profileId), creds)
    }

    /** 提交结果不明时只读原会话。先停用旧正文，保留已有缺项、撤回和开练限制，刷新成功才恢复办理。 */
    internal suspend fun recheckConsent(profileId: String, menu: Boolean, expected: AuthCredentials): ConsentStatusDto? {
        val request = stateLock.withLock {
            if (currentAccess(expected, profileId) == null) return null
            val read = order(profileId).begin()
            read.invalidateOthers()
            if (!menu) setConsent(profileId) { old ->
                old.copy(required = old.required?.copy(notices = emptyList()), suggested = null, firstLook = null)
            }
            read
        }
        return fetchConsents(profileId, menu, request, expected)?.status
    }

    private suspend fun fetchConsents(profileId: String, includeMenu: Boolean, request: ProfileResponseOrder.Request, creds: AuthCredentials): MobileConsentResponse? {
        if (currentAccess(creds, profileId) == null) return null
        val owner = creds.owner(profileId)
        if (stateLock.withLock { (profileId to owner) in withdrawing }) return null
        val verifyWithdrawal = prefsStore.withdrawalPending(profileId, owner) || profileId in prefsStore.withdrawnFlow.first()
        val res = try {
            profileCall(creds, profileId, readsProfile = true) {
                api.fetchConsents(creds.serverUrl, creds.token, profileId, includeMenu, verifyWithdrawal)
            }
        } catch (e: ApiHttpException) {
            if (e.status in listOf(401,403,404,409,426)) stateLock.withLock {
                if (acceptResponse(creds, profileId, request, e.code == "CONSENT_WITHDRAWN")) {
                    request.invalidateOthers()
                    days.block(profileId, REFRESH_DAY)
                    if (e.code == "CONSENT_WITHDRAWN" && request.acceptWithdrawal()) stopForWithdrawal(profileId)
                }
            }
            throw e
        }
        return stateLock.withLock {
            if (res.status.profileId != profileId || !acceptResponse(creds, profileId, request, res.status.withdrawRequestedAt != null)) return@withLock null
            if ((profileId to owner) in withdrawing) return@withLock null
            val checkingWithdrawal = prefsStore.withdrawalPending(profileId, owner)
            if (checkingWithdrawal || res.status.withdrawRequestedAt == null && profileId in prefsStore.withdrawnFlow.first()) {
                if (!verifyWithdrawal || !request.currentReceipt() || !res.verifiedWithdrawalState(profileId)) return@withLock null
            }
            if (res.status.withdrawRequestedAt != null) {
                if (!request.acceptWithdrawal()) return@withLock null
                stopForWithdrawal(profileId, ConsentLogic.trainingOnly(res.status))
            } else {
                if (!request.current()) return@withLock null
                applyConsents(profileId, res, request)
                if (checkingWithdrawal) prefsStore.setWithdrawalPending(profileId, owner, false)
            }
            res
        }
    }

    /** 取回来的确认状态进内存：拦着的、这台手机要不要先看；记下这台手机能不能直接练。 */
    private suspend fun applyConsents(profileId: String, res: MobileConsentResponse, request: ProfileResponseOrder.Request, menuOnly: Boolean = false) {
        val status = ConsentLogic.trainingOnly(res.status)
        check(status.profileId == profileId) { "确认不属于这份档案，请刷新" }
        check(status.items.isNotEmpty()) { "没有取到训练确认，请刷新" }
        val held = status.collectionHold(db.profileDao().getById(profileId)?.age.orEmpty())
        rememberCollection(profileId, held, !menuOnly && request.currentReceipt())
        val required = res.blocked || held == true || status.items.any { it.needsHealthUpdate }
        val seen = prefsStore.seenNoticesFlow.first()
        val need = ConsentLogic.needsLook(status, seen)
        // 菜单提交也可能带回新的训练须知。只能收紧，不能借菜单确认恢复上传或首次放行。
        if (menuOnly && (profileId in prefsStore.withdrawnFlow.first() || (!required && !need))) return
        if (required || need) request.invalidateOthers()
        if (required) days.block(profileId, REFRESH_DAY)
        if (required) {
            prefsStore.setLookOk(profileId, false)
            voices.drop(tokenStore.loadCredentials(), profileId)
            db.courseDao().deleteAllActiveForProfile(profileId)
        }
        if (!menuOnly) resumeUploads(profileId, request)
        prefsStore.setLookOk(profileId, !required && !need)
        setConsent(profileId) {
            it.copy(
                required = if (required) status else null,
                suggested = if (!required && status.items.any { i -> i.status != "齐" }) status else null,
                confirmedHealthVersion = status.items.singleOrNull {
                    it.by == "本人" && it.kind == "健康信息" && it.scope == "训练"
                }?.version?.takeIf { status.hasConfirmedSelf("健康信息", it, "训练") },
                // 要看、回应里又没带告知文字的：原来那份留着
                firstLook = if (required || !need) null else ConsentLogic.firstLook(status, seen) ?: it.firstLook,
            )
        }
    }

    /** 告知门为什么没通过：没登录、有告知要先看、没看过又连不上、服务器还是旧版。 */
    enum class StartBlock { SIGNED_OUT, READ_FIRST, OFFLINE, OLD_SERVER }

    /** 先检查训练告知：登录着、看过安全须知了（或者不用看）。没定的联网取一次。能练返回 null。 */
    suspend fun startBlock(profileId: String): StartBlock? {
        if (tokenStore.needsVerification()) return StartBlock.SIGNED_OUT
        val owner = tokenStore.loadCredentials()?.ownerOrNull(profileId) ?: return StartBlock.SIGNED_OUT
        if (prefsStore.withdrawalPending(profileId, owner)) return StartBlock.READ_FIRST
        stateLock.withLock { restoreLock(profileId) }
        val c = _consents.value[profileId]
        if (c != null && (ConsentLogic.gate(c.required) != TodayGate.OPEN || c.firstLook != null)) return StartBlock.READ_FIRST
        if (profileId in prefsStore.lookOkFlow.first()) return null
        val err = runCatching { fetchConsents(profileId) }.exceptionOrNull()
        return when {
            tokenStore.loadCredentials() == null -> StartBlock.SIGNED_OUT
            err is ApiHttpException && err.status == 404 -> StartBlock.OLD_SERVER
            err != null -> StartBlock.OFFLINE
            profileId in prefsStore.lookOkFlow.first() -> null
            else -> StartBlock.READ_FIRST
        }
    }

    /** 仅告知这一关。真正开练必须走 startChecked。 */
    internal suspend fun consentAllows(profileId: String): Boolean = startBlock(profileId) == null

    private suspend fun checkedDay(id: String, creds: AuthCredentials): DayView {
        check(currentAccess(creds, id) != null)
        check(!prefsStore.withdrawalPending(id, creds.owner(id))) { VERIFY_WITHDRAWAL }
        ledger.checkPending(id, creds.owner(id), symptomInbox.transfer(days, checkpointStore))
        check(id in prefsStore.lookOkFlow.first() && id !in prefsStore.withdrawnFlow.first()) { REFRESH_DAY }
        return ledger.current(id, creds.owner(id))
    }

    suspend fun requireDay(id: String): DayView = stateLock.withLock {
        checkedDay(id, tokenStore.loadCredentials() ?: error(REFRESH_DAY))
    }

    /** 页面订阅缓存、两条队列和告知门；按档案时区在换日时复算，提交与播放时另行即时复核。 */
    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    fun dayScreen(id: String): Flow<DayScreen> = tokenStore.problem.flatMapLatest { problem ->
        // 跟练和放松服务也订阅这一信号。界面销毁时不必等到下一次定时核对。
        if (problem != null) flowOf(DayScreen(problem = problem.message)) else observeDay(id)
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    private fun observeDay(id: String): Flow<DayScreen> {
        val tick = days.observe(id).transformLatest { cache ->
            while (true) {
                emit(Unit)
                // 只等到档案所在地的下一次午夜。也定期检查改钟、重启和设备时区变化。
                val wait = cache?.let {
                    runCatching {
                        val millis = it.syncedAt + android.os.SystemClock.elapsedRealtime() - it.elapsedAtSync
                        val local = Instant.ofEpochMilli(millis).atZone(java.time.ZoneId.of(it.timezone))
                        local.toLocalDate().plusDays(1).atStartOfDay(local.zone).toInstant().toEpochMilli() - millis
                    }.getOrNull()
                }
                delay((wait ?: 30_000L).coerceIn(1L,30_000L))
            }
        }
        return combine(days.observe(id), days.observePending(id), db.pendingSessionDao().observeByProfile(id),
            combine(prefsStore.lookOkFlow, prefsStore.withdrawnFlow, days.observeTickets(id)) { a, b, t -> Triple(a, b, t) },
            combine(tick, entryHints) { _, hints -> hints[id] }) { _,pending,_,_,hint ->
            var entry: EntryGuidance? = null
            var queued = 0
            try {
                stateLock.withLock {
                    val login = tokenStore.loadCredentials() ?: error(REFRESH_DAY)
                    if (hint != null && entryHints.value[id] === hint && !tokenStore.needsVerification() &&
                        hint.forProfile(login, id, android.os.SystemClock.elapsedRealtime()) != null) {
                        // 没有可练的当天缓存时仍能补传，只显示本次身份及授权下的已发生记录。
                        val owner = login.owner(id)
                        queued = pending.count { it.offline && it.owner == owner }
                        entry = hint
                    }
                    try {
                        DayScreen(checkedDay(id, login), "", entry)
                    } catch (e: DayUnavailable) {
                        // 旧规则不能开练，但同一授权下已发生的记录仍可同步。
                        if (e.message == REFRESH_TEEN) {
                            val owner = login.owner(id)
                            queued = pending.count { it.offline && it.owner == owner }
                        }
                        throw e
                    }
                }
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) {
                DayScreen(problem = (e as? DayUnavailable)?.message ?: REFRESH_DAY, entry = entry, pendingDayCount = queued)
            }
        }.distinctUntilChanged()
    }

    /** 调课和单次跳过不写训练事实。只按刚同步的原安排 ID 请求，不能猜配另一时段。 */
    suspend fun activityAction(view: DayView, slot: Assignment, action: String): DayView {
        val id = view.profileId
        val login = tokenStore.loadCredentials() ?: error(VERIFY_IDENTITY)
        check(login.owner(id) == view.cache.owner && currentAccess(login, id) != null) { VERIFY_IDENTITY }
        val report = flushPendingSessions()
        check(!report.authLost && !report.clockSkewBlocked) { REFRESH_DAY }
        val current = stateLock.withLock {
            val latest = checkedDay(id, login)
            check(latest.identity == view.identity && latest.state.calendar?.pilot == true &&
                !latest.state.calendar.pendingChange && latest.state.pendingActivityStart == null &&
                latest.state.appointments.any { it == slot && !it.completed } &&
                (slot.elective == null || action != "handoff" && latest.ownsFridayRecovery(slot)) &&
                (action != "start" || latest.recoveryLesson(slot.id) != null) &&
                (action != "handoff" || !latest.state.cannotStart && latest.state.starts.isEmpty() &&
                    latest.state.pendingIds.isEmpty() && latest.state.recoveries.isEmpty() &&
                    latest.state.allowedVariants?.isEmpty() != true)) { "本次安排或状态有变，请刷新后核对。" }
            check(latest.queued == 0 && days.ticket(id, view.cache.owner) == null &&
                db.pendingSessionDao().listAll().none { it.profileId == id }) { "原设备还有记录待同步，请先联网同步。" }
            // 收到开始回执前进程也可能退出。只存时段编号，不能混入本机合并的记录和回答。
            if (action == "start" && slot.activityState == null) {
                val base = dayJson.decodeFromString<DayState>(latest.cache.state)
                val waiting = base.copy(calendar = checkNotNull(base.calendar).copy(pendingStartId = slot.id))
                order(id).invalidate()
                days.store(latest.cache.copy(state = dayJson.encodeToString(DayState.serializer(), waiting)))
                sendingStarts[id to latest.cache.owner] = slot.id
            }
            latest
        }
        val receipt = try {
            profileCall(login, id) {
                api.activityAction(login.serverUrl, login.token, id, login.grants.getValue(id),
                    current.date, current.cache.version, slot.id, action)
            }
        } finally {
            if (action == "start" && slot.activityState == null) withContext(NonCancellable) {
                stateLock.withLock { sendingStarts.remove(id to current.cache.owner, slot.id) }
            }
        }
        return stateLock.withLock {
            check(currentAccess(login, id) != null && receipt.ok && ledger.ack(id, view.cache.owner, receipt)) { REFRESH_DAY }
            val after = checkedDay(id, login)
            check(after.identity == current.identity && after.queued == 0 &&
                after.cache.version == receipt.profileVersion && after.state.appointments.any {
                    it.id == slot.id && it.elective == slot.elective && when (action) {
                        "skip" -> it.activityState == "skipped"
                        "start" -> it.activityState == "started" && after.recoveryLesson(it.id) != null
                        else -> !after.state.cannotStart && !it.completed && it.activityState == null &&
                            (it.kind == "formal" || after.state.training == null)
                    }
                }) { REFRESH_DAY }
            if (action == "handoff") {
                // 保存服务器快照上的标记，不把本机合并的事件或逐题答案写回服务器状态。
                val base = dayJson.decodeFromString<DayState>(after.cache.state)
                val waiting = base.copy(calendar = checkNotNull(base.calendar).copy(pendingChange = true))
                order(id).invalidate()
                days.store(after.cache.copy(state = dayJson.encodeToString(DayState.serializer(), waiting)))
            }
            after
        }
    }

    /** 命中即写队列，不能等网络。队列本身就是本机锁的一部分。 */
    suspend fun recordDay(view: DayView, event: DayEvent) = stateLock.withLock {
        require(event.courseRecordId == null)
        val creds = tokenStore.loadCredentials() ?: error(REFRESH_DAY)
        val now = checkedDay(view.profileId, creds)
        check(now.identity == view.identity && event.date == now.date) { "日期或规则有变化，请重新核对" }
        if (!event.checkedIds.isNullOrEmpty() && now.spec.age == "a13")
            check(event.teenSafetyChecked == true) { "请按新版练前问题逐项核对" }
        if (!event.symptoms.any && event.relaxIds?.any(now.state::reservedForFridayRecovery) == true)
            error("今天已安排恢复选修，不能再另记拉伸或慢骑。请刷新并核对原时段。")
        if (event.guide != null || event.recoveryAssignmentId != null) {
            check(now.state.pendingActivityStart == null) { "请先联网刷新，核对这次独立活动是否已开始。" }
            check(view.state == now.state) { "当天安排或限制已变，请重新核对" }
            now.verifyPhase(event, db.courseDao().listByProfile(view.profileId))
        }
        val activityStop = event.schema == ACTIVITY_FORMAT && event.symptoms.any
        val accepted = runCatching { dayRules.check(now.state, event) }
        db.withTransaction {
            suspend fun store(e: DayEvent) = days.add(PendingDay(e.id, view.profileId, creds.owner(view.profileId), e.wire().toString(), System.currentTimeMillis(), true))
            if (accepted.isSuccess) store(event)
            // 即使活动与刚收到的锁冲突，仍让不适独立进入安全判断。
            if (activityStop && accepted.isFailure) store(DayEvent(now.date, event.symptoms, decision = "今天不练"))
        }
        if (activityStop && accepted.isFailure) throw SportSafetySaved(event)
        accepted.getOrThrow()
    }

    /** 仅补存原设备尚未写入的跨日不适。普通当天记录仍须通过 recordDay 的当日检查。 */
    internal suspend fun recordHeldGuideStop(view: DayView, stop: GuideStop, stillHeld: () -> Boolean) = stateLock.withLock {
        val creds = tokenStore.loadCredentials() ?: error(REFRESH_DAY)
        val now = checkedDay(view.profileId, creds)
        val event = stop.event
        check(now.identity == view.identity && stop.profileId == now.profileId && stop.owner == creds.owner(now.profileId)) { REFRESH_DAY }
        check(stop.dateVerified && event.date == stop.original.date && event.date < now.date) { "请核对原档日期并联网刷新" }
        dayRules.check(stop.original, event)
        val row = PendingDay(event.id, stop.profileId, stop.owner, event.wire().toString(), stop.capturedAt, true)
        db.withTransaction {
            val existing = days.list(stop.owner).firstOrNull { it.id == event.id }
            check(stillHeld() && (existing == null || existing == row)) { REFRESH_DAY }
            if (existing == null) days.add(row)
        }
    }

    /** 与引导中的停练相同，只补存原登录下暂存且能验证点击日期的不适。不能用来补练、解除限制或关闭待补答。 */
    internal suspend fun recordHeldSafety(view: DayView, held: PendingSafetyReport, stillHeld: () -> Boolean) = stateLock.withLock {
        val creds = tokenStore.loadCredentials() ?: error(REFRESH_DAY)
        val now = checkedDay(view.profileId, creds)
        val original = held.original
        check(now.identity == view.identity && original.profileId == now.profileId &&
            original.cache.owner == creds.owner(now.profileId) && stillHeld()) { REFRESH_DAY }
        check(held.verified && original.date <= now.date) { "请核对原档日期并联网刷新" }
        val event = held.resolve(dayRules)
        val accepted = runCatching { dayRules.check(original.state, event) }
        // 和同日记运动保持一致。运动不能记入时仍保留不适。
        val report = if (event.schema == ACTIVITY_FORMAT && event.symptoms.any && accepted.isFailure)
            DayEvent(event.date, event.symptoms, id = event.id, decision = "今天不练")
        else { accepted.getOrThrow(); event }
        val row = PendingDay(report.id, original.profileId, original.cache.owner, report.wire().toString(), held.capturedAt, true)
        db.withTransaction {
            val existing = days.list(row.owner).firstOrNull { it.id == row.id }
            check(stillHeld() && (existing == null || existing == row)) { REFRESH_DAY }
            if (existing == null) days.add(row)
        }
        if (report !== event) throw SportSafetySaved(event)
    }

    internal suspend fun persistWorkoutSymptoms() = withContext(Dispatchers.IO) {
        stateLock.withLock { symptomInbox.transfer(days, checkpointStore) }
    }

    // 读队列与检查交接标记要共用出队时的锁，避免恰逢回执落地两边都漏掉。
    internal suspend fun savedWorkout(id: String, owner: String, start: String): Boolean = withContext(Dispatchers.IO) {
        stateLock.withLock { savedWorkoutLocked(id, owner, start) }
    }

    private suspend fun savedWorkoutLocked(id: String, owner: String, start: String): Boolean {
        if (start.isBlank() || owner.isBlank() || id.isBlank()) return false
        return db.pendingSessionDao().listAll().any { it.profileId == id && it.owner == owner && it.startEventId == start } ||
            checkpointStore.load()?.let {
                it.progress.sessionQueued && it.record.startEventId == start && it.record.profileId == id && it.record.originalOwner == owner
            } == true
    }

    /** 资料页、深链和“接着练”都须带本次的自查。服务端拒绝后不可回落离线。 */
    suspend fun startChecked(
        course: CachedCourseEntity,
        answers: DayAnswers,
        stillSelected: suspend () -> Boolean = { true },
        start: (String) -> Unit,
    ) = syncLock.withLock {
        val creds = tokenStore.loadCredentials() ?: error(REFRESH_DAY)
        val id = course.profileId
        val owner = creds.owner(id)
        val event = stateLock.withLock {
            val now = checkedDay(id, creds)
            val rows = db.courseDao().listByProfile(id)
            val previous = days.ticket(id, owner)?.takeIf { it.owner == owner }?.let { dayJson.decodeFromString<DayEvent>(it.event) }
            val ticket = previous?.takeIf { it.date == now.date && it.courseRecordId == course.courseRecordId }
            val checkView = if (ticket == null) now else now.copy(state = now.state.copy(starts = now.state.starts.filterNot { it.id == ticket.id }))
            val envelope = checkEnvelope(course, rows, now.spec)
            val candidate = dayRules.openEvent(checkView, course, envelope, answers)
            answers.checkSite(envelope, now)
            if (ticket != null) {
                ticket.retryStart(candidate, now.state.closedStartIds)
            } else {
                val body = candidate.wire().toString()
                db.withTransaction {
                    // 仅清理从未开始、也未被服务端确认的旧预约；已发生的离线记录永不在这里删除。
                    if (previous != null && days.list(owner).any { it.id == previous.id && !it.offline }) days.remove(previous.id)
                    days.reserve(StartTicket(id, owner, body))
                    days.add(PendingDay(candidate.id, id, owner, body, System.currentTimeMillis(), false))
                    // 规则计算和入队都可能挂起。此时已改答就一并撤销这次本地预约。
                    answers.checkSite(envelope, now)
                }
                candidate
            }
        }
        // 取回执失败、进程退出后沿用同号。若上次已收到回执但尚未启动，再取一次当前限制。
        if (days.list(owner).none { it.id == event.id }) {
            try { refreshTodayForProfile(id) }
            catch (e: Exception) { if (!e.unreachable()) throw e }
        }
        val report = flush(null, event.id)
        check(!report.authLost) { "请重新登录" }
        stateLock.withLock {
            val pending = days.list(owner).firstOrNull { it.id == event.id }
            check(pending == null || pending.offline) { report.lastError ?: "先同步待传记录，再开练" }
            val view = checkedDay(id, creds)
            check(view.identity == answers.identity && view.canPlay(course, event.id)) { "今天的限制已变化，请刷新核对" }
            val envelope = checkEnvelope(course, db.courseDao().listByProfile(id), view.spec)
            val ticket = days.ticket(id, owner)
            check(ticket != null && ticket.owner == owner && ticket.event == event.wire().toString()) { "请重新核对今天的安排" }
            val changed = "页面或档案已切换，请回到原档案重新核对"
            check(stillSelected()) { changed }
            answers.checkSite(envelope, view)
            // 删除预约也会挂起。只在确定还没交给播放器时恢复原编号，重试仍走全部核对。
            try {
                days.cancel(id, owner)
                check(stillSelected()) { changed }
                answers.checkSite(envelope, view)
            } catch (e: Exception) {
                withContext(NonCancellable) { days.reserve(ticket) }
                throw e
            }
            start(event.id)
        }
    }

    /** 前台播放服务在开播、恢复和限制更新时复核，包含通知栏上的恢复入口。 */
    suspend fun stillPlayable(id: String, courseId: String, hash: String, startId: String, gear: List<String> = emptyList()): Boolean = stateLock.withLock {
        val creds = tokenStore.loadCredentials() ?: return@withLock false
        val c = db.courseDao().getByRecordId(courseId) ?: return@withLock false
        if (c.profileId != id || c.status != "active" || c.snapshotHash != hash) return@withLock false
        val view = checkedDay(id, creds)
        if (c.variant == "hot" && runCatching { checkEnvelope(c, listOf(c), view.spec) }.isFailure) return@withLock false
        view.canPlay(c, startId) && (c.variant !in gymSwaps || view.currentGymChecks(c, db.courseDao().listByProfile(id), gear))
    }

    /** 在手机上确认一条；记下这台手机看过这一版。 */
    suspend fun confirmConsent(
        profileId: String, kind: String, seenVersion: String, scope: String = "训练",
        expected: AuthCredentials? = tokenStore.loadCredentials(),
    ): MobileConsentResponse {
        // 页面看过的版本只属于当时的身份。profileCall 发送前和 acceptResponse 写入前各核一次。
        val creds = checkNotNull(expected) { "请重新登录" }
        val request = begin(profileId)
        val res = try {
            profileCall(creds, profileId) { api.confirmConsent(creds.serverUrl, creds.token, profileId, kind, seenVersion, scope) }
        } catch (e: ApiHttpException) {
            noticeRejected(creds, profileId, request, e, currentTraining = scope == "训练")
            throw e
        }
        return stateLock.withLock {
            val matches = res.status.profileId == profileId
            check(acceptResponse(creds, profileId, request, matches && res.status.withdrawRequestedAt != null)) {
                "档案状态已变，请刷新"
            }
            if (!matches) {
                check(request.current()) { "档案状态已变，请刷新" }
                throw UnverifiedConsent()
            }
            if (res.status.withdrawRequestedAt != null) {
                check(request.acceptWithdrawal()) { "档案状态已变，请刷新" }
                stopForWithdrawal(profileId, ConsentLogic.trainingOnly(res.status))
            } else {
                check(request.current()) { "档案状态已变，请刷新" }
                if (!res.status.hasConfirmedSelf(kind, seenVersion, scope)) {
                    // 未能核实本人签署也可能同时明确报告其他必需角色仍缺健康确认，只能收紧。
                    rememberCollection(profileId, res.status.collectionHold(""), canRelease = false)
                    if (scope == "训练") {
                        request.invalidateOthers()
                        days.block(profileId, REFRESH_DAY)
                        prefsStore.setLookOk(profileId, false)
                    }
                    throw UnverifiedConsent()
                }
                if (scope == "训练" && kind == "风险告知") prefsStore.markNoticeSeen(ConsentLogic.seenKey(profileId, seenVersion), allowStart = false)
                applyConsents(profileId, res, request, menuOnly = scope == "菜单")
            }
            res
        }
    }

    /** 独立成年人：只在本机记"看过了"。 */
    suspend fun markSeen(profileId: String, version: String, expected: AuthCredentials? = tokenStore.loadCredentials()) = stateLock.withLock {
        check(expected != null && currentAccess(expected, profileId) != null) { VERIFY_IDENTITY }
        val current = _consents.value[profileId]
        check(profileId !in prefsStore.withdrawnFlow.first() && current?.required == null &&
            (current?.firstLook == null || current.firstLook.step.version == version)) { "档案状态已变，请刷新" }
        prefsStore.markNoticeSeen(ConsentLogic.seenKey(profileId, version))
        setConsent(profileId) { it.copy(firstLook = null) }
    }

    private fun MobileConsentResponse.verifiedWithdrawalState(id: String): Boolean {
        if (status.profileId != id) return false
        val at = status.withdrawRequestedAt
        if (at != null) return blocked && runCatching { Instant.parse(at) }.isSuccess
        // 解除本机待核必须是同档完整的训练确认，不能只凭没返回撤回时间。
        val roles = when (status.age) {
            "a13" -> setOf("本人", "监护人")
            "a18", "a40", "a65" -> setOf("本人")
            else -> return false
        }
        val items = status.items.filter { it.scope == "训练" }
        return items.size == roles.size * 2 && roles.all { role ->
            listOf("健康信息","风险告知").all { kind ->
                val i = items.singleOrNull { it.by == role && it.kind == kind }
                i != null && i.status in setOf("齐","过期","缺") && (blocked ||
                    i.status == "齐" || i.kind == "健康信息" && i.status == "过期" && !i.needsHealthUpdate)
            }
        }
    }

    /** 先补传，未传完时返回待核对的记录。中途增加的记录不能按上次确认删除。 */
    suspend fun withdraw(
        profileId: String, confirmed: PendingWithdrawal? = null, known: ConsentStatusDto? = null,
        expected: AuthCredentials? = tokenStore.loadCredentials(),
        stillSelected: () -> Boolean = { true },
    ): PendingWithdrawal? {
        val creds = checkNotNull(expected) { "请重新登录" }
        check(currentAccess(creds, profileId) != null) { VERIFY_IDENTITY }
        val owner = creds.owner(profileId)
        check(!prefsStore.withdrawalPending(profileId, owner)) { VERIFY_WITHDRAWAL }
        check(confirmed == null || confirmed.matches(creds, profileId)) { VERIFY_IDENTITY }
        if (flushPendingSessions().authLost) throw ApiHttpException(401, "SESSION_INVALID", "登录已失效，请重新登录")
        val remaining = stateLock.withLock {
            check(currentAccess(creds, profileId) != null && stillSelected()) { VERIFY_IDENTITY }
            if (profileId in prefsStore.withdrawnFlow.first()) return null
            val sessions = db.pendingSessionDao().listAll().filter { it.profileId == profileId && it.owner == owner }
            val events = days.list(owner).filter { it.profileId == profileId }
            PendingWithdrawal(creds, profileId, sessions.map { it.idempotencyKey }.toSet(), events.map { it.id }.toSet())
        }
        if (remaining.count > 0 && (confirmed == null || !confirmed.sessions.containsAll(remaining.sessions) ||
                !confirmed.events.containsAll(remaining.events))) return remaining
        val key = profileId to owner
        val request = stateLock.withLock {
            check(currentAccess(creds, profileId) != null && stillSelected()) { VERIFY_IDENTITY }
            check(key !in withdrawing && !prefsStore.withdrawalPending(profileId, owner)) { VERIFY_WITHDRAWAL }
            if (profileId in prefsStore.withdrawnFlow.first()) return null
            // 先持久停用本机旧课，再发一次请求。断电、超时、切账号都不能丢掉原件。
            prefsStore.setWithdrawalPending(profileId, owner, true)
            order(profileId).invalidate()
            days.block(profileId, REFRESH_DAY)
            recentReceipts.update { rows -> rows.filterNot { it.profileId == profileId } }
            setConsent(profileId) { ProfileConsent(required = ConsentStatusDto(profileId)) }
            voices.drop(creds, profileId)
            db.courseDao().deleteAllActiveForProfile(profileId)
            check(stillSelected()) { VERIFY_WITHDRAWAL }
            withdrawing.add(key)
            order(profileId).begin()
        }
        try {
            val at = try {
                profileCall(creds, profileId) { api.withdraw(creds.serverUrl, creds.token, profileId) }
            } catch (cancel: CancellationException) { throw cancel }
            catch (error: Exception) {
                if (currentAccess(creds, profileId) == null) throw error
                // 旧服务、代理错误、受理后断网均只回读一次。不能据其他设备的撤回清掉原件。
                val read = try {
                    profileCall(creds, profileId, readsProfile = true) {
                        api.fetchConsents(creds.serverUrl, creds.token, profileId, checkingWithdrawal = true)
                    }
                } catch (cancel: CancellationException) { throw cancel }
                catch (_: Exception) { null }
                if (read == null || !read.verifiedWithdrawalState(profileId) || read.status.withdrawRequestedAt == null)
                    error(VERIFY_WITHDRAWAL)
                stateLock.withLock {
                    check(acceptResponse(creds, profileId, request, true) && request.acceptWithdrawal()) { VERIFY_IDENTITY }
                    stopForWithdrawal(profileId, ConsentLogic.trainingOnly(read.status), request)
                }
                return null
            }
            stateLock.withLock {
                check(acceptResponse(creds, profileId, request, withdrawn = true) && request.acceptWithdrawal()) { VERIFY_IDENTITY }
                val s = known?.takeIf { it.profileId == profileId }?.let(ConsentLogic::trainingOnly)
                stopForWithdrawal(profileId, s?.copy(withdrawRequestedAt = at, notices = emptyList(),
                    items = s.items.map { i -> i.copy(status = "缺") }), request)
                if (confirmed != null && remaining.count > 0) db.withTransaction {
                    // 没有匹配回执、同档原授权和二次确认中的原编号，任何一项都不能清理。
                    db.pendingSessionDao().listAll().filter { it.profileId == profileId && it.owner == owner &&
                        it.idempotencyKey in remaining.sessions }.forEach { db.pendingSessionDao().deleteByKey(it.idempotencyKey) }
                    days.list(owner).filter { it.profileId == profileId && it.id in remaining.events }.forEach { days.remove(it.id) }
                }
                if (owner !in days.pendingOwners(profileId)) prefsStore.setWithdrawalPending(profileId, owner, false)
            }
        } finally {
            withContext(NonCancellable) { stateLock.withLock {
                withdrawing.remove(key)
                if (currentAccess(creds, profileId) != null) order(profileId).invalidate()
            } }
        }
        // 只补充新的撤回后告知。断网或迟到的撤回前页面不能凭这个自动查询解除本机锁。
        runCatching {
            val fresh = profileCall(creds, profileId, readsProfile = true) {
                api.fetchConsents(creds.serverUrl, creds.token, profileId, checkingWithdrawal = true)
            }
            if (fresh.verifiedWithdrawalState(profileId) && fresh.status.withdrawRequestedAt != null) stateLock.withLock {
                if (currentAccess(creds, profileId) != null && request.acceptWithdrawal() && profileId in prefsStore.withdrawnFlow.first())
                    setConsent(profileId) { ProfileConsent(required = ConsentLogic.trainingOnly(fresh.status)) }
            }
        }
        return null
    }

    /** 今天和同步共用。先撤掉不再有效的课，不能等后续联网、预计算结束才阻止开练。 */
    private suspend fun retainActive(id: String, keep: Set<String>) {
        voices.retain(tokenStore.loadCredentials(), id, keep)
        if (keep.isEmpty()) db.courseDao().deleteAllActiveForProfile(id)
        else db.courseDao().pruneMissingActive(id, keep.toList())
    }

    /** 只在今天页或跟练服务运行时检查。有更新再取全量，不能用迟到的摘要覆写状态。 */
    suspend fun watchCalendar(id: String) {
        while (true) {
            delay(15_000)
            if (!checkCalendar(id)) return
        }
    }

    internal suspend fun checkCalendar(id: String): Boolean {
        val creds = tokenStore.loadCredentials() ?: return false
        val grant = creds.grants[id] ?: return false
        val cache = days.cache(id)?.takeIf { it.owner == creds.ownerOrNull(id) && it.blocked == null } ?: return false
        val base = runCatching { dayJson.decodeFromString<DayState>(cache.state) }.getOrNull() ?: return false
        val calendar = base.calendar ?: return false
        if (calendar.pendingChange) return false
        var changed = false
        try {
            val latest = profileCall(creds, id, readsProfile = true) {
                api.calendarVersion(creds.serverUrl, creds.token, id, grant)
            }
            if (currentAccess(creds, id) == null) return false
            offline(id, false)
            changed = latest.version != cache.version || latest.templateHash != calendar.templateHash
            // 回执可能先更新周历版本，今日响应也可能在预计算或写入正文前中断。
            val incomplete = calendar.awaitingWeek || calendar.missingRows(db.courseDao().listByProfile(id))
            // 换日或预排开窗不会增加档案版本。仅重取时间提示失败，不作废仍有效的离线安排。
            val windowChanged = latest.date != null && (base.date != latest.date ||
                calendar.unverifiedStart || calendar.nextStart != latest.nextStart)
            if ((changed || incomplete || windowChanged) && days.cache(id) == cache) refreshTodayForProfile(id, creds)
            else stateLock.withLock {
                if (currentAccess(creds, id) != null) voices.request(this@YangXiaRepository, creds, id)
            }
            return true
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (currentAccess(creds, id) == null) return false
            if (!changed && e.unreachable()) {
                stateLock.withLock { if (_review.value?.id == id && days.cache(id) == cache) clearReview() }
                offline(id, true)
                return true
            }
            // 已知有变更但没拿到详情，或服务端明确拒绝，不能沿用旧许可。
            stateLock.withLock {
                if (currentAccess(creds, id) != null && days.cache(id) == cache) days.block(id, REFRESH_DAY)
            }
            return false
        }
    }

    suspend fun refreshTodayForProfile(profileId: String, expected: AuthCredentials? = tokenStore.loadCredentials(),
        feedback: TodayRefresh? = null) {
        val creds = expected ?: return
        check(currentAccess(creds, profileId) != null) { VERIFY_IDENTITY }
        if (prefsStore.withdrawalPending(profileId, creds.owner(profileId))) {
            // “今天”本身不一定返回完整告知，不能根据空课程或缺字段判断撤回是否发生。
            val confirmed = fetchConsents(profileId, false, begin(profileId), creds) ?: error(VERIFY_WITHDRAWAL)
            if (confirmed.status.withdrawRequestedAt != null) return
            // 仅向本次调用交回已核实的原档、原授权。后续取课可单独失败，补传还可能收到新的撤回。
            feedback?.notWithdrawn = profileId to creds.owner(profileId)
        }
        val beforeRead = stateLock.withLock { playbackWrites[profileId] }
        val request = begin(profileId, today = true)
        val concurrentStart = stateLock.withLock { sendingStarts[profileId to creds.owner(profileId)] }
        val startedAt = android.os.SystemClock.elapsedRealtime()
        val today = try {
            profileCall(creds, profileId, readsProfile = true) { api.fetchToday(creds.serverUrl, creds.token, profileId) }.also { if (currentAccess(creds, profileId) != null) offline(profileId, false) }
        } catch (e: Exception) {
            feedback?.courseFailure = e
            if (e.unreachable() && currentAccess(creds, profileId) != null) offline(profileId, true)
            if (e !is CancellationException && !e.unreachable()) stateLock.withLock {
                val withdrawn = (e as? ApiHttpException)?.code == "CONSENT_WITHDRAWN"
                if (acceptResponse(creds, profileId, request, withdrawn)) {
                    request.invalidateOthers()
                    days.block(profileId, if ((e as? ApiHttpException)?.code == "READINESS_UNAVAILABLE") REFRESH_TEEN else REFRESH_DAY)
                    if (withdrawn && request.acceptWithdrawal()) stopForWithdrawal(profileId)
                }
            }
            throw e
        }
        val nowIso = Instant.now().toString()
        val prof = today.profile
        val resolvedPid = prof.id
        if (prof.grantId != creds.grants[profileId]) {
            stateLock.withLock { dropGrant(creds, profileId) }
            error(VERIFY_IDENTITY)
        }
        val collection = today.consentRequired ?: today.consentSuggested
        if (resolvedPid != profileId || collection != null && collection.profileId != profileId) {
            stateLock.withLock {
                if (currentAccess(creds, profileId) != null) days.block(profileId, REFRESH_DAY)
            }
            error("取到的课程或确认不属于当前档案，请刷新")
        }
        // 健康确认恢复后风险告知可能还缺。旧撤回锁只能由同档完整确认解除，不能靠今天的缺项推断。
        var verifyRecovery = false
        stateLock.withLock {
            if (!acceptResponse(creds, profileId, request, today.consentRequired?.withdrawRequestedAt != null)) return
            if (today.consentRequired?.withdrawRequestedAt != null) {
                if (!request.acceptWithdrawal()) return
                stopForWithdrawal(profileId, today.consentRequired, request)
            }
            if (!request.acceptToday()) return
            verifyRecovery = collection?.withdrawRequestedAt == null && profileId in prefsStore.withdrawnFlow.first()
            if (collection?.withdrawRequestedAt == null && !verifyRecovery) {
                rememberCollection(profileId, collection?.collectionHold(prof.age), canRelease = true)
            }
            val stored = ledger.today(profileId, creds.owner(profileId), today, request.canRebase(),
                feedback?.let { result -> { cache -> result.verifiedDay = cache } }, concurrentStart)
            if (stored) request.rebase()
            val keep = request.acceptCourses(prof.version, today.activeCourses.map { it.id }.toSet()) ?: return
            val hint = EntryGuidance.from(today, creds, profileId, startedAt)
            entryHints.update { if (hint == null) it - profileId else it + (profileId to hint) }
            // 先把已知作废的行转成历史，保留本机原来的课名和内容。
            if (today.invalidatedCourses.isNotEmpty()) {
                db.courseDao().markInvalidated(today.invalidatedCourses.map { it.id }, "课程已作废", nowIso)
            }
            retainActive(profileId, keep)
            if (today.consentRequired?.withdrawRequestedAt == null && (today.consentRequired != null || !today.supported)) {
                request.invalidateOthers()
                prefsStore.setLookOk(resolvedPid, false)
                voices.drop(creds, profileId)
                db.courseDao().deleteAllActiveForProfile(profileId)
                if (!verifyRecovery) setConsent(resolvedPid) { ProfileConsent(today.consentRequired, today.consentSuggested, null) }
            }
        }
        if (verifyRecovery || today.consentRequired == null && today.supported) {
            // 今天与确认之间也可能发生撤回。取不到确认时保留原来的限制。
            val read = runCatching { fetchConsents(resolvedPid, false, request, creds) }
            if (verifyRecovery && read.getOrNull() == null) {
                stateLock.withLock {
                    if (request.current() && currentAccess(creds, resolvedPid) != null &&
                        resolvedPid in prefsStore.withdrawnFlow.first()) {
                        // 旧恢复按钮可能已失效。先重读，不能借旧正文重复办理。
                        setConsent(resolvedPid) { old ->
                            old.copy(required = old.required?.copy(notices = emptyList()))
                        }
                    }
                }
                val failure = read.exceptionOrNull()
                if (failure is CancellationException || failure is CredentialException ||
                    failure is ApiHttpException && (failure.isAuthLost || failure.isUpgradeRequired)) throw failure
                error(VERIFY_WITHDRAWAL)
            }
        }
        val conflictMsg = prof.conflict?.get("message")?.jsonPrimitive?.content
            ?: if (prof.hasConflict) REVIEW_CONFLICT else null

        val cachedProfile = CachedProfileEntity(
            profileId = resolvedPid,
            code = prof.code,
            age = prof.age,
            product = prof.product,
            supportedForWorkout = today.supported && prof.age != "a06",
            hasConflict = prof.hasConflict,
            conflictMessage = conflictMsg,
            playbackJson = today.playback?.toString(),
            updatedAt = nowIso,
            trainingSegment = prof.training?.segment,
            trainingWeek = prof.training?.week,
            trainingAttempt = prof.training?.attempt,
            trainingAfterMax = prof.training?.afterMax ?: false,
        )
        stateLock.withLock {
            if (!request.current() || currentAccess(creds, profileId) == null) return
            val current = db.profileDao().getById(profileId)
            val updated = if (playbackWrites[profileId] !== beforeRead && current != null)
                cachedProfile.copy(playbackJson = current.playbackJson) else cachedProfile
            db.profileDao().upsert(updated)
        }

        val prefs = prefsStore.prefsFlow.first()
        val neededHashes = mutableMapOf<String, MutableSet<String>>()
        val activeEntities = today.activeCourses.mapNotNull { c ->
            // 直接保留服务端原始 JSON 信封存入 Room，确保 course.coaching.floor / restBetweenRounds / source.* 零丢失
            val rawEnvelopeJson = c.envelope.toString()
            val envDto = json.decodeFromJsonElement(DeliveryEnvelopeDto.serializer(), c.envelope)
            envDto.motionHashes.forEach { (id, hash) -> neededHashes.getOrPut(id) { mutableSetOf() }.add(hash) }
            val prePlanJson = if (prefs.useServerPrecomputed) {
                try {
                    profileCall(creds, profileId) { api.fetchCoursePrecomputedPlan(creds.serverUrl, creds.token, c.id) }
                        ?.let { json.encodeToString(PlayerPlanResultDto.serializer(), it) }
                } catch (e: ApiHttpException) {
                    when (e.code) {
                        "CONSENT_WITHDRAWN" -> {
                            stateLock.withLock {
                                if (acceptResponse(creds, profileId, request, withdrawn = true) && request.acceptWithdrawal()) stopForWithdrawal(profileId)
                            }
                            return
                        }
                        "CONSENT_REQUIRED" -> {
                            stateLock.withLock {
                                if (!request.current() || !acceptResponse(creds, profileId, request)) return
                                request.invalidateOthers()
                                prefsStore.setLookOk(profileId, false)
                                voices.drop(creds, profileId)
                                db.courseDao().deleteAllActiveForProfile(profileId)
                            }
                            throw e
                        }
                        "READINESS_UNAVAILABLE", "UPGRADE_REQUIRED", "COURSE_NOT_STARTED" -> {
                            // 取完今天后，规则可能已变化。明确拒绝适用于整档，不能退回本机计算或写回前几节课。
                            val blocked = withContext(NonCancellable) {
                                stateLock.withLock {
                                    if (!request.current() || !acceptResponse(creds, profileId, request)) return@withLock false
                                    request.invalidateOthers()
                                    days.block(profileId, if (e.code == "READINESS_UNAVAILABLE") REFRESH_TEEN else REFRESH_DAY)
                                    true
                                }
                            }
                            if (!blocked) return
                            throw e
                        }
                        "COURSE_INVALIDATED" -> {
                            // 立即撤销旧缓存并阻止已经算完的同批版本写回。后续请求可能断网或取消。
                            val sameLogin = withContext(NonCancellable) {
                                stateLock.withLock {
                                    if (!acceptResponse(creds, profileId, request)) return@withLock false
                                    val ids = today.activeCourses.filter(c::samePublication).map { it.id }
                                    request.invalidateCourses(ids.toSet())
                                    voices.retain(creds, profileId, today.activeCourses.map { it.id }.toSet() - ids.toSet())
                                    db.courseDao().markInvalidated(ids, e.message, nowIso)
                                    true
                                }
                            }
                            if (!sameLogin) return
                            return@mapNotNull null
                        }
                        else -> null
                    }
                } catch (_: IOException) { null }
            } else {
                db.courseDao().getByRecordId(c.id)?.precomputedPlanJson
            }
            CachedCourseEntity(
                courseRecordId = c.id,
                profileId = resolvedPid,
                courseId = c.courseId.ifBlank { envDto.course.id },
                courseName = envDto.course.name,
                segment = c.segment.takeIf { it > 0 } ?: (envDto.course.source.segment ?: 1),
                week = c.week.takeIf { it > 0 } ?: envDto.course.source.week,
                day = c.day.ifBlank { envDto.course.source.day.orEmpty() },
                half = c.half || (envDto.course.source.half == true),
                snapshotHash = c.snapshotHash.ifBlank { envDto.snapshotHash },
                envelopeJson = rawEnvelopeJson,
                precomputedPlanJson = prePlanJson,
                status = "active",
                invalidatedReason = null,
                updatedAt = c.updatedAt.ifBlank { nowIso },
                batchId = c.batchId,
                variant = c.variant,
                part = c.part.coerceAtLeast(1),
                parts = c.parts.coerceAtLeast(1),
            )
        }

        val invalidatedEntities = today.invalidatedCourses.map { ic ->
            val existing = db.courseDao().getByRecordId(ic.id)
            CachedCourseEntity(
                courseRecordId = ic.id,
                profileId = resolvedPid,
                courseId = ic.courseId,
                // 作废课不再下发信封。无原快照时只取服务端按原课核实的名称，不能套用当前档案。
                courseName = existing?.takeIf { it.envelopeJson.isNotBlank() }?.courseName
                    ?: ic.displayTitle ?: existing?.courseName.orEmpty(),
                segment = ic.segment,
                week = ic.week,
                day = ic.day,
                half = ic.half,
                snapshotHash = existing?.snapshotHash ?: "",
                envelopeJson = existing?.envelopeJson ?: "",
                precomputedPlanJson = null,
                status = "invalidated",
                invalidatedReason = ic.invalidatedReason ?: "规则或模板已变更，此课已作废",
                updatedAt = ic.updatedAt.ifBlank { nowIso },
                part = ic.part,
                parts = ic.parts,
                variant = existing?.variant.orEmpty(),
            )
        }
        stateLock.withLock {
            if (currentAccess(creds, profileId) == null) return
            if (!request.current()) return
            val allowed = _consents.value[profileId]?.required == null && profileId !in prefsStore.withdrawnFlow.first()
            val active = if (allowed) activeEntities.filter { request.stillActive(it.courseRecordId) } else emptyList()
            // 在逐节取预计算的过程中，设置页可能已经收到新的偏好回执。
            val rows = if (playbackWrites[profileId] === beforeRead) active else active.map { it.copy(precomputedPlanJson = null) }
            db.courseDao().upsertAll(rows + invalidatedEntities)
            if (allowed && active.isNotEmpty()) voices.request(this@YangXiaRepository, creds, profileId, replace = true)
            else if (allowed && db.profileDao().getById(profileId)?.age in setOf("a18", "a40"))
                voices.online.request(this@YangXiaRepository, creds, profileId, replace = true)
        }

        if (neededHashes.isNotEmpty()) {
            // 旧课和新课可能使用相同图号。损坏缓存不能再作为“已有”回给服务。
            val localHashes = db.motionDao().getByIds(neededHashes.keys.toList())
                .filter { it.matchesMotion(it.hash) }.associate { it.clipId to it.hash }
            val missingOrChanged = neededHashes.filter { (id, hashes) -> hashes.any { it != localHashes[id] } }.keys.toList()
            val nowMs = System.currentTimeMillis()
            if (missingOrChanged.isNotEmpty()) {
                val batch = optionalMotions {
                    api.fetchMotionsBatch(creds.serverUrl, creds.token, missingOrChanged, localHashes)
                }
                val upserts = batch?.clips.orEmpty().mapNotNull { (clipId, clipDto) ->
                    if (clipId in missingOrChanged) clipDto.verifiedMotion(clipId, neededHashes, nowMs) else null
                }
                if (upserts.isNotEmpty()) db.motionDao().upsertAll(upserts)
            }
            db.motionDao().touchUsed(neededHashes.keys.toList(), nowMs)
            db.motionDao().pruneLru(80)
        }
        if (today.reviewGuide != null || today.scheduleNotice != null || receipts.value.any { it.profileId == profileId }) stateLock.withLock {
            if (reviewRequest === request && request.current() && currentAccess(creds, profileId) != null &&
                _consents.value[profileId]?.required == null && prefsStore.prefsFlow.first().activeProfileId == profileId) {
                _review.value = ReviewGuidance.from(today, creds, profileId, startedAt)
                val cache = days.cache(profileId)?.takeIf {
                    it.owner == creds.owner(profileId) && it.blocked == null && it.version == prof.version &&
                        it.timezone == prof.timezone && it.syncedAt == runCatching { Instant.parse(today.serverNow).toEpochMilli() }.getOrNull()
                } ?: return@withLock
                val day = dayJson.decodeFromString<DayState>(cache.state)
                _scheduleNotice.value = today.checkedScheduleNotice(creds, cache, day)
                if (cache.restoreGuard == "[]")
                    recentReceipts.update { it.afterToday(profileId, cache.owner, day.pendingIds.toSet()) }
            }
        }
    }

    suspend fun buildPlanForCachedCourse(
        courseEntity: CachedCourseEntity,
        devicePrefs: DevicePrefs,
        profilePlaybackJson: String?,
    ): Triple<DeliveryEnvelopeDto, String, PlayerPlanResultDto> {
        val envelope = json.decodeFromString(DeliveryEnvelopeDto.serializer(), courseEntity.envelopeJson)
        val rawCourseJson = runCatching {
            json.parseToJsonElement(courseEntity.envelopeJson).jsonObject["course"]?.toString()
        }.getOrNull() ?: json.encodeToString(CourseDto.serializer(), envelope.course)
        val devicePrefsDto = buildDevicePrefsDto(devicePrefs)
        // 即使保存偏好时关闭了服务端预计算，再开启也不能取旧口令。已开练的断点不走这里。
        val cached = courseEntity.precomputedPlanJson?.takeIf { devicePrefs.useServerPrecomputed && it.isNotBlank() }
            ?.let { runCatching { json.decodeFromString(PlayerPlanResultDto.serializer(), it) }.getOrNull() }
            ?.takeIf { it.matchesCoursePlayback(envelope.course, profilePlaybackJson) }
        val provider: TimelineProvider = if (cached != null) ServerPrecomputedTimelineProvider({ cached }, json)
            else quickJsProvider
        val devicePrefsJson = json.encodeToString(PlaybackSettingsDto.serializer(), devicePrefsDto)
        // profilePlaybackJson 作为 userPatch 传入核心库，再经课程 coaching.floor 强制安全下限
        val userPatchJson = profilePlaybackJson?.takeIf { it.isNotBlank() && it != "{}" }
        val plan = try {
            provider.buildPlayerPlan(rawCourseJson, devicePrefsJson, userPatchJson)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (!devicePrefs.useServerPrecomputed) throw e
            throw IllegalStateException("无法按当前播报设置准备课程。请联网回到「今天」点「刷新」。", e)
        }
        if (envelope.course.coaching?.speech != null && !plan.matchesCoursePlayback(envelope.course, profilePlaybackJson))
            error("这节课的报数和换气提示未核对通过。请更新应用，再回到「今天」联网刷新。")
        return Triple(envelope, rawCourseJson, plan.forPlayback())
    }

    private fun buildDevicePrefsDto(device: DevicePrefs): PlaybackSettingsDto {
        return PlaybackSettingsDto(
            bpm = 60,
            sound = device.soundStyle.ifBlank { "woodblock" },
            voiceEngine = if (device.forceOfflineVoice) "embedded" else "tts",
            voiceTimbre = "female",
            music = "none",
            musicVolume = 0,
            voiceVolume = device.voiceVol.coerceIn(20, 100),
            soundVolume = device.cueVol.coerceIn(0, 100),
            breathVolume = device.breathVol.coerceIn(15, 100),
            vibrate = device.vibrate,
        )
    }

    suspend fun loadMotionClips(clipIds: List<String>, expected: Map<String, String>): Pair<Map<String, String>, Map<String, MotionClipMetaDto>> {
        if (clipIds.isEmpty()) return emptyMap<String, String>() to emptyMap()
        val rows = db.motionDao().getByIds(clipIds)
        val rawMap = mutableMapOf<String, String>()
        val metaMap = mutableMapOf<String, MotionClipMetaDto>()
        for (row in rows) {
            if (!row.matchesMotion(expected[row.clipId])) continue
            runCatching {
                val root = json.parseToJsonElement(row.jsonContent).jsonObject
                // 兼容直接存 clip 对象或 { hash, clip } 包装格式
                val obj = root["clip"]?.jsonObject ?: root
                val lottieEl = obj["lottie"] ?: obj
                val lottieObj = lottieEl.jsonObject
                val phasesMap = obj["phases"]?.jsonObject?.mapValues { (_, v) ->
                    v.jsonArray.map { requireNotNull(it.jsonPrimitive.doubleOrNull) }
                }
                metaMap[row.clipId] = MotionClipMetaDto(
                    exercises = obj["exercises"]?.jsonArray?.map { it.jsonPrimitive.content } ?: emptyList(),
                    frames = obj["frames"]?.jsonPrimitive?.intOrNull ?: 0,
                    dur = obj["dur"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
                    w = obj["w"]?.jsonPrimitive?.intOrNull ?: 200,
                    h = obj["h"]?.jsonPrimitive?.intOrNull ?: 200,
                    phases = phasesMap,
                    hold = obj["hold"]?.jsonPrimitive?.doubleOrNull,
                    loop = obj["loop"]?.jsonPrimitive?.booleanOrNull ?: false,
                    lottieIp = lottieObj["ip"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
                    lottieOp = lottieObj["op"]?.jsonPrimitive?.doubleOrNull,
                )
                rawMap[row.clipId] = lottieEl.toString()
            }
        }
        return rawMap to metaMap
    }

    suspend fun enqueueAndSyncSession(
        profileId: String,
        courseRecordId: String,
        courseSnapshotHash: String,
        courseJson: String,
        timelineJson: String,
        playedIndices: List<Int>,
        startedAtIso: String,
        endedAtIso: String?,
        symptoms: List<String>,
        feel: String,
        note: String,
        perItemJson: String = "{}",
        /** 只给真机联调测试：不经播放直接给组数。练完页不传，组数照实际播放过的算。 */
        setsDoneOverride: List<Int> = emptyList(),
        startEventId: String? = null,
        completed: Boolean = false,
        adjusted: Boolean = false,
        originalOwner: String? = null,
    ): SyncReport {
        val owner = originalOwner ?: tokenStore.loadCredentials()?.owner(profileId) ?: error(VERIFY_IDENTITY)
        val prefs = prefsStore.prefsFlow.first()
        val provider: TimelineProvider = if (prefs.useServerPrecomputed) {
            ServerPrecomputedTimelineProvider({ null }, json)
        } else {
            quickJsProvider
        }
        // 构造器要求完整时间。旧断点或进程中断无法证明结束时刻时，生成后移除该可选字段。
        val built = if (setsDoneOverride.isNotEmpty()) {
            provider.buildSessionWithSetsDoneJson(
                courseJson = courseJson,
                setsDone = setsDoneOverride,
                edited = adjusted,
                startedAtIso = startedAtIso,
                endedAtIso = endedAtIso ?: startedAtIso,
                symptoms = symptoms,
                feeling = feel,
                note = note,
                perItemJson = perItemJson,
            )
        } else {
            provider.buildPlayerSessionJson(
                courseJson = courseJson,
                timelineJson = timelineJson,
                playedIndices = playedIndices,
                edited = adjusted,
                startedAtIso = startedAtIso,
                endedAtIso = endedAtIso ?: startedAtIso,
                symptoms = symptoms,
                feeling = feel,
                note = note,
                perItemJson = perItemJson,
            )
        }

        val finalSessionJson = if (endedAtIso != null) built
            else kotlinx.serialization.json.JsonObject(json.parseToJsonElement(built).jsonObject - "endedAt").toString()
        val course = json.decodeFromString(CourseDto.serializer(), courseJson)
        val item = PendingSessionEntity(
            idempotencyKey = UUID.randomUUID().toString(),
            profileId = profileId,
            courseRecordId = courseRecordId,
            courseId = course.id,
            courseSnapshotHash = courseSnapshotHash.ifBlank { null },
            startedAt = startedAtIso,
            sessionJson = finalSessionJson,
            owner = owner,
            startEventId = startEventId,
            completed = startEventId?.let { completed && endedAtIso != null && !adjusted && symptoms.isEmpty() },
            lastErrorCode = null,
            lastErrorMessage = null,
            retryCount = 0,
            createdAt = System.currentTimeMillis(),
        )
        return enqueueAndFlush(item)
    }

    internal suspend fun enqueueAndFlush(item: PendingSessionEntity): SyncReport = syncLock.withLock {
        stateLock.withLock {
            require(item.owner.isNotBlank())
            if (item.startEventId != null && savedWorkoutLocked(item.profileId, item.owner, item.startEventId)) {
                return SyncReport(0, false, "本次记录已保存，请在今天页核对同步状态")
            }
            db.pendingSessionDao().insertIgnore(item)
        }
        // 已入队的事实不能因密钥不可用而引导用户再保存一条。
        try {
            flush(item.idempotencyKey)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            SyncReport(0, false, if (tokenStore.problem.value != null) "本机登录信息暂不可用，记录已留在本机"
                else "本次记录已保存，请在今天页重试同步")
        }
    }

    suspend fun flushPendingSessions(): SyncReport = syncLock.withLock { flush(null) }

    /** 同档案按发生顺序提交，上一部分的练习必须先于下一部分开练。网络错误不能丢记录。 */
    private suspend fun flush(currentKey: String?, starting: String? = null): SyncReport {
        val old = tokenStore.loadCredentials() ?: return SyncReport(0, false, tokenStore.problem.value?.message ?: "未登录")
        val creds = try {
            verify(old).first
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) {
            // 只有确实无法联网时才走已核验的本地授权。拒绝、无身份或缺失名单都不转为离线。
            if (e.unreachable() && starting != null) stateLock.withLock {
                if (tokenStore.loadCredentials() == old && old.identity != null) days.markOffline(starting)
            }
            return SyncReport(0, false, if (e.unreachable()) OFFLINE_DAY else VERIFY_IDENTITY,
                authLost = (e as? ApiHttpException)?.isAuthLost == true)
        }
        data class Upload(val time: Long, val id: String, val session: PendingSessionEntity? = null, val day: PendingDay? = null)
        val queue = stateLock.withLock {
            check(tokenStore.loadCredentials() == creds) { VERIFY_IDENTITY }
            symptomInbox.transfer(days, checkpointStore)
            val sessions = db.pendingSessionDao().listAll()
            // 先有 Room 记录，再让断点记住已保存，最后才允许上传出队。后台同步也走这里。
            if (sessions.isNotEmpty()) checkpointStore.load()?.record?.let { record ->
                if (sessions.any { it.startEventId == record.startEventId && it.profileId == record.profileId && it.owner == record.originalOwner }) {
                    checkpointStore.markSessionQueued(record.profileId, record.originalOwner, record.startEventId)
                }
            }
            creds.grants.keys.flatMap { id ->
                val owner = creds.owner(id)
                restoreLock(id)
                // 未执行的实时开练只能由本人重新点开，后台不得替人占用当天名额。
                days.list(owner).filter { it.profileId == id && (it.offline || it.id == starting) }.map { Upload(it.createdAt, id, day = it) } +
                    sessions.filter { it.owner == owner && it.profileId == id }.map { Upload(it.createdAt, id, session = it) }
            }.sortedBy { it.time }
        }
        // 同一登录可以补传多个档案，提示只属于发起时的档案。开练、刚保存的练习优先认原编号。
        val selected = queue.firstOrNull {
            currentKey != null && it.session?.idempotencyKey == currentKey || starting != null && it.day?.id == starting
        }?.id ?: creds.boundProfileId ?: prefsStore.prefsFlow.first().activeProfileId.ifBlank { creds.grants.keys.singleOrNull().orEmpty() }
        val target = creds.ownerOrNull(selected)?.let { selected to it }
        var synced = 0
        var clockSkew = false
        var lastError: String? = null
        var authLost = false
        var current = SaveResult.PENDING
        val received = mutableListOf<SyncReceipt>()
        val checked = mutableSetOf<String>()
        val refresh = mutableSetOf<String>()
        val unreachable = mutableSetOf<String>()
        val rejected = mutableSetOf<String>()
        suspend fun pauseForWithdrawal(id: String, owner: String): Boolean {
            if (!prefsStore.withdrawalPending(id, owner)) return false
            if (id == selected) lastError = "撤回结果还没核实，原记录留在本机。请到「今天」联网刷新。"
            return true
        }
        for ((_, id, item, day) in queue) {
            if (currentAccess(creds, id) == null) return SyncReport(synced, clockSkew, "登录已变化", current = current)
            // 只发送队列原授权，不把已换绑的旧记录套上现有授权。
            val owner = item?.owner ?: checkNotNull(day).owner
            check(owner == creds.owner(id))
            val grant = owner.substringAfterLast('|')
            val isCurrent = item != null && item.idempotencyKey == currentKey
            if (pauseForWithdrawal(id, owner)) continue
            if (checked.add(id)) {
                if ((day != null || item?.startEventId != null) && days.cache(id) == null) runCatching { refreshTodayForProfile(id, creds) }
                if ((id in prefsStore.withdrawnFlow.first() || prefsStore.collectionHeld(id, owner)) &&
                    currentAccess(creds, id) != null) runCatching { fetchConsents(id, false, begin(id), creds) }
                // 只读核对也可能收到拒绝、失去授权或被另一账号替换。
                if (currentAccess(creds, id) == null)
                    return SyncReport(synced, clockSkew, "登录或授权已变化，请重新核对。", current = current)
            }
            if (id in prefsStore.withdrawnFlow.first()) {
                if (id == selected) lastError = "这份档案已撤回，记录留在本机"
                if (isCurrent) current = SaveResult.WITHDRAWN
                continue
            }
            if (id in unreachable) {
                if (day != null && day.id == starting && id !in rejected) stateLock.withLock {
                    if (currentAccess(creds, id) != null) days.markOffline(day.id)
                }
                continue
            }
            if (id in rejected && day != null &&
                (day.id == starting || !dayJson.decodeFromString<DayEvent>(day.event).checkedIds.isNullOrEmpty())) continue
            val request = begin(id)
            if (prefsStore.collectionHeld(id, owner)) {
                if (id == selected)
                    lastError = "还有记录留在原手机。请在「今天」核对健康信息确认，办好后再同步。"
                continue
            }
            if (pauseForWithdrawal(id, owner)) continue
            try {
                val result = profileCall(creds, id) {
                    if (item != null) api.syncSession(
                        creds.serverUrl, creds.token, id, item.idempotencyKey, item.courseRecordId, item.courseSnapshotHash,
                        item.sessionJson, item.startEventId, item.completed, grant,
                    ) else api.syncDay(creds.serverUrl, creds.token, id, json.parseToJsonElement(day!!.event).jsonObject, day.offline, grant)
                }
                val event = day?.let { dayJson.decodeFromString<DayEvent>(it.event) }
                if (!result.matchesUpload(day, event, item)) throw UnverifiedReceipt()
                stateLock.withLock {
                    if (!acceptResponse(creds, id, request)) return SyncReport(synced, clockSkew, "登录已变化", current = current)
                    // 等待服务端回执时用户可能已在另一处签收、重新取回今天。旧回应不能撤下刚取的课。
                    if (result.receiptOnly && !request.currentReceipt())
                        return SyncReport(synced, clockSkew, if (id == selected) "今天的安排已更新，请用原手机再同步待核记录。"
                            else lastError, current = current, feedbackTarget = target)
                    check(request.current()) { REFRESH_DAY }
                    offline(id, false)
                    _scheduleNotice.update { it?.takeUnless { old -> old.profileId == id } }
                    // 一批补传只在最后重读一次。不在实时开练时为网页提示额外取课。
                    if (_review.value?.id == id) {
                        clearReview()
                        if (starting == null && currentKey == null) refresh += id
                    }
                    val (receipt, pending) = db.withTransaction {
                        val ids = result.activeCourseRecordIds
                        if (ids != null) {
                            val keep = request.acceptCourses(result.profileVersion, ids.toSet())
                            if (keep == null && result.receiptOnly) throw UnverifiedReceipt()
                            if (keep != null) retainActive(id, keep)
                        } else if (result.staleCourse || result.hasConflict || result.invalidatedCourses.isNotEmpty() || result.status == "duplicate") {
                            request.acceptCourses(null, emptySet())?.let {
                                retainActive(id, it)
                                refresh += id
                            }
                        }
                        // 写入更新的限制与出队原子化。清单不完整只可收紧，重新取今天之前不可开练。
                        val applied = ledger.ack(id, owner, result)
                        val stored = days.cache(id)
                        val accepted = stored?.takeIf { applied && ids != null }?.let { dayJson.decodeFromString<DayState>(it.state) }
                        if (applied && ids != null) {
                            val calendar = accepted?.calendar
                            if (calendar != null && (calendar.awaitingWeek || calendar.missingRows(db.courseDao().listByProfile(id))))
                                refresh += id
                            // 日事件收件不附原周待办。跨日补传不适且服务器要求当日重核时，批次末只取一次完整「今天」。
                            // 练习回执另有明确的档案冲突标记。重读失败仍保留收件与锁定，不能静默恢复旧课。
                            if (accepted != null && calendar?.pilot == true && (result.hasConflict ||
                                    day?.offline == true && accepted.recheckOn == accepted.date && day.hasEarlierReport(accepted.date)))
                                refresh += id
                        } else if (result.readiness != null && result.profileVersion != null &&
                            result.profileVersion >= (days.cache(id)?.version ?: 0)) {
                            // 规则不同，回执不能自行放行。先取完整规则，待传记录仍按原编号重试。
                            refresh += id
                        }
                        // 没有新版锁的旧练习仍可按原协议补传。新记录必须先取得可应用的限制快照。
                        if ((day != null || item?.startEventId != null) && (!applied || ids == null)) throw UnverifiedReceipt()
                        if (ids == null || result.hasConflict) days.block(id, REFRESH_DAY)
                        val ack = result.displayReceipt(id, owner, event, item, if (ids == null || result.hasConflict) days.cache(id) else stored)
                        if (item != null) db.pendingSessionDao().deleteByKey(item.idempotencyKey)
                        if (day != null) days.remove(day.id)
                        ack to accepted?.pendingIds?.takeIf { stored?.restoreGuard == "[]" }?.toSet()
                    }
                    if (result.receiptOnly) {
                        request.invalidateOthers()
                        refresh += id
                    }
                    if (day?.offline != false) {
                        val first = received.none { it.profileId == id }
                        received += receipt
                        recentReceipts.update { it.withReceipt(receipt, first, pending) }
                    }
                }
                synced++
                if (isCurrent) current = SaveResult.SYNCED
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) {
                val apiError = e as? ApiHttpException
                val network = e.unreachable()
                val reason = if (network) OFFLINE_DAY else (e as? UnverifiedReceipt)?.message ?: apiError?.message ?: REFRESH_DAY
                if (id == selected) lastError = reason
                if (network) unreachable += id else rejected += id
                stateLock.withLock {
                    if (!acceptResponse(creds, id, request, apiError?.code == "CONSENT_WITHDRAWN"))
                        return SyncReport(synced, clockSkew, "登录已变化", authLost = apiError?.isAuthLost == true, current = current)
                    if (e is UnverifiedReceipt && !request.currentReceipt())
                        return SyncReport(synced, clockSkew, lastError, current = current, feedbackTarget = target)
                    if (item != null) db.pendingSessionDao().recordError(item.idempotencyKey, apiError?.code ?: "NETWORK_ERROR", reason)
                    if (network) {
                        offline(id, true)
                        if (day != null && day.id == starting && id !in rejected) days.markOffline(day.id)
                    } else {
                        request.invalidateOthers()
                        days.block(id, REFRESH_DAY)
                        if (e is UnverifiedReceipt) {
                            // 不能证明本条已收，继续保留待传。此时也不能沿用旧的开练资格。
                            retainActive(id, emptySet())
                            _scheduleNotice.update { it?.takeUnless { old -> old.profileId == id } }
                        }
                        if (apiError?.code == "CONSENT_REQUIRED" && apiError.details?.get("gaps")?.let { gaps ->
                                runCatching { gaps.jsonArray.any { gap ->
                                    gap.jsonObject["kind"]?.jsonPrimitive?.content == "健康信息" &&
                                        gap.jsonObject["scope"]?.jsonPrimitive?.content == "训练"
                                } }.getOrDefault(false)
                            } == true) rememberCollection(id, true, canRelease = false)
                        if (apiError?.code == "DAY_BLOCKED" && day != null) {
                            val event = dayJson.decodeFromString<DayEvent>(day.event)
                            if (event.schema == ACTIVITY_FORMAT && !event.symptoms.any) {
                                // 服务器明确拒收，不能再试成一条训练记录。先刷新收到的锁。
                                days.remove(day.id)
                                refresh += id
                                if (id == selected) lastError = "当天有限制，这项活动没有计入。"
                            }
                        }
                        // 未执行的实时申请收到明确业务拒绝，取消占用。已离线执行的事实和不适始终保留。
                        if (day != null && !day.offline && apiError?.status in listOf(400,403,404,409,422,426)) {
                            db.withTransaction { days.remove(day.id); days.cancel(id, owner) }
                        }
                    }
                    if (apiError?.code == "CONSENT_WITHDRAWN" && request.acceptWithdrawal()) {
                        stopForWithdrawal(id)
                        if (isCurrent) current = SaveResult.WITHDRAWN
                    }
                }
                if (apiError?.code == "CLOCK_SKEW_FUTURE") {
                    if (id == selected) clockSkew = true
                    if (isCurrent) current = SaveResult.CLOCK
                }
                if (apiError?.isAuthLost == true) {
                    authLost = true
                    break
                }
            }
        }
        if (!authLost) for (id in refresh) {
            if (!pauseForWithdrawal(id, creds.owner(id))) runCatching { refreshTodayForProfile(id, creds) }
        }
        // 本次结果和页面上保留的历史提醒分开，不能拿旧回执替本次报成功。
        val visible = stateLock.withLock {
            val revoked = prefsStore.withdrawnFlow.first()
            val allowed = received.map { it.profileId }.distinct().filter { id ->
                currentAccess(creds, id) != null && id !in revoked && !prefsStore.collectionHeld(id, creds.owner(id)) &&
                    !prefsStore.withdrawalPending(id, creds.owner(id))
            }.toSet()
            received.filter { it.profileId in allowed }
        }
        return SyncReport(synced, clockSkew, lastError, authLost, current, visible, target)
    }

    internal suspend fun readPlayback(
        creds: AuthCredentials, id: String, current: () -> Boolean,
    ): PlaybackSnapshot = playbackLock.withLock {
        check(current()) { VERIFY_IDENTITY }
        val profiles = profileCall(creds, id) { api.listProfiles(creds.serverUrl, creds.token) }
        val profile = profiles.singleOrNull { it.id == id }
        if (profile == null || profile.grantId != creds.grants[id]) {
            stateLock.withLock { dropGrant(creds, id) }
            error(VERIFY_IDENTITY)
        }
        val result = PlaybackSnapshot(id, profile.grantId, checkNotNull(profile.version),
            PlaybackPreferences.parse(checkNotNull(profile.playback)))
        check(current()) { VERIFY_IDENTITY }
        cachePlayback(creds, result)
        result
    }

    internal suspend fun updateProfilePlayback(
        creds: AuthCredentials, base: PlaybackSnapshot, changes: PlaybackPreferences, current: () -> Boolean,
    ): SavedPlayback = playbackLock.withLock {
        check(creds.grants[base.id] == base.grantId && current()) { VERIFY_IDENTITY }
        val saved = profileCall(creds, base.id) { api.patchPlayback(creds.serverUrl, creds.token, base, changes) }
        // 页面已退出也要兑现原授权的成功回执。同一身份再次进设置必须等落地完毕才读。
        // 网络期间不持 stateLock。回执不属于新登录或新授权时，也不能把旧值带过去。
        val cached = withContext(NonCancellable) {
            try {
                cachePlayback(creds, saved, base)
                true
            } catch (_: Exception) {
                false
            }
        }
        SavedPlayback(saved, cached)
    }

    private suspend fun cachePlayback(creds: AuthCredentials, value: PlaybackSnapshot, base: PlaybackSnapshot? = null) {
        val id = value.id
        stateLock.withLock {
            check(currentAccess(creds, id)?.grants?.get(id) == value.grantId) { VERIFY_IDENTITY }
            if (_review.value?.let { it.id == id && it.version != value.version } == true) clearReview()
            val profile = checkNotNull(db.profileDao().getById(id)) { VERIFY_IDENTITY }
            val playback = value.values.wire.toString()
            if (base == null && samePlayback(profile.playbackJson, playback)) return
            if (base != null) {
                check(value.id == base.id && value.grantId == base.grantId && value.version == base.version + 1)
                // 写入在途时，另一份清单可能已取回更晚的选择。不能以旧回执覆盖，留给重新核对。
                check(samePlayback(profile.playbackJson, base.values.wire.toString()) ||
                    samePlayback(profile.playbackJson, playback))
            }
            playbackWrites[id] = Any()
            db.withTransaction {
                db.profileDao().upsert(profile.copy(playbackJson = playback))
                val stale = db.courseDao().listByProfile(id).filter { it.status == "active" && it.precomputedPlanJson != null }
                if (stale.isNotEmpty()) db.courseDao().upsertAll(stale.map { it.copy(precomputedPlanJson = null) })
            }
        }
    }
}
