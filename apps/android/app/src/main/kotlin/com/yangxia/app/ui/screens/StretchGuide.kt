package com.yangxia.app.ui.screens

import android.media.AudioManager
import android.media.ToneGenerator
import android.os.SystemClock
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.yangxia.app.day.*
import com.yangxia.app.service.RelaxTimerService
import com.yangxia.app.ui.theme.TabularNumTextStyle
import com.yangxia.app.ui.theme.YangXiaColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

/** 只在前台带练。准备、换侧和原文没有时长的动作都由本人推进。 */
@Composable
internal fun StretchGuide(
    v: DayView, sequence: StretchSequence, label: String, a: DayActions,
    relaxId: String? = null, policy: SeniorPolicy? = null, assignmentId: String? = null,
    warmup: Boolean = false, checkedSupervision: String? = null, product: String? = null, canStart: Boolean = true, onFinish: (() -> Unit)? = null,
) {
    val positions = remember(sequence) { runCatching { sequence.ordered() }.getOrNull() } ?: return
    val otherTimer by RelaxTimerService.timer.collectAsState()
    var open by remember(v.identity,sequence) { mutableStateOf(false) }
    fun permits(day: DayView): Boolean {
        if (day.guideIdentity in a.writes.guideStops) return false
        if (warmup) return !day.state.cannotStart && day.state.pendingIds.isEmpty() && sequence in day.spec.warmups.values
        if (day.state.cannotRelax || sequence !in day.spec.stretches.values) return false
        return relaxId == null || day.permitsTimer(relaxId, assignmentId)
    }
    if (otherTimer != null || !permits(v)) return
    val slot = assignmentId?.let { id -> v.state.appointments.singleOrNull { it.id == id } }
    if (slot != null && v.state.calendar?.pilot == true) {
        ScheduledTimer(v, slot, a, label, canStart, Modifier.testTag("stretch-open")) { open = true }
    } else OutlinedButton({ open = true }, Modifier.testTag(if (warmup) "warmup-open" else "stretch-open")) { Text(label) }
    if (!open) return
    // 重组可能先收到新的当天限制。始终与打开这次引导时的状态比对。
    if (v.spec.age == "a65" && policy == null && !warmup && checkedSupervision == null) return
    val check = rememberSeniorCheck(policy)
    val openingState = remember { v.state }
    var index by remember { mutableIntStateOf(0) }
    val position = positions[index]
    val step = position.step
    val duration = step.seconds
    var elapsed by remember(index) { mutableLongStateOf(0L) }
    var running by remember(index) { mutableStateOf(false) }
    var valid by remember(index) { mutableStateOf(false) }
    var stopped by remember { mutableStateOf(false) }
    val finished = duration != null && elapsed >= duration * 1000L
    val latest by rememberUpdatedState(a)
    val tone = remember { runCatching { ToneGenerator(AudioManager.STREAM_MUSIC,65) }.getOrNull() }
    DisposableEffect(tone) { onDispose { tone?.release() } }
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { running = false; valid = false }
    var resume by remember { mutableIntStateOf(0) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { resume++ }
    suspend fun allowed(): Boolean {
        val current = try { latest.freshDay(v.profileId) }
            catch (e: CancellationException) { throw e }
            catch (_: Exception) { null }
        return current != null && current.identity == v.identity && current.state == openingState &&
            permits(current)
    }
    LaunchedEffect(index,running,resume,v.state,check.ready) {
        if (!check.ready) { running = false; valid = false; return@LaunchedEffect }
        if (stopped) return@LaunchedEffect
        val base = SystemClock.elapsedRealtime() - elapsed
        var lastPhase = ""
        var checked = -1L
        while (true) {
            val now = SystemClock.elapsedRealtime()
            val end = running && duration != null && now - base >= duration * 1000L
            if (checked < 0 || now - checked >= 1000 || end) {
                if (!allowed()) { stopped = true; running = false; valid = false; break }
                checked = now
                valid = true
            }
            if (running && duration != null) {
                elapsed = (now - base).coerceAtMost(duration * 1000L)
                if (end) {
                    tone?.startTone(ToneGenerator.TONE_PROP_ACK,450)
                    running = false
                    break
                }
                val phase = step.phase((elapsed / 1000).toInt())
                if (phase != lastPhase) tone?.startTone(if (phase == "吸气") ToneGenerator.TONE_PROP_BEEP else ToneGenerator.TONE_PROP_BEEP2,140)
                lastPhase = phase
            }
            delay(if (running) 100 else 1000)
        }
    }
    AlertDialog(
        onDismissRequest = { open = false },
        containerColor = YangXiaColors.Surface,
        title = {
            Text(
                text = if (stopped) "已停止" else "${index + 1} / ${positions.size}  ${position.title}",
                fontWeight = FontWeight.Bold,
                color = YangXiaColors.Ink,
            )
        },
        text = {
            val view = LocalView.current
            DisposableEffect(view, running) {
                val old = view.keepScreenOn
                if (running) view.keepScreenOn = true
                onDispose { view.keepScreenOn = old }
            }
            if (stopped) Text("当天状态或档案已变化，请返回重新核对。", color = YangXiaColors.Ink)
            else if (!check.ready) {
                Column(Modifier.verticalScroll(rememberScrollState())) { SeniorFields(check) }
            } else key(index) {
                Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        text = "不适就停。回到安全姿势再操作手机。不会自动打卡。",
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                        color = YangXiaColors.WarnInk,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(YangXiaColors.WarnSoft)
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                    )
                    if (index == 0) {
                        sequence.notes.forEach {
                            Text(originalGuide(product, it), fontSize = 13.sp, lineHeight = 19.sp, color = YangXiaColors.Ink2)
                        }
                    }
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(16.dp))
                            .background(YangXiaColors.Ground)
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        step.sideLabel?.let {
                            Text(
                                text = it,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Bold,
                                color = YangXiaColors.AccentStrong,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(50))
                                    .background(YangXiaColors.AccentSoft)
                                    .padding(horizontal = 9.dp, vertical = 2.dp),
                            )
                        }
                        Text(if (warmup) v.spec.warmupText(step) else step.text,
                            fontWeight = FontWeight.Bold, fontSize = 15.sp, lineHeight = 22.sp, color = YangXiaColors.Ink)
                        Text(step.breathing, fontSize = 13.sp, lineHeight = 19.sp, color = YangXiaColors.Ink2)
                    }
                    if (duration == null) {
                        Text(
                            text = "按原文自行掌握，做完再继续。",
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                            color = YangXiaColors.Ink,
                        )
                    } else {
                        val phase = step.phase((elapsed / 1000).toInt())
                        val leftSec = (duration - elapsed / 1000).coerceAtLeast(0)
                        val progress = if (duration > 0) (1f - elapsed.toFloat() / (duration * 1000f)).coerceIn(0f, 1f) else 0f
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(16.dp))
                                .background(if (finished) YangXiaColors.AccentSoft else YangXiaColors.Surface)
                                .border(1.dp, if (finished) YangXiaColors.Accent else YangXiaColors.Line, RoundedCornerShape(16.dp))
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (finished) {
                                Text("到时间了，慢慢回位", fontSize = 20.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.AccentStrong)
                            } else {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                        Text(
                                            text = "$leftSec",
                                            fontSize = 32.sp,
                                            lineHeight = 34.sp,
                                            fontWeight = FontWeight.Black,
                                            color = YangXiaColors.Ink,
                                            style = TabularNumTextStyle,
                                        )
                                        Text(
                                            text = "秒 / 共 $duration 秒",
                                            fontSize = 13.sp,
                                            color = YangXiaColors.Ink2,
                                            style = TabularNumTextStyle,
                                            modifier = Modifier.padding(bottom = 3.dp),
                                        )
                                    }
                                    if (running && phase.isNotEmpty()) {
                                        val isIn = phase.contains("吸")
                                        Row(
                                            modifier = Modifier
                                                .clip(RoundedCornerShape(50))
                                                .background(if (isIn) YangXiaColors.InhaleSoft else YangXiaColors.ExhaleSoft)
                                                .padding(horizontal = 10.dp, vertical = 4.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            Box(Modifier.size(7.dp).clip(CircleShape).background(if (isIn) YangXiaColors.Inhale else YangXiaColors.Exhale))
                                            Text(
                                                text = phase,
                                                fontSize = 13.sp,
                                                fontWeight = FontWeight.Bold,
                                                color = if (isIn) YangXiaColors.InhaleInk else YangXiaColors.ExhaleInk,
                                            )
                                        }
                                    }
                                }
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .height(6.dp)
                                        .clip(RoundedCornerShape(3.dp))
                                        .background(YangXiaColors.Surface2),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxWidth(progress)
                                            .fillMaxHeight()
                                            .background(YangXiaColors.Accent),
                                    )
                                }
                                if (phase.isNotEmpty()) {
                                    Text("单声吸气，双声呼气。", fontSize = 12.sp, color = YangXiaColors.Ink2)
                                }
                            }
                        }
                    }
                    Text(sequence.source, style = MaterialTheme.typography.bodySmall, color = YangXiaColors.Muted)
                    StopGuide(v, a) { running = false; open = false }
                }
            }
        },
        confirmButton = {
            if (!stopped && check.ready) {
                if (policy != null && !running) TextButton({ check.choose(null) }) { Text("重核陪护") }
                if (duration != null && !finished) {
                    Button({ if (running) check.choose(null); running = !running }, enabled = valid, modifier = Modifier.testTag("stretch-timer")) {
                        Text(if (running) "暂停" else if (elapsed > 0) "继续" else "就位后开始")
                    }
                } else {
                    Button({
                        if (index == positions.lastIndex) {
                            open = false
                            if (v.state == openingState) onFinish?.invoke()
                        } else index++
                    }, enabled = valid, modifier = Modifier.testTag("stretch-next")) {
                        Text(when {
                            index == positions.lastIndex && onFinish != null -> "已完成"
                            index == positions.lastIndex -> "结束"
                            position.side == 1 -> "换侧"
                            else -> "下一项"
                        })
                    }
                }
            }
        },
        dismissButton = { TextButton({ open = false }) { Text(if (stopped) "返回" else "提前结束") } },
    )
}
