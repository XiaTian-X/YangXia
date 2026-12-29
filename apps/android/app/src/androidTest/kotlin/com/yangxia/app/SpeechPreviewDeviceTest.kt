package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.audio.LessonReader
import com.yangxia.app.data.PlaybackPreferences
import com.yangxia.app.data.PlaybackSnapshot
import com.yangxia.app.data.SavedPlayback
import com.yangxia.app.day.dayJson
import com.yangxia.app.player.*
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.PlaybackEditor
import com.yangxia.app.ui.screens.CourseSpeechPanel
import com.yangxia.app.ui.screens.DayActions
import com.yangxia.app.ui.screens.PlaybackCard
import com.yangxia.app.ui.screens.TodayScreen
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 只用内置播放器、例课和内存状态，不能充当开练、记录或确认。 */
@RunWith(AndroidJUnit4::class)
class SpeechPreviewDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    private fun plan(style: String? = "digits", patch: String? = null): PlayerPlanResultDto = runBlocking {
        val test = InstrumentationRegistry.getInstrumentation()
        val asset = if (style == "separate") "voice-course.json" else "courses/ok-a18-home-w1-a.json"
        val raw = test.context.assets.open(asset).bufferedReader().use { it.readText() }
        val source = dayJson.parseToJsonElement(raw).jsonObject
        val patched = buildJsonObject {
            source.forEach { (k, v) -> put(k, v) }
            if (style != null) putJsonObject("coaching") {
                source["coaching"]?.jsonObject?.forEach { (k, v) -> put(k, v) }
                put("speech", style)
            }
        }
        QuickJsTimelineProvider({
            test.targetContext.assets.open("player-runtime.js").bufferedReader().use { it.readText() }
        }).use { it.buildPlayerPlan(patched.toString(), userPatchJson = patch) }
    }

    private fun content(composable: @Composable () -> Unit) {
        rule.setContent {
            YangXiaTheme {
                Box(Modifier.fillMaxSize().safeDrawingPadding()) { composable() }
            }
        }
    }

    private fun waitForTag(tag: String) {
        rule.waitUntil(10_000) { rule.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() }
    }

    @Test fun settingsExplainTheDefaultWithoutFillingInAnExplicitChoice() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val writes = mutableListOf<PlaybackPreferences>()
        val editor = PlaybackEditor("p", scope, { true }, { PlaybackSnapshot("p", "g", 1, PlaybackPreferences()) },
            { base, patch ->
                writes.add(patch)
                SavedPlayback(base.copy(version = 2, values = patch))
            }, {}, { error("意外的更新请求") })
        try {
            rule.runOnIdle { editor.reload() }
            content {
                Box(Modifier.verticalScroll(rememberScrollState())) {
                    PlaybackCard("样例", editor, false)
                }
            }
            waitForTag("speech-default")
            rule.onNodeWithTag("speech-default").assert(hasText("逐次报数", substring = true))
            rule.onNodeWithText("保留教学全程领呼吸，不报次数", substring = true).assertExists()
            rule.onNodeWithText("选择领呼吸次数").performScrollTo().performClick()
            rule.onNodeWithText("前 2 次").performScrollTo().performClick()
            rule.onNodeWithTag("speech-choice").assert(hasText("第 3 次起报数", substring = true))
            rule.onNodeWithText("撤销本次修改").performScrollTo().performClick()
            rule.onNodeWithTag("speech-default").assertExists()
            rule.onNodeWithText("每次做完时").performScrollTo().performClick()
            rule.onNodeWithText("领呼吸仍随课程", substring = true).assertExists()
            rule.onNodeWithTag("sync-playback").performScrollTo().performClick()
            rule.runOnIdle { assertEquals(listOf(PlaybackPreferences(timing = "on-rep")), writes) }
        } finally {
            scope.cancel()
        }
    }

    @Test fun todaysSelectedCourseUsesItsOwnOpeningAndNeverStartsOrWrites() {
        val example = plan()
        val profile = CachedProfileEntity("p", "样例", "a18", example.course.source.product, true, false, null, null, "t")
        val envelope = DeliveryEnvelopeDto(profileId = "p", course = example.course,
            checks = listOf(PreSessionCheckDto(kind = "readiness")))
        val row = CachedCourseEntity("row", "p", example.course.id, example.course.name, 1, 1, "A", false,
            "hash", dayJson.encodeToString(envelope), null, "active", null, "t", batchId = "batch")
        var writes = 0
        var checked = 0
        var held by mutableStateOf(false)
        content {
            val base = fixtureActions("p", "a18")
            TodayScreen(
                profiles = listOf(profile), activeProfile = profile, isMobileBound = true, courses = listOf(row),
                pendingSessions = emptyList(), clockSkewAlert = null, busy = false, error = null, message = null,
                onSelectProfile = {}, onRefresh = {}, onSyncPending = {}, onOpenSettings = {},
                localCollection = if (held) com.yangxia.app.storage.LocalCollection.WITHDRAWN
                    else com.yangxia.app.storage.LocalCollection.OPEN,
                dayActions = DayActions(base.screen, base.rules, { _, _ -> writes++ }, { _, _, _ -> writes++ },
                    { _, _ -> writes++ }, {}, speechDevice = DevicePrefs(),
                    speechPlan = { c, view, _, _ ->
                        check(c == row && view.profileId == "p")
                        checked++
                        example
                    }),
            )
        }
        rule.onNodeWithTag("course-speech-listen").assertDoesNotExist()
        rule.answerSafety()
        waitForTag("course-speech-listen")
        rule.onNodeWithText("逐次报数", substring = true).assertExists()
        rule.onNodeWithText("试听使用内置声音，不计练习。").assertExists()
        rule.onNodeWithTag("course-speech-listen").performScrollTo().performClick()
        rule.onNodeWithText("停止试听").assertExists()
        rule.runOnIdle {
            assertTrue(checked >= 2)
            assertTrue(LessonReader.active)
            assertFalse(WorkoutPlaybackBus.isActiveWorkout())
            assertEquals(0, writes)
            held = true
        }
        rule.onNodeWithTag("course-speech").assertDoesNotExist()
        rule.runOnIdle {
            assertFalse(LessonReader.active)
            assertEquals(0, writes)
        }
    }

    @Test fun losingTheOriginalBeforeClickNeverPlaysCachedAudio() {
        val example = plan()
        var valid = true
        content {
            CourseSpeechPanel(example.course, DevicePrefs(), true, {}, { example.takeIf { valid } })
        }
        waitForTag("course-speech-listen")
        rule.runOnIdle { valid = false }
        rule.onNodeWithTag("course-speech-listen").performClick()
        rule.onNodeWithText("暂时无法核对本课口令", substring = true).assertExists()
        rule.onNodeWithTag("course-speech-listen").assertDoesNotExist()
        rule.runOnIdle { assertFalse(LessonReader.active) }
    }

    @Test fun personalLeadStartsSpokenNumbersAtThreeEvenForCompletedCounts() {
        val example = plan(patch = """{"breathLead":2,"countTiming":"on-rep"}""")
        val counts = example.timeline.events.filter {
            it.state == "action" && it.itemIndex == 0 && it.view.rep != null && it.isCountJumpBeat
        }.take(3)
        assertEquals(listOf(1, 2, 3), counts.map { it.view.rep?.n })
        assertEquals(listOf(1, 2, null), counts.map { it.screenCount })
        assertEquals(listOf(null, null, 3), counts.map { it.voice?.toIntOrNull() })
        assertTrue(counts.all { it.voice2 == null })
        content { CourseSpeechPanel(example.course, DevicePrefs(), true, {}, { example }) }
        waitForTag("course-speech-listen")
        rule.onNodeWithText("每组前 2 次领呼吸，次数只在屏幕上显示。第 3 次起报数", substring = true).assertExists()
        rule.onNodeWithText("按秒动作照常倒数", substring = true).assertExists()
        rule.onNodeWithText("逐次报数", substring = true).assertDoesNotExist()
    }

    @Test fun trainingUsesOneNoticeEvenForAlternatingRepsAndStoppingReleasesTheLessonSlot() {
        val example = plan("separate", """{"breathLead":0}""")
        val actions = example.timeline.events.filter { it.state == "action" }
        val reps = actions.filter { it.view.rep != null && !it.isTimedMode }
        val alternate = example.course.allItems().indexOfFirst { it.mode == "alternating" }
        assertTrue(reps.any { it.itemIndex == alternate && it.screenCount == 1 })
        assertTrue(reps.none { it.voice?.toIntOrNull() != null || it.voice2?.text?.toIntOrNull() != null })
        val countdown = actions.filter { it.isTimedMode && (it.view.secLeft ?: 0) in 1..5 }.take(5)
        assertEquals(listOf("5", "4", "3", "2", "1"), countdown.map { it.voice })
        assertEquals(listOf(null, "inhale", null, "exhale", null), countdown.map { it.breathPluck?.direction })
        content { CourseSpeechPanel(example.course, DevicePrefs(), true, {}, { example }) }
        waitForTag("course-speech-listen")
        rule.onNodeWithText("全程领呼吸，次数只在屏幕上显示 · 按秒动作照常倒数").assertExists()
        rule.onNodeWithText("数字可能稍晚", substring = true).assertDoesNotExist()
        rule.onNodeWithText("只看屏幕", substring = true).assertDoesNotExist()
        rule.onNodeWithTag("course-speech-listen").performClick()
        rule.onNodeWithText("停止试听").performClick()
        rule.runOnIdle { assertFalse(LessonReader.active) }
        rule.onNodeWithTag("course-speech-listen").performClick()
        rule.runOnIdle { assertTrue(LessonReader.stopCurrent()) }
        rule.onNodeWithText("听这节课开头").assertExists()
    }

    @Test fun mutedOriginalAndBlockedOpeningsDoNotOfferPlayback() {
        val example = plan(null)
        var muted by mutableStateOf(true)
        content {
            CourseSpeechPanel(example.course, DevicePrefs(voiceVol = if (muted) 0 else 92), muted, {}, { example })
        }
        waitForTag("course-speech")
        rule.onNodeWithText("语音已静音", substring = true).assertExists()
        rule.onNodeWithTag("course-speech-listen").assertDoesNotExist()
        rule.runOnIdle { muted = false }
        rule.onNodeWithText("原版课程", substring = true).assertExists()
        rule.onNodeWithTag("course-speech-listen").assertDoesNotExist()
    }
}
