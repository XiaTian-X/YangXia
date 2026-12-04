package com.yangxia.app.day

import com.yangxia.app.player.*
import com.yangxia.app.storage.CachedCourseEntity

internal data class GymSlot(val day: String, val from: String, val to: String)

internal val gymSwaps = mapOf(
    "swap-flat" to GymSlot("B", "gym-incline-press", "gym-flat-press"),
    "swap-cable" to GymSlot("C", "gym-seated-row", "gym-low-cable-row"),
)

private const val changed = "器材替代与本周原课或现场核对条件不符，请联网刷新，必要时重新发布"

/** 拆课后按整天核对唯一替代位置。每部分都要展示相同的现场问题和完整做法。 */
internal fun checkGymSwap(
    row: CachedCourseEntity, spec: Readiness,
    batch: List<DeliveryEnvelopeDto>, original: List<DeliveryEnvelopeDto>,
): CourseItemDto {
    val slot = gymSwaps.getValue(row.variant)
    val rule = checkNotNull(spec.variants.singleOrNull { it.id == row.variant }) { changed }
    check(spec.age in setOf("a18","a40") && spec.venue == "gym" && !row.half && row.day == slot.day &&
        rule.kind == "swap" && rule.label.isNotBlank() && rule.day == slot.day && rule.order == 2 &&
        rule.from == slot.from && rule.to == slot.to && !rule.prescription.isNullOrBlank() &&
        !rule.breathing.isNullOrBlank() && rule.evidence.containsAll(rule.checks + listOf(rule.prescription,rule.breathing)) &&
        rule.checks.size == 4 && rule.checks.none { it.isBlank() } && rule.checks.distinct().size == 4) { changed }
    val dose = checkNotNull(rule.byWeek[row.week.toString()]) { changed }
    val source = original.first().course.source
    check(source.product.isNotBlank() && source.segment == row.segment && source.week == row.week && source.day == slot.day) { changed }
    check(source.phase == "稳定" || (source.phase == "起始" && source.type in setOf("标准", "减量"))) { changed }
    fun items(parts: List<DeliveryEnvelopeDto>) = parts.flatMapIndexed { i, env ->
        val course = env.course
        val s = course.source
        val part = course.coaching?.part ?: PartDto()
        check(course.age == spec.age && s.product == source.product && s.segment == row.segment &&
            s.week == row.week && s.day == row.day && s.type == source.type && s.phase == source.phase &&
            s.half != true && course.coaching?.training != true && part.n == i+1 && part.of == parts.size &&
            course.blocks.all { it.kind == "sets" }) { changed }
        course.allItems()
    }
    check(batch.all { env -> env.checks.filter { it.kind == "gear" }.map { it.ask } == rule.checks }) { changed }
    val base = items(original)
    val actual = items(batch)
    val before = checkNotNull(base.getOrNull(1)) { changed }
    val item = checkNotNull(actual.getOrNull(1)) { changed }
    check(before.exercise == slot.from && before.sets == dose.sets && before.rest == dose.rest &&
        (before.reps ?: 0) >= dose.reps && item.exercise == slot.to &&
        actual.count { it.exercise == slot.to } == 1 && actual.none { it.exercise == slot.from } &&
        actual == base.mapIndexed { index, originalItem -> if (index == 1) item else originalItem }) { changed }
    val cues = checkNotNull(item.cues) { changed }
    val tempo = checkNotNull(item.tempo) { changed }
    check(item.name.isNotBlank() && item.figure == slot.to && item.mode == "reps" && !item.perSide &&
        dose.sets > 0 && dose.reps > 0 && dose.rest > 0 &&
        item.sets == dose.sets && item.reps == dose.reps && item.rest == dose.rest &&
        tempo.start == "up" && tempo.up == 1.0 && tempo.down == 2.0 && (tempo.top ?: 0.0) == 0.0 && (tempo.bottom ?: 0.0) == 0.0 &&
        item.quote.containsAll(listOf(rule.prescription,rule.breathing)) && cues.breath == rule.breathing &&
        listOf(cues.how,cues.points,cues.errors,cues.force).none { it.isBlank() }) { changed }
    return item
}

/** 开练后收到新规则或换版时，旧问题即使已逐项确认也不能继续用。 */
internal fun DayView.currentGymChecks(
    row: CachedCourseEntity, all: List<CachedCourseEntity>, answered: List<String>,
): Boolean = row.variant !in gymSwaps || runCatching {
    checkEnvelope(row, all, spec).checks.filter { it.kind == "gear" }.map { it.ask } == answered
}.getOrDefault(false)
