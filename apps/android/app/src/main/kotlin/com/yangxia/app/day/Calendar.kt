package com.yangxia.app.day

import com.yangxia.app.storage.CachedCourseEntity
import java.time.LocalDate
import java.time.LocalTime
import kotlinx.serialization.Serializable

/** 分开保存有日期的排期与原来按当天本人回答给出的放松选项。 */
@Serializable
data class CalendarRules(
    val source: String,
    val recoveries: List<String>,
    val onTrainingDays: List<String> = emptyList(),
    val trainingOptions: List<Relax> = emptyList(),
    val exclusiveGroups: List<List<String>> = emptyList(),
    val guideVariants: List<String> = emptyList(),
    val manualBefore: Map<String, String> = emptyMap(),
    val manualAfter: Map<String, String> = emptyMap(),
    val specific: String? = null,
    val specificMoves: List<String> = emptyList(),
    val fridayRecovery: FridayRecoverySpec? = null,
)

@Serializable
data class Assignment(
    val id: String, val date: String, val kind: String,
    val day: String? = null, val batchId: String? = null, val relaxId: String? = null,
    val completed: Boolean = false,
    val start: String = "", val end: String = "",
    val activityState: String? = null,
    val half: Boolean = false,
    val elective: String? = null,
)

internal val DayState.pendingActivityStart: Assignment?
    get() = calendar?.pendingStartId?.let { id ->
        appointments.firstOrNull { it.id == id && it.kind == "recovery" && !it.completed && it.activityState == null }
    }

