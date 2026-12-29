package com.yangxia.app

import android.app.KeyguardManager
import android.os.Bundle
import android.os.PowerManager
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.*
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.ConsentFlowDeviceTest.FakeServer
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.day.*
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.service.RelaxTimerService
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.ui.screens.*
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.encodeToString
import org.junit.Assert.*
import org.junit.Assume
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 独立包、合成的已登记时段。常规运行模拟页面离开，显式联验由主机在收到信号后锁屏。 */
@RunWith(AndroidJUnit4::class)
class TimerReturnDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    class ReturnModel : ViewModel() {
        val writes = DayWrites()
    }

    @Test fun interruptedLaunchShowsOnTheOriginalSlotAndRetryStartsOnlyOneTimer() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val app = instrumentation.targetContext
        Assume.assumeTrue(app.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(app)
        Assume.assumeTrue(repo.isEmptyFixture())
        val lock = InstrumentationRegistry.getArguments().getString("requireTimerLock") == "true"
        val host = rule.activity
        val hostTask = host.taskId
        val power = app.getSystemService(PowerManager::class.java)
        val keyguard = app.getSystemService(KeyguardManager::class.java)
        val id = "00000000-0000-4000-8000-00000000000d"
        val server = FakeServer { req ->
            if (req.path == "/api/mobile/profiles") directory(id) else error("计时不应写入活动")
        }.also { it.identity.bound = id }
        try {
            val credentials = AuthCredentials(server.url, "sample-token", "mobile_bound", id, "样例", null).verified(id)
            val day = blankDay()
            val slot = Assignment("noon", day.date, "recovery", relaxId = "lunch", start = "12:00",
                end = "12:30", activityState = "started")
            val state = day.copy(calendar = PlanCalendar(true, false, listOf(slot), templateHash = "sample", pilot = true))
            val base = dayFixture(id, "a18", credentials.owner(id), state)
            val lunch = Relax("lunch", "午餐后散步", "样例", 900)
            val options = listOf(lunch)
            val spec = base.spec.copy(relax = options, schedule = CalendarRules("样例",
                listOf("lunch"), listOf("lunch"), options, guideVariants = listOf("")))
            val original = runBlocking {
                repo.tokenStore.saveCredentials(credentials)
                repo.db.profileDao().upsert(CachedProfileEntity(id, "样例", "a18", "样例", true, false, null, null, "t"))
                repo.prefsStore.setLookOk(id, true)
                repo.db.dayDao().store(base.cache.copy(spec = dayJson.encodeToString(spec)))
                repo.requireDay(id)
            }
            assertEquals(lunch, original.recoveryLesson(slot.id))
            val writes = rule.runOnIdle { ViewModelProvider(host)[ReturnModel::class.java].writes }
            var shown by mutableStateOf(original)
            val label = "计时 15 分钟"
            val content: @Composable () -> Unit = {
                val view = shown
                val actions = DayActions(DayScreen(view), fixtureActions(id, "a18").rules,
                    { _, _ -> error("不能自动打卡") }, { _, _, _ -> error("不能改答") },
                    { _, _ -> error("不能开始主课") }, {}, offline = true, writes = writes)
                val timer by RelaxTimerService.timer.collectAsState()
                YangXiaTheme {
                    Column {
                        timer?.let { RelaxTimerCard(it) { RelaxTimerService.stop(app) } }
                        ScheduledTimer(view, slot, actions, label, timer == null, item = lunch, seconds = 900)
                    }
                }
            }
            rule.runOnUiThread { host.setContent(content = content) }
            val button = rule.onNodeWithText(label)
            val click = checkNotNull(button.assertIsEnabled().fetchSemanticsNode().config[SemanticsActions.OnClick].action)
            // 在同一个主线程回合内派发并失去前台，让服务还来不及领取。无需缩短实际计时。
            rule.runOnIdle {
                assertTrue(click())
                assertTrue(writes.timerAttempt?.pending == true)
                if (lock) {
                    instrumentation.sendStatus(2, Bundle().apply { putString("timerStage", "dispatch") })
                    val until = SystemClock.elapsedRealtime() + 2_500
                    while (power.isInteractive && SystemClock.elapsedRealtime() < until) SystemClock.sleep(10)
                    assertFalse("主机须在派发后立刻息屏", power.isInteractive)
                } else {
                    RelaxTimerService.leftPage(host)
                }
            }
            if (lock) {
                fun resumed(requireFocus: Boolean = false): ComponentActivity? {
                    var value: ComponentActivity? = null
                    instrumentation.runOnMainSync {
                        value = ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                            .filterIsInstance<ComponentActivity>().singleOrNull {
                                it.taskId == hostTask && (!requireFocus || it.hasWindowFocus())
                            }
                    }
                    return value
                }
                val paused = SystemClock.elapsedRealtime() + 10_000
                while (resumed() != null && SystemClock.elapsedRealtime() < paused) SystemClock.sleep(50)
                assertNull(resumed())
                assertFalse(power.isInteractive)
                instrumentation.sendStatus(2, Bundle().apply { putString("timerStage", "asleep") })
                // K60 解锁动画会短暂恢复一个很快又被销毁的窗口。等待同一窗口持续持有焦点，
                // 避免把重试送给过渡窗口。不延后之前的锁屏，也不改变计时启动的超时。
                val until = SystemClock.elapsedRealtime() + 180_000
                var focused: ComponentActivity? = null
                var since = 0L
                while (SystemClock.elapsedRealtime() < until) {
                    val candidate = if (power.isInteractive && !keyguard.isKeyguardLocked) resumed(true) else null
                    if (candidate !== focused) {
                        focused = candidate
                        since = SystemClock.elapsedRealtime()
                    }
                    if (candidate != null && SystemClock.elapsedRealtime() - since >= 1_000) break
                    SystemClock.sleep(100)
                }
                assertTrue(power.isInteractive && !keyguard.isKeyguardLocked)
                assertNotNull(focused)
                assertSame(focused, resumed(true))
                assertSame(focused, rule.activity)
            } else rule.activityRule.scenario.recreate()
            // 锁屏/解锁期间系统可能重建 Activity。按正式页面的作用域取回状态，不能持有旧页面等待。
            val returned = rule.activity
            rule.runOnUiThread {
                assertEquals(Lifecycle.State.RESUMED, returned.lifecycle.currentState)
                assertSame(writes, ViewModelProvider(returned)[ReturnModel::class.java].writes)
                if (returned !== host) returned.setContent(content = content)
            }
            instrumentation.sendStatus(2, Bundle().apply { putString("timerStage",
                if (returned === host) "resumed" else "recreated") })
            val notice = rule.onNodeWithTag("timer-start-declined")
            notice.assertIsDisplayed().assertTextContains("活动已登记开始，计时未启动", substring = true)
            val retry = rule.onNodeWithText("未启动 · 重新$label")
            retry.assertIsDisplayed().assertIsEnabled()
            assertNull(RelaxTimerService.timer.value)
            assertTrue(writes.localStarts.isEmpty())
            rule.runOnIdle { shown = original.copy(cache = original.cache.copy(owner = "other")) }
            notice.assertDoesNotExist()
            rule.runOnIdle { shown = original }
            notice.assertIsDisplayed()
            assertSame(returned, rule.activity)
            rule.runOnIdle { assertTrue(returned.hasWindowFocus()) }
            retry.assertIsEnabled().performClick()
            runBlocking {
                withTimeout(10_000) { RelaxTimerService.timer.first { it?.assignmentId == slot.id && it.left > 0 } }
            }
            notice.assertDoesNotExist()
            instrumentation.sendStatus(2, Bundle().apply { putString("timerStage", "running") })
            rule.onNodeWithTag("relax-stop").assertIsDisplayed()
            rule.runOnIdle {
                RelaxTimerService.leftPage(returned)
                assertEquals(slot.id, RelaxTimerService.timer.value?.assignmentId)
                assertEquals(setOf(slot.id), writes.localStarts[original.identity])
            }
            rule.onNodeWithTag("relax-stop").performClick()
            button.assertIsEnabled()
            notice.assertDoesNotExist()
            runBlocking {
                assertEquals(listOf(slot), repo.requireDay(id).state.appointments)
                assertTrue(repo.db.pendingSessionDao().listAll().isEmpty())
                assertTrue(repo.db.dayDao().list(credentials.owner(id)).isEmpty())
            }
            assertTrue(server.log.none { it.path == "/api/mobile/day-events" })
        } finally {
            instrumentation.runOnMainSync { RelaxTimerService.stop(app) }
            server.close()
            runBlocking { repo.clearFixture() }
            repo.quickJsProvider.close()
        }
    }
}
