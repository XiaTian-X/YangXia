package com.yangxia.app.service

import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.player.TimelineEventDto

internal data class WorkoutBreathCue(val direction: String, val rest: Boolean, val volume: Int)

/**
 * 本地音量在时间轴生成之后才生效。只给原有换气拍补缺失的声音，不解析显示文案、
 * 不增添事件。领呼吸的合读拍与单独人声拍均使用生成器给出的结构化方向。
 */
internal fun workoutBreathCue(
    plan: PlayerPlanResultDto,
    event: TimelineEventDto,
    breathVolume: Int,
    voiceUnavailable: Boolean,
): WorkoutBreathCue? {
    val coaching = plan.course.coaching
    val practice = event.view.practice?.takeIf { event.state == "breathing" && event.isCountJumpBeat }
    val required = practice != null || plan.floor == "pluck" || coaching?.floor == "pluck" ||
        plan.course.age == "a65" || (event.isTimedMode && coaching?.timedFloor == "pluck")
    val volume = if (required) breathVolume.coerceAtLeast(15) else breathVolume
    event.breathPluck?.let { return WorkoutBreathCue(it.direction, it.isRestPhase, volume) }
    if (!required || !voiceUnavailable) return null
    val direction = practice?.phase ?: event.view.breath?.takeIf { event.state == "action" && event.view.lead }
    if (direction != "inhale" && direction != "exhale") return null
    return WorkoutBreathCue(direction, false, volume)
}
