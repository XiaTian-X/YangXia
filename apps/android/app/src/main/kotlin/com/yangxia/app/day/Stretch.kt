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
    val name: String, val text: String, val breathing: String, val perSide: Boolean,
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

internal fun DayView.afterPractice(rows: List<CachedCourseEntity>): StretchSequence? {
    // 非训练日仍可能允许散步等放松，但不能沿用之前完成的训练日整理。
    if (state.blocked || state.cannotRelax) return null
    val starts = state.starts.sortedBy { it.part }
    val first = starts.firstOrNull() ?: return null
    // 拆课每部分练完都要整理。只认从第一部分起连续完成的记录，不改整课计数。
    if (starts.size > first.parts || state.allowedVariants?.contains(first.variant) == false) return null
    val course = rows.singleOrNull { it.profileId == profileId && it.courseRecordId == first.courseRecordId } ?: return null
    for ((index, start) in starts.withIndex()) {
        if (start.part != index + 1 || start.parts != first.parts || start.id !in state.completedStartIds) return null
        if (rows.none { it.status == "active" && it.sameGroup(course) && it.courseRecordId == start.courseRecordId &&
                it.batchId == start.batchId && it.variant == start.variant && it.half == start.half &&
                it.part == start.part && it.parts == start.parts }) return null
    }
    return spec.stretches[course.day] ?: spec.stretches["all"]
}
