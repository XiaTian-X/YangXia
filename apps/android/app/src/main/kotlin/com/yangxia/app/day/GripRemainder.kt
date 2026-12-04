package com.yangxia.app.day

import com.yangxia.app.player.CourseItemDto
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.storage.CachedCourseEntity

/** 本次停播后可按原文手动做的完整项目。不创建第二次开练，不改原时间轴。 */
data class GripRemainder(
    val startId: String, val replacementHash: String, val firstRound: Int,
    val rounds: List<List<CourseItemDto>>, val rest: Int, val breath: String,
    val interrupted: Boolean, val startsNewRound: Boolean,
)

/** -1 表示还未确认无不适。只在当前总结页使用。 */
data class GripPrompt(val guide: GripRemainder, val index: Int = -1)

/** 末次报数有时落在最后一拍开始。改用手动卡时，没走完这一拍不能算一组。 */
internal fun WorkoutSessionState.finishedBeforeSwitch(): List<Int> {
    val events = plan?.timeline?.events ?: return emptyList()
    return playedEventIndices.filter { index ->
        val e = events.getOrNull(index) ?: return@filter false
        !e.isSetFinalRep || e.isTimedMode || e.time + e.beatDur <= elapsedSec
    }
}

internal fun gripRemainder(st: WorkoutSessionState, day: DayView, rows: List<CachedCourseEntity>): GripRemainder? {
    if (!st.early || st.status != WorkoutPhaseStatus.COMPLETED || st.jumped || st.remainingGripText() == null ||
        day.profileId != st.profileId || day.spec.venue != "bw") return null
    val c = st.course ?: return null
    if (c.age !in setOf("a18", "a40") || day.spec.age != c.age || c.source.day != "D" ||
        c.source.half == true || !c.source.variant.isNullOrEmpty() || c.coaching?.part != null || c.coaching?.training == true) return null
    val rule = day.spec.variants.singleOrNull { it.id == "grip" && it.day == "D" && it.move == "superman" } ?: return null
    val breath = rule.breathing?.takeIf { it.isNotBlank() } ?: return null
    val original = rows.singleOrNull { it.courseRecordId == st.courseRecordId && it.snapshotHash == st.courseSnapshotHash } ?: return null
    // 开练后 allowedVariants 锁定原课。这里只核对该次开练仍有效，手动提示不新开 grip 课。
    if (!day.canPlay(original, st.startEventId) || original.half || original.parts != 1 || original.day != "D") return null
    val other = rows.singleOrNull { it.status == "active" && it.variant == "grip" &&
        it.copy(variant = "").sameGroup(original) && it.parts == 1 } ?: return null
    val a = runCatching { checkEnvelope(original, rows) }.getOrNull() ?: return null
    val b = runCatching { checkEnvelope(other, rows) }.getOrNull() ?: return null
    if (listOf(a,b).any { it.week != original.week || it.segment != original.segment || it.day != original.day || it.half } ||
        c.source.week != original.week || c.source.segment != original.segment || a.course != c || b.course.age != c.age || b.course.source != c.source.copy(variant = "grip") ||
        a.templateHash != b.templateHash || b.course.coaching != c.coaching ||
        b.checks.any { it !in a.checks }) return null
    val old = c.blocks.singleOrNull { it.kind == "circuit" } ?: return null
    val replacement = b.course.blocks.singleOrNull { it.kind == "circuit" } ?: return null
    val count = old.rounds?.takeIf { it > 0 } ?: return null
    val rest = old.restBetweenRounds?.takeIf { it > 0 } ?: return null
    val size = old.items.size
    if (c.blocks.size != 1 || b.course.blocks.size != 1 || replacement.rounds != count ||
        replacement.restBetweenRounds != rest || replacement.items.size != size) return null
    val row = old.items.indices.singleOrNull { c.isGripRow(it) } ?: return null
    val swap = replacement.items[row]
    if (rule.order != row + 1 || swap.exercise != rule.move || swap.mode != "reps" || swap.reps == null || swap.reps != rule.reps ||
        rule.evidence.isEmpty() || !swap.quote.containsAll(rule.evidence) || swap.tempo?.start != "up" ||
        swap.tempo.top != null || swap.tempo.bottom != null) return null
    for ((i, item) in replacement.items.withIndex()) {
        if (item.perSide || item.rest != 0 || (item.sets ?: 1) != 1 ||
            when (item.mode) {
                "reps" -> item.reps == null || item.tempo == null
                "timed" -> item.duration == null
                else -> true
            }) return null
        if (i != row && item.copy(quote = old.items[i].quote) != old.items[i]) return null
    }

    // 只接受与整套循环逐轮逐项对齐的连续播放。已经开始的那一项也跳过，不能补整组。
    val events = st.plan?.timeline?.events ?: return null
    if (st.playedEventIndices != events.indices.takeWhile { events[it].time <= st.elapsedSec }) return null
    val groups = events.filter { it.state == "action" }.groupBy { it.phaseGroup }
    if (groups.size != count * size) return null
    var started = 0
    var interrupted = false
    for ((i, group) in groups.entries.withIndex()) {
        val index = i % size
        val beats = group.value
        val end = beats.last()
        if (group.key != "ex-$index-set-${i / size + 1}" || beats.any { it.itemIndex != index } ||
            !end.isSetFinalRep || end.cueType != "rep") return null
        if (beats.first().time <= st.elapsedSec) {
            started++
            interrupted = end.time > st.elapsedSec || (!end.isTimedMode && end.time + end.beatDur > st.elapsedSec)
        }
    }
    val first = started / size
    val rounds = (first until count).map { if (it == first) replacement.items.drop(started % size) else replacement.items }
    if (rounds.none { swap in it }) return null
    return GripRemainder(st.startEventId, other.snapshotHash, first + 1, rounds, rest, breath,
        interrupted, first > 0 && started % size == 0)
}
