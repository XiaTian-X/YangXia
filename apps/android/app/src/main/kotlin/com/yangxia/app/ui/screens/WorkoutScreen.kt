package com.yangxia.app.ui.screens

import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedButton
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
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.airbnb.lottie.compose.LottieAnimation
import com.airbnb.lottie.compose.LottieCompositionSpec
import com.airbnb.lottie.compose.rememberLottieComposition
import com.yangxia.app.player.FigureFrame
import com.yangxia.app.player.LiveFrame
import com.yangxia.app.player.LiveNextItem
import com.yangxia.app.player.LiveViewMath
import com.yangxia.app.day.lessonName
import com.yangxia.app.day.originalGuide
import com.yangxia.app.player.MotionClipMetaDto
import com.yangxia.app.player.TimelineDto
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.ui.theme.TabularNumTextStyle
import com.yangxia.app.ui.theme.YangXiaColors
import kotlinx.coroutines.delay
import kotlin.math.ceil

/** 跟练页常驻的安全声明全文（v1 审查定的必须项：含"疼、头晕、胸闷马上停下"）。 */
private const val WORKOUT_DISCLAIMER = "未经专业审核，不是医学建议，不能替代医生的判断。"
private const val WORKOUT_STOP = "疼、头晕、胸闷马上停下。"
internal const val BASIC_SAFETY_TEXT = WORKOUT_DISCLAIMER + WORKOUT_STOP
const val WORKOUT_SAFETY_TEXT = BASIC_SAFETY_TEXT + EMERGENCY_ACTION

@Composable
fun WorkoutSafetyNote(modifier: Modifier = Modifier, age: String? = null) {
    Text(
        text = buildAnnotatedString {
            append(WORKOUT_DISCLAIMER)
            withStyle(SpanStyle(color = YangXiaColors.WorkoutStop, fontWeight = FontWeight.Bold)) {
                append(WORKOUT_STOP)
                append(emergencyAction(age))
            }
        },
        color = Color(0xFFC9D4CD),
        fontSize = 16.sp,
        lineHeight = 22.sp,
        modifier = modifier.fillMaxWidth().testTag("workout-safety"),
    )
}

private fun formatClock(sec: Double): String {
    val s = ceil(sec.coerceAtLeast(0.0)).toInt()
    return "%02d:%02d".format(s / 60, s % 60)
}

/** 顶部分段进度：每个组段、休息段一格（准备段不单列），走过的满格、正在做的按进度。 */
private fun segmentFills(tl: TimelineDto, stageIndex: Int, t: Double): List<Float> =
    tl.stages.indices.mapNotNull { i ->
        if (LiveViewMath.parseStage(tl.stages[i].id)?.kind == "prep") return@mapNotNull null
        val (a, b) = LiveViewMath.stageSpan(tl, i)
        when {
            i < stageIndex -> 1f
            i > stageIndex -> 0f
            else -> ((t - a) / (b - a).coerceAtLeast(0.001)).toFloat().coerceIn(0f, 1f)
        }
    }

@Composable
fun WorkoutScreen(
    state: WorkoutSessionState,
    motionRawMap: Map<String, String>,
    motionMetaMap: Map<String, MotionClipMetaDto>,
    onTogglePause: () -> Unit,
    onPrevStage: () -> Unit,
    onNextStage: () -> Unit,
    onFinish: () -> Unit,
    onGripStop: () -> Unit = onFinish,
    manualSets: androidx.compose.runtime.MutableIntState? = null,
) {
    // 与动作、讲解、暂停和专项热身共用一行，不参与时间轴，也不随每秒倒计时抢读。
    val lesson = remember(state.course) { state.course?.lessonName() }
    val course = state.course
    val timeline = state.plan?.timeline
    val manualStep = state.status == WorkoutPhaseStatus.PAUSED && (state.specificPending != null || state.standPending)
    val frame = remember(timeline, course, state.elapsedSec, manualStep) {
        if (timeline != null && course != null && !manualStep) {
            val idx = LiveViewMath.eventIndexAt(timeline.events, state.elapsedSec)
            LiveViewMath.liveFrame(course, timeline, idx, state.elapsedSec)
        } else null
    }
    BoxWithConstraints(Modifier.fillMaxSize().background(YangXiaColors.WorkoutGround)) {
        // 横屏大字时将动作与进度并入课名栏，避免换项预告、动图及常驻急救提示争抢左栏高度。
        val wideHeader = maxWidth > maxHeight && LocalDensity.current.fontScale > 1.2f &&
            frame != null && frame.mode != "breathing" && frame.mode != "explain"
        val lessonWidth = maxWidth * 0.34f
        Column(Modifier.fillMaxSize()) {
            if (wideHeader && frame != null) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(top = 3.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                    Row(Modifier.weight(1f).testTag("workout-title").horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(frame.title.ifBlank { "准备开始" }, color = YangXiaColors.WorkoutInk,
                            fontSize = 18.sp, lineHeight = 21.sp, fontWeight = FontWeight.Bold)
                        if (frame.sub.isNotBlank()) Text(frame.sub, color = YangXiaColors.WorkoutInkMuted,
                            fontSize = 13.sp, lineHeight = 18.sp)
                    }
                    if (lesson != null) Text(lesson.label, color = YangXiaColors.WorkoutAccent, fontSize = 13.sp,
                        lineHeight = 18.sp, modifier = Modifier.widthIn(max = lessonWidth)
                            .horizontalScroll(rememberScrollState()).testTag("workout-lesson"))
                }
            } else if (lesson != null) Text(lesson.label, color = YangXiaColors.WorkoutAccent, fontSize = 13.sp,
                lineHeight = 18.sp, modifier = Modifier.padding(horizontal = 16.dp).padding(top = 3.dp)
                    .horizontalScroll(rememberScrollState()).testTag("workout-lesson"))
            Box(Modifier.weight(1f)) {
                WorkoutContent(state, frame, wideHeader, motionRawMap, motionMetaMap, onTogglePause, onPrevStage, onNextStage,
                    onFinish, onGripStop, manualSets)
            }
        }
    }
}

