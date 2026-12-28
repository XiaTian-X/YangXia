package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.audio.LessonReader
import com.yangxia.app.audio.LessonSlot
import com.yangxia.app.day.*
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.service.RelaxTimerService
import com.yangxia.app.service.PreviewPhase
import com.yangxia.app.service.RelaxationPreview
import com.yangxia.app.storage.CollectionLimits
import com.yangxia.app.storage.LocalCollection
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.ui.ListeningVisit
import com.yangxia.app.ui.awaitListeningBlock
import com.yangxia.app.ui.retainedLimits
import com.yangxia.app.ui.canListenHere
import com.yangxia.app.ui.isCurrentListeningDay
import com.yangxia.app.ui.screens.DayActions
import com.yangxia.app.ui.screens.DayWrites
import com.yangxia.app.ui.screens.RelaxationPreviewScreen
import com.yangxia.app.ui.screens.TodayScreen
import com.yangxia.app.ui.theme.YangXiaTheme
import java.time.Instant
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 用合成身份和空写入探针串起真实的今天页、当天核对和试听页。无登录、许可或提醒设置写入。 */
@RunWith(AndroidJUnit4::class)
class ActivityListeningDeviceTest {
    @get:Rule val ui = createAndroidComposeRule<ComponentActivity>()
    private val id = "listening-fixture"
    private val profile = CachedProfileEntity(id, "青禾", "a18", "18-39岁-居家版", true, false, null, null, "t")
    private val login = AuthCredentials("https://example.test", "fixture", "mobile_account", null, null, "a").verified(id)
    private val calls = mutableListOf<String>()
    private val writes = DayWrites()
    private var current by mutableStateOf(login)
    private var visit by mutableStateOf<ListeningVisit?>(null)
    private val noon = Assignment("noon", "2026-11-04", "recovery", relaxId = "lunch", start = "12:40", end = "12:55")
    private val evening = noon.copy(id = "evening", relaxId = "walk", start = "20:00", end = "20:30")

    private fun display(slots: List<Assignment> = listOf(noon), reading: LessonSlot? = null) {
        val plan = PlanCalendar(true, false, slots, pilot = true, canManage = true, templateHash = "sample",
            weekStart = "2026-11-02", weekEnd = "2026-11-08", hintDate = noon.date, listeningOn = noon.date)
        val day = blankDay().copy(date = noon.date, calendar = plan)
        val product = InstrumentationRegistry.getInstrumentation().context.assets.open("data/rules.json")
            .bufferedReader().use { dayJson.parseToJsonElement(it.readText()) }.jsonObject
            .getValue("readiness").jsonObject.getValue("byProduct").jsonObject.getValue(profile.product)
        val raw = JsonObject(product.jsonObject + mapOf("version" to JsonPrimitive(1), "week" to JsonPrimitive(2)))
        val base = dayFixture(id, profile.age, login.owner(id), day)
        val wall = Instant.parse("2026-11-04T04:00:00Z").toEpochMilli()
        val view = base.copy(cache = base.cache.copy(spec = raw.toString(), syncedAt = wall),
            spec = dayJson.decodeFromJsonElement(Readiness.serializer(), raw))
        assertTrue(view.isCurrentListeningDay(wall, view.cache.elapsedAtSync))
        assertTrue(view.canListenHere(profile, login))
        assertFalse(view.copy(state = day.copy(calendar = plan.copy(listeningOn = null))).canListenHere(profile, login))
        assertFalse(view.copy(state = day.copy(calendar = plan.copy(listeningOn = "2026-11-03"))).canListenHere(profile, login))
        assertFalse(view.copy(state = day.copy(calendar = plan.copy(canManage = false))).canListenHere(profile, login))
        assertFalse(view.copy(state = day.copy(calendar = plan.copy(paused = true))).canListenHere(profile, login))
        assertFalse(view.copy(state = day.copy(calendar = plan.copy(pendingChange = true))).canListenHere(profile, login))
        val content: @Composable () -> Unit = {
            val rules = fixtureActions(id, profile.age, day).rules
            val eligible = view.canListenHere(profile, current)
            val actions = DayActions(DayScreen(view), rules,
                save = { _, _ -> calls += "save" }, hit = { _, _, _ -> calls += "hit" },
                open = { _, _ -> calls += "open" }, sync = { calls += "sync" },
                activity = { v, _, action -> calls += action; v }, writes = writes,
                preview = if (eligible) ({ slot -> visit = ListeningVisit(view.identity, slot) }) else null,
                listening = visit.takeIf { eligible },
                lessonReading = { reading?.occupied ?: LessonReader.active },
                stopLessonReading = { reading?.stopCurrent() ?: LessonReader.stopCurrent() },
            )
            YangXiaTheme {
                TodayScreen(
                    profiles = listOf(profile), activeProfile = profile, isMobileBound = false,
                    courses = emptyList(), pendingSessions = emptyList(), clockSkewAlert = null,
                    busy = false, error = null, message = null, onSelectProfile = {}, onRefresh = {},
                    onSyncPending = { calls += "sync" }, onOpenSettings = {}, dayActions = actions,
                )
                visit?.let { active ->
                    if (eligible && active.identity == view.identity) {
                        val back = { visit = null }
                        Dialog(onDismissRequest = back, properties = DialogProperties(
                            dismissOnClickOutside = false, usePlatformDefaultWidth = false,
                        )) {
                            RelaxationPreviewScreen(active.key, null, back)
                        }
                    }
                }
            }
        }
        // 新 Activity 重新挂载今天页，仅复用与 ViewModel 同寿命的写入探针和试听会话。
        ui.activityRule.scenario.onActivity { it.setContent(content = content) }
        ui.waitForIdle()
    }

