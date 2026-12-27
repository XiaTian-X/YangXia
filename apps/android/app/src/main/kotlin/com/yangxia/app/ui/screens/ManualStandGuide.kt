package com.yangxia.app.ui.screens

import android.media.AudioManager
import android.media.ToneGenerator
import android.os.SystemClock
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.yangxia.app.player.BreathingDto
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.ui.theme.TabularNumTextStyle
import com.yangxia.app.ui.theme.YangXiaColors
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
private fun StandSteps(state: WorkoutSessionState, visible: Boolean, onPrepared: () -> Unit, play: () -> Unit) {
    val coaching = state.course?.coaching ?: return
    val m = coaching.manualStand ?: return
    val breathing = coaching.breathing
    val context = LocalContext.current
    var prepared by remember(state.startEventId) { mutableStateOf(state.standBreathingDone) }
    var count by rememberSaveable(state.startEventId) { mutableStateOf(state.standSets > 0) }
    var done by remember(state.startEventId) { mutableIntStateOf(state.standSets.coerceIn(0, m.sets)) }
    fun recordSets(value: Int) {
        done = value.coerceIn(0, m.sets)
        WorkoutPlaybackBus.updateStandProgress(context, state.startEventId, prepared, done)
    }
    // 临时切到后台先收起卡片，复核后沿用本次计数，避免重复做。
    if (!visible) return
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (breathing != null && !prepared) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(18.dp))
                    .background(YangXiaColors.WorkoutCard)
                    .border(1.dp, YangXiaColors.WorkoutLine, RoundedCornerShape(18.dp))
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text("先按成品热身，再做呼吸练习。", fontSize = 18.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.WorkoutInk)
                if (breathing.posture.isNotBlank()) {
                    Text(breathing.posture, fontSize = 16.sp, lineHeight = 24.sp, color = YangXiaColors.InhaleText)
                }
                if (breathing.text.isNotBlank()) {
                    Text(breathing.text, fontSize = 16.sp, lineHeight = 25.sp, color = YangXiaColors.WorkoutInk)
                }
                Text(
                    text = "吸气 ${breathing.inhale} 秒，呼气 ${breathing.exhale} 秒，共 ${breathing.count} 次。",
                    fontSize = 15.sp,
                    color = YangXiaColors.WorkoutInkMuted,
                    style = TabularNumTextStyle,
                )
                breathing.reminders.orEmpty().forEach {
                    Text(it.text, fontSize = 15.sp, lineHeight = 23.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.WorkoutStop)
                }
            }
            BreathGuide(breathing) {
                prepared = true
                WorkoutPlaybackBus.updateStandProgress(context, state.startEventId, prepared, done)
                onPrepared()
            }
            return@Column
        }
        if (breathing == null) {
            Text("先按成品热身。", fontSize = 16.sp, color = YangXiaColors.WorkoutInkMuted)
        }
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(18.dp))
                .background(YangXiaColors.WorkoutCard)
                .border(1.dp, YangXiaColors.WorkoutLine, RoundedCornerShape(18.dp))
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text("按自己的呼吸做${m.name}。后面的播放不含这一项。", fontSize = 16.sp, lineHeight = 24.sp, color = YangXiaColors.WorkoutInkMuted)
            val reminders = coaching.explain?.reminders.orEmpty()
            reminders.filter { it.at != "end" }.forEach {
                Text(it.text, fontSize = 16.sp, lineHeight = 24.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.WorkoutStop)
            }
            Text(
                text = "${m.sets} 组，每组 ${m.reps} 次。本次坐下约 ${m.down} 秒。" +
                    if (m.sets > 1) "组间休息 ${m.rest} 秒。" else "",
                fontSize = 19.sp,
                lineHeight = 27.sp,
                fontWeight = FontWeight.Bold,
                color = YangXiaColors.WorkoutAccent,
                style = TabularNumTextStyle,
            )
            if (!m.cues.breath.isNullOrBlank()) {
                Text(m.cues.breath, fontSize = 17.sp, lineHeight = 26.sp, color = YangXiaColors.InhaleText)
            }
            if (m.cues.how.isNotBlank()) {
                Text(m.cues.how, fontSize = 18.sp, lineHeight = 28.sp, color = YangXiaColors.WorkoutInk)
            }
            if (m.cues.points.isNotBlank()) {
                Text(m.cues.points, fontSize = 16.sp, lineHeight = 25.sp, color = YangXiaColors.WorkoutInk)
            }
            if (m.cues.errors.isNotBlank()) {
                Text("避免" + m.cues.errors, fontSize = 16.sp, lineHeight = 25.sp, color = YangXiaColors.ExhaleText)
            }
            if (m.cues.force.isNotBlank()) {
                Text(m.cues.force, fontSize = 16.sp, lineHeight = 25.sp, fontWeight = FontWeight.SemiBold, color = YangXiaColors.WorkoutInk)
            }
            reminders.filter { it.at == "end" }.forEach {
                Text(it.text, fontSize = 16.sp, lineHeight = 24.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.WorkoutStop)
            }
            Text(
                text = "站直后自然换一口气。坐稳再操作，有不适立即停。陪护者优先照看。",
                fontSize = 15.sp,
                lineHeight = 23.sp,
                color = YangXiaColors.ExhaleText,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(YangXiaColors.ExhaleDisc)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
            )
        }

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(18.dp))
                .background(YangXiaColors.WorkoutCard)
                .border(1.dp, YangXiaColors.WorkoutLine, RoundedCornerShape(18.dp))
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Text("可只看提示，或逐组确认。计数只在此处显示，不自动打卡。", fontSize = 14.sp, lineHeight = 21.sp, color = YangXiaColors.WorkoutInkMuted)
            OutlinedButton(
                onClick = { count = !count },
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                shape = RoundedCornerShape(14.dp),
                border = BorderStroke(1.dp, YangXiaColors.WorkoutLine),
                colors = ButtonDefaults.outlinedButtonColors(contentColor = YangXiaColors.WorkoutInk),
            ) { Text(if (count) "切回只看提示" else "改用逐组确认", fontSize = 15.sp) }
            if (count) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(YangXiaColors.WorkoutTrack)
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text("逐组辅助计数", fontSize = 14.sp, color = YangXiaColors.WorkoutInkMuted)
                    Text(
                        text = "已确认 $done / ${m.sets} 组",
                        fontSize = 18.sp,
                        fontWeight = FontWeight.Bold,
                        color = YangXiaColors.WorkoutAccent,
                        style = TabularNumTextStyle,
                    )
                }
                Button(
                    enabled = done < m.sets,
                    onClick = { recordSets(done + 1) },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp),
                    shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = YangXiaColors.WorkoutAccent,
                        contentColor = YangXiaColors.WorkoutGround,
                        disabledContainerColor = YangXiaColors.WorkoutTrack,
                        disabledContentColor = YangXiaColors.WorkoutInkMuted,
                    ),
                ) {
                    Text("已坐稳，确认一组", fontSize = 16.sp, fontWeight = FontWeight.Bold)
                }
                if (done > 0) {
                    OutlinedButton(
                        onClick = { recordSets(done - 1) },
                        modifier = Modifier.fillMaxWidth().heightIn(min = 46.dp),
                        shape = RoundedCornerShape(14.dp),
                        border = BorderStroke(1.dp, YangXiaColors.WorkoutLine),
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = YangXiaColors.WorkoutInk),
                    ) { Text("撤销上一组", fontSize = 15.sp) }
                }
            }
        }

        Text("最后一组做完也坐下歇 ${m.rest} 秒，再开始下一项。", fontSize = 15.sp, lineHeight = 23.sp, color = YangXiaColors.WorkoutInkMuted, style = TabularNumTextStyle)
        Button(
            onClick = play,
            modifier = Modifier.fillMaxWidth().heightIn(min = 58.dp),
            shape = RoundedCornerShape(18.dp),
            colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.WorkoutAccent, contentColor = YangXiaColors.WorkoutGround),
        ) { Text("已坐稳，开始后续播放", fontSize = 18.sp, fontWeight = FontWeight.Bold) }
    }
}