@Composable
private fun WorkoutContent(
    state: WorkoutSessionState,
    frame: LiveFrame?,
    wideHeader: Boolean,
    motionRawMap: Map<String, String>,
    motionMetaMap: Map<String, MotionClipMetaDto>,
    onTogglePause: () -> Unit,
    onPrevStage: () -> Unit,
    onNextStage: () -> Unit,
    onFinish: () -> Unit,
    onGripStop: () -> Unit,
    manualSets: androidx.compose.runtime.MutableIntState?,
) {
    val age = state.course?.age
    val pending = state.specificPending
    if (pending != null && state.status == WorkoutPhaseStatus.PAUSED) {
        Column(Modifier.fillMaxSize().background(YangXiaColors.Ground).verticalScroll(rememberScrollState()).padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Text("专项热身 · ${state.course?.allItems()?.getOrNull(pending)?.name.orEmpty()}", fontWeight = FontWeight.Bold, fontSize = 21.sp)
            Text(emergencyNotice(age), color = YangXiaColors.Danger)
            Text(originalGuide(state.course?.source?.product, state.specific[pending].orEmpty()), fontSize = 18.sp, lineHeight = 26.sp)
            Text("正式组已暂停。按成品核对本项，已做过的无需重复。有不适请停止，保存记录并如实补报。")
            Button(onClick = onTogglePause, modifier = Modifier.fillMaxWidth()) { Text("已按原文核对，继续正式训练") }
            OutlinedButton(onClick = onFinish, modifier = Modifier.fillMaxWidth()) { Text("停止并记录实际练习") }
        }
        return
    }
    if (state.standPending && state.status == WorkoutPhaseStatus.PAUSED) {
        StandScreen(state, onFinish)
        return
    }
    val course = state.course
    val timeline = state.plan?.timeline
    val figure: FigureFrame? = remember(timeline, course, motionMetaMap, state.elapsedSec) {
        if (timeline != null && course != null) LiveViewMath.motionAt(timeline, course, motionMetaMap, state.elapsedSec) else null
    }
    val isPaused = state.status == WorkoutPhaseStatus.PAUSED
    val manual = manualAlternateAction(course, state.startEventId, isPaused, manualSets)
    // 训练中不能把两份快照拼成一条记录。选择替换后结束原课，已播放的部分照实保留。
    var dismissed by remember(state.startEventId, isPaused) { mutableStateOf(false) }
    val remainingGrip = if (isPaused) state.remainingGripText() else null
    if (remainingGrip != null && !dismissed) {
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { dismissed = true },
            title = { Text("握力累了，需要停止播放吗？") },
            text = { Text(emergencyAction(age) + "有不适就停下，安全后再如实记录。仅握力累时，可停播后核对剩余整组的替换。停播后不能继续原课，只保存已练部分，按调整过处理，不作为加量依据。") },
            confirmButton = { androidx.compose.material3.TextButton(onClick = onGripStop) { Text("停播，保留已练部分") } },
            dismissButton = { androidx.compose.material3.TextButton(onClick = { dismissed = true }) { Text("保持暂停") } },
        )
    }

    val curStageIdx = remember(timeline, state.elapsedSec) {
        if (timeline != null) LiveViewMath.stageIndexAt(timeline, state.elapsedSec) else 0
    }
    val canNextStage = timeline != null && curStageIdx < timeline.stages.lastIndex
    val fills = remember(timeline, curStageIdx, state.elapsedSec) {
        if (timeline != null) segmentFills(timeline, curStageIdx.coerceAtLeast(0), state.elapsedSec) else emptyList()
    }
    val leftText = formatClock(frame?.left ?: 0.0)

    // 阶段 9：培训期的课开头的呼吸练习、动作前的讲解各一屏（设计稿"呼吸练习""讲解"）
    val evNow = remember(timeline, state.elapsedSec) {
        timeline?.let { tl -> tl.events.getOrNull(LiveViewMath.eventIndexAt(tl.events, state.elapsedSec)) }
    }
    if (frame != null && course != null && evNow != null) {
        val chrome = TrainingChrome(fills, leftText, isPaused, canNextStage, state.narrationOn, onTogglePause, onPrevStage, onNextStage, onFinish, narrating = state.narrating, manual = manual, age = age)
        val practice = evNow.view.practice
        val explain = evNow.view.explain
        if (frame.mode == "breathing" && practice != null) {
            BreathingPracticePanel(frame, course, practice.n, practice.of, chrome)
            return
        }
        if (frame.mode == "explain" && explain != null) {
            val left = (explain.secLeft - (state.elapsedSec - evNow.time)).coerceAtLeast(0.0)
            ExplainPanel(frame, course, explain.itemIndex, explain.total - left, explain.total, figure, motionRawMap, chrome, voiceState = state.voiceState, voiceScriptId = state.voiceScriptId)
            return
        }
    }

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .background(YangXiaColors.WorkoutGround)
            .padding(horizontal = 16.dp, vertical = if (wideHeader) 4.dp else 12.dp),
    ) {
        val isLandscape = maxWidth > maxHeight
        val compact = !isLandscape && maxHeight < 640.dp

        if (isLandscape) {
            val largeText = LocalDensity.current.fontScale > 1.2f
            Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(if (wideHeader) 4.dp else 6.dp)) {
                Row(modifier = Modifier.weight(1f).fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    Column(
                        modifier = Modifier.weight(1.08f).fillMaxHeight(),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (!wideHeader) TitleBlock(frame, titleSp = 18)
                        MotionLottieCard(
                            figure = figure,
                            rawJson = figure?.let { motionRawMap[it.clip] },
                            frame = frame,
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                            paused = isPaused,
                        )
                        if (!largeText) WorkoutSafetyNote(age = age)
                    }
                    Column(
                        modifier = Modifier.weight(1.16f).fillMaxHeight(),
                        verticalArrangement = Arrangement.spacedBy(if (wideHeader) 4.dp else 10.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        SegmentBar(fills)
                        FittedCounter(frame, Modifier.weight(1f).fillMaxWidth(), 176.dp)
                        PhasePill(frame, compact = true)
                    }
                    Column(
                        modifier = (if (largeText) Modifier.width(landscapeControlWidth()) else Modifier.weight(0.82f)).fillMaxHeight(),
                        verticalArrangement = Arrangement.spacedBy(if (wideHeader) 4.dp else 10.dp),
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                            LeftClock(leftText, manual)
                            EndButton(onFinish)
                        }
                        Box(Modifier.weight(1f).fillMaxWidth()) {
                            if (!largeText) NextCard(frame?.next.orEmpty(), stacked = true)
                        }
                        PauseButton(isPaused, onTogglePause, Modifier.fillMaxWidth(), height = if (largeText) 56.dp else 68.dp)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            StageButton("上一段", true, onPrevStage, Modifier.weight(1f), height = 50.dp)
                            StageButton("下一段", canNextStage, onNextStage, Modifier.weight(1f), height = 50.dp)
                        }
                    }
                }
                if (largeText) WorkoutSafetyNote(age = age)
            }
        } else {
            Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(if (compact) 7.dp else 9.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    TitleBlock(frame, titleSp = if (compact) 18 else 20, modifier = Modifier.weight(1f))
                    LeftClock(leftText, manual)
                    EndButton(onFinish)
                }
                SegmentBar(fills)
                PortraitPacing(frame, compact, Modifier.weight(1f).fillMaxWidth()) { modifier ->
                    MotionLottieCard(
                        figure = figure,
                        rawJson = figure?.let { motionRawMap[it.clip] },
                        frame = frame,
                        modifier = modifier,
                        paused = isPaused,
                    )
                }
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                    StageButton("上一段", true, onPrevStage, Modifier.weight(1f), height = if (compact) 52.dp else 60.dp)
                    PauseButton(isPaused, onTogglePause, Modifier.weight(1.5f), height = if (compact) 56.dp else 66.dp)
                    StageButton("下一段", canNextStage, onNextStage, Modifier.weight(1f), height = if (compact) 52.dp else 60.dp)
                }
                Box(modifier = Modifier.fillMaxWidth().height(1.dp).background(YangXiaColors.WorkoutTrack))
                WorkoutSafetyNote(age = age)
            }
        }
    }
}

