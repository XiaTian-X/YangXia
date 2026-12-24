package com.yangxia.app

import com.yangxia.app.day.*
import com.yangxia.app.player.*
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.notificationTitle
import com.yangxia.app.service.publicNotificationText
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.DayCache
import com.yangxia.app.storage.PendingSessionEntity
import com.yangxia.app.ui.practiceLabel
import com.yangxia.app.ui.receipt
import com.yangxia.app.data.SaveResult
import java.io.File
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test

class LessonNamesTest {
    private val home = "18-39岁-居家版"
    private val body = "40-64岁-纯徒手版"
    private val source = CourseSourceDto(product = home, plan = "yangxia.plans/1", phase = "起始",
        day = "A", segment = 1, type = "标准")
    private val legacy = CourseDto(id = "lesson", name = "18-39 居家 · 第 1 周 · A 日", source = source)
    private fun row(c: CourseDto): CachedCourseEntity {
        val envelope = DeliveryEnvelopeDto(profileId = "p", course = c, snapshotHash = "hash")
        return CachedCourseEntity("r", "p", c.id, c.name, 1, c.source.week, c.source.day!!, c.source.half == true,
            "hash", dayJson.encodeToString(envelope), null, "active", null, "test", batchId = "batch",
            part = c.coaching?.part?.n ?: 1, parts = c.coaching?.part?.of ?: 1, variant = c.source.variant.orEmpty())
    }

    @Test fun eightProductsUseTheExactOfflineCatalogIncludingOnlyApprovedMergedDays() {
        val contract = File("../../../contracts/lesson-catalog.json").readBytes()
        assertArrayEquals(contract, javaClass.getResourceAsStream("/lesson-catalog.json")!!.use { it.readBytes() })
        val catalog = dayJson.parseToJsonElement(contract.decodeToString()).jsonObject
        assertEquals(8, catalog.size)
        val titles = mapOf("A" to "腿臀训练", "B" to "胸肩与核心", "C" to "背部与手臂", "D" to "全身循环", "B+C" to "上肢推拉合练")
        for ((product, entries) in catalog) {
            val stable = product.endsWith("（稳定期）")
            assertEquals(if (stable) titles.keys - "B+C" else titles.keys, entries.jsonObject.keys)
            for ((key, title) in titles) {
                val s = source.copy(product = product, day = key, phase = if (stable) "稳定" else "起始",
                    type = if (key == "B+C") "减量" else "标准")
                val course = legacy.copy(source = s, age = if (product.startsWith("40-")) "a40" else "a18")
                val name = checkNotNull(course.lessonName())
                if (key == "B+C" && stable) assertEquals(UNKNOWN_LESSON, name.title)
                else {
                    assertEquals(title, name.title)
                    assertEquals(if (key == "D") "综合" else "力量", name.category)
                    assertEquals(name, course.copy(name = title).lessonName())
                    assertTrue(course.notificationTitle("已暂停").startsWith("已暂停 · $title · "))
                }
            }
        }
    }

    @Test fun noCrossProductGuessAndEditedNamesAreLeftIntact() {
        val old = "A 日和 C 日"
        assertEquals("历史原件 · 腿臀训练、背部与手臂\n$old", originalGuide(home, old))
        assertEquals("历史原件 · 上肢推拉合练\nB+C 日", originalGuide(home, "B+C 日"))
        assertEquals(old, originalGuide("13-17岁-纯徒手版", old))
        assertEquals("A 字支撑", originalGuide(home, "A 字支撑"))
        for (product in listOf("18-39岁-健身房版", "13-17岁-纯徒手版", "65岁以上-椅子辅助版", "$home ", "居家")) {
            val other = legacy.copy(source = source.copy(product = product))
            assertNull(other.lessonName())
            assertEquals("已暂停 · ${other.name}", other.notificationTitle("已暂停"))
        }
        assertNull(legacy.copy(edited = true).lessonName())
        assertNull(legacy.copy(source = source.copy(plan = null)).lessonName())
        for (s in listOf(source.copy(phase = "稳定"), source.copy(day = "X"), source.copy(type = "未知"),
            source.copy(day = "B+C"), source.copy(day = "B+C", type = null), source.copy(day = "C", type = "减量"),
            source.copy(variant = "new"), source.copy(variant = "short", half = true),
            source.copy(variant = "grip", day = "D"), source.copy(product = body, variant = "low-bar", day = "D"))) {
            assertEquals(UNKNOWN_LESSON, legacy.copy(source = s).lessonName()?.title)
        }
    }