@Composable
internal fun StandScreen(state: WorkoutSessionState, onFinish: () -> Unit) {
    val ctx = LocalContext.current
    val policy = state.seniorPolicy
    val scroll = rememberScrollState()
    val scope = rememberCoroutineScope()
    DisposableEffect(state.startEventId) { onDispose { WorkoutPlaybackBus.resumeChecks.cancel() } }
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) {
        WorkoutPlaybackBus.resumeChecks.cancel()
        WorkoutPlaybackBus.update { current ->
            if (current.startEventId == state.startEventId && current.standPending)
                current.copy(standRecheck = current.standRecheck + 1) else current
        }
    }
    CompositionLocalProvider(LocalContentColor provides YangXiaColors.WorkoutInk) {
        Column(Modifier.fillMaxSize().background(YangXiaColors.WorkoutGround).padding(horizontal = 18.dp)) {
            // 不随做法、计数和陪护核对向上滚走。停练和呼救不能等计时结束。
            Text("突发胸痛、胸闷、喘不上气或有人晕倒，立即停下呼救。在中国大陆打 120，其他地区拨当地急救电话。",
                color = YangXiaColors.WorkoutDanger, fontSize = 15.sp,
                fontWeight = FontWeight.Bold, lineHeight = 20.sp, modifier = Modifier.padding(top = 6.dp).testTag("stand-emergency"))
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(
                        text = "第 1 项 · 自定节奏",
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Bold,
                        color = YangXiaColors.WorkoutGround,
                        modifier = Modifier
                            .clip(RoundedCornerShape(50))
                            .background(YangXiaColors.WorkoutAccent)
                            .padding(horizontal = 9.dp, vertical = 2.dp),
                    )
                    Text("坐站起 · 自己掌握节奏", fontSize = 22.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.WorkoutInk)
                }
                OutlinedButton(
                    onClick = { WorkoutPlaybackBus.resumeChecks.cancel(); onFinish() },
                    modifier = Modifier.heightIn(min = 44.dp),
                    shape = RoundedCornerShape(14.dp),
                    border = BorderStroke(1.dp, Color(0xFF5A2F28)),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = YangXiaColors.WorkoutDanger),
                ) { Text("结束本次练习", fontSize = 14.sp) }
            }
            Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(scroll).padding(vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    text = "陪护人离开或有不适，立即停下。站着先扶稳，有稳固座位再坐下。若摔倒，不要急着起来。" +
                        "遇到急症先呼救，" + SUGAR_PROTECTION + "安全后再如实记录。",
                    fontSize = 15.sp,
                    lineHeight = 22.sp,
                    color = YangXiaColors.ExhaleText,
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(YangXiaColors.ExhaleDisc)
                        .border(1.dp, Color(0xFF6B4A22), RoundedCornerShape(14.dp))
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                )
                if (policy == null) {
                    Text("正在核对本次可练范围，请等待。", fontSize = 16.sp, color = YangXiaColors.WorkoutInkMuted)
                } else {
                    val check = if (state.standRecheck > 0) key(state.startEventId, state.standRecheck) {
                        ManualSeniorFields(policy, state.supervision, dark = true) { selected ->
                            WorkoutPlaybackBus.retainSupervision(ctx, state, selected)
                        }
                    } else null
                    val mode = if (state.standRecheck == 0L) state.supervision else check?.mode
                    StandSteps(state, mode != null && policy.allows(mode), onPrepared = {
                        // 呼吸页按钮在末尾，不能把原来的偏移带到坐站起的做法和提醒中段。
                        scope.launch { scroll.scrollTo(0) }
                    }) {
                        val revision = state.standRecheck
                        val supervision = check?.capture()
                        if (mode != null && (revision == 0L || supervision?.invoke() == mode)) {
                            WorkoutPlaybackBus.togglePause(ctx, state.startEventId, mode, revision) {
                                revision == 0L || supervision?.invoke() == mode
                            }
                        }
                    }
                }
                WorkoutSafetyNote(age = "a65")
            }
        }
    }
}