@Serializable
data class PlanCalendar(
    val managed: Boolean,
    val paused: Boolean,
    val assignments: List<Assignment>,
    val pauseDate: String? = null,
    val pauseId: String? = null,
    val resumedPauseIds: List<String> = emptyList(),
    val templateHash: String = "",
    val stretched: List<String> = emptyList(),
    // 本地核对用。只由已核验的回执或今日详情写入，不接受周历内同名字段。
    val expectedRows: List<String> = emptyList(),
    val awaitingWeek: Boolean = false,
    val pilot: Boolean = false,
    val canManage: Boolean = false,
    val todayHint: String? = null,
    val hintDate: String? = null,
    // 离开原安排办理改课后，只有完整的当天回读能解除本机等待。
    val pendingChange: Boolean = false,
    // 训练周的生效日与网页可编辑的自然周分别核对。旧响应没有这些字段。
    val weekStart: String? = null,
    val weekEnd: String? = null,
    val through: String? = null,
    val nextStart: String? = null,
    val awaitingStart: Boolean = false,
    // 原文静音辨认提示，不能用于放行、计时或写入事实。
    val stretchReadingOn: String? = null,
    // 有管理权的人也可能是在代管。独立试听仅在服务器已核验本人的当天开放。
    val listeningOn: String? = null,
    // 仅保存在本机原档案的当天缓存，不能据此判定已开始或已完成。
    val pendingStartId: String? = null,
    // 仅适用当天，由服务端按本人和已登记开始的设备核发。
    val fridayRecoveryOn: String? = null,
    // 可以跳过或在原机结束，不代表可以开始或确认完成。
    val fridayRecoveryOwnerOn: String? = null,
    // 新服务只给这一天的整理。旧版 stretched 可能含同一无日期课的历次记录。
    val stretchedOn: String? = null,
) {
    internal fun beforeStart(date: String) = weekStart != null && date < weekStart
    internal val unverifiedStart get() = !managed && weekStart == null && expectedRows.isNotEmpty()

    internal fun missingRows(active: List<CachedCourseEntity>): Boolean {
        if (paused) return false
        val expected = expectedRows.toSet()
        val current = active.filter { it.status == "active" && (expected.isEmpty() || it.courseRecordId in expected) }
        if (expected.size != expectedRows.size || !current.mapTo(mutableSetOf()) { it.courseRecordId }.containsAll(expected)) return true
        // 收到同名、同号或相同数量，不证明清单里的每一部分都属于当前发布。
        if (managed && expected.isNotEmpty() && current.any { row ->
                assignments.none { it.kind == "formal" && it.batchId == row.batchId && it.day == row.day && it.half == row.half }
            }) return true
        // 兼容之前没有保存清单的周历。判断原课，不能拿同批替代或不完整的拆课充数。
        return assignments.any { slot ->
            if (slot.kind != "formal") return@any false
            val rows = current.filter { it.variant.isEmpty() && it.batchId == slot.batchId && it.day == slot.day && it.half == slot.half }
            rows.isEmpty() || rows.any { it.parts != rows.size } || rows.map { it.part }.sorted() != (1..rows.size).toList()
        }
    }

    internal fun withReceipt(previous: PlanCalendar?, ids: List<String>, fresh: Boolean,
        concurrentStart: String? = null): PlanCalendar {
        val needWeek = !fresh && !paused && (previous == null || previous.awaitingWeek ||
            previous.templateHash != templateHash ||
            assignments.any { slot -> previous.assignments.none { it.id == slot.id } } &&
            assignments.none { slot -> slot.kind == "formal" && previous.assignments.any { it.id == slot.id } })
        val pending = (if (fresh) concurrentStart else previous?.pendingStartId)?.takeIf { id ->
            assignments.any { it.id == id && it.activityState == null && !it.completed }
        }
        return copy(expectedRows = ids, awaitingWeek = needWeek, pendingChange = !fresh && previous?.pendingChange == true,
            pendingStartId = pending)
    }

    internal fun checkSupported() {
        weekStart?.let { require(LocalDate.parse(it).toString() == it) }
        weekEnd?.let { require(weekStart != null && LocalDate.parse(weekStart).plusDays(6).toString() == it) }
        through?.let { require(LocalDate.parse(it).toString() == it) }
        nextStart?.let { require(through != null && it <= through && LocalDate.parse(it).toString() == it) }
        require(!awaitingStart || weekStart != null)
        require(!paused || !pauseId.isNullOrBlank())
        require(managed || assignments.isEmpty())
        require(assignments.distinctBy { it.id }.size == assignments.size)
        require(assignments.distinctBy { it.date to it.relaxId }.size == assignments.size)
        val batches = assignments.mapNotNull { it.batchId }
        require(batches.distinct() == batches)
        for (slots in assignments.groupBy { it.date }.values) {
            require(slots.sortedBy { it.start }.zipWithNext().all { (a, b) -> a.end <= b.start })
        }
        for (a in assignments) {
            require(a.activityState == null || pilot && a.kind == "recovery" && a.activityState in setOf("started", "skipped"))
            require(a.elective == null || a.kind == "recovery")
            require(a.hasValidPeriod())
            require(a.id.isNotBlank() && LocalDate.parse(a.date).toString() == a.date)
            require(when (a.kind) {
                "formal" -> !a.batchId.isNullOrBlank() && !a.day.isNullOrBlank() && a.relaxId == null
                "recovery" -> !a.relaxId.isNullOrBlank() && a.batchId == null && a.day == null
                else -> false
            })
        }
    }

    fun on(date: String) = assignments.filter { it.date == date }.sortedBy { it.start }

    /** 独立活动按原日和时段编号合并。随课整理另核服务器快照的日期和开练记录。 */
    internal fun withPendingActivities(pending: List<DayEvent>): PlanCalendar {
        val done = pending.mapNotNull { it.date to (it.recoveryAssignmentId ?: return@mapNotNull null) }.toSet()
        return copy(
            assignments = assignments.map {
                if (it.kind == "recovery" && (it.date to it.id) in done) it.copy(completed = true) else it
            },
        )
    }
}

internal val DayState.appointments get() = calendar?.on(date).orEmpty()
internal val DayState.training get() = appointments.singleOrNull { it.kind == "formal" }

internal data class StretchRecords(val stored: List<String>, val pending: Set<String>, val unverified: Set<String>)

