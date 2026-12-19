package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.day.*
import com.yangxia.app.storage.PersonalReminderStore
import com.yangxia.app.ui.screens.PersonalAgenda
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.*
import org.junit.Assert.*
import org.junit.runner.RunWith
import java.time.LocalDate

/** 仅用隔离包、合成身份与本机数据。没有通知、联网或真实运动。 */
@RunWith(AndroidJUnit4::class)
class PersonalAgendaDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val app = InstrumentationRegistry.getInstrumentation().targetContext
    private val profile = "personal-sample"
    private val initial = dayFixture(profile, "a18", "synthetic-owner")
    private var current by mutableStateOf(initial)
    private val store = PersonalReminderStore(app, initial)
    private val today = LocalDate.parse(initial.date)
    private val calls = mutableListOf<Pair<String, (String) -> Unit>>()
    private val morning = PersonalTime("08:00", "08:15")

    @Before fun isolated() {
        Assume.assumeTrue(app.packageName != "com.yangxia.app")
        clean()
    }

    @After fun clean() {
        if (app.packageName != "com.yangxia.app") runBlocking { PersonalReminderStore.forget(app, profile) }
    }

    private fun snapshot() = runBlocking { store.snapshots.first() }
    private fun seed(kind: PersonalKind) = runBlocking {
        store.update(store.snapshots.first()) { it.add(kind, today, listOf(morning), emptySet(), emptyList()) }
    }

    private fun show() {
        rule.setContent {
            YangXiaTheme {
                Column(Modifier.widthIn(max = 320.dp).verticalScroll(rememberScrollState())) {
                    PersonalAgenda(current, false, { category, saved -> calls += category to saved }) {
                        Text("主课", Modifier.testTag("fixture-slot"))
                    }
                }
            }
        }
        waitFor("personal-add")
    }

    private fun waitFor(tag: String) = rule.waitUntil(10_000) {
        rule.onAllNodes(hasTestTag(tag) and isEnabled()).fetchSemanticsNodes().size == 1
    }

    private fun tap(tag: String) {
        waitFor(tag)
        rule.onNodeWithTag(tag).performScrollTo().performClick()
    }

    private fun open(time: String) {
        val tag = "personal-row-${initial.date}-$time"
        waitFor(tag)
        if (!hasText("⌃", substring = true).matches(rule.onNodeWithTag(tag).fetchSemanticsNode())) tap(tag)
    }

    private fun input(tag: String, text: String) {
        rule.onNodeWithTag(tag).performScrollTo().performTextReplacement(text)
    }

    @Test fun twoWalksAroundClassAreSeparateAndOnlyThisOccurrenceIsRemoved() {
        val midday = Assignment("c", initial.date, "formal", "C", "batch", start = "11:30", end = "12:30")
        current = initial.copy(state = initial.state.copy(calendar = PlanCalendar(true, false, listOf(midday))))
        show()
        tap("personal-add")
        tap("personal-kind-WALK")
        input("personal-start-0", "0800")
        input("personal-end-0", "0815")
        tap("personal-add-time")
        input("personal-start-1", "1200")
        input("personal-end-1", "1220")
        tap("personal-save")
        waitFor("personal-error")
        assertTrue(snapshot().reminders.series.isEmpty())
        input("personal-start-1", "1500")
        input("personal-end-1", "1520")
        tap("personal-save")
        open("08:00")
        rule.onAllNodesWithTag("fixture-slot").assertCountEquals(1)
        tap("personal-done")
        waitFor("personal-history")
        open("15:00")
        tap("personal-delete")
        tap("personal-delete-once")
        waitFor("personal-add")
        assertEquals(PersonalMark.DONE, snapshot().reminders.on(today).single().mark)
        tap("personal-history")
        rule.onNodeWithText("08:00 · 散步 · 提醒已完成").assertExists()
        assertTrue(calls.isEmpty())
    }

    @Test fun recordingLinksOnlyOnceAfterSuccessAndCancelDoesNotComplete() {
        seed(PersonalKind.RUN)
        show()
        open("08:00")
        tap("personal-record")
        rule.onNodeWithTag("personal-record").assertIsNotEnabled()
        assertEquals("跑步", calls.single().first)
        rule.runOnIdle { calls.single().second("") }
        assertEquals(PersonalMark.OPEN, snapshot().reminders.on(today).single().mark)
        tap("personal-record")
        rule.runOnIdle {
            current = initial.copy(localActivities = listOf(PersonalActivity("saved", "跑步", 17, "08:01:01")))
        }
        rule.onNodeWithTag("personal-link-0").assertDoesNotExist()
        rule.runOnIdle {
            calls.first().second("cancelled")
            calls.last().second("saved")
            calls.last().second("duplicate")
        }
        waitFor("personal-history")
        val model = snapshot().reminders
        assertEquals(PersonalMark.RECORDED, model.on(today).single().mark)
        assertEquals("saved", model.series.single().exceptions.getValue(initial.date).eventId)
        assertEquals(2, calls.size)
    }

    @Test fun selectedPendingWalkCannotBeReclaimedByTheSecondReminder() {
        runBlocking {
            store.update(store.snapshots.first()) {
                it.add(PersonalKind.WALK, today, listOf(morning, PersonalTime("15:00", "15:20")), emptySet(), emptyList())
            }
        }
        current = initial.copy(localActivities = listOf(PersonalActivity("run", "跑步", 15, "08:01:02"),
            PersonalActivity("walk", "散步", 15, "08:03:04")))
        show()
        open("08:00")
        rule.onNodeWithTag("personal-link-0").assertTextContains("08:03:04", substring = true)
        tap("personal-link-0")
        waitFor("personal-history")
        open("15:00")
        rule.onNodeWithTag("personal-link-0").assertDoesNotExist()
        val reminders = snapshot().reminders
        assertEquals("walk", reminders.series.first().exceptions.getValue(initial.date).eventId)
        assertEquals(PersonalMark.OPEN, reminders.on(today).last().mark)
        assertTrue(calls.isEmpty())
    }

    @Test fun newRestrictionPausesRunAndAnotherGrantCannotSeeIt() {
        seed(PersonalKind.RUN)
        current = initial.copy(state = initial.state.copy(decision = "今天不练", blocked = true))
        show()
        open("08:00")
        rule.onNodeWithText("提醒暂停", substring = true).assertExists()
        rule.onNodeWithTag("personal-record").assertDoesNotExist()
        rule.runOnIdle { current = initial.copy(cache = initial.cache.copy(owner = "another-grant")) }
        waitFor("personal-add")
        rule.onNodeWithTag("personal-row-${initial.date}-08:00").assertDoesNotExist()
        rule.runOnIdle { current = initial }
        open("08:00")
        tap("personal-skip")
        waitFor("personal-history")
        assertEquals(PersonalMark.SKIPPED, snapshot().reminders.on(today).single().mark)
    }

    @Test fun lateLinkAfterProfileChangeNeverClaimsTheNewWalk() {
        seed(PersonalKind.WALK)
        val otherId = "personal-second-sample"
        val second = dayFixture(otherId, "a18", "synthetic-owner")
        val secondStore = PersonalReminderStore(app, second)
        try {
            runBlocking {
                PersonalReminderStore.forget(app, otherId)
                secondStore.update(secondStore.snapshots.first()) {
                    it.add(PersonalKind.WALK, today, listOf(morning), emptySet(), emptyList())
                }
            }
            show()
            open("08:00")
            tap("personal-record")
            rule.runOnIdle { current = second }
            waitFor("personal-add")
            open("08:00")
            tap("personal-record")
            rule.runOnIdle {
                calls.first().second("old-record")
                calls.last().second("new-record")
            }
            waitFor("personal-history")
            val next = runBlocking { secondStore.snapshots.first() }
            assertEquals("new-record", next.reminders.series.single().exceptions.getValue(initial.date).eventId)
        } finally {
            runBlocking { PersonalReminderStore.forget(app, otherId) }
        }
    }

    @Test fun revokedAndLoggedOutRemindersCannotBeRecreatedByLateWrites() = runBlocking {
        seed(PersonalKind.MEDITATE)
        val before = store.snapshots.first()
        PersonalReminderStore.forgetExcept(app, listOf(profile))
        assertEquals(before.reminders, store.snapshots.first().reminders)
        val original = store.snapshots.first()
        PersonalReminderStore.forgetExcept(app, emptyList())
        assertTrue(store.snapshots.first().reminders.series.isEmpty())
        val failed = runCatching { store.update(original) { original.reminders } }
        assertTrue(failed.isFailure)
        assertTrue(store.snapshots.first().reminders.series.isEmpty())
        val blank = store.snapshots.first()
        PersonalReminderStore.forget(app, profile)
        assertTrue(runCatching { store.update(blank) { before.reminders } }.isFailure)
        assertTrue(store.snapshots.first().reminders.series.isEmpty())
    }
}
