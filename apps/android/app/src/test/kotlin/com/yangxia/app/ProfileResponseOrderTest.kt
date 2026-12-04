package com.yangxia.app

import com.yangxia.app.data.ProfileResponseOrder
import com.yangxia.app.data.SaveResult
import com.yangxia.app.data.samePublication
import com.yangxia.app.network.MobileActiveCourseDto
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProfileResponseOrderTest {
    @Test
    fun 单部分作废覆盖整批版本和在途清单_不影响重发和其他训练日() {
        val base = MobileActiveCourseDto("base", day = "C", batchId = "old", envelope = JsonObject(emptyMap()))
        val cable = base.copy(id = "cable", variant = "swap-cable")
        val row = base.copy(id = "row", variant = "swap-row")
        val courses = listOf(base, cable, row, base.copy(id = "new", batchId = "new"),
            base.copy(id = "other", day = "B", batchId = "other"))
        for (refused in listOf(base, cable, row)) {
            val order = ProfileResponseOrder()
            val request = order.begin(today = true)
            val all = courses.map { it.id }.toSet()
            request.acceptCourses(1, all)
            val late = order.begin(today = true)
            request.invalidateCourses(courses.filter(refused::samePublication).map { it.id }.toSet())
            assertEquals(setOf("new", "other"), all.filter(request::stillActive).toSet())
            assertEquals(setOf("new", "other"), late.acceptCourses(2, all))
        }
    }

    @Test
    fun 缺批号时按段周训练日和半量区分() {
        val old = MobileActiveCourseDto("base", day = "B", envelope = JsonObject(emptyMap()))
        val alt = old.copy(id = "alt", variant = "swap-press")
        assertTrue(old.samePublication(alt))
        assertFalse(old.samePublication(alt.copy(half = true)))
        assertFalse(old.samePublication(alt.copy(segment = 2)))
        assertFalse(old.samePublication(alt.copy(week = 2)))
        assertFalse(old.samePublication(alt.copy(day = "C")))
    }

    @Test
    fun 同步和今天交叠按档案版本核对_晚到的旧清单不能删新课或恢复旧课() {
        val order = ProfileResponseOrder()
        val sync = order.begin()
        val old = order.begin(today = true)
        val today = order.begin(today = true)
        val current = setOf("新版")
        assertEquals(current, today.acceptCourses(12, current))
        assertNull(sync.acceptCourses(11, emptySet()))
        assertNull(old.acceptCourses(10, setOf("旧版")))
        assertTrue(today.stillActive("新版"))
        assertFalse(today.stillActive("旧版"))
        // 已经开始算时间轴的今天页，也得服从随后到达的限制。
        order.begin().acceptCourses(13, emptySet())
        assertFalse(today.stillActive("新版"))
        // 已经没有交叠。恢复到较早的备份之后也可以重新取课。
        assertEquals(current, order.begin(today = true).acceptCourses(2, current))
    }

    @Test
    fun 同版交叠只能收紧_旧服务作废后等新刷新() {
        val order = ProfileResponseOrder()
        val late = order.begin(today = true)
        order.begin().acceptCourses(2, setOf("B"))
        assertEquals(setOf("B"), late.acceptCourses(2, setOf("A", "B")))
        val inFlight = order.begin(today = true)
        order.begin().acceptCourses(null, emptySet())
        assertNull(inFlight.acceptCourses(3, setOf("A")))
        assertFalse(late.stillActive("B"))
        assertEquals(setOf("C"), order.begin(today = true).acceptCourses(4, setOf("C")))
    }

    @Test
    fun 预计算明确作废优先于当时在途的清单_不影响同日新行() {
        val order = ProfileResponseOrder()
        val computing = order.begin(today = true)
        computing.acceptCourses(2, setOf("旧课"))
        val sync = order.begin()
        val today = order.begin(today = true)
        computing.invalidateCourses(setOf("旧课"))
        assertEquals(emptySet<String>(), sync.acceptCourses(3, setOf("旧课")))
        assertEquals(setOf("重发"), today.acceptCourses(4, setOf("旧课", "重发")))
        assertFalse(computing.stillActive("旧课"))
    }

    @Test
    fun 今天页先返回作废清单_迟到的有效清单不能覆盖_其他成员不受影响() {
        val order = ProfileResponseOrder()
        val old = order.begin(today = true)
        val other = ProfileResponseOrder().begin(today = true)
        val latest = order.begin(today = true)
        assertTrue(latest.acceptToday())
        assertFalse(old.acceptToday())
        assertFalse(old.current())
        assertTrue(other.acceptToday())
    }

    @Test
    fun 已经开始预计算_后一次刷新仍能阻止前一次写回() {
        val order = ProfileResponseOrder()
        val old = order.begin(today = true)
        assertTrue(old.acceptToday())
        val latest = order.begin(today = true)
        old.invalidateOthers()
        assertTrue(latest.acceptToday())
        assertFalse(old.current())
    }

    @Test
    fun 单课先作废不能掩盖明确撤回_恢复后才忽略恢复前回应() {
        val order = ProfileResponseOrder()
        val consent = order.begin()
        val today = order.begin(today = true)
        val other = order.begin(today = true)
        assertTrue(other.acceptToday())
        other.invalidateOthers()
        assertFalse(today.current())
        assertFalse(consent.current())
        assertTrue(today.acceptWithdrawal())
        assertTrue(consent.acceptWithdrawal())
        today.withdraw()
        assertFalse(other.current())
        val recovery = order.begin()
        recovery.markRecovery()
        assertFalse(consent.acceptWithdrawal())
        assertFalse(today.acceptWithdrawal())
        val later = order.begin()
        assertTrue(later.acceptWithdrawal())
        order.forget()
        assertFalse(later.current())
        assertFalse(later.acceptWithdrawal())
    }

    @Test
    fun 自动续练提示指向刚练完的部分并区分同步结果() {
        assertTrue(SaveResult.PENDING.message(1).contains("第 1 部分记录留在本机，还没同步"))
        assertTrue(SaveResult.CLOCK.message(2).contains("手机时间超前"))
        assertTrue(SaveResult.SYNCED.message(1).contains("同步至服务端"))
        assertTrue(SaveResult.WITHDRAWN.message(null).contains("撤回"))
    }
}
