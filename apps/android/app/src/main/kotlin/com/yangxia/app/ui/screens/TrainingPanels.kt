package com.yangxia.app.ui.screens

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.ExplainMath
import com.yangxia.app.player.FigureFrame
import com.yangxia.app.player.LiveFrame
import com.yangxia.app.ui.theme.YangXiaColors
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.min

// 阶段 9（设计稿"养夏 · 培训期与开下一段设计"的"呼吸练习""讲解"）：培训期的课开头的呼吸练习一屏、每个动作第一组前的讲解一屏。
// 竖屏一列、横屏三列；控制（上一段、暂停、下一段、结束）和普通跟练同一套。

/** 跟练页共用的控制和状态，两屏都要。 */
data class TrainingChrome(
    val fills: List<Float>,
    val leftText: String,
    val isPaused: Boolean,
    val canNextStage: Boolean,
    /** 讲解、呼吸练习的原文念不念（本机有中文语音）；不念就只显示，时间照留。 */
    val narrationOn: Boolean,
    val onTogglePause: () -> Unit,
    val onPrevStage: () -> Unit,
    val onNextStage: () -> Unit,
    val onFinish: () -> Unit,
    /** 这一刻正在念（念完、暂停以后不再写"正在念"）。 */
    val narrating: Boolean = false,
    val manual: (() -> Unit)? = null,
)

@Composable
private fun TrainingChip(text: String) {
    Text(
        text,
        color = YangXiaColors.WorkoutGround,
        fontSize = 12.sp,
        fontWeight = FontWeight.Bold,
        modifier = Modifier.clip(RoundedCornerShape(50)).background(YangXiaColors.WorkoutAccent).padding(horizontal = 7.dp, vertical = 1.dp),
    )
}

@Composable
private fun PanelHeader(chip: String, sub: String, title: String, chrome: TrainingChrome, titleSp: Int = 19) {
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().testTag("training-header")) {
        Column(modifier = Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                TrainingChip(chip)
                Text(sub, color = YangXiaColors.WorkoutInkMuted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Text(title, color = YangXiaColors.WorkoutInk, fontSize = titleSp.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        LeftClock(chrome.leftText, chrome.manual)
        Spacer(Modifier.width(8.dp))
        EndButton(chrome.onFinish)
    }
}

@Composable
private fun Controls(chrome: TrainingChrome, compact: Boolean) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        StageButton("上一段", true, chrome.onPrevStage, Modifier.weight(1f), height = if (compact) 52.dp else 58.dp)
        PauseButton(chrome.isPaused, chrome.onTogglePause, Modifier.weight(1.5f), height = if (compact) 54.dp else 62.dp)
        StageButton("下一段", chrome.canNextStage, chrome.onNextStage, Modifier.weight(1f), height = if (compact) 52.dp else 58.dp)
    }
}

@Composable
private fun LandscapeControls(chrome: TrainingChrome) {
    Column(modifier = Modifier.fillMaxHeight(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
            LeftClock(chrome.leftText, chrome.manual)
            EndButton(chrome.onFinish)
        }
        Spacer(Modifier.weight(1f))
        PauseButton(chrome.isPaused, chrome.onTogglePause, height = 70.dp)
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            StageButton("上一段", true, chrome.onPrevStage, Modifier.weight(1f), height = 48.dp)
            StageButton("下一段", chrome.canNextStage, chrome.onNextStage, Modifier.weight(1f), height = 48.dp)
        }
        ShortSafety()
    }
}

@Composable
private fun ShortSafety() {
    Text(
        "未经专业审核，不是医学建议。疼、头晕、胸闷马上停下。",
        color = Color(0xFFC9D4CD),
        fontSize = 12.sp,
        lineHeight = 17.sp,
        modifier = Modifier.fillMaxWidth().testTag("workout-safety"),
    )
}

@Composable
private fun NextLine(next: String) {
    if (next.isBlank()) return
    Row(modifier = Modifier.fillMaxWidth().testTag("workout-next-card"), horizontalArrangement = Arrangement.SpaceBetween) {
        Text("接下来", color = YangXiaColors.WorkoutInkMuted, fontSize = 13.sp)
        Text(next, color = YangXiaColors.WorkoutInk, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(start = 10.dp))
    }
}

