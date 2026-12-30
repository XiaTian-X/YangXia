package com.yangxia.app.ui.screens

import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import com.yangxia.app.day.StretchSequence
import com.yangxia.app.day.StretchStep
import com.yangxia.app.ui.theme.YangXiaColors as C

/** 只在整套原文和具体入口核实以后调用。替代说明不改动作、不插入计时段。 */
internal val StretchStep.alternativeName: String?
    get() = when (name) {
        "髋屈肌 · 跪姿弓步" -> "站姿弓步"
        "胸椎旋转 · 穿针" -> "站姿穿针"
        "婴儿式" -> "背阔肌拉伸"
        "猫牛式" -> "站姿猫牛式"
        "猫牛式和婴儿式" -> "站姿猫牛式和背阔肌拉伸"
        else -> null
    }

internal val StretchStep.hasRecoveryAlternative get() = alternativeName != null

internal fun StretchSequence.alternativeText(step: StretchStep): String? {
    if (!step.hasRecoveryAlternative || step !in steps) return null
    if (step.name == "猫牛式") {
        // 只沿用已核热身说明里的次数、支撑、方向、呼吸和当天加项。它仍是手动步骤。
        val count = step.text.substringBefore("四足跪姿", "")
        val support = step.text.substringAfter("换站姿版，", "")
        if (count.isBlank() || support.isBlank() || step.breathing.isBlank() || step.seconds != null) return null
        val extra = notes.singleOrNull { it.startsWith("猫牛式加") }?.substringBefore("；")
        val timing = notes.singleOrNull { "做不满次数就少做" in it }
            ?.substringBefore("。")?.substringAfter("按时间做：")
        return listOfNotNull(count + support, step.breathing, extra?.let { "本次备注 · $it" }, timing)
            .joinToString("\n")
    }
    return notes.singleOrNull { "换站姿版" in it }
}

internal fun StretchSequence.alternativeDirections(step: StretchStep): String {
    val note = alternativeText(step) ?: return ""
    if (step.name != "婴儿式" && step.name != "猫牛式和婴儿式") return note
    val lat = steps.singleOrNull { it.name == "背阔肌" } ?: return note
    if (step.name == "婴儿式") return note + "\n背阔肌拉伸 · " + lat.text
    return listOf("站姿猫牛式 · " + standingClosing(step), "背阔肌拉伸 · " + lat.text, step.closingLatBreath)
        .joinToString("\n")
}

// 只取共用收尾的提示。不得引入热身的次数或背阔肌单独段的计时。
private val StretchStep.closingLatBreath get() = breathing.substringBefore("；")

private fun StretchSequence.standingClosing(step: StretchStep): String {
    val support = alternativeText(step).orEmpty().substringAfter("猫牛式和穿针改成", "").substringBefore("；")
    return support + "。" + step.breathing.substringAfter("；")
}

@Composable
internal fun RecoveryAlternative(sequence: StretchSequence, step: StretchStep, side: Int = 0, previewDose: String = "") {
    val label = step.alternativeName ?: return
    val source = sequence.alternativeText(step) ?: return
    val closing = step.name == "猫牛式和婴儿式"
    val lat = closing || step.name == "婴儿式"
    // 只沿用本项的预览用时。共用收尾在下方单独说明，不能变成其中一个动作的时长。
    Text(if (closing) label else label + previewDose, fontWeight = FontWeight.Bold, color = C.Ink,
        modifier = Modifier.testTag("recovery-alternative-title"))
    Text(source, color = C.Ink, modifier = Modifier.testTag("recovery-alternative-text"))
    if (sequence.steps.any { it.name == "猫牛式和婴儿式" }) Text("本轮仍有上下地面的动作。", color = C.Ink2)
    Text("只对照原文，不改课表。出现不适请停止，别为了记完成勉强继续。", color = C.WarnInk)
    if (closing) Text("两项仍共用 4 分钟，自行换项。", color = C.Ink2)
    var showLat by remember(step) { mutableStateOf(!closing) }
    if (closing) {
        TextButton({ showLat = !showLat }, Modifier.testTag("alternative-switch")) {
            Text(if (showLat) "看站姿猫牛式" else "看背阔肌拉伸")
        }
    }
    if (!lat || !showLat) {
        val name = if (closing) "站姿猫牛式" else label
        if (closing) Text(sequence.standingClosing(step), color = C.Ink2)
        if (side != 2 && hasGuideFigure("standing", name, side)) {
            PreviewFigure("standing", name, side)
        } else Text("${name}暂无对应图，请看上方原文。", color = C.Ink2)
    }
    if (lat && showLat) {
        sequence.steps.singleOrNull { it.name == "背阔肌" }?.let { original ->
            Text("替代 · 背阔肌拉伸", fontWeight = FontWeight.Bold, color = C.Ink)
            Text(original.text, color = C.Ink)
            if (closing) Text(step.closingLatBreath, color = C.Ink2)
            if (hasGuideFigure("rest", original.name)) PreviewFigure("rest", original.name)
            else Text("本项暂无匹配示意，请看原文。", color = C.Ink2)
        }
    }
}
