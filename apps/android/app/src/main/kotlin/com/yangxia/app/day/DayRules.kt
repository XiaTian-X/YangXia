package com.yangxia.app.day

import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.CourseItemDto
import com.yangxia.app.player.DeliveryEnvelopeDto
import com.yangxia.app.player.QuickJsTimelineProvider
import com.yangxia.app.storage.*
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.util.UUID
import kotlin.math.abs
import kotlinx.serialization.*
import kotlinx.serialization.json.*

@OptIn(ExperimentalSerializationApi::class)
internal val dayJson = Json { ignoreUnknownKeys = true; explicitNulls = false; encodeDefaults = true }

internal const val DAY_FORMAT = "yangxia.day/1"
internal const val ACTIVITY_FORMAT = "yangxia.activity/1"
private const val HOT_QUOTE = "这天每个动作少做一组"

@Serializable
data class Symptoms(val pain: Boolean = false, val dizzy: Boolean = false, val chest: Boolean = false) {
    val any get() = pain || dizzy || chest
    operator fun plus(b: Symptoms) = Symptoms(pain || b.pain, dizzy || b.dizzy, chest || b.chest)
}

@Serializable
data class Question(
    val id: String, val text: String, val outcome: String, val notice: String,
    val symptom: String? = null, val recovery: String? = null, val medical: Boolean = false,
    val variants: List<String>? = null, val relax: List<String>? = null, val optionalRest: Boolean? = null,
) {
    val safety get() = medical || symptom != null || recovery != null || outcome in listOf("今天不练", "生病停练")
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable data class Variant(
    val id: String, val label: String, val evidence: List<String> = emptyList(),
    val day: String? = null, val move: String? = null, val reps: Int? = null, val breathing: String? = null,
    val order: Int? = null,
    val kind: String? = null, val from: String? = null, val to: String? = null,
    val prescription: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER) val byWeek: Map<String, SwapDose> = emptyMap(),
    @EncodeDefault(EncodeDefault.Mode.NEVER) val checks: List<String> = emptyList(),
    val setsLess: Int? = null, val levelsDown: Int? = null,
)
@Serializable data class SwapDose(val sets: Int, val reps: Int, val rest: Int)
@Serializable data class Relax(val id: String, val label: String, val text: String, val seconds: Int? = null, val week3Seconds: Int? = null, val inhaleSeconds: Int = 0, val exhaleSeconds: Int = 0) {
    val kind get() = if (id in listOf("lunch","walk30","stroll","slow","mindful")) "walk" else id
    fun duration(week: Int) = if (week >= 3) week3Seconds ?: seconds else seconds
}

@Serializable
data class BarRule(val move: String, val kind: String, val checks: List<String>, val source: String)

@Serializable
data class Readiness(
    val age: String, val venue: String, val questions: List<Question>, val variants: List<Variant>,
    val relax: List<Relax>, val moveDay: String = "", val recovery: String = "", val version: Int = 0, val week: Int? = null,
    val stretches: Map<String,StretchSequence> = emptyMap(),
    val warmups: Map<String,StretchSequence> = emptyMap(),
    val schedule: CalendarRules? = null,
    val bars: List<BarRule> = emptyList(),
) {
    fun checkSupported() {
        require(version == 1)
        require(age in setOf("a13","a18","a40","a65"))
        require(questions.map { it.id }.containsAll(listOf("pain","calf","dizzy","chest","ill")))
        require(questions.map { it.id }.distinct().size == questions.size)
        require(questions.all { it.text.isNotBlank() && it.outcome in decisions && it.symptom in listOf(null,"pain","chest","dizzy") && it.recovery in listOf(null,"adult","teen","senior") })
        require(variants.all { it.id in variantIds })
        if (age == "a13") require(teenSafetyReady()) { REFRESH_TEEN }
        else require(variants.none { it.id == "hot" })
    }

    // 旧端与新版的规则格式号相同。离线或恢复播放时也必须能执行这三题。
    private fun teenSafetyReady(): Boolean {
        fun question(id: String) = questions.singleOrNull { it.id == id }?.takeIf {
            it.notice.isNotBlank() && it.symptom == null && it.recovery == null && it.relax == null && it.optionalRest == null
        }
        fun stop(id: String, medical: Boolean) = question(id)?.let {
            it.outcome == "今天不练" && it.medical == medical && it.variants == null
        } == true
        val weather = question("hot") ?: return false
        val hot = variants.singleOrNull { it.id == "hot" } ?: return false
        return venue == "bw" && stop("hit-head", false) && stop("head-medical", true) &&
            weather.outcome == "精简版" && !weather.medical && weather.variants == listOf("hot") &&
            hot == Variant("hot", "天热少一组", evidence = listOf(HOT_QUOTE), setsLess = 1) &&
            schedule?.guideVariants?.contains("hot") == true
    }

    fun label(id: String) = variants.firstOrNull { it.id == id }?.label ?: if (id.isEmpty()) "原课" else "暂不可用"
}

