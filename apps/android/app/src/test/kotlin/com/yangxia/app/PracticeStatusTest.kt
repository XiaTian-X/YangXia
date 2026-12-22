package com.yangxia.app

import com.yangxia.app.data.SaveResult
import com.yangxia.app.player.CoachingDto
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.PartDto
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.PendingSessionEntity
import com.yangxia.app.ui.practiceLabel
import com.yangxia.app.ui.practiceTime
import com.yangxia.app.ui.receipt
import com.yangxia.app.ui.savedPractice
import java.time.Instant
import org.junit.Assert.*
import org.junit.Test

class PracticeStatusTest {
    private val stamp = "2026-11-02T15:59:41Z"
    private val zone = "Asia/Shanghai"
    private val session = WorkoutSessionState(
        startedAtIso = stamp, originalTimezone = zone,
        course = CourseDto(coaching = CoachingDto(part = PartDto(1, 2))),
    )

    @Test fun originalDayAndTodayUseTheStartZoneAndYesterdayOnlyForAdjacentDates() {
        fun label(now: String) = checkNotNull(practiceTime(stamp, zone, Instant.parse(now))).heading
        assertEquals("2026-11-02 23:59 开练", label("2026-11-02T15:59:59Z"))
        assertEquals("原训练日 2026-11-02 23:59（昨天）\n今天 2026-11-03", label("2026-11-02T16:00:00Z"))
        assertEquals("原训练日 2026-11-02 23:59\n今天 2026-11-05", label("2026-11-04T16:00:00Z"))
        assertTrue(label("2026-10-31T15:59:59Z").contains("核对手机时间"))
        assertNull(practiceTime(stamp, ""))
        assertNull(practiceTime("?", zone))
    }

    @Test fun onlyThisPartsReceiptCanSayItSynced() {
        val synced = session.receipt(SaveResult.SYNCED)
        assertTrue(synced.contains("原训练日 2026-11-02 23:59"))
        assertTrue(synced.contains("第 1 部分记录已保存并同步"))
        val pending = session.receipt(SaveResult.PENDING)
        assertTrue(pending.contains("本机") && pending.contains("不用重记"))
        assertFalse(pending.contains("已保存并同步"))
        assertTrue(session.receipt(SaveResult.CLOCK).contains("校准"))
        val withdrawn = session.receipt(SaveResult.WITHDRAWN)
        assertTrue(withdrawn.contains("撤回") && withdrawn.contains("保留"))
        assertFalse(withdrawn.contains("23:59"))
        assertTrue(session.copy(originalTimezone = "").receipt(SaveResult.PENDING).contains("日期待核对"))
    }

    @Test fun savedPracticeSeparatesTheReceiptFromEarlyStopsAndUnconfirmedReports() {
        val current = session.copy(originalOwner = "owner", profileId = "profile", courseRecordId = "part1",
            courseSnapshotHash = "snapshot", startEventId = "start")
        fun result(completed: Boolean = true, leftDay: Boolean = false, reported: Boolean = false, missed: Boolean = false) =
            current.savedPractice(SaveResult.SYNCED, completed, true, leftDay, reported, missed, Instant.parse(stamp))
        val original = result()
        assertEquals("part1", original.recordId)
        assertEquals("snapshot", original.snapshot)
        assertEquals("start", original.startId)
        assertEquals(2, original.next)
        assertTrue(original.receipt.contains("已保存并同步"))
        assertTrue(result(completed = false).notice.orEmpty().contains("不再开这节课"))
        assertTrue(result(leftDay = true).notice.orEmpty().contains("原训练日"))
        val missed = result(reported = true, missed = true)
        assertTrue(missed.unconfirmed)
        assertTrue(missed.receipt.contains("已保存并同步"))
        assertTrue(missed.notice.orEmpty().contains("核对原周"))
        assertTrue(missed.notice.orEmpty().contains("不用重存练习"))
        assertTrue(result(reported = true).notice.orEmpty().contains("先停练"))
    }

    @Test fun aRecordedSymptomIsScopedToTheStartDayButAnUnverifiedReportSurvivesMidnight() {
        val first = "2026-11-02"
        val next = "2026-11-03"
        fun save(now: String, result: SaveResult = SaveResult.SYNCED, missed: Boolean = false) =
            session.savedPractice(result, completed = false, requested = false, leftDay = now != stamp,
                reported = true, unconfirmed = missed, now = Instant.parse(now))
        val afterMidnight = "2026-11-02T16:01:00Z"
        val alreadySaved = save(stamp)
        assertTrue(alreadySaved.holds(first))
        assertTrue(alreadySaved.noticeOn(first).orEmpty().contains("先停练"))
        for (receipt in listOf(alreadySaved, save(afterMidnight), save(afterMidnight, SaveResult.PENDING))) {
            assertFalse(receipt.holds(next))
            assertFalse(receipt.appliesTo(next))
            assertTrue(receipt.noticeOn(next).orEmpty().contains("原训练日"))
            assertFalse(receipt.noticeOn(next).orEmpty().contains("先停练"))
            assertTrue(receipt.holds("2026-11-01"))
        }
        for (receipt in listOf(save(stamp, missed = true), save(afterMidnight, missed = true))) {
            assertTrue(receipt.holds(first))
            assertTrue(receipt.holds(next))
            assertTrue(receipt.noticeOn(next).orEmpty().contains("补报还需核对"))
        }
        assertTrue(save(afterMidnight, SaveResult.CLOCK).holds(next))
        assertTrue(save(afterMidnight, SaveResult.WITHDRAWN).holds(next))
        assertTrue(alreadySaved.copy(day = null).holds(next))
    }

    @Test fun queueMatchesTheExactSnapshotAndNeverGuessesFromTheCurrentDay() {
        val pending = PendingSessionEntity("key", "p", "record", "course", "snapshot", stamp, "私密备注", null, null, 0, 0)
        val row = CachedCourseEntity("record", "p", "course", "样例主课", 1, 1, "A", false, "snapshot",
            "{}", null, "active", null, "t", part = 1, parts = 2)
        assertEquals("2026-11-02 23:59 · 样例主课 · 第 1 部分", pending.practiceLabel(zone, listOf(row)))
        for (different in listOf(row.copy(profileId = "different"), row.copy(courseRecordId = "new"),
            row.copy(snapshotHash = "new"), row.copy(courseId = "different"))) {
            assertEquals("2026-11-02 23:59", pending.practiceLabel(zone, listOf(different)))
        }
        assertEquals("开练时间待核对", pending.practiceLabel("", emptyList()))
        assertEquals("2026-11-03 00:01", pending.copy(startedAt = "2026-11-02T16:01:00Z").practiceLabel(zone, emptyList()))
    }
}
