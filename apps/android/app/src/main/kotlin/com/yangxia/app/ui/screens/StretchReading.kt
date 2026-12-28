package com.yangxia.app.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.FilterChip
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.day.*
import com.yangxia.app.ui.theme.YangXiaColors as C
import kotlinx.serialization.encodeToString
import okio.ByteString.Companion.encodeUtf8

// 对应居家起始版原 stretches.rest 解码后的完整文字、保护说明、左右与用量。
// 原件变化后，必须逐项重核下列解释。停止展示对照，不影响原拉伸引导。
private const val REST_TEXT_HASH = "21ef1b3b84de2d143b8ff09e5058f4792ee8caabc4c47061d336a5bf6a6c0e0f"

internal fun DayView.readableStretch(product: String, eligible: Boolean): StretchSequence? {
    if (!eligible || product != "18-39岁-居家版" || spec.version != 1 ||
        spec.age != "a18" || spec.venue != "home" || spec.week != 2) return null
    val plan = state.calendar ?: return null
    val start = plan.weekStart ?: return null
    val end = plan.weekEnd ?: return null
    if (!plan.pilot || !plan.managed || plan.templateHash.isBlank() || plan.stretchReadingOn != date ||
        plan.awaitingStart || date !in start..end || cache.blocked != null || reviewRestricted ||
        state.needsSync || state.halfReminder || state.decision != "照常" ||
        state.starts.isNotEmpty() || state.appointments.any { it.kind != "recovery" || it.activityState == "started" } ||
        !permitsRelax("stretch") || spec.schedule?.recoveries?.contains("stretch") != true) return null
    val rest = spec.stretches["rest"] ?: return null
    return rest.takeIf { dayJson.encodeToString(it).encodeUtf8().sha256().hex() == REST_TEXT_HASH }
}

private data class ReadingExample(
    val name: String,
    val hint: String,
    val exit: String,
    val question: String,
    val answer: String,
)

// 与原成品按完整动作名匹配。选项仅供辨认，没有跟练顺序。
private val examples = listOf(
    ReadingExample("臀肌 · 仰卧 4 字", "右脚踝搭左膝，抱左大腿，拉的是右臀。", "吸气，慢慢松开。",
        "换侧后，左脚踝搭右膝，抱住右大腿，哪边臀部被拉？", "左臀。看实际拉伸侧，不能只看抱住的腿。"),
    ReadingExample("股四头肌", "抓右脚踝，拉的是右大腿前侧。", "吸气，慢慢松手放下脚。",
        "扶墙抓左脚踝，拉的是哪边？", "左大腿前侧。"),
    ReadingExample("腘绳肌", "左腿伸直，拉的是左大腿后侧。", "吸气，慢慢坐直。",
        "坐地时右腿伸直，拉的是哪边？", "右大腿后侧。"),
    ReadingExample("髋屈肌 · 跪姿弓步", "右膝在后跪地，拉的是右大腿根前侧。", "吸气，髋慢慢退回来。",
        "左膝在后跪地，看哪一侧的哪个部位？", "左大腿根前侧。"),
    ReadingExample("小腿 · 弓步压墙", "左腿后撤、脚跟着地，拉的是左小腿肚。", "吸气，身体慢慢回正。",
        "扶墙时左腿在前、右腿后撤伸直，脚跟压住地面，拉的是哪边？", "右小腿肚。"),
)

/** 与开练、计时、补传完全分开。额外的本段培训、复盘及身份条件由今天页传入。 */
@Composable
internal fun StretchReading(v: DayView, product: String, eligible: Boolean) {
    val rest = remember(v, product, eligible) { v.readableStretch(product, eligible) } ?: return
    var open by remember(v.identity, v.state, product) { mutableStateOf(false) }
    OutlinedButton(onClick = { open = true }, modifier = Modifier.testTag("stretch-reading-open")) {
        Text("看拉伸说明 · 分清左右侧")
    }
    if (!open) return
    AlertDialog(
        onDismissRequest = { open = false },
        containerColor = C.Surface,
        title = { Text("全身拉伸 · 读懂左右侧", color = C.Ink, fontSize = 18.sp) },
        text = { ReadingContent(rest) },
        confirmButton = {
            TextButton(onClick = { open = false }, modifier = Modifier.testTag("stretch-reading-close")) {
                Text("返回原安排")
            }
        },
    )
}

