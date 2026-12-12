package com.yangxia.app.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.yangxia.app.day.SeniorPolicy
import com.yangxia.app.ui.theme.YangXiaColors
import java.util.concurrent.atomic.AtomicLong

/** 只把这一次的陪护方式传给开练。等回执时改答再改回，也必须重新发起。 */
internal class SeniorCheck(val policy: SeniorPolicy?) {
    private val revision = AtomicLong()
    var choice by mutableStateOf<String?>(null)
        private set
    var confirmed by mutableStateOf(emptySet<Int>())
        private set
    val mode get() = choice?.takeIf { policy?.allows(it) == true && (it != "solo" || confirmed.size == soloChecks.size) }
    val ready get() = policy == null || mode != null
    fun choose(value: String?) {
        revision.incrementAndGet()
        choice = value
        confirmed = emptySet()
    }
    fun toggle(i: Int) {
        require(i in soloChecks.indices)
        revision.incrementAndGet()
        confirmed = if (i in confirmed) confirmed - i else confirmed + i
    }
    fun capture(): () -> String? {
        val token = revision.get()
        val selected = mode
        return { selected.takeIf { token == revision.get() } }
    }
}

private val soloChecks = listOf(
    "医生已明确同意我独自这样练",
    "我有相应的训练基础",
    "我今天状态稳定，适合这样练",
    "我没有记性明显变差、容易糊涂等需陪护的情况，也没有其他陪护要求",
)

@Composable
internal fun rememberSeniorCheck(policy: SeniorPolicy?): SeniorCheck {
    val check = remember(policy) { SeniorCheck(policy) }
    DisposableEffect(check) { onDispose { check.choose(null) } }
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { check.choose(null) }
    return check
}

@Composable
private fun SeniorOptionRow(
    label: String,
    selected: Boolean,
    dark: Boolean,
    tag: String,
    onClick: () -> Unit,
) {
    val bg = when {
        selected && dark -> YangXiaColors.WorkoutAccent
        selected -> YangXiaColors.Accent
        dark -> YangXiaColors.WorkoutTrack
        else -> YangXiaColors.Surface
    }
    val border = when {
        selected -> Color.Transparent
        dark -> YangXiaColors.WorkoutLine
        else -> YangXiaColors.WarnLine
    }
    val fg = when {
        selected && dark -> YangXiaColors.WorkoutGround
        selected -> Color.White
        dark -> YangXiaColors.WorkoutInk
        else -> YangXiaColors.Ink
    }
    val dotBorder = when {
        selected && dark -> YangXiaColors.WorkoutGround
        selected -> Color.White
        dark -> YangXiaColors.WorkoutInkMuted
        else -> Color(0xFFA5AEA8)
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 46.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(bg)
            .border(1.dp, border, RoundedCornerShape(14.dp))
            .selectable(selected = selected, onClick = onClick, role = Role.Checkbox)
            .padding(horizontal = 12.dp, vertical = 10.dp)
            .testTag(tag),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(18.dp)
                .clip(CircleShape)
                .background(if (selected) dotBorder.copy(alpha = 0.2f) else Color.Transparent)
                .border(1.5.dp, dotBorder, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            if (selected) Text("✓", fontSize = 11.sp, lineHeight = 12.sp, fontWeight = FontWeight.Bold, color = fg)
        }
        Text(
            text = label,
            fontSize = 15.sp,
            lineHeight = 21.sp,
            fontWeight = if (selected) FontWeight.Bold else FontWeight.Normal,
            color = fg,
        )
    }
}

@Composable
internal fun SeniorFields(check: SeniorCheck, dark: Boolean = false) {
    val policy = check.policy ?: return
    val cardBg = if (dark) YangXiaColors.WorkoutCard else YangXiaColors.WarnSoft
    val cardBorder = if (dark) Color(0xFF6B4A22) else YangXiaColors.WarnLine
    val titleColor = if (dark) YangXiaColors.ExhaleText else YangXiaColors.WarnInk
    val subColor = if (dark) YangXiaColors.WorkoutInkMuted else YangXiaColors.Ink
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(cardBg)
            .border(1.dp, cardBorder, RoundedCornerShape(18.dp))
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = "这一次谁在旁边？记性明显变差、容易糊涂时须家人全程陪护。陪护人离开就先暂停。不适立即停止。评估和上下台阶仍须家人在旁。",
            fontSize = 14.sp,
            lineHeight = 21.sp,
            color = titleColor,
        )
        SeniorOptionRow(
            label = "已核对，有家人全程在旁",
            selected = check.choice == "family",
            dark = dark,
            tag = "senior-accompanied",
        ) { check.choose(if (check.choice == "family") null else "family") }
        if (!policy.familyRequired) {
            SeniorOptionRow(
                label = "已确认无需家人，有其他人全程在旁",
                selected = check.choice == "accompanied",
                dark = dark,
                tag = "senior-other",
            ) { check.choose(if (check.choice == "accompanied") null else "accompanied") }
        }
        if (policy.familyRequired) {
            Text("这次须家人全程陪护。资料不明时请先核对原题。", fontSize = 13.sp, lineHeight = 19.sp, color = subColor)
        } else if (!policy.soloAllowed) {
            Text("这次不能独练。独练须事先按独处条件排课，继续时也要保留原有陪护。", fontSize = 13.sp, lineHeight = 19.sp, color = subColor)
        } else {
            SeniorOptionRow(
                label = "这次想独练",
                selected = check.choice == "solo",
                dark = dark,
                tag = "senior-solo",
            ) { check.choose(if (check.choice == "solo") null else "solo") }
            if (check.choice == "solo") {
                Text(
                    text = "请本人逐项确认。任一项不确定或不符合，就不能独练。逐项答案不保存。",
                    fontSize = 13.sp,
                    lineHeight = 19.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = titleColor,
                )
                soloChecks.forEachIndexed { i, label ->
                    SeniorOptionRow(
                        label = label,
                        selected = i in check.confirmed,
                        dark = dark,
                        tag = "senior-solo-$i",
                    ) { check.toggle(i) }
                }
            }
        }
    }
}
