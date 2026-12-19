package com.yangxia.app

import com.yangxia.app.day.*
import com.yangxia.app.storage.DayCache
import com.yangxia.app.storage.PendingDay
import java.time.LocalDate
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import org.junit.Assert.*
import org.junit.Test

class PersonalRemindersTest {
    private val monday = LocalDate.parse("2026-12-14")
    private val morning = PersonalTime("07:00", "07:30")
    private val afternoon = PersonalTime("15:00", "15:30")
    private val next = PersonalTime("15:30", "16:00")
    private val workdays = (1..5).toSet()

    private fun weekly() = PersonalReminders().add(PersonalKind.WALK, monday,
        listOf(afternoon, morning), workdays, emptyList())

    private fun denied(block: () -> Unit) {
        assertThrows(IllegalArgumentException::class.java) { block() }
    }

    @Test fun sameDayIndependentSlotsHaveSeparateIdentityAndDoNotDuplicateCompletion() {
        val initial = weekly()
        val (am, pm) = initial.on(monday)
        assertNotEquals(am.id, pm.id)
        assertEquals(morning, am.time)
        assertEquals(afternoon, pm.time)
        val completed = initial.mark(am, PersonalMark.DONE)
        denied { completed.mark(am, PersonalMark.DONE) }
        denied { completed.reschedule(am, next, true, emptyList()) }
        val deletedSecond = completed.mark(pm, PersonalMark.REMOVED)
        val first = deletedSecond.on(monday).single()
        assertEquals(PersonalMark.DONE, first.mark)
        assertEquals(am.id, first.id)
        assertEquals(2, deletedSecond.on(monday.plusDays(1)).size)
        assertTrue(deletedSecond.on(monday.plusDays(5)).isEmpty())
        assertEquals(2, deletedSecond.on(monday.plusDays(7)).size)
    }

    @Test fun seriesEditKeepsManuallyEditedAndSkippedOccurrencesAndOtherSeries() {
        val model = weekly()
        val friday = monday.plusDays(4)
        val afterEdit = PersonalTime("14:30", "15:00")
        val tuesday = monday.plusDays(1)
        val wednesday = monday.plusDays(2)
        val changed = model
            .reschedule(model.on(friday).last(), afterEdit, false, emptyList())
            .mark(model.on(wednesday).last(), PersonalMark.SKIPPED)
            .reschedule(model.on(tuesday).last(), next, true, emptyList())
        assertEquals(afternoon, changed.on(monday).last().time)
        assertEquals(next, changed.on(tuesday).last().time)
        assertEquals(PersonalMark.SKIPPED, changed.on(wednesday).last().mark)
        denied { changed.add(PersonalKind.WALK, wednesday, listOf(afternoon), emptySet(), emptyList()) }
        assertEquals(afterEdit, changed.on(friday).last().time)
        assertEquals(morning, changed.on(friday).first().time)
        val later = monday.plusWeeks(3)
        assertEquals(next, changed.on(later).last().time)
        val cancelled = changed.mark(changed.on(later).last(), PersonalMark.REMOVED, following = true)
        assertEquals(morning, cancelled.on(later.plusWeeks(1)).single().time)
        assertEquals(changed.on(friday), cancelled.on(friday))
        assertEquals(cancelled, Json.decodeFromString<PersonalReminders>(Json.encodeToString(cancelled)))
    }

    @Test fun repeatsOnlyOnSelectedWeekdaysAndLocalActionsNeverCreateServerFacts() {
        val fri = monday.plusDays(4)
        val initial = PersonalReminders().add(PersonalKind.MEDITATE, fri, listOf(next), setOf(1, 3), emptyList())
        assertTrue(initial.on(fri).isEmpty())
        assertTrue(initial.on(monday).isEmpty())
        val item = initial.on(monday.plusWeeks(1)).single()
        assertEquals(PersonalKind.MEDITATE, item.kind)
        assertNull(item.kind.sport)
        denied { initial.mark(item, PersonalMark.RECORDED, eventId = "invalid") }
        val late = initial.mark(item, PersonalMark.DONE)
        assertNull(late.series.single().exceptions.values.single().eventId)
        val one = initial.add(PersonalKind.RUN, fri, listOf(morning), emptySet(), emptyList())
        assertEquals("跑步", one.on(fri).single().kind.sport)
        assertTrue(one.on(fri.plusWeeks(1)).isEmpty())
    }

