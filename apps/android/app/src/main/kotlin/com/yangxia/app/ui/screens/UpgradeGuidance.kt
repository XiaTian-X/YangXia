package com.yangxia.app.ui.screens

import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.data.ScheduleNotice
import com.yangxia.app.data.SyncReceipt
import com.yangxia.app.day.*
import com.yangxia.app.player.DeliveryEnvelopeDto
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.PendingDay
import java.time.LocalDate

/** 只展示原身份、原档的事实。失权、撤回、健康信息不齐时不展示报告日期和内容。 */
internal fun ConsentStatusDto?.holdsCollection(): Boolean = this != null &&
    (withdrawRequestedAt != null || items.none { it.scope == "训练" && it.kind == "健康信息" } ||
        items.any { it.scope == "训练" && it.kind == "健康信息" && (it.status == "缺" || it.needsHealthUpdate) })

/** 只换了大模型渠道的过期告知仍可单独办理，不要夹在训练安全须知之前。 */
internal fun ConsentStatusDto.forRequiredTraining(): ConsentStatusDto =
    if (withdrawRequestedAt != null) this else copy(items = items.filterNot {
        it.kind == "健康信息" && it.status == "过期" && !it.needsHealthUpdate
    })

internal fun pendingDates(rows: List<PendingDay>, id: String, owner: String?): String? {
    if (owner == null) return null
    val mine = rows.filter { it.offline && it.profileId == id && it.owner == owner }
    if (mine.isEmpty()) return null
    val dates = mine.mapNotNull { row ->
        runCatching {
            val e = dayJson.decodeFromString<DayEvent>(row.event)
            check(e.id == row.id)
            LocalDate.parse(e.priorDate ?: e.date).toString()
        }.getOrNull()
    }
    val first = dates.minOrNull().takeIf { dates.size == mine.size }
    val label = when {
        first == null -> ""
        dates.all { it == first } -> "$first 的"
        else -> "$first 等 ${dates.distinct().size} 天的"
    }
    return "还没核实$label${mine.size} 条当天记录是否收到。原件在这台手机上，请勿卸载、清数据或重填。"
}

internal fun receiptText(rows: List<SyncReceipt>, id: String, owner: String?): String? {
    if (owner == null) return null
    // 只在需要分清收件范围或仍有待核时补充说明。普通打卡沿用当天页反馈。
    val mine = rows.filter { it.profileId == id && it.owner == owner && (it.restricted || it.safetyOnly || it.recheckRequired) }
    if (mine.isEmpty()) return null
    return mine.groupingBy { r ->
        val record = if (r.practice) "练习记录" else "当天记录"
        (r.date?.let { "$it · " } ?: "") + when {
            r.safetyOnly -> "只收到不适记录，这项活动没计入。"
            r.recheckRequired -> "收到旧答复。"
            else -> "${record}已收到。"
        } + if (r.recheckRequired) "这条旧补答未办结，原限制仍在。请在原手机更新后回「今天」核对待补答的日期。" else ""
    }.eachCount().entries.joinToString("\n") { (line, n) -> if (n == 1) line else "$line（共 $n 条）" }
}

internal fun DayView.showScheduleNotice(notice: ScheduleNotice?, offline: Boolean): Boolean =
    !offline && notice != null && notice.expired != notice.locked && notice.profileId == profileId && notice.owner == cache.owner &&
        notice.date == date && !reviewRestricted && !state.cannotStart && state.appointments.isEmpty() &&
        state.starts.isEmpty() && state.calendar?.managed == true

internal data class PickupNotice(val text: String, val complete: Boolean)

/** 只核这台手机收到的本日原课，不把草稿、试听、部分下载或可练资格混进来。 */
internal fun DayView.pickupNotice(courses: List<CachedCourseEntity>): PickupNotice? {
    val plan = state.calendar ?: return null
    val slot = state.training ?: return null
    if (!plan.managed || plan.templateHash.isBlank() || plan.awaitingStart || slot.completed ||
        state.starts.isNotEmpty() || state.cannotStart || reviewRestricted || state.decision != "照常" ||
        plan.beforeStart(date) || !slot.hasValidPeriod() || plan.weekEnd?.let { date > it } == true) return null
    // 收到相同数量或同名的行不能证明已取齐。清单内每一行都要能归到本次日历中的有效批次。
    val active = courses.filter { it.profileId == profileId && it.status == "active" }
    val expected = plan.expectedRows.toSet()
    if (expected.isEmpty() || expected.size != plan.expectedRows.size || active.distinctBy { it.courseRecordId }.size != active.size ||
        active.any { row -> row.courseRecordId !in expected || plan.assignments.none {
            it.kind == "formal" && it.batchId == row.batchId && it.day == row.day && it.half == row.half
        } }) return null
    val rows = active.filter { permitsCourse(it) && it.variant.isEmpty() && it.half == slot.half }
    val first = rows.firstOrNull() ?: return null
    // 缺首部分时也只按同批正文已标明的总数指路。没有共同的模板、用量和分部依据就不猜。
    if (first.parts !in 1..9 || rows.distinctBy { it.part }.size != rows.size) return null
    for (row in rows) {
        if (!row.sameGroup(first) || row.parts != first.parts || row.part !in 1..first.parts) return null
        val env = runCatching { dayJson.decodeFromString<DeliveryEnvelopeDto>(row.envelopeJson) }.getOrNull() ?: return null
        val source = env.course.source
        val part = env.course.coaching?.part
        if (env.templateHash != plan.templateHash || env.course.age != spec.age || env.course.id != row.courseId ||
            source.day != row.day || source.week != row.week || (source.half == true) != row.half ||
            (part?.n ?: 1) != row.part || (part?.of ?: 1) != row.parts) return null
    }
    val missing = (1..first.parts) - rows.map { it.part }.toSet()
    if (missing.isNotEmpty()) return PickupNotice(
        "本机还缺第 ${missing.joinToString("、")} 部分。请联网点「刷新」。仍不齐时，请管理人在网页「排课 → 本周 → $date」核对发布结果。",
        complete = false,
    )
    if (plan.missingRows(active) || runCatching { checkEnvelope(first, rows, spec) }.isFailure) return null
    val count = if (first.parts == 1) "本机已取齐课程。" else "本机已取齐 ${first.parts} 部分。请按顺序练，保留原讲解。"
    val check = if (spec.age == "a65") "开练前还要核对今天状态和陪护。暂停后继续也要核对陪护。"
        else "开练前还要核对今天状态。"
    return PickupNotice(count + check, complete = true)
}
