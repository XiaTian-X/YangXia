package com.yangxia.app.ui.screens

import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.yangxia.app.service.*
import com.yangxia.app.ui.theme.TabularNumTextStyle
import com.yangxia.app.ui.theme.YangXiaColors as C
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private fun clock(ms: Int) = "%02d:%02d".format(java.util.Locale.ROOT, ms / 60_000, ms / 1000 % 60)

@Composable
internal fun RelaxationPreviewScreen(sessionKey: String, blockedReason: String?, onExit: () -> Unit) {
    val context = LocalContext.current
    val activity = LocalActivity.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val controller = RelaxationPreview
    val state by controller.state.collectAsState()
    val close by controller.exitRequested.collectAsState()
    val workout by WorkoutPlaybackBus.state.collectAsState()
    val timer by RelaxTimerService.timer.collectAsState()
    val blocked = blockedReason ?: when {
        sessionKey.isBlank() -> "请返回今天，重新核对当前身份。"
        workout.status == WorkoutPhaseStatus.PAUSED || workout.status == WorkoutPhaseStatus.PLAYING ->
            "正在跟练，请先回到原练习处理。"
        timer != null -> "已有计时进行中，请先回到原活动。"
        else -> controller.occupiedReason()
    }
    val clips by produceState<Map<PreviewTrack, PreviewClip>?>(null, context) {
        value = withContext(Dispatchers.IO) { readPreviewPack(context.applicationContext) }
    }
    val clip = clips?.get(state.track)
    val exit = {
        controller.detach()
        onExit()
    }
    BackHandler { exit() }
    LaunchedEffect(close) { if (close) exit() }
    DisposableEffect(sessionKey, blocked) {
        controller.update(sessionKey, blocked != null)
        onDispose { }
    }
    DisposableEffect(lifecycle, activity) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_RESUME -> controller.foreground(true)
                Lifecycle.Event.ON_PAUSE -> controller.foreground(false)
                else -> Unit
            }
        }
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
            if (activity?.isChangingConfigurations != true) controller.detach()
        }
    }

    val color = MaterialTheme.colorScheme
    Column(Modifier.fillMaxSize().background(C.Ground).padding(horizontal = 16.dp).testTag("preview-page")) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text("试听，不记录完成", Modifier.weight(1f), color = C.AccentStrong, fontWeight = FontWeight.Bold)
            TextButton(exit, Modifier.testTag("preview-exit")) { Text("退出试听") }
        }
        BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
            val wide = maxWidth >= 570.dp && maxHeight < 440.dp
            val choose: @Composable () -> Unit = {
                PreviewChoices(state.track, clips, controller::select)
            }
            val detail: @Composable () -> Unit = {
                key(sessionKey) { ListeningCard(state, clip, blocked, wide) }
            }
            if (wide) {
                Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    Column(Modifier.weight(1.2f).verticalScroll(rememberScrollState())) { detail() }
                    Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) { choose() }
                }
            } else {
                Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
                    detail()
                    choose()
                }
            }
        }
        val phase = state.phase
        val caption = when {
            blocked != null -> blocked
            phase == PreviewPhase.PREPARING -> "正在准备样音…"
            phase == PreviewPhase.FAILED -> state.message.orEmpty()
            phase == PreviewPhase.ENDED -> "试听结束"
            clip == null -> "正在核对本机素材…"
            !clip.ready -> "本机没有可用的样音"
            phase == PreviewPhase.INTERRUPTED -> "试听已暂停，请检查声音输出。"
            phase == PreviewPhase.PAUSED -> "已暂停"
            phase == PreviewPhase.PLAYING && state.foregroundOnly -> "播放中，请保持页面打开。"
            phase == PreviewPhase.PLAYING -> "播放中"
            else -> "只听声音即可，无须跟做。"
        }
        Text(caption, Modifier.padding(top = 8.dp).testTag("preview-status"),
            style = MaterialTheme.typography.bodyMedium, color = if (blocked != null) color.error else C.Ink2)
        val label = when (phase) {
            PreviewPhase.IDLE -> "开始试听"
            PreviewPhase.PREPARING -> "取消"
            PreviewPhase.PLAYING -> "暂停"
            PreviewPhase.ENDED -> "重新试听"
            PreviewPhase.FAILED -> if (state.restartOnly) "从头试听" else "重试"
            else -> if (state.resumeAt != state.position) "从 ${clock(state.resumeAt)} 继续" else "继续试听"
        }
        Button(
            onClick = {
                when (phase) {
                    PreviewPhase.PREPARING -> controller.select(state.track)
                    PreviewPhase.PLAYING -> controller.pause()
                    else -> if (clip != null && lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
                        controller.play(context, sessionKey, clip)
                    }
                }
            },
            enabled = state.active || (blocked == null && clip?.ready == true),
            modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp).heightIn(min = 50.dp).testTag("preview-play"),
        ) { Text(label, fontSize = 17.sp) }
    }
}