internal const val REFRESH_TEEN = "青少年练前核对缺少完整的撞头或天热规则，暂时不能开练或续练。请联网刷新，仍不完整时请管理人更新服务和配套模板。"

internal fun checkedReadiness(raw: String, expectedAge: String? = null): Readiness = try {
    dayJson.decodeFromString<Readiness>(raw).also {
        require(expectedAge == null || expectedAge == it.age)
        it.checkSupported()
    }
} catch (e: IllegalArgumentException) {
    if (expectedAge == "a13" || runCatching { dayJson.parseToJsonElement(raw).jsonObject["age"] == JsonPrimitive("a13") }.getOrDefault(false))
        throw DayUnavailable(REFRESH_TEEN)
    throw e
}

private val gripRows = setOf("table-row", "door-row")

/** 仅对成人徒手 D 日含划船的部分提示。不能把原课的完整安排套在半量或精简版上。 */
internal fun Readiness.gripNotice(course: CourseDto): String? {
    if (age !in setOf("a18", "a40") || course.source.day != "D" ||
        course.source.variant == "grip" || course.allItems().none { it.exercise in gripRows }) return null
    val rule = variants.firstOrNull { it.id == "grip" } ?: return null
    if (course.source.half == true || !course.source.variant.isNullOrEmpty()) {
        return "请停止播放，查看成品中全身循环的握力替换和本次减量安排。不要改练全量课。原文没有明确替换量时，先不做剩下的划船。"
    }
    return rule.evidence.joinToString("\n").takeIf { it.isNotBlank() }
}

internal fun CourseDto.isGripRow(itemIndex: Int) = allItems().getOrNull(itemIndex)?.exercise in gripRows

internal val decisions = setOf("今天不练","生病停练","按非训练日过","最低可行","精简版","照常")
internal val equipmentVariants = setOf("low-bar","swap-smith","swap-leg","swap-press","swap-row") + gymSwaps.keys
internal val variantIds = equipmentVariants + setOf("short","pe","lower","hot","minimum-push","minimum-squat","grip")
internal val activities = listOf("球类","跑步","游泳","骑车","跳绳","太极和广场舞","徒步","散步","其他")
internal fun decisionOf(variant: String) = when (variant) {
    "", "grip", in equipmentVariants -> "照常"
    "minimum-push","minimum-squat" -> "最低可行"
    "short","pe","lower","hot" -> "精简版"
    else -> error("课程版本不兼容，请更新并刷新")
}

/** 仅在今天页等待本机写入。重试沿用同一编号，原题答案不写入事件。 */
data class DaySelection(
    val yes: Set<String>, val fall: String?, val day: String,
    val id: String = UUID.randomUUID().toString(),
)

@Serializable
data class Decision(
    val decision: String, val symptoms: Symptoms, val recovery: String? = null, val variants: List<String>,
    val relax: List<String>, val notices: List<String>, val optionalRest: Boolean, val medical: Boolean = false,
)

