package com.yangxia.app.data

import android.content.Context
import android.os.Build
import com.yangxia.app.consent.ConsentLogic
import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.consent.MobileConsentResponse
import com.yangxia.app.consent.TodayGate
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.network.YangXiaApiClient
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.DeliveryEnvelopeDto
import com.yangxia.app.player.MotionClipMetaDto
import com.yangxia.app.player.PlaybackSettingsDto
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.player.QuickJsTimelineProvider
import com.yangxia.app.player.ServerPrecomputedTimelineProvider
import com.yangxia.app.player.TimelineProvider
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.SecureTokenStore
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedMotionEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.storage.DevicePrefsStore
import com.yangxia.app.storage.PendingSessionEntity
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

data class SyncReport(
    val syncedCount: Int,
    val clockSkewBlocked: Boolean,
    val lastError: String?,
    /** 登录失效了（401）：要重新绑定或登录，没传的留着。 */
    val authLost: Boolean = false,
    /** 只在刚练完时填写，跟整批成功数无关。 */
    val current: SaveResult = SaveResult.PENDING,
)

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
)

class YangXiaRepository(context: Context) {
    // 只串行落地，不让慢网络拖住撤回。收到撤回时换代，丢弃之前发出的刷新和确认回应。
    private companion object {
        val stateLock = Mutex()
        val syncLock = Mutex()
        val orders = mutableMapOf<String, ProfileResponseOrder>()
        fun order(id: String) = orders.getOrPut(id) { ProfileResponseOrder() }
    }

    private val appContext = context.applicationContext
    val tokenStore = SecureTokenStore(appContext)
    val prefsStore = DevicePrefsStore(appContext)
    val db = YangXiaDatabase.getInstance(appContext)
    private val _authLost = MutableSharedFlow<String>(extraBufferCapacity = 8)

    /** 登录失效的令牌（随便哪个请求碰上的）：界面收到就锁。 */
    val authLost: SharedFlow<String> = _authLost.asSharedFlow()

    val api = YangXiaApiClient(allowTailscale = { tokenStore.isAllowTailscaleCleartext() }, onAuthLost = { _authLost.tryEmit(it) })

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

    private val _consents = MutableStateFlow<Map<String, ProfileConsent>>(emptyMap())
    val consents: StateFlow<Map<String, ProfileConsent>> = _consents.asStateFlow()

    fun deviceDisplayName(): String = "${Build.MANUFACTURER} ${Build.MODEL}".trim()

    suspend fun loginWithPassword(serverUrl: String, username: String, password: String): AuthCredentials {
        val cleanUrl = serverUrl.trim().trimEnd('/')
        val res = api.login(cleanUrl, username, password, deviceDisplayName())
        val creds = AuthCredentials(
            serverUrl = cleanUrl,
            token = res.token,
            sessionKind = "mobile_account",
            boundProfileId = null,
            boundProfileCode = null,
            username = username,
        )
        // 本机还有锁着的、不是这个人的（登录失效以后换了个人登录）：先取回列表、清完，再解锁；取不到就不解锁
        val locked = db.profileDao().listAll().isNotEmpty()
        if (locked && prefsStore.lostOwnerFlow.first() != ownerOf(creds)) {
            val ids = try {
                api.listProfiles(cleanUrl, res.token).map { it.id }
            } catch (e: Exception) {
                runCatching { api.logout(cleanUrl, res.token) }
                throw IOException("登录上了，但没取到档案：检查网络再登录一次", e)
            }
            forgetProfilesExcept(ids, dropPending = false)
        }
        tokenStore.saveCredentials(creds)
        prefsStore.setLost("", "")
        // 取回列表（知道哪几份是这个账号的）马上补传；取课没成也照样传
        try {
            refreshAllProfilesAndToday(dropPending = false)
        } finally {
            runCatching { flushPendingSessions() }
        }
        return creds
    }

    private fun ownerOf(c: AuthCredentials) =
        if (c.sessionKind == "mobile_bound") "bound|${c.serverUrl}|${c.boundProfileId}" else "account|${c.serverUrl}|${c.username}"

