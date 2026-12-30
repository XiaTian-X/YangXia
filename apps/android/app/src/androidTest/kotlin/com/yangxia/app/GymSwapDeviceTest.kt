package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.day.owner
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.day.*
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.ui.screens.DayActions
import com.yangxia.app.ui.screens.DayPanel
import com.yangxia.app.ui.screens.equipmentToggle
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.*
import org.junit.runner.RunWith

/** 与 Mi6LiveServerE2eTest 共用临时回环服务。合成档案和课程由服务端样例准备。 */
@RunWith(AndroidJUnit4::class)
class GymSwapDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    private fun tap(tag: String) = rule.onNodeWithTag(tag).performScrollTo().performClick()

    @Test fun chooseBothAndOpenOnlyTheCheckedVersion() = runBlocking {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        Assume.assumeTrue(app.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(app)
        val url = "http://127.0.0.1:8787"
        var ownsApproval = false
        var ownsData = false
        try {
            Assume.assumeTrue(repo.isEmptyFixture() && !repo.httpTrust.state.value.remembered)
            ownsApproval = true
            approveFixtureServer(url)
            Assume.assumeTrue("需要临时联调服务", runCatching { repo.api.health(url).ok }.getOrDefault(false))
            ownsData = true
            repo.loginWithPassword(url,"admin","YangXia2026!")
            val profile = repo.db.profileDao().listAll().single { it.code == "测健身" }
            val id = profile.profileId
            repo.refreshTodayForProfile(id)
            val view = repo.requireDay(id)
            val rows = repo.db.courseDao().listByProfile(id).filter { it.status == "active" }
            val bus = WorkoutPlaybackBus
            var resume by mutableStateOf(false)
            var day by mutableStateOf("B")
            var captured: Pair<CachedCourseEntity, DayAnswers>? = null
            val actions = DayActions(DayScreen(view), repo.dayRules, { _, event ->
                check(event.guide == "warmup" && event.courseRecordId == null && event.guideCourseRecordId != null)
            },
                { _,_,_ -> error("不应触发停练") }, { c,a -> captured = c to a }, {})
            rule.setContent {
                YangXiaTheme {
                    if (resume) {
                        val state by bus.state.collectAsState()
                        Button(onClick = equipmentToggle(state)) { Text("打开恢复核对") }
                    } else key(day) {
                        Column(Modifier.verticalScroll(rememberScrollState())) {
                            DayPanel(actions,profile,rows.filter { it.day == day },null,false)
                        }
                    }
                }
            }
            for ((d,variant) in listOf("B" to "swap-flat", "C" to "swap-cable")) {
                rule.runOnIdle { day = d; captured = null }
                val row = rows.single { it.variant == variant && it.part == 1 }
                val lesson = checkedLesson(row,rows,view.spec)
                val replacement = checkNotNull(lesson.replacement)
                val prompts = lesson.envelope.checks.filter { it.kind == "gear" }.map { it.ask }
                check(prompts.size == 4)
                val clip = checkNotNull(replacement.figure)
                val (raw,meta) = repo.loadMotionClips(listOf(clip), lesson.envelope.motionHashes)
                check(clip in raw && clip in meta)
                val (env,json,plan) = repo.buildPlanForCachedCourse(row,repo.prefsStore.prefsFlow.first(),profile.playbackJson)
                check(plan.timeline.events.isNotEmpty())
                // B 日替换卧推后，绳索下压仍按原课停半秒。取课和 QuickJS 排程都必须保留它。
                if (d == "B") {
                    check(env.course.allItems().single { it.exercise == "gym-pushdown" }.tempo?.top == 0.5)
                    check(plan.timeline.events.any { it.view.tempo == "top" && it.beatDur == 0.5 })
                }

                rule.answerSafety()
                if (view.spec.questions.any { !it.safety }) tap("day-arrange")
                if (d == "C") rule.onNodeWithTag("day-version-swap-row").assertExists()
                tap("day-version-$variant")
                rule.onNodeWithTag("gym-method").assertTextEquals(checkNotNull(replacement.cues).how)
                for (i in prompts.indices) {
                    rule.onNodeWithTag("day-start").assertIsNotEnabled()
                    tap("gear-$i")
                }
                if (view.spec.schedule != null) {
                    rule.onNodeWithTag("day-start").assertIsNotEnabled()
                    tap("warmup-confirm")
                }
                tap("day-start")
                val stale = rule.runOnIdle { checkNotNull(captured).second }
                tap("gear-0")
                tap("gear-0")
                check(runCatching { repo.startChecked(row,stale) {} }.isFailure)
                check(repo.db.dayDao().ticket(id,repo.tokenStore.loadCredentials()!!.owner(id)) == null)
                tap("gear-clear")
                rule.onNodeWithTag("day-start").assertIsNotEnabled()
                tap("gear-0")
                tap("day-version-")
                tap("day-version-$variant")
                for (i in 1..3) tap("gear-$i")
                rule.onNodeWithTag("day-start").assertIsNotEnabled()
                tap("gear-0")
                if (view.spec.schedule != null) {
                    rule.onNodeWithTag("day-start").assertIsNotEnabled()
                    tap("warmup-confirm")
                }
                tap("day-start")
                val (selected, answers) = rule.runOnIdle { checkNotNull(captured) }
                check(selected == row && answers.equipment?.invoke() == prompts)
                if (d == "C") {
                    var started = ""
                    repo.startChecked(row,answers) { started = it }
                    check(started.isNotBlank() && repo.requireDay(id).queued == 0)
                    check(repo.stillPlayable(id,row.courseRecordId,row.snapshotHash,started,prompts))
                    check(!repo.stillPlayable(id,row.courseRecordId,row.snapshotHash,started,prompts.dropLast(1)))
                    bus.startWorkout(app, WorkoutPlaybackBus.StartPayload(id,profile.code,row.courseRecordId,row.snapshotHash,
                        env.course,json,plan,deviceVoiceVol=0,deviceCueVol=0,deviceBreathVol=0,
                        forceOfflineVoice=true,vibrate=false,startEventId=started,gear=prompts))
                    withTimeout(20_000) {
                        bus.state.first { it.status == WorkoutPhaseStatus.PLAYING && it.elapsedSec > 0 }
                        bus.togglePause(app)
                        bus.state.first { it.status == WorkoutPhaseStatus.PAUSED }
                    }
                    rule.runOnIdle { resume = true }
                    rule.onNodeWithText("打开恢复核对").performClick()
                    for (i in prompts.indices) {
                        rule.onNodeWithText("继续跟练").assertIsNotEnabled()
                        tap("gear-$i")
                    }
                    rule.onNodeWithText("继续跟练").assertIsEnabled().performClick()
                    withTimeout(10_000) { bus.state.first { it.status == WorkoutPhaseStatus.PLAYING } }
                }
            }
        } finally {
            try {
                if (ownsData) {
                    WorkoutPlaybackBus.abortAndStop(app)
                    repo.logout()
                    repo.clearFixture()
                } else if (ownsApproval) check(repo.httpTrust.forget())
            } finally {
                repo.quickJsProvider.close()
            }
        }
    }
}