@Composable
private fun VoiceLine(narrationOn: Boolean, narrating: Boolean, onText: String, doneText: String, offText: String, trailing: (@Composable () -> Unit)? = null) {
    // 三种：正在念（绿点）；本机能念、这会儿没在念（念完了、暂停过）；本机没有中文语音（只显示）
    val live = narrationOn && narrating
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth().testTag("training-voice")) {
        Box(Modifier.size(8.dp).clip(CircleShape).background(if (live) YangXiaColors.WorkoutAccent else YangXiaColors.WorkoutInkMuted))
        Text(if (live) onText else if (narrationOn) doneText else offText, color = if (live) YangXiaColors.WorkoutAccent else YangXiaColors.WorkoutInkMuted, fontSize = 12.sp, modifier = Modifier.weight(1f))
        trailing?.invoke()
    }
}

private fun ease(x: Double): Double = 0.5 - cos(PI * x.coerceIn(0.0, 1.0)) / 2

// ---------------- 呼吸练习 ----------------

/** 吸蓝呼橙的环：环走这一口的进度，中间的圆吸气时慢慢变大、呼气时慢慢变小。 */
@Composable
private fun BreathRing(frame: LiveFrame, size: Dp, bigSp: Int) {
    val inhale = frame.over == "吸气"
    val ring = if (inhale) YangXiaColors.InhaleRing else YangXiaColors.ExhaleRing
    val disc = if (inhale) YangXiaColors.InhaleDisc else YangXiaColors.ExhaleDisc
    val p = frame.ring
    val scale = if (inhale) 0.66 + 0.34 * ease(p) else 1.0 - 0.34 * ease(p)
    Box(
        modifier = Modifier.size(size).testTag("breath-ring").semantics {
            contentDescription = "${frame.over}，这一口还剩 ${frame.big} 秒，${frame.sub}"
        },
        contentAlignment = Alignment.Center,
    ) {
        Canvas(modifier = Modifier.fillMaxSize()) {
            val stroke = 8.dp.toPx()
            drawArc(color = YangXiaColors.WorkoutTrack, startAngle = 0f, sweepAngle = 360f, useCenter = false, style = Stroke(width = stroke))
            drawArc(color = ring, startAngle = -90f, sweepAngle = (p * 360.0).toFloat(), useCenter = false, style = Stroke(width = stroke, cap = StrokeCap.Round))
            val r = this.size.minDimension / 2f * 0.80f * scale.toFloat()
            drawCircle(color = disc, radius = r)
            drawCircle(color = ring, radius = r, style = Stroke(width = 2.5.dp.toPx()))
        }
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text(frame.over, color = if (inhale) YangXiaColors.InhaleText else YangXiaColors.ExhaleText, fontSize = 20.sp, fontWeight = FontWeight.Bold)
            Text(frame.big.ifBlank { "--" }, color = YangXiaColors.WorkoutInk, fontSize = bigSp.sp, lineHeight = bigSp.sp, fontWeight = FontWeight.ExtraBold)
            Text("秒", color = YangXiaColors.WorkoutInkMuted, fontSize = 12.sp)
        }
    }
}

@Composable
private fun BreathCount(n: Int, of: Int, inhale: Boolean) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.testTag("breath-count")) {
        Text("第 $n / $of 次", color = YangXiaColors.WorkoutInk, fontSize = 15.sp, fontWeight = FontWeight.Bold)
        Row(horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            for (i in 1..of) {
                val c = when {
                    i < n -> YangXiaColors.WorkoutAccent
                    i == n -> if (inhale) YangXiaColors.InhaleRing else YangXiaColors.ExhaleRing
                    else -> YangXiaColors.WorkoutLine
                }
                Box(Modifier.size(8.dp).clip(CircleShape).background(c))
            }
        }
    }
}

@Composable
private fun BreathTextCard(text: String, reminders: List<String>, narrationOn: Boolean, narrating: Boolean, modifier: Modifier) {
    Column(
        modifier = modifier.testTag("breath-text").clip(RoundedCornerShape(16.dp)).background(YangXiaColors.WorkoutCard).padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        VoiceLine(narrationOn, narrating, onText = "正在念这段话", doneText = "这段话念过了，\"吸、呼\"照样念", offText = "本机没有中文语音：这段话只显示，\"吸、呼\"照样念")
        Column(modifier = Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            reminders.forEach { Text(it, color = YangXiaColors.WorkoutStop, fontSize = 14.sp, lineHeight = 21.sp, fontWeight = FontWeight.Bold) }
            Text(text, color = Color(0xFFE4EBE6), fontSize = 14.sp, lineHeight = 22.sp)
        }
    }
}

