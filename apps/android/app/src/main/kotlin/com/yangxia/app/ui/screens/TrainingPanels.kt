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
import androidx.compose.foundation.layout.RowScope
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
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.CuesDto
import com.yangxia.app.player.ExplainMath
import com.yangxia.app.player.ExplainMath.Window
import com.yangxia.app.player.FigureFrame
import com.yangxia.app.player.LiveFrame
import com.yangxia.app.ui.theme.TabularNumTextStyle
import com.yangxia.app.ui.theme.YangXiaColors
import kotlin.math.PI
import kotlin.math.cos

// 阶段 9（设计稿"养夏 · 培训期与开下一段设计"的"呼吸练习""讲解"）：培训期的课开头的呼吸练习一屏、每个动作第一组前的讲解一屏。
// 竖屏一列、横屏三列；控制（上一段、暂停、下一段、结束）和普通跟练同一套。

/** 跟练页共用的控制和状态，两屏都要。 */
data class TrainingChrome(
    val fills: List<Float>,
    val leftText: String,
    val isPaused: Boolean,
    val canNextStage: Boolean,
    /** 当前设置和设备是否允许系统朗读原文。仅凭此值不能判断缺少引擎或已播完。 */
    val narrationOn: Boolean,
    val onTogglePause: () -> Unit,
    val onPrevStage: () -> Unit,
    val onNextStage: () -> Unit,
    val onFinish: () -> Unit,
    /** 这一刻正在念（念完、暂停以后不再写"正在念"）。 */
    val narrating: Boolean = false,
    val manual: (() -> Unit)? = null,
    val age: String? = null,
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
    Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        modifier = Modifier.fillMaxWidth().testTag("training-header"),
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                TrainingChip(chip)
                Text(sub, color = YangXiaColors.WorkoutInkMuted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Text(title, color = YangXiaColors.WorkoutInk, fontSize = titleSp.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        LeftClock(chrome.leftText, chrome.manual)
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
private fun LandscapeTraining(chrome: TrainingChrome, panels: @Composable RowScope.(Boolean) -> Unit) {
    val largeText = LocalDensity.current.fontScale > 1.2f
    // 换段按钮各有三个字。声明单占底部一行区域，避免大字在最窄的一栏被控制键挤掉。
    val controlWidth = landscapeControlWidth()
    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(Modifier.fillMaxWidth().weight(1f), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            panels(largeText)
            Column(Modifier.width(controlWidth).fillMaxHeight(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                    LeftClock(chrome.leftText, chrome.manual)
                    EndButton(chrome.onFinish)
                }
                Spacer(Modifier.weight(1f))
                PauseButton(chrome.isPaused, chrome.onTogglePause, Modifier.fillMaxWidth(), height = if (largeText) 56.dp else 70.dp)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    StageButton("上一段", true, chrome.onPrevStage, Modifier.weight(1f), height = 48.dp)
                    StageButton("下一段", chrome.canNextStage, chrome.onNextStage, Modifier.weight(1f), height = 48.dp)
                }
            }
        }
        TrainingSafety(chrome.age)
    }
}

@Composable
private fun TrainingSafety(age: String?) {
    Text(
        BASIC_SAFETY_TEXT + emergencyAction(age),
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
private fun VoiceLine(text: String, live: Boolean, trailing: (@Composable () -> Unit)? = null) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth().testTag("training-voice")) {
        Box(Modifier.size(8.dp).clip(CircleShape).background(if (live) YangXiaColors.WorkoutAccent else YangXiaColors.WorkoutInkMuted))
        Text(text, color = if (live) YangXiaColors.WorkoutAccent else YangXiaColors.WorkoutInkMuted, fontSize = 12.sp, lineHeight = 17.sp, modifier = Modifier.weight(1f))
        trailing?.invoke()
    }
}

private fun ease(x: Double): Double = 0.5 - cos(PI * x.coerceIn(0.0, 1.0)) / 2

// ---------------- 呼吸练习 ----------------

/** 吸蓝呼橙的环：外圈进度严格内缩，内圆在 0.76..0.96 安全范围随呼吸律动并配外层柔光晕，绝不切穿中心文字。 */
@Composable
private fun BreathRing(frame: LiveFrame, size: Dp) {
    val inhale = frame.over == "吸气"
    val ring = if (inhale) YangXiaColors.InhaleRing else YangXiaColors.ExhaleRing
    val disc = if (inhale) YangXiaColors.InhaleDisc else YangXiaColors.ExhaleDisc
    val p = frame.ring
    val scale = if (inhale) 0.76 + 0.20 * ease(p) else 0.96 - 0.20 * ease(p)
    val overSp = (size.value * 0.075f).coerceIn(13f, 16f)
    val bigSp = (size.value * 0.26f).coerceIn(24f, 56f)
    Box(
        modifier = Modifier.size(size).testTag("breath-ring").semantics {
            contentDescription = "${frame.over}，这一口还剩 ${frame.big} 秒，${frame.sub}"
        },
        contentAlignment = Alignment.Center,
    ) {
        Canvas(modifier = Modifier.fillMaxSize()) {
            val stroke = 8.dp.toPx()
            val half = stroke / 2f
            val arcTopLeft = Offset(half, half)
            val arcSize = Size(this.size.width - stroke, this.size.height - stroke)
            drawArc(color = YangXiaColors.WorkoutTrack, startAngle = 0f, sweepAngle = 360f, useCenter = false, topLeft = arcTopLeft, size = arcSize, style = Stroke(width = stroke))
            drawArc(color = ring, startAngle = -90f, sweepAngle = (p * 360.0).toFloat(), useCenter = false, topLeft = arcTopLeft, size = arcSize, style = Stroke(width = stroke, cap = StrokeCap.Round))
            val maxInner = (this.size.minDimension / 2f - stroke - 3.dp.toPx()).coerceAtLeast(0f)
            val r = maxInner * 0.92f * scale.toFloat()
            val haloR = (r + 7.dp.toPx()).coerceAtMost(maxInner)
            drawCircle(color = ring.copy(alpha = 0.10f), radius = haloR)
            drawCircle(color = disc, radius = r)
            drawCircle(color = ring, radius = r, style = Stroke(width = 2.2.dp.toPx()))
        }
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = frame.over,
                color = if (inhale) YangXiaColors.InhaleText else YangXiaColors.ExhaleText,
                fontSize = overSp.sp,
                lineHeight = (overSp + 3f).sp,
                fontWeight = FontWeight.Bold,
                style = TextStyle(platformStyle = PlatformTextStyle(includeFontPadding = false)),
            )
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(
                    text = frame.big.ifBlank { "--" },
                    color = YangXiaColors.WorkoutInk,
                    fontSize = bigSp.sp,
                    lineHeight = bigSp.sp,
                    fontWeight = FontWeight.ExtraBold,
                    style = TabularNumTextStyle,
                )
                Text(
                    text = "秒",
                    color = YangXiaColors.WorkoutInkMuted,
                    fontSize = 12.sp,
                    lineHeight = 15.sp,
                    style = TextStyle(platformStyle = PlatformTextStyle(includeFontPadding = false)),
                )
            }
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
private fun BreathTextCard(text: String, reminders: List<String>, chrome: TrainingChrome, modifier: Modifier) {
    Column(
        modifier = modifier
            .testTag("breath-text")
            .clip(RoundedCornerShape(16.dp))
            .background(YangXiaColors.WorkoutCard)
            .border(1.dp, YangXiaColors.WorkoutLine, RoundedCornerShape(16.dp))
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        val voice = ExplainMath.breathingVoice(chrome.isPaused, chrome.narrationOn, chrome.narrating)
        VoiceLine(voice.text, voice.speaking)
        reminders.forEach { Text(it, color = YangXiaColors.WorkoutStop, fontSize = 14.sp, lineHeight = 21.sp, fontWeight = FontWeight.Bold) }
        Text(text, color = Color(0xFFE4EBE6), fontSize = 14.sp, lineHeight = 22.sp)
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
        if (landscape) {
            LandscapeTraining(chrome) { largeText ->
                Column(modifier = Modifier.weight(0.95f).fillMaxHeight(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth()) {
                        TrainingChip(chip)
                        Text("呼吸练习", color = YangXiaColors.WorkoutInk, fontSize = if (largeText) 15.sp else 17.sp, fontWeight = FontWeight.Bold)
                    }
                    BoxWithConstraints(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                        BreathRing(frame, size = minOf(maxWidth, maxHeight, 184.dp))
                    }
                    BreathCount(n, of, inhale)
                }
                Column(modifier = Modifier.weight(1.4f).fillMaxHeight(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    SegmentBar(chrome.fills)
                    Text(b?.posture.orEmpty(), color = Color(0xFFC9D4CD), fontSize = 13.sp)
                    BreathTextCard(b?.text.orEmpty(), reminders, chrome, Modifier.weight(1f).fillMaxWidth())
                    if (!largeText) NextLine(frame.next)
                }
            }
        } else {
            val short = maxHeight < 520.dp * LocalDensity.current.fontScale.coerceAtLeast(1f)
            Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(if (short) 5.dp else 8.dp)) {
                PanelHeader(chip, sub, "呼吸练习", chrome)
                SegmentBar(chrome.fills)
                val instructions: @Composable () -> Unit = {
                    BreathCount(n, of, inhale)
                    Text(b?.posture.orEmpty(), color = Color(0xFFC9D4CD), fontSize = 13.sp, modifier = Modifier.testTag("breath-posture"))
                }
                if (short) {
                    // 与原文卡平分余下的高度，次数和姿势放在环旁，避免被环挤到屏外。
                    BoxWithConstraints(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.CenterStart) {
                        val diameter = minOf(maxHeight, maxWidth * 0.42f, 150.dp)
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            BreathRing(frame, size = diameter)
                            Column(Modifier.verticalScroll(rememberScrollState())) { instructions() }
                        }
                    }
                    BreathTextCard(b?.text.orEmpty(), reminders, chrome, Modifier.weight(1f).fillMaxWidth())
                } else {
                    Column(Modifier.weight(1f).fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterVertically)) {
                        BoxWithConstraints(Modifier.weight(1f, fill = false)) {
                            BreathRing(frame, size = minOf(maxHeight, maxWidth * 0.62f, if (compact) 176.dp else 230.dp))
                        }
                        instructions()
                    }
                    BreathTextCard(b?.text.orEmpty(), reminders, chrome, Modifier.fillMaxWidth().heightIn(max = if (compact) 150.dp else 200.dp))
                    NextLine(frame.next)
                }
                Controls(chrome, compact)
                TrainingSafety(chrome.age)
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
private fun ExplainBody(index: Int, cues: CuesDto, senior: Boolean) {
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

private const val ERROR_HEADING = "常见错误，请避免"

/** 错误原文在滚动区内，读屏时仍带上固定在外面的提示。 */
@Composable
private fun RecordedBody(index: Int, cues: CuesDto, isOtherLevels: Boolean, hasOtherLevels: Boolean) {
    val original = ExplainMath.sections(cues)[index].text
    if (index == 0 && hasOtherLevels) {
        // 两个呼吸窗口仍在同一栏。小屏先显示对应的完整句子，保留另一段供翻看。
        val cut = original.indexOf('。') + 1
        if (cut in 1 until original.length) {
            val standard = original.take(cut)
            val other = original.drop(cut)
            val otherFirst = isOtherLevels
            val common = other.substringAfterLast('；', "").takeIf { it == "不憋气。" }.orEmpty()
            val parts = if (otherFirst) listOf(true, false) else listOf(false, true)
            parts.forEachIndexed { i, showOther ->
                Text(buildAnnotatedString {
                    withStyle(SpanStyle(color = if (i == 0) YangXiaColors.WorkoutAccent else YangXiaColors.WorkoutInkMuted, fontWeight = FontWeight.Bold)) {
                        append(if (showOther) "其他级别说明" else "本次 · 标准版")
                        append('\n')
                    }
                    append(if (showOther) other.removeSuffix(common) else standard)
                }, color = YangXiaColors.WorkoutInk, fontSize = 16.sp, lineHeight = 23.sp)
                if (showOther && common.isNotEmpty()) {
                    Text(common, color = YangXiaColors.WorkoutAccent, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                }
            }
            return
        }
    }
    Text(
        text = original,
        modifier = if (index == 3) Modifier.semantics { contentDescription = "$ERROR_HEADING\n$original" } else Modifier,
        color = YangXiaColors.WorkoutInk,
        fontSize = 17.sp,
        lineHeight = 25.sp,
        fontWeight = if (index == 4) FontWeight.Bold else FontWeight.Medium,
    )
}

/** 结束提醒固定在滚动正文之外。手动翻栏和末秒留白都不能盖住它。 */
@Composable
private fun RecordedReminder(highlight: Boolean, reminders: List<String>) {
    if (reminders.isEmpty()) return
    val shape = RoundedCornerShape(10.dp)
    Column(
        Modifier.fillMaxWidth().testTag("explain-reminder")
            .semantics { stateDescription = if (highlight) "当前结束提醒" else "结束提醒" }
            .background(if (highlight) Color(0xFF432E1A) else YangXiaColors.WorkoutCard, shape)
            .border(1.dp, if (highlight) YangXiaColors.WorkoutStop else YangXiaColors.WorkoutLine, shape)
            .padding(horizontal = 8.dp, vertical = 4.dp),
    ) {
        reminders.forEach {
            Text(it, color = YangXiaColors.WorkoutStop, fontSize = 14.sp, lineHeight = 19.sp, fontWeight = if (highlight) FontWeight.ExtraBold else FontWeight.Medium)
        }
    }
}

@Composable
private fun ExplainCard(
    cues: CuesDto, active: Int, live: Int, senior: Boolean, recorded: Boolean,
    isOtherLevels: Boolean, hasOtherLevels: Boolean,
    startReminders: List<String>, endReminders: List<String>, onBack: () -> Unit, modifier: Modifier,
) {
    Column(
        modifier = modifier
            .testTag("explain-content")
            .semantics { stateDescription = "讲解 ${ExplainMath.LABELS[active]}" }
            .clip(RoundedCornerShape(16.dp))
            .background(YangXiaColors.WorkoutCard)
            .border(1.dp, YangXiaColors.WorkoutLine, RoundedCornerShape(16.dp))
            .verticalScroll(rememberScrollState())
            .padding(horizontal = if (!recorded) 14.dp else 10.dp, vertical = if (!recorded) 12.dp else 7.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (active == 0) startReminders.forEach { Text(it, color = YangXiaColors.WorkoutStop, fontSize = 15.sp, fontWeight = FontWeight.Bold) }
        if (!recorded) {
            ExplainBody(active, cues, senior)
            if (active == ExplainMath.LABELS.lastIndex) endReminders.forEach { Text(it, color = YangXiaColors.WorkoutStop, fontSize = 15.sp, fontWeight = FontWeight.Bold) }
        } else {
            RecordedBody(active, cues, isOtherLevels, hasOtherLevels)
        }
        if (active != live) {
            Text(
                "回到当前要领",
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
private fun ExplainTimer(voice: ExplainMath.Voice, leftSec: Int, total: Int, progress: Float, stacked: Boolean = false) {
    val recorded = voice.recorded
    val secText = buildAnnotatedString {
        withStyle(SpanStyle(color = YangXiaColors.WorkoutInk, fontWeight = FontWeight.SemiBold)) { append("还剩 $leftSec 秒") }
        if (!recorded || !stacked) withStyle(SpanStyle(color = YangXiaColors.WorkoutInkMuted)) { append("，共 $total 秒") }
    }
    Column(
        verticalArrangement = Arrangement.spacedBy(if (recorded) 3.dp else 6.dp),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("explain-timer")
            .clip(RoundedCornerShape(12.dp))
            .background(YangXiaColors.WorkoutCard)
            .border(1.dp, YangXiaColors.WorkoutLine, RoundedCornerShape(12.dp))
            .padding(horizontal = 10.dp, vertical = if (recorded) 4.dp else 7.dp),
    ) {
        if (stacked) {
            VoiceLine(voice.text, voice.speaking)
            Text(secText, fontSize = 12.sp, lineHeight = 17.sp, style = TabularNumTextStyle)
        } else {
            VoiceLine(voice.text, voice.speaking) {
                Text(secText, fontSize = 12.sp, lineHeight = 17.sp, style = TabularNumTextStyle)
            }
        }
        Box(Modifier.fillMaxWidth().height(5.dp).clip(RoundedCornerShape(3.dp)).background(YangXiaColors.WorkoutTrack)) {
            Box(Modifier.fillMaxWidth(progress.coerceIn(0f, 1f)).fillMaxHeight().background(YangXiaColors.WorkoutAccent))
            if (recorded && total > 0) Canvas(Modifier.fillMaxSize()) {
                for (mark in voice.ticks) {
                    val x = size.width * mark / total
                    drawLine(YangXiaColors.WorkoutCard, Offset(x, 0f), Offset(x, size.height), strokeWidth = 2.dp.toPx())
                }
            }
        }
    }
}

/**
 * 手动翻栏只改变本地显示，不控制播放。`voiceState` 来自本段实际播放状态，旧调用保留原分栏算法。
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
    voiceState: String? = null,
    voiceScriptId: String? = null,
) {
    val items = course.allItems()
    val item = items.getOrNull(itemIndex)
    val cues = item?.cues ?: CuesDto()
    val reminders = course.coaching?.explain?.reminders.orEmpty()
    val voice = ExplainMath.voice(voiceState, elapsed, total, chrome.isPaused, chrome.narrationOn, chrome.narrating, voiceScriptId)
    val recorded = voice.recorded
    val live = voice.tab ?: ExplainMath.activeIndex(cues, reminders, elapsed, total)
    var peek by remember(course.id, frame.stageIndex, itemIndex) { mutableStateOf<Int?>(null) }
    LaunchedEffect(live) { if (peek == live) peek = null }
    val active = peek ?: live
    val senior = course.age == "a65"
    val startR = reminders.filter { it.at == "start" }.map { it.text }
    val endR = reminders.filter { it.at == "end" }.map { it.text }
    val leftSec = frame.big.toIntOrNull() ?: 0
    val progress = if (total > 0) (elapsed / total).toFloat() else 0f
    val head = frame.sub.removeSuffix(" · 讲解")
    val rawJson = figure?.let { motionRawMap[it.clip] }
    val motion: @Composable (Modifier) -> Unit = { modifier ->
        MotionLottieCard(
            figure = figure, rawJson = rawJson, frame = frame, explainMode = true,
            fallbackNote = if (voiceState != null) "先看要领" else "", modifier = modifier, paused = chrome.isPaused,
        )
    }
    val content: @Composable (Modifier) -> Unit = { modifier ->
        // 切换动作或讲解项才从头读。倒计时更新不打断正在滚动的原文。
        key(course.id, frame.stageIndex, itemIndex, active, active == 0 && voice.isOtherLevels) {
            if (recorded && active == 3) {
                // 窄屏动图旁只能放下几行字。固定错误提示，翻到最后一条时仍然能看到否定语境。
                Column(modifier, verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Text(
                        ERROR_HEADING, color = YangXiaColors.WorkoutDanger, fontWeight = FontWeight.Bold,
                        fontSize = 13.sp, lineHeight = 18.sp, modifier = Modifier.testTag("explain-error-title"),
                    )
                    ExplainCard(cues, active, live, senior, recorded, voice.isOtherLevels, voice.hasOtherLevels, startR, endR, { peek = null }, Modifier.weight(1f).fillMaxWidth())
                }
            } else {
                ExplainCard(cues, active, live, senior, recorded, voice.isOtherLevels, voice.hasOtherLevels, startR, endR, { peek = null }, modifier)
            }
        }
    }
    val padding = if (!recorded) 10.dp else 6.dp
    BoxWithConstraints(modifier = Modifier.fillMaxSize().background(YangXiaColors.WorkoutGround).padding(horizontal = 14.dp, vertical = padding).testTag("explain-panel")) {
        val landscape = maxWidth > maxHeight
        val compact = !landscape && maxHeight < 640.dp
        if (landscape) {
            LandscapeTraining(chrome) { largeText ->
                Column(modifier = Modifier.weight(0.95f).fillMaxHeight(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Column {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            TrainingChip("讲解")
                            Text(head, color = YangXiaColors.WorkoutInkMuted, fontSize = 12.sp)
                        }
                        Text(item?.name.orEmpty(), color = YangXiaColors.WorkoutInk, fontSize = 18.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    motion(Modifier.weight(1f).fillMaxWidth())
                    if (!largeText || recorded) ExplainTimer(voice, leftSec, total, progress, stacked = true)
                }
                Column(modifier = Modifier.weight(1.42f).fillMaxHeight(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    ExplainTabs(active, live) { peek = if (it == live) null else it }
                    content(Modifier.weight(1f).fillMaxWidth())
                    if (recorded) RecordedReminder(voice.isReminderOrLater, endR)
                    if (largeText && !recorded) ExplainTimer(voice, leftSec, total, progress, stacked = true)
                    if (!largeText) NextLine(frame.next)
                }
            }
        } else {
            val short = maxHeight < 520.dp * LocalDensity.current.fontScale.coerceAtLeast(1f)
            val motionH = if (compact) 76.dp else (maxHeight.value * 0.25f).coerceIn(108f, 210f).dp
            Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(if (short && recorded) 3.dp else if (short) 5.dp else 8.dp)) {
                PanelHeader("讲解", "$head · 开练之前", item?.name.orEmpty(), chrome)
                SegmentBar(chrome.fills)
                if (!short) motion(Modifier.fillMaxWidth().height(motionH))
                ExplainTabs(active, live) { peek = if (it == live) null else it }
                if (short && !rawJson.isNullOrBlank()) {
                    Row(Modifier.weight(1f).fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        motion(Modifier.weight(0.46f).fillMaxHeight())
                        content(Modifier.weight(0.54f).fillMaxHeight())
                    }
                } else {
                    content(Modifier.weight(1f).fillMaxWidth())
                }
                if (recorded) RecordedReminder(voice.isReminderOrLater, endR)
                ExplainTimer(voice, leftSec, total, progress, stacked = short)
                if (!short) NextLine(frame.next)
                Controls(chrome, compact)
                TrainingSafety(chrome.age)
            }
        }
    }
}