/** 先排好标题、操作和安全声明，再按实际剩余高度排示意、计数与口令。 */
@Composable
private fun PortraitPacing(frame: LiveFrame?, compact: Boolean, modifier: Modifier, motion: @Composable (Modifier) -> Unit) {
    BoxWithConstraints(modifier) {
        val gap = if (compact) 7.dp else 9.dp
        val spaceHeight = maxHeight
        val spaceWidth = maxWidth
        val tight = maxHeight < 252.dp
        val showNext = maxHeight >= 310.dp
        val motionHeight = if (compact || maxHeight < 390.dp) 94.dp else 150.dp
        Column(
            modifier = Modifier.fillMaxSize(),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(gap),
        ) {
            if (tight && frame?.mode == "rest") {
                // 换项用整行显示名称和每侧用量，倒数和呼吸并排。
                motion(Modifier.fillMaxWidth().height(spaceHeight * 0.46f))
                Row(
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.CenterHorizontally),
                ) {
                    FittedCounter(frame, Modifier.fillMaxHeight().width(spaceWidth * 0.39f), 124.dp)
                    PhasePill(frame, compact = true)
                }
            } else {
                if (tight) {
                    Row(
                        modifier = Modifier.weight(1f).fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        motion(Modifier.weight(1f).fillMaxHeight())
                        FittedCounter(frame, Modifier.fillMaxHeight().width(spaceWidth * 0.44f), 156.dp)
                    }
                } else {
                    motion(Modifier.fillMaxWidth().height(motionHeight))
                    FittedCounter(frame, Modifier.weight(1f).fillMaxWidth(), minOf(spaceWidth * 0.64f, 210.dp))
                }
                PhasePill(frame, compact = compact || tight)
                if (showNext) NextCard(frame?.next.orEmpty(), stacked = false)
            }
        }
    }
}

