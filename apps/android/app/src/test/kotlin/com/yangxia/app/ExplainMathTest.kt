package com.yangxia.app

import com.yangxia.app.player.CuesDto
import com.yangxia.app.player.ExplainMath
import com.yangxia.app.player.ExplainMath.Window
import com.yangxia.app.player.ReminderDto
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.ui.screens.dayGroups
import com.yangxia.app.ui.screens.groupIncomplete
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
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

    private fun voice(state: String?, at: Double = 37.0, total: Int = 50, paused: Boolean = false) =
        ExplainMath.voice(state, at, total, paused, narrationOn = false, narrating = false)

    @Test
    fun breathingNeedsActualNarrationAndNeverPromisesShortCues() {
        val fallback = ExplainMath.Voice("请看呼吸要领，跟随节拍练习")
        assertEquals(fallback, ExplainMath.breathingVoice(paused = false, narrationOn = false, narrating = false))
        assertEquals(fallback, ExplainMath.breathingVoice(paused = false, narrationOn = false, narrating = true))
        assertEquals(fallback, ExplainMath.breathingVoice(paused = false, narrationOn = true, narrating = false))
        assertEquals(ExplainMath.Voice("正在念这段话", true), ExplainMath.breathingVoice(paused = false, narrationOn = true, narrating = true))
        assertEquals(ExplainMath.Voice("呼吸练习已暂停"), ExplainMath.breathingVoice(paused = true, narrationOn = true, narrating = true))
    }

    @Test
    fun recordedWindowsUseCourseTimeIncludingSilentTail() {
        val starts = listOf(0, 6, 18, 30, 35, 40, 43, 49, 50)
        val windows = listOf(
            Window.STANDARD, Window.OTHER_LEVELS, Window.HOW, Window.POINTS, Window.ERRORS,
            Window.FORCE, Window.REMINDER, Window.TAIL, Window.END,
        )
        assertEquals(listOf(0, 0, 1, 2, 3, 4, 4, 4, 4), windows.map { it.tab })
        for (state in listOf("playing", "paused", "finished", "text", "revoked", "waiting")) {
            starts.forEachIndexed { i, t ->
                if (i > 0) assertEquals("$state 在 $t 秒前", windows[i - 1], voice(state, t - 0.001).window)
                assertEquals("$state 在 $t 秒", windows[i], voice(state, t.toDouble()).window)
            }
        }
        assertEquals("正在播放离线讲解", voice("playing").text)
        assertTrue(voice("playing").speaking)
        assertEquals("正在播放结束提醒", voice("playing", 43.0).text)
        assertFalse(voice("playing", 49.0).speaking)
        assertFalse(voice("playing", 49.0).text.contains("播完"))
        assertEquals("讲解已播完", voice("finished", 49.0).text)
    }

    @Test
    fun interruptionKeepsWindowsWithoutClaimingPlayback() {
        assertEquals("讲解已暂停", voice("playing", paused = true).text)
        assertEquals("讲解已暂停", voice("paused").text)
        assertEquals("录音已撤回，本段看文字", voice("revoked", paused = true).text)
        assertEquals("已暂停，继续后先看文字", voice("waiting", paused = true).text)
        assertEquals("先看文字，等下一句完整讲解", voice("waiting", 6.0).text)
        assertEquals("本段看文字，时间照留", voice("text").text)
        for (state in listOf("waiting", "paused", "text", "revoked", "finished")) {
            assertFalse(ExplainMath.voice(state, 37.0, 50, paused = false, narrationOn = true, narrating = true).speaking)
        }
    }

    @Test
    fun waitingCannotPromiseAnotherSentenceAfterTheLastStart() {
        assertEquals("先看文字，等下一句完整讲解", voice("waiting", 42.999).text)
        for (at in listOf(43.0, 46.5, 49.0, 49.999, 50.0)) {
            val waiting = voice("waiting", at)
            assertEquals("本段看文字，时间照留", waiting.text)
            assertFalse(waiting.speaking)
            assertEquals(voice("text", at).window, waiting.window)
            assertEquals("已暂停，继续后先看文字", voice("waiting", at, paused = true).text)
            assertEquals("讲解已暂停", voice("paused", at).text)
        }
    }

    @Test
    fun otherSourcesKeepOriginalTimingEvenAtFiftySeconds() {
        for (state in listOf(null, "muted", "builtin", "system", "systemPaused", "systemDone", "systemText", "unknown")) {
            assertNull(state, voice(state).window)
        }
        for (total in listOf(37, 44, 52)) {
            assertNull(voice("playing", total = total).window)
            assertFalse(voice("playing", total = total).speaking)
        }
        assertEquals("本段看文字，时间照留", voice("systemText").text)
        assertEquals("语音已静音，本段看文字", voice("muted").text)
        assertEquals("已用内置语音，本段看文字", voice("builtin").text)
        assertTrue(voice("system").speaking)
        assertEquals("讲解已暂停", voice("systemPaused").text)
        assertEquals("要领念过了，时间照留", voice("systemDone").text)
        val idle = ExplainMath.voice(null, 37.0, 50, paused = false, narrationOn = true, narrating = false)
        assertFalse(idle.speaking)
        assertFalse(idle.text.contains("念过"))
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
    fun sameDayReissueAndVariantsNeverShareParts() {
        val a = course("a", "A", 1, 2).copy(batchId = "batch")
        val groups = dayGroups(listOf(a, a.copy(variant = "short"), a.copy(batchId = "new"), a.copy(profileId = "other")))
        assertEquals(4, groups.size)
        assertTrue(groups.all(::groupIncomplete))
    }

    @Test
    fun groupIncompleteWhenAPartIsMissing() {
        assertEquals(false, groupIncomplete(listOf(course("a1", "A", 1, 2), course("a2", "A", 2, 2))))
        assertEquals(true, groupIncomplete(listOf(course("a2", "A", 2, 2))))
        assertEquals(false, groupIncomplete(listOf(course("b", "B"))))
    }
}
