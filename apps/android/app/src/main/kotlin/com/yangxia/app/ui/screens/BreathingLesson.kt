package com.yangxia.app.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.yangxia.app.audio.LessonReader
import com.yangxia.app.audio.LessonReader.State
import com.yangxia.app.player.BreathingDto
import com.yangxia.app.player.CourseDto
import com.yangxia.app.ui.theme.YangXiaColors as C

/** 由开始按钮在主线程调用。只有停止成功后才可进入原有核对流程。 */
internal fun stopBreathingLesson(): Boolean = LessonReader.stopCurrent()

internal fun CourseDto.automaticLesson(): BreathingDto? {
    val c = coaching ?: return null
    return c.breathing?.takeIf { c.training == true && c.manualStand == null && it.text.isNotBlank() }
}

internal fun BreathingDto.hasCompleteLesson() = posture.isNotBlank() && text.isNotBlank() &&
    !reminders.isNullOrEmpty() && reminders.all { it.text.isNotBlank() } && inhale > 0 && exhale > 0 && count > 0

internal fun lessonHint(volume: Int, forceOffline: Boolean, state: State): String? = when {
    state == State.STOP_FAILED -> "未能停止朗读，请再点一次停止朗读。"
    volume <= 0 -> "语音已静音，请看文字。"
    forceOffline -> "当前只用内置短口令，请看文字。"
    state == State.NO_VOICE -> "本机没有可用的离线中文朗读，请看文字。"
    state == State.ERROR -> "暂时无法朗读，请看文字或稍后再试。"
    state == State.PREPARING -> "正在准备朗读…"
    else -> null
}

/** 只提供原文和试听，不能操作开练、计时或确认状态。 */
@Composable
internal fun BreathingLesson(
    course: CourseDto,
    volume: Int,
    forceOffline: Boolean,
    lessonKey: String,
    enabled: Boolean = true,
    onProvided: (String, Boolean) -> Unit = { _, _ -> },
) {
    val lesson = course.automaticLesson() ?: return
    val context = LocalContext.current.applicationContext
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val provided by rememberUpdatedState(onProvided)
    var expanded by remember(lessonKey, lesson) { mutableStateOf(false) }
    var state by remember(lessonKey, lesson, volume, forceOffline, enabled) { mutableStateOf(State.IDLE) }
    val reader = remember(lessonKey, lesson, volume, forceOffline, enabled, lifecycle) {
        LessonReader(context) { state = it }
    }
    DisposableEffect(lessonKey, lesson, course.coaching?.training) {
        val complete = lessonKey.isNotBlank() && course.coaching?.training == true && lesson.hasCompleteLesson()
        provided(lessonKey, complete)
        onDispose { provided(lessonKey, false) }
    }
    DisposableEffect(reader, lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE || event == Lifecycle.Event.ON_STOP) reader.stop()
        }
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
            reader.dispose()
        }
    }

    val hint = lessonHint(volume, forceOffline, state)
    val active = state == State.PREPARING || state == State.PLAYING || state == State.STOP_FAILED
    val readOnly = volume <= 0 || forceOffline || state == State.NO_VOICE
    val showText = expanded || readOnly || state == State.ERROR || state == State.STOP_FAILED
    Surface(
        color = C.Surface, border = BorderStroke(1.dp, C.CardLine), shape = RoundedCornerShape(16.dp),
        modifier = Modifier.fillMaxWidth().testTag("breathing-lesson"),
    ) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("呼吸练习说明", color = C.Ink, fontSize = 17.sp, fontWeight = FontWeight.Bold)
            if (lesson.posture.isNotBlank()) Text(lesson.posture, color = C.AccentStrong)
            if (showText) Text(lesson.text, color = C.Ink, fontSize = 16.sp, lineHeight = 25.sp)
            lesson.reminders.orEmpty().forEach { if (it.text.isNotBlank()) Text(it.text, color = C.WarnInk) }
            if (hint != null) Text(hint, color = C.Ink2, fontSize = 14.sp)
            if (!readOnly) Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                TextButton(
                    onClick = {
                        if (active) reader.stop()
                        else if (lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
                            expanded = true
                            reader.start(
                                (listOf(lesson.posture, lesson.text) + lesson.reminders.orEmpty().map { it.text })
                                    .filter { it.isNotBlank() }.joinToString("\n"),
                                volume,
                            )
                        }
                    },
                    enabled = enabled || active,
                    modifier = Modifier.weight(1f).testTag("listen-breathing-lesson"),
                ) { Text(if (active) "停止朗读" else "听讲解") }
                if (state != State.ERROR && state != State.STOP_FAILED) {
                    TextButton(onClick = { expanded = !expanded }, modifier = Modifier.weight(1f)) {
                        Text(if (expanded) "收起正文" else "看全文")
                    }
                }
            }
        }
    }
}
