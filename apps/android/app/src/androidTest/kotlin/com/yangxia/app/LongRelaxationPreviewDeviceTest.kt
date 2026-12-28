package com.yangxia.app

import android.app.Notification
import android.app.NotificationManager
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.PowerManager
import android.os.SystemClock
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.service.*
import com.yangxia.app.ui.screens.RelaxationPreviewScreen
import com.yangxia.app.ui.theme.YangXiaTheme
import org.junit.*
import org.junit.Assert.*
import org.junit.runner.RunWith

/** 仅供装有本机样音的隔离包按方法点名运行。不得在此申请权限、调音量或控制屏幕。 */
@RunWith(AndroidJUnit4::class)
class LongRelaxationPreviewDeviceTest {
    companion object {
        @BeforeClass @JvmStatic fun explicitOnly() {
            Assume.assumeTrue(InstrumentationRegistry.getArguments().getString("longPreview") == "true")
        }
    }

    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()
    private val inst = InstrumentationRegistry.getInstrumentation()
    private val app = inst.targetContext
    private val notifications = app.getSystemService(NotificationManager::class.java)
    private val power = app.getSystemService(PowerManager::class.java)
    private val state get() = RelaxationPreview.state.value
    private var open by mutableStateOf(true)
    private val playButton get() = ui.onNodeWithTag("preview-play")
    private fun now() = SystemClock.elapsedRealtime()
    private fun signal(mark: String, evidence: String = "") {
        inst.sendStatus(2, Bundle().apply {
            putString("longPreview", mark)
            putString("previewEvidence", "${state.phase} mediaMs=${state.position} $evidence")
        })
    }

    private fun notice() = notifications.activeNotifications.singleOrNull {
        it.id == RelaxationPreviewService.ID && it.notification.channelId == "relaxation_preview"
    }?.notification

    // 仅取隔离包的当前焦点栈计数，不请求焦点、不读出其他应用的内容。
    private fun ownFocus(): Int {
        if (android.os.Build.VERSION.SDK_INT < 31) error("焦点计数需要 Android 12（API 31）或更高版本")
        val name = app.packageName
        require(name.matches(Regex("[A-Za-z0-9_.]+")))
        // UiAutomation 不解释管道。由设备 shell 过滤，仅在成功识别焦点栈后返回一行计数。
        val script = """
            set -o pipefail || exit 1
            count_focus() {
                seen=0
                n=0
                while IFS= read -r line; do
                    case "${'$'}line" in
                        *'Audio Focus stack entries'*) seen=1 ;;
                        *client:*) n=$((n + 1)) ;;
                    esac
                done
                [ "${'$'}seen" = 1 ] || exit 1
                echo "${'$'}n"
            }
            count=$(dumpsys audio 2>/dev/null | grep -F -e 'Audio Focus stack entries' -e 'pack: $name ' | count_focus) || exit 1
            echo "${'$'}count"
            exit
        """.trimIndent() + "\n"
        val count = runCatching {
            val pipes = inst.uiAutomation.executeShellCommandRw("/system/bin/sh")
            ParcelFileDescriptor.AutoCloseInputStream(pipes[0]).bufferedReader().use { out ->
                ParcelFileDescriptor.AutoCloseOutputStream(pipes[1]).use { it.write(script.toByteArray()) }
                val line = out.readLine()
                if (out.readLine() == null) line?.trim()?.toIntOrNull() else null
            }
        }.getOrNull()
        return count?.takeIf { it >= 0 } ?: error("未取得隔离包的音频焦点计数，请核对系统支持和输出格式")
    }

    private fun await(ms: Long, check: () -> Boolean) {
        val deadline = now() + ms
        while (!check()) {
            if (now() > deadline || state.phase == PreviewPhase.FAILED) fail("等待播放状态超时或失败 $state")
            SystemClock.sleep(60)
        }
    }