@Serializable data class Recovery(val id: String, val date: String, val kind: String)
@Serializable data class Start(val id: String, val courseRecordId: String, val batchId: String, val variant: String, val half: Boolean, val part: Int, val parts: Int, val supervision: String? = null)
@Serializable
data class DayState(
    val date: String, val decision: String, val symptoms: Symptoms, val blocked: Boolean,
    val pendingIds: List<String>, val recoveries: List<Recovery>, val starts: List<Start>,
    val completedStartIds: List<String> = emptyList(), val closedStartIds: List<String> = emptyList(),
    val fallIds: List<String> = emptyList(), val medicalIds: List<String> = emptyList(), val conflict: Boolean = false,
    val allowedVariants: List<String>? = null,
    val pendingDates: Map<String,String> = emptyMap(),
    val allowedRelax: List<String>? = null,
    val recheckOn: String? = null,
    val halfReminder: Boolean = false,
    val familyRequired: Boolean? = null,
    val proofIds: List<String> = emptyList(),
    val conflictIds: List<String> = emptyList(),
    val calendar: PlanCalendar? = null,
) {
    val requiresReview get() = medicalIds.isNotEmpty() || fallIds.isNotEmpty() || recoveries.any { it.kind == "senior" }
    val needsSync get() = calendar?.pendingChange == true || calendar?.awaitingWeek == true || recheckOn == null || runCatching { java.time.LocalDate.parse(recheckOn).toString() <= date }.getOrDefault(true)
    val cannotStart get() = paused || needsSync || blocked || conflict || conflictIds.isNotEmpty() || symptoms.any || requiresReview || recoveries.any { it.date >= date }
    val cannotRelax get() = paused || needsSync || conflict || conflictIds.isNotEmpty() || symptoms.any || requiresReview || recoveries.isNotEmpty() ||
        pendingIds.isNotEmpty() || decision in setOf("今天不练","生病停练")
    val done get() = starts.filter { it.id in completedStartIds }.map { it.courseRecordId }.toSet()
    fun active(id: String, course: String) = !cannotStart && pendingIds.isEmpty() &&
        id !in closedStartIds && id !in completedStartIds && starts.any {
            it.id == id && it.courseRecordId == course && allowsBatch(it.batchId) && (allowedVariants == null || it.variant in allowedVariants) &&
                (recoveries.isEmpty() || it.half && recoveries.all { r -> r.kind != "senior" && r.date < date })
        }
}

// 严格列出可落盘字段。逐题选项、放松缘由、恢复时间、备注只要没列在这里就不能进队列。
@Serializable
data class DayEvent(
    val date: String,
    val symptoms: Symptoms = Symptoms(),
    val id: String = UUID.randomUUID().toString(),
    val schema: String = DAY_FORMAT,
    val decision: String? = null,
    val fall: String? = null,
    val medical: Boolean? = null,
    val recovery: String? = null,
    val pending: Boolean? = null,
    val priorId: String? = null,
    val priorDate: String? = null,
    val allowedRelax: List<String>? = null,
    val relaxIds: List<String>? = null,
    val checkedIds: List<String>? = null,
    val allowedVariants: List<String>? = null,
    val recoveredIds: List<String>? = null,
    val relax: List<String>? = null,
    val category: String? = null,
    val minutes: Int? = null,
    val supervision: String? = null,
    val equipmentChecked: Boolean? = null,
    val courseRecordId: String? = null,
    val batchId: String? = null,
    val variant: String? = null,
    val half: Boolean? = null,
    val part: Int? = null,
    val parts: Int? = null,
    val recoveryAssignmentId: String? = null,
    val guide: String? = null,
    val guideCourseRecordId: String? = null,
    val teenSafetyChecked: Boolean? = null,
) {
    fun wire() = dayJson.encodeToJsonElement(this).jsonObject
}