@Composable
fun BreathingPracticePanel(frame: LiveFrame, course: CourseDto, n: Int, of: Int, chrome: TrainingChrome) {
    val b = course.coaching?.breathing
    val part = course.coaching?.part?.takeIf { it.of > 1 }
    val sub = if (part != null) "第 ${part.n} / ${part.of} 部分 · 开始之前" else "开始之前"
    val chip = if (course.coaching?.training == true) "培训期" else "呼吸"
    val inhale = frame.over == "吸气"
    val reminders = b?.reminders.orEmpty().map { it.text }.filter { it.isNotBlank() }
    BoxWithConstraints(modifier = Modifier.fillMaxSize().background(YangXiaColors.WorkoutGround).padding(horizontal = 14.dp, vertical = 10.dp).testTag("breathing-panel")) {
        val landscape = maxWidth > maxHeight
        val compact = !landscape && maxHeight < 640.dp
        val ringLand = min(maxHeight.value * 0.6f, 190f).dp
        val ringPort = if (compact) 176.dp else min(maxWidth.value * 0.62f, 230f).dp
        if (landscape) {
            Row(modifier = Modifier.fillMaxSize(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Column(modifier = Modifier.weight(0.95f).fillMaxHeight(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth()) {
                        TrainingChip(chip)
                        Text("呼吸练习", color = YangXiaColors.WorkoutInk, fontSize = 17.sp, fontWeight = FontWeight.Bold)
                    }
                    BreathRing(frame, size = ringLand, bigSp = 52)
                    BreathCount(n, of, inhale)
                }
                Column(modifier = Modifier.weight(1.4f).fillMaxHeight(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    SegmentBar(chrome.fills)
                    Text(b?.posture.orEmpty(), color = Color(0xFFC9D4CD), fontSize = 13.sp)
                    BreathTextCard(b?.text.orEmpty(), reminders, chrome.narrationOn, chrome.narrating, Modifier.weight(1f).fillMaxWidth())
                    NextLine(frame.next)
                }
                Box(modifier = Modifier.weight(0.75f).fillMaxHeight()) { LandscapeControls(chrome) }
            }
        } else {
            Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                PanelHeader(chip, sub, "呼吸练习", chrome)
                SegmentBar(chrome.fills)
                Column(
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterVertically),
                ) {
                    BreathRing(frame, size = ringPort, bigSp = if (compact) 56 else 64)
                    BreathCount(n, of, inhale)
                    Text(b?.posture.orEmpty(), color = Color(0xFFC9D4CD), fontSize = 13.sp, modifier = Modifier.testTag("breath-posture"))
                }
                BreathTextCard(b?.text.orEmpty(), reminders, chrome.narrationOn, chrome.narrating, Modifier.fillMaxWidth().heightIn(max = if (compact) 150.dp else 200.dp))
                NextLine(frame.next)
                Controls(chrome, compact)
                ShortSafety()
            }
        }
    }
}

// ---------------- 讲解 ----------------

@Composable
private fun ExplainTabs(active: Int, live: Int, onPick: (Int) -> Unit) {
    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), modifier = Modifier.fillMaxWidth().testTag("explain-tabs")) {
        ExplainMath.LABELS.forEachIndexed { i, label ->
            val on = i == active
            val isLive = i == live
            val bg = if (on) YangXiaColors.WorkoutAccent else if (i < live || isLive) YangXiaColors.WorkoutCard else Color.Transparent
            val fg = if (on) YangXiaColors.WorkoutGround else if (isLive) YangXiaColors.WorkoutAccent else if (i < live) YangXiaColors.WorkoutInkMuted else Color(0xFF8FA197)
            val line = if (on) Color.Transparent else if (isLive) Color(0xFF2E6B50) else YangXiaColors.WorkoutTrack
            Box(
                modifier = Modifier
                    .weight(1f)
                    .height(40.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(bg)
                    .border(if (isLive && !on) 1.5.dp else 1.dp, line, RoundedCornerShape(10.dp))
                    .clickable { onPick(i) }
                    .semantics { role = Role.Tab; selected = on; contentDescription = label }
                    .testTag("explain-tab-$i"),
                contentAlignment = Alignment.Center,
            ) { Text(label, color = fg, fontSize = 14.sp, fontWeight = if (on) FontWeight.Bold else FontWeight.Normal, maxLines = 1) }
        }
    }
}