/** 必须在未叠加本机开练的原快照上核对。离线过午夜后，课程记录号可能仍是同一个。 */
internal fun DayState.stretchRecordsOn(today: String, reports: List<DayEvent>): StretchRecords {
    val pending = reports.mapNotNullTo(linkedSetOf()) { e ->
        e.guideCourseRecordId?.takeIf { e.schema == DAY_FORMAT && e.date == today && e.guide == "stretch" }
    }
    val verified = linkedSetOf<String>()
    val unverified = mutableSetOf<String>()
    val plan = calendar
    if (plan != null) {
        val scheduledBatch = training?.batchId?.takeIf { plan.managed }
        for (id in plan.stretched) {
            if (id in pending) continue
            val start = starts.singleOrNull { it.courseRecordId == id }
            when {
                // 整理日期和快照日期不一致时，不能认作今天已记录，也不允许重复记。
                plan.stretchedOn != null && plan.stretchedOn != date -> unverified += id
                date != today -> continue
                // 旧清单里没有本日开练依据的同号只可能属于历史。不能借待传开练补出依据。
                plan.stretchedOn == null && start == null -> continue
                start != null && (plan.stretchedOn == date || start.batchId == scheduledBatch) -> verified += id
                else -> unverified += id
            }
        }
    }
    return StretchRecords((verified + pending).toList(), pending, unverified)
}

internal fun DayView.blocksStretchRecording(courseRecordId: String): Boolean =
    courseRecordId in unverifiedStretchCourseIds || state.calendar?.stretched?.contains(courseRecordId) == true

internal val DayState.paused get() = calendar?.paused == true
internal fun DayState.allowsBatch(batchId: String, day: String? = null): Boolean {
    if (paused) return false
    if (calendar == null) return true
    if (!calendar.managed) {
        // 预发不代表今天能练。老缓存只有清单而没有起日时，先重取一次当天资料。
        return !calendar.beforeStart(date) && !calendar.awaitingStart && !calendar.unverifiedStart
    }
    val a = training ?: return false
    return a.kind == "formal" && batchId.isNotBlank() && a.batchId == batchId && (day == null || day == a.day)
}

internal fun DayView.permitsCourse(c: CachedCourseEntity) = c.status == "active" && c.profileId == profileId &&
    state.allowsBatch(c.batchId, c.day)

/** 同名的活动在有正式训练和没有正式训练的日子可有不同做法和时长。 */
internal fun DayView.scheduledOption(a: Assignment): Relax? {
    if (a.elective != null && !a.isFridayRecovery) return null
    val rules = spec.schedule ?: return null
    val sameDay = state.calendar?.on(a.date).orEmpty()
    if (rules.exclusiveGroups.any { group -> sameDay.count { it.relaxId in group } > 1 }) return null
    // 只重核今天未完成的活动。保留过往事实和之后日期原有日型。
    val restToday = a.date == date && !a.completed && state.decision == "按非训练日过"
    val formal = !restToday && sameDay.any { it.kind == "formal" }
    if (formal && a.relaxId !in rules.onTrainingDays || !formal && a.relaxId !in rules.recoveries) return null
    return (if (formal) rules.trainingOptions else spec.relax).singleOrNull { it.id == a.relaxId }
}

private fun DayView.permittedRecovery(a: Assignment): Relax? {
    if (state.appointments.any { it.id != a.id && it.activityState == "started" && !it.completed }) return null
    val starts = state.starts
    if (starts.isNotEmpty() && (starts.any { it.id !in state.completedStartIds || !state.allowsBatch(it.batchId) } ||
        starts.size != starts.first().parts)) return null
    if (state.calendar?.managed != true || a.kind != "recovery" || !a.hasValidPeriod() || a.completed || a.activityState == "skipped" ||
        state.cannotRelax || spec.age == "a65") return null
    if (a.elective != null && !canUseFridayRecovery(a)) return null
    if (state.allowedRelax?.contains(a.relaxId) == false) return null
    when (state.decision) {
        "照常" -> if (state.blocked) return null
        "按非训练日过" -> if (state.allowedRelax == null || starts.isNotEmpty()) return null
        else -> return null
    }
    return scheduledOption(a)
}

/** 展示本地旧安排时也要先核对时段，不能将缺失的时间当成可用时长。 */
internal fun Assignment.hasValidPeriod(): Boolean = start.length == 5 && end.length == 5 && start < end &&
    try { LocalTime.parse(start).toString() == start && LocalTime.parse(end).toString() == end }
    catch (_: java.time.format.DateTimeParseException) { false }

