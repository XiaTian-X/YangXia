package com.yangxia.app

import com.yangxia.app.day.*
import com.yangxia.app.player.QuickJsTimelineProvider
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.MobileIdentity
import com.yangxia.app.security.ownerOrNull
import com.yangxia.app.storage.DayCache
import com.yangxia.app.storage.PendingDay
import com.yangxia.app.ui.screens.priorActivityLines
import java.io.File
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import org.junit.Assert.*
import org.junit.Test

class PendingActivityTest {
    private val old = "2026-12-31"
    private val now = "2027-01-01"
    private val login = AuthCredentials("https://home.test", "token", "mobile_account", null, null, "sample",
        MobileIdentity("site", "user"), mapOf("p" to "grant"))
    private val slot = Assignment("original", old, "recovery", relaxId = "lunch", start = "12:10", end = "12:25")
    private val formal = Assignment("main", old, "formal", "A", "batch", start = "15:00", end = "16:00")
    private val today = slot.copy(id = "new", date = now, relaxId = "walk")
    private val plan = PlanCalendar(true, false, listOf(slot, formal, today), pilot = true)
    private val state = DayState(old, "照常", Symptoms(), false, emptyList(), emptyList(), emptyList(),
        recheckOn = "2027-01-03", calendar = plan)
    private val questions = listOf("pain", "calf", "dizzy", "chest", "ill").map {
        Question(it, "样例", "今天不练", "停")
    }
    private val spec = Readiness("a18", "home", questions, emptyList(), listOf(
        Relax("lunch", "非训练日午间散步", "原文"), Relax("walk", "晚间散步", "原文")),
        version = 1, schedule = CalendarRules("样例", listOf("lunch", "walk"),
            listOf("lunch"), listOf(Relax("lunch", "午餐后散步", "原文"))))
    private val cache = DayCache("p", checkNotNull(login.ownerOrNull("p")), "Asia/Shanghai", 0, 0, 1,
        dayJson.encodeToString(spec), dayJson.encodeToString(state), null)
    private val event = DayEvent(old, id = "saved", decision = "照常", recoveryAssignmentId = slot.id)
    private fun row(e: DayEvent = event) = PendingDay(e.id, "p", cache.owner, e.wire().toString(), 0, true)
    private fun exercise(body: suspend DayRules.() -> Unit) = runBlocking {
        QuickJsTimelineProvider({ File("src/main/assets/player-runtime.js").readText() }).use { DayRules(it).body() }
    }

    @Test fun midnightKeepsTheOriginalDayAndItemOutOfTodaysSlotsAndUploadBody() = exercise {
        val pending = listOf(row())
        val first = view(cache, old, pending, emptyList())
        assertEquals(setOf(slot.id), first.pendingActivityIds)
        assertFalse(first.hasPriorPending)
        assertTrue(first.priorActivityLines(true).isEmpty())
        val later = view(cache, now, pending, emptyList())
        assertTrue(later.hasPriorPending)
        assertTrue(later.pendingActivityIds.isEmpty())
        assertEquals("walk", later.recoveryLesson(today.id)?.id)
        assertEquals(listOf(PendingActivity(old, "午餐后散步")), later.priorActivities)
        val dayOff = view(cache, now, listOf(row(event.copy(decision = "按非训练日过"))), emptyList())
        assertEquals("非训练日午间散步", dayOff.priorActivities.single().label)
        assertEquals(setOf("date", "id", "schema", "symptoms", "decision", "recoveryAssignmentId"), event.wire().keys)
        assertEquals(event.wire().toString(), pending.single().event)
        assertTrue(view(cache, now, emptyList(), emptyList()).priorActivityLines(true).isEmpty())
    }

    @Test fun reloginNeedsTheSameInstancePrincipalModeGrantAndProfile() = exercise {
        val again = login.copy(token = "other-token", sessionId = "new-session")
        fun installed(c: AuthCredentials) = cache.copy(owner = checkNotNull(c.ownerOrNull("p")))
        val rows = listOf(row(), row().copy(profileId = "other", event = "bad"))
        assertEquals(1, view(installed(again), now, rows, emptyList()).priorActivities.size)
        for (other in listOf(login.copy(identity = MobileIdentity("other", "user")),
            login.copy(identity = MobileIdentity("site", "someone")), login.copy(grants = mapOf("p" to "other")),
            login.copy(sessionKind = "mobile_bound", boundProfileId = "p", identity = MobileIdentity("site", "p")))) {
            val switched = view(installed(other), now, rows, emptyList())
            assertEquals(0, switched.queued)
            assertFalse(switched.hasPriorPending)
            assertTrue(switched.priorActivities.isEmpty())
        }
    }

    @Test fun noGuessFromSameNameOrTodayAndNoDetailsDuringRestrictions() = exercise {
        for (items in listOf(listOf(today), listOf(slot.copy(id = "reissued")),
            listOf(today.copy(id = slot.id)), listOf(slot.copy(activityState = "skipped")))) {
            val updated = cache.copy(state = dayJson.encodeToString(state.copy(calendar = plan.copy(assignments = items))))
            val v = view(updated, now, listOf(row()), emptyList())
            assertEquals(listOf(PendingActivity(old, null)), v.priorActivities)
            assertTrue(v.priorActivityLines(true).single().contains("独立活动"))
        }
        val v = view(cache, now, listOf(row()), emptyList())
        val minimal = v.priorActivityLines(false)
        assertTrue(old in minimal.single() && "散步" !in minimal.single())
        for (held in listOf(v.copy(restoreReview = true), v.copy(state = v.state.copy(recheckOn = now)),
            v.copy(state = v.state.copy(calendar = plan.copy(paused = true))),
            v.copy(state = v.state.copy(pendingIds = listOf("private"))),
            v.copy(pendingReportDates = listOf(old)))) {
            assertEquals(minimal, held.priorActivityLines(true))
        }
        assertTrue(v.copy(cache = cache.copy(blocked = RECEIPT_LOCK)).priorActivityLines(true).isEmpty())
    }

    @Test fun mixedQueueNeverDescribesPrivateOrUnverifiedRecordsAsActivities() = exercise {
        val other = DayEvent(old, id = "private", schema = ACTIVITY_FORMAT, category = "游泳", minutes = 47)
        val rows = listOf(row(other), row().copy(id = "different"), row().copy(offline = false),
            row(event.copy(date = "2026-02-31")), row(event.copy(date = "2027-01-02")))
        val v = view(cache, now, rows, emptyList())
        assertTrue(v.hasPriorPending)
        assertTrue(v.priorActivityLines(true).isEmpty())
        val text = view(cache, now, listOf(row(other), row()), emptyList()).priorActivityLines(true).single()
        assertTrue(old in text && "午餐后散步" in text)
        for (word in listOf("private", "游泳", "47", "已完成", "已收到", slot.id, event.id)) assertFalse(word in text)
    }
}
