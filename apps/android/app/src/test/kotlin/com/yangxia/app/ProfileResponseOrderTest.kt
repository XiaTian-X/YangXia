package com.yangxia.app

import com.yangxia.app.data.ProfileResponseOrder
import com.yangxia.app.data.SaveResult
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ProfileResponseOrderTest {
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
