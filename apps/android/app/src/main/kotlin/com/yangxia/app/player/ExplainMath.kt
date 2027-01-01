package com.yangxia.app.player

import com.yangxia.app.data.VoiceScripts

/**
 * 阶段 9（设计稿"养夏 · 培训期与开下一段设计"的"讲解"）：讲解一屏一次显示要领卡的一项，照讲解进度自动往下走。
 * 受控录音按稿本注册表时间窗切换，其他讲解继续按原文字数分配时间（和核心库 explain.ts 同口径）。
 * 纯计算，不碰界面，JVM 单测核对。
 */
object ExplainMath {
    /** 要领卡五项，照模板 explain.order：呼吸 → 做法 → 要点 → 常见错误 → 发力。 */
    val LABELS = listOf("呼吸", "做法", "要点", "错误", "发力")

    /** T022 的七段讲解、末秒留白和结束边界。保留枚举供既有测试核对；多稿本通过 Voice 元数据驱动。 */
    enum class Window(val start: Int, val tab: Int) {
        STANDARD(0, 0), OTHER_LEVELS(6, 0), HOW(18, 1), POINTS(30, 2), ERRORS(35, 3),
        FORCE(40, 4), REMINDER(43, 4), TAIL(49, 4), END(50, 4),
    }

    data class Voice(
        val text: String,
        val speaking: Boolean = false,
        val window: Window? = null,
        val tab: Int? = window?.tab,
        val ticks: List<Int> = emptyList(),
        val isOtherLevels: Boolean = window == Window.OTHER_LEVELS,
        val isReminderOrLater: Boolean = window != null && window >= Window.REMINDER,
        val hasOtherLevels: Boolean = window != null,
    ) {
        val recorded: Boolean get() = tab != null
    }

    /** 呼吸练习只知道此刻是否在念。不能从静音或朗读停止推断缺引擎、成功念完或短口令一定发声。 */
    fun breathingVoice(paused: Boolean, narrationOn: Boolean, narrating: Boolean): Voice = when {
        paused -> Voice("呼吸练习已暂停")
        narrationOn && narrating -> Voice("正在念这段话", true)
        else -> Voice("请看呼吸要领，跟随节拍练习")
    }

    /**
     * 上层已核对稿本并选择了声音。只有命中后才按对应受控稿本段表走，中途改看文字也保留原进度。
     * 能初始化朗读、停止出声或进入留白都不能证明已播完。
     */
    fun voice(
        state: String?,
        elapsed: Double,
        total: Int,
        paused: Boolean,
        narrationOn: Boolean,
        narrating: Boolean,
        scriptId: String? = null,
    ): Voice {
        val text = "本段看文字，时间照留"
        val pausedText = "讲解已暂停"
        return when (state) {
            "playing", "paused", "finished", "text", "revoked", "waiting" -> {
                val spec = VoiceScripts.byId(scriptId ?: VoiceScripts.DEFAULT_SCRIPT_ID) ?: return Voice(text)
                if (total != spec.totalSeconds || !elapsed.isFinite()) return Voice(text)
                val t = elapsed.coerceAtLeast(0.0)
                val legacyWindow = if (spec.scriptId == VoiceScripts.DEFAULT_SCRIPT_ID) {
                    Window.entries.last { it.start <= t }
                } else null
                val matchedWin = spec.windows.lastOrNull { it.start <= t && t < it.end }
                val inEnd = t >= spec.totalSeconds
                val inTail = !inEnd && t >= spec.tailStart
                val tab = when {
                    inEnd || inTail -> spec.windows.last().tab
                    matchedWin != null -> matchedWin.tab
                    else -> spec.windows.first().tab
                }
                val isOtherLevels = matchedWin?.isOtherLevels == true
                val isReminder = matchedWin?.isReminder == true
                val isReminderOrLater = t >= spec.reminderStart
                val lastIndependentStart = spec.independentSentences.lastOrNull() ?: spec.reminderStart
                val displayText: Pair<String, Boolean> = when {
                    state == "revoked" -> "录音已撤回，本段看文字" to false
                    state == "text" -> text to false
                    state == "finished" -> "讲解已播完" to false
                    state == "waiting" && paused -> "已暂停，继续后先看文字" to false
                    state == "waiting" -> (if (t >= lastIndependentStart) text else "先看文字，等下一句完整讲解") to false
                    state == "paused" || paused -> pausedText to false
                    t >= spec.tailStart -> "讲解末尾留白" to false
                    isReminder -> "正在播放结束提醒" to true
                    else -> "正在播放离线讲解" to true
                }
                val hasOtherLevels = spec.windows.any { it.tab == 0 && it.isOtherLevels }
                Voice(
                    text = displayText.first,
                    speaking = displayText.second,
                    window = legacyWindow,
                    tab = tab,
                    ticks = spec.tickMarks,
                    isOtherLevels = isOtherLevels,
                    isReminderOrLater = isReminderOrLater,
                    hasOtherLevels = hasOtherLevels,
                )
            }
            "muted" -> Voice("语音已静音，本段看文字")
            "builtin" -> Voice("已用内置语音，本段看文字")
            "system" -> if (paused) Voice(pausedText) else Voice("正在念要领", true)
            "systemPaused" -> Voice(pausedText)
            "systemDone" -> Voice("要领念过了，时间照留")
            "systemText" -> Voice(text)
            null -> when {
                !narrationOn -> Voice("本机没有中文语音：只显示，时间照留")
                paused -> Voice(pausedText)
                narrating -> Voice("正在念要领", true)
                else -> Voice(text)
            }
            else -> Voice(text)
        }
    }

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