    suspend fun loginWithPairCode(serverUrl: String, pairCode: String): AuthCredentials {
        val cleanUrl = serverUrl.trim().trimEnd('/')
        val res = api.redeemPairCode(cleanUrl, pairCode.trim(), deviceDisplayName())
        val creds = AuthCredentials(
            serverUrl = cleanUrl,
            token = res.token,
            sessionKind = "mobile_bound",
            boundProfileId = res.profileId,
            boundProfileCode = res.profileCode,
            username = null,
        )
        // 绑了另一份档案（或者以前登录过别的账号）：先清掉别的，再解锁；别的档案没传的记录留着，问过才清
        forgetProfilesExcept(listOf(res.profileId), dropPending = false)
        tokenStore.saveCredentials(creds)
        prefsStore.setActiveProfileId(res.profileId)
        prefsStore.setLost("", "")
        flushPendingSessions()
        refreshTodayForProfile(res.profileId)
        return creds
    }

    /**
     * 本机只留这几份档案：别的档案行、课程、"哪几部分练过""看过哪一版"都清掉。返回清掉的档案代号。
     * 没传的练习记录：登录着、档案从列表里消失的一起清（方案第六节）；换了人登录、绑了别的档案的不清，问过才清。
     */
    suspend fun forgetProfilesExcept(keepIds: List<String>, dropPending: Boolean): List<String> = stateLock.withLock {
        val gone = db.profileDao().listAll().filter { it.profileId !in keepIds }
        orders.keys.filter { it !in keepIds }.forEach { orders.remove(it)?.forget() }
        val goneCourses = db.courseDao().idsNotIn(keepIds).toSet()
        db.profileDao().pruneMissing(keepIds)
        db.courseDao().pruneProfiles(keepIds)
        // 只清这次消失的那几份的：以前留着的别的档案的，问过才清
        if (dropPending) gone.forEach { db.pendingSessionDao().deleteFor(it.profileId) }
        if (prefsStore.prefsFlow.first().activeProfileId !in keepIds) prefsStore.setActiveProfileId("")
        prefsStore.forget(goneCourses, gone.map { it.profileId }.toSet())
        _consents.update { m -> m.filterKeys { it in keepIds } }
        gone.map { it.code }
    }

    /** 登录失效（设备被下线、档案删了、会话过期）：丢掉凭据、锁住缓存的课；没传的练习记录留着。 */
    suspend fun markLost() {
        val c = tokenStore.loadCredentials()
        if (c != null) prefsStore.setLost(if (c.sessionKind == "mobile_bound") "bound" else "account", ownerOf(c))
        tokenStore.clearToken()
        _consents.value = emptyMap()
    }

    /** 登出时先尽力吊销服务端会话，再彻底清空本地凭据、档案缓存、课程缓存及待上传记录队列，防家庭共享手机跨号泄漏。 */
    suspend fun logout() {
        val creds = tokenStore.loadCredentials()
        if (creds != null) {
            runCatching { api.logout(creds.serverUrl, creds.token) }
        }
        tokenStore.clearToken()
        db.profileDao().clearAll()
        db.courseDao().clearAll()
        db.pendingSessionDao().clearAll()
        prefsStore.forgetAll()
        _consents.value = emptyMap()
        prefsStore.setActiveProfileId("")
    }

    /** 没传的练习记录不要了（绑定失效以后，本人说不要了才清）；别的档案的不动。 */
    suspend fun clearPending() = db.pendingSessionDao().deleteMine()

    private fun boundId() = tokenStore.loadCredentials()?.boundProfileId.orEmpty()

    /** 别的档案没传的记录不要了（问过才清）。 */
    suspend fun clearOrphans() = db.pendingSessionDao().deleteOrphans(boundId())

