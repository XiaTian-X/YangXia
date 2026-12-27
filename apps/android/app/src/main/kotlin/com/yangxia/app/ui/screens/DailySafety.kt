package com.yangxia.app.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.day.Question
import com.yangxia.app.day.Readiness
import com.yangxia.app.day.DayView
import com.yangxia.app.ui.theme.YangXiaColors as C

/** 当天报告和补答都按本次命中的原题组合排提示。只读判定，不写入或重放原报告。 */
@Composable
internal fun StopNotices(view: DayView, actions: DayActions, reported: Set<String>) {
    if (reported.isEmpty()) return
    val (first, selected) = remember(view.spec, reported) { view.spec.stopAdvice(reported) }
    if (first != null) Text(first, color = C.Danger, fontWeight = FontWeight.Bold)
    var notices by remember(view.identity, reported) { mutableStateOf<List<String>?>(null) }
    LaunchedEffect(view.identity, reported) {
        notices = if (selected.isEmpty()) emptyList() else try {
            val answer = actions.rules.decide(view.cache.spec, selected, "")
            check(answer.decision in setOf("今天不练", "生病停练") && answer.notices.isNotEmpty())
            answer.notices.map { it.currentEmergencyNotice() }.distinct()
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Exception) {
            view.spec.stopFallback(selected) + "当天规则未能核实。今天不练，按《安全须知》处理。安全后请更新并联网刷新。"
        }
    }
    val display = notices ?: view.spec.stopFallback(selected)
    for (line in display) Text(line, color = C.WarnInk, fontWeight = FontWeight.Bold)
}

internal enum class SafetyTopic(val tag: String, val title: String) {
    HEAD("head", "撞头与恢复"),
    PAIN("pain", "疼痛与肿胀"),
    DIZZY("dizzy", "头晕与晕倒"),
    CHEST("chest", "胸口与呼吸"),
    ILL("ill", "生病与恢复"),
    GLUCOSE("glucose", "用降糖药或胰岛素"),
    OTHER("other", "其他停练条件"),
}

/** 只分组展示。题目、阳性项编号和停练判定仍来自本人成品。 */
internal fun Readiness.safetyTopics() = questions.filter { it.safety }.groupBy {
    when (it.id) {
        "hit-head", "head-medical" -> SafetyTopic.HEAD
        "calf", "painMedical", "pain" -> SafetyTopic.PAIN
        "dizzyMedical", "dizzy" -> SafetyTopic.DIZZY
        "illChest", "chest" -> SafetyTopic.CHEST
        "postIll", "ill" -> SafetyTopic.ILL
        "glucoseChest", "glucoseDizzy", "glucoseSymptoms", "glucoseSpeech", "glucose" -> SafetyTopic.GLUCOSE
        else -> SafetyTopic.OTHER
    }
}

// 仅合并已逐句核对的同组信号。新增题、同编号改题或缺题时，概览直接展示这组原文。
internal fun List<Question>.safetyPreview(): String {
    val medical = "还有符合安全须知中要就医的情况吗？包括停下来仍不缓解或反复出现的停止信号。"
    val medicalHint = "安全须知要求就医，包括停下仍不缓解或反复的信号"
    val chest = "还有胸痛、胸闷、心慌或异常气短吗？"
    return when (map { it.text }) {
        listOf(
            "一侧小腿突然又肿又疼吗？",
            "关节痛一直不缓解、反复出现，或疼痛已到成品要求就医的情形吗？",
            "还有新出现的关节肿痛、关节痛或刺痛吗？",
        ) -> "一侧小腿突然又肿又疼，新出现关节肿痛、关节痛或刺痛，关节痛反复、不缓解或疼痛已需就医"
        listOf(
            "今天晕倒过，或者头晕、眼前发黑一直不缓解或反复出现吗？",
            "还有头晕、眼前发黑、站不稳或快晕倒的感觉吗？",
        ) -> "头晕、眼前发黑（含不缓解或反复）、站不稳、快晕倒或今天晕倒过"
        listOf("咳嗽到胸口发闷，或病后出现胸痛、胸闷、心慌、异常气短吗？", chest) ->
            "咳嗽到胸口发闷，胸痛、胸闷、心慌或异常气短（包括病后）"
        listOf("生病时或病后活动时胸痛、胸闷、心慌，或喘得比平时厉害吗？", chest) ->
            "胸痛、胸闷、心慌或异常气短，包括生病时或病后活动时喘得比平时厉害"
        listOf("还有胸痛、胸闷、胸口发紧、心慌或异常气短吗？") ->
            "胸痛、胸闷、胸口发紧、心慌或异常气短"
        listOf("病后比生病前明显更容易累吗？", "发烧、浑身酸痛，或病还没好（不含下面单纯轻微鼻咽症状）吗？") ->
            "病后明显更容易累，发烧、浑身酸痛或病未好（单纯轻微鼻咽症状除外）"
        listOf("病好后一活动就特别累吗？", "发烧、全身酸痛、咳嗽得厉害、拉肚子、呕吐，或病还没好（不含下面单纯轻微鼻咽症状）吗？") ->
            "病好后一活动就特别累，发烧、全身酸痛、咳嗽得厉害、拉肚子、呕吐或病未好（单纯轻微鼻咽症状除外）"
        listOf("发烧、感冒浑身不舒服、拉肚子，或者病还没好利索吗？") ->
            "发烧、感冒浑身不舒服、拉肚子或病没好利索"
        listOf(
            "用降糖药或胰岛素，今天出现过心慌吗？",
            "用降糖药或胰岛素，今天出现过头晕吗？",
            "用降糖药或胰岛素，今天出现过手抖、出汗或特别饿吗？",
            "用降糖药或胰岛素，今天出现过说话糊涂吗？",
            "用降糖药或胰岛素，还没吃饭吗？",
        ) -> "今天出现过心慌、头晕、手抖、出汗、特别饿、说话糊涂，或还没吃饭"
        listOf(medical) -> medicalHint
        listOf(medical, "加班到 21:00 之后吗？") -> "加班到 21:00 之后。$medicalHint"
        listOf(medical, "昨晚几乎没睡吗？", "如果家里有血压计，今天血压比平时高或低很多，或超出医生说的范围吗？", "今天太累或不舒服吗？") ->
            "昨晚几乎没睡，今天太累或不舒服。家里有血压计，今天血压比平时高或低很多，或超出医生说的范围。$medicalHint"
        else -> joinToString(" ") { it.text }
    }
}