    @Test fun linkRequiresOneExplicitOccurrenceAndOneActualEvent() {
        val model = weekly()
        val (am, pm) = model.on(monday)
        denied { model.mark(am, PersonalMark.RECORDED, eventId = "") }
        val linked = model.mark(am, PersonalMark.RECORDED, eventId = "first")
        denied { linked.mark(pm, PersonalMark.RECORDED, eventId = "first") }
        denied { linked.mark(am, PersonalMark.RECORDED, eventId = "another") }
        assertEquals(PersonalMark.OPEN, linked.on(monday).last().mark)
        assertEquals(PersonalMark.RECORDED, linked.on(monday).first().mark)
    }

    @Test fun onlyVerifiedQueuedSportsForTheSameDayAndOwnerAreAvailableForLinking() {
        val cache = DayCache("person", "owner", "Asia/Shanghai", 0L, 0L, 1, "", "", null)
        val date = monday.toString()
        val event = DayEvent(date, id = "stored", schema = ACTIVITY_FORMAT, category = "散步", minutes = 15)
        val row = PendingDay("stored", "person", "owner", event.wire().toString(), 0L, true)
        assertEquals(PersonalActivity("stored", "散步", 15, "08:00:00"), row.personalActivity(cache, date))
        assertNull(row.personalActivity(cache, monday.plusDays(1).toString()))
        for (invalid in listOf(row.copy(id = "another"), row.copy(offline = false), row.copy(event = "{}"),
            row.copy(profileId = "other"), row.copy(owner = "other"),
            row.copy(event = event.copy(minutes = 0).wire().toString()),
            row.copy(event = event.copy(category = "未识别").wire().toString()),
            row.copy(event = event.copy(schema = DAY_FORMAT).wire().toString()))) {
            assertNull(invalid.personalActivity(cache, date))
        }
    }

    @Test fun overlappingAndDuplicateTimesFailTheWholeOperationEvenOnLaterDates() {
        val model = weekly()
        fun add(times: List<PersonalTime>, days: Set<Int> = emptySet()) =
            model.add(PersonalKind.RUN, monday, times, days, emptyList())
        denied { add(listOf(afternoon)) }
        denied { add(listOf(next, next)) }
        denied { add(listOf(next, PersonalTime("15:40", "17:00"))) }
        denied { add(listOf(morning), setOf(4)) }
        denied { add(listOf(next), setOf(8)) }
        assertEquals(3, add(listOf(next)).on(monday).size)
        assertEquals(2, model.on(monday).size)
        val special = monday.plusWeeks(4)
        val laterConflict = model.reschedule(model.on(special).first(), next, false, emptyList())
        denied { laterConflict.reschedule(laterConflict.on(monday).last(), next, true, emptyList()) }
        val published = listOf(Assignment("course", special.toString(), "formal", "C",
            start = "15:55", end = "17:20"))
        denied { model.reschedule(model.on(monday).last(), next, true, published) }
        assertTrue(model.reschedule(model.on(special).last(), next, false, emptyList())
            .on(special).last().conflicts(published))
    }

    @Test fun validClockDoesNotAllowMidnightRolloverOrIncompleteEntries() {
        assertEquals("08:30", PersonalTime.parse("830"))
        assertEquals("00:02", PersonalTime.parse("00：02"))
        listOf("24:00", "8:4", "175", "08::20", "invalid").forEach { denied { PersonalTime.parse(it) } }
        denied { PersonalTime("19:00", "19:00") }
        denied { PersonalTime("21:30", "01:30") }
    }

    @Test fun skippedGuideHoldsItsPublishedTimeUntilRescheduling() {
        val row = Assignment("guide", monday.toString(), "recovery", "walk",
            start = "15:30", end = "16:00")
        val skipped = row.copy(activityState = "skipped")
        val initial = weekly()
        val item = initial.on(monday).last()
        denied { initial.reschedule(item, next, false, listOf(skipped)) }
        val updated = initial.reschedule(item, next, false, emptyList()).on(monday).last()
        assertTrue(updated.conflicts(listOf(skipped)))
        assertTrue(updated.conflicts(listOf(row)))
        assertTrue(updated.conflicts(listOf(skipped, row.copy(id = "active", activityState = "started"))))
    }
}