@Composable
private fun FittedCounter(frame: LiveFrame?, modifier: Modifier, limit: Dp) {
    BoxWithConstraints(modifier, contentAlignment = Alignment.Center) {
        val size = minOf(maxWidth, maxHeight, limit)
        if (size > 0.dp) CounterRing(frame, ringSize = size)
    }
}

@Composable
private fun TitleBlock(frame: LiveFrame?, titleSp: Int, modifier: Modifier = Modifier) {
    Column(modifier = modifier.testTag("workout-title")) {
        if (!frame?.sub.isNullOrBlank()) {
            Text(frame.sub, color = YangXiaColors.WorkoutInkMuted, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Text(
            text = frame?.title?.ifBlank { "准备开始" } ?: "准备开始",
            color = YangXiaColors.WorkoutInk,
            fontSize = titleSp.sp,
            fontWeight = FontWeight.Bold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/** 两个三字按钮，按单字换算。大字号下 sp 的缩放比例随字号变化。 */
@Composable
internal fun landscapeControlWidth(): Dp = with(LocalDensity.current) {
    maxOf(140.dp, 15.sp.toDp() * 6 + 38.dp)
}

@Composable
internal fun LeftClock(leftText: String, manual: (() -> Unit)? = null) {
    if (manual != null) {
        androidx.compose.material3.TextButton(onClick = manual, modifier = Modifier.testTag("manual-card")) {
            Text("肩点卡", color = YangXiaColors.WorkoutAccent)
        }
        return
    }
    Column(horizontalAlignment = Alignment.End, modifier = Modifier.testTag("workout-left")) {
        Text("还剩", color = YangXiaColors.WorkoutInkMuted, fontSize = 11.sp, lineHeight = 14.sp)
        Text(leftText, color = YangXiaColors.WorkoutInk, fontSize = 16.sp, lineHeight = 19.sp, fontWeight = FontWeight.Bold, style = TabularNumTextStyle)
    }
}

/** 结束要在 3 秒内再点一次（防做动作时误碰）。 */
@Composable
internal fun EndButton(onFinish: () -> Unit) {
    var armed by remember { mutableStateOf(false) }
    LaunchedEffect(armed) {
        if (armed) {
            delay(3000L)
            armed = false
        }
    }
    if (armed) {
        Button(
            onClick = onFinish,
            modifier = Modifier.height(44.dp).testTag("workout-end"),
            contentPadding = PaddingValues(horizontal = 5.dp),
            colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.Danger, contentColor = Color.White),
        ) { Text("确认结束", fontSize = 14.sp, fontWeight = FontWeight.Bold, maxLines = 1, softWrap = false) }
    } else {
        OutlinedButton(
            onClick = { armed = true },
            modifier = Modifier.height(44.dp).testTag("workout-end"),
            contentPadding = PaddingValues(horizontal = 14.dp),
            border = androidx.compose.foundation.BorderStroke(1.dp, Color(0xFF5A2F28)),
            colors = ButtonDefaults.outlinedButtonColors(contentColor = YangXiaColors.WorkoutDanger),
        ) { Text("结束", fontSize = 15.sp, maxLines = 1, softWrap = false) }
    }
}

@Composable
internal fun SegmentBar(fills: List<Float>) {
    Row(modifier = Modifier.fillMaxWidth().testTag("workout-segments"), horizontalArrangement = Arrangement.spacedBy(3.dp)) {
        fills.forEach { f ->
            Box(
                modifier = Modifier.weight(1f).height(6.dp).clip(RoundedCornerShape(3.dp)).background(YangXiaColors.WorkoutTrack),
            ) {
                if (f > 0f) Box(modifier = Modifier.fillMaxWidth(f).fillMaxHeight().background(YangXiaColors.WorkoutAccent))
            }
        }
    }
}

@Composable
private fun PausedBadge(modifier: Modifier = Modifier) {
    Text(
        text = "已暂停",
        color = YangXiaColors.WorkoutGround,
        fontSize = 12.sp,
        fontWeight = FontWeight.Bold,
        modifier = modifier
            .clip(RoundedCornerShape(50))
            .background(YangXiaColors.ExhaleRing)
            .padding(horizontal = 9.dp, vertical = 3.dp),
    )
}

/** 横屏的示意栏很窄，先给动作名单独一行，避免标记和组次挤掉名称。 */
@Composable
private fun RestHeading(next: LiveNextItem, change: Boolean, light: Boolean, modifier: Modifier = Modifier) {
    val accent = when {
        light && change -> YangXiaColors.NextItemBannerInk
        light -> YangXiaColors.NextSetBannerInk
        change -> Color(0xFF5A3918)
        else -> YangXiaColors.WorkoutAccent
    }
    BoxWithConstraints(modifier.fillMaxWidth()) {
        val narrow = maxWidth < with(LocalDensity.current) { 13.sp.toDp() * 17 + 12.dp }
        val title: @Composable (Modifier) -> Unit = { textModifier ->
            Text(
                next.name,
                modifier = textModifier.testTag("workout-next-name"),
                color = if (light) YangXiaColors.Ink else YangXiaColors.WorkoutInk,
                fontSize = 13.sp, lineHeight = 17.sp, fontWeight = FontWeight.Bold,
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
        }
        Column {
            if (narrow) title(Modifier.fillMaxWidth())
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    if (narrow) (if (change) "换项" else "下组") else (if (change) "下一个动作" else "下一组继续"),
                    color = if (light) Color.White else if (change) YangXiaColors.ExhaleText else YangXiaColors.WorkoutGround,
                    fontSize = 11.sp, lineHeight = 15.sp, fontWeight = FontWeight.Bold,
                    modifier = Modifier.clip(RoundedCornerShape(50)).background(accent).padding(horizontal = 7.dp, vertical = 1.dp),
                )
                if (!narrow) title(Modifier.weight(1f))
                Text(
                    next.set,
                    color = if (light) accent else YangXiaColors.WorkoutInk,
                    fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.SemiBold,
                    style = TabularNumTextStyle, maxLines = 1, softWrap = false,
                )
            }
        }
    }
}

@Composable
internal fun MotionLottieCard(
    figure: FigureFrame?,
    rawJson: String?,
    frame: LiveFrame? = null,
    explainMode: Boolean = false,
    fallbackNote: String = "",
    modifier: Modifier,
    paused: Boolean,
) {
    val nextItem = if (frame?.mode == "rest") frame.nextItem else null
    val isNextItem = nextItem != null && nextItem.itemIndex != frame?.itemIndex
    val result = if (figure != null && !rawJson.isNullOrBlank()) {
        val cacheKey = remember(figure.clip, rawJson) { "${figure.clip}:${rawJson.hashCode()}" }
        rememberLottieComposition(LottieCompositionSpec.JsonString(rawJson), cacheKey = cacheKey)
    } else null
    val failed = result?.isFailure == true
    val composition = result?.value
    if (figure != null && result != null && !failed && nextItem != null) {
        val bannerBg = if (isNextItem) YangXiaColors.NextItemBannerBg else YangXiaColors.NextSetBannerBg
        val bannerLine = if (isNextItem) YangXiaColors.NextItemBannerLine else YangXiaColors.NextSetBannerLine
        val poseLabel = when {
            figure.isAnimatedPreview -> "提前动画示范"
            figure.isStaticHold && frame?.over == "还剩" -> "静态保持"
            else -> "准备起姿"
        }
        val subCaption = listOfNotNull(poseLabel, "示意一侧".takeIf { figure.perSide }, nextItem.sideDose).joinToString(" · ")
        Column(
            modifier = modifier
                .testTag("workout-motion")
                .clip(RoundedCornerShape(20.dp))
                .background(YangXiaColors.MotionCardLight)
                .border(1.5.dp, bannerLine, RoundedCornerShape(20.dp)),
        ) {
            RestHeading(
                nextItem, isNextItem, light = true,
                modifier = Modifier.background(bannerBg).padding(horizontal = 10.dp, vertical = 4.dp),
            )
            Box(modifier = Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                LottieAnimation(
                    composition = composition,
                    progress = { figure.lottieProgress },
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(start = 10.dp, end = 10.dp, top = 2.dp)
                        .testTag("workout-motion-lottie")
                        .semantics {
                            stateDescription = if (composition != null) "动图已载入 ${figure.clip} 进度 ${"%.3f".format(figure.lottieProgress)}" else "动图载入中"
                        },
                )
                if (paused) PausedBadge(Modifier.align(Alignment.TopEnd).padding(6.dp))
            }
            Text(
                text = subCaption,
                lineHeight = 14.sp,
                color = YangXiaColors.Ink2,
                fontSize = 11.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier
                    .testTag("workout-preview-caption")
                    .padding(start = 8.dp, bottom = 4.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(YangXiaColors.MotionPillBg)
                    .padding(horizontal = 8.dp, vertical = 2.dp),
            )
        }
        return
    }

    if (figure != null && result != null && !failed) {
        val caption = when {
            explainMode || figure.note == "explain" -> {
                val base = when {
                    figure.isAnimatedPreview -> "动作示范 · 循环演示"
                    figure.isStaticHold -> "动作示范 · 静态保持"
                    else -> "动作示范 · 起始姿势"
                }
                if (figure.perSide) "$base · 示意一侧" else base
            }
            figure.note == "switch-side" -> "换另一侧 · 起始姿势"
            figure.note == "done" -> "动作示意"
            figure.note == "ready" || frame?.mode == "prep" -> if (figure.perSide) "准备起姿 · 示意一侧" else "准备 · 起始姿势"
            else -> {
                val base = if (figure.isStaticHold) "动作示意 · 静态保持" else "动作示意"
                if (figure.perSide) "$base · 示意一侧" else base
            }
        }
        Box(
            modifier = modifier
                .testTag("workout-motion")
                .clip(RoundedCornerShape(20.dp))
                .background(YangXiaColors.MotionCardLight),
            contentAlignment = Alignment.Center,
        ) {
            // 真机核对用：动图载没载进来、现在播到哪（不靠截图认）
            LottieAnimation(
                composition = composition,
                progress = { figure.lottieProgress },
                modifier = Modifier
                    .fillMaxSize()
                    .padding(start = 12.dp, end = 12.dp, top = 6.dp, bottom = 24.dp)
                    .testTag("workout-motion-lottie")
                    .semantics {
                        stateDescription = if (composition != null) "动图已载入 ${figure.clip} 进度 ${"%.3f".format(figure.lottieProgress)}" else "动图载入中"
                    },
            )
            Text(
                text = caption,
                color = YangXiaColors.Ink2,
                fontSize = 11.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier
                    .align(Alignment.BottomStart)
                    .padding(start = 10.dp, bottom = 6.dp)
                    .clip(RoundedCornerShape(50))
                    .background(YangXiaColors.MotionPillBg)
                    .padding(horizontal = 9.dp, vertical = 2.dp),
            )
            if (paused) PausedBadge(Modifier.align(Alignment.TopEnd).padding(8.dp))
        }
        return
    }

    // 无动图时采用深色沉浸提示卡：休息态直接展示下一组预告，平时展示呼吸节拍引导，不标错误的"动作示意"
    Box(
        modifier = modifier
            .testTag("workout-motion")
            .clip(RoundedCornerShape(20.dp))
            .background(YangXiaColors.WorkoutCard)
            .border(1.dp, YangXiaColors.WorkoutLine, RoundedCornerShape(20.dp))
            .padding(horizontal = 14.dp, vertical = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        if (nextItem != null) {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                RestHeading(nextItem, isNextItem, light = false)
                if (nextItem.detail.isNotBlank()) {
                    Text(
                        text = if (failed) "${nextItem.detail} · 示意图未载入" else nextItem.detail,
                        modifier = Modifier.testTag("workout-next-detail"),
                        color = YangXiaColors.WorkoutInkMuted,
                        fontSize = 13.sp,
                        lineHeight = 17.sp,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        } else {
            val hint = fallbackNote.ifBlank { frame?.phase.orEmpty() }.ifBlank { "跟着语音和呼吸节拍做" }
            Text(
                text = if (failed) "示意图未载入 · $hint" else hint,
                color = YangXiaColors.WorkoutInkMuted,
                fontSize = 15.sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (paused) PausedBadge(Modifier.align(Alignment.TopEnd))
    }
}

@Composable
private fun CounterRing(frame: LiveFrame?, ringSize: Dp) {
    val isRest = frame?.mode == "rest"
    val (disc, edge) = when (frame?.breath) {
        "inhale" -> YangXiaColors.InhaleDisc to YangXiaColors.InhaleRing
        "exhale" -> YangXiaColors.ExhaleDisc to YangXiaColors.ExhaleRing
        else -> YangXiaColors.WorkoutCard to YangXiaColors.WorkoutLine
    }
    val bigText = frame?.big?.ifBlank { "--" } ?: "--"
    val isWord = bigText != "--" && bigText.any { !it.isDigit() }
    val isThreePlus = !isWord && bigText.length >= 3
    val bigFontSp = when {
        isWord -> (ringSize.value * 0.20f).coerceIn(22f, 44f)
        isThreePlus -> (ringSize.value * 0.28f).coerceIn(30f, 60f)
        else -> (ringSize.value * 0.37f).coerceIn(36f, 80f)
    }
    val overSp = (ringSize.value * 0.064f).coerceIn(11f, 13f)
    val smallSp = if (isRest) {
        (ringSize.value * 0.064f).coerceIn(11.5f, 13.5f)
    } else {
        (ringSize.value * 0.076f).coerceIn(12f, 15.5f)
    }

    // 圈内数字随实际直径缩放，避免系统大字把倒计数挤出圆外。
    val density = LocalDensity.current
    val numberSize = with(density) { minOf(bigFontSp.sp.toDp(), ringSize * 0.42f).toSp() }
    val sweep = ((frame?.ring ?: 0.0) * 360.0).toFloat()
    Box(modifier = Modifier.size(ringSize).testTag("workout-ring"), contentAlignment = Alignment.Center) {
        Canvas(modifier = Modifier.fillMaxSize()) {
            val stroke = (ringSize.value * 0.046f).coerceIn(6f, 10f).dp.toPx().coerceAtMost(size.minDimension / 4f)
            val half = stroke / 2f
            val arcTopLeft = Offset(half, half)
            val arcSize = Size(size.width - stroke, size.height - stroke)
            drawArc(
                color = YangXiaColors.WorkoutTrack,
                startAngle = 0f,
                sweepAngle = 360f,
                useCenter = false,
                topLeft = arcTopLeft,
                size = arcSize,
                style = Stroke(width = stroke),
            )
            drawArc(
                color = if (isRest) YangXiaColors.WorkoutRestArc else YangXiaColors.WorkoutAccent,
                startAngle = -90f,
                sweepAngle = sweep,
                useCenter = false,
                topLeft = arcTopLeft,
                size = arcSize,
                style = Stroke(width = stroke, cap = StrokeCap.Round),
            )
            val outerInnerR = size.minDimension / 2f - stroke
            val r = outerInnerR * (if (isRest) 0.90f else 0.86f)
            drawCircle(color = if (isRest) YangXiaColors.WorkoutCard else disc, radius = r)
            if (!isRest) {
                drawCircle(color = edge, radius = r, style = Stroke(width = 2.dp.toPx()))
                if (frame?.breath != null) {
                    val innerDashR = r - 9.dp.toPx()
                    if (innerDashR > 16f) {
                        drawCircle(
                            color = edge.copy(alpha = 0.28f),
                            radius = innerDashR,
                            style = Stroke(
                                width = 1.5.dp.toPx(),
                                pathEffect = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 6.dp.toPx())),
                            ),
                        )
                    }
                }
            }
        }
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            if (!frame?.over.isNullOrBlank()) {
                Text(
                    // 换项名称和组次已在示意卡上，圈内只提示倒数。
                    text = if (isRest && frame.small.isBlank()) "准备" else frame.over,
                    color = YangXiaColors.WorkoutInkMuted,
                    fontSize = overSp.sp,
                    lineHeight = (overSp + 3f).sp,
                    style = TextStyle(platformStyle = PlatformTextStyle(includeFontPadding = false)),
                )
            }
            Text(
                text = bigText,
                color = YangXiaColors.WorkoutInk,
                modifier = Modifier.testTag("workout-count"),
                fontSize = numberSize,
                lineHeight = numberSize,
                fontWeight = FontWeight.ExtraBold,
                maxLines = 1,
                softWrap = false,
                style = TabularNumTextStyle,
            )
            if (!frame?.small.isNullOrBlank()) {
                Text(
                    text = if (isRest && ringSize < 120.dp) "秒" else frame.small,
                    color = YangXiaColors.WorkoutInkMuted,
                    fontSize = smallSp.sp,
                    lineHeight = (smallSp + 3f).sp,
                    maxLines = 1,
                    softWrap = false,
                    style = TabularNumTextStyle,
                )
            }
        }
    }
}

/** 这一拍在做什么：吸气蓝、呼气橙，带节奏秒数。 */
@Composable
private fun PhasePill(frame: LiveFrame?, compact: Boolean = false) {
    val phase = frame?.phase.orEmpty()
    if (phase.isBlank()) return
    val (bg, line, dot, text) = when (frame?.breath) {
        "inhale" -> listOf(YangXiaColors.InhaleDisc, Color(0xFF2A4A6B), YangXiaColors.InhaleRing, YangXiaColors.InhaleText)
        "exhale" -> listOf(YangXiaColors.ExhaleDisc, Color(0xFF6B4A22), YangXiaColors.ExhaleRing, YangXiaColors.ExhaleText)
        else -> listOf(YangXiaColors.WorkoutCard, YangXiaColors.WorkoutLine, YangXiaColors.WorkoutAccent, YangXiaColors.WorkoutInk)
    }
    Row(
        modifier = Modifier
            .testTag("workout-phase")
            .clip(RoundedCornerShape(50))
            .background(bg)
            .border(1.dp, line, RoundedCornerShape(50))
            .padding(horizontal = if (compact) 13.dp else 16.dp, vertical = if (compact) 5.dp else 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(9.dp),
    ) {
        Box(modifier = Modifier.size(9.dp).clip(CircleShape).background(dot))
        Text(
            text = phase,
            modifier = Modifier.weight(1f, fill = false).testTag("workout-phase-label"),
            color = text,
            fontSize = (if (compact) 16 else 19).sp,
            lineHeight = (if (compact) 20 else 24).sp,
            fontWeight = FontWeight.Bold,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        val phaseSec = frame?.phaseSec.orEmpty()
        if (phaseSec.isNotBlank()) {
            Text(phaseSec, modifier = Modifier.testTag("workout-phase-seconds"), color = dot, fontSize = (if (compact) 14 else 15).sp, style = TabularNumTextStyle, maxLines = 1, softWrap = false)
        }
    }
}

@Composable
private fun NextCard(next: String, stacked: Boolean) {
    if (next.isBlank()) return
    val label = "接下来"
    if (stacked) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .testTag("workout-next-card")
                .clip(RoundedCornerShape(14.dp))
                .background(YangXiaColors.WorkoutCard)
                .border(1.dp, YangXiaColors.WorkoutLine, RoundedCornerShape(14.dp))
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(label, color = YangXiaColors.WorkoutInkMuted, fontSize = 12.sp)
            Text(next, color = YangXiaColors.WorkoutInk, fontSize = 13.sp, lineHeight = 18.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
    } else {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .testTag("workout-next-card")
                .clip(RoundedCornerShape(14.dp))
                .background(YangXiaColors.WorkoutCard)
                .border(1.dp, YangXiaColors.WorkoutLine, RoundedCornerShape(14.dp))
                .padding(horizontal = 14.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(label, color = YangXiaColors.WorkoutInkMuted, fontSize = 13.sp)
            Text(next, color = YangXiaColors.WorkoutInk, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(start = 10.dp))
        }
    }
}

@Composable
internal fun PauseButton(isPaused: Boolean, onClick: () -> Unit, modifier: Modifier, height: Dp) {
    Button(
        onClick = onClick,
        modifier = modifier.height(height).testTag("workout-pause"),
        contentPadding = PaddingValues(horizontal = 6.dp),
        shape = RoundedCornerShape(22.dp),
        colors = ButtonDefaults.buttonColors(
            containerColor = if (isPaused) YangXiaColors.ExhaleRing else YangXiaColors.WorkoutAccent,
            contentColor = YangXiaColors.WorkoutGround,
        ),
    ) { Text(if (isPaused) "继续" else "暂停", fontSize = 20.sp, fontWeight = FontWeight.Bold, maxLines = 1, softWrap = false) }
}

@Composable
internal fun StageButton(label: String, enabled: Boolean, onClick: () -> Unit, modifier: Modifier, height: Dp) {
    OutlinedButton(
        onClick = onClick,
        enabled = enabled,
        modifier = modifier.height(height).testTag("workout-stage-$label"),
        shape = RoundedCornerShape(20.dp),
        contentPadding = PaddingValues(horizontal = 3.dp),
        border = androidx.compose.foundation.BorderStroke(1.dp, YangXiaColors.WorkoutLine),
        colors = ButtonDefaults.outlinedButtonColors(containerColor = YangXiaColors.WorkoutCard, contentColor = YangXiaColors.WorkoutInk),
    ) { Text(label, fontSize = 15.sp, maxLines = 1, softWrap = false) }
}
