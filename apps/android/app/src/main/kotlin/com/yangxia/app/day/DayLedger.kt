package com.yangxia.app.day

import android.os.SystemClock
import com.yangxia.app.network.HttpApprovalRequired
import com.yangxia.app.network.MobileTodayResponse
import com.yangxia.app.network.SessionSyncResponse
import com.yangxia.app.player.DeliveryEnvelopeDto
import com.yangxia.app.security.*
import com.yangxia.app.storage.*
import java.time.Instant
import java.time.ZoneId
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*

internal class DayUnavailable(message: String) : IllegalStateException(message)

internal const val REFRESH_DAY = "请先联网刷新，核对新版告知和当天规则"
internal const val RECEIPT_LOCK = "记录已收到。还不能开练，请联网刷新「今天」，核对安全须知和当前限制。"
internal const val SCREEN_REQUIRED = "请先到网页的家庭与档案补完筛查，再联网刷新"
internal const val OFFLINE_DAY = "暂时离线，其他设备的新限制可能还没同步。请按「今天」核对，停练或待核时不练。今天只用这一台，联网同步后再换设备。"

internal fun AuthCredentials.owner(id: String) = ownerOrNull(id) ?: error(VERIFY_IDENTITY)

internal fun DayCache.today() = profileDate(System.currentTimeMillis(), SystemClock.elapsedRealtime())

/** 每次网络返回先在仓库的互斥区处理限制，只有取今天接口可以恢复因授权或版本变化暂停的档案。 */
internal class DayLedger(private val db: YangXiaDatabase, val rules: DayRules) {
    private val dao get() = db.dayDao()

    suspend fun holdBeforeSwitch(keep: List<String>) {
        for (cache in dao.caches()) {
            if (cache.profileId in keep || cache.state.isEmpty()) continue
            val previous = dao.holds(cache.profileId).firstOrNull { it.owner == cache.owner }
            val guard = if (previous == null) cache.restoreGuard else {
                val states = dayJson.decodeFromString<List<DayState>>(cache.restoreGuard) +
                    dayJson.decodeFromString<List<DayState>>(previous.guard) +
                    dayJson.decodeFromString<DayState>(previous.state)
                dayJson.encodeToString(states.distinct())
            }
            dao.hold(DayHold(cache.owner, cache.profileId, maxOf(cache.version, previous?.version ?: 0),
                cache.timezone, cache.state, guard))
        }
    }

    suspend fun checkPending(id: String, owner: String, waiting: Set<Pair<String, String>> = emptySet()) {
        val unresolved = waiting.filter { it.first == id }.map { it.second }
        if (owner in unresolved)
            throw DayUnavailable("上次的不适已在本机保留，请联网刷新原档案的时区，再同步当天记录。")
        val other = (dao.pendingOwners(id) + unresolved).filter { it != owner && sameOrUnknownInstance(it, owner) }
        if (other.isEmpty()) return
        val cannotRecover = other.any { !it.startsWith("v1|") || it.substringAfterLast('|') != owner.substringAfterLast('|') }
        throw DayUnavailable(if (cannotRecover)
            "旧记录无法核实归属或原授权已变化，已隔离保留。这台手机暂停该档案，重新登录不能恢复。请与档案持有人核对旧设备、实际练习和不适，保留待核限制。当前不支持转交这些记录或自动解除。"
        else "这份档案有原身份的待传记录。请在这台手机用原账号或原配对方式联网同步，再切回。原身份已不可用时保留记录并暂停，联系档案持有人核对。")
    }

    suspend fun current(id: String, owner: String): DayView {
        val c = dao.cache(id)?.takeIf { it.owner == owner } ?: error(REFRESH_DAY)
        if (c.blocked != null) throw DayUnavailable(c.blocked)
        val foreign = dao.holds(id).any { it.owner.startsWith("v1|") && it.owner != owner && sameOrUnknownInstance(it.owner, owner) }
        if (foreign) throw DayUnavailable("这份档案有待核对的限制，请联网刷新并与档案持有人核对。")
        val view = rules.view(c, c.today(), dao.list(owner), db.pendingSessionDao().listAll())
        val retryId = dao.ticket(id, owner)?.takeIf { it.owner == owner }?.let { raw ->
            runCatching { dayJson.decodeFromString<DayEvent>(raw.event) }.getOrNull()
        }?.takeIf { it.date == view.date }?.id
        return view.copy(retryStartId = retryId)
    }