@Composable
private fun ReadingContent(rest: StretchSequence) {
    var example by remember { mutableStateOf(examples.first()) }
    var compare by remember { mutableStateOf(false) }
    val step = rest.steps.single { it.name == example.name }
    val gap = Arrangement.spacedBy(8.dp)
    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = gap) {
        Text("只看文字，不跟做。任选一张，不计时、不打卡，也不收集答案。", color = C.AccentStrong)
        Text("不适就停，回到安全姿势再操作。$EMERGENCY_NOTICE", color = C.WarnInk,
            fontSize = 13.sp, lineHeight = 19.sp)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            examples.forEach { card ->
                FilterChip(selected = card == example, onClick = { example = card },
                    label = { Text(card.name) }, modifier = Modifier.testTag("stretch-reading-${card.name}"))
            }
        }
        FlowRow(horizontalArrangement = gap) {
            FilterChip(selected = !compare, onClick = { compare = false }, label = { Text("原说明") })
            FilterChip(selected = compare, onClick = { compare = true }, label = { Text("加一行解释") })
        }
        Text(step.name, color = C.Ink, fontWeight = FontWeight.Bold)
        Text(step.text, color = C.Ink, modifier = Modifier.testTag("stretch-reading-original"))
        step.sideLabel?.let { Text(it, color = C.AccentStrong) }
        Text(step.breathing, color = C.Ink2)
        if (step.name == "髋屈肌 · 跪姿弓步") {
            Text(rest.notes.last(), color = C.WarnInk)
        }
        if (compare) {
            Column(Modifier.fillMaxWidth().background(C.AccentSoft, RoundedCornerShape(12.dp)).padding(12.dp),
                verticalArrangement = gap) {
                Text("示例中的这一侧", color = C.AccentStrong, fontWeight = FontWeight.Bold)
                Text(example.hint, color = C.Ink)
                Text("怎样结束这个姿势", color = C.AccentStrong, fontWeight = FontWeight.Bold)
                Text(example.exit, color = C.Ink)
            }
        }
        key(example, compare) {
            ReadingAnswer("换个例子试读", example.question, example.answer, "side")
            ReadingAnswer("只做一侧就退出呢？", "能把整套拉伸记为完成吗？",
                "不能。另一侧仍未确认，整套拉伸未完成。如果不适，立即停下，不等计时、不补另一侧。", "partial")
        }
        Text("全身拉伸的原说明 · ${rest.source}", color = C.Ink, fontWeight = FontWeight.Bold)
        val notes = if (step.name == "髋屈肌 · 跪姿弓步") rest.notes.dropLast(1) else rest.notes
        notes.forEach { Text(it, color = C.Ink2) }
        Text("未经专业审核，不是医学建议，不能替代医生的判断。", color = C.Ink2)
    }
}

@Composable
private fun ReadingAnswer(title: String, question: String, answer: String, tag: String) {
    var revealed by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth().background(C.Ground, RoundedCornerShape(12.dp)).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(title, color = C.Ink, fontWeight = FontWeight.Bold)
        Text(question, color = C.Ink)
        if (revealed) Text(answer, color = C.AccentStrong, modifier = Modifier.testTag("stretch-reading-answer-$tag"))
        TextButton(onClick = { revealed = !revealed }, modifier = Modifier.testTag("stretch-reading-show-$tag")) {
            Text(if (revealed) "收起答案" else "查看答案")
        }
    }
}
