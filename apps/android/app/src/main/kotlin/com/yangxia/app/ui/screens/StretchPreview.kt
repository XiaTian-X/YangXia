package com.yangxia.app.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.day.*
import com.yangxia.app.ui.theme.YangXiaColors as C

/** 章节范围按引导位置算。仅合并同一动作的第二侧，不合并别处再次出现的动作。 */
internal fun StretchChapter.originalSteps(positions: List<StretchPosition>): List<StretchStep> =
    positions.subList(startIndex, startIndex + count).filter { it.side != 2 }.map { it.step }

internal fun stretchTime(seconds: Int): String = listOfNotNull(
    (seconds / 60).takeIf { it > 0 }?.let { "$it 分钟" },
    (seconds % 60).takeIf { it > 0 }?.let { "$it 秒" },
).joinToString(" ")

/** 只接收已核实的一套原文，无开始、计时、保存回调。预览和实际跟练分开。 */
@Composable
internal fun StretchPreview(
    sequence: StretchSequence, chapters: List<StretchChapter>, afterPractice: Boolean, elective: Boolean = false,
) {
    var open by remember(sequence, afterPractice, elective) { mutableStateOf(false) }
    val title = when {
        afterPractice -> "腿臀训练 · 练后整理"
        elective -> FRIDAY_TITLE
        else -> "全身拉伸 · 主动恢复"
    }
    val duration = stretchTime(chapters.sumOf { it.seconds })
    Text("动作计时 $duration，换姿和休息另计。", color = C.Ink2, fontSize = 14.sp)
    OutlinedButton({ open = true }, Modifier.testTag("stretch-preview-open")) { Text("先看动作和示意图") }
    if (!open) return
    val positions = remember(sequence) { sequence.ordered() }
    AlertDialog(
        onDismissRequest = { open = false },
        containerColor = C.Surface,
        title = { Text(title, color = C.Ink, fontSize = 19.sp, fontWeight = FontWeight.Bold) },
        text = {
            var expanded by remember { mutableIntStateOf(-1) }
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(if (afterPractice) "只看本次整理，不影响已保存的主课。原文每侧 20–30 秒，跟练取 20 秒。" else
                    "只看说明不会开始或打卡。三个章节合为一轮。", color = C.Ink2)
                Text("有上下地面和跪姿动作。先看下方注意事项，有不适就停，安全后再操作手机。",
                    color = C.WarnInk, fontWeight = FontWeight.Medium)
                Text(STRETCH_RISE_NOTE, color = C.Ink2)
                chapters.forEachIndexed { index, chapter ->
                    val selected = expanded == index
                    OutlinedButton(
                        onClick = { expanded = if (selected) -1 else index },
                        modifier = Modifier.fillMaxWidth().testTag("stretch-preview-$index"),
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                    ) {
                        Text("${chapter.title} · ${stretchTime(chapter.seconds)}",
                            modifier = Modifier.weight(1f), color = C.AccentStrong)
                        Text(if (selected) "收起" else "展开", color = C.Ink2)
                    }
                    if (selected) {
                        CompositionLocalProvider(LocalPreviewGroup provides remember(index) { PreviewGroup() }) {
                            for (step in chapter.originalSteps(positions)) {
                                key(index, step.name) { PreviewStep(sequence, step, if (afterPractice) GuideUse.COOLDOWN else GuideUse.REST) }
                            }
                        }
                    }
                }
                Text("注意事项", color = C.Ink, fontWeight = FontWeight.Bold)
                for (note in sequence.notes) Text(note, color = C.Ink2)
                Text(sequence.source, color = C.Muted, fontSize = 13.sp)
            }
        },
        confirmButton = {
            TextButton({ open = false }, Modifier.testTag("stretch-preview-close")) {
                Text(if (afterPractice) "返回练后整理" else "返回原时段")
            }
        },
    )
}

@Composable
internal fun PreviewStep(sequence: StretchSequence, step: StretchStep, use: GuideUse) {
    var alternative by remember { mutableStateOf(false) }
    if (sequence.alternativeText(step) != null) {
        TextButton({ alternative = !alternative }, Modifier.testTag("preview-alternative-" + step.name)) {
            Text(if (alternative) "回到原动作" else "查看原文的替代做法 · " + step.name)
        }
    }
    val dose = step.seconds?.let { (if (step.perSide) " · 每侧 " else " · ") + stretchTime(it) }.orEmpty()
    if (alternative) {
        RecoveryAlternative(sequence, step, previewDose = dose)
    } else {
        Text(step.name + dose,
            color = C.Ink, fontWeight = FontWeight.Bold)
        step.sideLabel?.let { Text(it, color = C.AccentStrong) }
        Text(if (use == GuideUse.REST) closingDirections(step) else step.text, color = C.Ink)
        Text(step.breathing, color = C.Ink2)
        if (hasGuideFigure(use.scope, step.name)) {
            PreviewFigure(use.scope, step.name)
        } else if (step.name !in setOf("收尾深呼吸", "升温", "关节绕环")) {
            Text("本项暂无匹配示意，请看原文。", color = C.Ink2)
        }
    }
}