    private fun display(keepOn: Boolean) {
        check(app.packageName != "com.yangxia.app")
        check(notifications.areNotificationsEnabled()) { "需要已有通知权限，前台退路不能替代后台验收" }
        check(power.isInteractive && !WorkoutPlaybackBus.isActiveWorkout() && RelaxTimerService.timer.value == null)
        if (keepOn) ui.activityRule.scenario.onActivity {
            it.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
        ui.setContent { YangXiaTheme { if (open) RelaxationPreviewScreen("isolated-long", null) { open = false } } }
        ui.waitUntil(15_000) { ui.onAllNodes(hasTestTag("preview-play") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
    }

    private fun choose(track: PreviewTrack) {
        ui.onNodeWithTag("preview-${track.name}").performScrollTo().performClick()
        await(3000) { state.track == track && state.phase == PreviewPhase.IDLE }
    }

    private fun play(target: Int = 0) {
        playButton.assertIsEnabled().performClick()
        await(12_000) { state.phase == PreviewPhase.PLAYING }
        check(!state.foregroundOnly) { "仅前台播放，未取得后台停止入口" }
        assertTrue("起点错误 $state", state.position in target..target + 1000)
        await(5000) { notice() != null }
        val n = checkNotNull(notice())
        assertEquals("养夏 · 正在试听", n.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertEquals("退出试听", n.actions.single().title.toString())
    }

    private fun reach(ms: Int) {
        await((ms - state.position).toLong() + 8000) {
            check(state.phase == PreviewPhase.PLAYING)
            state.position >= ms
        }
    }

    private fun pauseAt(ms: Int): PreviewState {
        reach(ms)
        playButton.performClick()
        await(3000) { state.phase == PreviewPhase.PAUSED }
        val paused = state
        assertTrue("实际暂停位置 $paused", paused.position in ms until ms + 1000)
        return paused
    }

    private fun exit() {
        ui.onNodeWithTag("preview-exit").performClick()
        await(5000) { !open && state == PreviewState() && notice() == null }
        assertFalse(WorkoutPlaybackBus.isActiveWorkout())
        assertNull(RelaxTimerService.timer.value)
    }

    @After fun clear() {
        inst.runOnMainSync { RelaxationPreview.detach() }
    }

    @Test fun journalPause45() {
        display(true)
        play()
        val paused = pauseAt(80_000)
        ui.onNodeWithTag("preview-subtitle").assertTextEquals("留给你写")
        val start = now()
        SystemClock.sleep(45_000)
        assertEquals(paused, state)
        signal("JOURNAL_PAUSED", "heldMs=${now() - start}")
        play(paused.position)
        val resumed = now()
        reach(115_100)
        assertTrue(now() - resumed in 31_000L..38_000L)
        ui.onNodeWithTag("preview-subtitle").assertTextContains("第三行", substring = true)
        signal("JOURNAL_THIRD_LINE")
        exit()
    }

    @Test fun morningAndBlindBA() {
        display(true)
        choose(PreviewTrack.MORNING)
        play()
        assertEquals(60_000, pauseAt(67_000).resumeAt)
        play(60_000)
        reach(60_400)
        ui.onNodeWithTag("preview-subtitle").assertTextContains("上行音", substring = true)
        reach(64_400)
        ui.onNodeWithTag("preview-subtitle").assertTextContains("下行音", substring = true)
        signal("MORNING_RESUMED")
        for (track in listOf(PreviewTrack.B, PreviewTrack.A)) {
            choose(track)
            play()
            assertEquals(20_000, pauseAt(27_000).resumeAt)
            ui.onNodeWithTag("preview-subtitle").assertDoesNotExist()
            play(20_000)
            for (point in listOf(20_400, 24_400, 30_400)) {
                reach(point)
                ui.onNodeWithTag("preview-subtitle").assertDoesNotExist()
                ui.onNodeWithText("吸气", substring = true).assertDoesNotExist()
                ui.onNodeWithText("呼气", substring = true).assertDoesNotExist()
            }
            signal("BLIND_${track.name}_RESUMED")
        }
        exit()
    }

    @Test fun scanScreenOff() {
        display(false)
        choose(PreviewTrack.SCAN)
        play()
        reach(500)
        val started = now() - state.position
        ui.activityRule.scenario.moveToState(Lifecycle.State.CREATED)
        // 从这里到结束不再调用 Compose、等界面空闲或唤醒屏幕。
        reach(1800)
        check(notice() != null && power.isInteractive)
        val focused = ownFocus()
        check(focused > 0) { "无法从系统焦点栈核实试听持有焦点" }
        signal("SCREEN_OFF_READY", "focus=$focused notice=true")
        await(65_000) { !power.isInteractive }
        val dark = now()
        val first = state.position
        signal("SCREEN_OFF", "startMs=$first")
        var next = 60_000
        var last = first
        while (state.phase != PreviewPhase.ENDED) {
            val current = state
            if (current.phase == PreviewPhase.ENDED) break
            check(!power.isInteractive && current.phase == PreviewPhase.PLAYING && current.track == PreviewTrack.SCAN)
            check(current.position >= last && now() - started < 625_000)
            last = current.position
            if (last >= next && next < PreviewTrack.SCAN.length) {
                check(notice() != null)
                signal("SCAN_PROGRESS", "offMs=${now() - dark}")
                next += 60_000
            }
            SystemClock.sleep(250)
        }
        val end = now()
        val elapsed = end - started
        val off = end - dark
        await(5000) { notice() == null }
        val remaining = ownFocus()
        SystemClock.sleep(1000)
        signal("SCAN_ENDED", "elapsedMs=$elapsed offMs=$off focus=$remaining notice=${notice() != null} interactive=${power.isInteractive}")
        assertTrue(elapsed in 595_000L..615_000L)
        assertTrue(off >= 525_000 && last - first >= 520_000)
        assertEquals(PreviewPhase.ENDED, state.phase)
        assertEquals(600_000, state.position)
        assertEquals(0, remaining)
        assertNull(notice())
        assertFalse(power.isInteractive)
        assertNull(RelaxTimerService.timer.value)
        signal("SCREEN_WAKE_ALLOWED")
    }
}
