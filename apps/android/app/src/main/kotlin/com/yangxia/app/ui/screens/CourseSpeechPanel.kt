package com.yangxia.app.ui.screens

import android.content.Context
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.yangxia.app.audio.AndroidAudioEngine
import com.yangxia.app.audio.hasDualShortVoices
import com.yangxia.app.audio.playableBundledTimbre
import com.yangxia.app.audio.hasPlayableBundledShort
import com.yangxia.app.data.currentOpeningPlan
import com.yangxia.app.data.currentVoicePlanText
import com.yangxia.app.audio.LessonReader
import com.yangxia.app.audio.permitsNarration
import com.yangxia.app.player.PlaybackSettingsDto
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.LiveViewMath
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.service.RelaxTimerService
import com.yangxia.app.service.RelaxationPreview
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.service.hasCourseOpening
import com.yangxia.app.service.playCourseOpening
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.theme.YangXiaColors as C
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private const val SHORT_UNAVAILABLE = "当前短口令不可用。跟练时请看文字，提示音按原设置和课程要求保留。"
private const val UNAVAILABLE = "暂时无法核对本课口令，请在「今天」联网刷新。"

/** 试听与课前朗读共用占用状态。先归还原来的声音，才可切档、朗读、开始或进入其他试听。 */
private class OpeningVisit {
    // 上一轮的协程在取消后可能晚于下一次点击才运行 finally。每轮独立占用，不释放后来的试听。
    private var token by mutableStateOf<Any?>(null)
    val active get() = token?.let { LessonReader.slot.owns(it) } == true
    var message by mutableStateOf<String?>(null)
        private set
    private var job: Job? = null
    private var engine: AndroidAudioEngine? = null

    fun stop() {
        val current = token ?: return
        token = null
        job?.cancel()
        job = null
        engine?.stopAllPlayback()
        engine = null
        LessonReader.slot.finished(current)
    }

    fun listen(
        context: Context, scope: CoroutineScope, plan: PlayerPlanResultDto, device: DevicePrefs,
        updateSource: (String?) -> Unit,
        stillCurrent: suspend () -> Boolean,
    ) {
        val current = Any()
        if (!LessonReader.slot.begin(current) { stop(); true }) {
            message = "请先停止上一次朗读，再点试听。"
            return
        }
        token = current
        RelaxationPreview.stop()
        message = null
        job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                if (!stillCurrent() || !LessonReader.slot.owns(current) || WorkoutPlaybackBus.isActiveWorkout() ||
                    WorkoutPlaybackBus.pendingStartPayload != null || RelaxTimerService.occupied) {
                    if (token === current) message = UNAVAILABLE
                    return@launch
                }
                // 按点击时的实际选用与许可取声，不能以课前显示的旧文案决定播放。
                val (online, summary) = withContext(Dispatchers.IO) {
                    currentOpeningPlan(context, plan.course, device) ?: (null to localFallback(context, device))
                }
                if (!stillCurrent() || !LessonReader.slot.owns(current) || WorkoutPlaybackBus.isActiveWorkout() ||
                    WorkoutPlaybackBus.pendingStartPayload != null || RelaxTimerService.occupied) {
                    if (token === current) message = UNAVAILABLE
                    return@launch
                }
                updateSource(summary)
                val audio = AndroidAudioEngine(context, enableTts = false) { if (token === current) stop() }
                engine = audio
                audio.use {
                    audio.selectShortVoice(device.shortTimbre)
                    if (online != null && (online.audio.bank.timbre != device.shortTimbre || !audio.selectOnlineShort(online))) {
                        if (token === current) message = UNAVAILABLE
                        return@launch
                    }
                    if (!playCourseOpening(audio, plan, plan.openingSettings(device), online) && token === current) {
                        if (audio.activeShort() == null) updateSource(SHORT_UNAVAILABLE)
                        message = "这次没能完整试听，可稍后重试。"
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                if (token === current) message = "这次没能试听，请在「今天」刷新后重试。"
            } finally {
                if (token === current) {
                    token = null
                    engine = null
                }
                LessonReader.slot.finished(current)
            }
        }.also { it.start() }
    }
}

private fun localFallback(context: Context, device: DevicePrefs): String? = when {
    !hasPlayableBundledShort(context, device.shortTimbre) -> SHORT_UNAVAILABLE
    hasDualShortVoices(context) && playableBundledTimbre(context, device.shortTimbre) != device.shortTimbre ->
        "所选短口令不可用，改用手机原有口令。"
    else -> null
}