internal fun PendingDay.hasEarlierReport(today: String): Boolean = runCatching {
    val report = dayJson.decodeFromString<DayEvent>(event)
    report.symptoms.any && (report.priorDate ?: report.date) < today
}.getOrDefault(false)

/** 跨日只供本人核对原记录。服务端重取的日历可能已经不含原安排。 */
data class PendingActivity(val date: String, val label: String?)

private fun DayEvent.originalActivityLabel(spec: Readiness, plan: PlanCalendar?): String? {
    val rules = spec.schedule ?: return null
    if (plan == null || !plan.managed || plan.paused || plan.awaitingWeek || plan.pendingChange) return null
    val original = plan.on(date)
    val slot = original.singleOrNull {
        it.kind == "recovery" && it.id == recoveryAssignmentId && it.activityState != "skipped"
    } ?: return null
    if (slot.elective != null) return FRIDAY_TITLE.takeIf { slot.isFridayRecovery && decision == "照常" }
    // 完成时可能改为按非训练日过。不能用今天的结论或有无主课来代替原日依据。
    val training = decision == "照常" && original.any { it.kind == "formal" }
    if (slot.relaxId !in (if (training) rules.onTrainingDays else rules.recoveries)) return null
    return (if (training) rules.trainingOptions else spec.relax)
        .singleOrNull { it.id == slot.relaxId }?.label?.takeIf { it.isNotBlank() }
}

data class DayView(
    val cache: DayCache,
    val spec: Readiness,
    val state: DayState,
    val queued: Int,
    val restoreReview: Boolean = false,
    val retryStartId: String? = null,
    val localActivities: List<PersonalActivity> = emptyList(),
    /** 只显示当前身份已存本机、尚未核实收件的不适日期，不以此推断原周是否能撤回。 */
    val pendingReportDates: List<String> = emptyList(),
    /** 同一身份、日期和安排在本机保存的完成，不能当作服务已收件。 */
    val pendingActivityIds: Set<String> = emptySet(),
    val priorActivities: List<PendingActivity> = emptyList(),
    val hasPriorPending: Boolean = false,
    /** 仅标明当天本机还待传的整理。是否能再做仍看合并后的日历和实际完成的部分。 */
    val pendingStretchCourseIds: Set<String> = emptySet(),
    /** 旧快照或日期矛盾，仅暂停对应部分的整理，不能显示为已记录。 */
    val unverifiedStretchCourseIds: Set<String> = emptySet(),
) {
    val profileId get() = cache.profileId
    val date get() = state.date
    val identity get() = listOf(cache.owner, profileId, date, cache.timezone, cache.spec)
    /** 已交给播放器（或从他处同步来）但尚未保存结束记录的开练；尚在 start_ticket 里的未开播预约仍允许核对重试。 */
    val hasConsumedUnclosedStart: Boolean
        get() = state.starts.any {
            it.id !in state.closedStartIds && it.id !in state.completedStartIds && it.id != retryStartId
        }
    fun permitsRelax(id: String) = spec.age != "a65" && !state.cannotRelax && spec.relax.any { it.id == id } &&
        (state.allowedRelax?.contains(id) ?: (state.decision != "按非训练日过" &&
            (spec.schedule == null || id in spec.schedule.recoveries && state.starts.isEmpty())))
}

/** 使用服务端时刻 + 单调时钟，手机时区不影响档案日期。重启或明显改钟后先重新校准。 */
internal fun DayCache.profileDate(wallMs: Long, elapsedMs: Long): String {
    val delta = elapsedMs - elapsedAtSync
    val now = syncedAt + delta
    if (deviceZone != ZoneId.systemDefault().id || delta < 0 || abs(wallMs - now) > 5 * 60_000)
        throw DayUnavailable("请核对手机时间并联网刷新")
    return Instant.ofEpochMilli(now).atZone(ZoneId.of(timezone)).toLocalDate().toString()
}

internal fun CachedCourseEntity.sameGroup(c: CachedCourseEntity) =
    profileId == c.profileId && batchId == c.batchId && variant == c.variant && half == c.half &&
        segment == c.segment && week == c.week && day == c.day