    private fun unchanged() {
        ui.onNodeWithTag("day-slot-noon").assertIsEnabled()
        ui.onNodeWithTag("day-selected-slot").assertTextContains("午餐后散步", substring = true)
        ui.onNodeWithTag("day-safe").assertIsEnabled()
        ui.onNodeWithTag("calendar-recovery-done").assertDoesNotExist()
        ui.runOnIdle {
            assertTrue(calls.toString(), calls.isEmpty())
            assertTrue(writes.localStarts.isEmpty() && writes.selections.isEmpty() && writes.failedCompletions.isEmpty())
            assertNull(RelaxTimerService.timer.value)
        }
    }

    @Test fun originalLunchAndUnansweredSafetySurviveVisitingAndLeavingPreview() {
        display()
        unchanged()
        ui.onNodeWithTag("today-listening").performScrollTo().assertIsEnabled().performClick()
        ui.onNodeWithTag("preview-page").assertExists()
        ui.onNodeWithText("试听，不记录完成").assertExists()
        ui.onNodeWithTag("preview-exit").assertIsDisplayed().performClick()
        ui.onNodeWithTag("preview-page").assertDoesNotExist()
        ui.runOnIdle { assertNull(visit) }
        unchanged()
        ui.onNodeWithTag("today-listening").assertIsEnabled()
    }

    private fun returnFromRecreatedPreview(answered: Boolean = false, newLunch: Assignment = noon) {
        display(listOf(noon, evening))
        ui.onNodeWithTag("day-selected-slot").assertDoesNotExist()
        ui.onNodeWithTag("day-safe").assertDoesNotExist()
        ui.onNodeWithTag("day-slot-noon").performScrollTo().performClick()
        unchanged()
        if (answered) {
            ui.answerSafety()
            ui.onNodeWithTag("day-edit").assertExists()
        }
        ui.onNodeWithTag("today-listening").performScrollTo().performClick()
        ui.onNodeWithTag("preview-page").assertExists()

        ui.activityRule.scenario.recreate()
        display(listOf(newLunch, evening))
        ui.onNodeWithTag("preview-exit").assertIsDisplayed().performClick()
        ui.onNodeWithTag("preview-page").assertDoesNotExist()
        ui.onNodeWithTag("day-slot-evening").assertIsEnabled()
    }