private fun PlayerPlanResultDto.openingSettings(device: DevicePrefs) = LiveViewMath.enforceSafetyFloor(
    effectiveSettings.copy(
        sound = device.soundStyle.ifBlank { effectiveSettings.sound },
        voiceVolume = device.voiceVol.coerceIn(0, 100),
        soundVolume = device.cueVol.coerceIn(0, 100),
        breathVolume = device.breathVol.coerceIn(0, 100),
    ), floor,
)

internal fun openingSourceNotice(
    settings: PlaybackSettingsDto, forced: Boolean, withExplanation: Boolean, shortTimbre: String? = null,
): String {
    if (!permitsNarration(settings, forced)) {
        return if (withExplanation) "跟练只用内置短口令，动作讲解看文字。" else "跟练也只用内置短口令。"
    }
    if (shortTimbre == "female" || shortTimbre == "male") {
        val name = if (shortTimbre == "male") "男声" else "女声"
        return "试听和跟练的短口令都用$name。" + if (withExplanation) "动作讲解另按原设置播放。" else ""
    }
    return if (withExplanation) "试听只含短口令。跟练时部分口令可能用系统语音，动作自录讲解另按本机设置播放。"
    else "跟练时部分口令可能用系统语音，音色可能与试听不同。"
}

@Composable
internal fun CourseSpeechPanel(
    course: CourseDto,
    device: DevicePrefs,
    enabled: Boolean,
    prepare: () -> Unit,
    resolve: suspend () -> PlayerPlanResultDto?,
) {
    // 不将整课、预计算或试听状态写入 savedInstanceState。外层按当天、原件和偏好独立建页。
    val current by rememberUpdatedState(resolve)
    var loaded by remember { mutableStateOf(false) }
    var original by remember { mutableStateOf<PlayerPlanResultDto?>(null) }
    LaunchedEffect(Unit) {
        try {
            prepare()
            original = current()?.takeIf { it.course == course }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            original = null
        }
        loaded = true
    }
    if (!loaded) {
        Text("正在核对这节课的口令…", color = C.Ink2, fontSize = 14.sp)
        return
    }
    val plan = original
    val notice = remember(plan, device) { plan?.let { speechNotice(it, it.openingSettings(device).breathVolume) } }
    if (plan == null || notice == null) {
        Text(UNAVAILABLE, color = C.Ink2, fontSize = 14.sp)
        return
    }

    val scope = rememberCoroutineScope()
    val context = LocalContext.current.applicationContext
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val visit = remember(lifecycle, enabled, device, plan) { OpeningVisit() }
    var source by remember(visit) { mutableStateOf<String?>(null) }
    LaunchedEffect(visit) {
        if (enabled && device.voiceVol > 0) {
            val text = try {
                withContext(Dispatchers.IO) {
                    currentVoicePlanText(context, plan.course, device) ?: localFallback(context, device)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            if (!visit.active) source = text
        }
    }
    val dual by produceState(false, context) {
        value = withContext(Dispatchers.IO) { hasDualShortVoices(context) }
    }
    DisposableEffect(visit) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE || event == Lifecycle.Event.ON_STOP) visit.stop()
        }
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
            visit.stop()
        }
    }
    Column(Modifier.testTag("course-speech")) {
        if (device.voiceVol <= 0) {
            Text("语音已静音。可在「今天 → 设置 → 语音音量」调节。", color = C.Ink2, fontSize = 14.sp)
        } else {
            Text(notice, color = C.Ink, fontSize = 15.sp)
            if (enabled && remember(plan) { hasCourseOpening(plan) }) {
                TextButton(onClick = {
                    if (visit.active) visit.stop()
                    else if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
                        visit.listen(context, scope, plan, device, { source = it }) {
                            val valid = try {
                                current() == plan
                            } catch (e: CancellationException) {
                                throw e
                            } catch (_: Exception) {
                                false
                            }
                            if (!valid) original = null
                            valid && lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
                        }
                    }
                }, modifier = Modifier.testTag("course-speech-listen")) {
                    Text(if (visit.active) "停止试听" else "听这节课开头")
                }
                Text(if (source == null) "试听使用内置声音，不计练习。" else "试听只含开头口令，不计练习。",
                    color = C.Ink2, fontSize = 13.sp)
                val withExplanation = remember(plan) { plan.timeline.events.any { it.state == "explain" } }
                Text(source ?: openingSourceNotice(plan.openingSettings(device), device.forceOfflineVoice, withExplanation,
                    device.shortTimbre.takeIf { dual }),
                    color = C.Ink2, fontSize = 13.sp)
                visit.message?.let { Text(it, color = C.WarnInk, fontSize = 14.sp) }
            }
        }
    }
}
