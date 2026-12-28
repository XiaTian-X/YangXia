package com.yangxia.app

import com.yangxia.app.day.*
import com.yangxia.app.storage.DayCache
import com.yangxia.app.ui.screens.readableStretch
import java.io.File
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test

class StretchReadingTest {
    private val product = "18-39岁-居家版"
    private val date = "2026-11-04"
    private val lunch = Assignment("noon", date, "recovery", relaxId = "lunch", start = "12:40", end = "12:55")
    private val calendar = PlanCalendar(true, false, listOf(lunch), pilot = true, templateHash = "synthetic",
        weekStart = "2026-11-02", weekEnd = "2026-11-08", stretchReadingOn = date)
    private val state = DayState(date, "照常", Symptoms(), false, emptyList(), emptyList(), emptyList(),
        calendar = calendar, recheckOn = "2026-11-09")
    private val spec = File("../../../contracts/fixtures/data/rules.json").readText().let {
        val raw = dayJson.parseToJsonElement(it).jsonObject.getValue("readiness").jsonObject
            .getValue("byProduct").jsonObject.getValue(product)
        dayJson.decodeFromJsonElement(Readiness.serializer(), raw).copy(version = 1, week = 2)
    }
    private val view = DayView(DayCache("p", "owner", "Asia/Shanghai", 0, 0, 1,
        dayJson.encodeToString(spec), dayJson.encodeToString(state), null), spec, state, 0)

    @Test fun readsOriginalWithoutAddingAnotherScheduleEntryOrRequiringAStretchSlot() {
        val original = spec.stretches.getValue("rest")
        assertSame(original, view.readableStretch(product, true))
        assertEquals(listOf(lunch), view.state.appointments)
        val scheduled = lunch.copy(id = "evening", relaxId = "stretch", start = "20:35", end = "20:47")
        val withStretch = view.copy(state = state.copy(calendar = calendar.copy(assignments = listOf(lunch, scheduled))))
        assertSame(original, withStretch.readableStretch(product, true))
        assertEquals(listOf(lunch, scheduled), withStretch.state.appointments)
    }

    @Test fun missingEvidenceAndDifferentProductsCannotBorrowTheSameFiveCards() {
        assertNull(view.readableStretch(product, false))
        for (other in listOf("", "18-39岁-纯徒手版", "40-64岁-居家版", "18-39岁-居家版（稳定期）")) {
            assertNull(view.readableStretch(other, true))
        }
        val rest = spec.stretches.getValue("rest")
        val changes = listOf(
            rest.copy(notes = rest.notes.dropLast(1)),
            rest.copy(steps = rest.steps.dropLast(1)),
            rest.copy(steps = rest.steps.map { it.copy(perSide = false) }),
            rest.copy(steps = rest.steps.map { it.copy(sideLabel = null) }),
            rest.copy(steps = rest.steps.map { it.copy(breathing = "") }),
            rest.copy(steps = rest.steps.map { it.copy(text = it.text.replace("右脚踝", "左脚踝")) }),
            rest.copy(steps = rest.steps.map { it.copy(seconds = 1) }),
        )
        for (wrong in listOf(
            spec.copy(week = null), spec.copy(week = 1), spec.copy(week = 3), spec.copy(version = 0),
            spec.copy(age = "a40"), spec.copy(venue = "bw"), spec.copy(schedule = null),
            spec.copy(stretches = emptyMap()), spec.copy(relax = spec.relax.filterNot { it.id == "stretch" }),
        ) + changes.map { spec.copy(stretches = mapOf("rest" to it)) }) {
            assertNull(view.copy(spec = wrong).readableStretch(product, true))
        }
    }

    @Test fun activeSessionOrRestrictionsCloseTheIndependentReader() {
        val formal = Assignment("formal", date, "formal", day = "B", batchId = "b", start = "18:20", end = "19:50")
        val calendars = listOf(
            calendar.copy(assignments = listOf(lunch, formal)),
            calendar.copy(assignments = listOf(lunch.copy(activityState = "started"))),
            calendar.copy(paused = true), calendar.copy(managed = false), calendar.copy(pilot = false),
            calendar.copy(pendingChange = true), calendar.copy(awaitingWeek = true),
            calendar.copy(stretchReadingOn = null), calendar.copy(stretchReadingOn = "2026-11-03"),
            calendar.copy(templateHash = ""), calendar.copy(weekStart = null, weekEnd = null),
            calendar.copy(weekStart = "2026-11-09", weekEnd = "2026-11-15"),
            calendar.copy(weekStart = "2026-10-26", weekEnd = "2026-11-01"),
        )
        for (restricted in calendars.map { state.copy(calendar = it) } + listOf(
            state.copy(blocked = true), state.copy(conflict = true), state.copy(symptoms = Symptoms(pain = true)),
            state.copy(decision = "按非训练日过", allowedRelax = listOf("stretch")),
            state.copy(recheckOn = date), state.copy(halfReminder = true),
            state.copy(starts = listOf(Start("s", "c", "b", "", false, 1, 1))),
            state.copy(pendingIds = listOf("pending")), state.copy(medicalIds = listOf("medical")),
            state.copy(recoveries = listOf(Recovery("ill", date, "adult"))),
        )) assertNull(view.copy(state = restricted).readableStretch(product, true))
        assertNull(view.copy(restoreReview = true).readableStretch(product, true))
        assertNull(view.copy(cache = view.cache.copy(blocked = "待核对")).readableStretch(product, true))
    }
}
