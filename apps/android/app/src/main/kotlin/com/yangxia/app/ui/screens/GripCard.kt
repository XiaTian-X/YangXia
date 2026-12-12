package com.yangxia.app.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.day.GripPrompt
import com.yangxia.app.player.CourseItemDto
import com.yangxia.app.player.tempoSecondsText
import com.yangxia.app.ui.theme.YangXiaColors

/** 只列同批替换版中还没开始的整组。整轮做完再操作，不打断循环。 */
@Composable
internal fun GripCard(prompt: GripPrompt, busy: Boolean, advance: (GripPrompt) -> Unit, close: () -> Unit) {
    val g = prompt.guide
    val i = prompt.index
    Card(
        modifier = Modifier.fillMaxWidth().testTag("grip-guide"),
        shape = RoundedCornerShape(18.dp),
        colors = CardDefaults.cardColors(containerColor = YangXiaColors.Surface),
        border = BorderStroke(1.dp, YangXiaColors.CardLine),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("握力替换 · 原课已停播", fontWeight = FontWeight.Bold, fontSize = 16.sp, color = YangXiaColors.Ink)
            Text("只保存原课已经跟练的部分。这张卡帮你记住本次做到哪一轮，不另记训练，不用于加量。可随时停下。若有不适，停练并在上方记录。", fontSize = 14.sp, lineHeight = 21.sp, color = YangXiaColors.Ink2)
            if (i < 0) {
                Button(onClick = { advance(prompt) }, enabled = !busy, modifier = Modifier.testTag("grip-open")) {
                    Text("只有握力累，没有不适，查看剩余安排")
                }
            } else if (i < g.rounds.size) {
                if (i == 0 && g.interrupted) Text("刚才那项已经开始，不补做。")
                if (i > 0 || g.startsNewRound) Text("换轮前按原文休息 ${g.rest} 秒，已休息的时间算在内。")
                Text("第 ${g.firstRound + i} 轮剩余动作 · 按顺序连着做", fontWeight = FontWeight.Bold)
                for (item in g.rounds[i]) Text(instructions(item, g.breath))
                Text("先看完整轮。只在做完并回到安全姿势后点按。")
                Button(onClick = { advance(prompt) }, enabled = !busy, modifier = Modifier.testTag("grip-next")) {
                    Text("本轮剩余动作已做完")
                }
            } else Text("剩余安排已看完。请按实际情况保存原课记录。")
            if (i < g.rounds.size) TextButton(onClick = close) { Text("停止手动引导") }
        }
    }
}

private fun instructions(item: CourseItemDto, breath: String): String {
    if (item.mode == "timed") return "${item.name} · ${item.duration} 秒，保持自然呼吸"
    val amount = "${item.name} · ${item.reps} 次"
    if (item.exercise == "superman") return "替换划船 → $amount\n$breath"
    val t = item.tempo ?: return amount
    val up = (if (item.exercise == "glute-bridge") "抬起" else "起") + " ${t.up.tempoSecondsText()}呼气"
    val down = "下放 ${t.down.tempoSecondsText()}吸气"
    val top = t.top?.takeIf { it > 0 }?.let { "顶端停 ${it.tempoSecondsText()}，自然呼吸" }
    val bottom = t.bottom?.takeIf { it > 0 }?.let { "底部停 ${it.tempoSecondsText()}，自然呼吸" }
    val phases = t.ordered(up, top, down, bottom)
    return "$amount · ${phases.joinToString("，")}"
}
