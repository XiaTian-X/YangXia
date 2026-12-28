package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.yangxia.app.consent.ConsentItemDto
import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.day.DayScreen
import com.yangxia.app.day.PendingActivity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.LocalCollection
import com.yangxia.app.ui.screens.DayActions
import com.yangxia.app.ui.screens.TodayScreen
import com.yangxia.app.ui.theme.YangXiaTheme
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PendingActivityDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    @Test fun previousActivitiesStaySeparateFromTodayAndDisappearOnHoldOrProfileSwitch() {
        val p = CachedProfileEntity("p", "合成甲", "a18", "样例", true, false, null, null, "")
        val state = blankDay().copy(date = "2027-01-01")
        val old = listOf(PendingActivity("2026-12-29", "午餐后散步"), PendingActivity("2026-12-30", null),
            PendingActivity("2026-12-31", "全身拉伸"), PendingActivity("2026-12-31", "全身拉伸"))
        var profile by mutableStateOf(p)
        var collection by mutableStateOf(LocalCollection.OPEN)
        var risk by mutableStateOf<ConsentStatusDto?>(null)
        var synced by mutableIntStateOf(0)
        rule.setContent {
            YangXiaTheme {
                val a = fixtureActions(p.profileId, p.age, state)
                val rows = if (synced == 0) old else emptyList()
                val view = checkNotNull(a.screen.view).copy(queued = rows.size, priorActivities = rows,
                    hasPriorPending = rows.isNotEmpty())
                val controls = DayActions(DayScreen(view), a.rules, a.save, a.hit, a.open, { synced++ }, offline = true)
                TodayScreen(listOf(profile), profile, false, emptyList(), emptyList(), null, false, null, null,
                    {}, {}, {}, {}, dayActions = controls, localCollection = collection, consentRequired = risk)
            }
        }
        val notice = rule.onNodeWithTag("prior-activity-notice")
        notice.performScrollTo().assertTextContains("2026-12-29 · 午餐后散步", substring = true)
            .assertTextContains("2026-12-30 · 独立活动", substring = true)
        rule.onNodeWithText("全身拉伸", substring = true).assertDoesNotExist()
        rule.onNodeWithTag("prior-activity-more").performScrollTo().performClick()
        notice.assertTextContains("2026-12-31 · 全身拉伸（2 条）", substring = true)
        rule.onNodeWithText("还有 4 条当天记录待传，点此同步").assertDoesNotExist()
        rule.runOnIdle { profile = p.copy(hasConflict = true) }
        notice.assertTextContains("2026-12-29", substring = true)
        rule.onNodeWithText("午餐后散步", substring = true).assertDoesNotExist()
        rule.runOnIdle { profile = p.copy(profileId = "other") }
        notice.assertDoesNotExist()
        rule.runOnIdle {
            profile = p
            risk = ConsentStatusDto("p", items = listOf(ConsentItemDto("健康信息", "本人", "训练", "齐"),
                ConsentItemDto("风险告知", "本人", "训练", "过期")))
        }
        notice.assertDoesNotExist()
        for (held in listOf(LocalCollection.HEALTH, LocalCollection.WITHDRAWN)) {
            rule.runOnIdle { risk = null; collection = held }
            rule.onNodeWithText("2026-12-29", substring = true).assertDoesNotExist()
        }
        rule.runOnIdle { collection = LocalCollection.OPEN }
        assertEquals(0, synced)
        rule.onNodeWithText("还有 4 条记录待传，点此同步").performScrollTo().performClick()
        notice.assertDoesNotExist()
        assertEquals(1, synced)
    }
}