    /** 刷新；返回这次从列表里消失、已经从本机清掉的档案代号（档案删了，或者不再关联这个账号）。 */
    suspend fun refreshAllProfilesAndToday(dropPending: Boolean = true): List<String> {
        val creds = tokenStore.loadCredentials() ?: return emptyList()
        runCatching { api.refreshToken(creds.serverUrl, creds.token) }

        if (creds.sessionKind == "mobile_bound" && !creds.boundProfileId.isNullOrBlank()) {
            refreshTodayForProfile(creds.boundProfileId)
            return emptyList()
        }

        val nowIso = Instant.now().toString()
        val remoteProfiles = api.listProfiles(creds.serverUrl, creds.token)
        val entities = remoteProfiles.map { p ->
            val existing = db.profileDao().getById(p.id)
            CachedProfileEntity(
                profileId = p.id,
                code = p.code,
                age = p.age,
                product = p.product,
                supportedForWorkout = p.hasWorkoutCourses && p.age != "a06",
                hasConflict = p.hasConflict,
                conflictMessage = existing?.conflictMessage,
                playbackJson = p.playback?.toString() ?: existing?.playbackJson,
                updatedAt = nowIso,
                trainingSegment = existing?.trainingSegment,
                trainingWeek = existing?.trainingWeek,
                trainingAttempt = existing?.trainingAttempt,
                trainingAfterMax = existing?.trainingAfterMax ?: false,
            )
        }
        // 一份都不剩的（账号被清空、列表异常）不动没传的记录，问过才清
        val gone = forgetProfilesExcept(entities.map { it.profileId }, dropPending = dropPending && entities.isNotEmpty())
        if (entities.isEmpty()) {
            prefsStore.setActiveProfileId("")
            return gone
        }
        db.profileDao().upsertAll(entities)

        val currentActive = prefsStore.prefsFlow.first().activeProfileId
        val chosen = if (entities.any { it.profileId == currentActive }) currentActive else entities.firstOrNull()?.profileId
        if (!chosen.isNullOrBlank()) {
            prefsStore.setActiveProfileId(chosen)
            refreshTodayForProfile(chosen)
        }
        return gone
    }

    private fun setConsent(profileId: String, transform: (ProfileConsent) -> ProfileConsent) =
        _consents.update { it + (profileId to transform(it[profileId] ?: ProfileConsent())) }

    /** 在 stateLock 内调用。先持久锁课，再清这一份的可练课。其他设备撤回不丢本机待传。 */
    private suspend fun stopForWithdrawal(id: String, status: ConsentStatusDto? = null, request: ProfileResponseOrder.Request? = null) {
        if (request != null) request.withdraw() else order(id).invalidate()
        prefsStore.setWithdrawn(id, true)
        val s = status ?: ConsentStatusDto(profileId = id, withdrawRequestedAt = Instant.now().toString())
        setConsent(id) { ProfileConsent(required = s) }
        db.courseDao().deleteAllActiveForProfile(id)
    }

    /** 旧版只给待传记录记过撤回错误。升级或重启后先恢复锁，重新确认后清掉该错误，保留记录。 */
    private suspend fun restoreLock(id: String) {
        if (_consents.value[id]?.required?.withdrawRequestedAt == null &&
            (id in prefsStore.withdrawnFlow.first() || db.pendingSessionDao().hadWithdrawal(id))) {
            stopForWithdrawal(id)
        }
    }

    private suspend fun begin(id: String, today: Boolean = false) = stateLock.withLock {
        restoreLock(id)
        order(id).begin(today)
    }

    /** 只在收到本轮训练确认状态时解除撤回锁。是否能练还要另查训练确认和本机阅读。 */
    private suspend fun resumeUploads(id: String, request: ProfileResponseOrder.Request) {
        if (id !in prefsStore.withdrawnFlow.first()) return
        request.markRecovery()
        db.pendingSessionDao().clearWithdrawalErrors(id)
        prefsStore.setWithdrawn(id, false)
    }

    /** 这份档案的确认（"确认过的"、再看一遍、第一次练之前要看的都从这里取）。 */
    suspend fun fetchConsents(profileId: String, includeMenu: Boolean = false): MobileConsentResponse? =
        fetchConsents(profileId, includeMenu, begin(profileId))

    private suspend fun fetchConsents(profileId: String, includeMenu: Boolean, request: ProfileResponseOrder.Request, login: AuthCredentials? = null): MobileConsentResponse? {
        val creds = login ?: tokenStore.loadCredentials() ?: return null
        val res = api.fetchConsents(creds.serverUrl, creds.token, profileId, includeMenu)
        return stateLock.withLock {
            if (tokenStore.loadCredentials()?.token != creds.token || res.status.profileId != profileId) return@withLock null
            if (res.status.withdrawRequestedAt != null) {
                if (!request.acceptWithdrawal()) return@withLock null
                stopForWithdrawal(profileId, ConsentLogic.trainingOnly(res.status))
            } else {
                if (!request.current()) return@withLock null
                applyConsents(profileId, res, request)
            }
            res
        }
    }

