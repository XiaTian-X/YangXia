package com.yangxia.app.player

import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * 纯 Kotlin 60fps 零 JNI 渲染数学层（1:1 逐行复刻 packages/course-core/src/live-view.ts 与 figure-motion.ts）：
 * 跟练播放期间每帧只查内存中的 TimelineDto，绝不跨 QuickJS JNI，
 * 保障小米 6（骁龙 835）丝滑 60fps 并与 contracts/fixtures/golden-player.json 误差 < 1e-4。
 */
object LiveViewMath {

    private val STAGE_RE = Regex("^ex-(\\d+)-(prep|set|rest|breath|explain)(?:-(\\d+))?$")
    // 显示状态、数字、倒数一律读时间轴事件的 view 字段；下面几个正则只做给人看的文字整理（去掉前面的图标、"第 N 次 · "）
    private val STRIP_LEAD_RE = Regex("^[^\\p{L}\\p{N}]+")
    private val REP_PREFIX_RE = Regex("^第 \\d+ 次 · ")
    private val PLUS_ONE_RE = Regex("\\s*\\(\\+1\\)")

    data class StageInfo(val kind: String, val itemIndex: Int, val set: Int)

    fun parseStage(id: String): StageInfo? {
        val m = STAGE_RE.matchEntire(id) ?: return null
        return StageInfo(
            kind = m.groupValues[2],
            itemIndex = m.groupValues[1].toInt(),
            set = m.groupValues[3].toIntOrNull() ?: 0,
        )
    }

    fun eventIndexAt(events: List<TimelineEventDto>, t: Double): Int {
        if (events.isEmpty()) return -1
        var lo = 0
        var hi = events.size - 1
        while (lo < hi) {
            val mid = (lo + hi + 1) ushr 1
            if (events[mid].time <= t) lo = mid else hi = mid - 1
        }
        return if (events[lo].time <= t) lo else 0
    }

    fun stageSpan(tl: TimelineDto, i: Int): Pair<Double, Double> {
        val start = tl.events.getOrNull(tl.stages[i].firstEventIdx)?.time ?: 0.0
        val next = tl.stages.getOrNull(i + 1)
        val end = if (next != null) tl.events.getOrNull(next.firstEventIdx)?.time ?: tl.totalDuration else tl.totalDuration
        return start to end
    }

    /** 查找当前播放时刻所处的段索引（与 v1 编排器 jumpRel 语义一致）。 */
    fun stageIndexAt(tl: TimelineDto, t: Double): Int {
        if (tl.stages.isEmpty()) return -1
        var cur = 0
        for (i in tl.stages.indices) {
            val stTime = tl.events.getOrNull(tl.stages[i].firstEventIdx)?.time ?: 0.0
            if (stTime <= t + 1e-6) cur = i else break
        }
        return cur
    }

    /** 计算「上一段 / 下一段」跳转目标：(targetEventIdx, targetTimeSec)。 */
    fun adjacentStageTarget(tl: TimelineDto, currentSec: Double, delta: Int): Pair<Int, Double>? {
        if (tl.stages.isEmpty() || tl.events.isEmpty()) return null
        val cur = stageIndexAt(tl, currentSec).coerceAtLeast(0)
        val targetStageIdx = (cur + delta).coerceIn(0, tl.stages.lastIndex)
        val evIdx = tl.stages[targetStageIdx].firstEventIdx.coerceIn(0, tl.events.lastIndex)
        return evIdx to tl.events[evIdx].time
    }

    /** 实际播放过的时长（秒）：每个播放过的拍子到下一拍的间隔相加，跳过的、没播的不算。 */
    fun playedSeconds(tl: TimelineDto, played: List<Int>): Double {
        val ev = tl.events
        var sum = 0.0
        for (i in played.toSet()) {
            if (i < 0 || i >= ev.size) continue
            val next = if (i + 1 < ev.size) ev[i + 1].time else tl.totalDuration
            sum += (next - ev[i].time).coerceAtLeast(0.0)
        }
        return sum
    }

    private fun stripLead(s: String): String = s.replace(STRIP_LEAD_RE, "").trim()

