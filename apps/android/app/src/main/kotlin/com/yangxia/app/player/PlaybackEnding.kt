package com.yangxia.app.player

private const val OLD_END = "全部完成"

/**
 * 旧服务端预计算与旧断点可能仍在本机。只改交给播放器的副本，不重新编排已开练的课。
 * 旧末拍数字已经按原词表分词，原样留下前面的数字词元，不能把呼吸拍或普通组末一并处理。
 */
internal fun PlayerPlanResultDto.forPlayback(): PlayerPlanResultDto {
    val end = timeline.events.lastOrNull() ?: return this
    if (end.state != "action" || end.cueType != "rep" || !end.isSetFinalRep) return this
    val count = end.view.rep?.takeIf { it.n > 0 && it.n == it.of }?.n
    val number = when {
        end.voice == OLD_END -> null
        count != null && end.voice == "$count，$OLD_END" -> count.toString()
        else -> return this
    }
    val items = course.allItems()
    val item = items.getOrNull(end.itemIndex) ?: return this
    val label = when {
        end.isTimedMode -> "${item.name} · 计时结束"
        item.mode == "alternating" && item.reps != null -> "两侧各 ${item.reps} 次"
        count != null -> "第 $count 次"
        else -> return this
    }
    val last = end.copy(
        voice = number,
        voiceTokens = if (number == null) null else end.voiceTokens?.dropLastWhile { it == OLD_END },
        label = label,
        tag = if (end.isTimedMode && end.tag.endsWith("完成)")) end.tag.removeSuffix("完成)") + ")" else end.tag,
        breathText = if (end.breathText == "🔔 完成一次") "最后一次" else end.breathText,
        // 旧版只有服务端的完整事件带字幕，安卓实时显示的组次和左右来自结构化字段。
        srtText = end.srtText?.let {
            val (sets, unit) = course.plannedPerItem()[end.itemIndex]
            val action = if (items.size == 1) item.name else "动作 ${end.itemIndex + 1}/${items.size} · ${item.name}"
            val side = if (item.perSide) " · 右侧" else ""
            val prefix = "【$action · 第$sets/$sets$unit$side】"
            prefix + when {
                end.isTimedMode && item.duration != null -> "计时结束（${item.duration} 秒）"
                item.mode == "alternating" -> "$label（共 $count 次）"
                count != null -> "第 $count/$count 次"
                else -> label
            }
        },
    )
    val events = timeline.events.toMutableList()
    events[events.lastIndex] = last
    return copy(timeline = timeline.copy(events = events))
}