@Composable
private fun ExplainBody(index: Int, cues: com.yangxia.app.player.CuesDto, senior: Boolean) {
    when (index) {
        0 -> {
            val (steps, note) = ExplainMath.breathSteps(cues.breath.orEmpty())
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                steps.forEach { st ->
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        val dot = when (st.kind) { "inhale" -> YangXiaColors.InhaleRing; "exhale" -> YangXiaColors.ExhaleRing; else -> Color.Transparent }
                        Box(
                            Modifier.padding(top = 7.dp).size(12.dp).clip(CircleShape).background(dot)
                                .border(if (st.kind == "calm") 2.dp else 0.dp, Color(0xFF8FA197), CircleShape),
                        )
                        Text(st.text, color = when (st.kind) { "inhale" -> YangXiaColors.InhaleText; "exhale" -> YangXiaColors.ExhaleText; else -> Color(0xFFE4EBE6) }, fontSize = 17.sp, lineHeight = 26.sp)
                    }
                }
                if (note.isNotBlank()) {
                    Box(Modifier.fillMaxWidth().height(1.dp).background(YangXiaColors.WorkoutTrack))
                    Text(note, color = YangXiaColors.WorkoutInkMuted, fontSize = 13.sp, lineHeight = 20.sp)
                }
            }
        }
        1 -> Text(cues.how, color = YangXiaColors.WorkoutInk, fontSize = 19.sp, lineHeight = 30.sp, fontWeight = FontWeight.Medium)
        2, 3 -> Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            ExplainMath.bullets(if (index == 2) cues.points else cues.errors).forEach { line ->
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(if (index == 2) "✓" else "✕", color = if (index == 2) YangXiaColors.WorkoutAccent else YangXiaColors.WorkoutDanger, fontSize = 19.sp, fontWeight = FontWeight.Bold)
                    Text(line, color = YangXiaColors.WorkoutInk, fontSize = 19.sp, lineHeight = 28.sp)
                }
            }
        }
        else -> Row(
            modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(Color(0xFF2B2216)).padding(14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Canvas(Modifier.size(26.dp)) {
                val w = this.size.width
                val h = this.size.height
                val bolt = Path().apply {
                    moveTo(w * 0.56f, 0f); lineTo(w * 0.14f, h * 0.58f); lineTo(w * 0.47f, h * 0.58f)
                    lineTo(w * 0.40f, h); lineTo(w * 0.86f, h * 0.40f); lineTo(w * 0.53f, h * 0.40f); close()
                }
                drawPath(bolt, color = YangXiaColors.ExhaleRing, style = Stroke(width = 2.dp.toPx(), join = StrokeJoin.Round))
            }
            Column {
                Text(if (senior) "哪里用力" else "哪里发力", color = Color(0xFFE8C9A6), fontSize = 13.sp)
                Text(cues.force, color = Color(0xFFF8DDBE), fontSize = 21.sp, lineHeight = 30.sp, fontWeight = FontWeight.Bold)
            }
        }
    }
}

@Composable
private fun ExplainCard(cues: com.yangxia.app.player.CuesDto, active: Int, live: Int, senior: Boolean, startReminders: List<String>, endReminders: List<String>, onBack: () -> Unit, modifier: Modifier) {
    Column(
        modifier = modifier
            .testTag("explain-content")
            .semantics { stateDescription = "讲解 ${ExplainMath.LABELS[active]}" }
            .clip(RoundedCornerShape(16.dp))
            .background(YangXiaColors.WorkoutCard)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (active == 0) startReminders.forEach { Text(it, color = YangXiaColors.WorkoutStop, fontSize = 15.sp, fontWeight = FontWeight.Bold) }
        ExplainBody(active, cues, senior)
        if (active == ExplainMath.LABELS.lastIndex) endReminders.forEach { Text(it, color = YangXiaColors.WorkoutStop, fontSize = 15.sp, fontWeight = FontWeight.Bold) }
        if (active != live) {
            Text(
                "回到正在讲的「${ExplainMath.LABELS[live]}」",
                color = YangXiaColors.WorkoutAccent,
                fontSize = 13.sp,
                modifier = Modifier
                    .clip(RoundedCornerShape(10.dp))
                    .border(1.dp, Color(0xFF2E6B50), RoundedCornerShape(10.dp))
                    .clickable(onClick = onBack)
                    .heightIn(min = 40.dp)
                    .padding(horizontal = 12.dp, vertical = 10.dp)
                    .testTag("explain-back"),
            )
        }
    }
}

@Composable
private fun ExplainTimer(narrationOn: Boolean, narrating: Boolean, leftSec: Int, total: Int, progress: Float) {
    Column(verticalArrangement = Arrangement.spacedBy(5.dp), modifier = Modifier.testTag("explain-timer")) {
        VoiceLine(narrationOn, narrating, onText = "正在念要领", doneText = "要领念过了，时间照留", offText = "本机没有中文语音：只显示，时间照留") {
            // 一个 Text 里拼两种颜色：分成两个 Text 会被 Row 的间距隔开，逗号前多出一块空白
            Text(
                buildAnnotatedString {
                    withStyle(SpanStyle(color = YangXiaColors.WorkoutInk)) { append("还剩 $leftSec 秒") }
                    withStyle(SpanStyle(color = YangXiaColors.WorkoutInkMuted)) { append("，共 $total 秒") }
                },
                fontSize = 12.sp,
                maxLines = 1,
                softWrap = false,
            )
        }
        Box(Modifier.fillMaxWidth().height(5.dp).clip(RoundedCornerShape(3.dp)).background(YangXiaColors.WorkoutTrack)) {
            Box(Modifier.fillMaxWidth(progress.coerceIn(0f, 1f)).fillMaxHeight().background(YangXiaColors.WorkoutAccent))
        }
    }
}