    /** 领呼的拍子说"吸气""呼气"，别的照呼吸提示文字（去掉前面的图标）。 */
    private fun breathPhrase(ev: TimelineEventDto): String =
        if (ev.view.lead) (if (ev.view.breath == "inhale") "吸气" else "呼气") else stripLead(ev.breathText)

    internal fun tempoSeconds(item: CourseItemDto?, tempo: String?): String {
        val tp = item?.tempo ?: return ""
        val sec = when (tempo) {
            "down" -> tp.down
            "up" -> tp.up
            "top" -> tp.top
            "bottom" -> tp.bottom
            else -> null
        }
        return if (sec != null && sec > 0) sec.tempoSecondsText() else ""
    }

    private fun sideDose(item: CourseItemDto): String? = when {
        item.mode == "alternating" -> "交替每侧 ${item.reps} 次"
        !item.perSide -> null
        item.mode == "timed" -> "每侧 ${item.duration} 秒"
        else -> "每侧 ${item.reps} 次"
    }

    internal fun tempoText(item: CourseItemDto): String {
        val tp = item.tempo
        val dose = sideDose(item)
        if (item.mode == "timed" || tp == null) return dose ?: "${item.duration ?: ""} 秒"
        if (item.mode == "alternating") return "$dose · 伸 ${tp.up.tempoSecondsText()}、收 ${tp.down.tempoSecondsText()}"
        val parts = tp.ordered(
            up = "起 ${tp.up.tempoSecondsText()}",
            top = tp.top?.takeIf { it > 0 }?.let { "停 ${it.tempoSecondsText()}" },
            down = "下 ${tp.down.tempoSecondsText()}",
            bottom = tp.bottom?.takeIf { it > 0 }?.let { "停 ${it.tempoSecondsText()}" },
        )
        val count = dose ?: "${item.reps ?: ""} 次"
        return "$count · ${parts.joinToString("、")}"
    }

    private fun setTotalOf(tl: TimelineDto, itemIndex: Int): Int =
        tl.stages.count { s -> parseStage(s.id)?.let { it.kind == "set" && it.itemIndex == itemIndex } == true }

    /** 休息段一共几秒（4 秒以下的休息没有，按时长算）。 */
    private fun restSeconds(tl: TimelineDto, stageIndex: Int): Int? {
        val st = tl.stages.getOrNull(stageIndex) ?: return null
        return tl.events.getOrNull(st.firstEventIdx)?.view?.restTotal
    }

