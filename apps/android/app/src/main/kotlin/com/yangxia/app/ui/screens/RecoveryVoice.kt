package com.yangxia.app.ui.screens

import android.content.Context
import android.view.ViewTreeObserver
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.yangxia.app.audio.LessonReader
import com.yangxia.app.audio.LessonReader.State
import com.yangxia.app.day.StretchPosition
import com.yangxia.app.service.RelaxationPreview
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.theme.YangXiaColors as C

private class LocalReadout(context: Context, private val report: (State) -> Unit) : RecoveryReadout {
    private val reader = LessonReader(context, report)

    override fun start(text: String, volume: Int) {
        // 不能用课前朗读的抢占逻辑打断另一份教学、试听、计时或正式跟练。
        if (RelaxationPreview.occupiedReason() != null || RelaxationPreview.state.value.active) {
            report(State.ERROR)
            return
        }
        reader.start(text, volume)
        if (!LessonReader.slot.owns(reader)) report(State.ERROR)
    }

    override fun stop() = reader.stop()
}

/** 只由原件和当天资格均核过的新选修分支调用。原正文与计时按钮属于上层。 */
@Composable
internal fun RecoveryVoice(
    position: StretchPosition, finished: Boolean, running: Boolean, stopped: Boolean,
    foreground: Boolean, valid: Boolean, device: DevicePrefs?,
    alternativeAvailable: Boolean = false,
    create: ((update: (State) -> Unit) -> RecoveryReadout)? = null,
) {
    if (!foreground || stopped || running || !valid || device == null) return
    val showAlternative = alternativeAvailable && !finished
    val lines = remember(position, showAlternative) { recoveryLines(position, showAlternative) } ?: return
    val context = LocalContext.current.applicationContext
    val view = LocalView.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val volume = device.voiceVol.coerceIn(0, 100)
    val offline = device.forceOfflineVoice
    val reading = remember(view, lifecycle, position, finished, showAlternative, volume, offline) {
        RecoveryReading(create ?: { LocalReadout(context, it) })
    }
    DisposableEffect(reading) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE || event == Lifecycle.Event.ON_STOP) reading.stop()
        }
        val focus = ViewTreeObserver.OnWindowFocusChangeListener { if (!it) reading.stop() }
        val tree = view.viewTreeObserver
        lifecycle.addObserver(observer)
        tree.addOnWindowFocusChangeListener(focus)
        onDispose {
            lifecycle.removeObserver(observer)
            if (tree.isAlive) tree.removeOnWindowFocusChangeListener(focus)
            else view.viewTreeObserver.removeOnWindowFocusChangeListener(focus)
            reading.close()
        }
    }
    val active = RecoveryReading.active
    val state = (active ?: reading).state
    val hint = lessonHint(volume, offline, state)
    fun read(release: Boolean) {
        // 点击时重查焦点。示意停止交接由 RecoveryReading 在本项、回位两条路径统一发出。
        if (offline || volume <= 0 || !view.hasWindowFocus() || !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) ||
            reading.state == State.NO_VOICE || (finished && !release)) return
        reading.read(if (release) lines.release else lines.explanation, volume)
    }
    Column(Modifier.fillMaxWidth().testTag("recovery-voice")) {
        if (active != null) {
            TextButton(onClick = { active.stop() }, modifier = Modifier.testTag("recovery-voice-stop")) {
                Text("停止朗读")
            }
        } else if (volume > 0 && !offline && state != State.NO_VOICE) {
            Row(Modifier.fillMaxWidth()) {
                if (!finished) TextButton(
                    onClick = { read(release = false) },
                    modifier = Modifier.weight(1f).testTag("recovery-voice-item"),
                ) { Text("听本项") }
                TextButton(
                    onClick = { read(release = true) },
                    modifier = Modifier.weight(1f).testTag("recovery-voice-return"),
                ) { Text("听回位") }
            }
        }
        if (hint != null) Text(hint, fontSize = 13.sp, color = C.Ink2, modifier = Modifier.testTag("recovery-voice-hint"))
    }
}
