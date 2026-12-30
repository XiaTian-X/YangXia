package com.yangxia.app.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.yangxia.app.day.*
import com.yangxia.app.ui.theme.YangXiaColors as C

/** 只定位本次要做的安排。时间经过不会选中、跳过或切走正在核对的项目。 */
internal fun DayState.focusableSlots(): List<Assignment> {
    if (calendar?.pilot != true || !calendar.managed || pendingIds.isNotEmpty() || paused ||
        needsSync || conflict || requiresReview || symptoms.any || conflictIds.isNotEmpty() ||
        starts.any { it.id in closedStartIds && it.id !in completedStartIds }) return emptyList()
    val finished = starts.firstOrNull()?.let { completedStartIds.size >= it.parts } == true
    return appointments.filter { slot ->
        slot.hasValidPeriod() && !slot.completed && slot.activityState != "skipped" && when (slot.kind) {
            "formal" -> !finished && !cannotStart
            "recovery" -> !cannotRelax && (starts.isEmpty() || finished) &&
                decision in setOf("照常", "按非训练日过")
            else -> false
        }
    }
}

internal fun DayView.slotTitle(a: Assignment, lesson: String?): String = when {
    a.kind == "formal" -> lesson ?: UNKNOWN_LESSON
    a.isFridayRecovery -> FRIDAY_TITLE
    a.elective != null -> "恢复选修 · 需重新核对"
    else -> "独立活动 · " + (scheduledOption(a)?.label ?: "需重新核对")
}

internal fun DayView.slotName(a: Assignment, lesson: String?): String = a.period + slotTitle(a, lesson)

/** 由档案、当地日、课表和已收课次限定生命周期。未采用的调整只在原核对页临时保留。 */
@Stable
internal class DayFocus {
    var selected by mutableStateOf<String?>(null)
        private set
    var dirty by mutableStateOf(false)
    var confirm by mutableStateOf<String?>(null)
        private set
    var stopFailed by mutableStateOf(false)
        private set
    var locate by mutableIntStateOf(0)
        private set

    fun keep(id: String) { selected = id }

    fun request(id: String, changing: Boolean) {
        when {
            !changing -> locate++
            dirty -> confirm = id
            else -> switch(id)
        }
    }

    fun cancel() { confirm = null }

    fun switch(id: String) {
        confirm = null
        if (!stopBreathingLesson()) {
            stopFailed = true
            return
        }
        dirty = false
        selected = id
        locate++
    }

    fun retryStop() { stopFailed = !stopBreathingLesson() }
}

@Composable
internal fun SlotSwitchNotice(focus: DayFocus, valid: List<Assignment>, busy: Boolean) {
    if (focus.stopFailed) {
        Text("还不能切换时段。请先停止课前朗读，再选择要做的项目。", color = C.Danger)
        Action("重试停止朗读", !busy, "slot-stop-retry", focus::retryStop)
    }
    val target = focus.confirm ?: return
    val current = valid.any { it.id == target }
    AlertDialog(
        onDismissRequest = focus::cancel,
        title = { Text("切换这次要做的项目？") },
        text = { Text(if (current) "还有没采用的调整。切换会放弃这次选择，已保留的限制仍然有效。"
            else "时段有变化，请返回核对今天的安排。") },
        dismissButton = { TextButton(onClick = focus::cancel) { Text("返回选择") } },
        confirmButton = {
            if (current) TextButton({ focus.switch(target) }, enabled = !busy, modifier = Modifier.testTag("slot-discard")) {
                Text("放弃未采用的选择并切换")
            }
        },
    )
}

@Composable
internal fun SelectedSlot(v: DayView, focus: DayFocus, slot: Assignment?, lesson: String?, content: @Composable () -> Unit) {
    if (slot == null) {
        content()
        return
    }
    val anchor = remember { BringIntoViewRequester() }
    val height = with(LocalDensity.current) { 320.dp.toPx() }
    var seen by remember { mutableIntStateOf(0) }
    LaunchedEffect(focus.locate) {
        if (focus.locate > seen) {
            seen = focus.locate
            withFrameNanos { }
            anchor.bringIntoView(Rect(0f, 0f, 1f, height))
        }
    }
    Column(Modifier.fillMaxWidth().bringIntoViewRequester(anchor), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(v.slotName(slot, lesson), color = C.AccentStrong, fontWeight = FontWeight.Bold, modifier = Modifier.testTag("day-selected-slot"))
        content()
    }
}