    @Test fun recreatingDuringPreviewRestoresTheChosenLunchAmongSeveralSlots() {
        returnFromRecreatedPreview()
        ui.onNodeWithTag("day-selected-slot").assertTextContains(noon.start, substring = true)
        unchanged()
    }

    @Test fun recreatingDuringPreviewRestoresTheSlotWithoutTheSafetyAnswer() {
        returnFromRecreatedPreview(answered = true)
        ui.onNodeWithTag("day-edit").assertDoesNotExist()
        unchanged()
    }

    @Test fun sameSlotIdAtAnotherTimeCannotRestoreThePreviousChoice() {
        returnFromRecreatedPreview(newLunch = noon.copy(start = "13:00", end = "13:15"))
        ui.onNodeWithTag("day-slot-noon").assertIsEnabled()
        ui.onNodeWithTag("day-selected-slot").assertDoesNotExist()
        ui.onNodeWithTag("day-safe").assertDoesNotExist()
        ui.runOnIdle { assertTrue(calls.isEmpty()) }
    }

    @Test fun hearingALessonExplainsTheDisabledEntryUntilItsActualRelease() {
        val slot = LessonSlot()
        val reader = Any()
        display(reading = slot)
        ui.onNodeWithTag("today-listening").assertIsEnabled()
        ui.runOnIdle { assertTrue(slot.begin(reader) { false }) }
        ui.onNodeWithTag("today-listening").assertIsNotEnabled()
        ui.onNodeWithTag("listening-stop-reading").assertTextEquals("停止朗读")
        ui.runOnIdle { assertFalse(slot.stopCurrent()) }
        ui.onNodeWithTag("today-listening").assertIsNotEnabled()
        ui.runOnIdle { slot.finished(reader) }
        ui.onNodeWithTag("today-listening").assertIsEnabled()
        ui.onNodeWithTag("listening-stop-reading").assertDoesNotExist()
        unchanged()
    }

    @Test fun missingLessonCardStillAllowsStopAndRetryWithoutOpeningOrPlayingPreview() {
        val slot = LessonSlot()
        val reader = Any()
        var attempts = 0
        ui.activityRule.scenario.onActivity {
            assertTrue(slot.begin(reader) {
                attempts++
                if (attempts == 3) slot.finished(reader)
                !slot.occupied
            })
            // 模拟课前卡销毁时第一次停止失败，原朗读仍占用。
            assertFalse(slot.stopCurrent())
        }
        display(reading = slot)
        ui.onNodeWithTag("breathing-lesson").assertDoesNotExist()
        val entry = ui.onNodeWithTag("today-listening")
        val stop = ui.onNodeWithTag("listening-stop-reading")
        entry.assertIsNotEnabled()
        stop.performScrollTo().assertIsDisplayed().assertTextEquals("停止朗读").performClick()
        ui.runOnIdle {
            assertEquals(2, attempts)
            assertTrue(slot.owns(reader))
            assertNull(visit)
        }
        entry.assertIsNotEnabled()
        stop.performScrollTo().assertIsDisplayed().assertTextEquals("重试停止朗读").performClick()
        stop.assertDoesNotExist()
        entry.assertIsEnabled()
        ui.onNodeWithTag("preview-page").assertDoesNotExist()
        ui.runOnIdle {
            assertEquals(3, attempts)
            assertFalse(slot.occupied)
            assertNull(visit)
            assertEquals(PreviewPhase.IDLE, RelaxationPreview.state.value.phase)
        }
        unchanged()
    }

