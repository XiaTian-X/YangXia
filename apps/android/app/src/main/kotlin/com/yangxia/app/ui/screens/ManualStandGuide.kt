package com.yangxia.app.ui.screens

import android.media.AudioManager
import android.media.ToneGenerator
import android.os.SystemClock
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import com.yangxia.app.player.BreathingDto
import kotlinx.coroutines.delay
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.service.WorkoutSessionState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Button
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.unit.dp

@Composable
private fun StandSteps(state: WorkoutSessionState, visible: Boolean, play: () -> Unit) {
    val coaching = state.course?.coaching ?: return
    val m = coaching.manualStand ?: return
    val breathing = coaching.breathing
    var prepared by rememberSaveable(state.startEventId) { mutableStateOf(false) }
    var count by rememberSaveable(state.startEventId) { mutableStateOf(false) }
    var done by rememberSaveable(state.startEventId) { mutableIntStateOf(0) }
    // 临时切到后台先收起卡片，复核后沿用本次计数，避免重复做。
    if (!visible) return
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (breathing != null && !prepared) {
            Text("先按成品热身，再做呼吸练习。")
            Text(breathing.posture)
            Text(breathing.text)
            Text("吸气 ${breathing.inhale} 秒，呼气 ${breathing.exhale} 秒，共 ${breathing.count} 次。")
            breathing.reminders.orEmpty().forEach { Text(it.text) }
            BreathGuide(breathing) { prepared = true }
            return@Column
        }
        if (breathing == null) Text("先按成品热身。")
        Text("按自己的呼吸做${m.name}。后面的播放不含这一项。")
        val reminders = coaching.explain?.reminders.orEmpty()
        reminders.filter { it.at != "end" }.forEach { Text(it.text) }
        Text("${m.sets} 组，每组 ${m.reps} 次。本次坐下约 ${m.down} 秒。" +
            if (m.sets > 1) "组间休息 ${m.rest} 秒。" else "")
        Text(m.cues.breath.orEmpty())
        Text(m.cues.how)
        Text(m.cues.points)
        Text("避免" + m.cues.errors)
        Text(m.cues.force)
        reminders.filter { it.at == "end" }.forEach { Text(it.text) }
        Text("站直后自然换一口气。坐稳再操作，有不适立即停。陪护者优先照看。")
        Text("可只看提示，或逐组确认。计数只在此处显示，不自动打卡。")
        OutlinedButton(onClick = { count = !count }) { Text(if (count) "切回只看提示" else "改用逐组确认") }
        if (count) {
            Text("已确认 $done / ${m.sets} 组")
            Button(enabled = done < m.sets, onClick = { done = (done + 1).coerceAtMost(m.sets) }) {
                Text("已坐稳，确认一组")
            }
            if (done > 0) OutlinedButton(onClick = { done = (done - 1).coerceAtLeast(0) }) { Text("撤销上一组") }
        }
        Text("最后一组做完也坐下歇 ${m.rest} 秒，再开始下一项。")
        Button(onClick = play) { Text("已坐稳，开始后续播放") }
    }
}

@Composable
internal fun StandScreen(state: WorkoutSessionState, onFinish: () -> Unit) {
    val ctx = LocalContext.current
    val policy = state.seniorPolicy
    val check = rememberSeniorCheck(policy)
    val mode = if (state.standRecheck == 0L) state.supervision else check.mode
    DisposableEffect(state.startEventId) { onDispose { WorkoutPlaybackBus.resumeChecks.cancel() } }
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) {
        WorkoutPlaybackBus.resumeChecks.cancel()
        WorkoutPlaybackBus.update { current ->
            if (current.startEventId == state.startEventId && current.standPending)
                current.copy(standRecheck = current.standRecheck + 1) else current
        }
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("坐站起 · 自己掌握节奏")
        Text("陪护人离开时先停下来。有不适立即结束并如实记录。")
        OutlinedButton(onClick = { WorkoutPlaybackBus.resumeChecks.cancel(); onFinish() }) { Text("结束本次练习") }
        if (policy == null) Text("正在核对本次可练范围，请等待。")
        else {
            if (state.standRecheck > 0) SeniorFields(check)
            StandSteps(state, mode != null && policy.allows(mode)) {
                val revision = state.standRecheck
                val supervision = check.capture()
                if (mode != null && (revision == 0L || supervision() == mode)) {
                    WorkoutPlaybackBus.togglePause(ctx, state.startEventId, mode, revision) {
                        revision == 0L || supervision() == mode
                    }
                }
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
        LaunchedEffect(inhale) {
            tone?.startTone(if (inhale) ToneGenerator.TONE_PROP_BEEP else ToneGenerator.TONE_PROP_BEEP2, 140)
        }
        Text("第 ${second / cycle + 1} / ${b.count} 次 · " +
            if (inhale) "吸气 ${b.inhale - at} 秒" else "呼气 ${cycle - at} 秒")
        OutlinedButton(onClick = { second = -1 }) { Text("停止提示，恢复自然呼吸") }
    } else {
        if (second == total) Text("呼吸提示已结束，先核对有无不适。")
        else OutlinedButton(onClick = { second = 0 }) { Text("跟提示练习") }
        Text("也可照原文自己做，已做过的不用重复。")
        Button(onClick = onDone) { Text("已完成呼吸练习，查看坐站起") }
    }
}