    @Test fun lockScreenWithHiddenDetailsHasNoCourseOrProfileText() {
        assertEquals("样例 · 腿臀训练 · 力量", legacy.notificationTitle("样例"))
        assertEquals("专项热身 · 腿臀训练 · 力量", legacy.notificationTitle("专项热身", includeOriginal = false))
        assertEquals("跟练已暂停", WorkoutPhaseStatus.PAUSED.publicNotificationText())
        assertEquals("正在跟练", WorkoutPhaseStatus.PLAYING.publicNotificationText())
        assertEquals("正在准备结束", WorkoutPhaseStatus.COMPLETED.publicNotificationText())
    }

    @Test fun manualCardioRequiresTheCurrentListAndNeverFollowsFromTheNameAlone() {
        val d = legacy.copy(source = source.copy(day = "D"))
        fun item(name: String, at: JsonPrimitive? = JsonPrimitive(0), reason: String = "播放开始前 · 按本周安排核对") =
            buildJsonObject {
                put("name", name)
                put("reason", reason)
                if (at != null) put("at", at)
            }
        val bike = item("动感单车")
        val free = item("徒手有氧")
        val normal = DeliveryEnvelopeDto(course = d, follow = listOf(bike))
        assertTrue(normal.circuitNotice()!!.contains("先按本周安排另做单车有氧"))
        val outdoor = normal.copy(course = d.copy(source = d.source.copy(product = body)), follow = listOf(free))
        assertTrue(outdoor.circuitNotice()!!.contains("另做徒手有氧"))
        assertEquals(CHECK_FOLLOW, normal.circuitNotice(false))
        for (items in listOf(listOf(free), emptyList(), listOf(bike,bike), listOf(bike,free),
            listOf(item("动感单车", reason = "本部分播放结束后 · 按本周安排核对")))) {
            assertEquals(CHECK_FOLLOW, normal.copy(follow = items).circuitNotice())
        }
        val later = normal.copy(course = d.copy(coaching = CoachingDto(part = PartDto(2,2))))
        assertEquals(CHECK_FOLLOW, later.circuitNotice())
        assertEquals(CHECK_FOLLOW, normal.circuitNotice(row = row(d).copy(part = 2, parts = 2)))
        assertNull(later.copy(follow = emptyList()).circuitNotice())
        val half = d.copy(source = d.source.copy(half = true))
        val skip = "播放开始前 · 本次半量，先跳过"
        assertTrue(DeliveryEnvelopeDto(course = half, follow = listOf(item("动感单车", reason = skip)))
            .circuitNotice()!!.contains("跳过有氧"))
        assertEquals(CHECK_FOLLOW, normal.copy(course = half).circuitNotice())
        for (at in listOf(null, JsonPrimitive(1), JsonPrimitive(-1), JsonPrimitive("0"))) {
            val damaged = normal.copy(follow = listOf(item("动感单车", at), item("另做项目", JsonPrimitive(2))))
            assertEquals(CHECK_FOLLOW, damaged.circuitNotice())
            assertEquals("另做项目", damaged.displayFollowItems().single().first)
            assertEquals(CHECK_FOLLOW, normal.copy(course = half, follow = listOf(item("动感单车", at, skip))).circuitNotice())
        }
        val short = d.copy(source = d.source.copy(variant = "short"))
        assertNull(DeliveryEnvelopeDto(course = short).circuitNotice())
        assertEquals(CHECK_FOLLOW, DeliveryEnvelopeDto(course = short).circuitNotice(false))
        assertEquals("全身循环 · 综合 · 精简版", short.lessonName()?.label)
        assertTrue(row(short).hasFollowList())
        assertFalse(row(short).copy(envelopeJson = "{}").hasFollowList())
    }

