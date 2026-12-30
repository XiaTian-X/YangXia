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
    OutlinedButton({ open = true }, Modifier.testTag("stretch-preview-open")) { Text(if (elective) "先看动作和示意图" else "先看动作说明") }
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
                        if (!afterPractice && index == 2) {
                            Text("婴儿式的做法见上一章「背部与手臂」的最后一项。", color = C.Ink2)
                        }
                        for (step in chapter.originalSteps(positions)) {
                            key(index, step.name) { PreviewStep(sequence, step, elective) }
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
private fun PreviewStep(sequence: StretchSequence, step: StretchStep, elective: Boolean) {
    var alternative by remember { mutableStateOf(false) }
    if (elective && step.hasRecoveryAlternative) {
        TextButton({ alternative = !alternative }, Modifier.testTag("preview-alternative-" + step.name)) {
            Text(if (alternative) "回到原动作" else "查看替代做法 · " + step.name)
        }
    }
    if (alternative) {
        RecoveryAlternative(sequence, step)
    } else {
        val time = stretchTime(requireNotNull(step.seconds))
        Text(step.name + (if (step.perSide) " · 每侧 " else " · ") + time,
            color = C.Ink, fontWeight = FontWeight.Bold)
        step.sideLabel?.let { Text(it, color = C.AccentStrong) }
        Text(step.text, color = C.Ink)
        Text(step.breathing, color = C.Ink2)
        if (elective) RecoveryFigure(step.name)
    }
}