    fun liveFrame(course: CourseDto, tl: TimelineDto, idx: Int, t: Double): LiveFrame {
        val items = course.allItems()
        if (tl.events.isEmpty() || tl.stages.isEmpty()) {
            return LiveFrame("prep", "", "", "", "", "", 0.0, null, "", "", "", null, 0, 0, 0.0)
        }
        val ev = tl.events[idx.coerceIn(0, tl.events.lastIndex)]
        val stageIndex = tl.stages.indexOfFirst { it.id == ev.phaseGroup }.coerceAtLeast(0)
        val info = parseStage(tl.stages[stageIndex].id) ?: StageInfo("set", ev.itemIndex, 1)
        val nextOfStage = tl.stages.getOrNull(stageIndex + 1)?.let { parseStage(it.id) }
        val itemIndex = if (ev.state == "prep" && info.kind == "rest" && nextOfStage != null) nextOfStage.itemIndex else info.itemIndex
        val item = items.getOrNull(itemIndex)
        val units = course.units()
        val unit = units.getOrElse(info.itemIndex) { "组" }
        val total = setTotalOf(tl, info.itemIndex).coerceAtLeast(1)
        val head = "${itemIndex + 1} / ${items.size}"
        val side = if (ev.view.sideSwitch) null else ev.view.side
        val (start, end) = stageSpan(tl, stageIndex)
        val breath = ev.view.breath
        val breathWord = when (breath) {
            "inhale" -> "吸气"
            "exhale" -> "呼气"
            else -> ""
        }

        var title = item?.name ?: ""
        var sub = ""
        var big = ""
        var small = ""
        var over = ""
        var ring = 0.0
        var phase = ""
        var phaseSec = ""

        when {
            ev.state == "rest" -> {
                val all = restSeconds(tl, stageIndex) ?: max(1, (end - start).roundToInt())
                val sec = ev.view.secLeft
                title = if (tl.stages[stageIndex].label == "换项休") "换项休息" else "${unit}间休息"
                sub = if (unit == "轮" && tl.stages[stageIndex].label == "换项休") {
                    "$head · 这一轮的${items.getOrNull(info.itemIndex)?.name ?: "动作"}做完了"
                } else {
                    "$head · 第 ${info.set} ${unit}做完了"
                }
                phase = stripLead(ev.breathText)
                if (sec != null) {
                    val leftSec = max(0.0, sec.toDouble() - max(0.0, t - ev.time))
                    over = "还剩"
                    big = ceil(leftSec - 0.001).toInt().coerceAtLeast(0).toString()
                    small = "秒，共 $all 秒"
                    ring = (leftSec / all.toDouble()).coerceIn(0.0, 1.0)
                } else {
                    over = stripLead(ev.label)
                    big = ev.view.count?.toString() ?: ""
                    ring = 0.0
                }
            }
            ev.state == "breathing" && ev.view.practice != null -> {
                // 开头的呼吸练习：圈里是这一口还剩几秒，环按这一口走了多少（1:1 复刻 live-view.ts）
                val p = ev.view.practice
                val b = course.coaching?.breathing
                val all = (if (p.phase == "inhale") b?.inhale else b?.exhale) ?: p.secLeft
                val leftSec = max(0.0, p.secLeft.toDouble() - max(0.0, t - ev.time))
                title = "呼吸练习"
                sub = "第 ${p.n} / ${p.of} 次"
                over = if (p.phase == "inhale") "吸气" else "呼气"
                big = ceil(leftSec - 0.001).toInt().coerceAtLeast(0).toString()
                small = "秒"
                ring = (1.0 - leftSec / max(1, all).toDouble()).coerceIn(0.0, 1.0)
                phase = b?.posture ?: ""
            }
            ev.state == "explain" && ev.view.explain != null -> {
                // 讲解：要领卡由画面按 itemIndex 从课程里读；圈里是这一段还剩几秒
                val x = ev.view.explain
                val leftSec = max(0.0, x.secLeft.toDouble() - max(0.0, t - ev.time))
                title = items.getOrNull(x.itemIndex)?.name ?: ""
                sub = "$head · 讲解"
                over = "讲解"
                big = ceil(leftSec - 0.001).toInt().coerceAtLeast(0).toString()
                small = "秒，共 ${x.total} 秒"
                ring = (leftSec / max(1, x.total).toDouble()).coerceIn(0.0, 1.0)
            }
            ev.state == "prep" -> {
                sub = "$head · 准备"
                title = item?.name ?: ""
                big = ev.view.count?.toString() ?: ""
                over = if (big.isNotEmpty()) "" else "准备"
                phase = stripLead(ev.label)
            }
            ev.view.sideSwitch -> {
                sub = "$head · 第 ${info.set} / $total $unit"
                over = "换边"
                big = ev.view.side ?: ""
                small = "不休息"
                ring = 0.0
                phase = stripLead(ev.label)
            }
            ev.isTimedMode -> {
                val done = ev.view.done
                val leftNum = ev.view.secLeft ?: 0
                val sideText = when {
                    side != null -> " · $side"
                    done && item?.perSide == true -> " · 两侧做完"
                    else -> ""
                }
                sub = "$head · 第 ${info.set} / $total $unit$sideText"
                big = leftNum.toString()
                small = "秒"
                ring = if (done) 1.0 else (1.0 - (ev.timedProgressRatio ?: 1.0)).coerceIn(0.0, 1.0)
                phase = if (done) stripLead(ev.label) else breathPhrase(ev)
            }
            else -> {
                val r = ev.view.rep?.n ?: 0
                val n = ev.view.rep?.of ?: (item?.reps ?: 0)
                val group = "$head · 第 ${info.set} / $total $unit"
                sub = if (item?.alternate != null && side != null) "$side · $group" else group + (side?.let { " · $it" } ?: "")
                big = r.toString()
                small = "/ $n"
                ring = if (n > 0) min(1.0, r.toDouble() / n.toDouble()) else 0.0
                val lbl = stripLead(ev.label).replace(REP_PREFIX_RE, "").replace(PLUS_ONE_RE, "")
                phase = if (breathWord.isNotEmpty() && !lbl.contains(breathWord)) "$lbl · $breathWord" else lbl
                phaseSec = tempoSeconds(item, ev.view.tempo)
            }
        }

        val nextStage = tl.stages.getOrNull(stageIndex + 1)
        val after = tl.stages.getOrNull(stageIndex + 2)
        val nInfo = nextStage?.let { parseStage(it.id) }
        fun describe(s: StageInfo): String =
            if (s.itemIndex == info.itemIndex) "第 ${s.set} $unit" else "下一个：${items.getOrNull(s.itemIndex)?.name ?: ""}"

        val next = when {
            ev.state == "prep" && nextOfStage != null && nextOfStage.kind == "set" && info.kind != "set" ->
                "${items.getOrNull(nextOfStage.itemIndex)?.name ?: ""} · 第 ${nextOfStage.set} ${units.getOrElse(nextOfStage.itemIndex) { "组" }}"
            nextStage == null || nInfo == null -> "最后一段，做完就练完了"
            nInfo.kind == "explain" -> "讲解：${items.getOrNull(nInfo.itemIndex)?.name ?: ""}"
            nInfo.kind == "prep" -> "${items.getOrNull(nInfo.itemIndex)?.name ?: ""} · 第 ${if (nInfo.set != 0) nInfo.set else 1} ${units.getOrElse(nInfo.itemIndex) { "组" }}"
            nInfo.kind == "rest" -> {
                val (a, b) = stageSpan(tl, stageIndex + 1)
                val aInfo = after?.let { parseStage(it.id) }
                val rSec = restSeconds(tl, stageIndex + 1) ?: (b - a).roundToInt()
                val tail = when {
                    aInfo == null -> ""
                    aInfo.itemIndex == info.itemIndex -> "，然后第 ${aInfo.set} $unit"
                    else -> "，然后：${items.getOrNull(aInfo.itemIndex)?.name ?: ""}"
                }
                "休息 $rSec 秒$tail"
            }
            else -> describe(nInfo)
        }

        val nextItem = if (ev.state == "rest" && nInfo != null && nInfo.kind != "rest") {
            items.getOrNull(nInfo.itemIndex)?.let { ni ->
                LiveNextItem(
                    name = ni.name,
                    detail = tempoText(ni),
                    sideDose = sideDose(ni),
                    set = "第 ${if (nInfo.set != 0) nInfo.set else 1} / ${setTotalOf(tl, nInfo.itemIndex).coerceAtLeast(1)} ${units.getOrElse(nInfo.itemIndex) { "组" }}",
                    itemIndex = nInfo.itemIndex,
                )
            }
        } else null

        return LiveFrame(
            mode = ev.state,
            title = title,
            sub = sub,
            big = big,
            small = small,
            over = over,
            ring = ring,
            breath = breath,
            phase = phase,
            phaseSec = phaseSec,
            next = next,
            nextItem = nextItem,
            itemIndex = itemIndex,
            stageIndex = stageIndex,
            left = max(0.0, tl.totalDuration - t),
        )
    }