    @Test fun actualMinimumOverridesMainTitleOnlyAfterThatVersionWasStarted() {
        val s = source.copy(variant = "minimum-push")
        val one = legacy.copy(id = "one", source = s, blocks = listOf(
            CourseBlockDto(items = listOf(CourseItemDto(exercise = "pushup", name = "斜板俯卧撑")))))
        assertEquals("斜板俯卧撑 · 力量 · 最低可行", one.lessonName()?.label)
        assertEquals(UNKNOWN_LESSON, one.copy(blocks = emptyList()).lessonName()?.title)
        val slot = Assignment("slot", "2026-11-02", "formal", "A", "batch")
        val day = DayView(DayCache("p","owner","UTC",0,0,1,"","",null),
            Readiness("a18","home", emptyList(), emptyList(), emptyList()),
            DayState(slot.date,"照常", Symptoms(), false, emptyList(),emptyList(),emptyList(),
                calendar = PlanCalendar(true,false,listOf(slot),pilot=true)), 0)
        val rows = listOf(row(one).copy(courseRecordId = "r2"), row(legacy))
        assertTrue(day.assignmentName(slot, rows).startsWith("腿臀训练"))
        val pending = day.copy(state = day.state.copy(decision = "最低可行",
            allowedVariants = listOf("minimum-push","minimum-squat")))
        assertEquals("最低可行 · 核对本次项目", pending.assignmentName(slot, rows))
        assertTrue(pending.assignmentName(slot.copy(date = "2026-11-03"), rows).startsWith("腿臀训练"))
        val began = day.copy(state = day.state.copy(starts = listOf(Start("id","r2","batch","minimum-push",false,1,1))))
        assertTrue(began.assignmentName(slot, rows).startsWith("斜板俯卧撑"))
        assertTrue(began.assignmentName(slot, rows.drop(1)).startsWith(UNKNOWN_LESSON))
        assertTrue(began.assignmentName(slot, rows.map { it.copy(profileId = "other") }).startsWith(UNKNOWN_LESSON))
    }

    @Test fun splitSlotShowsOnlyTotalWhenContinuingAfterSavedPart() {
        val slot = Assignment("slot", "2026-11-02", "formal", "A", "batch")
        val start = Start("first","r","batch","",false,1,2)
        val day = DayView(DayCache("p","owner","UTC",0,0,1,"","",null),
            Readiness("a18","home", emptyList(), emptyList(), emptyList()),
            DayState(slot.date, "照常", Symptoms(), false, emptyList(), emptyList(), listOf(start),
                calendar = PlanCalendar(true,false,listOf(slot),pilot=true),
                completedStartIds = listOf(start.id), closedStartIds = listOf(start.id)), 0)
        val rows = listOf(row(legacy.copy(coaching = CoachingDto(part = PartDto(1,2)))))
        val name = day.assignmentName(slot, rows)
        assertTrue(name.contains("腿臀训练"))
        assertTrue(name.contains("共 2 部分"))
        assertFalse(name.contains("第 1 部分"))
    }

    @Test fun historyUsesTheOriginalSnapshotWithoutRewritingOrExposingOtherSessions() {
        val part = legacy.copy(coaching = CoachingDto(training = true, part = PartDto(2,3)))
        val stored = row(part)
        val before = dayJson.encodeToString(part)
        val pending = PendingSessionEntity("id","p","r","lesson","hash","2026-11-02T01:00:00Z","私密备注",null,null,0,0)
        val expected = "腿臀训练 · 力量 · 培训期 · 第 2 部分，共 3 部分"
        assertEquals("2026-11-02 09:00 · $expected", pending.practiceLabel("Asia/Shanghai", listOf(stored)))
        assertEquals("2026-11-02 09:00", pending.copy(courseSnapshotHash = "other").practiceLabel("Asia/Shanghai",listOf(stored)))
        assertEquals(expected, stored.copy(status = "invalidated").historyLabel())
        assertTrue(stored.copy(snapshotHash = "other").historyLabel().startsWith(UNKNOWN_LESSON))
        val old = stored.copy(status = "invalidated", envelopeJson = "", courseName = "第 1 周 A 日 · 第 2 部分")
        assertTrue(old.historyLabel().startsWith(UNKNOWN_LESSON))
        assertTrue(old.copy(courseName = "腿臀训练").historyLabel().startsWith("腿臀训练"))
        assertEquals("腿臀训练 · 精简版 · 第 2 部分，共 3 部分",
            old.copy(courseName = "腿臀训练 · 精简版").historyLabel())
        val session = WorkoutSessionState(course = part)
        assertTrue(session.receipt(SaveResult.PENDING).contains(expected))
        assertFalse(session.receipt(SaveResult.WITHDRAWN).contains("腿臀训练"))
        assertEquals(before, dayJson.encodeToString(part))
        assertEquals(legacy.name, stored.courseName)
    }
}
