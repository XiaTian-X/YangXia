package com.yangxia.app.day

import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.PreSessionCheckDto

/** 始终允许更严格的家人陪护。旧快照缺筛查结论时只能由家人全程陪同。 */
data class SeniorPolicy(val familyRequired: Boolean, val soloAllowed: Boolean) {
    // 暂停恢复和练后整理重新问，至少维持原来的陪护。旧记录不明时要求家人在旁。
    fun retaining(mode: String?) = copy(
        familyRequired = familyRequired || mode !in listOf("solo","accompanied"),
        soloAllowed = soloAllowed && mode == "solo",
    )

    fun allows(mode: String?) = mode == "family" ||
        (!familyRequired && (mode == "accompanied" || (mode == "solo" && soloAllowed)))
}

internal fun DayView.seniorPolicy(course: CourseDto): SeniorPolicy? {
    if (spec.age != "a65" || course.age != "a65") return null
    val guide = course.coaching?.seniorGuide ?: return null
    return SeniorPolicy(state.familyRequired != false, guide.soloAllowed)
}

/** 独处和台阶都由同一个现场选择推导。无家人在旁时台阶是跳过的文字项。 */
internal fun PreSessionCheckDto.fromSupervision(mode: String) = when (condition) {
    "家里没有别人" -> mode == "solo"
    "本次上下台阶陪同" -> mode == "family"
    else -> null
}

internal fun independentChecks(checks: List<PreSessionCheckDto>, senior: Boolean) =
    checks.filter { it.kind == "condition" && (!senior || it.fromSupervision("family") == null) }

internal fun supervisionFits(checks: List<PreSessionCheckDto>, mode: String?) =
    mode != null && checks.filter { it.kind == "condition" }.all { q ->
        q.fromSupervision(mode)?.let { !q.blocks(it) } ?: true
    }
