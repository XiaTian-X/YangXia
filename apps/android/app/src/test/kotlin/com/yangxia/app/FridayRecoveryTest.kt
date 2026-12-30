package com.yangxia.app

import com.yangxia.app.day.*
import com.yangxia.app.player.QuickJsTimelineProvider
import com.yangxia.app.storage.DayCache
import com.yangxia.app.storage.PendingDay
import com.yangxia.app.ui.screens.DayWrites
import com.yangxia.app.ui.screens.recommendation
import com.yangxia.app.ui.screens.slotName
import com.yangxia.app.ui.screens.stretchChapters
import java.io.File
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test

class FridayRecoveryTest {
    private val date = "2026-11-06"
    private val lunch = Assignment("noon", date, "recovery", relaxId = "lunch", start = "12:30", end = "12:45")
    private val walk = Assignment("eve", date, "recovery", relaxId = "walk", start = "19:10", end = "19:30")
    private val selected = Assignment("last", date, "recovery", relaxId = "stretch", start = "20:00", end = "20:20",
        elective = "full-stretch")
    private val started = selected.copy(activityState = "started")
    private val plan = PlanCalendar(true, false, listOf(lunch, walk, selected), pilot = true, templateHash = "release",
        weekStart = "2026-11-02", weekEnd = "2026-11-08", fridayRecoveryOn = date, fridayRecoveryOwnerOn = date)
    private val state = DayState(date, "照常", Symptoms(), false, emptyList(), emptyList(), emptyList(),
        calendar = plan, recheckOn = "2026-11-09")
    private val spec = File("../../../contracts/fixtures/data/rules.json").readText().let {
        val byProduct = dayJson.parseToJsonElement(it).jsonObject.getValue("readiness").jsonObject
            .getValue("byProduct").jsonObject
        dayJson.decodeFromJsonElement(Readiness.serializer(), byProduct.getValue(FRIDAY_PRODUCT)).copy(version = 1, week = 2)
    }
    private val schedule = checkNotNull(spec.schedule)
    private val cache = DayCache("sample", "owner", "Asia/Shanghai", 0, 0, 1,
        dayJson.encodeToString(spec), dayJson.encodeToString(state), null)
    private val morning = DayView(cache, spec, state, 0)
    private val event = DayEvent(date, id = "confirmed", decision = "照常", recoveryAssignmentId = selected.id)

    private fun withSlot(slot: Assignment) = morning.copy(state = state.copy(calendar = plan.copy(
        assignments = listOf(lunch, walk, slot))))

    @Test fun onlyAnInFlightStartKeepsTheButtonAndNeverUnlocksTheRawCache() = runBlocking {
        val writes = DayWrites()
        val pending = morning.copy(state = state.copy(calendar = plan.copy(pendingStartId = selected.id)))
        assertSame(pending, writes.displayWhileRegistering(pending))
        var shown = false
        writes.request(morning, selected, "回执未核", starting = true) {
            val display = writes.displayWhileRegistering(pending)
            assertEquals(morning.state, display.state)
            assertTrue(writes.sending(display, selected))
            assertFalse(display.permitsRecoveryConfirmation(selected))
            assertNull(pending.recoveryLesson(selected.id))
            assertSame(pending.cache, display.cache)
            val different = pending.copy(cache = cache.copy(owner = "other"))
            assertSame(different, writes.displayWhileRegistering(different))
            val changed = pending.copy(state = pending.state.copy(blocked = true))
            assertNull(writes.displayWhileRegistering(changed).recoveryLesson(selected.id))
            shown = true
            error("模拟回执未到")
        }
        assertTrue(shown)
        assertSame(pending, writes.displayWhileRegistering(pending))
        assertNotNull(writes.checkFor(pending, selected))
        assertFalse(pending.permitsRecoveryConfirmation(selected))
    }

    @Test fun usesTheWholeUnmodifiedRestSequenceAndDoesNotChangeTheWalks() {
        plan.checkSupported()
        assertEquals(FridayRecoverySpec("full-stretch", 2, 5, "20:00", "20:20", "stretch", 720), schedule.fridayRecovery)
        assertNull(state.training)
        assertEquals(listOf("lunch", "walk", "stretch"), state.appointments.map { morning.recoveryLesson(it.id)?.id })
        assertEquals("20:00–20:20 · 全身拉伸 · 恢复选修", morning.slotName(selected, null))
        val rest = spec.stretches.getValue("rest")
        val order = rest.ordered()
        assertEquals(17, order.size)
        assertEquals(7, order.count { it.side == 2 })
        assertTrue(order.take(16).all { it.step.seconds == 30 })
        assertEquals("猫牛式和婴儿式", order.last().step.name)
        assertEquals(240, order.last().step.seconds)
        assertEquals(listOf(300, 180, 240), stretchChapters(FRIDAY_PRODUCT, spec, rest, "rest").map { it.seconds })
        val decision = Decision("照常", Symptoms(), variants = emptyList(), relax = emptyList(), notices = emptyList(),
            optionalRest = false)
        assertEquals(FRIDAY_TITLE, morning.recommendation(emptyList(), decision, 1, true, selected.id).title)
        assertEquals("按今天的独立活动安排", morning.recommendation(emptyList(), decision, 1, true, lunch.id).title)
        assertEquals("今天先不做恢复选修", morning.recommendation(emptyList(), decision.copy(decision = "按非训练日过",
            relax = listOf("stretch")), 1, true, selected.id).title)
    }