    suspend fun today(id: String, owner: String, r: MobileTodayResponse, canRebase: Boolean,
        onStored: ((DayCache) -> Unit)? = null, concurrentStart: String? = null): Boolean {
        val old = dao.cache(id)?.takeIf { it.owner == owner }
        val missingTeenRules = r.profile.age == "a13" && r.supported && r.readiness == null &&
            r.consentRequired == null && r.consentSuggested?.items?.none { it.needsHealthUpdate } != false
        if (r.screeningRequired || missingTeenRules) {
            val message = if (r.screeningRequired) SCREEN_REQUIRED else REFRESH_TEEN
            if (old != null) dao.block(id, message)
            else dao.store(DayCache(id, owner, r.profile.timezone, System.currentTimeMillis(), SystemClock.elapsedRealtime(),
                r.profile.version, "", "", message))
            return false
        }
        if (r.consentRequired != null || r.consentSuggested?.items?.any { it.needsHealthUpdate } == true || !r.canCollectDayEvents || !r.supported || r.readiness == null || r.dayState == null) {
            dao.block(id, REFRESH_DAY)
            return false
        }
        val held = dao.holds(id).filter { sameOrUnknownInstance(it.owner, owner) }
        val rollback = (old != null && old.version > r.profile.version) || held.any { it.version > r.profile.version }
        if (rollback && !canRebase) {
            dao.block(id, REFRESH_DAY)
            return false
        }
        val spec = JsonObject(r.readiness + ("week" to (r.profile.week?.let(::JsonPrimitive) ?: JsonNull))).toString()
        val saved = save(id, owner, r.profile.version, r.serverNow, r.profile.timezone, spec, r.dayState,
            r.activeCourses.map { it.id }, fresh = true, authoritative = canRebase, age = r.profile.age,
            concurrentStart = concurrentStart)
        // 仅完整的今日读取可核实此前失联的时段。补传收件和缓存时钟变化都不算。
        if (saved && onStored != null) dao.cache(id)?.takeIf { it.owner == owner && it.blocked == null }?.let(onStored)
        return saved && rollback
    }

    suspend fun ack(id: String, owner: String, r: SessionSyncResponse): Boolean {
        val cached = dao.cache(id)
        if (cached != null && cached.owner != owner) return false
        if ((r.timezone != null && cached != null && r.timezone != cached.timezone) || r.screeningRequired || !r.canCollectDayEvents || r.dayState == null || r.profileVersion == null) {
            dao.block(id, REFRESH_DAY)
            return false
        }
        val previous = cached?.let { runCatching { dayJson.parseToJsonElement(it.spec).jsonObject }.getOrNull() }.orEmpty()
        // 新受限回执先在同步队列比对原请求。即使没有当天缓存也要落锁，不能借旧题库开练。
        if (r.receiptOnly) {
            val zone = r.timezone ?: return false
            // 无缓存或仅有空锁可以收件。旧题库不要求支持新版开练，但损坏的原缓存要保留待核。
            if (cached != null) {
                if (cached.spec.isEmpty()) {
                    if (cached.blocked == null) return false
                } else if (cached.state.isEmpty() || runCatching { dayJson.decodeFromString<Readiness>(cached.spec) }.isFailure) return false
            }
            if (r.receiptProfileId != id || r.readiness != null || r.activeCourseRecordIds?.isEmpty() != true ||
                r.profileVersion <= 0 || r.receiptKind !in listOf("day", "session") || r.receiptRequestId.isNullOrBlank() ||
                !r.dayState.keys.containsAll(listOf("conflict", "conflictIds", "proofIds"))) return false
            if (dao.holds(id).any { it.owner == owner && (it.version > r.profileVersion || it.timezone != zone) }) return false
            return save(id, owner, r.profileVersion, r.serverNow, zone, cached?.spec.orEmpty(),
                r.dayState, emptyList(), fresh = false, receiptLock = RECEIPT_LOCK)
        }
        // 缺规则时服务端仍可收下已发生的事实。这种回执只更新限制，不能延续旧规则的开练资格。
        if (r.readiness == null && r.activeCourseRecordIds?.isEmpty() == true &&
            (previous["age"] == JsonPrimitive("a13") || db.profileDao().getById(id)?.age == "a13")) {
            val zone = cached?.timezone ?: r.timezone ?: return false
            return save(id, owner, r.profileVersion, r.serverNow, zone, cached?.spec.orEmpty(),
                r.dayState, emptyList(), fresh = false, receiptLock = REFRESH_TEEN)
        }
        val old = cached ?: return false
        if (r.readiness != null && JsonObject(previous - "week") != r.readiness) {
            dao.block(id, REFRESH_DAY)
            return false
        }
        return save(id, owner, r.profileVersion, r.serverNow, old.timezone, old.spec, r.dayState, r.activeCourseRecordIds.orEmpty(), false)
    }