@Composable
internal fun ListeningCard(state: PreviewState, clip: PreviewClip?, blocked: String?, compact: Boolean) {
    val track = state.track
    val morning = track == PreviewTrack.MORNING || track.blind
    val subtitle = if (!state.preRoll && state.phase in listOf(PreviewPhase.PLAYING, PreviewPhase.PAUSED, PreviewPhase.INTERRUPTED))
        clip?.subtitle(state.position).orEmpty() else ""
    Surface(shape = RoundedCornerShape(24.dp), color = if (morning) Color(0xffE1EEE6) else Color(0xff202E3C)) {
        val ink = if (morning) C.AccentStrong else Color(0xffF7F5EE)
        val accent = if (morning) Color(0xff31725F) else Color(0xffEBCA96)
        Column(Modifier.fillMaxWidth().padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            if (!compact) Landscape(morning)
            Text(track.title, color = ink, style = MaterialTheme.typography.headlineSmall)
            if (subtitle.isNotBlank()) Text(subtitle, color = ink, fontSize = 17.sp, modifier = Modifier.testTag("preview-subtitle"))
            LinearProgressIndicator(
                progress = { state.position.toFloat() / track.length }, modifier = Modifier.fillMaxWidth(),
                color = accent, trackColor = ink.copy(alpha = .15f),
            )
            Text("${clock(state.position)} / ${clock(track.length)}", color = ink,
                style = TabularNumTextStyle, modifier = Modifier.testTag("preview-position"))
        }
    }
    val info = when (track) {
        PreviewTrack.JOURNAL -> "只写在纸上，没写完可以暂停。"
        PreviewTrack.SCAN -> "第 4 周样稿。最后 80 秒音乐渐弱，结束时不响铃、不振动。"
        PreviewTrack.MORNING -> "第 2 周样稿。开头说明 50 秒，练习 3 分钟，收尾 10 秒。"
        else -> "方向音对照。仅试听，不显示方向字幕。"
    }
    Text(info, Modifier.padding(vertical = 10.dp), color = C.Ink2)
    if (state.phase in listOf(PreviewPhase.PAUSED, PreviewPhase.INTERRUPTED) && state.resumeAt != state.position) {
        Text("继续时会回到本轮开头 ${clock(state.resumeAt)}。", color = C.AccentStrong)
    }
    // 全文只依赖本篇已核字幕。展开和收起不触发播放，也不改变同步字幕的位置。
    if (blocked == null && !track.blind && clip != null && clip.track == track && clip.captions.isNotEmpty()) {
        key(track) {
            var expanded by remember { mutableStateOf(false) }
            TextButton({ expanded = !expanded }, Modifier.testTag("preview-text-toggle")) {
                Text(if (expanded) "收起全文" else "查看全文")
            }
            if (expanded) {
                val text = remember(clip) { clip.captions.joinToString("\n\n") { it.text } }
                Text(text, Modifier.fillMaxWidth().heightIn(max = 260.dp)
                    .background(C.Surface, RoundedCornerShape(14.dp))
                    .verticalScroll(rememberScrollState()).padding(14.dp)
                    .testTag("preview-transcript"), color = C.Ink)
            }
        }
    }
}

@Composable
private fun Landscape(daylight: Boolean) {
    Canvas(Modifier.fillMaxWidth().height(68.dp)) {
        val w = size.width
        val h = size.height
        drawCircle(if (daylight) Color(0xffE9A264) else Color(0xffF6DFB9), h * .24f, Offset(w * .72f, h * .32f))
        drawOval(if (daylight) Color(0xffA9CBB4) else Color(0xff40576A), Offset(w * .22f, h * .53f), Size(w * .76f, h * .4f))
        drawOval(if (daylight) Color(0xff619E8A) else Color(0xff628989), Offset(0f, h * .43f), Size(w * .65f, h * .55f))
    }
}

@Composable
private fun PreviewChoices(selected: PreviewTrack, clips: Map<PreviewTrack, PreviewClip>?, select: (PreviewTrack) -> Unit) {
    var reversed by rememberSaveable { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.padding(bottom = 12.dp)) {
        Text("选择篇目", style = MaterialTheme.typography.titleMedium)
        Text("切换会停止原试听。", color = C.Ink2, style = MaterialTheme.typography.bodySmall)
        val titles = PreviewTrack.entries.filterNot { it.blind }
        val comparison = PreviewTrack.entries.filter { it.blind }
        val ready = comparison.all { clips?.get(it)?.ready == true }
        val rows = titles + if (!ready) emptyList() else if (reversed) comparison.reversed() else comparison
        for (track in rows) {
            if (track == rows.getOrNull(titles.size)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("方向音对照", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
                    TextButton(onClick = { reversed = !reversed }) { Text("交换顺序") }
                }
                if (!selected.blind) Text("单声吸气，双声呼气。上行音吸气，下行音呼气。", color = C.Ink2)
            }
            val chosen = selected == track
            Row(
                Modifier.fillMaxWidth().background(if (chosen) C.AccentSoft else C.Surface, RoundedCornerShape(14.dp))
                    .selectable(chosen, role = Role.RadioButton) { if (!chosen) select(track) }
                    .testTag("preview-${track.name}").padding(horizontal = 14.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(track.title, Modifier.weight(1f), fontWeight = FontWeight.Medium)
                Text(if (clips?.get(track)?.ready == false) "暂不可播" else clock(track.length), color = C.Ink2)
            }
        }
        if (clips != null && !ready) Text("方向音对照 · 暂不可用", color = C.Ink2)
        Text("仅供试听。感到不适请先停止。未经专业审核，不是医学建议，不能替代医生的判断。",
            style = MaterialTheme.typography.bodySmall, color = C.Ink2)
    }
}