    @Test fun missingOrMutatedRulesRejectOnlyTheElective() {
        val authorized = checkNotNull(schedule.fridayRecovery)
        val rest = spec.stretches.getValue("rest")
        val badSequence = rest.copy(steps = rest.steps.mapIndexed { i, step ->
            if (i == 0) step.copy(perSide = false) else step
        })
        val cases = listOf(null, authorized.copy(seconds = 719), authorized.copy(week = 3),
            authorized.copy(isoDay = 4), authorized.copy(start = "19:59"), authorized.copy(end = "20:21"),
            authorized.copy(id = "later"), authorized.copy(relaxId = "ride"))
            .map { spec.copy(schedule = schedule.copy(fridayRecovery = it)) } +
            listOf(spec.copy(age = "a40"), spec.copy(venue = "bw"), spec.copy(week = 3),
                spec.copy(schedule = schedule.copy(exclusiveGroups = emptyList())),
                spec.copy(schedule = schedule.copy(trainingOptions = schedule.trainingOptions + spec.relax.single { it.id == "stretch" })),
                spec.copy(stretches = emptyMap()), spec.copy(stretches = mapOf("rest" to badSequence)),
                spec.copy(relax = spec.relax.map { if (it.id == "stretch") it.copy(seconds = 600) else it }))
        for (stale in cases) {
            val view = morning.copy(spec = stale)
            assertNull(view.recoveryLesson(selected.id))
            assertEquals("lunch", view.recoveryLesson(lunch.id)?.id)
            assertEquals("walk", view.recoveryLesson(walk.id)?.id)
        }
        for (bad in listOf(selected.copy(elective = "mistake"), selected.copy(relaxId = "ride"),
            selected.copy(half = true), selected.copy(start = "19:58"), selected.copy(end = "20:30"))) {
            assertNull(withSlot(bad).recoveryLesson(bad.id))
        }
    }

    @Test fun sameTimeOrdinaryStretchAndLegacyResponsesKeepTheirOriginalPath() {
        val regular = selected.copy(elective = null)
        val old = plan.copy(assignments = listOf(regular), fridayRecoveryOn = null, fridayRecoveryOwnerOn = null)
        val view = morning.copy(spec = spec.copy(schedule = schedule.copy(fridayRecovery = null)),
            state = state.copy(calendar = old))
        assertEquals("stretch", view.recoveryLesson(regular.id)?.id)
        assertTrue(view.slotName(regular, null).contains("独立活动"))
        assertTrue(view.permitsRecoveryConfirmation(regular))
        view.verifyPhase(event, emptyList())
        assertFalse(coversAfterRestore(view.state, state))
        assertFalse(coversAfterRestore(state, view.state))
    }

    @Test fun admissionDoesNotTransferFromTheReadingCardManagementRoleOrAnotherDay() {
        for (calendar in listOf(plan.copy(fridayRecoveryOn = null, stretchReadingOn = date,
            listeningOn = date, canManage = true), plan.copy(fridayRecoveryOwnerOn = null),
            plan.copy(fridayRecoveryOn = "2026-11-05"), plan.copy(fridayRecoveryOwnerOn = "2026-11-05"),
            plan.copy(weekStart = null), plan.copy(weekEnd = "2026-11-05"), plan.copy(pilot = false),
            plan.copy(templateHash = ""), plan.copy(paused = true), plan.copy(pendingChange = true),
            plan.copy(awaitingWeek = true), plan.copy(pendingStartId = selected.id))) {
            assertNull(morning.copy(state = state.copy(calendar = calendar)).recoveryLesson(selected.id))
        }
        val thursday = "2026-11-05"
        val earlier = plan.copy(fridayRecoveryOn = thursday, fridayRecoveryOwnerOn = thursday,
            assignments = listOf(selected.copy(date = thursday)))
        assertNull(morning.copy(state = state.copy(date = thursday, calendar = earlier)).recoveryLesson(selected.id))
        val restricted = morning.copy(state = state.copy(calendar = plan.copy(fridayRecoveryOn = null)))
        assertTrue(restricted.ownsFridayRecovery(selected))
        assertNull(restricted.recoveryLesson(selected.id))
    }