// 只为成品有明确秒数的课前呼吸练习计时。坐站起里的自然换气始终由本人掌握。
@Composable
private fun BreathGuide(b: BreathingDto, onDone: () -> Unit) {
    val cycle = b.inhale + b.exhale
    val total = cycle * b.count
    var second by remember { mutableIntStateOf(-1) }
    val running = second in 0 until total
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(YangXiaColors.WorkoutCard)
            .border(1.dp, YangXiaColors.WorkoutLine, RoundedCornerShape(18.dp))
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (running) {
            val tone = remember { runCatching { ToneGenerator(AudioManager.STREAM_MUSIC, 65) }.getOrNull() }
            DisposableEffect(tone) { onDispose { tone?.release() } }
            LaunchedEffect(Unit) {
                val start = SystemClock.elapsedRealtime()
                while (second in 0 until total) {
                    delay(100)
                    second = ((SystemClock.elapsedRealtime() - start) / 1000).toInt().coerceAtMost(total)
                }
            }
            val at = second % cycle
            val inhale = at < b.inhale
            val leftInPhase = if (inhale) b.inhale - at else cycle - at
            val progress = if (total > 0) (second.toFloat() / total.toFloat()).coerceIn(0f, 1f) else 0f
            LaunchedEffect(inhale) {
                tone?.startTone(if (inhale) ToneGenerator.TONE_PROP_BEEP else ToneGenerator.TONE_PROP_BEEP2, 140)
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "第 ${second / cycle + 1} / ${b.count} 次 · " +
                        if (inhale) "吸气 $leftInPhase 秒" else "呼气 $leftInPhase 秒",
                    fontSize = 20.sp,
                    fontWeight = FontWeight.Bold,
                    color = if (inhale) YangXiaColors.InhaleText else YangXiaColors.ExhaleText,
                    style = TabularNumTextStyle,
                )
                Box(
                    modifier = Modifier
                        .size(12.dp)
                        .clip(CircleShape)
                        .background(if (inhale) YangXiaColors.InhaleRing else YangXiaColors.ExhaleRing),
                )
            }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(6.dp)
                    .clip(RoundedCornerShape(3.dp))
                    .background(YangXiaColors.WorkoutTrack),
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth(progress)
                        .fillMaxHeight()
                        .background(if (inhale) YangXiaColors.InhaleRing else YangXiaColors.ExhaleRing),
                )
            }
            OutlinedButton(
                onClick = { second = -1 },
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                shape = RoundedCornerShape(14.dp),
                border = BorderStroke(1.dp, YangXiaColors.WorkoutLine),
                colors = ButtonDefaults.outlinedButtonColors(contentColor = YangXiaColors.WorkoutInk),
            ) { Text("停止提示，恢复自然呼吸", fontSize = 15.sp) }
        } else {
            if (second == total) {
                Text("呼吸提示已结束，先核对有无不适。", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.WorkoutAccent)
            } else {
                OutlinedButton(
                    onClick = { second = 0 },
                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    shape = RoundedCornerShape(14.dp),
                    border = BorderStroke(1.dp, YangXiaColors.WorkoutLine),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = YangXiaColors.WorkoutInk),
                ) { Text("跟提示练习", fontSize = 16.sp) }
            }
            Text("也可照原文自己做，已做过的不用重复。", fontSize = 14.sp, color = YangXiaColors.WorkoutInkMuted)
            Button(
                onClick = onDone,
                modifier = Modifier.fillMaxWidth().heightIn(min = 54.dp),
                shape = RoundedCornerShape(16.dp),
                colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.WorkoutAccent, contentColor = YangXiaColors.WorkoutGround),
            ) { Text("已完成呼吸练习，查看坐站起", fontSize = 17.sp, fontWeight = FontWeight.Bold) }
        }
    }
}