    private suspend fun save(
        id: String, owner: String, version: Int, now: String?, zone: String, spec: String, raw: JsonObject,
        ids: List<String>, fresh: Boolean, authoritative: Boolean = false, age: String? = null,
        receiptLock: String? = null, concurrentStart: String? = null,
    ): Boolean {
        val old = dao.cache(id)?.takeIf { it.owner == owner }
        val next = runCatching {
            if (receiptLock == null) rules.supportedSpec(spec, age)
            val time = Instant.parse(now)
            val date = time.atZone(ZoneId.of(zone)).toLocalDate().toString()
            require(raw.keys.containsAll(listOf("medicalIds","fallIds","closedStartIds","completedStartIds")))
            val incoming = dayJson.decodeFromJsonElement<DayState>(raw)
            incoming.calendar?.checkSupported()
            if (receiptLock != null) {
                val calendar = requireNotNull(incoming.calendar)
                require(incoming.recheckOn == date && calendar.assignments.isEmpty())
                require(!calendar.canManage && !incoming.halfReminder && calendar.expectedRows.isEmpty())
            }
            // 补传回执能立即收紧。延长离线期限前，须完整刷新课程、限制和对应规则。
            val previous = old?.state?.takeIf { !fresh && it.isNotEmpty() }?.let { dayJson.decodeFromString<DayState>(it) }
            val state = incoming.copy(
                calendar = incoming.calendar?.withReceipt(previous?.calendar, ids, fresh, concurrentStart),
                recheckOn = if (previous == null) incoming.recheckOn
                    else if (previous.recheckOn == null || incoming.recheckOn == null) null
                    else minOf(previous.recheckOn, incoming.recheckOn),
            )
            require(state.date == date && state.decision in decisions)
            require(!state.conflict || state.conflictIds.isNotEmpty())
            DayCache(id, owner, zone, time.toEpochMilli(), SystemClock.elapsedRealtime(), version, spec, dayJson.encodeToString(state),
                when {
                    receiptLock != null -> receiptLock
                    fresh -> null
                    else -> old?.blocked
                })
        }.getOrElse {
            if (it is kotlinx.coroutines.CancellationException) throw it
            val why = (it as? DayUnavailable)?.message ?: REFRESH_DAY
            if (why == REFRESH_TEEN && fresh && old == null)
                dao.store(DayCache(id, owner, zone, System.currentTimeMillis(), SystemClock.elapsedRealtime(), version, "", "", why))
            else dao.block(id, why)
            return false
        }
        val rollback = old != null && version < old.version
        if ((!fresh && rollback) || (old != null && version == old.version && next.syncedAt < old.syncedAt)) return false
        val state = dayJson.decodeFromString<DayState>(next.state)
        val guards = dayJson.decodeFromString<List<DayState>>(old?.restoreGuard ?: "[]").toMutableList()
        // 备份恢复后版本号可能已追平甚至超过本机。每次取课和补传回执都逐项核对原限制。
        if (old != null && old.state.isNotEmpty()) guards += dayJson.decodeFromString<DayState>(old.state)
        val release = mutableListOf<String>()
        // 即使请求交叠、版本已追平也须核对旧限制，只有完整刷新才可移除原副本。
        for (hold in dao.holds(id)) {
            if (!sameOrUnknownInstance(hold.owner, owner)) continue
            // 未传事实只能由原身份提交。换身份也要核对原编号，保留尚未找回的限制。
            guards += dayJson.decodeFromString<List<DayState>>(hold.guard)
            guards += dayJson.decodeFromString<DayState>(hold.state)
            // 无法证明来自哪套旧部署。核对后仍保留原限制，防止被首个同编号档案领走。
            if (authoritative && hold.owner.startsWith("v1|") &&
                (hold.owner == owner || hold.owner !in dao.pendingOwners(id))) release += hold.owner
        }
        val missing = guards.distinct().filterNot { coversAfterRestore(state,it) }
        dao.store(next.copy(restoreGuard = dayJson.encodeToString(missing)))
        // 先写后删，进程退出也不会丢失原身份的限制。待传仍按原身份单独拦截。
        for (key in release) dao.release(key,id)
        return true
    }
}