    /** 1:1 复刻 packages/course-core/src/figure-motion.ts 的 spanAt + motionAt + motionProgress。 */
    fun spanAt(spans: List<MotionSpanDto>, t: Double): MotionSpanDto? {
        if (spans.isEmpty()) return null
        var lo = 0
        var hi = spans.size - 1
        while (lo <= hi) {
            val mid = (lo + hi) ushr 1
            val s = spans[mid]
            if (t < s.start) hi = mid - 1
            else if (t >= s.end) lo = mid + 1
            else return s
        }
        val last = spans.last()
        return if (t >= last.end) last else null
    }

    fun usableClip(course: CourseDto, item: CourseItemDto?, clips: Map<String, MotionClipMetaDto>): MotionClipMetaDto? {
        val fig = item?.figure
        if (course.source.plan.isNullOrBlank() || fig.isNullOrBlank()) return null
        val clip = clips[fig] ?: return null
        if (!clip.exercises.contains(item.exercise) || clip.frames <= 0) return null
        if (item.mode != "timed") {
            val p = clip.phases ?: return null
            if (p["up"] == null || p["down"] == null || item.tempo == null) return null
            if (p.values.any { it.size != 2 || !it[0].isFinite() || !it[1].isFinite() }) return null
            return clip
        }
        // 循环用时长算帧，即使有 hold 也不能略过时长检查。
        if (clip.loop) return clip.takeIf { it.dur.isFinite() && it.dur > 0.0 }
        return clip.takeIf { it.hold?.isFinite() == true }
    }

