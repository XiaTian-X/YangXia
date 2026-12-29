package com.yangxia.app.ui.screens

import com.yangxia.app.player.LiveViewMath
import com.yangxia.app.player.PlayerPlanResultDto
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull

/** 仅用于已确定有领读的按次动作。整组都在领读范围内时没有下一次报数。 */
internal fun guidedRepsText(first: Int? = null): String = when (first) {
    null -> "全程领呼吸，次数只在屏幕上显示。"
    else -> "每组前 $first 次领呼吸，次数只在屏幕上显示。第 ${first + 1} 次起报数。"
}

/** 整节课共用一条说明。按预计算的实际读法区分默认提示音和本人选的前两次。 */
internal fun speechNotice(plan: PlayerPlanResultDto, breathVolume: Int): String? {
    val policy = plan.course.coaching?.speech
    if (policy == null && plan.speech == null) return "原版课程 · 数字和呼吸可能连读"
    if (policy !in setOf("digits", "separate") || plan.speech !in setOf("digits", "separate")) return null
    val timed = plan.timeline.events.any { it.state == "action" && it.isTimedMode }
    val events = plan.timeline.events.filter { it.state == "action" && !it.isTimedMode && it.view.rep != null }
    if (events.isEmpty()) return if (timed) "按秒倒数 · 保留换气提示" else null

    val settings = plan.effectiveSettings
    val lead = settings.breathLead as? JsonPrimitive
    val first = when {
        plan.speech == "digits" -> 0
        lead == JsonPrimitive("all") -> Int.MAX_VALUE
        else -> lead?.takeUnless { it.isString }?.intOrNull?.takeIf { it in 0..60 } ?: return null
    }

    // 交替动作做完时报数可能落在另一侧的第一拍。只看计次归属，不靠当拍是否有人声或侧别推断。
    val items = plan.course.allItems()
    var screenOnly = false
    var hasLaterReps = false
    for (event in events) {
        val rep = event.view.rep ?: return null
        if (event.itemIndex !in items.indices) return null
        if (rep.of > first) hasLaterReps = true
        val n = event.screenCount ?: continue
        if (n != rep.n || n !in 1..first) return null
        val stage = runCatching { LiveViewMath.parseStage(event.phaseGroup) }.getOrNull() ?: return null
        if (stage.kind != "set" || stage.itemIndex != event.itemIndex || stage.set <= 0) return null
        screenOnly = true
    }
    val summary = when {
        first > 0 && !screenOnly -> return null
        first > 0 -> guidedRepsText(first.takeIf { hasLaterReps })
        breathVolume <= 0 -> "逐次报数 · 换气看屏幕"
        settings.breathAfter != "quiet" -> "逐次报数 · 换气用提示音"
        plan.speech == "digits" -> "逐次报数 · 每组前两次用换气提示音"
        else -> "逐次报数 · 换气看屏幕"
    }
    return if (timed) "${summary.removeSuffix("。")} · 按秒动作照常倒数" else summary
}