/** 只在当前界面内使用，切档、跨日、换课都作废。 */
data class DayAnswers(
    val identity: List<String>,
    val yes: Set<String> = emptySet(),
    val safetyChecked: Boolean = false,
    val conditions: () -> Map<Int, Boolean> = { emptyMap() },
    val fall: String? = null,
    val recovered: Set<String> = emptySet(),
    // 仅这次界面有效。切换场地、退出页面或取消任一条件后，等待中的开练也失效。
    val equipment: (() -> List<String>)? = null,
    val supervision: (() -> String?)? = null,
    val warmup: (() -> Boolean)? = null,
    val stillCurrent: () -> Boolean = { true },
    val offeredLesson: OfferedLesson? = null,
    // 本次已显示并核对青少年撞头、天热规则。只在当前页面有效，不记逐题答案。
    val teenSafetyChecked: Boolean = false,
)

/** 表示本次核对页提供了原文，不能当成已听完或已确认。 */
data class OfferedLesson(
    val identity: List<String>,
    val recordId: String,
    val snapshot: String,
    val part: Int,
) {
    fun matches(day: List<String>, course: CachedCourseEntity): Boolean =
        identity == day && recordId == course.courseRecordId && snapshot.isNotBlank() &&
            snapshot == course.snapshotHash && part == course.part
}

internal fun DayAnswers.checkSite(env: DeliveryEnvelopeDto, view: DayView) {
    check(view.state.pendingActivityStart == null) { "请先联网刷新，核对这次独立活动是否已开始。" }
    check(view.state.appointments.none { it.activityState == "started" && !it.completed }) { "请先结束这次独立活动并同步。" }
    check(stillCurrent()) { "本次状态已变化，请回到今天页重新核对。" }
    check(if (view.state.calendar?.managed == true) warmup?.invoke() == true else warmup?.invoke() != false) {
        "请重新核对本次热身，完成后再开始正式训练"
    }
    check(view.spec.age == env.course.age) { "年龄段已变化，请刷新" }
    if (view.spec.age == "a13") check(teenSafetyChecked) { "请重新核对撞头情况和天气" }
    if (view.spec.age == "a65") {
        val mode = supervision?.invoke()
        check(view.seniorPolicy(env.course)?.allows(mode) == true) { "请重新核对这次陪护条件" }
        check(supervisionFits(env.checks,mode)) { "这份课与本次陪护条件不符，请重新核对" }
    }
    val gear = env.checks.filter { it.kind == "gear" }.map { it.ask }
    check(gear.isEmpty() || equipment?.invoke() == gear) { "请逐项核对本次器材" }
    val answers = conditions()
    val questions = independentChecks(env.checks, view.spec.age == "a65")
    check(answers.keys.all { it in questions.indices }) { "请按本次陪护重新核对" }
    check(questions.withIndex().all { (i,q) -> answers[i] != null && !q.blocks(answers[i]) }) {
        "请重新核对每项练前条件"
    }
}

/** 本人确认没有新增情况时，沿用今天已经保存的减量范围。预览与开练都按本次成品和训练日再核对。
 * 不补造原题答案，也不把既有记录复制到新日期、其他训练日或拆课的下一部分。 */
internal fun DayView.continuingDecision(result: Decision, yes: Set<String>, day: String): Decision {
    val allowed = state.allowedVariants ?: return result
    if (allowed.isEmpty() || yes.isNotEmpty() || result.decision != "照常" || result.symptoms.any || result.medical ||
        result.recovery != null || state.decision !in setOf("精简版", "最低可行") ||
        spec.age !in setOf("a18", "a40") || spec.venue !in setOf("home", "bw") ||
        state.starts.any { it.part > 1 || it.id in state.completedStartIds } || state.recoveries.isNotEmpty() ||
        state.cannotStart || state.pendingIds.isNotEmpty() || day.isBlank()) return result
    val variants = spec.variants.filter {
        it.id in allowed && (it.day == null || it.day == day) && decisionOf(it.id) == state.decision
    }.map { it.id }
    return result.copy(decision = state.decision, variants = variants)
}

