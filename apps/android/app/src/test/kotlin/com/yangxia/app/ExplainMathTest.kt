package com.yangxia.app

import com.yangxia.app.player.CuesDto
import com.yangxia.app.player.ExplainMath
import com.yangxia.app.player.ReminderDto
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.ui.screens.dayGroups
import com.yangxia.app.ui.screens.groupIncomplete
import com.yangxia.app.ui.screens.partsToday
import org.junit.Assert.assertEquals
import org.junit.Test

/** 阶段 9：讲解一屏照进度走到哪一项、呼吸节奏原文怎么分步；今天页把一天的几部分归在一起。 */
class ExplainMathTest {
    // 65 岁以上"坐站起"的要领卡（成品原文）
    private val sitToStand = CuesDto(
        how = "坐在 B 椅前半部分，双脚踩实、往回收一点，身体往前倾，双腿用力站直，再慢慢坐回去",
        points = "屁股先往后找椅子；坐下时没有\"咚\"的一声",
        errors = "往后一屁股坐下；膝盖往里扣",
        force = "双腿用力站起来、站直",
        breath = "吸气，身体往前倾（约 1 秒）→ 呼气，双腿用力站起来、站直（约 2 秒）→ 站直后照常换一口气 → 吸气，慢慢坐下（约 2–3 秒），屁股先往后找椅子。第 3 周起坐下时心里数\"一千零一、一千零二、一千零三\"，数完正好坐到椅子上（约 3 秒），数的时候气慢慢吸，别把气停住。",
    )

    @Test
    fun activeIndexFollowsCharShare() {
        val total = 61
        assertEquals("刚开始讲呼吸", 0, ExplainMath.activeIndex(sitToStand, emptyList(), 0.0, total))
        assertEquals("呼吸那一项字最多，前一半时间都在讲呼吸", 0, ExplainMath.activeIndex(sitToStand, emptyList(), 30.0, total))
        assertEquals("快讲完是发力", 4, ExplainMath.activeIndex(sitToStand, emptyList(), 60.9, total))
        // 单调往下走，五项都轮到
        val seen = (0..610).map { ExplainMath.activeIndex(sitToStand, emptyList(), it / 10.0, total) }
        assertEquals(seen.sorted(), seen)
        assertEquals(listOf(0, 1, 2, 3, 4), seen.distinct())
    }

    @Test
    fun startRemindersHoldFirstTab() {
        val r = listOf(ReminderDto(id = "dizzy", at = "start", text = "练的时候头晕就停下，坐下休息"))
        // 开头的提醒先念：刚开始那几秒仍显示第一项（呼吸）
        assertEquals(0, ExplainMath.activeIndex(sitToStand, r, 2.0, 66))
    }

    @Test
    fun breathStepsSplitOnArrowsAndKeepTrailingNote() {
        val (steps, note) = ExplainMath.breathSteps(sitToStand.breath!!)
        assertEquals(listOf("inhale", "exhale", "calm", "inhale"), steps.map { it.kind })
        assertEquals("吸气，慢慢坐下（约 2–3 秒），屁股先往后找椅子", steps.last().text)
        assertEquals(true, note.startsWith("第 3 周起坐下时"))
        val (one, none) = ExplainMath.breathSteps("发力时呼气，还原时吸气。")
        assertEquals(1, one.size)
        assertEquals("", none)
    }

    @Test
    fun bulletsSplitOnSemicolons() {
        assertEquals(listOf("屁股先往后找椅子", "坐下时没有\"咚\"的一声"), ExplainMath.bullets(sitToStand.points))
    }

    private fun course(id: String, day: String, part: Int = 1, parts: Int = 1, half: Boolean = false) = CachedCourseEntity(
        courseRecordId = id, profileId = "p", courseId = "c_$id", courseName = id, segment = 1, week = 3, day = day, half = half,
        snapshotHash = "", envelopeJson = "", precomputedPlanJson = null, status = "active", invalidatedReason = null, updatedAt = "",
        part = part, parts = parts,
    )

    @Test
    fun dayGroupsKeepPartsTogetherInOrder() {
        val g = dayGroups(listOf(course("a2", "A", 2, 2), course("b", "B"), course("a1", "A", 1, 2), course("ah", "A", half = true)))
        assertEquals(listOf(listOf("a1", "a2"), listOf("b"), listOf("ah")), g.map { x -> x.map { it.courseRecordId } })
    }

    @Test
    fun partsTodayReadsDoneAndStoppedForToday() {
        val p = partsToday(setOf("a1|2026-12-01", "a2|2026-12-01|stop", "b1|2026-11-30", "bad"), "2026-12-01")
        assertEquals(setOf("a1", "a2"), p.done)
        assertEquals(setOf("a2"), p.stopped)
        // 过了零点：昨天的不算
        assertEquals(setOf("b1"), partsToday(setOf("a1|2026-12-01", "b1|2026-11-30"), "2026-11-30").done)
    }

    @Test
    fun groupIncompleteWhenAPartIsMissing() {
        assertEquals(false, groupIncomplete(listOf(course("a1", "A", 1, 2), course("a2", "A", 2, 2))))
        assertEquals(true, groupIncomplete(listOf(course("a2", "A", 2, 2))))
        assertEquals(false, groupIncomplete(listOf(course("b", "B"))))
    }
}
