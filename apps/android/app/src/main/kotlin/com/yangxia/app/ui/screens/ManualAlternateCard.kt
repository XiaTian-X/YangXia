package com.yangxia.app.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.ManualAlternateDto

private fun position(course: CourseDto, card: ManualAlternateDto): String {
    val next = course.allItems().getOrNull(card.at)
    return if (next == null) "最后一项" else "在第 ${card.at + 1} 项「${next.name}」前"
}

private fun dose(card: ManualAlternateDto) =
    "${card.name} · 第 ${card.level} 级\n${card.sets} 组，每侧 ${card.reps} 次，组间休息 ${card.rest} 秒。"

@Composable
internal fun ManualAlternatePreview(course: CourseDto) {
    val card = course.coaching?.manualAlternate ?: return
    val whenToDo = when {
        card.at == course.allItems().size -> "本部分最后做肩点。播放结束后，在保存记录前打开“肩点卡”。"
        card.at == 0 -> "本部分从肩点开始。核对通过并开练后，先暂停，点“肩点卡”。"
        else -> "${position(course, card)}，先暂停播放，点“肩点卡”。"
    }
    Text("${whenToDo}播放时长不含这一项。")
    ManualInstructions(card)
}

@Composable
private fun ManualInstructions(card: ManualAlternateDto) {
    Text(dose(card))
    Text(card.cues.how)
    Text(card.cues.breath.orEmpty())
    Text(card.cues.points)
    Text("注意避免" + card.cues.errors)
    Text(card.cues.force)
    Text("先用哪只手都可以。每次放回再换手，自己数次数。支撑时不用碰手机。有不适就停。")
}

/** 暂停和本部分末尾共用这次开练的临时计数，退出或恢复播放不提交练习。 */
@Composable
internal fun manualAlternateAction(
    course: CourseDto?, startId: String, available: Boolean, counter: MutableIntState? = null, atEnd: Boolean = false,
): (() -> Unit)? {
    val card = course?.coaching?.manualAlternate ?: return null
    val count = counter ?: rememberSaveable(startId, course.id) { mutableIntStateOf(0) }
    var done by count
    var open by rememberSaveable(startId, course.id, available) { mutableStateOf(false) }
    if (!available) return null
    if (open) AlertDialog(
        onDismissRequest = { open = false },
        title = { Text(if (atEnd) "手动换侧 · 播放已结束" else "手动换侧 · 已暂停") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(position(course, card))
                ManualInstructions(card)
                Text("两侧都做完一组，回到安全姿势再点。这里只帮你记组数，不自动打卡或作为进阶依据。")
                Text("本次已做 $done / ${card.sets} 组")
                Button(onClick = { done = (done + 1).coerceAtMost(card.sets) }, enabled = done < card.sets,
                    modifier = Modifier.testTag("manual-set")) { Text("这组做完了") }
                if (done > 0) TextButton(onClick = { done-- }) { Text("撤销上一组") }
            }
        },
        confirmButton = { TextButton(onClick = { open = false }) { Text(if (atEnd) "返回总结" else "关闭，保持暂停") } },
    )
    return { open = true }
}