internal data class CheckedLesson(val envelope: DeliveryEnvelopeDto, val replacement: CourseItemDto? = null)

internal fun checkEnvelope(c: CachedCourseEntity, all: List<CachedCourseEntity>, spec: Readiness? = null) =
    checkedLesson(c, all, spec).envelope

internal fun checkedLesson(c: CachedCourseEntity, all: List<CachedCourseEntity>, spec: Readiness?): CheckedLesson {
    val parts = all.filter { it.status == "active" && it.sameGroup(c) }.sortedBy { it.part }
    check(c.batchId.isNotBlank() && c.snapshotHash.isNotBlank() && c in parts && parts.size == c.parts &&
        parts.withIndex().all { (i,p) -> p.part == i + 1 && p.parts == c.parts }) { "课程不全或已换版，请刷新后再练" }
    val batch = parts.map(::checkPart)
    if (c.variant == "hot") check(batch.size == 1 && spec?.age == "a13" && batch.first().validHotLesson(c)) {
        "天热减量课缺少本次依据或叠加了其他版本，请重新取课，不按整量开练"
    }
    if (c.variant !in gymSwaps) return CheckedLesson(batch[c.part - 1])
    val ordinary = c.copy(variant = "")
    val original = all.filter { it.status == "active" && it.sameGroup(ordinary) }.sortedBy { it.part }
    check(original.isNotEmpty() && original.withIndex().all { (i,p) -> p.part == i + 1 && p.parts == original.size }) {
        "缺少同批原课，请重新取课"
    }
    val item = checkGymSwap(c, checkNotNull(spec) { "缺少本次器材规则，请刷新" }, batch, original.map(::checkPart))
    return CheckedLesson(batch[c.part - 1], item)
}

/** 处方由核心库按训练单核对。这里只核实实收字段，不在手机上从原课推算另一份剂量。 */
private fun DeliveryEnvelopeDto.validHotLesson(row: CachedCourseEntity): Boolean {
    fun evidence(quote: List<String>) = quote.firstOrNull() == HOT_QUOTE && quote.drop(1).any { it.isNotBlank() }
    val source = course.source
    if (course.age != "a13" || course.edited == true || source.plan != "yangxia.plans/1" ||
        source.day != row.day || source.week != row.week || source.segment != row.segment ||
        half || row.half || source.half == true || course.coaching?.training == true || course.coaching?.part != null ||
        course.coaching?.manualStand != null || course.coaching?.manualAlternate?.let { !evidence(it.quote) } == true) return false
    val separate = followItems()
    if (!row.hasFollowList() || separate.size != follow.size || separate.any { it.first.isBlank() || it.second.isBlank() }) return false
    return course.blocks.isNotEmpty() && course.blocks.all { block ->
        block.kind == "sets" && block.items.isNotEmpty() && block.items.all { item ->
            item.exercise.isNotBlank() && (item.sets ?: 0) > 0 && evidence(item.quote) && when (item.mode) {
                "timed" -> (item.duration ?: 0) > 0
                "reps", "alternating" -> (item.reps ?: 0) > 0 && item.tempo != null
                else -> false
            }
        }
    }
}

