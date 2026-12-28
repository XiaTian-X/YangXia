package com.yangxia.app

import android.app.Notification
import android.app.NotificationManager
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.audio.LessonSlot
import com.yangxia.app.service.*
import com.yangxia.app.ui.screens.ListeningCard
import com.yangxia.app.ui.screens.RelaxationPreviewScreen
import com.yangxia.app.ui.theme.YangXiaTheme
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 空白隔离 Debug 包，不登录、不请求通知权限、不修改音量。不带本机素材时单独检验禁播。 */
@RunWith(AndroidJUnit4::class)
class RelaxationPreviewDeviceTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val pack by lazy { readPreviewPack(context) }
    private var key by mutableStateOf("demo")
    private var reason by mutableStateOf<String?>(null)
    private var open by mutableStateOf(true)
    private val state get() = RelaxationPreview.state.value
    private val start get() = ui.onNodeWithTag("preview-play")
    private val toggle get() = ui.onNodeWithTag("preview-text-toggle")
    private val transcript get() = ui.onNodeWithTag("preview-transcript")

    private fun expand(clip: PreviewClip) {
        toggle.performScrollTo().assertTextEquals("查看全文").performClick()
        transcript.assertTextEquals(clip.captions.joinToString("\n\n") { it.text })
        toggle.assertTextEquals("收起全文")
    }

    private fun collapse() {
        toggle.performScrollTo().performClick()
        transcript.assertDoesNotExist()
        toggle.assertTextEquals("查看全文")
    }

    private fun display() {
        ui.setContent {
            YangXiaTheme {
                if (open) RelaxationPreviewScreen(key, reason) { open = false }
            }
        }
    }

    private fun withPack() {
        assumeTrue("需要显式传入本机试听包", "SHA256SUMS" in context.assets.list("relaxation").orEmpty())
        assertTrue(pack.values.all { it.ready })
        display()
        ui.waitUntil(10_000) { ui.onAllNodesWithText("正在核对本机素材…").fetchSemanticsNodes().isEmpty() }
    }

    private fun play() {
        start.assertIsEnabled().performClick()
        ui.waitUntil(12_000) { state.phase in listOf(PreviewPhase.PLAYING, PreviewPhase.FAILED) }
        assertEquals(state.message, PreviewPhase.PLAYING, state.phase)
    }

    @After fun release() {
        InstrumentationRegistry.getInstrumentation().runOnMainSync { RelaxationPreview.detach() }
    }

    @Test fun allThreeTranscriptsCanBeReadWithoutStartingOrCarryingOver() {
        withPack()
        for (track in listOf(PreviewTrack.JOURNAL, PreviewTrack.SCAN, PreviewTrack.MORNING)) {
            ui.onNodeWithTag("preview-${track.name}").performScrollTo().performClick()
            transcript.assertDoesNotExist()
            expand(pack.getValue(track))
            collapse()
            expand(pack.getValue(track))
            assertEquals(PreviewState(track), state)
        }
        ui.onNodeWithTag("preview-A").performScrollTo().performClick()
        toggle.assertDoesNotExist()
        transcript.assertDoesNotExist()
        ui.onNodeWithText("吸气", substring = true).assertDoesNotExist()
        assertEquals(PreviewState(PreviewTrack.A), state)
    }

    @Test fun readingWhilePlayingOrPausedDoesNotTouchTheClock() {
        withPack()
        val journal = pack.getValue(PreviewTrack.JOURNAL)
        play()
        ui.waitUntil(5_000) { state.position > 500 }
        val before = state.position
        expand(journal)
        ui.waitUntil(5_000) { state.position > before + 250 }
        assertEquals(PreviewPhase.PLAYING, state.phase)
        start.performClick()
        ui.waitUntil(5_000) { state.phase == PreviewPhase.PAUSED }
        val paused = state
        collapse()
        expand(journal)
        collapse()
        assertEquals(paused, state)
    }

    @Test fun focusFailureOrMissingAudioStillOffersVerifiedTextButInvalidCaptionsDoNot() {
        // 合成拒播状态，不申请或抢占系统焦点。
        val failed = PreviewState(phase = PreviewPhase.FAILED, message = "暂时无法播放，请检查声音输出后重试。")
        var clip by mutableStateOf(PreviewClip(failed.track, listOf(PreviewCue(1000, 3000, "本篇正文")), ready = true))
        ui.setContent {
            YangXiaTheme {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    ListeningCard(failed, clip, reason, compact = true)
                }
            }
        }
        expand(clip)
        collapse()
        ui.runOnIdle { clip = clip.copy(ready = false) }
        expand(clip)
        ui.runOnIdle { reason = "当前受限" }
        toggle.assertDoesNotExist()
        transcript.assertDoesNotExist()
        ui.runOnIdle { reason = null; clip = clip.copy(track = PreviewTrack.SCAN) }
        toggle.assertDoesNotExist()
        ui.runOnIdle { clip = PreviewClip(failed.track) }
        toggle.assertDoesNotExist()
    }

    @Test fun lessonOccupancyRecomposesAndOnlyTheOwnerCanUnlock() {
        val slot = LessonSlot()
        val reader = Any()
        ui.setContent { Text(if (slot.occupied) "正在朗读" else "未占用") }
        ui.onNodeWithText("未占用").assertExists()
        ui.runOnIdle { assertTrue(slot.begin(reader) { false }) }
        ui.onNodeWithText("正在朗读").assertExists()
        ui.runOnIdle {
            assertFalse(slot.stopCurrent())
            slot.finished(Any())
        }
        ui.onNodeWithText("正在朗读").assertExists()
        ui.runOnIdle { slot.finished(reader) }
        ui.onNodeWithText("未占用").assertExists()
    }

    @Test fun missingPackOrActiveTrainingKeepsPlaybackDisabled() {
        val original = WorkoutPlaybackBus.state.value
        assertEquals(WorkoutPhaseStatus.IDLE, original.status)
        try {
            display()
            if (context.assets.list("relaxation").isNullOrEmpty()) {
                ui.waitUntil(8_000) { ui.onAllNodesWithText("本机没有可用的样音").fetchSemanticsNodes().isNotEmpty() }
                start.assertIsNotEnabled()
            }
            ui.runOnIdle { WorkoutPlaybackBus.update { it.copy(status = WorkoutPhaseStatus.PAUSED) } }
            ui.onNodeWithText("正在跟练，请先回到原练习处理。").assertExists()
            start.assertIsNotEnabled()
            ui.onNodeWithTag("preview-exit").performClick()
            ui.onNodeWithTag("preview-page").assertDoesNotExist()
            assertEquals(WorkoutPhaseStatus.PAUSED, WorkoutPlaybackBus.state.value.status)
        } finally {
            ui.runOnIdle { WorkoutPlaybackBus.update { original } }
        }
    }

    @Test fun localAudioClockPauseSwitchAndReturnLeaveTrainingAlone() {
        withPack()
        val before = WorkoutPlaybackBus.state.value
        play()
        ui.waitUntil(8_000) { state.position >= 1100 }
        ui.onNodeWithTag("preview-subtitle").assertTextContains("未经专业审核", substring = true)
        start.performClick()
        val paused = state.position
        assertEquals(PreviewPhase.PAUSED, state.phase)
        SystemClock.sleep(400)
        assertEquals(paused, state.position)
        play()
        ui.waitUntil(5_000) { state.position > paused + 200 }
        ui.onNodeWithTag("preview-SCAN").performScrollTo().performClick()
        assertEquals(PreviewState(PreviewTrack.SCAN), state)
        play()
        ui.runOnIdle { ui.activity.onBackPressedDispatcher.onBackPressed() }
        ui.onNodeWithTag("preview-page").assertDoesNotExist()
        assertEquals(PreviewState(), state)
        assertEquals(before, WorkoutPlaybackBus.state.value)
        assertNull(RelaxTimerService.timer.value)
    }

    @Test fun focusLossNeverRestartsAndOldGateCannotContinue() {
        withPack()
        play()
        val audio = context.getSystemService(AudioManager::class.java)
        val other = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
            .setOnAudioFocusChangeListener { }.build()
        try {
            assertEquals(AudioManager.AUDIOFOCUS_REQUEST_GRANTED, audio.requestAudioFocus(other))
            ui.waitUntil(5_000) { state.phase == PreviewPhase.INTERRUPTED }
        } finally {
            audio.abandonAudioFocusRequest(other)
        }
        SystemClock.sleep(400)
        assertEquals(PreviewPhase.INTERRUPTED, state.phase)
        val interrupted = state
        expand(pack.getValue(PreviewTrack.JOURNAL))
        collapse()
        assertEquals(interrupted, state)
        play()
        ui.runOnIdle { key = "second" }
        ui.waitUntil(5_000) { state.phase == PreviewPhase.IDLE }
        play()
        ui.runOnIdle { reason = "今天先停练" }
        ui.onNodeWithText("今天先停练").assertExists()
        start.assertIsNotEnabled()
        assertEquals(PreviewState(), state)
    }

    @Test fun hiddenTitleAndOldExitCannotStopNextPlayback() {
        withPack()
        val notices = context.getSystemService(NotificationManager::class.java)
        fun notice() = notices.activeNotifications.singleOrNull { it.id == RelaxationPreviewService.ID }?.notification
        play()
        if (state.foregroundOnly) {
            ui.onNodeWithText("播放中，请保持页面打开。").assertExists()
            ui.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.CREATED)
            assertEquals(PreviewPhase.PAUSED, state.phase)
            return
        }
        ui.waitUntil(5_000) { notice() != null }
        val first = checkNotNull(notice())
        assertEquals("养夏 · 正在试听", first.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertNull(first.extras.getCharSequence(Notification.EXTRA_TEXT))
        val quit = first.actions.single()
        assertEquals("退出试听", quit.title)
        start.performClick()
        ui.waitUntil(5_000) { notice() == null }
        play()
        ui.waitUntil(5_000) { notice() != null }
        quit.actionIntent.send()
        SystemClock.sleep(300)
        assertEquals(PreviewPhase.PLAYING, state.phase)
        checkNotNull(notice()).actions.single().actionIntent.send()
        ui.waitUntil(5_000) { !open && notice() == null }
        assertEquals(PreviewState(), state)
    }

    @Test fun blindComparisonHasNoCaptionsOrAutoplay() {
        withPack()
        for (track in listOf(PreviewTrack.A, PreviewTrack.B)) {
            ui.onNodeWithTag("preview-${track.name}").performScrollTo().performClick()
            assertEquals(PreviewState(track), state)
            play()
            ui.waitUntil(8_000) { state.position >= 500 }
            toggle.assertDoesNotExist()
            transcript.assertDoesNotExist()
            ui.onNodeWithTag("preview-subtitle").assertDoesNotExist()
            ui.onNodeWithText("吸气", substring = true).assertDoesNotExist()
        }
    }
}
