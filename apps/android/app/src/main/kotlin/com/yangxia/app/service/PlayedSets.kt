package com.yangxia.app.service

import com.yangxia.app.player.TimelineEventDto
import kotlinx.serialization.Serializable

/** 计时和左右交替另有结束提示。普通计次要等最后一拍做完。 */
internal fun TimelineEventDto.completionTime() = time + if (isTimedMode || view.done) 0.0 else beatDur

/** 只在跳段和结束时结算。回看保留已完成的组，向前跳不补算。 */
@Serializable
data class PlayedSets(
    val from: Int = 0,
    val earned: Set<Int> = emptySet(),
) {
    fun finish(events: List<TimelineEventDto>, elapsed: Double): Set<Int> = buildSet {
        addAll(earned)
        for (i in from until events.size) {
            val e = events[i]
            if (e.time > elapsed) break
            if (e.isSetFinalRep && e.cueType == "rep" && e.completionTime() <= elapsed) add(i)
        }
    }

    fun jump(events: List<TimelineEventDto>, elapsed: Double, target: Int) =
        PlayedSets(target, finish(events, elapsed))
}

internal fun WorkoutSessionState.finishedIndices() =
    sets.finish(plan?.timeline?.events.orEmpty(), elapsedSec).toList()