/**
 * 讲解一屏：要领卡五项一次显示一项、大字，照讲解进度自动往下走（每项占的时间照念的字数分）；
 * 点别的项先看，点"回到正在讲的"跟上进度。`elapsed` 是这一段讲解走了几秒，`total` 是一共几秒。
 */
@Composable
fun ExplainPanel(
    frame: LiveFrame,
    course: CourseDto,
    itemIndex: Int,
    elapsed: Double,
    total: Int,
    figure: FigureFrame?,
    motionRawMap: Map<String, String>,
    chrome: TrainingChrome,
) {
    val items = course.allItems()
    val item = items.getOrNull(itemIndex)
    val cues = item?.cues ?: com.yangxia.app.player.CuesDto()
    val reminders = course.coaching?.explain?.reminders.orEmpty()
    val live = ExplainMath.activeIndex(cues, reminders, elapsed, total)
    var peek by remember(itemIndex) { mutableStateOf<Int?>(null) }
    LaunchedEffect(live) { if (peek == live) peek = null }
    val active = peek ?: live
    val senior = course.age == "a65"
    val startR = reminders.filter { it.at == "start" }.map { it.text }
    val endR = reminders.filter { it.at == "end" }.map { it.text }
    val leftSec = frame.big.toIntOrNull() ?: 0
    val progress = if (total > 0) (elapsed / total).toFloat() else 0f
    val head = frame.sub.removeSuffix(" · 讲解")
    BoxWithConstraints(modifier = Modifier.fillMaxSize().background(YangXiaColors.WorkoutGround).padding(horizontal = 14.dp, vertical = 10.dp).testTag("explain-panel")) {
        val landscape = maxWidth > maxHeight
        val compact = !landscape && maxHeight < 640.dp
        // 竖屏动作示意的高度跟着屏幕高度走：矮屏 76dp，其余约四分之一屏高（110–220dp），不让下面的要领框空出一大块
        val motionH = if (compact) 76.dp else (maxHeight.value * 0.26f).coerceIn(110f, 220f).dp
        if (landscape) {
            Row(modifier = Modifier.fillMaxSize(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Column(modifier = Modifier.weight(0.9f).fillMaxHeight(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Column {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            TrainingChip("讲解")
                            Text(head, color = YangXiaColors.WorkoutInkMuted, fontSize = 12.sp)
                        }
                        Text(item?.name.orEmpty(), color = YangXiaColors.WorkoutInk, fontSize = 18.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    MotionLottieCard(figure = figure, rawJson = figure?.let { motionRawMap[it.clip] }, fallbackNote = "", modifier = Modifier.weight(1f).fillMaxWidth(), paused = chrome.isPaused)
                    ExplainTimer(chrome.narrationOn, chrome.narrating, leftSec, total, progress)
                }
                Column(modifier = Modifier.weight(1.45f).fillMaxHeight(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    ExplainTabs(active, live) { peek = if (it == live) null else it }
                    ExplainCard(cues, active, live, senior, startR, endR, { peek = null }, Modifier.weight(1f).fillMaxWidth())
                    NextLine(frame.next)
                }
                Box(modifier = Modifier.weight(0.75f).fillMaxHeight()) { LandscapeControls(chrome) }
            }
        } else {
            Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                PanelHeader("讲解", "$head · 开练之前", item?.name.orEmpty(), chrome)
                SegmentBar(chrome.fills)
                MotionLottieCard(figure = figure, rawJson = figure?.let { motionRawMap[it.clip] }, fallbackNote = "", modifier = Modifier.fillMaxWidth().height(motionH), paused = chrome.isPaused)
                ExplainTabs(active, live) { peek = if (it == live) null else it }
                ExplainCard(cues, active, live, senior, startR, endR, { peek = null }, Modifier.weight(1f).fillMaxWidth())
                ExplainTimer(chrome.narrationOn, chrome.narrating, leftSec, total, progress)
                NextLine(frame.next)
                Controls(chrome, compact)
                ShortSafety()
            }
        }
    }
}
