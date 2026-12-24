package com.yangxia.app.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.player.CourseDto
import com.yangxia.app.day.lessonName
import com.yangxia.app.player.ManualAlternateDto
import com.yangxia.app.ui.theme.TabularNumTextStyle
import com.yangxia.app.ui.theme.YangXiaColors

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
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(YangXiaColors.Surface)
            .border(1.dp, YangXiaColors.CardLine, RoundedCornerShape(18.dp))
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text("手动换侧动作", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
        Text("${whenToDo}播放时长不含这一项。", fontSize = 14.sp, lineHeight = 21.sp, color = YangXiaColors.Ink2)
        ManualInstructions(card)
    }
}

@Composable
private fun ManualInstructions(card: ManualAlternateDto) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(YangXiaColors.Ground)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(dose(card), fontSize = 15.sp, lineHeight = 22.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink, style = TabularNumTextStyle)
        if (card.cues.how.isNotBlank()) Text(card.cues.how, fontSize = 14.sp, lineHeight = 21.sp, color = YangXiaColors.Ink)
        if (!card.cues.breath.isNullOrBlank()) Text(card.cues.breath, fontSize = 14.sp, lineHeight = 21.sp, color = YangXiaColors.InhaleInk)
        if (card.cues.points.isNotBlank()) Text(card.cues.points, fontSize = 13.sp, lineHeight = 20.sp, color = YangXiaColors.Ink2)
        if (card.cues.errors.isNotBlank()) Text("注意避免" + card.cues.errors, fontSize = 13.sp, lineHeight = 20.sp, color = YangXiaColors.WarnInk)
        if (card.cues.force.isNotBlank()) Text(card.cues.force, fontSize = 13.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold, color = YangXiaColors.Ink)
        Text("先用哪只手都可以。每次放回再换手，自己数次数。支撑时不用碰手机。有不适就停。", fontSize = 13.sp, lineHeight = 20.sp, color = YangXiaColors.Ink2)
    }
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
        containerColor = YangXiaColors.Surface,
        title = { Text(if (atEnd) "手动换侧 · 播放已结束" else "手动换侧 · 已暂停", fontWeight = FontWeight.Bold, color = YangXiaColors.Ink) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                course.lessonName()?.let { Text(it.label, color = YangXiaColors.AccentStrong) }
                Text(position(course, card), fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = YangXiaColors.AccentStrong)
                ManualInstructions(card)
                Text("两侧都做完一组，回到安全姿势再点。这里只帮你记组数，不自动打卡或作为进阶依据。", fontSize = 13.sp, lineHeight = 19.sp, color = YangXiaColors.Ink2)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(YangXiaColors.AccentSoft)
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text("辅助计数", fontSize = 13.sp, color = YangXiaColors.AccentStrong)
                    Text("本次已做 $done / ${card.sets} 组", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.AccentStrong, style = TabularNumTextStyle)
                }
                Button(
                    onClick = { done = (done + 1).coerceAtMost(card.sets) },
                    enabled = done < card.sets,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("manual-set"),
                    shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.Accent),
                ) { Text("这组做完了", fontWeight = FontWeight.Bold) }
                if (done > 0) {
                    TextButton(onClick = { done-- }, modifier = Modifier.fillMaxWidth()) { Text("撤销上一组", color = YangXiaColors.Ink2) }
                }
            }
        },
        confirmButton = { TextButton(onClick = { open = false }) { Text(if (atEnd) "返回总结" else "关闭，保持暂停") } },
    )
    return { open = true }
}