    @Test fun dayRestrictionsAndIncompatibleActivitiesStillApplyAfterStart() {
        val open = withSlot(started)
        val original = open.state
        val active = checkNotNull(original.calendar)
        for (blocked in listOf(original.copy(decision = "按非训练日过", allowedRelax = listOf("stretch")),
            original.copy(decision = "精简版"), original.copy(decision = "最低可行"), original.copy(decision = "今天不练"),
            original.copy(allowedRelax = listOf("lunch")), original.copy(pendingIds = listOf("prior")),
            original.copy(symptoms = Symptoms(pain = true)), original.copy(halfReminder = true),
            original.copy(recoveries = listOf(Recovery("ill","2026-11-02", "adult"))),
            original.copy(calendar = active.copy(fridayRecoveryOwnerOn = null)),
            original.copy(calendar = active.copy(assignments = listOf(lunch.copy(relaxId = "ride"), started))),
            original.copy(calendar = active.copy(assignments = listOf(lunch.copy(kind = "formal", relaxId = null,
                day = "A", batchId = "batch"), started))))) {
            val view = open.copy(state = blocked)
            assertNull(view.recoveryLesson(started.id))
            assertFalse(view.permitsTimer("stretch", started.id))
            assertFalse(view.permitsRecoveryConfirmation(started))
            assertTrue(runCatching { view.verifyPhase(event, emptyList()) }.isFailure)
        }
        val adjusted = open.copy(state = original.copy(decision = "按非训练日过", allowedRelax = listOf("stretch")))
        assertFalse(adjusted.permitsTemporary("stretch"))
    }

    @Test fun temporaryRestNeverCreatesASecondRecoveryWhenSkippedInterruptedOrCompleted() {
        val rest = state.copy(decision = "按非训练日过", allowedRelax = listOf("ride", "stretch", "stroll"))
        for (original in listOf(selected, started, selected.copy(activityState = "skipped"), started.copy(completed = true))) {
            val view = morning.copy(state = rest.copy(calendar = plan.copy(assignments = listOf(original))))
            assertFalse(view.permitsTemporary("ride"))
            assertFalse(view.permitsTemporary("stretch"))
            assertTrue(view.permitsTemporary("stroll"))
            assertFalse(view.state.reservedForFridayRecovery("walk"))
            assertFalse(view.state.reservedForFridayRecovery("lunch"))
        }
        val old = morning.copy(state = rest.copy(calendar = plan.copy(assignments = listOf(selected.copy(elective = null)))))
        assertTrue(old.permitsTemporary("ride"))
        assertFalse(rest.copy(date = "2026-11-07").reservedForFridayRecovery("ride"))
    }

    @Test fun onlyAnOriginalStartReceiptEnablesConfirmationAndResultRetry() {
        val writes = DayWrites()
        assertFalse(morning.permitsRecoveryConfirmation(selected))
        assertFalse(writes.canRetry(morning, selected, event))
        assertTrue(runCatching { morning.verifyPhase(event, emptyList()) }.isFailure)
        val open = withSlot(started)
        assertTrue(open.permitsTimer("stretch", started.id))
        assertFalse(open.permitsTimer("stretch", started.id, 720))
        assertTrue(open.permitsRecoveryConfirmation(started))
        assertTrue(writes.canRetry(open, started, event))
        assertFalse(open.permitsRecoveryConfirmation(selected))
        assertFalse(open.permitsRecoveryConfirmation(started.copy(elective = null)))
        open.verifyPhase(event, emptyList())
        val done = checkNotNull(open.state.calendar).withPendingActivities(listOf(event, event))
        assertEquals(listOf(started.id), done.assignments.filter { it.completed }.map { it.id })
        assertEquals(listOf(lunch, walk), done.assignments.filterNot { it.completed })
        assertNull(open.copy(state = open.state.copy(calendar = done)).recoveryLesson(started.id))
        assertNull(withSlot(started.copy(activityState = "skipped")).recoveryLesson(started.id))
        assertNull(withSlot(started.copy(id = "new")).recoveryLesson(started.id))
    }

    @Test fun reloadAndMidnightKeepOriginalFactsSeparateFromPermissionToStart() = runBlocking {
        val original = withSlot(started)
        val cached = cache.copy(state = dayJson.encodeToString(original.state))
        val pending = listOf(PendingDay(event.id, cache.profileId, cache.owner, event.wire().toString(), 0, true))
        QuickJsTimelineProvider({ File("src/main/assets/player-runtime.js").readText() }).use { runtime ->
            val engine = DayRules(runtime)
            val refreshed = engine.view(cached, date, emptyList(), emptyList())
            assertTrue(refreshed.permitsRecoveryConfirmation(started))
            val local = engine.view(cached, date, pending, emptyList())
            assertEquals(setOf(started.id), local.pendingActivityIds)
            assertFalse(local.permitsRecoveryConfirmation(started))
            val later = engine.view(cached, "2026-11-07", pending, emptyList())
            assertEquals(listOf(PendingActivity(date, FRIDAY_TITLE)), later.priorActivities)
            assertNull(later.recoveryLesson(started.id))
            assertEquals(setOf("date", "id", "schema", "symptoms", "decision", "recoveryAssignmentId"), event.wire().keys)
        }
    }
}
