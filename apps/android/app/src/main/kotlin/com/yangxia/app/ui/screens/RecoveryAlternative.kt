package com.yangxia.app.ui.screens

import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import com.yangxia.app.day.StretchSequence
import com.yangxia.app.day.StretchStep
import com.yangxia.app.ui.theme.YangXiaColors as C

internal val StretchStep.hasRecoveryAlternative: Boolean
    get() = name == "髋屈肌 · 跪姿弓步" || name == "胸椎旋转 · 穿针" ||
        name == "婴儿式" || name == "猫牛式和婴儿式"

/** 只读原第六章的说明，不沿用跪姿演示、点读或另分配时间。 */
@Composable
internal fun RecoveryAlternative(sequence: StretchSequence, step: StretchStep) {
    val closing = step.name == "猫牛式和婴儿式"
    val label = when (step.name) {
        "髋屈肌 · 跪姿弓步" -> "站姿弓步"
        "胸椎旋转 · 穿针" -> "站姿穿针"
        "婴儿式" -> "背阔肌拉伸"
        "猫牛式和婴儿式" -> "站姿猫牛式和背阔肌拉伸"
        else -> return
    }
    Text(label, fontWeight = FontWeight.Bold, color = C.Ink)
    Text(sequence.notes.single { "换站姿版" in it }, color = C.Ink,
        modifier = Modifier.testTag("recovery-alternative-text"))
    Text("出现不适请停止，别为了记完成勉强继续。", color = C.WarnInk)
    if (closing) Text("收尾仍共用 4 分钟，自行换项。站姿猫牛式暂无对应图。", color = C.Ink2)
    if (closing || step.name == "婴儿式") {
        val lat = sequence.steps.single { it.name == "背阔肌" }
        Text(lat.text, color = C.Ink)
        RecoveryFigure(lat.name)
    } else {
        Text("站姿替代暂无对应图，请看上方原文。", color = C.Ink2)
    }
}