private fun checkPart(c: CachedCourseEntity): DeliveryEnvelopeDto {
    val env = dayJson.decodeFromString<DeliveryEnvelopeDto>(c.envelopeJson)
    check((env.profileId.isEmpty() || env.profileId == c.profileId) &&
        (env.snapshotHash.isEmpty() || env.snapshotHash == c.snapshotHash)) { "课的归属或快照不一致，请重新取课" }
    check(env.checks.count { it.kind == "readiness" } == 1 && env.checks.all { it.kind in setOf("condition","fall","readiness","gear","level") } &&
        env.course.source.variant.orEmpty() == c.variant && env.course.id == c.courseId) { "这份课缺少新版练前检查，请更新并重新取课" }
    check(env.course.age != "a65" || env.course.coaching?.seniorGuide != null) { "长者旧课缺少陪护条件，请重新发布" }
    val gear = env.checks.filter { it.kind == "gear" }
    val items = env.course.allItems()
    val first = when (env.course.age) { "a13" -> "leftLeg"; "a18", "a40" -> "rightLeg"; else -> null }
    check(items.all { item ->
        when (item.exercise) {
            "shoulder-tap", "a65-01-sit-to-stand" -> false
            "dead-bug" -> first != null && item.mode == "alternating" && item.alternate?.first == first &&
                !item.perSide && item.figure == null && (item.reps ?: 0) in 1..60 && item.tempo != null
            else -> item.mode != "alternating" && item.alternate == null
        }
    }) { "这份课仍有旧的自动报数，请重新发布并取课" }
    env.course.coaching?.manualAlternate?.let { m ->
        check(first != null && m.exercise == "shoulder-tap" && m.at in 0..items.size && m.level in 1..3 &&
            m.sets in 1..10 && m.reps in 1..60 && m.rest in 0..300 && !m.cues.breath.isNullOrBlank() && m.quote.isNotEmpty()) {
            "手动交替卡不完整，请重新取课"
        }
    }
    check(items.none { item -> gymSwaps.any { (id, slot) -> item.exercise == slot.to && c.variant != id } }) {
        "器材替代缺少匹配版本，请重新发布"
    }
    val bar = items.any { it.exercise in setOf("low-bar-row","a13-bar-row") }
    check(!bar || c.variant == "low-bar") { "旧单杠课程须重新发布" }
    check((c.variant in equipmentVariants) == gear.isNotEmpty() &&
        gear.all { it.ask.isNotBlank() && it.condition == (if (c.variant == "low-bar") "low" else "swap") }) { "缺少本次器材核对，请重新发布" }
    return env
}

/** 核心库是判定依据。只调用固定函数，外部文本一律作为 JSON 数据。 */
class DayRules(private val js: QuickJsTimelineProvider) {
    private suspend fun call(fn: String, vararg args: JsonElement): JsonElement {
        val params = args.joinToString(",") { "JSON.parse(${QuickJsTimelineProvider.lit(it.toString())})" }
        return try {
            dayJson.parseToJsonElement(js.evalRawJson("globalThis.__yxToJniSafeJson(globalThis.YangXiaPlayer.$fn($params))"))
        } catch (e: kotlinx.coroutines.CancellationException) { throw e }
        catch (_: Exception) { error("当天规则不兼容，请更新并联网刷新") }
    }

    /** 同一份原始规则交给核心复核，避免安卓显示模型忽略不认识的调整字段。 */
    internal suspend fun supportedSpec(raw: String, age: String? = null): Readiness {
        val spec = checkedReadiness(raw, age)
        if (spec.age == "a13" && call("isTeenSafetyReady", dayJson.parseToJsonElement(raw)) != JsonPrimitive(true))
            throw DayUnavailable(REFRESH_TEEN)
        return spec
    }

    suspend fun decide(spec: String, yes: Set<String>, day: String): Decision =
        dayJson.decodeFromJsonElement(call("decideReadiness", dayJson.parseToJsonElement(spec), dayJson.encodeToJsonElement(yes), JsonPrimitive(day)))

    /** 本人点选的原题只在设备上参与判定。事件编号由本次操作分配，供同一页面的补答核对。 */
    internal suspend fun answerEvent(view: DayView, yes: Set<String>, fall: String?, day: String, id: String): DayEvent {
        val result = decide(view.cache.spec, yes, day)
        val decision = if (fall != null) "今天不练" else result.decision
        val stop = decision == "今天不练" || decision == "生病停练"
        return DayEvent(view.date, result.symptoms, id = id, decision = decision, fall = fall,
            recovery = result.recovery, medical = true.takeIf { result.medical }, pending = true.takeIf { stop },
            allowedRelax = result.relax.takeIf { decision != "照常" },
            allowedVariants = result.variants.takeIf { decision == "精简版" || decision == "最低可行" })
    }