    /** 取回来的确认状态进内存：拦着的、这台手机要不要先看；记下这台手机能不能直接练。 */
    private suspend fun applyConsents(profileId: String, res: MobileConsentResponse, request: ProfileResponseOrder.Request, menuOnly: Boolean = false) {
        val status = ConsentLogic.trainingOnly(res.status)
        check(status.profileId == profileId) { "确认不属于这份档案，请刷新" }
        check(status.items.isNotEmpty()) { "没有取到训练确认，请刷新" }
        val seen = prefsStore.seenNoticesFlow.first()
        val need = ConsentLogic.needsLook(status, seen)
        // 菜单提交也可能带回新的训练须知。只能收紧，不能借菜单确认恢复上传或首次放行。
        if (menuOnly && (profileId in prefsStore.withdrawnFlow.first() || (!res.blocked && !need))) return
        if (res.blocked || need) request.invalidateOthers()
        if (res.blocked) {
            prefsStore.setLookOk(profileId, false)
            db.courseDao().deleteAllActiveForProfile(profileId)
        }
        if (!menuOnly) resumeUploads(profileId, request)
        prefsStore.setLookOk(profileId, !res.blocked && !need)
        setConsent(profileId) {
            it.copy(
                required = if (res.blocked) status else null,
                suggested = if (!res.blocked && status.items.any { i -> i.status != "齐" }) status else null,
                // 要看、回应里又没带告知文字的：原来那份留着
                firstLook = if (res.blocked || !need) null else ConsentLogic.firstLook(status, seen) ?: it.firstLook,
            )
        }
    }

    /** 为什么还不能开练：没登录、有告知要先看、没看过又连不上、服务器还是旧版。 */
    enum class StartBlock { SIGNED_OUT, READ_FIRST, OFFLINE, OLD_SERVER }

