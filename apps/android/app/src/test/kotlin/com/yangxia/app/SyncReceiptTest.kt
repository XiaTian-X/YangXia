package com.yangxia.app

import com.yangxia.app.consent.ConsentItemDto
import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.data.*
import com.yangxia.app.day.*
import com.yangxia.app.network.MobileTodayProfileDto
import com.yangxia.app.network.MobileTodayResponse
import com.yangxia.app.network.SessionSyncResponse
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.MobileIdentity
import com.yangxia.app.security.ownerOrNull
import com.yangxia.app.storage.DayCache
import com.yangxia.app.storage.PendingDay
import com.yangxia.app.storage.PendingSessionEntity
import java.time.Instant
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class SyncReceiptTest {
    private val id = "profile"
    private val login = AuthCredentials("https://home.test", "token", "mobile_bound", id, "合成甲", null,
        MobileIdentity("site", id), mapOf(id to "grant"), sessionId = "login")
    private val date = "2027-01-02"
    private val now = "2027-01-01T16:10:00Z"
    private val cache = DayCache(id, checkNotNull(login.ownerOrNull(id)), "Asia/Shanghai",
        Instant.parse(now).toEpochMilli(), 1L, 4, "", "", null)
    private val state = DayState(date, "照常", Symptoms(), false, emptyList(), emptyList(), emptyList(),
        recheckOn = "2027-01-09", calendar = PlanCalendar(true, false, emptyList(), weekStart = date, weekEnd = "2027-01-08"))
    private val event = DayEvent(date, Symptoms(chest = true), id = "d", decision = "今天不练")
    private val queued = PendingDay(event.id, id, cache.owner, event.wire().toString(), 0L, true)
    private val practice = PendingSessionEntity("key", id, "row", "lesson", "snapshot",
        "2026-12-31T16:05:00Z", "{}", null, null, 0, 0, cache.owner, "start", false)
    private val ack = SessionSyncResponse(true, "accepted", timezone = cache.timezone, profileVersion = 5,
        activeCourseRecordIds = emptyList(), canCollectDayEvents = true, serverNow = now,
        dayState = dayJson.encodeToJsonElement(state.copy(recheckOn = date)).jsonObject,
        receiptOnly = true, receiptKind = "day", receiptProfileId = id, receiptRequestId = event.id)

    @Test fun collectionFollowsOnlyTheRequiredHealthRoles() {
        val self = ConsentItemDto("健康信息", "本人", "训练", "齐")
        val guardian = self.copy(by = "监护人")
        val otherChannel = self.copy(status = "过期")
        val risk = self.copy(kind = "风险告知", status = "缺")
        val adult = ConsentStatusDto(id, "a65", items = listOf(self, risk))
        assertEquals(false, adult.collectionHold("a65"))
        assertEquals(false, adult.copy(items = listOf(otherChannel, risk)).collectionHold("a65"))
        assertEquals(true, adult.copy(items = listOf(otherChannel.copy(needsHealthUpdate = true))).collectionHold("a65"))
        assertEquals(true, adult.copy(items = listOf(self.copy(status = "缺"))).collectionHold("a65"))
        assertEquals(true, adult.copy(withdrawRequestedAt = "2027-01-02").collectionHold("a65"))
        assertNull(adult.copy(items = listOf(risk)).collectionHold("a65"))
        val teen = adult.copy(age = "a13", items = listOf(otherChannel, guardian, risk))
        assertEquals(false, teen.collectionHold("a13"))
        assertEquals(true, teen.copy(items = listOf(self, guardian.copy(status = "缺"))).collectionHold("a13"))
        assertNull(teen.copy(items = listOf(self, self)).collectionHold("a13"))
        assertNull(teen.copy(items = listOf(guardian)).collectionHold("a13"))
    }

    @Test fun eachReceiptMatchesOneRequestOnly() {
        assertTrue(ack.matchesUpload(queued, event, null))
        assertTrue(ack.copy(status = "duplicate").matchesUpload(queued, event, null))
        assertFalse(ack.matchesUpload(queued.copy(offline = false), event, null))
        assertFalse(ack.matchesUpload(queued, event, practice))
        assertFalse(ack.matchesUpload(null, null, practice))
        for (wrong in listOf(ack.copy(ok = false), ack.copy(status = ""), ack.copy(status = "replaced"),
            ack.copy(receiptKind = "session"), ack.copy(receiptProfileId = "other"), ack.copy(receiptStartEventId = "start"),
            ack.copy(receiptRequestId = "another"), ack.copy(timezone = null), ack.copy(profileVersion = null),
            ack.copy(dayState = null), ack.copy(screeningRequired = true), ack.copy(canCollectDayEvents = false),
            ack.copy(safetyOnly = true), ack.copy(recheckRequired = true), ack.copy(activeCourseRecordIds = null),
            ack.copy(activeCourseRecordIds = listOf("old")),
            ack.copy(readiness = JsonObject(emptyMap())))) assertFalse(wrong.matchesUpload(queued, event, null))
    }

    @Test fun oldSessionProtocolNeverClaimsADifferentStartOrAnUnverifiedRetry() {
        val linked = ack.copy(receiptKind = "session", receiptRequestId = "key", receiptStartEventId = "start", id = "stored")
        assertTrue(linked.matchesUpload(null, null, practice))
        assertTrue(linked.copy(status = "duplicate").matchesUpload(null, null, practice))
        for (wrong in listOf(linked.copy(receiptStartEventId = "other"), linked.copy(id = null),
            linked.copy(receiptProfileId = "other"), linked.copy(receiptRequestId = "unknown"), linked.copy(safetyOnly = true),
            linked.copy(status = "replaced"), linked.copy(status = "created"), linked.copy(status = "pending")))
            assertFalse(wrong.matchesUpload(null, null, practice))
        val old = SessionSyncResponse(true, "duplicate")
        assertFalse(old.matchesUpload(null, null, practice))
        val legacy = practice.copy(startEventId = null)
        assertFalse(linked.matchesUpload(null, null, legacy))
        assertTrue(old.matchesUpload(null, null, legacy))
        assertTrue(old.copy(status = "created").matchesUpload(null, null, legacy))
        assertFalse(old.copy(status = "").matchesUpload(null, null, legacy))
        assertTrue(old.copy(status = "", staleCourse = true).matchesUpload(null, null, legacy))
        assertEquals("2027-01-01", linked.displayReceipt(id, cache.owner, null, practice, null).date)
    }

    @Test fun safetyOnlyAndOutstandingAnswersRemainDistinct() {
        val activity = event.copy(schema = ACTIVITY_FORMAT)
        val safety = ack.copy(safetyOnly = true)
        assertTrue(safety.matchesUpload(queued, activity, null))
        assertFalse(safety.matchesUpload(queued, activity.copy(symptoms = Symptoms()), null))
        assertTrue(safety.displayReceipt(id, cache.owner, activity, null, cache).safetyOnly)
        val answer = event.copy(priorDate = "2026-12-30", checkedIds = listOf("prior"))
        val pending = ack.copy(recheckRequired = true,
            dayState = dayJson.encodeToJsonElement(state.copy(pendingIds = listOf("prior"))).jsonObject)
        val received = pending.displayReceipt(id, cache.owner, answer, null, cache)
        assertTrue(received.recheckRequired)
        assertEquals("2026-12-30", received.date)
        assertFalse(pending.copy(dayState = ack.dayState).displayReceipt(id, cache.owner, answer, null, cache).recheckRequired)
    }

    @Test fun uploadFeedbackIsOnlyForTheSelectedProfileAndGrantInThatBatch() {
        val normal = SyncReceipt(id, cache.owner, date, false, false, false, false, eventId = "ordinary")
        val partial = normal.copy(safetyOnly = true, eventId = "safety")
        val other = normal.copy(profileId = "other", eventId = "foreign")
        val first = SyncReport(2, false, null, receipts = listOf(other, normal), feedbackTarget = id to cache.owner)
        assertTrue(first.appliesTo(id, cache.owner))
        assertFalse(first.appliesTo(id, "new-owner"))
        assertFalse(first.appliesTo("other", cache.owner))
        assertNull(first.ordinaryCount("other", cache.owner))
        assertEquals(1, first.ordinaryCount(id, cache.owner)?.days)
        assertNull(first.ordinaryCount(id, cache.owner, separateEvent = "ordinary"))
        val mixed = first.copy(receipts = listOf(other, normal, partial))
        assertEquals(1, mixed.ordinaryCount(id, cache.owner, separateEvent = "safety")?.days)
        assertEquals(1, mixed.ordinaryCount(id, cache.owner, separateEvent = "ordinary")?.days)
        assertNull(mixed.copy(receipts = listOf(partial)).ordinaryCount(id, cache.owner))
    }

    @Test fun priorSafetyAndUnfinishedAnswersSurviveOrdinaryUploadsWithoutDuplication() {
        val safety = SyncReceipt(id, cache.owner, date, false, false, true, false, eventId = "activity")
        val old = safety.copy(safetyOnly = false, restricted = true, recheckRequired = true,
            pendingIds = setOf("one", "two"), eventId = "answer")
        val normal = safety.copy(safetyOnly = false, eventId = "ordinary")
        val other = safety.copy(profileId = "other")
        var list = listOf(other, safety, old)
        list = list.withReceipt(safety, true, setOf("one", "two"))
        list = list.withReceipt(normal, true, setOf("one"))
        assertEquals(1, list.count { it.profileId == id && it.safetyOnly })
        assertEquals(setOf("one"), list.single { it.recheckRequired }.pendingIds)
        assertTrue(other in list)
        assertEquals(listOf(other, safety), list.afterToday(id, cache.owner, emptySet()))
        assertEquals(listOf(other, normal.copy(owner = "changed")),
            list.withReceipt(normal.copy(owner = "changed"), true, null))
        repeat(100) { list = list.withReceipt(normal.copy(eventId = "ordinary-$it"), false, null) }
        assertTrue(list.size <= 33)
        assertTrue(safety in list)
        assertTrue(list.any { it.recheckRequired })
        assertTrue(list.withReceipt(normal, true, emptySet()).none { it.recheckRequired })
    }

    @Test fun newerTodayOverridesOldReceiptAndOlderTodayCannotReopenRestrictedCourses() {
        val order = ProfileResponseOrder()
        val old = order.begin()
        val today = order.begin(today = true)
        assertTrue(today.acceptToday())
        assertFalse(old.currentReceipt())
        val restricted = order.begin()
        assertTrue(restricted.currentReceipt())
        restricted.invalidateOthers()
        assertFalse(today.current())
    }

    @Test fun boundPhoneGetsOnlySameDayExpiredNoticeWithVerifiedActiveGrant() {
        val today = MobileTodayResponse(
            profile = MobileTodayProfileDto(id = id, grantId = "grant", age = "a65", timezone = cache.timezone, version = 4),
            readiness = JsonObject(emptyMap()), serverNow = now, canCollectDayEvents = true,
            scheduleNotice = buildJsonObject { put("expired", true); put("date", date) })
        assertEquals(ScheduleNotice(id, cache.owner, date, true), today.checkedScheduleNotice(login, cache, state))
        val locked = today.copy(scheduleNotice = buildJsonObject { put("locked", true); put("date", date) })
        assertEquals(ScheduleNotice(id, cache.owner, date, expired = false, locked = true),
            locked.checkedScheduleNotice(login, cache, state))
        assertNull(locked.checkedScheduleNotice(login.copy(grants = mapOf(id to "changed")), cache, state))
        assertNull(locked.copy(scheduleNotice = buildJsonObject {
            put("expired", true); put("locked", true); put("date", date)
        }).checkedScheduleNotice(login, cache, state))
        assertNull(locked.copy(scheduleNotice = buildJsonObject {
            put("locked", "true"); put("date", date)
        }).checkedScheduleNotice(login, cache, state))
        assertNotNull(today.copy(entryAction = "review_on_web").checkedScheduleNotice(login, cache, state))
        assertNull(today.copy(entryAction = "history_locked").checkedScheduleNotice(login, cache, state))
        assertNull(today.checkedScheduleNotice(login, cache, state.copy(calendar = PlanCalendar(true, false, emptyList()))))
        assertNull(today.copy(scheduleNotice = null).checkedScheduleNotice(login, cache, state))
        assertNull(today.copy(scheduleNotice = JsonPrimitive("old")).checkedScheduleNotice(login, cache, state))
        assertNull(today.copy(scheduleNotice = buildJsonObject { put("expired", true); put("date", "2027-01-01") })
            .checkedScheduleNotice(login, cache, state))
        assertNull(today.checkedScheduleNotice(login.copy(grants = mapOf(id to "changed")), cache, state))
        assertNull(today.checkedScheduleNotice(login, cache.copy(blocked = REFRESH_DAY), state))
        assertNull(today.checkedScheduleNotice(login, cache.copy(version = 5), state))
        assertNull(today.checkedScheduleNotice(login, cache, state.copy(pendingIds = listOf("earlier"))))
        assertNull(today.checkedScheduleNotice(login, cache, state.copy(medicalIds = listOf("prior"))))
        assertNull(today.checkedScheduleNotice(login, cache, state.copy(calendar = PlanCalendar(true, false,
            listOf(Assignment("row", date, "formal"))))))
    }
}
