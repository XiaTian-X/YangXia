package com.yangxia.app

import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.day.*
import com.yangxia.app.network.MobileTodayProfileDto
import com.yangxia.app.network.MobileTodayResponse
import com.yangxia.app.network.MobileTrainingWeekDto
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.MobileIdentity
import com.yangxia.app.security.ownerOrNull
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.DayCache
import com.yangxia.app.ui.screens.emptyMessage
import java.time.Instant
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class ReviewGuidanceTest {
    private val id = "profile"
    private val login = AuthCredentials("https://home.test", "synthetic", "mobile_account", null, null, "sample",
        MobileIdentity("site", "user"), mapOf(id to "grant"), sessionId = "login")
    private val profile = CachedProfileEntity(id, "样例", "a18", "18-39岁-居家版", true, false, null, null, "t")
    private val serverNow = "2027-01-05T15:59:59Z"
    private val date = "2027-01-05"
    private val week = ReviewWeek("review", date, "2026-12-30", 1, 2)
    private val calendar = PlanCalendar(true, false, emptyList(), templateHash = "hash",
        pilot = true, canManage = true, hintDate = date)
    private val state = DayState(date, "照常", Symptoms(), false, emptyList(), emptyList(), emptyList(),
        recheckOn = "2027-01-10", calendar = calendar)
    private val spec = Readiness("a18", "home", emptyList(), emptyList(), emptyList(), week = 1)
    private val cache = DayCache(id, checkNotNull(login.ownerOrNull(id)), "Asia/Shanghai", Instant.parse(serverNow).toEpochMilli(),
        100L, 5, "", "", null)
    private val view = DayView(cache, spec, state, 0)
    private val response = MobileTodayResponse(
        profile = MobileTodayProfileDto(id = id, grantId = "grant", age = "a18", timezone = cache.timezone, version = 5,
            week = 1, training = MobileTrainingWeekDto(1, 1, 2, false)),
        dayState = dayJson.encodeToJsonElement(state).jsonObject,
        readiness = dayJson.encodeToJsonElement(spec).jsonObject,
        serverNow = serverNow, canCollectDayEvents = true, reviewGuide = dayJson.encodeToJsonElement(week),
    )

    private fun guide(r: MobileTodayResponse = response, c: AuthCredentials = login) = ReviewGuidance.from(r, c, id, 100L)
    private fun hint(w: ReviewWeek) = guide(response.copy(reviewGuide = dayJson.encodeToJsonElement(w)))

    @Test fun dueOnActualSeventhDayWithAttemptAndCrossYearDates() {
        val result = checkNotNull(guide()).forProfile(login, profile, view, 1099L)
        assertEquals(week, result)
        assertEquals("2026-12-30 至 2027-01-05 · 第 1 周 · 第 2 遍", result?.period)
        assertTrue(checkNotNull(result).title.contains("还没复盘"))
        assertTrue(checkNotNull(hint(week.copy(kind = "decide"))?.forProfile(login, profile, view, 100)).title.contains("已保存"))
        assertNull(guide()?.forProfile(login, profile, view, 1100L))
        for (w in listOf(week.copy(attempt = null), week.copy(attempt = 3), week.copy(start = "2026-12-31"),
            week.copy(start = "2026-12-32"), week.copy(week = 2), week.copy(kind = "other"), week.copy(date = "2027-01-04")))
            assertNull(hint(w))
        val later = week.copy(start = "2026-12-23", week = 2, attempt = null)
        val saved = guide(response.copy(profile = response.profile.copy(week = 2, training = null),
            reviewGuide = dayJson.encodeToJsonElement(later)))
        assertEquals(later, saved?.forProfile(login, profile, view.copy(spec = spec.copy(week = 2)), 101L))
    }

    @Test fun unrecognizedHintCannotBreakTodayOrInferPrivateReview() {
        val body = dayJson.encodeToJsonElement(response).jsonObject
        for (bad in listOf(JsonNull, JsonPrimitive(5), buildJsonArray {}, buildJsonObject { put("kind", "review") })) {
            val decoded = dayJson.decodeFromJsonElement<MobileTodayResponse>(JsonObject(body + ("reviewGuide" to bad)))
            assertEquals(response.dayState, decoded.dayState)
            assertNull(guide(decoded))
        }
        for (r in listOf(response.copy(reviewGuide = null), response.copy(readiness = null),
            response.copy(entryAction = "history_locked"), response.copy(canCollectDayEvents = false),
            response.copy(dayState = null), response.copy(screeningRequired = true),
            response.copy(consentRequired = ConsentStatusDto(profileId = id)),
            response.copy(profile = response.profile.copy(age = "a13")),
            response.copy(profile = response.profile.copy(grantId = "outdated")),
            response.copy(profile = response.profile.copy(id = "other")))) assertNull(guide(r))
        assertNull(guide(c = login.copy(sessionKind = "mobile_bound", boundProfileId = id,
            identity = MobileIdentity("site", id))))
    }

    @Test fun onlyTheCurrentOriginalWeekCanPointToReturnEvenDuringAGapHold() {
        val original = week.copy(kind = "return", start = "2026-12-22")
        val plan = calendar.copy(weekStart = original.start, weekEnd = "2026-12-28")
        val hold = state.copy(calendar = plan, recheckOn = date)
        fun read(w: ReviewWeek = original, day: DayState = hold) = guide(response.copy(
            reviewGuide = dayJson.encodeToJsonElement(w), dayState = dayJson.encodeToJsonElement(day).jsonObject,
            profile = response.profile.copy(week = w.week, training = if (w.week == 1) response.profile.training else null),
        ))
        val current = view.copy(state = hold, queued = 1)
        val notice = checkNotNull(read())
        assertEquals(original, notice.forProfile(login, profile, current, 101))
        assertTrue("恢复训练" in original.title && current.state.cannotStart)
        assertNull(notice.forProfile(login.copy(sessionId = "different"), profile, current, 101))
        assertNull(notice.forProfile(login, profile, current, 1100))
        for (s in listOf(hold.copy(pendingIds = listOf("prior")), hold.copy(blocked = true),
            hold.copy(calendar = plan.copy(weekStart = "2026-12-21")), hold.copy(calendar = plan.copy(paused = true)))) {
            assertNull(notice.forProfile(login, profile, current.copy(state = s), 101))
        }
        assertNull(read(original.copy(week = 4, attempt = null)))
        assertNull(read(original.copy(start = "2026-12-23"), hold.copy(calendar =
            plan.copy(weekStart = "2026-12-23", weekEnd = "2026-12-29"))))
        assertNull(read(day = hold.copy(calendar = plan.copy(weekEnd = "2026-12-29"))))
    }

    @Test fun invalidatedByNewLoginProfileGrantCacheTemplateDateAndReceipt() {
        val original = checkNotNull(guide())
        for (next in listOf(null, login.copy(sessionId = "new"), login.copy(sessionId = null),
            login.copy(serverUrl = "https://other.test"), login.copy(grants = mapOf(id to "changed")),
            login.copy(identity = MobileIdentity("site", "other")), login.copy(identity = MobileIdentity("new", "user"))))
            assertNull(original.forProfile(next, profile, view, 101))
        assertNull(original.forProfile(login, profile.copy(profileId = "other"), view, 101))
        assertNull(original.forProfile(login, profile.copy(hasConflict = true), view, 101))
        for (snapshot in listOf(cache.copy(owner = "old"), cache.copy(profileId = "other"), cache.copy(version = 6),
            cache.copy(syncedAt = cache.syncedAt + 1L), cache.copy(timezone = "UTC"), cache.copy(blocked = "locked")))
            assertNull(original.forProfile(login, profile, view.copy(cache = snapshot), 101))
        for (plan in listOf(calendar.copy(canManage = false), calendar.copy(pilot = false), calendar.copy(hintDate = null),
            calendar.copy(templateHash = "new"), calendar.copy(pendingChange = true), calendar.copy(awaitingWeek = true),
            calendar.copy(paused = true))) {
            assertNull(original.forProfile(login, profile, view.copy(state = state.copy(calendar = plan)), 101))
        }
    }

    @Test fun onlyPathsForKnownFactsAndNoChangeToAvailableActivities() {
        val original = checkNotNull(guide())
        for (s in listOf(state.copy(date = "2027-01-06"), state.copy(symptoms = Symptoms(pain = true)),
            state.copy(pendingIds = listOf("id")), state.copy(medicalIds = listOf("id")), state.copy(blocked = true),
            state.copy(conflict = true), state.copy(recoveries = listOf(Recovery("id", date, "adult"))),
            state.copy(recheckOn = date))) {
            assertNull(original.forProfile(login, profile, view.copy(state = s), 101))
        }
        val recheck = checkNotNull(hint(week.copy(kind = "check")))
        val label = recheck.forProfile(login, profile, view.copy(state = state.copy(recheckOn = date)), 101)
        assertTrue(checkNotNull(label).title.contains("手机网页「排课」"))
        val slots = listOf(Assignment("noon", date, "recovery", relaxId = "lunch", completed = true),
            Assignment("evening", date, "recovery", relaxId = "stroll"))
        val delayed = view.copy(state = state.copy(calendar = calendar.copy(assignments = slots)), queued = 1)
        assertEquals(week, original.forProfile(login, profile, delayed, 101))
        assertEquals(slots, delayed.state.appointments)
        assertFalse(delayed.state.cannotRelax)
        for (plan in listOf(calendar.copy(awaitingWeek = true), calendar.copy(canManage = false))) {
            val text = plan.emptyMessage(date, false, false)
            assertTrue(text.contains("刷新"))
            assertFalse(text.contains("复盘"))
        }
    }
}