    @Test fun differentGrantCannotUseThePreviousListeningEntry() {
        display()
        ui.onNodeWithTag("today-listening").assertIsEnabled()
        ui.runOnIdle { current = login.copy(grants = mapOf(id to "replacement")) }
        ui.onNodeWithTag("today-listening").assertDoesNotExist()
        ui.onNodeWithTag("preview-page").assertDoesNotExist()
        ui.runOnIdle { assertTrue(calls.isEmpty()) }
    }

    // 使用生产的限制观察、控制器和播放界面。仅用内存事件模拟本机撤回，绝不写真实设置。
    internal class RotationState : ViewModel() {
        val source = MutableStateFlow(CollectionLimits(emptySet(), emptySet()))
        val limits = source.retainedLimits(viewModelScope)
        val visit = ListeningVisit(listOf("rotation"))
        fun listen() = viewModelScope.launch {
            limits.awaitListeningBlock("test", "owner", flowOf(true))
            RelaxationPreview.stop()
        }
    }

    @Test fun recreationKeepsPlayingOrPausedPositionButWithdrawalDuringRecreationStopsAudio() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        org.junit.Assume.assumeTrue("需本机样音", "SHA256SUMS" in context.assets.list("relaxation").orEmpty())
        val player = RelaxationPreview
        val scenario = ui.activityRule.scenario
        lateinit var state: RotationState
        fun attach() {
            scenario.onActivity { host ->
                state = ViewModelProvider(host)[RotationState::class.java]
                host.setContent {
                    val limits by state.limits.collectAsState()
                    if (limits?.forOwner("test", "owner") == LocalCollection.OPEN) {
                        YangXiaTheme {
                            Dialog(onDismissRequest = {}) { RelaxationPreviewScreen(state.visit.key, null) {} }
                        }
                    }
                }
            }
            ui.waitForIdle()
        }
        try {
            attach()
            val saved = state
            ui.runOnIdle { saved.listen() }
            val play = ui.onNodeWithTag("preview-play")
            ui.waitUntil(12_000) { ui.onAllNodes(hasTestTag("preview-play") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
            play.performClick()
            ui.waitUntil(10_000) { player.state.value.position >= 300 }
            val playing = player.state.value
            assertEquals(PreviewPhase.PLAYING, playing.phase)
            scenario.recreate()
            val recreated = player.state.value
            attach()
            assertSame(saved, state)
            val attached = player.state.value
            val samples = "before=$playing recreated=$recreated attached=$attached"
            assertEquals(samples, playing.track, recreated.track)
            assertEquals(samples, playing.track, attached.track)
            assertTrue(samples, recreated.position >= playing.position)
            assertTrue(samples, attached.position >= recreated.position)
            if (playing.foregroundOnly) {
                assertEquals(samples, PreviewPhase.PAUSED, attached.phase)
                assertEquals(samples, recreated.position, attached.position)
            } else {
                assertEquals(samples, PreviewPhase.PLAYING, attached.phase)
                ui.waitUntil(5_000) { player.state.value.position > attached.position }
                ui.runOnIdle { player.pause() }
            }
            val paused = player.state.value
            assertEquals(PreviewPhase.PAUSED, paused.phase)
            scenario.recreate()
            attach()
            assertEquals(paused, player.state.value)
            ui.waitUntil(12_000) { ui.onAllNodes(hasTestTag("preview-play") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
            play.performClick()
            ui.waitUntil(10_000) { player.state.value.phase == PreviewPhase.PLAYING }
            scenario.recreate()
            // 在新界面尚未订阅时撤回，必须由后台观察直接停止。
            InstrumentationRegistry.getInstrumentation().runOnMainSync {
                saved.source.value = CollectionLimits(setOf("test"), emptySet())
            }
            ui.waitUntil(5_000) { player.state.value.phase == PreviewPhase.IDLE }
            attach()
            ui.onNodeWithTag("preview-page").assertDoesNotExist()
        } finally {
            InstrumentationRegistry.getInstrumentation().runOnMainSync { player.detach() }
        }
    }
}
