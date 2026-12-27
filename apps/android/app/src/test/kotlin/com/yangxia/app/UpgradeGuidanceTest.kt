package com.yangxia.app

import com.yangxia.app.consent.ConsentItemDto
import com.yangxia.app.consent.ConsentHaveDto
import com.yangxia.app.data.hasConfirmedSelf
import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.data.SyncReceipt
import com.yangxia.app.data.SyncReport
import com.yangxia.app.data.ordinaryCount
import com.yangxia.app.day.DayEvent
import com.yangxia.app.storage.PendingDay
import com.yangxia.app.ui.screens.forRequiredTraining
import com.yangxia.app.ui.screens.holdsCollection
import com.yangxia.app.ui.screens.pendingDates
import com.yangxia.app.ui.screens.receiptText
import com.yangxia.app.ui.screens.transferEmergency
import org.junit.Assert.*
import org.junit.Test

class UpgradeGuidanceTest {
    private val receipt = SyncReceipt("p", "mine", "2026-12-31", false, true, false, false)

    @Test fun aLateUploadIsNotADiagnosisAndEmergencyActionComesBeforeSync() {
        for (age in listOf("a13", "a18", "a40", "a65")) {
            val text = transferEmergency(age)
            assertTrue(text.startsWith("若现在") && "胸痛" in text && "胸闷" in text)
            assertTrue("中国大陆" in text && "其他地区" in text && text.indexOf("120") in 0 until text.indexOf("同步"))
            assertEquals(age == "a13", "喊大人" in text)
            assertEquals(age == "a65", "扶稳" in text && "稳固座位" in text)
            assertFalse("已收到" in text || "照常练" in text || "几分钟" in text)
        }
    }

    @Test fun restrictedReceiptCanNeverImplyTrainingOrAutomaticReconfirmation() {
        val records = listOf(receipt, receipt.copy(practice = true, date = "2027-01-01"), receipt.copy(owner = "revoked", date = "2026-12-30"))
        val message = checkNotNull(receiptText(records, "p", "mine"))
        assertTrue("2026-12-31 · 当天记录已收到" in message && "2027-01-01 · 练习记录已收到" in message)
        assertFalse("已完成" in message || "2026-12-30" in message)
        assertNull(receiptText(records, "other", "mine"))
        assertNull(receiptText(records, "p", null))
        assertNull(receiptText(records, "p", "another"))
        assertNull(receiptText(listOf(receipt.copy(restricted = false)), "p", "mine"))
    }

    @Test fun partialAndUnresolvedHaveSeparateMessages() {
        val old = checkNotNull(receiptText(listOf(receipt.copy(recheckRequired = true)), "p", "mine"))
        assertTrue("收到旧答复" in old && "当天记录已收到" !in old)
        val both = receipt.copy(safetyOnly = true, recheckRequired = true)
        val issue = checkNotNull(receiptText(listOf(both), "p", "mine"))
        assertTrue("只收到不适记录" in issue && "没计入" in issue && "未办结" in issue)
        assertFalse("未办结" in checkNotNull(receiptText(listOf(both.copy(recheckRequired = false)), "p", "mine")))
    }

    @Test fun mixedBatchOnlyCountsVerifiedOrdinaryRowsForTheCurrentGrant() {
        val normal = receipt.copy(restricted = false)
        val partial = normal.copy(safetyOnly = true)
        val other = normal.copy(owner = "old")
        val rows = listOf(normal, normal.copy(practice = true), partial, normal.copy(recheckRequired = true),
            other, normal.copy(profileId = "other"), receipt)
        val report = SyncReport(rows.size, false, "另有待核", receipts = rows)
        val result = checkNotNull(report.ordinaryCount("p", "mine"))
        assertEquals("本次同步已收到 1 条当天记录、1 条练习记录。", result.forOwner("p", "mine"))
        assertNull(result.forOwner("p", "old"))
        assertNull(result.forOwner("other", "mine"))
        assertNull(report.ordinaryCount("p", null))
        assertNull(report.copy(authLost = true).ordinaryCount("p", "mine"))
        assertNull(report.copy(receipts = listOf(partial, receipt, other)).ordinaryCount("p", "mine"))
        assertTrue(receiptText(rows, "p", "mine")!!.contains("只收到不适记录"))
    }

    @Test fun aPausedQueueOffersHelpWithoutPromptingSyncOrDisclosingSymptoms() {
        for (age in listOf("a13", "a18", "a40", "a65")) {
            val text = transferEmergency(age, paused = true)
            assertTrue("若现在" in text && "120" in text && "其他地区" in text)
            assertTrue("同步" !in text && "报告" !in text && "条记录" !in text)
            assertEquals(age == "a13", "喊大人" in text)
            assertEquals(age == "a65", "先扶稳" in text)
        }
    }

    @Test fun retainedDayUsesOriginalDateAndNeverParsesAnotherOwnersReport() {
        val original = DayEvent(date = "2027-01-01", id = "k", decision = "今天不练", priorId = "orig", priorDate = "2026-12-31")
        val pending = PendingDay("k", "p", "mine", original.wire().toString(), 0, true)
        val all = listOf(pending, pending.copy(offline = false), pending.copy(owner = "lost", event = "bad"))
        val text = checkNotNull(pendingDates(all, "p", "mine"))
        assertTrue("2026-12-31" in text && "2027-01-01" !in text && "1 条" in text)
        assertNull(pendingDates(all, "p", "someone"))
        assertNull(pendingDates(all, "p", null))
        assertFalse("2026" in checkNotNull(pendingDates(listOf(pending.copy(id = "wrong")), "p", "mine")))
    }

    @Test fun readbackMatchesTheDisplayedVersionNotTheOriginalVersionOnFile() {
        val shown = "8".repeat(64)
        val item = ConsentItemDto("风险告知", "本人", "训练", "齐", version = shown, canConfirm = true,
            have = ConsentHaveDto("R1-original", "2026-12-31", "手机"))
        fun verified(row: ConsentItemDto) = ConsentStatusDto("p", items = listOf(row))
            .hasConfirmedSelf("风险告知", shown, "训练")
        assertTrue(verified(item))
        assertFalse(verified(item.copy(have = null)))
        assertFalse(verified(item.copy(scope = "菜单")))
        assertFalse(verified(item.copy(by = "监护人")))
        assertFalse(verified(item.copy(status = "过期")))
        assertFalse(verified(item.copy(version = "R1-original")))
    }

    @Test fun channelOnlyChangeDoesNotRequireRepeatingHealthConsent() {
        val health = ConsentItemDto("健康信息", "本人", "训练", "过期")
        val risk = health.copy(kind = "风险告知")
        val status = ConsentStatusDto("p", items = listOf(health, risk))
        assertFalse(status.holdsCollection())
        assertEquals(listOf(risk), status.forRequiredTraining().items)
        val missing = status.copy(items = listOf(health.copy(needsHealthUpdate = true), risk))
        assertTrue(missing.holdsCollection())
        assertEquals(missing, missing.forRequiredTraining())
        assertTrue(status.copy(withdrawRequestedAt = "2026-12-31").holdsCollection())
        assertTrue(status.copy(items = listOf(health.copy(status = "缺"))).holdsCollection())
    }
}
