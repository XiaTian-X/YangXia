package com.yangxia.app

import com.yangxia.app.day.*
import com.yangxia.app.player.*
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.DayCache
import com.yangxia.app.storage.PendingDay
import com.yangxia.app.storage.PendingSessionEntity
import com.yangxia.app.ui.screens.WarmupConfirmation
import com.yangxia.app.ui.screens.emptyMessage
import com.yangxia.app.ui.screens.focusableSlots
import com.yangxia.app.ui.screens.pickupNotice
import com.yangxia.app.ui.screens.showScheduleNotice
import com.yangxia.app.ui.screens.timerHint
import com.yangxia.app.ui.screens.DayWrites
import com.yangxia.app.data.ScheduleNotice
import java.io.File
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class CalendarRulesTest {
    @Test fun unfinishedTimerOnlyMentionsAnAvailableEndButton() {
        val plan = PlanCalendar(true, false, emptyList(), pilot = true)
        assertTrue(plan.timerHint(false).contains("结束这次，不记完成"))
        assertTrue(plan.timerHint(true).contains("联网后"))
        for (closed in listOf(plan.copy(pilot = false), plan.copy(pendingChange = true))) {
            assertFalse(closed.timerHint(false).contains("结束这次"))
            assertTrue(closed.timerHint(false).contains("没做完不要记为完成"))
        }
    }

    private val today = "2026-12-19"
    private val tomorrow = "2026-12-20"
    private val course = Assignment("today", today, "formal", "A", "batch", start = "07:15", end = "08:10")
    private val next = course.copy(id = "tomorrow", date = tomorrow, batchId = "future")
    private val lunch = Assignment("noon", today, "recovery", relaxId = "lunch", start = "12:15", end = "12:30")
    private val dinner = Assignment("evening", today, "recovery", relaxId = "walk", start = "18:00", end = "18:20")
    private val calendar = PlanCalendar(true, false, listOf(dinner, next, course, lunch))
    private val state = DayState(today, "照常", Symptoms(), false, emptyList(), emptyList(), emptyList(),
        recheckOn = "2026-12-22", calendar = calendar)
    private val questions = listOf("pain", "calf", "dizzy", "chest", "ill").map {
        Question(it, "样例", "今天不练", "停")
    }
    private val guide = StretchSequence("原文", emptyList(), listOf(
        StretchStep("手动", "自行掌握"), StretchStep("定时", "每侧", perSide = true, seconds = 5)
    ))
    private val schedule = CalendarRules("样例", listOf("lunch", "walk", "stretch"),
        listOf("lunch", "walk"), listOf(Relax("lunch", "午餐后", "样例", 900), Relax("walk", "晚餐后", "样例", 900)),
        listOf(listOf("mindful", "walk")), listOf("", "short", "pe"), mapOf("D" to "有氧", "A" to "跳跃"),
        mapOf("A" to "平衡"), "第一项", listOf("squat", "split-squat"))
    private val spec = Readiness("a18", "bw", questions, emptyList(),
        listOf(Relax("lunch", "午餐后", "样例", 900), Relax("walk", "晚餐后", "样例", 1200), Relax("stretch", "拉伸", "样例")),
        version = 1, stretches = mapOf("A" to guide), warmups = mapOf("A" to guide), schedule = schedule)
    private val cache = DayCache("p", "owner", "Asia/Shanghai", 0, 0, 4,
        dayJson.encodeToString(spec), dayJson.encodeToString(state), null)
    private val day = DayView(cache, spec, state, 0)
    @Test fun timerFailureBelongsOnlyToTheCurrentEligibleActivity() {
        val writes = DayWrites()
        writes.beginTimer(day.identity, lunch.id, "lunch", true) { false }
        val message = checkNotNull(writes.timerNotice(day))
        assertTrue(message.contains("12:15") && message.contains("计时未启动"))
        assertFalse(message.contains("已登记开始"))
        fun screen(slot: Assignment, date: String = today) = day.copy(state = state.copy(date = date,
            calendar = calendar.copy(assignments = listOf(slot))))
        assertTrue(writes.timerNotice(screen(lunch.copy(activityState = "started")))!!.contains("已登记开始"))
        assertNull(writes.timerNotice(day.copy(cache = cache.copy(owner = "other"))))
        assertNull(writes.timerNotice(day.copy(cache = cache.copy(profileId = "another"))))
        assertNull(writes.timerNotice(screen(lunch.copy(date = tomorrow), tomorrow)))
        assertNull(writes.timerNotice(screen(lunch.copy(id = "republished"))))
        assertNull(writes.timerNotice(screen(lunch.copy(completed = true))))
        assertNull(writes.timerNotice(screen(lunch.copy(activityState = "skipped"))))
        assertNull(writes.timerNotice(day.copy(pendingActivityIds = setOf(lunch.id))))
        assertNull(writes.timerNotice(day.copy(state = state.copy(decision = "今天不练"))))
        writes.clear()
        assertNull(writes.timerNotice(day))
    }

    @Test fun unconfirmedLunchStartSurvivesRestartAndUnrelatedUploadButDoesNotFollowTomorrow() {
        val pending = calendar.copy(pilot = true, pendingStartId = lunch.id)
        val stored = dayJson.decodeFromString<DayState>(dayJson.encodeToString(state.copy(calendar = pending)))
        val view = day.copy(state = stored)
        val writes = DayWrites()
        assertEquals(lunch, writes.pendingStart(view))
        assertFalse(writes.permitsTemporary(view, "walk"))
        assertNull(writes.pendingStart(view.copy(state = stored.copy(date = tomorrow))))
        val reply = pending.copy(pendingStartId = dinner.id)
        assertEquals(lunch.id, reply.withReceipt(pending, emptyList(), false).pendingStartId)
        assertEquals(lunch.id, reply.withReceipt(null, emptyList(), true, lunch.id).pendingStartId)
        assertNull(reply.withReceipt(pending, emptyList(), true).pendingStartId)
        assertNull(reply.withReceipt(null, emptyList(), false).pendingStartId)
        for (slot in listOf(lunch.copy(activityState = "started"), lunch.copy(activityState = "skipped"), lunch.copy(completed = true))) {
            val confirmed = reply.copy(assignments = listOf(slot, dinner)).withReceipt(pending, emptyList(), false)
            assertNull(confirmed.pendingStartId)
            assertNull(confirmed.withReceipt(null, emptyList(), true, lunch.id).pendingStartId)
        }
    }

    @Test fun earlierNoonUploadCannotReleaseALostEveningRequest() = runBlocking {
        val writes = DayWrites()
        val before = day.copy(state = state.copy(calendar = calendar.copy(pilot = true,
            assignments = listOf(lunch.copy(completed = true), dinner))))
        var shown = before
        val olderRead = writes.awaitingReadback()
        writes.request(before, dinner, "待核实") {
            // 真正发晚间请求前，先补传了午间完成。入库的时间晚于点击。
            shown = before.copy(cache = cache.copy(elapsedAtSync = 150, version = 5))
            throw java.io.IOException()
        }
        val current = writes.awaitingReadback()
        val fresh = shown.cache.copy(elapsedAtSync = 180, state = dayJson.encodeToString(shown.state))
        writes.acceptReadback(olderRead, fresh)
        writes.acceptReadback(current, fresh.copy(owner = "other"))
        writes.acceptReadback(current, fresh.copy(blocked = "blocked"))
        writes.acceptReadback(current, fresh.copy(state = dayJson.encodeToString(shown.state.copy(date = tomorrow))))
        assertNotNull(writes.checkFor(shown, dinner))
        var submitted = 0
        writes.request(shown, dinner, "另一操作") { submitted++ }
        assertEquals(0, submitted)
        writes.acceptReadback(current, fresh)
        assertNotNull(writes.checkFor(shown, dinner))
        shown = shown.copy(cache = fresh)
        assertNull(writes.checkFor(shown, dinner))
        writes.request(shown, dinner, "又一次失联") { submitted++; throw java.io.IOException() }
        writes.acceptReadback(current, fresh)
        assertNotNull(writes.checkFor(shown, dinner))
        assertEquals(1, submitted)
    }

    @Test fun incompatibleEarlierCompletionNeedsExplicitEndAndRetainsOriginalUntilVerified() = runBlocking {
        val slot = dinner.copy(activityState = "started")
        val before = day.copy(state = state.copy(calendar = calendar.copy(pilot = true, assignments = listOf(slot))))
        val cleared = mutableListOf<String>()
        val writes = DayWrites { _, ended -> cleared += ended.id }
        val event = DayEvent(today, decision = before.state.decision, recoveryAssignmentId = slot.id)
        writes.failedCompletions[before.identity + slot.id] = event
        var sent = 0
        writes.request(before, slot, "不应覆盖可重试原件", event) { sent++ }
        val after = before.copy(state = before.state.copy(decision = "按非训练日过", blocked = true, allowedRelax = listOf("stretch")))
        assertFalse(writes.canRetry(after, slot, event))
        writes.request(after, slot, "普通操作") { sent++ }
        writes.request(after, slot, "旧事件", event.copy()) { sent++ }
        assertEquals(0, sent)
        writes.request(after, slot, "结束未确认", event) { sent++; throw java.io.IOException() }
        assertSame(event, writes.failedFor(after, slot))
        assertTrue(cleared.isEmpty())
        assertNotNull(writes.checkFor(after, slot))
        writes.acceptReadback(writes.awaitingReadback(), cache.copy(state = dayJson.encodeToString(after.state)))
        writes.request(after, slot, "主动结束", event) { sent++ }
        assertNull(writes.failedFor(after, slot))
        assertEquals(listOf(event.id), cleared)
        assertEquals(2, sent)
        assertEquals("按非训练日过", after.state.decision)
    }
    private val start = Start("opened", "record", "batch", "", false, 1, 1)
    private val env = DeliveryEnvelopeDto(course = CourseDto(id = "lesson", source = CourseSourceDto(day = "A")),
        checks = listOf(PreSessionCheckDto(kind = "readiness")))
    private val row = CachedCourseEntity("record","p","lesson","样例",1,1,"A",false,"hash",dayJson.encodeToString(env),
        null,"active",null,"t",batchId = "batch")
    private fun exercise(body: suspend DayRules.() -> Unit) = runBlocking {
        QuickJsTimelineProvider({ File("src/main/assets/player-runtime.js").readText() }).use { DayRules(it).body() }
    }
    private fun pending(e: DayEvent) = PendingDay(e.id, "p", "owner", e.wire().toString(), 0, true)

    @Test fun originalDayNoticeIsNotReusableOfflineAfterReschedulingOrByAnotherLogin() {
        val notice = ScheduleNotice("p", "owner", today, true)
        val empty = day.copy(state = state.copy(calendar = calendar.copy(assignments = emptyList())))
        assertTrue(empty.showScheduleNotice(notice, false))
        val locked = notice.copy(expired = false, locked = true)
        assertTrue(empty.showScheduleNotice(locked, false))
        assertFalse(empty.showScheduleNotice(locked, true))
        assertFalse(empty.showScheduleNotice(locked.copy(date = tomorrow), false))
        assertFalse(empty.showScheduleNotice(locked.copy(owner = "other"), false))
        assertFalse(empty.showScheduleNotice(locked.copy(expired = true), false))
        assertFalse(empty.showScheduleNotice(notice, true))
        assertFalse(empty.showScheduleNotice(notice.copy(owner = "old"), false))
        assertFalse(empty.showScheduleNotice(notice.copy(profileId = "other"), false))
        assertFalse(empty.showScheduleNotice(notice.copy(date = tomorrow), false))
        assertFalse(empty.showScheduleNotice(null, false))
        assertFalse(day.showScheduleNotice(notice, false))
        assertFalse(empty.copy(state = empty.state.copy(blocked = true)).showScheduleNotice(notice, false))
        assertFalse(empty.copy(state = empty.state.copy(pendingIds = listOf("later"))).showScheduleNotice(notice, false))
    }

    @Test fun pickupRequiresVerifiedOriginalPartsForThePublishedBatchAndDate() {
        val envelope = env.copy(templateHash = "current")
        val row = this.row.copy(envelopeJson = dayJson.encodeToString(envelope))
        val plan = calendar.copy(assignments = listOf(course.copy(start = "11:00", end = "12:00", batchId = row.batchId)),
            templateHash = envelope.templateHash, expectedRows = listOf(row.courseRecordId))
        val arrived = day.copy(state = state.copy(calendar = plan))
        val receipt = checkNotNull(arrived.pickupNotice(listOf(row)))
        assertTrue(receipt.complete && "开练前还要核对" in receipt.text)
        for (stale in listOf(row.copy(status = "invalidated"), row.copy(batchId = "old"), row.copy(parts = 2),
            row.copy(profileId = "other"), row.copy(envelopeJson = "{}"), row.copy(courseRecordId = "old"),
            row.copy(envelopeJson = dayJson.encodeToString(envelope.copy(templateHash = "other"))))) {
            assertNull(arrived.pickupNotice(listOf(stale)))
        }
        fun part(n: Int, id: String) = row.copy(courseRecordId = id, part = n, parts = 2,
            envelopeJson = dayJson.encodeToString(envelope.copy(course = env.course.copy(
                coaching = CoachingDto(training = true, part = PartDto(n, 2))))))
        val first = part(1, "record")
        val second = part(2, "second")
        val split = arrived.copy(state = arrived.state.copy(calendar = plan.copy(expectedRows = listOf("record", "second"))))
        assertNull(split.pickupNotice(listOf(first, second.copy(batchId = "old"))))
        assertNull(split.pickupNotice(listOf(first, second.copy(envelopeJson = first.envelopeJson))))
        for (only in listOf(first, second)) {
            val missing = checkNotNull(split.pickupNotice(listOf(only)))
            assertFalse(missing.complete)
            assertTrue("还缺第 ${3 - only.part} 部分" in missing.text && today in missing.text && "刷新" in missing.text)
        }
        val full = checkNotNull(split.pickupNotice(listOf(second, first)))
        assertTrue(full.complete && "已取齐 2 部分" in full.text)
        assertNull(arrived.copy(state = arrived.state.copy(date = tomorrow)).pickupNotice(listOf(row)))
    }

    @Test fun returnReceiptNeedsTheActualHalfSnapshotAndDoesNotDecideWhetherToStart() {
        val plan = calendar.copy(templateHash = "hash", expectedRows = listOf(row.courseRecordId),
            weekStart = today, assignments = listOf(course.copy(half = true)))
        val current = state.copy(calendar = plan, halfReminder = true)
        val full = env.copy(templateHash = plan.templateHash)
        val half = row.copy(half = true, envelopeJson = dayJson.encodeToString(full.copy(
            course = full.course.copy(source = full.course.source.copy(half = true)))))
        val view = day.copy(state = current, queued = 1)
        val text = checkNotNull(view.pickupNotice(listOf(half))).text
        assertTrue("核对今天状态" in text && "已完成" !in text && "已同步" !in text)
        assertNull(view.pickupNotice(listOf(half.copy(envelopeJson = dayJson.encodeToString(full)))))
        assertNull(view.pickupNotice(listOf(half.copy(half = false))))
        for (s in listOf(current.copy(starts = listOf(start.copy(half = true))), current.copy(blocked = true),
            current.copy(recheckOn = today), current.copy(pendingIds = listOf("report")),
            current.copy(calendar = plan.copy(pendingChange = true)), current.copy(calendar = plan.copy(paused = true)),
            current.copy(calendar = plan.copy(assignments = listOf(course.copy(half = true, completed = true)))))) {
            assertNull(view.copy(state = s).pickupNotice(listOf(half)))
        }
    }

    @Test fun undatedBatchWaitsForTrainingWeekEvenWithOldRows() {
        val unassigned = PlanCalendar(false, false, emptyList(), expectedRows = listOf(row.courseRecordId))
        val early = day.copy(state = state.copy(calendar = unassigned.copy(weekStart = tomorrow)))
        assertFalse(early.permitsCourse(row))
        assertFalse(early.state.cannotRelax)
        assertThrows(IllegalStateException::class.java) {
            early.verifyPhase(early.guideEvent(row, "warmup"), listOf(row))
        }
        assertFalse(early.state.copy(starts = listOf(start)).active(start.id, row.courseRecordId))
        assertTrue(early.copy(state = early.state.copy(date = tomorrow)).permitsCourse(row))
        assertFalse(day.copy(state = state.copy(calendar = unassigned)).permitsCourse(row))
        assertFalse(state.copy(calendar = unassigned, starts = listOf(start)).active(start.id, row.courseRecordId))
        assertFalse(state.copy(calendar = unassigned.copy(weekStart = today, awaitingStart = true)).allowsBatch("batch"))
        assertTrue(unassigned.emptyMessage(today, true, false).contains("联网"))
        assertThrows(IllegalArgumentException::class.java) {
            unassigned.copy(weekStart = tomorrow, weekEnd = tomorrow).checkSupported()
        }
    }

    @Test fun currentWeekAndCalendarWindowAreDifferent() {
        val sat = PlanCalendar(false, false, emptyList(), pilot = true, canManage = true,
            hintDate = today, weekStart = tomorrow, through = tomorrow)
        fun PlanCalendar.message(date: String = today) = emptyMessage(date, false, false)
        assertTrue(sat.message().contains("本周 → $tomorrow"))
        assertFalse(sat.message().contains("本周 → $today"))
        assertFalse(sat.copy(canManage = false).message().contains("网页"))
        assertFalse(sat.emptyMessage(today, true, false).contains("提前安排"))
        assertTrue(sat.copy(awaitingStart = true).message().contains("已提前发布"))
        assertTrue(sat.copy(awaitingStart = true).message(tomorrow).contains("取回课程"))
        val sun = sat.copy(hintDate = tomorrow, weekStart = "2026-12-21", through = "2026-12-27", nextStart = "2026-12-21")
        assertTrue(sun.message(tomorrow).contains("下周预排 → 2026-12-21"))
        assertTrue(sun.copy(nextStart = null, through = tomorrow).message(tomorrow).contains("开放时间"))
        assertTrue(sat.copy(managed = true, assignments = listOf(next)).message().contains("查看后续安排"))
        assertTrue(sat.copy(weekStart = "2026-12-12", weekEnd = "2026-12-18").message().contains("已于"))
    }

    @Test fun afterReturningToEndedWeekRefreshIsNotARepeatedNextStep() {
        val ended = calendar.copy(weekStart = "2026-12-12", weekEnd = "2026-12-18", hintDate = today,
            assignments = emptyList(), canManage = true, pilot = true)
        val current = ended.emptyMessage(today, false, false)
        assertTrue(current.contains("已于") && current.contains("评估复盘") && current.contains("下一段的条件"))
        assertFalse(current.contains("刷新"))
        assertTrue(ended.emptyMessage(today, true, false).contains("若还没同步"))
        assertTrue(ended.copy(canManage = false).emptyMessage(today, false, false).contains("有管理权限的人"))
    }

    @Test fun anEmptyListIsNotEvidenceOfRestOrOfAnUnpublishedDraft() {
        val online = calendar.copy(pilot = true, canManage = true, hintDate = today, todayHint = "draft", assignments = emptyList())
        assertTrue(online.emptyMessage(today, false, false).contains("草稿"))
        for (message in listOf(online.emptyMessage(today, true, false),
            online.emptyMessage(today, false, true), online.emptyMessage(tomorrow, false, false),
            online.copy(pendingChange = true).emptyMessage(today, false, false),
            online.copy(canManage = false).emptyMessage(today, false, false))) {
            assertFalse(message, message.contains("草稿") || message.contains("休息") || message.contains("还没排课"))
        }
        assertTrue(online.copy(todayHint = "rest").emptyMessage(today, false, false).contains("计划休息"))
        assertTrue(online.copy(todayHint = null).emptyMessage(today, false, false).contains("还没排课"))
        assertTrue(online.copy(todayHint = "expired").emptyMessage(today, false, false).contains("重新发布"))
        val locked = online.copy(todayHint = "locked")
        assertTrue(locked.emptyMessage(today, false, false).contains("已锁定，不能重发"))
        assertFalse(locked.emptyMessage(today, true, false).contains("已锁定"))
        assertFalse(locked.emptyMessage(today, false, true).contains("已锁定"))
    }

    @Test fun malformedTimeNeverOffersOrTruncatesAnActivity() {
        for (bad in listOf(lunch.copy(start = ""), lunch.copy(start = "10:77"), lunch.copy(end = lunch.start))) {
            val view = day.copy(state = state.copy(calendar = calendar.copy(pilot = true, assignments = listOf(bad))))
            assertNull(view.recoveryLesson(bad.id))
            assertFalse(view.needsMoreTime(bad))
            assertTrue(view.state.focusableSlots().isEmpty())
        }
    }

    @Test fun onlyEligibleTimesCanBeFocusedAndCompletedOrSkippedSlotsStaySeparate() {
        val plan = calendar.copy(pilot = true)
        val base = state.copy(calendar = plan)
        assertEquals(setOf(lunch, dinner, course), base.focusableSlots().toSet())
        assertEquals(listOf(course), base.copy(calendar = plan.copy(assignments =
            listOf(lunch.copy(completed = true), dinner.copy(activityState = "skipped"), course))).focusableSlots())
        for (stopped in listOf(base.copy(conflict = true), base.copy(pendingIds = listOf("pending")),
            base.copy(calendar = plan.copy(pendingChange = true)), base.copy(starts = listOf(start), closedStartIds = listOf(start.id)))) {
            assertTrue(stopped.focusableSlots().isEmpty())
        }
        val closed = base.copy(starts = listOf(start), completedStartIds = listOf(start.id), closedStartIds = listOf(start.id))
        assertEquals(setOf(lunch, dinner), closed.focusableSlots().toSet())
        assertTrue(closed.copy(decision = "精简版").focusableSlots().isEmpty())
    }

    @Test fun existingVersionUsesTheActualDayAndCannotOverrideSafetyOrNewAnswers() {
        val v = day.copy(spec = spec.copy(variants = listOf(Variant("short", "精简版", day = "A"))),
            state = state.copy(decision = "精简版", allowedVariants = listOf("short")))
        val normal = Decision("照常", Symptoms(), variants = listOf(""), relax = emptyList(), notices = emptyList(), optionalRest = false)
        assertEquals(listOf("short"), v.continuingDecision(normal, emptySet(), "A").variants)
        assertEquals(emptyList<String>(), v.continuingDecision(normal, emptySet(), "B").variants)
        assertSame(normal, v.continuingDecision(normal, setOf("time"), "A"))
        val stop = normal.copy(decision = "今天不练", variants = emptyList())
        assertSame(stop, v.continuingDecision(stop, emptySet(), "A"))
        for (locked in listOf(v.state.copy(blocked = true), v.state.copy(recoveries = listOf(Recovery("before", today, "adult"))),
            v.state.copy(pendingIds = listOf("old")))) {
            assertSame(normal, v.copy(state = locked).continuingDecision(normal, emptySet(), "A"))
        }
    }

    @Test fun oldAdultGuidesCannotPromiseASundayMoveOrHideMissingKneelingFallback() {
        val old = spec.copy(moveDay = "晚归，这一练挪到周日（本来空着的那天）")
        val warning = old.moveDayGuide("样例")
        assertFalse("挪到周日" in warning)
        assertTrue("前后两练" in warning && "跨周" in warning && "跳过" in warning && "联网刷新" in warning)
        val step = StretchStep("猫牛式", "四足跪姿")
        val message = old.warmupText(step)
        assertTrue(message.startsWith("跪姿不适先停止") && "联网刷新" in message && step.text in message)
        assertEquals(step.text, old.copy(age = "a13").warmupText(step))
    }

    @Test fun allBundledProductsUseTheirOwnStepsAndIndependentOptions() {
        val products = dayJson.parseToJsonElement(File("../../../contracts/fixtures/data/rules.json").readText())
            .jsonObject.getValue("readiness").jsonObject.getValue("byProduct").jsonObject
        assertEquals(16, products.size)
        for ((name, raw) in products) {
            val rules = dayJson.decodeFromJsonElement(Readiness.serializer(),raw).copy(version = 1)
            rules.checkSupported()
            val policy = checkNotNull(rules.schedule) { name }
            assertTrue(name, policy.source.isNotBlank())
            assertEquals(name, policy.onTrainingDays.toSet(), policy.trainingOptions.map { it.id }.toSet())
            assertTrue(name, policy.recoveries.all { id -> rules.relax.count { it.id == id } == 1 })
            assertTrue(name, rules.warmups.isNotEmpty())
            for (sequence in rules.warmups.values + rules.stretches.values) {
                assertTrue(name, sequence.ordered().isNotEmpty())
                assertTrue(name, sequence.durationHint().isNotBlank())
            }
            val sample = day.copy(spec = rules)
            if (rules.age in listOf("a18","a40")) {
                assertEquals(name, originalGuide(name, rules.moveDay), rules.moveDayGuide(name))
                val catCow = rules.warmups.values.flatMap { it.ordered() }.filter { it.step.name == "猫牛式" }
                assertTrue(name, catCow.isNotEmpty())
                for (position in catCow) {
                    val text = position.step.text
                    assertEquals(name, text, rules.warmupText(position.step))
                    assertTrue(name, "垫子" in text && "跪着膝盖还是疼" in text && "站姿版" in text && "长凳或桌沿" in text)
                }
                assertEquals(name, 900, sample.recoveryLesson(lunch.id)?.seconds)
                assertEquals(name, 900, sample.recoveryLesson(dinner.id)?.seconds)
                assertNull(name, sample.scheduledOption(dinner.copy(relaxId = "stretch")))
            } else {
                assertNull(name, sample.recoveryLesson(lunch.id))
                assertNull(name, sample.recoveryLesson(dinner.id))
            }
        }
    }

    @Test fun sortedSameDayTimelineWithDistinctMealsAndOneFormal() {
        calendar.checkSupported()
        assertEquals(listOf(course, lunch, dinner), state.appointments)
        val more = calendar.copy(assignments = calendar.assignments + lunch.copy(id = "duplicate", start = "14:00", end = "14:15"))
        assertThrows(IllegalArgumentException::class.java) { more.checkSupported() }
        for (bad in listOf(course.copy(start = "09:00"), dinner.copy(end = "00:30"), lunch.copy(start = "07:25"),
            course.copy(batchId = "future"), next.copy(date = today), next.copy(batchId = null))) {
            assertTrue(runCatching { calendar.copy(assignments = calendar.assignments.filter { it.id != bad.id } + bad).checkSupported() }.isFailure)
        }
        calendar.copy(assignments = listOf(course, lunch.copy(start = course.end))).checkSupported()
        assertFalse(day.copy(state = state.copy(calendar = calendar.copy(assignments = emptyList()))).permitsCourse(row))
        assertTrue(day.copy(state = state.copy(calendar = null)).permitsCourse(row))
    }

    @Test fun onlyTodaysExactBatchCanStartOrResume() = exercise {
        val answers = DayAnswers(day.identity, safetyChecked = true, warmup = { true })
        openEvent(day, row, env, answers)
        assertTrue(runCatching { openEvent(day, row, env, answers.copy(warmup = null)) }.isFailure)
        for (other in listOf(row.copy(batchId = "future"), row.copy(profileId = "other"), row.copy(status = "invalidated"),
            row.copy(day = "B"), row.copy(batchId = "reissued"))) {
            assertTrue(runCatching { openEvent(day, other, env, answers) }.isFailure)
        }
        val begun = state.copy(starts = listOf(start))
        assertTrue(day.copy(state = begun).canPlay(row, start.id))
        for (invalid in listOf(begun.copy(calendar = calendar.copy(paused = true, pauseId = "stop")),
            begun.copy(calendar = calendar.copy(assignments = listOf(course.copy(batchId = "new")))),
            begun.copy(date = tomorrow), begun.copy(conflict = true))) {
            assertFalse(day.copy(state = invalid).canPlay(row, start.id))
        }
        val later = view(cache, tomorrow, emptyList(), emptyList())
        assertFalse(later.permitsCourse(row))
        assertTrue(later.permitsCourse(row.copy(batchId = "future")))
    }

    @Test fun offlineWarmupAndRecoveryNeverProduceAStart() = exercise {
        val warmup = day.guideEvent(row, "warmup")
        val recovery = DayEvent(today, decision = "照常", recoveryAssignmentId = lunch.id)
        for (e in listOf(warmup, recovery)) {
            check(state,e)
            day.verifyPhase(e,listOf(row))
            assertTrue(e.wire().keys.none { it in setOf("relax", "relaxIds", "courseRecordId", "batchId", "part", "parts") })
        }
        val now = view(cache, today,listOf(pending(warmup),pending(recovery)), emptyList())
        assertEquals(setOf(lunch.id), now.pendingActivityIds)
        val other = pending(recovery).copy(owner = "other")
        val tomorrowOnly = pending(recovery.copy(date = tomorrow))
        assertTrue(view(cache, today, listOf(other, tomorrowOnly), emptyList()).pendingActivityIds.isEmpty())
        assertTrue(now.state.starts.isEmpty())
        assertTrue(now.state.done.isEmpty())
        assertNull(now.recoveryLesson(lunch.id))
        assertTrue(runCatching { now.verifyPhase(recovery,listOf(row)) }.isFailure)
        assertNotNull(now.recoveryLesson(dinner.id))
        assertTrue(now.permitsCourse(row))
        val stopped = view(cache, today, listOf(pending(warmup), pending(recovery),
            pending(DayEvent(today, Symptoms(chest = true), decision = "今天不练"))), emptyList())
        assertTrue(stopped.state.cannotStart)
        assertNull(stopped.recoveryLesson(dinner.id))
        assertTrue(stopped.state.medicalIds.isNotEmpty())
    }

    @Test fun scheduledRecoveryUsesDailyRulesAndDistinctTrainingDose() {
        assertEquals(900, day.recoveryLesson(dinner.id)?.seconds)
        assertTrue(day.permitsTimer("walk", dinner.id, 900))
        assertFalse(day.permitsTimer("walk", lunch.id, 900))
        assertFalse(day.permitsTimer("walk", dinner.id, 1200))
        assertFalse(day.permitsTimer("walk", null))
        val rest = day.copy(state = state.copy(calendar = calendar.copy(assignments = listOf(dinner))))
        assertEquals(1200, rest.recoveryLesson(dinner.id)?.seconds)
        val restricted = state.copy(decision = "按非训练日过", blocked = true, allowedRelax = listOf("walk"))
        assertEquals(1200, day.copy(state = restricted).recoveryLesson(dinner.id)?.seconds)
        assertNull(day.copy(state = restricted).recoveryLesson(lunch.id))
        val both = calendar.copy(assignments = calendar.assignments +
            dinner.copy(id = "other",relaxId = "mindful", start = "19:00", end = "19:15"))
        for (invalid in listOf(state.copy(calendar = both), state.copy(calendar = calendar.copy(paused = true)),
            state.copy(pendingIds = listOf("x")), state.copy(blocked = true), state.copy(decision = "精简版"),
            state.copy(starts = listOf(start)), state.copy(starts = listOf(start.copy(parts = 2)), completedStartIds = listOf(start.id)),
            state.copy(medicalIds = listOf("x")), state.copy(conflict = true), restricted.copy(allowedRelax = null),
            state.copy(recoveries = listOf(Recovery("x", today, "adult"))))) {
            assertNull(day.copy(state = invalid).recoveryLesson(dinner.id))
        }
        val after = day.copy(state = state.copy(starts = listOf(start), completedStartIds = listOf(start.id)))
        assertNotNull(after.recoveryLesson(dinner.id))
        assertNull(day.copy(spec = spec.copy(schedule = null)).recoveryLesson(dinner.id))
    }

    @Test fun lateReturnRechecksActualDurationAndKeepsTemporaryOptionsWithoutDoubleCounting() = exercise {
        val product = dayJson.parseToJsonElement(File("../../../contracts/fixtures/data/rules.json").readText())
            .jsonObject.getValue("readiness").jsonObject.getValue("byProduct").jsonObject.getValue("18-39岁-纯徒手版")
        // 与 DayLedger.today 一样保留完整题目规则给核心，不把只用于显示的 Kotlin 类型转写为原文。
        val raw = JsonObject(product.jsonObject + mapOf("version" to JsonPrimitive(1), "week" to JsonPrimitive(1))).toString()
        val decision = decide(raw, setOf("late"), "A")
        assertEquals("按非训练日过", decision.decision)
        assertEquals(setOf("walk","stretch"), decision.relax.toSet())
        val answered = DayEvent(today, decision = decision.decision, allowedRelax = decision.relax)
        val scheduled = cache.copy(spec = raw)
        val before = view(scheduled, today, emptyList(), emptyList())
        assertTrue(before.permitsTimer("walk", dinner.id, 900))
        val after = view(scheduled, today, listOf(pending(answered)), emptyList())
        assertEquals(1200, after.recoveryLesson(dinner.id)?.seconds)
        assertFalse(after.permitsTimer("walk", dinner.id, 900))
        assertTrue(after.permitsTimer("walk", dinner.id, 1200))
        assertFalse(after.permitsTemporary("walk"))
        assertTrue(after.permitsTemporary("stretch"))
        assertNull(after.recoveryLesson(lunch.id))
        assertFalse(after.permitsTemporary("mindful"))
        val done = DayEvent(today, decision = decision.decision, recoveryAssignmentId = dinner.id)
        after.verifyPhase(done, emptyList())
        val short = dinner.copy(end = "18:15")
        val later = dinner.copy(date = tomorrow, id = "later")
        val shortened = calendar.copy(assignments = listOf(course, short, next, later))
        val narrow = scheduled.copy(state = dayJson.encodeToString(state.copy(calendar = shortened)))
        val fallback = view(narrow, today, listOf(pending(answered)), emptyList())
        assertEquals(900, fallback.scheduledOption(later)?.seconds)
        assertTrue(fallback.needsMoreTime(short))
        assertEquals("原来留了 15 分钟，现在需要 20 分钟。", fallback.durationMismatch(short))
        assertNull(fallback.recoveryLesson(short.id))
        assertFalse(fallback.permitsTimer("walk", short.id, 900))
        assertFalse(fallback.permitsTimer("walk", short.id, 1200))
        assertFalse(fallback.permitsTimer("walk", null, 900))
        assertTrue(fallback.permitsTimer("walk", null, 1200))
        assertTrue(fallback.permitsTemporary("stretch"))
        val writes = DayWrites()
        assertTrue(writes.permitsTemporary(fallback, "walk"))
        writes.failedCompletions[fallback.identity + short.id] = done.copy(decision = "照常")
        assertFalse(writes.permitsTemporary(fallback, "walk"))
        assertTrue(writes.permitsTemporary(fallback, "stretch"))
        writes.failedCompletions.clear()
        writes.request(fallback, short, "操作待核") {
            assertFalse(writes.permitsTemporary(fallback, "walk"))
            throw java.io.IOException()
        }
        assertFalse(writes.permitsTemporary(fallback, "walk"))
        assertTrue(writes.permitsTemporary(fallback, "stretch"))
        assertTrue(runCatching { fallback.verifyPhase(done, emptyList()) }.isFailure)
        val completed = view(narrow, today, listOf(pending(done.copy(decision = "照常")),pending(answered)), emptyList())
        assertFalse(completed.permitsTemporary("walk"))
        val stopped = view(narrow, today, listOf(pending(answered),
            pending(DayEvent(today,Symptoms(dizzy = true),decision = "今天不练"))), emptyList())
        assertFalse(stopped.permitsTemporary("walk"))
        assertFalse(stopped.permitsTemporary("stretch"))
    }

    @Test fun pauseNeedsProofAcrossRestoresAndAnOldTicketCannotAutoResume() {
        val stopped = state.copy(calendar = calendar.copy(paused = true, pauseId = "stop"))
        assertFalse(coversAfterRestore(state, stopped))
        assertFalse(coversAfterRestore(state.copy(calendar = null), state))
        assertFalse(coversAfterRestore(state.copy(date = tomorrow), stopped))
        val back = state.copy(calendar = calendar.copy(assignments = emptyList(), resumedPauseIds = listOf("stop")))
        assertTrue(coversAfterRestore(back, stopped))
        assertFalse(day.copy(state = back).permitsCourse(row))
    }

    @Test fun exactVariantPerPartOnlyAndManualInstructionsOnce() {
        val first = row.copy(parts = 2)
        val second = first.copy(part = 2)
        assertEquals("跳跃", spec.preparation(first, emptyList()).manualBefore)
        assertNull(spec.preparation(first.copy(variant = "pe"), emptyList()).manualBefore)
        assertNull(spec.preparation(second, emptyList()).manualBefore)
        assertNull(spec.manualAfter(first))
        assertEquals("平衡", spec.manualAfter(second))
        assertEquals(mapOf(1 to "第一项"), spec.specificPrompts(row, listOf("push", "squat")))
        val gym = spec.copy(venue = "gym")
        assertEquals(mapOf(0 to "第一项"), gym.specificPrompts(first, listOf("squat", "split-squat")))
        assertEquals(emptyMap<Int,String>(), gym.specificPrompts(second, listOf("squat")))
        for (item in listOf(row.copy(variant = "minimum-push"), row.copy(variant = "low-bar"),
            row.copy(day = "B+C"), second.copy(day = "D"), row.copy(day = "D", variant = "short"))) {
            assertFalse(spec.guided(item))
            assertNull(spec.preparation(item, listOf("squat")).sequence)
        }
        assertEquals("计时 10 秒 · 手动 1 项", guide.durationHint())
    }

    @Test fun receiptMustFetchMissingRowsAndCurrentWeekAfterReissue() {
        val initial = calendar.copy(assignments = listOf(course, lunch))
        val next = initial.copy(assignments = listOf(course.copy(id = "new", batchId = "new-batch"), dinner))
        val ack = next.withReceipt(initial, listOf("base", "alternative"), fresh = false)
        assertTrue(ack.awaitingWeek)
        assertTrue(state.copy(calendar = ack).cannotStart)
        assertTrue(ack.missingRows(listOf(row)))
        val base = row.copy(courseRecordId = "base", batchId = "new-batch")
        val alternative = base.copy(courseRecordId = "alternative", variant = "short")
        assertTrue(ack.missingRows(listOf(base)))
        assertTrue(ack.missingRows(listOf(base, alternative.copy(status = "invalidated"))))
        assertFalse(ack.missingRows(listOf(base, alternative)))
        assertTrue(ack.missingRows(listOf(base, alternative.copy(batchId = "previous", variant = ""))))
        assertTrue(ack.missingRows(listOf(base, alternative.copy(half = true))))
        assertTrue(ack.missingRows(listOf(base.copy(half = true), alternative)))
        assertFalse(ack.copy(assignments = next.assignments.map { it.copy(half = it.kind == "formal") })
            .missingRows(listOf(base.copy(half = true), alternative.copy(half = true))))
        val fresh = next.withReceipt(ack, listOf("base"), fresh = true)
        assertFalse(fresh.awaitingWeek)
        assertFalse(fresh.missingRows(listOf(base)))
        assertTrue(fresh.missingRows(listOf(base.copy(parts = 2))))
        assertFalse(fresh.copy(assignments = emptyList(), paused = true).missingRows(emptyList()))
        assertFalse(initial.copy(assignments = listOf(course, lunch.copy(completed = true)))
            .withReceipt(initial, listOf("row"), fresh = false).awaitingWeek)
    }

    @Test fun halfCourseNeverReintroducesFullDoseManualSegments() {
        val products = dayJson.parseToJsonElement(File("../../../contracts/fixtures/data/rules.json").readText())
            .jsonObject.getValue("readiness").jsonObject.getValue("byProduct").jsonObject
        for ((name, raw) in products) {
            val rules = dayJson.decodeFromJsonElement(Readiness.serializer(), raw)
            val half = row.copy(half = true)
            when {
                rules.venue == "gym" -> for (letter in "ABCD") assertNull(name, rules.manualAfter(half.copy(day = letter.toString())))
                rules.age == "a65" -> {
                    assertNull(name, rules.manualAfter(half))
                    assertNotNull(name, rules.manualAfter(row))
                }
                rules.age == "a13" -> assertNull(name, rules.preparation(half, emptyList()).manualBefore)
                else -> {
                    val d = half.copy(day = "D")
                    assertNull(name, rules.preparation(d, emptyList()).manualBefore)
                    assertNull(name, rules.preparation(d, emptyList()).sequence)
                }
            }
        }
    }

    @Test fun manualDoseComesOnlyFromThisPublishedPart() {
        val teen = spec.copy(age = "a13")
        val jump = listOf("跳跃组" to "本次 1 组。第 1 周只练落地定住")
        val alternate = listOf("快速高抬膝踏步" to "本次 2 组，每组 20 秒")
        val half = row.copy(half = true)
        for (items in listOf(jump, alternate)) {
            val (name, dose) = items.single()
            val text = teen.preparation(half, emptyList(), items).manualBefore!!
            assertTrue(name in text && dose in text)
            assertNull(teen.preparation(row.copy(variant = "pe"), emptyList(), items).manualBefore)
            assertNull(teen.preparation(half.copy(part = 2, parts = 2), emptyList(), items).manualBefore)
        }
        val gym = spec.copy(venue = "gym")
        val aerobic = listOf("坡度快走或椭圆机" to "本部分播放结束后 · 按本周核定安排做有氧")
        for (variant in listOf("swap-flat", "swap-cable")) {
            val swap = row.copy(day = if (variant == "swap-flat") "B" else "C", variant = variant)
            assertFalse(gym.guided(swap))
            assertNull(gym.manualAfter(swap))
            assertTrue(gym.manualAfter(swap, aerobic)!!.contains(aerobic.first().second))
            assertNull(gym.manualAfter(swap.copy(parts = 2), aerobic))
        }
        assertNull(gym.manualAfter(half, aerobic))
    }

    @Test fun completedStretchDoesNotMarkAnotherPartOrOpenAgainOffline() = exercise {
        val begun = state.copy(starts = listOf(start))
        val completed = begun.copy(completedStartIds = listOf(start.id), closedStartIds = listOf(start.id))
        val after = day.copy(state = completed)
        val event = after.guideEvent(row,"stretch")
        check(completed,event)
        after.verifyPhase(event, listOf(row))
        assertTrue(runCatching { day.copy(state = begun).verifyPhase(event, listOf(row)) }.isFailure)
        assertEquals(guide, after.afterPractice(listOf(row)))
        val later = view(cache.copy(state = dayJson.encodeToString(completed)),today,listOf(pending(event)),emptyList())
        assertEquals(setOf(row.courseRecordId), later.pendingStretchCourseIds)
        assertNull(later.afterPractice(listOf(row)))
        assertEquals(completed.starts, later.state.starts)
        assertEquals(completed.completedStartIds, later.state.completedStartIds)

        // 同一部分已收件。仍待传的其他部分、同课热身和其他日期或身份的整理不能混入本次状态。
        val accepted = completed.copy(calendar = calendar.copy(stretched = listOf(row.courseRecordId)))
        val other = after.guideEvent(row.copy(courseRecordId = "other-part"), "stretch")
        val remaining = listOf(
            pending(other), pending(day.guideEvent(row, "warmup")),
            pending(event.copy(date = "2026-12-18")), pending(event).copy(owner = "other"),
            pending(event).copy(profileId = "other"),
        )
        val refreshed = view(cache.copy(state = dayJson.encodeToString(accepted)), today, remaining, emptyList())
        assertEquals(3, refreshed.queued)
        assertEquals(setOf("other-part"), refreshed.pendingStretchCourseIds)
        assertTrue(refreshed.pendingActivityIds.isEmpty())
        assertTrue(refreshed.unverifiedStretchCourseIds.isEmpty())
        assertEquals(listOf(row.courseRecordId, "other-part"), refreshed.state.calendar?.stretched)
        assertNull(refreshed.afterPractice(listOf(row)))
        assertEquals(completed.starts, refreshed.state.starts)
    }

    private val undated = PlanCalendar(false, false, emptyList(), weekStart = today)
    private val finished = state.copy(calendar = undated, starts = listOf(start),
        completedStartIds = listOf(start.id), closedStartIds = listOf(start.id))
    private fun snapshot(day: DayState) = cache.copy(state = dayJson.encodeToString(day))

    @Test fun priorStretchCannotClaimTodaysOfflineReuseOfAnUndatedCourse() = exercise {
        val priorStretch = day.guideEvent(row, "stretch")
        val earlier = pending(priorStretch)
        val opened = DayEvent(tomorrow, id = "offline-start", decision = "照常", courseRecordId = row.courseRecordId,
            batchId = row.batchId, variant = row.variant, half = false, part = 1, parts = 1)
        // 档案时区刚过午夜，UTC 日期仍在前一天。
        val practice = PendingSessionEntity("session", "p", row.courseRecordId, row.courseId, row.snapshotHash,
            "2026-12-19T16:01:00Z", """{"symptoms":{}}""", null, null, 0, 0, cache.owner, opened.id, true)
        val oldList = undated.copy(stretched = listOf(row.courseRecordId))
        for (base in listOf(
            finished.copy(calendar = oldList.copy(stretchedOn = today)),
            finished.copy(calendar = oldList),
            // 旧服务今天尚无这一课的开练，历史同号不能借用后来本地的开练。
            state.copy(date = tomorrow, calendar = oldList),
            state.copy(date = tomorrow, calendar = undated.copy(stretchedOn = tomorrow)),
        )) {
            val original = snapshot(base)
            val queue = listOf(earlier, pending(opened))
            val nextDay = view(original, tomorrow, queue, listOf(practice))
            assertTrue(nextDay.hasPriorPending)
            assertEquals(2, nextDay.queued)
            assertEquals(emptyList<String>(), nextDay.state.calendar?.stretched)
            assertTrue(nextDay.pendingStretchCourseIds.isEmpty() && nextDay.unverifiedStretchCourseIds.isEmpty())
            assertEquals(listOf(opened.id), nextDay.state.completedStartIds)
            assertEquals(guide, nextDay.afterPractice(listOf(row)))
            assertTrue(runCatching { nextDay.verifyPhase(priorStretch, listOf(row)) }.isFailure)
            val current = nextDay.guideEvent(row, "stretch")
            nextDay.verifyPhase(current, listOf(row))
            val saved = view(original, tomorrow, queue + pending(current), listOf(practice))
            assertEquals(setOf(row.courseRecordId), saved.pendingStretchCourseIds)
            assertEquals(listOf(row.courseRecordId), saved.state.calendar?.stretched)
            assertEquals(nextDay.state.starts, saved.state.starts)
            assertEquals(3, saved.queued)
            assertNull(saved.afterPractice(listOf(row)))
            assertEquals(original.state, saved.cache.state)
        }
    }

    @Test fun ambiguousStretchRequiresDatedEvidenceWithoutBlockingOtherRecords() = exercise {
        val same = undated.copy(stretched = listOf(row.courseRecordId))
        val stretch = day.guideEvent(row, "stretch")
        for (marker in listOf(null, "", "not-a-date", tomorrow)) {
            val base = snapshot(finished.copy(calendar = same.copy(stretchedOn = marker)))
            if (marker == null) assertFalse(base.state.contains("stretchedOn"))
            val held = view(base, today, emptyList(), emptyList())
            assertEquals(setOf(row.courseRecordId), held.unverifiedStretchCourseIds)
            assertEquals(emptyList<String>(), held.state.calendar?.stretched)
            assertFalse(held.state.cannotStart || held.state.cannotRelax || held.restoreReview)
            assertEquals(row, held.completedPart(listOf(row)))
            assertNull(held.afterPractice(listOf(row)))
            assertTrue(runCatching { held.verifyPhase(stretch, listOf(row)) }.isFailure)
            // 有明确的同日待传时只显示待传，不能清掉或重复记。
            val local = view(base, today, listOf(pending(stretch)), emptyList())
            assertTrue(local.unverifiedStretchCourseIds.isEmpty())
            assertEquals(setOf(row.courseRecordId), local.pendingStretchCourseIds)
            assertEquals(listOf(row.courseRecordId), local.state.calendar?.stretched)
            assertNull(local.afterPractice(listOf(row)))
        }
        for (recorded in listOf(true, false)) {
            val dated = undated.copy(stretchedOn = today, stretched = if (recorded) same.stretched else emptyList())
            val received = dated.withReceipt(same, listOf(row.courseRecordId), fresh = false)
            val refreshed = view(snapshot(finished.copy(calendar = received)), today, emptyList(), emptyList())
            assertTrue(refreshed.unverifiedStretchCourseIds.isEmpty())
            assertEquals(dated.stretched, refreshed.state.calendar?.stretched)
            assertEquals(!recorded, refreshed.afterPractice(listOf(row)) != null)
            assertEquals(!recorded, runCatching { refreshed.verifyPhase(stretch, listOf(row)) }.isSuccess)
        }
    }

    @Test fun datedStretchNeedsItsOwnStartAndDoesNotRequireTheSummaryToArriveFirst() = exercise {
        val confirmed = undated.copy(stretched = listOf(row.courseRecordId), stretchedOn = today)
        val opened = state.copy(starts = listOf(start), calendar = confirmed)
        val accepted = view(snapshot(opened), today, emptyList(), emptyList())
        assertEquals(confirmed.stretched, accepted.state.calendar?.stretched)
        assertTrue(accepted.unverifiedStretchCourseIds.isEmpty())
        assertTrue(accepted.state.completedStartIds.isEmpty())
        val missing = view(snapshot(state.copy(calendar = confirmed)), today, emptyList(), emptyList())
        assertEquals(emptyList<String>(), missing.state.calendar?.stretched)
        assertEquals(setOf(row.courseRecordId), missing.unverifiedStretchCourseIds)
        val legacy = view(snapshot(finished.copy(calendar = null)), today, emptyList(), emptyList())
        assertNull(legacy.state.calendar)
        assertEquals(guide, legacy.afterPractice(listOf(row)))

        // 恢复备份仍按原有待核依据判断，已核实整理不能解除跨日的就医义务。
        val guard = state.copy(calendar = undated, date = "2026-12-18", medicalIds = listOf("prior"))
        val restored = view(snapshot(opened).copy(restoreGuard = dayJson.encodeToString(listOf(guard))),
            today, emptyList(), emptyList())
        assertTrue(restored.restoreReview && restored.state.cannotRelax)
        assertEquals(confirmed.stretched, restored.state.calendar?.stretched)
    }

    @Test fun uncertainFirstPartDoesNotBlockTheSecondPartsOwnStretch() = exercise {
        val first = start.copy(parts = 2)
        val second = start.copy(id = "second", courseRecordId = "second-row", part = 2, parts = 2)
        val parts = listOf(row.copy(parts = 2), row.copy(parts = 2, part = 2, courseRecordId = second.courseRecordId))
        val old = undated.copy(stretched = listOf(first.courseRecordId))
        val complete = finished.copy(calendar = old, starts = listOf(first, second),
            completedStartIds = listOf(first.id, second.id), closedStartIds = listOf(first.id, second.id))
        val v = view(snapshot(complete), today, emptyList(), emptyList())
        assertEquals(setOf(first.courseRecordId), v.unverifiedStretchCourseIds)
        assertEquals(parts.last(), v.completedPart(parts))
        assertEquals(guide, v.afterPractice(parts))
        v.verifyPhase(v.guideEvent(parts.last(), "stretch"), parts)
        val wrongBatch = calendar.copy(stretched = old.stretched, assignments = listOf(course.copy(batchId = "other")))
        val mismatch = view(snapshot(complete.copy(calendar = wrongBatch)), today, emptyList(), emptyList())
        assertEquals(setOf(first.courseRecordId), mismatch.unverifiedStretchCourseIds)
        assertEquals(emptyList<String>(), mismatch.state.calendar?.stretched)
    }

    @Test fun delayedWarmupCompletionAndPriorReceiptExpireOnLeave() {
        val gate = WarmupConfirmation()
        val late = gate.onSaved()
        gate.clear()
        late()
        assertFalse(gate.ready)
        gate.onSaved().invoke()
        val old = gate.capture()
        assertTrue(old())
        gate.clear()
        gate.onSaved().invoke()
        assertFalse(old())
        assertTrue(gate.capture()())
    }
}