    /** 这台手机能不能直接练这份档案：登录着、看过安全须知了（或者不用看）。没定的联网取一次。能练返回 null。 */
    suspend fun startBlock(profileId: String): StartBlock? {
        if (tokenStore.loadCredentials() == null) return StartBlock.SIGNED_OUT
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

    suspend fun canStart(profileId: String): Boolean = startBlock(profileId) == null

    /** 预计算完成到实际启动之间与撤回互斥，续练和手动开练都走这里。 */
    suspend fun startIfCurrent(course: CachedCourseEntity, start: () -> Unit): Boolean = stateLock.withLock {
        val current = db.courseDao().getByRecordId(course.courseRecordId)
        if (current == null || current.status != "active" || current.profileId != course.profileId ||
            current.snapshotHash != course.snapshotHash || tokenStore.loadCredentials() == null ||
            course.profileId !in prefsStore.lookOkFlow.first()) return@withLock false
        start()
        true
    }

    /** 在手机上确认一条；记下这台手机看过这一版。 */
    suspend fun confirmConsent(profileId: String, kind: String, seenVersion: String, scope: String = "训练"): MobileConsentResponse {
        val creds = checkNotNull(tokenStore.loadCredentials()) { "请重新登录" }
        val request = begin(profileId)
        val res = try {
            api.confirmConsent(creds.serverUrl, creds.token, profileId, kind, seenVersion, scope)
        } catch (e: ApiHttpException) {
            if (e.code == "CONSENT_WITHDRAWN") stateLock.withLock {
                if (tokenStore.loadCredentials()?.token == creds.token && request.acceptWithdrawal()) stopForWithdrawal(profileId)
            }
            throw e
        }
        return stateLock.withLock {
            check(tokenStore.loadCredentials()?.token == creds.token && res.status.profileId == profileId) {
                "档案状态已变，请刷新"
            }
            if (res.status.withdrawRequestedAt != null) {
                check(request.acceptWithdrawal()) { "档案状态已变，请刷新" }
                stopForWithdrawal(profileId, ConsentLogic.trainingOnly(res.status))
            } else {
                check(request.current()) { "档案状态已变，请刷新" }
                if (scope == "训练" && kind == "风险告知") prefsStore.markNoticeSeen(ConsentLogic.seenKey(profileId, seenVersion), allowStart = false)
                applyConsents(profileId, res, request, menuOnly = scope == "菜单")
            }
            res
        }
    }

    /** 独立成年人：只在本机记"看过了"。 */
    suspend fun markSeen(profileId: String, version: String) = stateLock.withLock {
        val current = _consents.value[profileId]
        check(profileId !in prefsStore.withdrawnFlow.first() && current?.required == null &&
            (current?.firstLook == null || current.firstLook.step.version == version)) { "档案状态已变，请刷新" }
        prefsStore.markNoticeSeen(ConsentLogic.seenKey(profileId, version))
        setConsent(profileId) { it.copy(firstLook = null) }
    }

    /**
     * 本人撤回同意。先把没传的练习记录传上去（撤回以后服务端不再收）；传不上去的返回还剩几条、不撤回，
     * force 时照样撤回、清掉传不上去的。
     */
    suspend fun withdraw(profileId: String, force: Boolean, known: ConsentStatusDto? = null): Int {
        val creds = checkNotNull(tokenStore.loadCredentials()) { "请重新登录" }
        if (flushPendingSessions().authLost) throw ApiHttpException(401, "SESSION_INVALID", "登录已失效，请重新登录")
        // 补传时才发现另一台设备已撤回，不再发第二次撤回，也不清队列。
        if (profileId in prefsStore.withdrawnFlow.first()) return 0
        val left = db.pendingSessionDao().countFor(profileId)
        if (left > 0 && !force) return left
        val request = begin(profileId)
        api.withdraw(creds.serverUrl, creds.token, profileId)
        stateLock.withLock {
            check(tokenStore.loadCredentials()?.token == creds.token && request.acceptWithdrawal()) { "档案状态已变，请刷新" }
            val s = known?.takeIf { it.profileId == profileId }?.let(ConsentLogic::trainingOnly)
            stopForWithdrawal(profileId, s?.copy(withdrawRequestedAt = Instant.now().toString(), items = s.items.map { i -> i.copy(status = "缺") }))
            if (force) db.pendingSessionDao().deleteFor(profileId)
        }
        runCatching { refreshTodayForProfile(profileId) }
        return 0
    }

    /** 今天和同步共用。先撤掉不再有效的课，不能等后续联网、预计算结束才阻止开练。 */
    private suspend fun retainActive(id: String, keep: Set<String>) {
        if (keep.isEmpty()) db.courseDao().deleteAllActiveForProfile(id)
        else db.courseDao().pruneMissingActive(id, keep.toList())
    }

    suspend fun refreshTodayForProfile(profileId: String) {
        val creds = tokenStore.loadCredentials() ?: return
        val request = begin(profileId, today = true)
        val today = api.fetchToday(creds.serverUrl, creds.token, profileId)
        val nowIso = Instant.now().toString()
        val prof = today.profile
        val resolvedPid = prof.id.ifBlank { profileId }
        check(resolvedPid == profileId) { "取到的课程不属于当前档案" }
        check(today.consentRequired == null || today.consentRequired.profileId == profileId) { "确认不属于当前档案，请刷新" }
        // 确认：拦着的、可以顺便重新确认的；没拦、这台手机就是本人的，看看第一次练之前要不要先看一遍安全须知
        stateLock.withLock {
            if (tokenStore.loadCredentials()?.token != creds.token) return
            if (today.consentRequired?.withdrawRequestedAt != null) {
                if (!request.acceptWithdrawal()) return
                stopForWithdrawal(profileId, today.consentRequired, request)
            }
            if (!request.acceptToday()) return
            val keep = request.acceptCourses(prof.version, today.activeCourses.map { it.id }.toSet()) ?: return
            // 先把已知作废的行转成历史，保留本机原来的课名和内容。
            if (today.invalidatedCourses.isNotEmpty()) {
                db.courseDao().markInvalidated(today.invalidatedCourses.map { it.id }, "课程已作废", nowIso)
            }
            retainActive(profileId, keep)
            if (today.consentRequired?.withdrawRequestedAt == null && (today.consentRequired != null || !today.supported)) {
                request.invalidateOthers()
                prefsStore.setLookOk(resolvedPid, false)
                db.courseDao().deleteAllActiveForProfile(profileId)
                setConsent(resolvedPid) { ProfileConsent(today.consentRequired, today.consentSuggested, null) }
            }
        }
        if (today.consentRequired == null && today.supported) {
            // 今天与确认之间也可能发生撤回。取不到确认时保留原来的限制。
            runCatching { fetchConsents(resolvedPid, false, request, creds) }
        }
        val conflictMsg = prof.conflict?.get("message")?.jsonPrimitive?.content
            ?: if (prof.hasConflict) "检测到迟到不适记录或规则冲突，请前往网页端复盘处理" else null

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
            if (!request.current() || tokenStore.loadCredentials()?.token != creds.token) return
            db.profileDao().upsert(cachedProfile)
        }

        val prefs = prefsStore.prefsFlow.first()
        val neededHashes = mutableMapOf<String, String>()
        val activeEntities = today.activeCourses.mapNotNull { c ->
            // 直接保留服务端原始 JSON 信封存入 Room，确保 course.coaching.floor / restBetweenRounds / source.* 零丢失
            val rawEnvelopeJson = c.envelope.toString()
            val envDto = json.decodeFromJsonElement(DeliveryEnvelopeDto.serializer(), c.envelope)
            neededHashes.putAll(envDto.motionHashes)
            val prePlanJson = if (prefs.useServerPrecomputed) {
                try {
                    api.fetchCoursePrecomputedPlan(creds.serverUrl, creds.token, c.id)
                        ?.let { json.encodeToString(PlayerPlanResultDto.serializer(), it) }
                } catch (e: ApiHttpException) {
                    when (e.code) {
                        "CONSENT_WITHDRAWN" -> {
                            stateLock.withLock {
                                if (tokenStore.loadCredentials()?.token == creds.token && request.acceptWithdrawal()) stopForWithdrawal(profileId)
                            }
                            return
                        }
                        "CONSENT_REQUIRED" -> {
                            stateLock.withLock {
                                if (!request.current() || tokenStore.loadCredentials()?.token != creds.token) return
                                request.invalidateOthers()
                                prefsStore.setLookOk(profileId, false)
                                db.courseDao().deleteAllActiveForProfile(profileId)
                            }
                            throw e
                        }
                        "COURSE_INVALIDATED" -> {
                            stateLock.withLock {
                                if (tokenStore.loadCredentials()?.token != creds.token) return
                                // 服务端整天一起作废。前几部分可能已经算完，最后写入时也要剔除。
                                val ids = today.activeCourses.filter {
                                    it.id == c.id || (c.parts > 1 && it.segment == c.segment && it.week == c.week && it.day == c.day && it.half == c.half)
                                }.map { it.id }
                                request.invalidateCourses(ids.toSet())
                                db.courseDao().markInvalidated(ids, e.message, nowIso)
                            }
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
                courseName = existing?.courseName ?: "第 ${ic.week} 周 ${ic.day} 日${if (ic.parts > 1) " · 第 ${ic.part} 部分" else ""}",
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
            )
        }
        stateLock.withLock {
            if (tokenStore.loadCredentials()?.token != creds.token) return
            if (!request.current()) return
            val allowed = _consents.value[profileId]?.required == null && profileId !in prefsStore.withdrawnFlow.first()
            val active = if (allowed) activeEntities.filter { request.stillActive(it.courseRecordId) } else emptyList()
            db.courseDao().upsertAll(active + invalidatedEntities)
        }

        if (neededHashes.isNotEmpty()) {
            val localHashes = db.motionDao().listHashes().associate { it.clipId to it.hash }
            val missingOrChanged = neededHashes.filter { (id, h) -> localHashes[id] != h }.keys.toList()
            val nowMs = System.currentTimeMillis()
            if (missingOrChanged.isNotEmpty()) {
                val batch = api.fetchMotionsBatch(creds.serverUrl, creds.token, missingOrChanged, localHashes)
                val upserts = batch.clips.map { (clipId, clipDto) ->
                    CachedMotionEntity(
                        clipId = clipId,
                        hash = clipDto.hash.ifBlank { neededHashes[clipId].orEmpty() },
                        jsonContent = clipDto.clip.toString(),
                        lastUsedAt = nowMs,
                    )
                }
                if (upserts.isNotEmpty()) db.motionDao().upsertAll(upserts)
            }
            db.motionDao().touchUsed(neededHashes.keys.toList(), nowMs)
            db.motionDao().pruneLru(80)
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
        val provider: TimelineProvider = if (devicePrefs.useServerPrecomputed && !courseEntity.precomputedPlanJson.isNullOrBlank()) {
            val cached = json.decodeFromString(PlayerPlanResultDto.serializer(), courseEntity.precomputedPlanJson)
            ServerPrecomputedTimelineProvider({ cached }, json)
        } else {
            quickJsProvider
        }
        val devicePrefsJson = json.encodeToString(PlaybackSettingsDto.serializer(), devicePrefsDto)
        // profilePlaybackJson 作为 userPatch 传入核心库，再经课程 coaching.floor 强制安全下限
        val userPatchJson = profilePlaybackJson?.takeIf { it.isNotBlank() && it != "{}" }
        val plan = provider.buildPlayerPlan(rawCourseJson, devicePrefsJson, userPatchJson)
        return Triple(envelope, rawCourseJson, plan)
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

    suspend fun loadMotionClips(clipIds: List<String>): Pair<Map<String, String>, Map<String, MotionClipMetaDto>> {
        if (clipIds.isEmpty()) return emptyMap<String, String>() to emptyMap()
        val rows = db.motionDao().getByIds(clipIds)
        val rawMap = mutableMapOf<String, String>()
        val metaMap = mutableMapOf<String, MotionClipMetaDto>()
        for (row in rows) {
            runCatching {
                val root = json.parseToJsonElement(row.jsonContent).jsonObject
                // 兼容直接存 clip 对象或 { hash, clip } 包装格式
                val obj = root["clip"]?.jsonObject ?: root
                val lottieEl = obj["lottie"] ?: obj
                val lottieObj = lottieEl.jsonObject
                rawMap[row.clipId] = lottieEl.toString()
                val phasesMap = obj["phases"]?.jsonObject?.mapValues { (_, v) ->
                    v.jsonArray.mapNotNull { it.jsonPrimitive.doubleOrNull }
                }
                metaMap[row.clipId] = MotionClipMetaDto(
                    exercises = obj["exercises"]?.jsonArray?.map { it.jsonPrimitive.content } ?: emptyList(),
                    frames = obj["frames"]?.jsonPrimitive?.intOrNull ?: 24,
                    dur = obj["dur"]?.jsonPrimitive?.doubleOrNull ?: 2.0,
                    w = obj["w"]?.jsonPrimitive?.intOrNull ?: 200,
                    h = obj["h"]?.jsonPrimitive?.intOrNull ?: 200,
                    phases = phasesMap,
                    hold = obj["hold"]?.jsonPrimitive?.doubleOrNull,
                    loop = obj["loop"]?.jsonPrimitive?.booleanOrNull ?: false,
                    lottieIp = lottieObj["ip"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
                    lottieOp = lottieObj["op"]?.jsonPrimitive?.doubleOrNull,
                )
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
        endedAtIso: String,
        symptoms: List<String>,
        feel: String,
        note: String,
        perItemJson: String = "{}",
        /** 只给真机联调测试：不经播放直接给组数。练完页不传，组数照实际播放过的算。 */
        setsDoneOverride: List<Int> = emptyList(),
    ): SyncReport {
        val prefs = prefsStore.prefsFlow.first()
        val provider: TimelineProvider = if (prefs.useServerPrecomputed) {
            ServerPrecomputedTimelineProvider({ null }, json)
        } else {
            quickJsProvider
        }
        val finalSessionJson = if (setsDoneOverride.isNotEmpty()) {
            provider.buildSessionWithSetsDoneJson(
                courseJson = courseJson,
                setsDone = setsDoneOverride,
                startedAtIso = startedAtIso,
                endedAtIso = endedAtIso,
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
                startedAtIso = startedAtIso,
                endedAtIso = endedAtIso,
                symptoms = symptoms,
                feeling = feel,
                note = note,
                perItemJson = perItemJson,
            )
        }

        val course = json.decodeFromString(CourseDto.serializer(), courseJson)
        val item = PendingSessionEntity(
            idempotencyKey = UUID.randomUUID().toString(),
            profileId = profileId,
            courseRecordId = courseRecordId,
            courseId = course.id,
            courseSnapshotHash = courseSnapshotHash.ifBlank { null },
            startedAt = startedAtIso,
            sessionJson = finalSessionJson,
            lastErrorCode = null,
            lastErrorMessage = null,
            retryCount = 0,
            createdAt = System.currentTimeMillis(),
        )
        return enqueueAndFlush(item)
    }

    internal suspend fun enqueueAndFlush(item: PendingSessionEntity): SyncReport = syncLock.withLock {
        db.pendingSessionDao().insertIgnore(item)
        flush(item.idempotencyKey)
    }

    suspend fun flushPendingSessions(): SyncReport = syncLock.withLock { flush(null) }

    private suspend fun flush(currentKey: String?): SyncReport {
        val creds = tokenStore.loadCredentials() ?: return SyncReport(0, false, "未登录")
        // 只传现在这个账号看得到的档案的：别的档案的（以前绑的、以前登录的）不往这台服务器送
        val mine = db.profileDao().listAll().map { it.profileId }.toSet() + listOfNotNull(creds.boundProfileId)
        // 重启后即使没有待传、又取不到档案列表，今天页也要显示已知的撤回。
        for (id in mine) stateLock.withLock { restoreLock(id) }
        val pending = db.pendingSessionDao().listAll().filter { it.profileId in mine }
        var synced = 0
        var clockSkew = false
        var lastError: String? = null
        var authLost = false
        var current = SaveResult.PENDING
        val checked = mutableSetOf<String>()
        val refresh = mutableSetOf<String>()
        for (item in pending) {
            val id = item.profileId
            val isCurrent = item.idempotencyKey == currentKey
            if (checked.add(id)) {
                if (id in prefsStore.withdrawnFlow.first()) runCatching { fetchConsents(id) }
            }
            if (id in prefsStore.withdrawnFlow.first()) {
                lastError = "这份档案已撤回，记录留在本机"
                if (isCurrent) current = SaveResult.WITHDRAWN
                continue
            }
            val request = begin(id)
            try {
                val result = api.syncSession(
                    serverUrl = creds.serverUrl,
                    token = creds.token,
                    profileId = item.profileId,
                    idempotencyKey = item.idempotencyKey,
                    courseRecordId = item.courseRecordId,
                    courseSnapshotHash = item.courseSnapshotHash,
                    sessionJson = item.sessionJson,
                )
                check(result.ok) { "服务器没有确认收到记录，请重试" }
                stateLock.withLock {
                    if (tokenStore.loadCredentials()?.token != creds.token) return SyncReport(synced, clockSkew, "登录已变化", current = current)
                    val ids = result.activeCourseRecordIds
                    if (ids != null) {
                        request.acceptCourses(result.profileVersion, ids.toSet())?.let { retainActive(id, it) }
                    } else if (result.staleCourse || result.hasConflict || result.invalidatedCourses.isNotEmpty() || result.status == "duplicate") {
                        // 旧服务的作废清单没有行号，重复回应还可能是空的。先停这份缓存，再联网取准。
                        request.acceptCourses(null, emptySet())?.let {
                            retainActive(id, it)
                            refresh += id
                        }
                    }
                    // 先持久化限制再出队。中途退出，下次幂等重试会重新拿到有效行清单。
                    db.pendingSessionDao().deleteByKey(item.idempotencyKey)
                }
                synced++
                if (isCurrent) current = SaveResult.SYNCED
            } catch (e: ApiHttpException) {
                if (e.code == "CONSENT_WITHDRAWN") {
                    stateLock.withLock {
                        if (tokenStore.loadCredentials()?.token == creds.token && request.acceptWithdrawal()) {
                            db.pendingSessionDao().recordError(item.idempotencyKey, e.code, e.message)
                            stopForWithdrawal(id)
                            if (isCurrent) current = SaveResult.WITHDRAWN
                        }
                    }
                } else db.pendingSessionDao().recordError(item.idempotencyKey, e.code, e.message)
                if (e.code == "CLOCK_SKEW_FUTURE") {
                    clockSkew = true
                    if (isCurrent) current = SaveResult.CLOCK
                }
                lastError = e.message
                if (e.isAuthLost) {
                    authLost = true
                    break
                }
            } catch (e: Exception) {
                db.pendingSessionDao().recordError(item.idempotencyKey, "NETWORK_ERROR", e.message)
                lastError = e.message
            }
        }
        if (!authLost) for (id in refresh) runCatching { refreshTodayForProfile(id) }
        return SyncReport(synced, clockSkew, lastError, authLost, current)
    }

    suspend fun updateProfilePlayback(
        profileId: String,
        breathLead: JsonElement?,
        breathAfter: String?,
        countTiming: String?,
    ) {
        val creds = tokenStore.loadCredentials() ?: return
        api.patchPlayback(creds.serverUrl, creds.token, profileId, breathLead, breathAfter, countTiming)
        refreshTodayForProfile(profileId)
    }
}