    suspend fun check(state: DayState, event: DayEvent) {
        val raw = event.wire()
        check(call("validateDayEvent", raw).jsonArray.isEmpty()) { "这条记录不符合当天规则，请重新核对" }
        val why = call("dayEventBlock", dayJson.encodeToJsonElement(state), raw).jsonPrimitive.contentOrNull
        check(why == null) { why.orEmpty() }
    }

    /** 先叠加未传的限制，再合并本机已练的事实。迟到回应不能消除这些限制。 */
    suspend fun view(cache: DayCache, date: String, pending: List<PendingDay>, sessions: List<PendingSessionEntity>): DayView {
        if (cache.blocked != null) throw DayUnavailable(cache.blocked)
        val spec = supportedSpec(cache.spec)
        val rows = pending.filter { it.profileId == cache.profileId && it.owner == cache.owner }
        val base = dayJson.decodeFromString<DayState>(cache.state)
        base.calendar?.checkSupported()
        // 迟到或跨日的练习不适也交给同一个核心合并，胸部不适的就医义务不能在午夜消失。
        val mine = sessions.filter { it.profileId == cache.profileId && it.owner == cache.owner }
        fun localDate(m: PendingSessionEntity) = Instant.parse(m.startedAt).atZone(ZoneId.of(cache.timezone)).toLocalDate().toString()
        val safety = mine.mapNotNull { m ->
            val raw = dayJson.parseToJsonElement(m.sessionJson).jsonObject.getValue("symptoms")
            val sx = dayJson.decodeFromJsonElement<Symptoms>(raw)
            if (!sx.any) null else DayEvent(localDate(m),sx,id=m.idempotencyKey,decision="今天不练").wire()
        }
        val events = rows.map {
            val raw = dayJson.parseToJsonElement(it.event).jsonObject
            // 升级前的补答没有核对撞头两题。仅在本机合并时忽略旧核销，原事件原样补传。
            if (spec.age == "a13" && "checkedIds" in raw && raw["teenSafetyChecked"] != JsonPrimitive(true))
                JsonObject(raw - "checkedIds")
            else raw
        }
        val merged = call("foldDay", JsonPrimitive(date), JsonArray(events + safety), dayJson.parseToJsonElement(cache.state))
        val s = dayJson.decodeFromJsonElement<DayState>(merged)
        check(s.date == date && s.decision in decisions && s.recoveries.all { it.kind in setOf("adult","teen","senior") })
        val starts = s.starts.map { it.id }.toSet()
        val otherStart = mine.any { localDate(it) == date && it.startEventId !in starts }
        // 只有服务器能证明回退前的义务已核对。不能拿待传的新事件抵销旧编号。
        val review = dayJson.decodeFromString<List<DayState>>(cache.restoreGuard).any { !coversAfterRestore(base.copy(date = date), it) }
        val reports = rows.map { dayJson.decodeFromString<DayEvent>(it.event) }
        val stretches = base.stretchRecordsOn(date, reports)
        val state = s.copy(
            blocked = s.blocked || s.symptoms.any || otherStart,
            conflict = s.conflict || base.conflict || base.conflictIds.isNotEmpty() || review,
            calendar = base.calendar?.let { plan ->
                plan.withPendingActivities(reports).copy(stretched = stretches.stored,
                    stretchedOn = plan.stretchedOn?.takeIf { it == date && it == base.date })
            },
            halfReminder = base.halfReminder,
            conflictIds = base.conflictIds,
            proofIds = base.proofIds,
            closedStartIds = (s.closedStartIds + base.closedStartIds + mine.mapNotNull { it.startEventId }).filter { it in starts }.distinct(),
            completedStartIds = (s.completedStartIds + base.completedStartIds + mine.filter { it.completed == true }.mapNotNull { it.startEventId }).filter { it in starts }.distinct(),
        )
        val reportDates = reports.mapNotNull { if (it.symptoms.any) it.priorDate ?: it.date else null }
        return DayView(cache, spec, state, rows.size, review,
            pendingActivityIds = reports.mapNotNullTo(mutableSetOf()) { e ->
                e.recoveryAssignmentId?.takeIf { e.date == date }
            },
            pendingStretchCourseIds = stretches.pending,
            unverifiedStretchCourseIds = stretches.unverified,
            hasPriorPending = reports.any { (it.priorDate ?: it.date) < date },
            priorActivities = reports.mapIndexedNotNull { index, e ->
                val row = rows[index]
                if (!row.offline || row.owner.isBlank() || row.id.isBlank() || e.id != row.id ||
                    e.date >= date || e.recoveryAssignmentId.isNullOrBlank() ||
                    e.decision !in setOf("照常", "按非训练日过") ||
                    e != DayEvent(e.date, id = row.id, decision = e.decision, recoveryAssignmentId = e.recoveryAssignmentId) ||
                    runCatching { LocalDate.parse(e.date).toString() }.getOrNull() != e.date) return@mapIndexedNotNull null
                PendingActivity(e.date, e.originalActivityLabel(spec, base.calendar))
            }.sortedBy { it.date },
            pendingReportDates = (reportDates + safety.map { it.getValue("date").jsonPrimitive.content }).distinct().sorted(),
            localActivities =
            if (spec.age in setOf("a18", "a40") && spec.venue in setOf("home", "bw"))
                rows.mapNotNull { it.personalActivity(cache, date) } else emptyList())
    }
}