/** 热身和未分章节的随课整理只读原表。备注单独看，不在实际训练中新增步骤。 */
@Composable
internal fun PracticePreview(
    spec: Readiness, product: String, sequence: StretchSequence, day: String, warmup: Boolean,
    stopLesson: () -> Boolean = ::stopBreathingLesson,
) {
    val use = remember(spec, product, sequence, day, warmup) {
        guideUse(product, spec, sequence, day, warmup)
    } ?: return
    val title = if (warmup) "本次热身" else "本次练后整理"
    var open by remember { mutableStateOf(false) }
    GuideOpenButton("先看${title}示意", "practice-preview-open", warmup, stopLesson) { open = true }
    if (!open) return
    AlertDialog(
        onDismissRequest = { open = false },
        containerColor = C.Surface,
        title = { Text(title, color = C.Ink, fontSize = 19.sp, fontWeight = FontWeight.Bold) },
        text = {
            var selected by remember { mutableIntStateOf(-1) }
            Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(if (warmup) "只看说明，不确认热身。次数和节奏按本次原文。" else
                    "只看本次整理，不改主课记录。按本项时间练习。", color = C.Ink2)
                Text("有不适先停，安全后再操作手机。", color = C.WarnInk)
                if (!warmup) Text(STRETCH_RISE_NOTE, color = C.Ink2)
                sequence.steps.forEachIndexed { index, step ->
                    OutlinedButton({ selected = if (selected == index) -1 else index },
                        Modifier.fillMaxWidth().testTag("practice-step-$index")) {
                        Text(step.name + if (selected == index) " · 收起" else " · 展开")
                    }
                    if (selected == index) key(index) { PreviewStep(sequence, step, use) }
                }
                Text("本次提示", color = C.Ink, fontWeight = FontWeight.Bold)
                sequence.notes.forEach { Text(it, color = C.Ink2) }
                if (warmup) {
                    val name = when (day) { "A" -> "侧向摆腿"; "B" -> "空手肩外旋"; else -> "徒手 YTW" }
                    val scope = if (day == "C") "preview" else "warmup"
                    val id = if (day == "C") "ytw" else name
                    if (sequence.notes.any { name in it } && hasGuideFigure(scope, id)) {
                        OutlinedButton({ selected = if (selected == -2) -1 else -2 },
                            Modifier.testTag("practice-note")) {
                            Text(if (selected == -2) "收起示意" else "看${name}示意")
                        }
                        if (selected == -2) GuideFigure(scope, id)
                    }
                }
                Text(sequence.source, color = C.Muted, fontSize = 13.sp)
            }
        },
        confirmButton = {
            TextButton({ open = false }, Modifier.testTag("practice-preview-close")) { Text("返回$title") }
        },
    )
}

/** 章节内可同时看到多个示例，开始或拖动一幅先停同章前一幅，不保存播放进度。 */
private class PreviewGroup {
    var active: MutableIntState? = null
    fun select(next: MutableIntState) {
        active?.takeUnless { it === next }?.let { it.intValue++ }
        active = next
    }
}

private val LocalPreviewGroup = staticCompositionLocalOf<PreviewGroup?> { null }

@Composable
internal fun PreviewFigure(scope: String, name: String, side: Int = 0) {
    val group = LocalPreviewGroup.current
    val stop = remember(scope, name, side) { mutableIntStateOf(0) }
    GuideFigure(scope, name, side, beforePlay = { group?.select(stop); true }, stopKey = stop.intValue)
}

@Composable
internal fun GuideOpenButton(label: String, tag: String, warmup: Boolean, stopLesson: () -> Boolean, onOpen: () -> Unit) {
    var failed by remember { mutableStateOf(false) }
    OutlinedButton({
        failed = warmup && !stopLesson()
        if (!failed) onOpen()
    }, Modifier.testTag(tag)) { Text(label) }
    if (failed) Text("还没确认课前朗读已停止。请先停止朗读，再点「$label」。", color = C.WarnInk)
}
