package com.yangxia.app.ui.screens

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.yangxia.app.day.SeniorPolicy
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
internal fun SeniorFields(check: SeniorCheck) {
    val policy = check.policy ?: return
    Column {
        Text("这一次谁在旁边？记性明显变差、容易糊涂时须家人全程陪护。陪护人离开就先暂停。不适立即停止。评估和上下台阶仍须家人在旁。")
        FilterChip(check.choice == "family", {
            check.choose(if (check.choice == "family") null else "family")
        }, label = { Text("已核对，有家人全程在旁") }, modifier = Modifier.testTag("senior-accompanied"))
        if (!policy.familyRequired) {
            FilterChip(check.choice == "accompanied", {
                check.choose(if (check.choice == "accompanied") null else "accompanied")
            }, label = { Text("已确认无需家人，有其他人全程在旁") }, modifier = Modifier.testTag("senior-other"))
        }
        if (policy.familyRequired) {
            Text("这次须家人全程陪护。资料不明时请先核对原题。")
        } else if (!policy.soloAllowed) {
            Text("这次不能独练。独练须事先按独处条件排课，继续时也要保留原有陪护。")
        } else {
            FilterChip(check.choice == "solo", { check.choose(if (check.choice == "solo") null else "solo") },
                label = { Text("这次想独练") }, modifier = Modifier.testTag("senior-solo"))
            if (check.choice == "solo") {
                Text("请本人逐项确认。任一项不确定或不符合，就不能独练。逐项答案不保存。")
                soloChecks.forEachIndexed { i, label ->
                    FilterChip(i in check.confirmed, { check.toggle(i) }, label = { Text(label) },
                        modifier = Modifier.testTag("senior-solo-$i"))
                }
            }
        }
    }
}