/** 每次替换旧快照前核对原编号。跨日只释放当日限制，跨日义务须仍在执行或已有核对依据。 */
internal fun coversAfterRestore(now: DayState, before: DayState): Boolean {
    if (now.date < before.date) return false
    // 不能用旧服务或暂停前的备份自动解除暂停、退回无日期开课。
    if (before.calendar?.managed == true && now.calendar?.managed != true) return false
    if (before.paused && before.calendar?.pauseId != now.calendar?.pauseId &&
        now.calendar?.resumedPauseIds?.contains(before.calendar?.pauseId) != true) return false
    if (!now.calendar?.resumedPauseIds.orEmpty().containsAll(before.calendar?.resumedPauseIds.orEmpty())) return false
    // 旧备份不可把同一编号的跳过、计时或完成退回待开始。计时只能转为完成或结束。
    for (prior in before.appointments) {
        val current = now.appointments.find { it.id == prior.id } ?: continue
        if (prior.elective != current.elective) return false
        if (prior.completed && !current.completed) return false
        if (prior.activityState == "skipped" && current.activityState != "skipped") return false
        if (prior.activityState == "started" && !current.completed && current.activityState == null) return false
    }
    val active = now.medicalIds + now.fallIds + now.pendingIds + now.recoveries.map { it.id }
    val required = before.medicalIds + before.fallIds + before.pendingIds + before.recoveries.map { it.id }
    if (!(active + now.proofIds).containsAll(required)) return false
    // 冲突可能发生在以前的训练日，当前 starts 既可能为空，也可能属于另一天。
    if (!(now.conflictIds + now.proofIds).containsAll(before.conflictIds)) return false
    if (now.date > before.date) return true
    if (before.blocked && !now.blocked || before.symptoms + now.symptoms != now.symptoms) return false
    if (before.starts.any { it !in now.starts } || !now.closedStartIds.containsAll(before.closedStartIds)) return false
    if (now.completedStartIds.any { it in before.closedStartIds && it !in before.completedStartIds }) return false
    if (decisions.indexOf(now.decision) > decisions.indexOf(before.decision)) return false
    if (before.allowedRelax != null && now.allowedRelax?.all { it in before.allowedRelax } != true) return false
    if (now.blocked) return true
    return before.allowedVariants == null || now.allowedVariants?.all { it in before.allowedVariants } == true
}