internal suspend fun DayRules.openEvent(
    view: DayView, course: CachedCourseEntity, env: DeliveryEnvelopeDto, a: DayAnswers,
): DayEvent {
    check(view.identity == a.identity && view.profileId == course.profileId && a.safetyChecked) { "请重新核对当天情况" }
    check(view.permitsCourse(course) && view.state.training?.completed != true) { "这节课不在今天的有效安排内，请刷新" }
    a.checkSite(env, view)
    val gear = env.checks.filter { it.kind == "gear" }.map { it.ask }
    if (course.variant == "low-bar") {
        val move = if (view.spec.age == "a13") "a13-bar-row" else "low-bar-row"
        val rule = view.spec.bars.singleOrNull { it.kind == "low" && it.move == move }
        check(rule != null && rule.source.isNotBlank() && rule.checks == gear) { "低杠条件已变化，请刷新" }
    }
    check(a.fall == null) { "今天先不练" }
    val result = view.continuingDecision(decide(view.cache.spec, a.yes, course.day), a.yes, course.day)
    val ok = if (course.part == 1) course.variant in result.variants
        else a.yes.isEmpty() && view.state.starts.any { it.batchId == course.batchId && it.variant == course.variant }
    check(ok && !result.symptoms.any && !result.medical && result.recovery == null) { "当前状态不能练这个版本" }
    val state = view.state
    check(!state.cannotStart) { "当前不能开练，请核对档案里的限制" }
    check(state.pendingIds.isEmpty()) { "还有安全问题待补完" }
    check(state.recoveries.map { it.id }.toSet() == a.recovered) { "请重新核对病后恢复要求" }
    return DayEvent(view.date, decision = decisionOf(course.variant), recoveredIds = a.recovered.toList().ifEmpty { null },
        supervision = a.supervision?.invoke(),
        equipmentChecked = true.takeIf { gear.isNotEmpty() },
        courseRecordId = course.courseRecordId, batchId = course.batchId, variant = course.variant, half = course.half,
        part = course.part, parts = course.parts).also { check(state, it) }
}

/** 回执可能已经生效。重试只沿用同一条开练，不能改写当时的陪护或其他条件。 */
internal fun DayEvent.retryStart(candidate: DayEvent, closed: List<String>): DayEvent {
    check(id !in closed) { "这次开练已经结束，不能重试。请刷新查看今天的安排。" }
    if (supervision != candidate.supervision) {
        val original = when (supervision) {
            "family" -> "家人全程在旁"
            "accompanied" -> "其他人全程在旁"
            "solo" -> "独练"
            else -> error("之前的开练缺少陪护信息，无法重新核对，今天请停练。")
        }
        error("这次开练原先选了“$original”，刷新不会改变原选择。只有现场仍符合原选择、重新核对通过才可重试，否则今天请停练。请勿为重试减少陪护。")
    }
    check(this == candidate.copy(id = id)) { "开练条件已变，请先刷新" }
    return this
}

internal fun DayView.canPlay(course: CachedCourseEntity, startId: String): Boolean {
    val s = state.starts.firstOrNull { it.id == startId } ?: return false
    return permitsCourse(course) && state.active(startId, course.courseRecordId) && s.batchId == course.batchId && s.variant == course.variant &&
        s.half == course.half && s.part == course.part && s.parts == course.parts
}

// 本机拒绝明文时沿用断网规则。地址无效、私网检查失败和服务端拒绝仍不能离线放行。
internal fun Throwable.unreachable() = this is HttpApprovalRequired ||
    this is java.net.ConnectException || this is java.net.SocketTimeoutException ||
    this is java.net.NoRouteToHostException || this is java.net.UnknownHostException ||
    this is java.net.SocketException || this is java.io.EOFException || (this is java.io.IOException && cause is java.io.EOFException)

data class DayScreen(
    val view: DayView? = null,
    val problem: String = REFRESH_DAY,
    val entry: EntryGuidance? = null,
    val pendingDayCount: Int = 0,
)