private fun Assignment.fits(item: Relax, week: Int): Boolean {
    val seconds = item.duration(week) ?: return true
    return LocalTime.parse(end).toSecondOfDay() - LocalTime.parse(start).toSecondOfDay() >= seconds
}

internal fun DayView.recoveryLesson(id: String): Relax? {
    val slot = state.appointments.singleOrNull { it.id == id } ?: return null
    return permittedRecovery(slot)?.takeIf { slot.fits(it, spec.week ?: 1) }
}

/** 晚归等条件可能改变同名活动的用时。时段过短时不得截短动作或确认原排课。 */
internal fun DayView.needsMoreTime(slot: Assignment): Boolean =
    permittedRecovery(slot)?.let { !slot.fits(it, spec.week ?: 1) } == true

internal fun DayView.durationMismatch(slot: Assignment): String {
    val seconds = permittedRecovery(slot)?.duration(spec.week ?: 1) ?: return "请核对这次活动所需时间。"
    val minutes = (LocalTime.parse(slot.end).toSecondOfDay() - LocalTime.parse(slot.start).toSecondOfDay()) / 60
    val needed = if (seconds % 60 == 0) "${seconds / 60} 分钟" else "$seconds 秒"
    return "原来留了 $minutes 分钟，现在需要 $needed。"
}

internal fun DayView.permitsTemporary(id: String): Boolean {
    if (state.decision != "按非训练日过" || state.reservedForFridayRecovery(id) || !permitsRelax(id)) return false
    val slot = state.appointments.singleOrNull { it.relaxId == id } ?: return true
    return slot.activityState != "skipped" && needsMoreTime(slot)
}

/** 计时器可属于独立课或个人临时放松。换课和撤课后不得退回普通计时器继续。 */
internal fun DayView.permitsTimer(id: String, assignmentId: String?, seconds: Int? = null): Boolean {
    if (assignmentId != null) {
        // 恢复选修只能逐项引导，不能按总时长启动普通后台计时器。
        if (seconds != null && state.appointments.any { it.id == assignmentId && it.elective != null }) return false
        val item = recoveryLesson(assignmentId) ?: return false
        return item.id == id && (seconds == null || item.duration(spec.week ?: 1) == seconds)
    }
    if (state.calendar?.managed != true) return permitsRelax(id)
    val item = spec.relax.singleOrNull { it.id == id } ?: return false
    return permitsTemporary(id) && (seconds == null || item.duration(spec.week ?: 1) == seconds)
}

internal fun DayView.verifyPhase(event: DayEvent, rows: List<CachedCourseEntity>) {
    val slot = event.recoveryAssignmentId
    if (slot != null) {
        val original = state.appointments.singleOrNull { it.id == slot }
        check(original != null && permitsRecoveryConfirmation(original) && state.decision == event.decision) {
            "今天的恢复安排或限制已变化，请重新核对"
        }
        return
    }
    val row = rows.singleOrNull { it.courseRecordId == event.guideCourseRecordId && permitsCourse(it) }
    check(row != null && !state.cannotStart && state.pendingIds.isEmpty() &&
        decisionOf(row.variant) == event.decision && state.allowedVariants?.contains(row.variant) != false) {
        "当前没有适用的跟练环节，请重新核对"
    }
    checkEnvelope(row, rows, spec)
    if (event.guide == "stretch") {
        check(event.date == date && completedPart(rows) == row && !blocksStretchRecording(row.courseRecordId)) {
            "练习记录或整理状态已变化，请刷新"
        }
    } else {
        check(event.guide == "warmup" && (state.recoveries.isEmpty() || row.half) &&
            row.part == state.completedStartIds.size + 1 && state.starts.all {
                it.batchId == row.batchId && it.variant == row.variant && it.half == row.half &&
                    (it.id in state.completedStartIds || it.courseRecordId == row.courseRecordId && it.id !in state.closedStartIds)
            }) { "本次热身已失效，请回到今天页重新核对" }
    }
}

internal fun DayView.guideEvent(row: CachedCourseEntity, phase: String): DayEvent {
    val decision = decisionOf(row.variant)
    return DayEvent(date, decision = decision, guide = phase, guideCourseRecordId = row.courseRecordId,
        allowedVariants = if (decision == "照常") null else state.allowedVariants ?: listOf(row.variant))
}
