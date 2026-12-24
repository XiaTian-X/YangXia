package com.yangxia.app.day

import com.yangxia.app.storage.CachedCourseEntity
import kotlinx.serialization.Serializable

@Serializable
data class StretchSequence(val source: String, val notes: List<String>, val steps: List<StretchStep>) {
    fun ordered(): List<StretchPosition> {
        require(source.isNotBlank() && steps.isNotEmpty())
        return steps.flatMap { step ->
            require(step.name.isNotBlank() && step.text.isNotBlank() && (step.seconds ?: 1) > 0)
            if (step.perSide) listOf(StretchPosition(step,1), StretchPosition(step,2))
            else listOf(StretchPosition(step,0))
        }
    }
}

@Serializable
data class StretchStep(
    val name: String, val text: String, val breathing: String = "", val perSide: Boolean = false,
    val seconds: Int? = null, val sideLabel: String? = null,
    val inhaleSeconds: Int = 0, val exhaleSeconds: Int = 0,
) {
    fun phase(elapsed: Int): String {
        if (inhaleSeconds <= 0 || exhaleSeconds <= 0) return ""
        return if (elapsed % (inhaleSeconds + exhaleSeconds) < inhaleSeconds) "吸气" else "呼气"
    }
}

data class StretchPosition(val step: StretchStep, val side: Int) {
    val title get() = step.name + when (side) {
        1 -> " · 第一侧"
        2 -> " · 换另一侧"
        else -> ""
    }
}

internal fun Readiness.warmupText(step: StretchStep): String =
    if (age in setOf("a18", "a40") && step.name == "猫牛式" && "站姿版" !in step.text)
        "跪姿不适先停止，请联网刷新，查看本成品的替代做法。\n${step.text}"
    else step.text

internal fun DayView.completedPart(rows: List<CachedCourseEntity>): CachedCourseEntity? {
    // 非训练日仍可能允许散步等放松，但不能沿用之前完成的训练日整理。
    if (state.blocked || state.cannotRelax) return null
    val starts = state.starts.sortedBy { it.part }
    val first = starts.firstOrNull() ?: return null
    // 拆课每部分练完都要整理。只认从第一部分起连续完成的记录，不改整课计数。
    if (starts.size > first.parts || state.allowedVariants?.contains(first.variant) == false) return null
    val course = rows.singleOrNull { it.profileId == profileId && it.courseRecordId == first.courseRecordId } ?: return null
    if (!permitsCourse(course)) return null
    for ((index, start) in starts.withIndex()) {
        if (start.part != index + 1 || start.parts != first.parts || start.id !in state.completedStartIds) return null
        if (rows.none { it.status == "active" && it.sameGroup(course) && it.courseRecordId == start.courseRecordId &&
                it.batchId == start.batchId && it.variant == start.variant && it.half == start.half &&
                it.part == start.part && it.parts == start.parts }) return null
    }
    return rows.singleOrNull { it.courseRecordId == starts.last().courseRecordId && permitsCourse(it) }
}

/** 按实际版本筛选，不能把训练单的日名字母直接当作本次动作。 */
internal fun Readiness.guided(row: CachedCourseEntity): Boolean {
    if (row.day == "B+C") return false
    val variants = schedule?.guideVariants ?: listOf("")
    if (row.variant !in variants || row.variant.startsWith("minimum-") || row.variant in equipmentVariants || row.variant == "grip") return false
    // 只有完整的首部分可以沿用自带热身的有氧；其余部分缺少独立组合依据。
    if (schedule != null && row.day == "D" && venue in listOf("bw", "home") && (row.half || row.part != 1 || row.variant.isNotEmpty())) return false
    return true
}

internal fun DayView.afterPractice(rows: List<CachedCourseEntity>): StretchSequence? {
    val row = completedPart(rows) ?: return null
    if (!spec.guided(row) || state.calendar?.stretched?.contains(row.courseRecordId) == true) return null
    return spec.stretches[row.day] ?: spec.stretches["all"]
}

internal data class Preparation(
    val sequence: StretchSequence?,
    val manualBefore: String?,
    val specific: String?,
)

internal fun Readiness.preparation(
    row: CachedCourseEntity, exercises: List<String>, follow: List<Pair<String,String>> = emptyList(),
): Preparation {
    if (!guided(row)) return Preparation(null, null, null)
    val sequence = (warmups[row.day] ?: warmups["all"])?.takeIf { runCatching { it.ordered() }.isSuccess }
    // 青少年跳跃可能已替换为踏步，或按本次课程减量。只提示当前部分实际下发的项目。
    val before = if (row.part != 1 || row.variant == "pe") null
        else if (age == "a13") follow.firstOrNull { it.first == "跳跃组" || it.first == "快速高抬膝踏步" }
            ?.takeIf { it.second.isNotBlank() }
            ?.let { (name, reason) -> "先核对本次省略条件。$name · $reason" }
        else schedule?.manualBefore?.get(row.day)?.takeUnless { row.half }
    val specific = schedule?.specific?.takeIf {
        if (venue == "gym") row.part == 1 && exercises.firstOrNull() in schedule.specificMoves else row.day != "D" && exercises.any { it in schedule.specificMoves }
    }
    return Preparation(sequence, before, specific)
}

internal fun Readiness.manualAfter(row: CachedCourseEntity, follow: List<Pair<String,String>> = emptyList()): String? {
    // 半量跳过有氧、平衡和上下台阶。器械替代影响整理匹配，不改变当次保留的有氧。
    if (row.half || row.part != row.parts) return null
    if (venue == "gym") return follow.firstOrNull { it.first == "坡度快走或椭圆机" || it.first == "D5 有氧" }
        ?.takeIf { it.second.isNotBlank() }
        ?.let { (name, reason) -> "$name · $reason" }
    return schedule?.manualAfter?.get(row.day)?.takeIf { guided(row) }
}

internal fun StretchSequence.durationHint(): String {
    val steps = ordered()
    val timed = steps.sumOf { it.step.seconds ?: 0 }
    val manual = steps.count { it.step.seconds == null }
    return listOfNotNull(
        if (timed > 0) "计时 ${timed} 秒" else null,
        if (manual > 0) "手动 ${manual} 项" else null,
    ).joinToString(" · ")
}

/** 单独保存提示，不把专项热身作为练过的一组写入时间轴。 */
internal fun Readiness.specificPrompts(row: CachedCourseEntity, exercises: List<String>): Map<Int, String> {
    val text = preparation(row, exercises).specific?.takeIf { it.isNotBlank() } ?: return emptyMap()
    val moves = schedule?.specificMoves.orEmpty()
    return exercises.indices.filter { i ->
        if (venue == "gym") i == 0 else exercises[i] in moves
    }.associateWith { text }
}
