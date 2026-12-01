package com.yangxia.app.player

/**
 * 阶段 9（设计稿"养夏 · 培训期与开下一段设计"的"讲解"）：讲解一屏一次显示要领卡的一项，照讲解进度自动往下走。
 * 每一项占的时间照念的字数分（和核心库 explain.ts 算讲解时长同一个口径：不算空白，标点照算），开头、末尾的提醒各占自己的字数。
 * 纯计算，不碰界面，JVM 单测核对。
 */
object ExplainMath {
    /** 要领卡五项，照模板 explain.order：呼吸 → 做法 → 要点 → 常见错误 → 发力。 */
    val LABELS = listOf("呼吸", "做法", "要点", "错误", "发力")

    data class Section(val index: Int, val text: String)

    private fun chars(s: String): Int = s.codePoints().filter { !Character.isWhitespace(it) }.count().toInt()

    /** 五项的原文（空的项也留位置，标签不跳）。 */
    fun sections(c: CuesDto): List<Section> = listOf(c.breath.orEmpty(), c.how, c.points, c.errors, c.force)
        .mapIndexed { i, t -> Section(i, t.trim()) }

    /**
     * 讲到第几项（0–4）。`elapsed` 是这一段讲解已经走了几秒，`total` 是这一段一共几秒。
     * 开头提醒的时间算在第一项之前（显示第一项），末尾提醒的时间算在最后一项（显示发力）。
     */
    fun activeIndex(c: CuesDto, reminders: List<ReminderDto>, elapsed: Double, total: Int): Int {
        val start = reminders.filter { it.at == "start" }.sumOf { chars(it.text) }
        val end = reminders.filter { it.at == "end" }.sumOf { chars(it.text) }
        val parts = sections(c).map { chars(it.text) }
        val all = start + parts.sum() + end
        if (all <= 0 || total <= 0) return 0
        val at = (elapsed.coerceIn(0.0, total.toDouble()) / total) * all
        var acc = start.toDouble()
        for (i in parts.indices) {
            if (parts[i] == 0) continue
            acc += parts[i]
            if (at < acc) return i
        }
        return parts.indexOfLast { it > 0 }.coerceAtLeast(0)
    }

    /** 呼吸节奏原文里的一步：吸气的标蓝、呼气的标橙，其余（停住、换一口气）不标颜色。 */
    data class BreathStep(val text: String, val kind: String) // "inhale" | "exhale" | "calm"

    /**
     * 呼吸节奏原文照"→"分步；最后一步里第一个句号之后的话（"第 3 周起……"这类补充）单独放到下面，不算一步。
     * 没有"→"的整段当一步。
     */
    fun breathSteps(breath: String): Pair<List<BreathStep>, String> {
        val raw = breath.split("→").map { it.trim() }.filter { it.isNotEmpty() }
        if (raw.isEmpty()) return emptyList<BreathStep>() to ""
        var note = ""
        val steps = raw.toMutableList()
        val last = steps.last()
        val cut = last.indexOf('。')
        if (cut in 0 until last.length - 1) {
            steps[steps.lastIndex] = last.substring(0, cut)
            note = last.substring(cut + 1).trim()
        } else steps[steps.lastIndex] = last.trimEnd('。')
        return steps.map { t ->
            BreathStep(t.trim().trimEnd('；', '。'), when {
                t.startsWith("吸") -> "inhale"
                t.startsWith("呼") -> "exhale"
                else -> "calm"
            })
        } to note
    }

    /** 要点、常见错误照"；"分条。 */
    fun bullets(s: String): List<String> = s.split('；', ';').map { it.trim().trimEnd('。') }.filter { it.isNotEmpty() }
}