@Composable
internal fun DailySafety(
    spec: Readiness, busy: Boolean, canProceed: Boolean, onStable: () -> Unit, onReport: (String) -> Unit,
) {
    val topics = remember(spec) { spec.safetyTopics() }
    var expanded by remember(spec) { mutableStateOf(emptySet<SafetyTopic>()) }
    Text(emergencyNotice(spec.age), color = C.Danger, modifier = Modifier.testTag("day-emergency"))
    Text(
        when {
            expanded.isNotEmpty() -> "只报告符合的情况，今天不能改回。拿不准先停下。"
            SafetyTopic.HEAD in topics -> "撞头两题可直接报告，今天不能改回。点开其他组可看原题。逐题答案只在本机临时使用。"
            else -> "点开任一组可看原题。逐题答案只在本机临时使用。"
        },
        color = if (expanded.isEmpty()) C.Ink2 else C.WarnInk,
        fontSize = 14.sp, lineHeight = 20.sp,
    )
    if (spec.age == "a65") {
        Text("摔倒或差点摔倒，今天停练。安全后告诉家人、问医生，再报告。", color = C.WarnInk)
        Pick("上次练完后差点摔倒", false, !busy, "day-near") { onReport("near") }
        Pick("上次练完后摔倒过", false, !busy, "day-fall") { onReport("fall") }
    }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for ((topic, questions) in topics) {
            // 撞头当天停练和须获医生同意才能恢复是两个不同的报告。原题直接显示，不折叠。
            val fixed = topic == SafetyTopic.HEAD
            val open = fixed || topic in expanded
            if (fixed) Text(topic.title, color = C.AccentStrong, fontWeight = FontWeight.Bold)
            else Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp).clip(RoundedCornerShape(12.dp))
                    .background(if (open) C.AccentSoft else C.Ground)
                    .testTag("day-topic-${topic.tag}")
                    .clickable(enabled = !busy, role = Role.Button, onClickLabel = if (open) "收起原题" else "查看原题") {
                        expanded = if (open) expanded - topic else expanded + topic
                    }.padding(horizontal = 10.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(buildAnnotatedString {
                    withStyle(SpanStyle(color = C.AccentStrong, fontWeight = FontWeight.Bold)) { append(topic.title) }
                    if (!open) append("  " + questions.safetyPreview())
                }, modifier = Modifier.weight(1f), fontSize = 14.sp, lineHeight = 20.sp, color = C.Ink)
                Text(if (open) "收起" else "›", color = C.AccentStrong, fontSize = if (open) 14.sp else 20.sp)
            }
            if (open) for (question in questions) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(question.text, Modifier.weight(1f), fontSize = 15.sp, lineHeight = 22.sp)
                    OutlinedButton(
                        onClick = { onReport(question.id) }, enabled = !busy,
                        modifier = Modifier.testTag("day-${question.id}")
                            .semantics { contentDescription = "${question.text}有，报告并停练" },
                        contentPadding = PaddingValues(horizontal = 10.dp),
                    ) { Text("有，停练", color = C.WarnInk) }
                }
            }
        }
    }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
        if (expanded.isNotEmpty()) {
            SafetyOption("返回概览", "day-safety-back", !busy) { expanded = emptySet() }
        } else if (canProceed && topics.isNotEmpty()) {
            SafetyOption("身体平稳，\n没有这些情况", "day-safe", !busy) { if (expanded.isEmpty()) onStable() }
        }
        val collapsible = topics.keys - SafetyTopic.HEAD
        if (expanded.size < collapsible.size) {
            val label = if (canProceed && expanded.isEmpty()) "有情况或拿不准" else "查看全部原题"
            SafetyOption(label, "day-safety-details", !busy) { expanded = collapsible }
        }
    }
}

@Composable
private fun RowScope.SafetyOption(label: String, tag: String, enabled: Boolean, onClick: () -> Unit) {
    OutlinedButton(
        onClick = onClick, enabled = enabled, shape = RoundedCornerShape(14.dp),
        modifier = Modifier.weight(1f).heightIn(min = 60.dp).testTag(tag),
        contentPadding = PaddingValues(horizontal = 6.dp, vertical = 8.dp),
    ) {
        Text(label, fontWeight = FontWeight.Bold, fontSize = 15.sp, lineHeight = 20.sp, textAlign = TextAlign.Center)
    }
}