    fun motionAt(
        tl: TimelineDto,
        course: CourseDto,
        clips: Map<String, MotionClipMetaDto>,
        t: Double,
    ): FigureFrame? {
        val span = spanAt(tl.motion, t) ?: return null
        val item = course.allItems().getOrNull(span.itemIndex) ?: return null
        val clip = usableClip(course, item, clips) ?: return null
        val n = clip.frames.toDouble()

        fun endOf(seg: List<Double>): Double = seg[0] + seg[1]
        fun startPose(): Double =
            if (item.mode == "timed") clip.hold ?: 0.0
            else clip.phases!![item.tempo!!.start]!![0]

        fun lastPose(): Double =
            if (item.mode == "timed") clip.hold ?: 0.0
            else endOf(clip.phases!![if (item.tempo!!.start == "up") "down" else "up"]!!)

        fun phaseFrame(phase: String, progress: Double): Double {
            val p = clip.phases!!
            val seg = p[phase]
            if (seg != null) return seg[0] + seg[1] * progress
            return endOf(if (phase == "top") p["up"]!! else p["down"]!!)
        }

        fun previewFrame(elapsed: Double): Double {
            if (item.mode == "timed") return if (clip.loop) (max(0.0, elapsed) / clip.dur) * n else (clip.hold ?: 0.0)
            val tp = item.tempo!!
            val active = tp.ordered(
                up = "up" to tp.up, top = tp.top?.takeIf { it > 0.0 }?.let { "top" to it },
                down = "down" to tp.down, bottom = tp.bottom?.takeIf { it > 0.0 }?.let { "bottom" to it },
            )
            val cycle = active.sumOf { it.second }
            if (cycle <= 0.0 || active.isEmpty()) return startPose()
            var dt = max(0.0, elapsed) % cycle
            for ((ph, dur) in active) {
                if (dt < dur) return phaseFrame(ph, dt / dur)
                dt -= dur
            }
            return phaseFrame(active.last().first, 1.0)
        }

        val rawFrame = when (span.kind) {
            "phase" -> {
                if (item.mode == "timed") return null
                val len = span.end - span.start
                val progress = if (len > 0.0) ((t - span.start) / len).coerceIn(0.0, 1.0) else 1.0
                phaseFrame(span.phase ?: "up", progress)
            }
            "timed" -> {
                if (item.mode != "timed") return null
                if (clip.loop) ((t - span.start) / clip.dur) * n else (clip.hold ?: 0.0)
            }
            "preview" -> previewFrame(t - span.start)
            else -> if (span.pose == "last") lastPose() else startPose()
        }
        if (!rawFrame.isFinite()) return null
        val wrapped = ((rawFrame % n) + n) % n
        val ip = clip.lottieIp
        val op = clip.lottieOp ?: n
        val lottieProgress = ((wrapped - ip) / max(1e-6, op - ip)).toFloat().coerceIn(0f, 1f)

        if (!lottieProgress.isFinite()) return null
        val staticHold = item.mode == "timed" && !clip.loop
        return FigureFrame(
            clip = item.figure!!,
            frame = wrapped,
            lottieProgress = lottieProgress,
            note = span.note,
            perSide = item.perSide,
            itemIndex = span.itemIndex,
            isAnimatedPreview = span.kind == "preview" && !staticHold,
            isStaticHold = staticHold,
        )
    }

    /** 架构 6.4 & settings.ts:96 安全下限：存在安全下限时换气提示音音量强制 ≥ 15。 */
    fun enforceSafetyFloor(settings: PlaybackSettingsDto, floor: String?): PlaybackSettingsDto {
        if (floor != "pluck") return settings
        return settings.copy(
            breathAfter = "pluck",
            breathVolume = max(15, settings.breathVolume),
        )
    }
}
