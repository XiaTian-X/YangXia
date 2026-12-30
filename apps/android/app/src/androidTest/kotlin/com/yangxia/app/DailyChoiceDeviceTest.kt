package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.day.*
import com.yangxia.app.data.PendingSafetyReport
import com.yangxia.app.data.SaveResult
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.ui.SavedPractice
import com.yangxia.app.ui.savedPractice
import com.yangxia.app.ui.screens.TodayScreen
import com.yangxia.app.player.*
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.storage.PendingDay
import com.yangxia.app.ui.screens.DayActions
import com.yangxia.app.ui.screens.DayPanel
import com.yangxia.app.ui.screens.DayWrites
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.time.LocalDate

/** 测试包中的成品规则和真实开练校验。档案、课程和待传事件仅在内存中，不联网、不播放。 */
@RunWith(AndroidJUnit4::class)
class DailyChoiceDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    private companion object {
        val products by lazy {
            InstrumentationRegistry.getInstrumentation().context.assets.open("data/rules.json").bufferedReader().use {
                dayJson.parseToJsonElement(it.readText()).jsonObject.getValue("readiness").jsonObject.getValue("byProduct").jsonObject
            }
        }
    }

    private data class Sample(
        val view: DayView, val profile: CachedProfileEntity, val rows: List<CachedCourseEntity>,
        val pending: List<PendingDay> = emptyList(),
    ) {
        suspend fun record(rules: DayRules, event: DayEvent): Sample {
            rules.check(view.state, event)
            if (event.recoveryAssignmentId != null) view.verifyPhase(event, rows)
            val events = pending + PendingDay(event.id, view.profileId, view.cache.owner,
                dayJson.encodeToString(event), 0L, true)
            return copy(view = rules.view(view.cache, view.date, events, emptyList()), pending = events)
        }

        val events get() = pending.map { dayJson.decodeFromString<DayEvent>(it.event) }
    }

    private val today = blankDay()
    private var current by mutableStateOf<Sample?>(null)
    private var busy by mutableStateOf(false)
    private val starts = mutableListOf<Pair<DayEvent, DayAnswers>>()
    private val attempts = mutableListOf<DaySelection>()
    private val additions = mutableListOf<DayEvent>()
    private val writes = DayWrites()
    private var readBacks = 0
    private val launchUrls = mutableListOf<String>()
    private val activityActions = mutableListOf<Pair<String, String>>()
    private var todayVisible by mutableStateOf(true)
    private var connectionLost by mutableStateOf(false)
    private var reviewWeek by mutableStateOf<ReviewWeek?>(null)
    private var notice by mutableStateOf<com.yangxia.app.data.ScheduleNotice?>(null)

    private fun sample(
        product: String = "18-39岁-居家版", day: String = "A", id: String = "one", state: DayState = today,
        week: Int? = null,
    ): Sample {
        // 原始规则整体交给核心库，不用安卓显示模型反序列化后再生成。
        val raw = JsonObject(products.getValue(product).jsonObject + buildJsonObject {
            put("version", 1)
            if (week != null) put("week", week)
        })
        val spec = dayJson.decodeFromJsonElement(Readiness.serializer(), raw).also { it.checkSupported() }
        val profile = CachedProfileEntity(id, "样例", spec.age, product, true, false, null, null, "t")
        val base = dayFixture(id, spec.age, "fixture", state)
        val view = base.copy(spec = spec, cache = base.cache.copy(spec = raw.toString()))
        val variants = spec.variants.filter { it.id !in equipmentVariants && (it.day == null || it.day == day) }
        val rows = (listOf("") + variants.map { it.id }).map { variant ->
            val key = "lesson-$day-$variant"
            val source = CourseSourceDto(product = product, day = day, variant = variant.ifEmpty { null }, week = week ?: 1)
            val plain = CourseDto(id = key, name = spec.label(variant), age = spec.age, source = source)
            val course = if (variant != "hot") plain else plain.copy(
                source = source.copy(plan = "yangxia.plans/1", segment = 1),
                blocks = listOf(CourseBlockDto(items = listOf(CourseItemDto(
                    exercise = "sample", name = "样例", mode = "timed", sets = 1, duration = 1,
                    quote = listOf("这天每个动作少做一组", "合成原文"),
                )))),
            )
            val env = DeliveryEnvelopeDto(profileId = id, day = day, snapshotHash = key, course = course,
                checks = listOf(PreSessionCheckDto(kind = "readiness")))
            CachedCourseEntity(key, id, key, course.name, 1, source.week, day, false, key, dayJson.encodeToString(env),
                null, "active", null, "t", batchId = "batch-$day", variant = variant)
        }
        return Sample(view, profile, rows)
    }

    private fun show(
        initial: Sample = sample(), failFirstHit: Boolean = false, failFirstAppend: Boolean = false,
        offline: Boolean = false, withReceipt: Boolean = false,
        holdActivity: Boolean = false,
        speechDevice: DevicePrefs? = null,
        activityReply: (suspend (DayView, Assignment, String) -> DayView)? = null,
    ) {
        current = initial
        rule.setContent {
            val model = checkNotNull(current)
            val (view, profile, rows) = model
            val rules = fixtureActions(profile.profileId, profile.age).rules
            val scope = rememberCoroutineScope()
            fun submit(block: suspend () -> Unit) {
                busy = true
                scope.launch {
                    try { block() } finally { busy = false }
                }
            }
            fun record(event: DayEvent, saved: () -> Unit = {}) = submit {
                current = model.record(rules, event)
                saved()
            }
            val actions = DayActions(DayScreen(view), rules,
                save = { _, event -> record(event) },
                writes = writes,
                speechDevice = speechDevice,
                offline = offline || connectionLost,
                freshDay = { id -> current?.view?.takeIf { it.profileId == id } },
                activity = handle@{ original, item, action ->
                    activityActions += item.id to action
                    check(item in original.state.appointments)
                    if (activityReply != null) return@handle activityReply(original, item, action)
                    if (holdActivity) kotlinx.coroutines.awaitCancellation()
                    if (action == "skip") throw java.io.IOException("模拟结束回执丢失")
                    check(action == "handoff")
                    val waiting = original.state.copy(calendar = checkNotNull(original.state.calendar).copy(pendingChange = true))
                    current = sample(state = waiting)
                    original
                },
                webAddress = "https://example.test/base/",
                reviewWeek = reviewWeek, webAccount = "松果",
                scheduleNotice = notice,
                calendarBrowser = { { url ->
                    check(current?.view?.state?.calendar?.pendingChange == true)
                    launchUrls.add(url)
                } },
                reload = { readBacks++ },
                append = { _, event, saved ->
                    additions += event
                    if (!failFirstAppend || additions.size > 1) record(event, saved)
                },
                hit = { v, choice, saved -> submit {
                    attempts += choice
                    val event = rules.answerEvent(v, choice.yes, choice.fall, choice.day, choice.id)
                    if (failFirstHit && attempts.size == 1) return@submit
                    current = model.record(rules, event)
                    saved()
                } },
                open = { row, answers -> submit {
                    val event = rules.openEvent(view, row, checkEnvelope(row, rows, view.spec), answers)
                    starts += event to answers
                } }, sync = {})
            if (todayVisible) YangXiaTheme {
                if (withReceipt) TodayScreen(
                    profiles = listOf(profile), activeProfile = profile, isMobileBound = true, courses = rows,
                    pendingSessions = emptyList(), clockSkewAlert = null, busy = busy, error = null,
                    message = writes.justSaved?.receipt, onSelectProfile = {}, onRefresh = {}, onSyncPending = {},
                    onOpenSettings = {}, dayActions = actions,
                ) else Column(Modifier.widthIn(max = 320.dp).verticalScroll(rememberScrollState())) {
                    DayPanel(actions, profile, rows, null, busy, saved = writes.justSaved)
                }
            }
        }
    }

    private fun tap(tag: String) = tap(hasTestTag(tag))

    private fun tap(matcher: SemanticsMatcher) {
        rule.waitUntil(10_000) { rule.onAllNodes(matcher and isEnabled()).fetchSemanticsNodes().size == 1 }
        val button = rule.onNode(matcher and isEnabled())
        // 页面里的按钮需要滚入视口。对话框底部的确认和返回按钮没有滚动父容器。
        if (hasAnyAncestor(hasScrollAction()).matches(button.fetchSemanticsNode())) {
            button.performScrollTo()
            // 当天规则异步返回或补答后，按钮上下的提示可能改变高度。按新位置再滚一次，不重复点击。
            rule.waitForIdle()
            if (!button.isDisplayed()) button.performScrollTo()
        }
        button.assertIsDisplayed().performClick()
        rule.waitUntil(10_000) { !busy }
        rule.waitForIdle()
    }

    private fun absent(vararg tags: String) = tags.forEach { rule.onNodeWithTag(it).assertDoesNotExist() }

    private fun adjust(result: String, vararg ids: String) {
        tap("day-safe")
        for (id in ids) {
            tap("day-$id")
            absent("day-arrange", "day-start", "day-relax-save", "warmup-confirm")
            rule.onAllNodes(hasText("计时 ", substring = true) and hasClickAction()).assertCountEquals(0)
        }
        rule.waitUntil(10_000) {
            rule.onAllNodes(hasTestTag("day-result") and hasText(result, substring = true)).fetchSemanticsNodes().size == 1
        }
        tap("day-apply")
        // 等待本机保存后重新计算的结论，或无法写入时的重试入口。
        rule.waitUntil(10_000) {
            rule.onAllNodes(hasTestTag("day-result") or hasTestTag("day-retry")).fetchSemanticsNodes().isNotEmpty()
        }
    }

    private fun start(version: String, vararg expected: String) {
        rule.waitUntil(10_000) { rule.onAllNodesWithTag("day-start").fetchSemanticsNodes().size == 1 }
        rule.onNodeWithTag("day-start").assertIsNotEnabled()
        assertTrue(starts.isEmpty())
        tap("warmup-confirm")
        assertTrue(starts.isEmpty())
        tap("day-start")
        val (event, answers) = starts.single()
        assertEquals(version, event.variant)
        assertEquals(expected.toSet(), answers.yes)
    }

    private val main = Assignment("original", today.date, "formal", "A", "batch-A", start = "15:00", end = "17:00")
    private val pilot = PlanCalendar(true, false, listOf(main), pilot = true, canManage = true)
    private val beforePublishing = pilot.copy(managed = false, assignments = emptyList(), hintDate = today.date)

    @Test fun movingAnUnstartedLessonNeedsNoReadinessAnswersAndStillLocksUntilReadback() {
        show(sample(state = today.copy(calendar = pilot)))
        tap("day-move")
        rule.onNodeWithText("请核对原站点", substring = true).assertExists()
        tap(hasText("返回"))
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        absent("day-arrange", "day-result", "day-start", "warmup-confirm")
        tap("day-move")
        tap("day-move-sync")
        assertEquals(listOf(main.id to "handoff"), activityActions)
        assertEquals(listOf("https://example.test/base/#/reschedule"), launchUrls)
        absent("day-move", "day-start", "day-safe", "day-result", "warmup-confirm")
        rule.onNodeWithTag("day-change-readback").assertIsEnabled()
        rule.runOnIdle { current = sample(state = today.copy(calendar = pilot)) }
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        absent("day-arrange", "day-start")
        assertTrue(attempts.isEmpty() && starts.isEmpty() && checkNotNull(current).events.isEmpty())
    }

    @Test fun earlyMoveRequiresACompleteUnstartedPilotLessonWithoutPendingRestrictions() {
        val active = Assignment("active", today.date, "recovery", relaxId = "lunch", activityState = "started")
        val normal = today.copy(calendar = pilot)
        show(sample(state = normal.copy(calendar = pilot.copy(pilot = false))))
        absent("day-move")
        val model = sample(state = normal)
        rule.runOnIdle { current = model.copy(rows = listOf(model.rows.first().copy(parts = 2))) }
        absent("day-move")
        for (state in listOf(normal.copy(recheckOn = today.date), normal.copy(conflict = true),
            normal.copy(decision = "精简版", allowedVariants = listOf("short")),
            normal.copy(calendar = pilot.copy(assignments = listOf(main, active))),
            normal.copy(calendar = pilot.copy(assignments = listOf(main.copy(completed = true)))),
            normal.copy(starts = listOf(Start("s", "c", "batch-A", "", false, 1, 1))),
            normal.copy(recoveries = listOf(Recovery("old", "2026-01-01", "adult"))))) {
            rule.runOnIdle { current = sample(state = state) }
            absent("day-move", "day-start")
        }
        assertTrue(attempts.isEmpty() && activityActions.isEmpty())
    }

    @Test fun adjustingTheDateCannotAnswerTheSecondQuestionOrStartWithoutTheWarmup() {
        val state = today.copy(calendar = pilot)
        show(sample(state = state))
        tap("day-safe")
        rule.waitUntil(10_000) { rule.onAllNodes(hasTestTag("day-arrange") and isEnabled()).fetchSemanticsNodes().size == 1 }
        absent("day-start", "day-move", "day-skip-main", "warmup-confirm")
        tap("day-time")
        tap("day-move")
        tap(hasText("返回选择"))
        assertTrue(attempts.isEmpty())
        absent("day-start", "warmup-confirm")
        tap("day-move")
        tap(hasText("保存限制并继续"))
        rule.waitUntil(10_000) { rule.onAllNodesWithTag("day-move-sync").fetchSemanticsNodes().size == 1 }
        assertEquals(setOf("time"), attempts.single().yes)
        tap(hasText("返回"))
        rule.onNodeWithTag("day-start").assertIsNotEnabled()
        tap("day-skip-main")
        absent("day-start", "warmup-confirm")
        assertEquals(listOf("short"), checkNotNull(current).view.state.allowedVariants)
        assertTrue(starts.isEmpty())
    }

    @Test fun offlineRecheckNamesWhatRemainsAvailableWithoutStartingALesson() {
        show(sample(state = today.copy(recheckOn = today.date)), offline = true)
        rule.onNodeWithText("复核前暂停跟练和放松引导，仍可补报、同步", substring = true).assertExists()
        rule.onNodeWithText("离线时看不到其他设备的新限制。今天只用这台手机，换设备前先联网同步。").assertExists()
        rule.onNodeWithTag("day-report").assertIsEnabled()
        absent("day-start", "day-arrange", "warmup-confirm", "day-relax-save")
    }

    @Test fun missingPartsHaveOneRefreshPathAndAnUnclosedStartRequiresRecordReview() {
        val model = sample()
        val row = model.rows.first().copy(parts = 2)
        show(model.copy(rows = listOf(row)))
        tap("day-safe")
        tap("day-arrange")
        rule.onNodeWithTag("today-parts-incomplete").performScrollTo().assertIsDisplayed()
            .assertTextContains("请先联网点「刷新」", substring = true)
            .assertTextContains("取齐后再继续，不要混用不同批次", substring = true)
            .assertTextContains("有管理权限的人到手机网页「排课 → 本周 → 对应日期」", substring = true)
            .assertTextContains("电脑「排课中心」核对发布", substring = true)
        absent("day-start", "warmup-confirm")
        val start = Start("open", row.courseRecordId, row.batchId, "", false, 1, 2)
        rule.runOnIdle { current = sample(state = today.copy(starts = listOf(start))) }
        rule.onNodeWithTag("today-unclosed-start")
            .assertTextContains("今天不能重复开练", substring = true)
            .assertTextContains("原设备若还留着总结，请先保存", substring = true)
            .assertTextContains("只有原记录还在才能补传", substring = true)
            .assertTextContains("练过但已放弃记录，不能选「确认当天未练」", substring = true)
            .assertTextContains("请管理人先核对暂停的影响", substring = true)
            .assertTextContains("排课中心 → 每周状态与其他运动", substring = true)
        absent("today-parts-incomplete", "day-start", "day-safe", "warmup-confirm")
    }

    @Test fun sameDayConflictPointsToTheRecordCheckRatherThanTheWeeklyReview() {
        show(sample(state = today.copy(conflict = true, conflictIds = listOf("first","other"))))
        rule.onNodeWithText("当天开练记录有冲突", substring = true)
            .assertTextContains("排课中心 → 每周状态与其他运动", substring = true)
        absent("day-start", "warmup-confirm")
    }

    @Test fun incompatibleChoicesWarnBeforeAskingForAMissingHalfLesson() {
        val recovery = Recovery("original", LocalDate.parse(today.date).minusDays(1).toString(), "adult")
        show(sample(state = today.copy(recoveries = listOf(recovery), allowedVariants = listOf("short"), decision = "精简版")))
        tap("day-safe")
        tap("day-reluctant")
        rule.waitUntil(10_000) {
            rule.onAllNodesWithText("保存后，今天不能再练正式课", substring = true).fetchSemanticsNodes().isNotEmpty()
        }
        rule.onNodeWithText("发布跟练课程到手机", substring = true).assertDoesNotExist()
        assertTrue(attempts.isEmpty())
        absent("day-start", "warmup-confirm")
    }

    private fun recoverySample(half: Boolean): Sample {
        val recovery = Recovery("original", LocalDate.parse(today.date).minusDays(1).toString(), "adult")
        val model = sample(state = today.copy(recoveries = listOf(recovery)))
        if (!half) return model
        val row = model.rows.single { it.variant.isEmpty() }
        val env = dayJson.decodeFromString<DeliveryEnvelopeDto>(row.envelopeJson)
        val halfCourse = env.course.copy(source = env.course.source.copy(half = true))
        return model.copy(rows = listOf(row.copy(half = true, envelopeJson = dayJson.encodeToString(env.copy(course = halfCourse)))))
    }

    @Test fun recoveryCannotCombineAShortChoiceWithAnUnpublishedHalfLesson() =
        incompatibleHalfVersion(half = false, choice = "tired", label = "精简版")

    @Test fun recoveryCannotCombineAMinimumChoiceWithAPublishedHalfLesson() =
        incompatibleHalfVersion(half = true, choice = "reluctant", label = "最低可行")

    private fun incompatibleHalfVersion(half: Boolean, choice: String, label: String) {
        show(recoverySample(half))
        fun noLessonOrPublishHint() {
            rule.onNodeWithText("请管理人和本人在网页", substring = true).assertDoesNotExist()
            rule.onNodeWithText("仍缺少版本时", substring = true).assertDoesNotExist()
            absent("day-recover-adult", "warmup-confirm", "day-start")
        }
        tap("day-safe")
        tap("day-$choice")
        rule.waitUntil(10_000) { rule.onAllNodesWithTag("day-apply").fetchSemanticsNodes().size == 1 }
        rule.onNodeWithText("不能同时用$label", substring = true)
            .assertTextContains("保存后，今天不能再练正式课", substring = true)
        noLessonOrPublishHint()
        assertTrue(attempts.isEmpty())
        tap("day-apply")
        rule.waitUntil(10_000) {
            rule.onAllNodesWithText("今天已保存的限制只允许其他版本", substring = true).fetchSemanticsNodes().size == 1
        }
        assertEquals(setOf(choice), attempts.single().yes)
        noLessonOrPublishHint()
        tap("day-edit")
        tap("day-safe")
        tap("day-arrange")
        rule.onNodeWithTag("day-result").assertTextContains("今天不能练正式课", substring = true)
        rule.onNodeWithText("今天已保存的限制只允许其他版本", substring = true).assertExists()
        noLessonOrPublishHint()
        assertTrue(starts.isEmpty())
    }

    @Test fun correctingAnUnsavedChoiceStillRequiresRecoveryConfirmationForTheHalfLesson() {
        show(recoverySample(half = true))
        tap("day-safe")
        tap("day-tired")
        rule.waitUntil(10_000) { rule.onAllNodesWithTag("day-apply").fetchSemanticsNodes().size == 1 }
        tap("day-tired")
        tap("day-arrange")
        rule.onNodeWithTag("day-result").assertTextContains("半量课", substring = true)
        rule.onNodeWithTag("day-start").assertIsNotEnabled()
        absent("warmup-confirm")
        tap("day-recover-adult")
        rule.onNodeWithTag("warmup-confirm").assertIsEnabled()
        rule.onNodeWithTag("day-start").assertIsNotEnabled()
        assertTrue(attempts.isEmpty())
    }

    @Test fun halfLessonHelpPointsToTheCurrentPublishingModeAndNeverStartsAFullLesson() {
        val recovery = Recovery("original", LocalDate.parse(today.date).minusDays(1).toString(), "adult")
        val state = today.copy(recoveries = listOf(recovery))
        show(sample(state = state))
        tap("day-safe")
        tap("day-arrange")
        rule.onNodeWithText("发布跟练课程到手机」核对「半量课」", substring = true)
            .assertTextContains("请管理人和本人", substring = true)
        rule.onNodeWithText("点今天的日期", substring = true).assertDoesNotExist()
        absent("day-start", "warmup-confirm", "day-recover-adult")

        val slot = Assignment("original", today.date, "formal", "A", "batch-A", start = "15:00", end = "17:00")
        rule.runOnIdle { current = sample(state = state.copy(calendar = PlanCalendar(true, false, listOf(slot)))) }
        tap("day-safe")
        tap("day-arrange")
        rule.onNodeWithText("点今天的日期，核对「半量安排」。管理人发布后回手机点「刷新」", substring = true).assertExists()
        rule.onNodeWithText("发布跟练课程到手机", substring = true).assertDoesNotExist()
        absent("day-start", "warmup-confirm", "day-recover-adult")
    }

    @Test fun textOnlyDayDoesNotRepeatTheSameExplanationOrCountATraining() {
        show(sample().copy(rows = emptyList()))
        tap("day-safe")
        tap("day-arrange")
        rule.onNodeWithText("暂无可播放的课。记录当天情况不算训练。").assertExists()
        rule.onNodeWithText("还没有可播放的课", substring = true).assertDoesNotExist()
        rule.onNodeWithTag("day-text").assertIsEnabled()
        absent("day-start", "warmup-confirm")
    }

    private fun splitAfterSaving(product: String = "18-39岁-居家版", originalStretch: Boolean = false): Sample {
        val start = Start("first", "p1", "batch-A", "", false, 1, 2)
        val base = sample(product, state = today.copy(calendar = pilot.copy(pilot = product == "18-39岁-居家版"), starts = listOf(start),
            completedStartIds = listOf(start.id), closedStartIds = listOf(start.id)), week = if (originalStretch) 2 else null)
        val original = base.rows.first()
        val sequence = StretchSequence("样例", emptyList(), listOf(StretchStep("手动项", "按原文核对")))
        val spec = if (originalStretch || base.view.spec.age == "a13") base.view.spec else base.view.spec.copy(stretches = mapOf("A" to sequence),
            schedule = base.view.spec.schedule?.copy(guideVariants = listOf("")))
        return base.copy(view = base.view.copy(spec = spec), rows = (1..2).map { part ->
            val key = "p$part"
            val course = dayJson.decodeFromString<DeliveryEnvelopeDto>(original.envelopeJson)
            val env = course.copy(snapshotHash = key, course = course.course.copy(id = key,
                source = course.course.source.copy(plan = "yangxia.plans/1", type = "标准", segment = 1),
                coaching = CoachingDto(part = PartDto(part, 2))))
            original.copy(part = part, parts = 2, courseRecordId = key, courseId = key, snapshotHash = key,
                envelopeJson = dayJson.encodeToString(env))
        })
    }

    private fun savedFirst(requested: Boolean) = SavedPractice(
        "已留在手机", "one", "fixture", today.date, "first", "p1", "p1", 2, requested, result = SaveResult.PENDING,
    )

    @Test fun undatedStretchChecksOnlyTheSavedPartOnThisLocalDate() {
        val original = splitAfterSaving(originalStretch = true)
        val v = original.view
        val yesterday = LocalDate.parse(v.date).minusDays(1).toString()
        val undated = PlanCalendar(false, false, emptyList(), weekStart = yesterday)
        val old = v.guideEvent(original.rows.first(), "stretch").copy(date = yesterday)
        val pending = PendingDay(old.id, v.profileId, v.cache.owner, dayJson.encodeToString(old), 0L, true)
        val assets = InstrumentationRegistry.getInstrumentation().targetContext.assets
        val js = QuickJsTimelineProvider({ assets.open("player-runtime.js").bufferedReader().use { it.readText() } })
        val rules = DayRules(js)
        fun loaded(plan: PlanCalendar, queue: List<PendingDay> = emptyList()): Sample {
            val cache = v.cache.copy(state = dayJson.encodeToString(v.state.copy(calendar = plan)))
            return original.copy(view = runBlocking { rules.view(cache, v.date, queue, emptyList()) }, pending = queue)
        }
        val previous = undated.copy(stretched = listOf("p1"))
        val (legacy, todayOnly, confirmed) = try {
            Triple(loaded(previous), loaded(undated.copy(stretchedOn = v.date), listOf(pending)),
                loaded(previous.copy(stretchedOn = v.date)))
        } finally { js.close() }
        writes.justSaved = savedFirst(false)
        show(legacy)
        rule.onNodeWithTag("stretch-date-unverified").assertTextContains("已做的不用重做", substring = true)
        rule.onNodeWithText("本次练后整理已记录").assertDoesNotExist()
        absent("practice-guide", "stretch-open", "guide-manual-complete")
        rule.onNodeWithTag("practice-next").assertIsEnabled()
        tap("stretch-date-refresh")
        assertEquals(1, readBacks)
        assertTrue(checkNotNull(current).events.isEmpty())
        // 刷新后，昨天的同号待传不能盖住这次入口。
        rule.runOnIdle { current = todayOnly }
        absent("stretch-date-unverified", "stretch-date-refresh")
        rule.onNodeWithText("本次练后整理已存本机，待传").assertDoesNotExist()
        tap("practice-guide")
        tap("guide-manual-complete")
        val saved = checkNotNull(current)
        assertEquals(listOf(yesterday, v.date), saved.events.map { it.date })
        val event = saved.events.last()
        assertEquals("stretch", event.guide)
        assertEquals("p1", event.guideCourseRecordId)
        todayOnly.view.verifyPhase(event, todayOnly.rows)
        assertTrue(runCatching { saved.view.verifyPhase(event, saved.rows) }.isFailure)
        assertTrue(runCatching { legacy.view.verifyPhase(event, legacy.rows) }.isFailure)
        rule.onNodeWithText("本次练后整理已存本机，待传").assertExists()
        absent("practice-guide", "guide-manual-complete")
        rule.runOnIdle { current = confirmed }
        rule.onNodeWithText("本次练后整理已记录").assertExists()
        absent("practice-guide", "stretch-date-unverified", "guide-manual-complete")
        rule.onNodeWithTag("practice-next").assertIsEnabled()
        assertTrue(starts.isEmpty() && activityActions.isEmpty())
    }

    @Test fun legStretchUsesTheSavedPartNotASecondRecoveryOrTheNextPart() {
        val original = splitAfterSaving(originalStretch = true)
        val last = original.view.spec.stretches.getValue("A").steps.last()
        writes.justSaved = savedFirst(false)
        show(original, offline = true, speechDevice = DevicePrefs(cueVol = 0))
        tap("practice-guide")
        tap("stretch-preview-open")
        rule.onNodeWithText("先侧身坐起来", substring = true).assertExists()
        rule.onNodeWithText("跟练取 20 秒", substring = true).assertExists()
        rule.onNodeWithTag("stretch-preview-0").assertTextContains("腿臀拉伸", substring = true)
            .assertTextContains("3 分钟 20 秒", substring = true)
        rule.onNodeWithTag("stretch-preview-1").assertTextContains("50 秒", substring = true)
        tap("stretch-preview-0")
        tap("preview-alternative-髋屈肌 · 跪姿弓步")
        rule.onNodeWithTag("recovery-alternative-title").assertTextEquals("站姿弓步 · 每侧 20 秒")
        tap("stretch-preview-1")
        rule.onNodeWithText(last.text, substring = true).assertExists()
        absent("stretch-preview-2", "stretch-timer", "calendar-recovery-done")
        tap("stretch-preview-close")
        tap("stretch-open")
        rule.onNodeWithTag("stretch-chapter").assertTextContains("腿臀拉伸", substring = true)
        rule.onNodeWithTag("stretch-silent").assertTextContains("到时不响铃", substring = true)
        tap("stretch-timer")
        waitForManualSide(20)
        tap("stretch-exit")
        assertTrue(checkNotNull(current).events.isEmpty() && activityActions.isEmpty())
        tap("guide-manual-complete")
        val done = checkNotNull(current)
        val event = done.events.single()
        original.view.verifyPhase(event, original.rows)
        assertEquals("stretch", event.guide)
        assertEquals("p1", event.guideCourseRecordId)
        assertNull(event.recoveryAssignmentId)
        assertEquals(listOf("p1"), done.view.state.calendar?.stretched)
        assertEquals(original.view.state.starts, done.view.state.starts)
        assertTrue(starts.isEmpty())
        assertEquals(setOf("p1"), done.view.pendingStretchCourseIds)
        rule.onNodeWithText("本次练后整理已存本机，待传").assertExists()
        rule.onNodeWithText("本次练后整理已记录").assertDoesNotExist()
        absent("stretch-open", "guide-manual-complete", "calendar-recovery-done")

        // 收件后的当天快照确认同一部分。整理入口保持关闭，不重复写入完成。
        val accepted = original.view.state.copy(calendar = pilot.copy(stretched = listOf("p1")))
        val cache = original.view.cache
        rule.runOnIdle {
            current = original.copy(view = original.view.copy(state = accepted,
                cache = cache.copy(state = dayJson.encodeToString(accepted), version = cache.version + 1)))
        }
        rule.onNodeWithText("本次练后整理已记录").assertExists()
        rule.onNodeWithText("本次练后整理已存本机，待传").assertDoesNotExist()
        absent("stretch-open", "guide-manual-complete", "calendar-recovery-done")
        assertTrue(starts.isEmpty() && activityActions.isEmpty() && checkNotNull(current).events.isEmpty())
    }

    @Test fun savingForLaterLocatesTheOriginalPartAndNeverStartsFromTheReceipt() {
        writes.justSaved = savedFirst(false)
        show(splitAfterSaving(), offline = true)
        rule.onNodeWithTag("day-slot-original").assertTextContains("已记录 1／2 部分", substring = true)
        absent("day-safe", "day-start", "warmup-confirm")
        tap("practice-guide")
        rule.onNodeWithText("已保存第 1 部分").assertIsDisplayed()
        absent("day-safe", "day-start", "warmup-confirm")
        tap("practice-next")
        rule.onNodeWithText("继续第 2 部分前，身体有变化吗？").assertIsDisplayed()
        rule.onNodeWithTag("day-selected-slot").assertTextContains("腿臀训练", substring = true)
            .assertTextContains("共 2 部分", substring = true)
        rule.onNodeWithTag("day-selected-slot").assert(!hasText("第 1 部分", substring = true))
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        assertTrue(starts.isEmpty())
        assertTrue(attempts.isEmpty())
        rule.runOnIdle { todayVisible = false }
        rule.runOnIdle { writes.justSaved = null; todayVisible = true }
        rule.onNodeWithTag("practice-next").assertIsEnabled()
        absent("day-safe", "day-start", "warmup-confirm")
        tap("day-slot-original")
        rule.onNodeWithTag("day-safe").assertIsEnabled()
    }

    @Test fun nextPartShortcutRechecksTheSnapshotAndStopsOnMissingLessonOrPause() {
        val initial = splitAfterSaving()
        writes.justSaved = savedFirst(true)
        show(initial)
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        rule.onNodeWithTag("practice-next").assertIsEnabled()
        absent("day-start")
        rule.runOnIdle { current = initial.copy(rows = initial.rows.take(1)) }
        rule.onNodeWithTag("practice-problem").assertTextContains("第 2 部分", substring = true)
            .assertTextContains("排课中心 → 本周 → ${today.date}", substring = true)
        absent("practice-next", "day-safe", "practice-guide", "day-start")
        tap("practice-refresh")
        assertEquals(1, readBacks)
        rule.runOnIdle { current = initial.copy(rows = listOf(initial.rows.first().copy(status = "invalidated"))) }
        rule.onNodeWithTag("practice-problem").assertTextContains("原课已作废", substring = true)
        rule.runOnIdle { current = initial; writes.justSaved = savedFirst(true).copy(snapshot = "other") }
        rule.onNodeWithTag("practice-problem").assertTextContains("核对第 2 部分", substring = true)
        absent("practice-next", "practice-guide", "day-safe")
        rule.runOnIdle { current = initial.copy(view = initial.view.copy(state = initial.view.state.copy(calendar = pilot.copy(paused = true)))) }
        rule.onNodeWithTag("practice-problem").assertTextContains("恢复条件", substring = true)
        absent("practice-next", "day-start", "practice-guide")
        assertTrue(starts.isEmpty())
        assertTrue(attempts.isEmpty())
    }

    @Test fun missingStretchKeepsTheOriginalExplanationAndASeparateNextCheck() {
        val initial = splitAfterSaving()
        writes.justSaved = savedFirst(false)
        show(initial.copy(view = initial.view.copy(spec = initial.view.spec.copy(stretches = emptyMap()))))
        rule.onNodeWithText("本版本缺少对应整理", substring = true).assertExists()
        rule.onNodeWithTag("practice-next").assertIsEnabled()
        absent("practice-guide", "day-safe", "day-start", "stretch-open")
        tap("practice-next")
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        assertTrue(starts.isEmpty())
    }

    @Test fun guideAlreadyRecordedAndAnUnconfirmedSymptomDoNotOfferTheWrongAction() {
        val initial = splitAfterSaving()
        val stretched = initial.view.state.copy(calendar = pilot.copy(stretched = listOf("p1")))
        writes.justSaved = savedFirst(true)
        show(initial.copy(view = initial.view.copy(state = stretched)))
        rule.onNodeWithText("本次练后整理已记录").assertExists()
        rule.onNodeWithTag("practice-next").assertIsEnabled()
        absent("practice-guide", "day-start")
        rule.runOnIdle { writes.justSaved = savedFirst(true).copy(unconfirmed = true, notice = "补报待核对") }
        absent("practice-guide", "practice-next", "day-start", "day-safe")
        rule.onNodeWithTag("day-report").assertIsEnabled()
    }

    private val previousDay get() = LocalDate.parse(today.date).minusDays(1).toString()

    private fun painReceipt(late: Boolean, missed: Boolean = false): SavedPractice {
        val stamp = previousDay + "T15:59:00Z"
        return WorkoutSessionState(
            profileId = "one", originalOwner = "fixture", originalTimezone = "Asia/Shanghai",
            courseRecordId = "prior", courseSnapshotHash = "prior", startEventId = "prior-start", startedAtIso = stamp,
        ).savedPractice(SaveResult.SYNCED, completed = false, requested = false, leftDay = late,
            reported = true, unconfirmed = missed, now = Instant.parse(stamp).plusSeconds(if (late) 120L else 0L))
    }

    @Test fun aRecordedPriorDayReportDoesNotDisableANewDaysSlotAfterMidnight() {
        writes.justSaved = painReceipt(late = false)
        val original = today.copy(date = previousDay, symptoms = Symptoms(pain = true), blocked = true, decision = "今天不练")
        show(sample(state = original), withReceipt = true)
        rule.onNodeWithText("请核对原训练日的不适记录", substring = true).assertExists()
        absent("day-safe", "day-start")
        rule.runOnIdle { current = sample(state = today.copy(calendar = pilot)) }
        rule.onNodeWithText("请核对原训练日的不适记录", substring = true).assertDoesNotExist()
        rule.onNodeWithText("记录仍归原训练日", substring = true).assertExists()
        tap("day-slot-original")
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        absent("day-start", "practice-guide", "practice-next")
        assertTrue(starts.isEmpty())
    }

    @Test fun aLateSummaryUsesTodaysRestrictionsAndKeepsUnverifiedReportsBlocked() {
        writes.justSaved = painReceipt(late = true)
        val normal = today.copy(calendar = pilot)
        show(sample(state = normal), withReceipt = true)
        tap("day-slot-original")
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        rule.onNodeWithText("请核对原训练日的不适记录", substring = true).assertDoesNotExist()
        rule.runOnIdle { current = sample(state = normal.copy(medicalIds = listOf("unresolved"))) }
        rule.onNodeWithText("核对本次医生同意", substring = true).assertExists()
        absent("day-safe", "day-start", "day-slot-original")
        rule.runOnIdle {
            current = sample(state = normal)
            writes.justSaved = painReceipt(late = true, missed = true)
        }
        rule.onNodeWithText("补报还需核对", substring = true).assertExists()
        rule.onNodeWithTag("day-report").assertIsEnabled()
        absent("day-safe", "day-start", "day-slot-original", "day-move", "practice-next", "practice-guide")
        assertTrue(starts.isEmpty())
    }

    @Test fun aMissingSecondPartCannotBeReplacedByAnotherVersion() {
        val start = Start("one", "original", "batch-A", "short", false, 1, 2)
        val model = sample(state = today.copy(starts = listOf(start), completedStartIds = listOf(start.id), closedStartIds = listOf(start.id)))
        show(model.copy(rows = listOf(model.rows.first())))
        rule.onNodeWithTag("practice-problem").assertTextContains("各部分要用同一版本", substring = true)
        rule.onNodeWithTag("practice-refresh").assertIsEnabled()
        absent("day-safe", "day-start", "warmup-confirm", "practice-next")
    }

    @Test fun reportsAreLinkedUsingTheirOwnNumbersAndActualDates() {
        val report = "report-12345678"
        show(sample("65岁以上-椅子辅助版", state = today.copy(fallIds = listOf(report))))
        rule.onNodeWithText("摔倒报告 · 12345678").assertExists()
        rule.onNodeWithText("先同步所有设备，请管理人和本人按网页「排课中心」的待办顺序核对", substring = true)
            .assertTextContains("先完成重筛，再核对摔倒触发评估", substring = true)
        rule.onNodeWithText("未关联的报告请到「评估与复盘 → 评估 → 触发 → 核对手机报告」选对应编号", substring = true)
            .assertTextContains("按实际发生日期填写，已有对应评估可直接关联", substring = true)
        absent("day-start", "day-safe", "warmup-confirm")
        val recovery = Recovery("ill-87654321", LocalDate.parse(today.date).minusDays(1).toString(), "senior")
        rule.runOnIdle { current = sample("65岁以上-椅子辅助版", state = today.copy(recoveries = listOf(recovery))) }
        rule.onNodeWithText("病后报告 · 87654321").assertExists()
        rule.onNodeWithText("已关联的不用重做，按待办继续。", substring = true).assertExists()
        rule.onNodeWithText("先完成重筛，再核对摔倒触发评估", substring = true).assertDoesNotExist()
        absent("day-start", "day-safe", "warmup-confirm")
    }

    @Test fun lunchExplainsSilentEndBeforeStartingAndDoesNotRegisterAnActivity() {
        val lunch = Assignment("noon", today.date, "recovery", relaxId = "lunch", start = "12:00", end = "12:30")
        val plan = pilot.copy(assignments = listOf(lunch))
        show(sample(state = today.copy(calendar = plan)), speechDevice = DevicePrefs(cueVol = 0, vibrate = false))
        tap("day-safe")
        tap("day-arrange")
        rule.onNodeWithTag("relax-end-notice").assertTextContains("到点提示音已关", substring = true)
            .assertTextContains("到点振动独立", substring = true)
        rule.onNodeWithText("走路时收好手机，注意看路。").assertExists()
        rule.onNodeWithText("计时 15 分钟").assertIsEnabled()
        rule.onNodeWithText("单声吸气", substring = true).assertDoesNotExist()
        absent("relax-stop")
        assertTrue(activityActions.isEmpty() && additions.isEmpty())
    }

    @Test fun anotherActivityRechecksCurrentStateWithoutResettingOnAnOrdinaryRefresh() {
        val lunch = Assignment("noon", today.date, "recovery", relaxId = "lunch", start = "12:00", end = "12:30")
        val night = Assignment("night", today.date, "recovery", relaxId = "walk", start = "20:00", end = "20:30")
        val plan = pilot.copy(assignments = listOf(lunch, night))
        show(sample(state = today.copy(calendar = plan)))
        tap("day-slot-noon")
        tap("day-safe")
        tap("day-arrange")
        rule.runOnIdle { current = sample(state = today.copy(calendar = plan.copy(hintDate = today.date))) }
        rule.onNodeWithTag("day-result").assertExists()
        absent("day-safe")
        rule.runOnIdle { current = sample(state = today.copy(calendar = plan.copy(assignments = listOf(lunch.copy(completed = true), night)))) }
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        absent("day-result", "day-arrange", "calendar-recovery-done")
        tap("day-safe")
        tap("day-arrange")
        rule.onNodeWithTag("calendar-recovery-done").assertExists()
        assertTrue(attempts.isEmpty() && starts.isEmpty())
    }

    // 活动编号刻意不同于选项编号，不能把一条引导记到午间或临时放松。
    private val stretchSlot = Assignment("evening", today.date, "recovery", relaxId = "stretch", start = "20:00", end = "20:20")

    private fun stretchDay(status: String? = null): Sample {
        val noon = Assignment("noon", today.date, "recovery", relaxId = "lunch", start = "12:40", end = "12:55")
        val plan = pilot.copy(assignments = listOf(noon, stretchSlot.copy(activityState = status)))
        return sample(state = today.copy(calendar = plan), week = 2)
    }

    private fun selectStretch() {
        tap("day-slot-evening")
        tap("day-safe")
        tap("day-arrange")
    }

    // 使用原定秒数和真实前台计时。时间到只能提示回位，不能默认本人已经换侧或完成。
    private fun waitForManualSide(seconds: Int) {
        rule.onNodeWithText("秒 / 共 $seconds 秒").assertExists()
        rule.waitUntil((seconds + 10) * 1000L) {
            rule.onAllNodes(hasTestTag("stretch-next") and isEnabled()).fetchSemanticsNodes().size == 1
        }
        rule.onNodeWithTag("stretch-return-hint").assertTextContains("换另一侧", substring = true)
        rule.onNodeWithTag("stretch-next").assertTextContains("换侧")
        assertTrue(checkNotNull(current).events.isEmpty())
        tap("stretch-next")
        rule.onNodeWithTag("stretch-timer").assertTextContains("就位后开始")
        rule.onNodeWithText("秒 / 共 $seconds 秒").assertExists()
        absent("stretch-next", "stretch-return-hint")
    }

    @Test fun stretchTimerPausesAndWaitsForTheOtherSide() {
        show(stretchDay(), offline = true, speechDevice = DevicePrefs(voiceVol = 0, cueVol = 30, breathVol = 0))
        selectStretch()
        tap("stretch-open")
        tap("stretch-timer")
        rule.waitUntil(8_000) {
            rule.onAllNodes(hasText("30") and hasAnyAncestor(isDialog())).fetchSemanticsNodes().isEmpty()
        }
        tap("stretch-timer")
        rule.onNodeWithTag("stretch-timer").assertTextContains("继续")
        absent("stretch-silent", "stretch-next")
        tap("stretch-timer")
        waitForManualSide(30)
        tap("stretch-exit")
        assertTrue(checkNotNull(current).events.isEmpty() && activityActions.isEmpty())
    }

    @Test fun stretchPreviewDoesNotStartOrCompleteEitherSlot() {
        val model = stretchDay()
        show(model)
        selectStretch()
        tap("stretch-preview-open")
        val steps = model.view.spec.stretches.getValue("rest").steps
        rule.onNodeWithText("先侧身坐起来", substring = true).assertExists()
        val chapters = listOf("下肢灵活性 · 5 分钟", "背部与手臂 · 3 分钟", "放松整理 · 4 分钟")
        val examples = listOf(steps[0].text, steps[8].text, "婴儿式。跪坐，上身趴下双臂前伸，额头触地。")
        chapters.forEachIndexed { i, title ->
            val tag = "stretch-preview-$i"
            rule.onNodeWithTag(tag).assertTextContains(title, substring = true)
            tap(tag)
            for ((j, example) in examples.withIndex()) {
                val text = rule.onNodeWithText(example, substring = j == 2)
                if (i == j) text.assertExists() else text.assertDoesNotExist()
            }
        }
        rule.onNodeWithText("两项合计 4 分钟，自行换项", substring = true).assertExists()
        rule.onNodeWithText("照上一项", substring = true).assertDoesNotExist()
        absent("stretch-timer", "stretch-next", "stretch-reading-open")
        tap("stretch-preview-close")
        assertTrue(activityActions.isEmpty() && starts.isEmpty() && writes.localStarts.isEmpty())
        assertEquals(model, current)
        tap("calendar-recovery-done")
        val done = checkNotNull(current)
        assertEquals(stretchSlot.id, done.events.single().recoveryAssignmentId)
        assertNull(done.events.single().guide)
        assertNull(done.events.single().relaxIds)
        assertEquals(listOf(stretchSlot.id), done.view.state.appointments.filter { it.completed }.map { it.id })
        assertTrue(activityActions.isEmpty() && starts.isEmpty())
    }

    @Test fun stretchPreviewClosesWhenTheOriginalSlotEndsElsewhere() {
        show(stretchDay())
        selectStretch()
        tap("stretch-preview-open")
        tap("stretch-preview-2")
        rule.runOnIdle { current = stretchDay("skipped") }
        absent("stretch-preview-close", "stretch-preview-open", "stretch-timer", "stretch-open", "calendar-recovery-done")
        assertTrue(activityActions.isEmpty() && checkNotNull(current).events.isEmpty())
    }

    @Test fun stretchExitRechecksOriginalSlotAndOnlyConfirmedEndClosesIt() {
        show(stretchDay(), activityReply = { _, slot, action ->
            check(slot.id == stretchSlot.id)
            val next = stretchDay(when (action) {
                "start" -> "started"
                "skip" -> "skipped"
                else -> error(action)
            })
            current = next
            next.view
        })
        selectStretch()
        repeat(2) {
            tap("stretch-open")
            tap("stretch-timer")
            rule.onNodeWithTag("stretch-chapter").assertTextContains("下肢灵活性", substring = true)
            if (it == 1) rule.onNodeWithTag("stretch-return-note").assertTextContains("不用重做", substring = true)
            tap("stretch-exit")
            absent("stretch-timer", "stretch-next")
            rule.onNodeWithTag("stretch-no-credit").assertTextContains("还没记完成", substring = true)
                .assertTextContains("按章节查看", substring = true)
            rule.onNodeWithTag("stretch-preview-open").assertIsEnabled()
            rule.onNodeWithTag("skip-evening").assertTextContains("结束这次，不记完成")
            rule.onNodeWithTag("stretch-open").assertTextContains("重新打开引导", substring = true)
            assertTrue(checkNotNull(current).events.isEmpty())
        }
        tap("skip-evening")
        tap("skip-confirm")
        assertEquals(listOf("start", "start", "skip").map { stretchSlot.id to it }, activityActions)
        assertTrue(starts.isEmpty() && checkNotNull(current).events.isEmpty())
        absent("stretch-open", "skip-evening", "calendar-recovery-done")
        rule.onNodeWithTag("day-slot-noon").assertIsEnabled()
    }

    @Test fun stretchStartedElsewhereCannotResumeAfterARejectedRecheck() {
        show(stretchDay("started"), activityReply = { _, _, _ -> throw java.io.IOException("由另一台设备开始") })
        tap("day-safe")
        tap("day-arrange")
        tap("stretch-open")
        rule.onNodeWithTag("check-activity-evening").assertIsEnabled()
        absent("stretch-timer", "stretch-open", "calendar-recovery-done", "skip-evening")
        assertEquals(listOf(stretchSlot.id to "start"), activityActions)
        assertTrue(checkNotNull(current).events.isEmpty())
    }

    @Test fun offlineStretchExitIsLocalAndCannotCloseOrConfirmAnotherSlot() {
        show(stretchDay(), offline = true)
        selectStretch()
        tap("stretch-open")
        tap("stretch-exit")
        rule.onNodeWithTag("stretch-no-credit").assertTextContains("联网核对", substring = true)
            .assertTextContains("按章节查看", substring = true)
        rule.onNodeWithTag("stretch-preview-open").assertIsEnabled()
        rule.onNodeWithTag("skip-evening").assertTextContains("结束这次，不记完成").assertIsNotEnabled()
        assertEquals(setOf(stretchSlot.id), writes.localStarts[checkNotNull(current).view.identity])
        assertTrue(activityActions.isEmpty() && checkNotNull(current).events.isEmpty())
        tap("calendar-recovery-done")
        assertEquals(stretchSlot.id, checkNotNull(current).events.single().recoveryAssignmentId)
        assertTrue(activityActions.isEmpty() && starts.isEmpty())
    }

    @Test fun stretchPainStopsTheGuideWithoutCreditingAnyActivity() {
        show(stretchDay(), offline = true)
        selectStretch()
        tap("stretch-open")
        tap("stretch-timer")
        tap(hasText("疼痛") and hasAnyAncestor(isDialog()))
        val report = checkNotNull(current).events.single()
        assertEquals(Symptoms(pain = true), report.symptoms)
        assertNull(report.recoveryAssignmentId)
        assertNull(report.guide)
        assertTrue(checkNotNull(current).view.state.cannotRelax)
        absent("stretch-timer", "stretch-next", "stretch-open", "calendar-recovery-done")
        assertTrue(activityActions.isEmpty() && starts.isEmpty())
    }

    @Test fun fridayRegistrationWaitsForTheStartedSlotThenOpensOnce() {
        val date = "2026-11-06"
        val slot = Assignment("friday", date, "recovery", relaxId = "stretch", start = "20:00",
            end = "20:20", elective = "full-stretch")
        val plan = pilot.copy(assignments = listOf(slot), templateHash = "sample", weekStart = "2026-11-02",
            weekEnd = "2026-11-08", fridayRecoveryOn = date, fridayRecoveryOwnerOn = date)
        fun snapshot(cal: PlanCalendar) = sample(week = 2, state = today.copy(date = date, calendar = cal))
        val waiting = snapshot(plan.copy(pendingStartId = slot.id))
        val started = snapshot(plan.copy(assignments = listOf(slot.copy(activityState = "started"))))
        val receipt = kotlinx.coroutines.CompletableDeferred<DayView>()
        show(snapshot(plan), activityReply = { _, item, action ->
            check(item == slot && action == "start")
            current = waiting
            receipt.await()
        })
        tap("day-safe")
        tap("day-arrange")
        absent("calendar-recovery-done")
        tap("stretch-open")
        rule.onNodeWithTag("stretch-open").assertIsNotEnabled()
        rule.runOnIdle { receipt.complete(started.view) }
        rule.waitForIdle()
        absent("stretch-timer", "recovery-manual", "calendar-recovery-done")
        rule.runOnIdle { current = started }
        rule.waitUntil(10_000) { rule.onAllNodesWithTag("recovery-manual").fetchSemanticsNodes().size == 1 }
        tap("stretch-exit")
        assertEquals(listOf(slot.id to "start"), activityActions)
        assertTrue(checkNotNull(current).events.isEmpty() && starts.isEmpty())
    }

    @Test fun oneTapOpensStretchWhenTheStartedDayReachesTheScreenAfterTheReceipt() {
        val stretch = Assignment("stretch", today.date, "recovery", relaxId = "stretch", start = "12:00", end = "13:00")
        val plan = pilot.copy(assignments = listOf(stretch))
        val waiting = sample(state = today.copy(calendar = plan.copy(pendingStartId = stretch.id)))
        val started = sample(state = today.copy(calendar = plan.copy(assignments = listOf(stretch.copy(activityState = "started")))))
        val receipt = kotlinx.coroutines.CompletableDeferred<DayView>()
        show(sample(state = today.copy(calendar = plan)), activityReply = { _, item, action ->
            check(item == stretch && action == "start")
            current = waiting
            receipt.await()
        })
        tap("day-safe")
        tap("day-arrange")
        tap("stretch-open")
        rule.onNodeWithTag("stretch-open").assertIsNotEnabled()
        // 仓库已返回开始回执，页面还停在待核缓存，不能丢掉原来这次点击。
        rule.runOnIdle { receipt.complete(started.view) }
        rule.waitForIdle()
        absent("stretch-timer", "stretch-next")
        rule.runOnIdle { current = started }
        rule.waitUntil(10_000) {
            rule.onAllNodes((hasTestTag("stretch-timer") or hasTestTag("stretch-next")) and isEnabled()).fetchSemanticsNodes().size == 1
        }
        tap(hasText("提前结束"))
        assertEquals(listOf(stretch.id to "start"), activityActions)
        assertTrue(checkNotNull(current).events.isEmpty() && starts.isEmpty())
    }

    @Test fun ordinaryStretchReceiptAfterLeavingWaitsForManualReopenOfTheSameSlot() {
        val original = stretchDay()
        val waiting = checkNotNull(original.view.state.calendar).copy(pendingStartId = stretchSlot.id)
        val started = stretchDay("started")
        val receipt = kotlinx.coroutines.CompletableDeferred<Unit>()
        val checked = mutableListOf<Assignment>()
        show(original, activityReply = { _, slot, action ->
            check(action == "start" && slot.id == stretchSlot.id)
            checked += slot
            if (slot.activityState == null) {
                current = sample(state = today.copy(calendar = waiting), week = 2)
                receipt.await()
                current = started
            }
            started.view
        })
        selectStretch()
        tap("stretch-open")
        rule.onNodeWithTag("stretch-open").assertIsNotEnabled()
        val scenario = rule.activityRule.scenario
        scenario.moveToState(androidx.lifecycle.Lifecycle.State.STARTED)
        scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
        receipt.complete(Unit)
        rule.waitUntil(10_000) {
            rule.onAllNodes(hasTestTag("stretch-open") and hasText("重新打开引导") and isEnabled())
                .fetchSemanticsNodes().size == 1
        }
        absent("stretch-timer", "stretch-next", "stretch-exit", "check-activity-evening")
        rule.onNodeWithTag("stretch-no-credit").assertTextContains("还没记完成", substring = true)
        rule.onNodeWithTag("skip-evening").assertTextContains("结束这次，不记完成")
        assertEquals(listOf(stretchSlot), checked)

        // 手动重开仍需联网核实原设备，只核对同一已开始的时段，不登记第二次开始。
        tap("stretch-open")
        rule.onNodeWithTag("stretch-timer").assertTextEquals("就位后开始")
        tap("stretch-exit")
        assertEquals(listOf(stretchSlot, stretchSlot.copy(activityState = "started")), checked)
        assertTrue(starts.isEmpty() && checkNotNull(current).events.isEmpty() && writes.localStarts.isEmpty())
    }

    @Test fun offlineGuideOnlyResetsAnswersAfterItsOwnEndIsConfirmed() {
        val stretch = Assignment("stretch", today.date, "recovery", relaxId = "stretch", start = "12:00", end = "13:00")
        val night = Assignment("night", today.date, "recovery", relaxId = "walk", start = "20:00", end = "20:30")
        fun slots(first: Assignment) = sample(state = today.copy(calendar = pilot.copy(assignments = listOf(first, night))))
        show(slots(stretch), offline = true)
        tap("day-slot-stretch")
        tap("day-safe")
        tap("day-arrange")
        tap("stretch-open")
        rule.waitUntil(10_000) {
            rule.onAllNodes((hasTestTag("stretch-timer") or hasTestTag("stretch-next")) and isEnabled()).fetchSemanticsNodes().size == 1
        }
        tap(hasText("提前结束"))
        absent("day-move")
        rule.onNodeWithText("改期前，请先核对离线开始的活动", substring = true).assertExists()
        rule.onNodeWithTag("day-result").assertExists()
        rule.onNodeWithTag("skip-stretch").assertTextContains("结束这次，不记完成")
        rule.onNodeWithTag("skip-night").assertTextContains("只跳过这次")
        assertTrue(checkNotNull(current).events.isEmpty() && activityActions.isEmpty())
        // 重新联网后，这次引导的结束回执没有中间的 started 状态。
        rule.runOnIdle { current = slots(stretch.copy(activityState = "skipped")) }
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        absent("day-result", "day-arrange", "calendar-recovery-done", "skip-stretch")
        rule.onNodeWithTag("day-move").assertIsEnabled()
        assertTrue(attempts.isEmpty() && starts.isEmpty())
    }

    @Test fun skippingAnotherSlotKeepsTheUnsubmittedChoiceAndTheActiveActivity() {
        val lunch = Assignment("noon", today.date, "recovery", relaxId = "lunch", start = "12:00", end = "12:30")
        val night = Assignment("night", today.date, "recovery", relaxId = "walk", start = "20:00", end = "20:30")
        fun withSlots(first: Assignment, second: Assignment) =
            sample(state = today.copy(calendar = pilot.copy(assignments = listOf(first, main, second))))
        show(withSlots(lunch, night))
        tap("day-slot-noon")
        tap("day-safe")
        tap("day-time")
        val skipped = night.copy(activityState = "skipped")
        rule.runOnIdle { current = withSlots(lunch, skipped) }
        rule.onNodeWithTag("day-time").assertIsSelected()
        assertTrue(attempts.isEmpty())
        tap("day-time")
        tap("day-arrange")
        val active = lunch.copy(activityState = "started")
        rule.runOnIdle { current = withSlots(active, night) }
        rule.runOnIdle { current = withSlots(active, skipped) }
        rule.onNodeWithTag("day-result").assertExists()
        absent("day-safe", "day-start")
        rule.runOnIdle { current = withSlots(lunch.copy(activityState = "skipped"), skipped) }
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        absent("day-result", "day-start")
    }

    private fun afterMain(): Sample {
        val start = Start("done", "lesson-A-", "batch-A", "", false, 1, 1)
        val night = Assignment("night", today.date, "recovery", relaxId = "walk", start = "20:00", end = "20:30")
        val plan = pilot.copy(assignments = listOf(main.copy(completed = true), night))
        return sample(state = today.copy(calendar = plan, starts = listOf(start),
            completedStartIds = listOf(start.id), closedStartIds = listOf(start.id)))
    }

    private fun savedMain() = SavedPractice(
        "已留在手机", "one", "fixture", today.date, "done", "lesson-A-", "lesson-A-", null, false,
        result = SaveResult.PENDING,
    )

    @Test fun missingMainCourseDoesNotHideTheIndependentWalkCheckOrTheRefreshAction() {
        val original = afterMain()
        writes.justSaved = savedMain()
        show(original.copy(rows = emptyList()), offline = true, withReceipt = true)
        rule.onNodeWithTag("practice-problem").assertExists()
        tap("day-slot-night")
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        tap("practice-refresh")
        assertEquals(1, readBacks)
        rule.runOnIdle { current = original.copy(rows = original.rows.map { it.copy(status = "invalidated") }) }
        rule.onNodeWithTag("practice-problem").assertTextContains("原课已作废", substring = true)
        tap("day-slot-night")
        rule.answerSafety()
        tap("day-arrange")
        rule.onNodeWithTag("calendar-recovery-done").assertExists()
        absent("day-start", "practice-next", "stretch-open")
        assertTrue(starts.isEmpty())
        rule.runOnIdle { current = original.copy(rows = emptyList(), view = original.view.copy(
            state = original.view.state.copy(symptoms = Symptoms(pain = true), blocked = true))) }
        absent("day-safe", "day-slot-night", "calendar-recovery-done", "day-start")
        rule.onNodeWithTag("day-report").assertIsEnabled()
    }

    @Test fun completedReducedLessonLeavesReportingAvailableWithoutAskingForAnUnavailableWalk() {
        val normal = afterMain().view.state
        fun reduced(variant: String) = sample(state = normal.copy(
            starts = listOf(normal.starts.single().copy(variant = variant, courseRecordId = "lesson-A-$variant")),
            decision = decisionOf(variant), allowedVariants = listOf(variant)))
        show(reduced("short"))
        for (variant in listOf("short", "minimum-push")) {
            rule.runOnIdle { current = reduced(variant) }
            rule.onNodeWithTag("day-remaining-blocked").assertExists()
            rule.onNodeWithTag("day-report").assertIsEnabled()
            absent("day-safe", "day-result", "day-arrange", "day-start", "calendar-recovery-done")
        }
    }

    @Test fun restAfterTheLessonExplainsWhyTheEveningActivityCannotContinue() {
        show(afterMain())
        absent("day-safe")
        tap("day-slot-night")
        rule.answerSafety()
        tap("day-late")
        rule.onNodeWithTag("day-remaining-blocked").assertTextContains("记录保留", substring = true)
        assertEquals("按非训练日过", checkNotNull(current).view.state.decision)
        absent("day-start", "day-arrange", "day-apply", "calendar-recovery-done")
    }

    @Test fun aShorterVersionCannotReplaceACompletedLessonOrTheRemainingWalk() {
        show(afterMain())
        absent("day-safe")
        tap("day-slot-night")
        rule.answerSafety()
        tap("day-time")
        tap("day-apply")
        rule.onNodeWithTag("day-remaining-blocked").assertExists()
        absent("day-start", "day-arrange", "day-result", "calendar-recovery-done")
    }

    @Test fun independentActivityAfterMainLessonIsNotASplitLessonContinuation() {
        show(afterMain())
        absent("day-safe")
        tap("day-slot-night")
        val slot = rule.onNodeWithTag("day-selected-slot").fetchSemanticsNode().positionInRoot.y
        val guide = rule.onNodeWithTag("guide-manual-complete").fetchSemanticsNode().positionInRoot.y
        val safety = rule.onNodeWithTag("day-safe").fetchSemanticsNode().positionInRoot.y
        assertTrue("散步时段和自查之间不能插入主课整理", guide < slot || guide > safety)
        rule.answerSafety()
        absent("day-start", "day-result", "day-move", "calendar-recovery-done")
        rule.onNodeWithTag("day-time").assertIsEnabled()
        tap("day-arrange")
        rule.onNodeWithTag("day-result").assertTextContains("按今天的独立活动安排", substring = true)
        rule.onNodeWithTag("calendar-recovery-done").assertExists()
        absent("day-start")
    }

    @Test fun immediateRestDoesNotResetTheQuestionOrTransferItToAnotherTime() {
        val evening = Assignment("pm", today.date, "recovery", relaxId = "walk", start = "20:00", end = "20:30")
        show(sample(state = today.copy(calendar = pilot.copy(assignments = listOf(main, evening)))))
        tap("day-slot-original")
        tap("day-safe")
        tap("day-sleep")
        rule.waitUntil(10_000) { current?.view?.state?.decision == "按非训练日过" && !busy }
        rule.onNodeWithTag("day-sleep").assertIsNotEnabled()
        absent("day-safe", "day-start", "day-slot-pm", "calendar-recovery-done", "warmup-confirm")
        tap("day-apply")
        rule.onNodeWithTag("day-result").assertTextContains("按非训练日过", substring = true)
        assertEquals(listOf("walk30"), checkNotNull(current).view.state.allowedRelax)
        assertEquals(1, attempts.size)
    }

    @Test fun anUnsettledOfflineWalkNeverOpensTheReducedMainLesson() {
        val lunch = Assignment("mid", today.date, "recovery", relaxId = "lunch", start = "12:00", end = "12:30")
        val model = sample(state = today.copy(calendar = pilot.copy(assignments = listOf(lunch, main))))
        writes.localStarts[model.view.identity] = setOf(lunch.id)
        show(model, offline = true)
        tap("day-safe")
        tap("day-time")
        tap("day-apply")
        rule.waitUntil(10_000) { current?.view?.state?.decision == "精简版" && !busy }
        absent("warmup-confirm", "day-start", "day-slot-original", "day-move")
        rule.onNodeWithTag("skip-mid").assertTextContains("结束这次，不记完成")
        assertTrue(starts.isEmpty())
    }

    private fun failedCompletionRetryOnly(kind: String, guide: String) {
        val slot = Assignment("mid", today.date, "recovery", relaxId = kind, start = "12:00", end = "12:30")
        val plan = PlanCalendar(true, false, listOf(slot), pilot = true)
        val original = sample(state = today.copy(calendar = plan))
        show(original)
        tap("day-safe")
        tap("day-arrange")
        rule.onNodeWithText(guide).assertExists()
        val event = DayEvent(today.date, decision = original.view.state.decision, recoveryAssignmentId = slot.id)
        rule.runOnIdle { writes.failedCompletions[original.view.identity + slot.id] = event }
        rule.onNodeWithText(guide).assertDoesNotExist()
        rule.onNodeWithText("退出登录或关闭应用可能丢失这次填写", substring = true).assertExists()
        absent("skip-mid")
        rule.onNodeWithTag("calendar-recovery-done").assertTextContains("重试保存本次完成")
        tap("calendar-recovery-done")
        rule.waitUntil(10_000) { current?.events?.size == 1 && !busy }
        assertEquals(event.id, checkNotNull(current).events.single().id)
        assertTrue(activityActions.isEmpty() && starts.isEmpty())
    }

    @Test fun failedWalkOnlyRetriesOriginalSave() = failedCompletionRetryOnly("lunch", "计时 15 分钟")

    @Test fun failedStretchOnlyRetriesOriginalSave() = failedCompletionRetryOnly("stretch", "跟做非训练日拉伸")

    @Test fun threeTimesOnWednesdayOneExplicitConfirmationDoesNotFinishTheEveningOrStartALesson() {
        val noon = Assignment("noon", today.date, "recovery", relaxId = "lunch", start = "12:40", end = "12:55")
        val walk = noon.copy(id = "walk", relaxId = "mindful", start = "20:00", end = "20:20")
        val stretch = noon.copy(id = "stretch", relaxId = "stretch", start = "20:35", end = "20:47")
        val plan = PlanCalendar(true, false, listOf(noon,walk,stretch), pilot = true)
        show(sample(state = today.copy(calendar = plan)))
        rule.onNodeWithText("今天没有主课", substring = true).assertExists()
        absent("day-safe", "calendar-recovery-done")
        tap("day-slot-noon")
        tap("day-safe")
        tap("day-arrange")
        rule.onNodeWithTag("calendar-recovery-done").assertTextContains("我已完成这次午餐后散步")
        tap("calendar-recovery-done")
        rule.waitUntil(10_000) { current?.events?.size == 1 && !busy }
        val model = checkNotNull(current)
        assertEquals("noon", model.events.single().recoveryAssignmentId)
        assertEquals(setOf("noon"), model.view.pendingActivityIds)
        assertTrue(model.view.state.starts.isEmpty() && starts.isEmpty())
        rule.onNodeWithText("已存本机，待传", substring = true).assertExists()
        absent("day-slot-noon", "skip-noon", "calendar-recovery-done")
        tap("day-slot-walk")
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        absent("calendar-recovery-done")
        rule.onNodeWithTag("day-slot-stretch").assertIsEnabled()
        assertEquals(1, checkNotNull(current).events.size)
    }

    @Test fun targetChangeAsksAboutUnappliedChoicesAndOnlyOpensTheSelectedActivity() {
        val lunch = Assignment("mid", today.date, "recovery", relaxId = "lunch", start = "12:00", end = "12:30")
        val evening = Assignment("pm", today.date, "recovery", relaxId = "walk", start = "20:00", end = "20:30")
        val plan = pilot.copy(assignments = listOf(lunch, main, evening))
        show(sample(state = today.copy(calendar = plan)))
        absent("day-start", "day-safe", "day-selected-slot")
        rule.onNodeWithTag("day-move").assertIsEnabled()
        tap("day-slot-original")
        tap("day-safe")
        tap("day-time")
        tap("day-slot-mid")
        tap(hasText("返回选择"))
        rule.onNodeWithTag("day-time").assertIsSelected()
        tap("day-slot-mid")
        tap("slot-discard")
        rule.onNodeWithTag("day-selected-slot").assertTextContains("12:00", substring = true)
        rule.onNodeWithTag("day-move").assertTextContains("主课 · 查看可改日期")
        absent("day-time", "day-start", "warmup-confirm")
        tap("day-safe")
        tap("day-arrange")
        rule.onNodeWithTag("calendar-recovery-done").assertIsEnabled()
        absent("day-start", "warmup-confirm")
        tap("day-slot-pm")
        absent("calendar-recovery-done", "day-start", "day-arrange")
        rule.onNodeWithTag("day-selected-slot").assertTextContains("20:00", substring = true)
        tap("day-safe")
        tap("day-arrange")
        tap("calendar-recovery-done")
        rule.waitUntil(10_000) { current?.events?.size == 1 }
        assertEquals("pm", checkNotNull(current).events.single().recoveryAssignmentId)
        assertTrue(starts.isEmpty() && attempts.isEmpty())
    }

    @Test fun twoChoicesWithNoNewChangeContinueTheSavedShortVersionWithoutAnotherReport() {
        show(sample(state = today.copy(calendar = pilot, decision = "精简版", allowedVariants = listOf("short"))))
        tap("day-safe")
        rule.waitUntil(10_000) { rule.onAllNodes(hasTestTag("day-arrange") and isEnabled()).fetchSemanticsNodes().size == 1 }
        rule.onNodeWithTag("day-arrange").assertTextContains("没有新增情况", substring = true)
            .assertTextContains("精简版", substring = true)
        tap("day-arrange")
        absent("day-apply", "day-version-", "day-version-minimum-push")
        start("short")
        assertTrue(attempts.isEmpty())
    }

    @Test fun savedMinimumStillRequiresPickingTheActualMove() {
        show(sample(state = today.copy(calendar = pilot, decision = "最低可行",
            allowedVariants = listOf("minimum-push", "minimum-squat"))))
        tap("day-safe")
        tap("day-arrange")
        absent("day-start", "day-version-", "day-version-short")
        tap("day-version-minimum-squat")
        start("minimum-squat")
    }

    @Test fun switchingAwayFromAReadyMainLessonInvalidatesWarmupAndTheStartCallback() {
        val evening = Assignment("pm", today.date, "recovery", relaxId = "walk", start = "20:00", end = "20:30")
        show(sample(state = today.copy(calendar = pilot.copy(assignments = listOf(main, evening)))))
        tap("day-slot-original")
        tap("day-safe")
        tap("day-arrange")
        start("")
        val answer = starts.single().second
        assertTrue(answer.stillCurrent())
        tap("day-slot-pm")
        assertFalse(answer.stillCurrent())
        assertFalse(answer.warmup!!.invoke())
        absent("day-start", "day-arrange", "warmup-confirm")
        rule.onNodeWithTag("day-safe").assertIsEnabled()
    }

    @Test fun normalDayRequiresTwoChoicesAndNeverStartsAutomatically() {
        show()
        absent("day-arrange", "day-apply", "day-start", "day-result")
        rule.onNodeWithText("以上都没有").assertDoesNotExist()
        tap("day-safe")
        rule.onNodeWithText("其余都没有").assertDoesNotExist()
        rule.waitUntil(10_000) { rule.onAllNodes(hasTestTag("day-arrange") and isEnabled()).fetchSemanticsNodes().size == 1 }
        val arrange = rule.onNodeWithTag("day-arrange").assertTextContains("查看安排 · 照常", substring = true)
        for (tag in listOf("day-time", "day-tired", "day-reluctant")) {
            assertTrue(rule.onNodeWithTag(tag).getUnclippedBoundsInRoot().bottom <= arrange.getUnclippedBoundsInRoot().top)
        }
        rule.onAllNodes(isSelected()).assertCountEquals(0)
        absent("day-apply", "day-start", "warmup-confirm")
        tap("day-arrange")
        rule.onNodeWithTag("day-result").assertTextContains("照常", substring = true)
        assertTrue(checkNotNull(current).pending.isEmpty())
        start("")
        val answer = starts.single().second
        assertTrue(answer.stillCurrent())
        tap("day-edit")
        assertFalse(answer.stillCurrent())
        absent("day-start", "warmup-confirm")
    }

    @Test fun originalQuestionsAreAccessibleAndOnlyTheMatchingReportSkipsItsPositiveAnswer() {
        val model = sample()
        show(model)
        val questions = model.view.spec.questions.filter { it.safety }
        rule.onNodeWithText("点开任一组可看原题。逐题答案只在本机临时使用。").assertExists()
        tap("day-topic-pain")
        rule.onNodeWithText("只报告符合的情况，今天不能改回。拿不准先停下。").assertExists()
        absent("day-safe", "day-chest")
        rule.onNodeWithTag("day-pain").assertIsEnabled()
        tap("day-safety-back")
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        tap("day-safety-details")
        absent("day-safe", "day-arrange", "day-start")
        for (question in questions) {
            rule.onNodeWithText(question.text).assertExists()
            rule.onNodeWithTag("day-${question.id}").assertIsEnabled()
        }
        tap("day-pain")
        val stopped = checkNotNull(current)
        rule.onNodeWithText("已记下不适。停止训练，按《安全须知》处理，必要时就医。").assertExists()
        val report = stopped.pending.single().id
        assertTrue(stopped.view.state.symptoms.pain && stopped.view.state.cannotStart)
        assertEquals(listOf(report), stopped.view.state.pendingIds)
        absent("prior-no-pain", "prior-yes-pain", "day-start")
        rule.onNodeWithTag("prior-done").assertIsNotEnabled()
        tap("prior-no-calf")
        tap("prior-yes-chest")
        val added = checkNotNull(current)
        assertEquals(added.events.last().id, added.view.state.medicalIds.single())
        assertEquals(report, added.events.last().priorId)
        rule.onNodeWithTag("prior-no-calf").assertIsSelected()
        rule.onNodeWithTag("prior-yes-chest").assertIsSelected()
        rule.onNodeWithTag("prior-no-chest").assertIsNotEnabled()
        for (q in questions.filterNot { it.id in setOf("pain", "calf", "chest") }) tap("prior-no-${q.id}")
        tap("prior-done")
        val checked = checkNotNull(current)
        val event = checked.events.last()
        assertEquals(report, event.priorId)
        assertEquals(listOf(report), event.checkedIds)
        assertTrue(checked.view.state.pendingIds.isEmpty() && checked.view.state.cannotStart)
        assertEquals(added.view.state.medicalIds, checked.view.state.medicalIds)
        absent("day-safe", "day-start", "day-retry")

        // 同人、同日、同一页面，另一个报告不能套用刚才的肯定项。
        val other = checked.view.state.copy(pendingIds = listOf("other"), pendingDates = mapOf("other" to today.date))
        rule.runOnIdle { current = sample(state = other) }
        rule.onNodeWithTag("prior-no-pain").assertIsEnabled()
        rule.onNodeWithTag("prior-yes-pain").assertIsEnabled()
        rule.onNodeWithTag("prior-done").assertIsNotEnabled()
    }

    @Test fun cannotStartAfterFailedSportReportAndRetryKeepsOriginalId() {
        show(failFirstAppend = true)
        tap("day-other")
        tap(hasText("跑步"))
        rule.onNodeWithTag("day-minutes").performScrollTo().performTextInput("18")
        tap("day-other-next")
        tap(hasText("疼痛"))
        val original = additions.single()
        absent("day-safe", "day-start", "day-other-save")
        rule.runOnIdle { todayVisible = false }
        rule.waitForIdle()
        rule.runOnIdle { todayVisible = true }
        absent("day-safe", "day-start")
        tap("sport-retry")
        assertEquals(listOf(original, original), additions)
        assertEquals(original, checkNotNull(current).events.single())
        absent("day-safe", "day-start", "sport-retry")
    }

    private fun waitingForOwnActivity(action: String, kind: String) {
        val item = Assignment("wait", today.date, "recovery", relaxId = kind, start = "12:00", end = "12:30")
        val model = sample(state = today.copy(calendar = PlanCalendar(true, false, listOf(item), pilot = true)))
        show(model, holdActivity = true)
        tap("day-safe")
        tap("day-arrange")
        rule.onNodeWithTag("calendar-recovery-done").assertIsEnabled()
        if (action == "skip") {
            tap("skip-wait")
            tap("skip-confirm")
        } else tap(hasText("计时 15 分钟"))
        rule.onNodeWithTag("skip-wait").assertIsNotEnabled()
        rule.onNodeWithTag("calendar-recovery-done").assertIsNotEnabled()
        rule.onNodeWithText("正在核对这一次…").assertIsNotEnabled()
        if (kind == "stretch") rule.onNodeWithTag("stretch-open").assertIsNotEnabled()
        rule.onNodeWithTag("day-other").assertIsEnabled()
        assertEquals(listOf("wait" to action), activityActions)
        rule.runOnIdle { todayVisible = false }
        rule.waitForIdle()
        rule.runOnIdle { todayVisible = true }
        rule.onNodeWithTag("check-activity-wait").assertIsEnabled()
        absent("skip-wait", "calendar-recovery-done", "stretch-open")
        assertTrue(checkNotNull(current).events.isEmpty() && starts.isEmpty())
    }

    @Test fun pendingStartBlocksSkipAndCompletionThenRequiresReadback() = waitingForOwnActivity("start", "lunch")

    @Test fun pendingSkipBlocksGuidanceAndCompletionThenRequiresReadback() = waitingForOwnActivity("skip", "stretch")

    private fun walksAndMain(noonStatus: String? = null): Sample {
        val noon = Assignment("noon", today.date, "recovery", relaxId = "lunch", start = "12:00", end = "12:30",
            activityState = noonStatus)
        val night = Assignment("night", today.date, "recovery", relaxId = "walk", start = "20:00", end = "20:30")
        return sample(state = today.copy(calendar = pilot.copy(assignments = listOf(noon, main, night))))
    }

    private fun startNoonWalk() {
        rule.onNodeWithTag("day-slot-original").assertIsEnabled()
        rule.onNodeWithTag("day-slot-night").assertIsEnabled()
        tap("day-slot-noon")
        tap("day-safe")
        tap("day-arrange")
        tap(hasText("计时 ", substring = true) and hasClickAction())
        assertEquals(listOf("noon" to "start"), activityActions)
    }

    private fun noOtherActivityWhileStarting() {
        for (tag in listOf("day-slot-original", "day-slot-night", "calendar-recovery-done", "warmup-confirm", "day-start"))
            rule.onAllNodes(hasTestTag(tag) and isEnabled()).assertCountEquals(0)
        rule.onAllNodes(hasText("计时 ", substring = true) and hasClickAction() and isEnabled()).assertCountEquals(0)
        assertEquals(listOf("noon" to "start"), activityActions)
        assertTrue(starts.isEmpty() && checkNotNull(current).events.isEmpty())
    }

    private fun pendingNoonStart() {
        noOtherActivityWhileStarting()
        rule.onNodeWithTag("pending-activity-start").assertTextContains("12:00", substring = true)
        rule.onNodeWithTag("check-activity-noon").assertIsEnabled().assertTextContains("刷新核对原安排")
        absent("skip-noon", "day-move")
    }

    @Test fun startingLunchBlocksOtherSlotsEvenAfterLeavingAndReturningOfflineButAllowsReporting() {
        show(walksAndMain(), holdActivity = true)
        startNoonWalk()
        rule.onNodeWithText("正在核对这一次…").assertIsNotEnabled()
        noOtherActivityWhileStarting()
        rule.runOnIdle { todayVisible = false }
        rule.waitForIdle()
        rule.runOnIdle { connectionLost = true; todayVisible = true }
        pendingNoonStart()
        tap("check-activity-noon")
        assertEquals(1, readBacks)
        pendingNoonStart()
        tap("day-report")
        tap("day-topic-pain")
        tap("day-pain")
        val recorded = checkNotNull(current)
        assertTrue(recorded.view.state.symptoms.pain && recorded.view.state.cannotStart)
        assertNull(recorded.events.single().recoveryAssignmentId)
        assertEquals(listOf("noon" to "start"), activityActions)
        assertTrue(starts.isEmpty())
    }

    @Test fun lunchReplyAfterLeavingShowsRegistrationAndOnlyOffersManualTiming() {
        val ready = kotlinx.coroutines.CompletableDeferred<Unit>()
        val started = walksAndMain("started")
        show(walksAndMain(), activityReply = { _, _, _ ->
            ready.await()
            current = started
            started.view
        })
        startNoonWalk()
        rule.onNodeWithText("正在核对这一次…").assertIsNotEnabled()
        val scenario = rule.activityRule.scenario
        scenario.moveToState(androidx.lifecycle.Lifecycle.State.STARTED)
        scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
        ready.complete(Unit)
        val notice = rule.onNodeWithTag("timer-start-declined")
        rule.waitUntil(10_000) { writes.timerAttempt?.pending == false }
        rule.onNodeWithText("未启动 · 重新计时 15 分钟").assertIsDisplayed().assertIsEnabled()
        notice.performScrollTo().assertIsDisplayed().assertTextContains("活动已登记开始，计时未启动", substring = true)
        rule.onNodeWithTag("skip-noon").assertTextContains("结束这次，不记完成")
        assertEquals(listOf("noon" to "start"), activityActions)
        absent("relax-stop", "day-slot-night", "day-start")
        assertTrue(starts.isEmpty() && checkNotNull(current).events.isEmpty() && writes.localStarts.isEmpty())
        rule.runOnIdle { todayVisible = false }
        rule.waitForIdle()
        rule.runOnIdle { todayVisible = true }
        rule.onNodeWithTag("day-timer-declined").assertIsDisplayed()
            .assertTextContains("12:00", substring = true).assertTextContains("已登记开始，计时未启动", substring = true)
        assertEquals(listOf("noon" to "start"), activityActions)
        rule.runOnIdle { current = walksAndMain("skipped") }
        absent("day-timer-declined", "timer-start-declined")
    }

    @Test fun declinedTimingWithoutRegistrationNeverImpliesTheWalkHasStarted() {
        val model = walksAndMain()
        show(model, offline = true)
        tap("day-slot-noon")
        tap("day-safe")
        tap("day-arrange")
        lateinit var settle: (com.yangxia.app.service.TimerStartResult) -> Unit
        rule.runOnIdle {
            writes.beginTimer(model.view.identity, "noon", "lunch", true) { settle = it; true }
        }
        rule.onNodeWithText("正在启动计时…").assertIsNotEnabled()
        absent("pending-activity-start", "day-slot-original", "day-slot-night")
        rule.onNodeWithTag("calendar-recovery-done").assertIsNotEnabled()
        // 已进入独立活动，三个不适入口直接显示在原时段下。
        for (name in listOf("疼痛", "头晕", "胸闷"))
            rule.onNode(hasText(name) and hasClickAction()).assertIsEnabled()
        rule.runOnIdle { settle(com.yangxia.app.service.TimerStartResult.DECLINED) }
        rule.onNodeWithTag("timer-start-declined").assertTextContains("计时未启动", substring = true)
        rule.onNodeWithText("活动已登记开始", substring = true).assertDoesNotExist()
        rule.onNodeWithText("未启动 · 重新计时 15 分钟").assertIsEnabled()
        rule.onNodeWithTag("day-slot-night").assertIsEnabled()
        assertTrue(writes.localStarts.isEmpty() && activityActions.isEmpty() && checkNotNull(current).events.isEmpty())
    }

    @Test fun lostLunchStartOnlyUnlocksEveningAfterTheMatchingFullDayReachesTheScreen() {
        val original = walksAndMain()
        val earlier = writes.awaitingReadback()
        show(original, activityReply = { _, _, _ -> throw java.io.IOException("午间开始回执丢失") })
        startNoonWalk()
        pendingNoonStart()
        tap("check-activity-noon")
        val cache = original.view.cache
        val fresh = cache.copy(elapsedAtSync = cache.elapsedAtSync + 100, version = cache.version + 1)
        val tomorrow = LocalDate.parse(today.date).plusDays(1).toString()
        val state = original.view.state
        val later = state.copy(date = tomorrow, calendar = pilot.copy(assignments = state.appointments.map { it.copy(date = tomorrow) }))
        rule.runOnIdle {
            val pending = writes.awaitingReadback()
            writes.acceptReadback(earlier, fresh)
            writes.acceptReadback(pending, fresh.copy(owner = "another-owner"))
            writes.acceptReadback(pending, fresh.copy(profileId = "another-profile"))
            writes.acceptReadback(pending, fresh.copy(state = dayJson.encodeToString(later)))
            // 即使别的同步推进了页面版本，也不能据此认定午间未开始。
            current = original.copy(view = original.view.copy(cache = fresh))
        }
        pendingNoonStart()
        tap("check-activity-noon")
        val checked = fresh.copy(elapsedAtSync = fresh.elapsedAtSync + 100)
        rule.runOnIdle { writes.acceptReadback(writes.awaitingReadback(), checked) }
        pendingNoonStart()
        rule.runOnIdle { current = original.copy(view = original.view.copy(cache = checked)) }
        absent("check-activity-noon", "pending-activity-start")
        assertEquals(2, readBacks)
        tap("day-slot-night")
        tap("day-safe")
        tap("day-arrange")
        tap("calendar-recovery-done")
        assertEquals("night", checkNotNull(current).events.single().recoveryAssignmentId)
        assertEquals(listOf("noon" to "start"), activityActions)
        assertTrue(starts.isEmpty())
    }

    @Test fun whenReadbackFindsLunchStartedEndThatWalkBeforeSelectingTheEvening() {
        show(walksAndMain(), activityReply = { _, slot, action ->
            if (action == "start") throw java.io.IOException("开始已登记，回执丢失")
            check(action == "skip" && slot.id == "noon" && slot.activityState == "started")
            walksAndMain("skipped").also { current = it }.view
        })
        startNoonWalk()
        pendingNoonStart()
        tap("check-activity-noon")
        val active = walksAndMain("started")
        rule.runOnIdle {
            writes.acceptReadback(writes.awaitingReadback(), active.view.cache)
            current = active
        }
        absent("check-activity-noon", "pending-activity-start", "day-slot-night", "day-slot-original", "day-start")
        rule.onNodeWithTag("skip-noon").assertTextContains("结束这次，不记完成")
        tap("skip-noon")
        tap(hasText("确认结束"))
        tap("day-slot-night")
        rule.onNodeWithTag("day-selected-slot").assertTextContains("20:00", substring = true)
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        assertEquals(listOf("noon" to "start", "noon" to "skip"), activityActions)
        assertTrue(starts.isEmpty() && checkNotNull(current).events.isEmpty())
    }

    @Test fun losingOnlyASkipReceiptStillAllowsTheMainLessonAndEveningWalk() {
        show(walksAndMain())
        tap("skip-noon")
        tap("skip-confirm")
        rule.onNodeWithTag("check-activity-noon").assertIsEnabled()
        absent("pending-activity-start")
        tap("day-slot-original")
        tap("day-safe")
        tap("day-arrange")
        rule.onNodeWithTag("warmup-confirm").assertIsEnabled()
        tap("day-slot-night")
        tap("day-safe")
        tap("day-arrange")
        tap("calendar-recovery-done")
        assertEquals("night", checkNotNull(current).events.single().recoveryAssignmentId)
        assertEquals(listOf("noon" to "skip"), activityActions)
        assertTrue(starts.isEmpty())
    }

    @Test fun earlierUploadDuringSkipCannotReplaceTheReadbackAfterFailure() {
        val lunch = Assignment("noon", today.date, "recovery", relaxId = "lunch", start = "12:00", end = "12:30", completed = true)
        val night = lunch.copy(id = "night", relaxId = "walk", start = "20:00", end = "20:30", completed = false)
        val model = sample(state = today.copy(calendar = PlanCalendar(true, false, listOf(lunch, night), pilot = true)))
        val cache = model.view.cache
        val newer = cache.copy(elapsedAtSync = cache.elapsedAtSync + 100, version = cache.version + 1)
        show(model, activityReply = { original, _, _ ->
            current = model.copy(view = original.copy(cache = newer))
            throw java.io.IOException("午餐后已补传，但晚间跳过的回执没有到")
        })
        val earlier = writes.awaitingReadback()
        tap("skip-night")
        tap("skip-confirm")
        rule.onNodeWithTag("check-activity-night").assertIsEnabled()
        absent("skip-night", "calendar-recovery-done", "day-move")
        val fresh = newer.copy(elapsedAtSync = newer.elapsedAtSync + 100, state = dayJson.encodeToString(model.view.state))
        rule.runOnIdle { writes.acceptReadback(earlier, fresh) }
        tap("check-activity-night")
        rule.onNodeWithTag("check-activity-night").assertIsEnabled()
        rule.runOnIdle {
            writes.acceptReadback(writes.awaitingReadback(), fresh)
            current = model.copy(view = model.view.copy(cache = fresh))
        }
        rule.onNodeWithTag("skip-night").assertIsEnabled()
        absent("check-activity-night", "skip-noon")
        assertEquals(listOf("night" to "skip"), activityActions)
        assertTrue(checkNotNull(current).events.isEmpty())
    }

    @Test fun afterRestrictionsChangeAbandonOnlyThisUnsavedCompletionAndKeepLimits() {
        val first = Assignment("lunch", today.date, "recovery", relaxId = "lunch", start = "12:00", end = "12:30", completed = true)
        val slot = first.copy(id = "last", relaxId = "walk", start = "19:00", end = "19:20", completed = false, activityState = "started")
        val plan = PlanCalendar(true, false, listOf(first, slot), pilot = true)
        val original = sample(state = today.copy(calendar = plan))
        val pending = DayEvent(today.date, decision = original.view.state.decision, recoveryAssignmentId = slot.id)
        writes.failedCompletions[original.view.identity + slot.id] = pending
        val restricted = today.copy(calendar = plan, decision = "按非训练日过", blocked = true, allowedRelax = listOf("stretch"))
        val after = restricted.copy(calendar = plan.copy(assignments = listOf(first, slot.copy(activityState = "skipped"))))
        show(original, activityReply = { _, _, action ->
            check(action == "skip")
            sample(state = after).also { current = it }.view
        })
        absent("skip-last")
        rule.runOnIdle { current = sample(state = restricted) }
        rule.onNodeWithTag("verify-unsaved-last").assertIsEnabled()
        tap("skip-last")
        rule.onNodeWithText("结束19:00–19:20 · 晚餐后散步？").assertExists()
        rule.onNodeWithText("确认后放弃这次未保存的完成填写", substring = true).assertExists()
        tap(hasText("返回"))
        assertSame(pending, writes.failedFor(checkNotNull(current).view, slot))
        assertTrue(activityActions.isEmpty())
        tap("skip-last")
        tap("skip-confirm")
        rule.onNodeWithText("已结束，未记完成", substring = true).assertExists()
        absent("skip-last", "skip-lunch", "calendar-recovery-done")
        assertEquals(listOf("last" to "skip"), activityActions)
        assertTrue(writes.failedCompletions.isEmpty())
        assertEquals(after, checkNotNull(current).view.state)
        assertTrue(checkNotNull(current).events.isEmpty())
    }

    @Test fun singleSkipAndStopUseDifferentConfirmationsAndKeepTheOriginalOnFailure() {
        val lunch = Assignment("lunch", today.date, "recovery", relaxId = "lunch", start = "12:00", end = "12:30")
        val evening = lunch.copy(id = "night", relaxId = "stretch", start = "20:00", end = "20:30", activityState = "started")
        val plan = PlanCalendar(true, false, listOf(lunch, evening), pilot = true)
        show(sample(state = today.copy(calendar = plan)))
        tap("skip-lunch")
        rule.onNodeWithText("确认跳过").assertExists()
        tap(hasText("返回"))
        assertTrue(activityActions.isEmpty())
        tap("skip-night")
        rule.onNodeWithText("结束20:00–20:30 · 全身拉伸？").assertExists()
        tap(hasText("确认结束"))
        assertEquals(listOf("night" to "skip"), activityActions)
        rule.onNodeWithText("未能确认结束", substring = true).assertExists()
        absent("skip-night", "skip-confirm", "day-move", "calendar-recovery-done")
        tap("check-activity-night")
        assertEquals(1,readBacks)
        assertEquals(listOf("night" to "skip"), activityActions)
        rule.onNodeWithTag("skip-lunch").assertIsEnabled()
        assertTrue(checkNotNull(current).events.isEmpty())
        assertTrue(starts.isEmpty())
    }

    @Test fun originalSlotResolvedDuringFailedSaveDoesNotKeepRemainingActivityLocked() {
        val lunch = Assignment("mid", today.date, "recovery", relaxId = "lunch", start = "12:00", end = "12:15")
        val night = lunch.copy(id = "night", relaxId = "walk", start = "20:00", end = "20:30")
        fun read(first: Assignment) = sample(state = today.copy(calendar =
            PlanCalendar(true, false, listOf(first, night), pilot = true, canManage = true)))
        val original = read(lunch)
        writes.failedCompletions[original.view.identity + lunch.id] =
            DayEvent(today.date, decision = original.view.state.decision, recoveryAssignmentId = lunch.id)
        show(original)
        absent("day-move")
        for (settled in listOf(lunch.copy(completed = true), lunch.copy(activityState = "skipped"))) {
            rule.runOnIdle { current = read(settled) }
            rule.onNodeWithTag("day-move").assertIsEnabled().assertTextContains("调整未开始活动的时段")
            absent("skip-mid", "calendar-recovery-done")
            assertTrue(activityActions.isEmpty() && checkNotNull(current).events.isEmpty())
        }
    }

    @Test fun changeRemainingActivityWithoutAMainLessonOrExtraAnswers() {
        val lunch = Assignment("lunch", today.date, "recovery", relaxId = "lunch", start = "12:00", end = "12:15", completed = true)
        val evening = Assignment("night", today.date, "recovery", relaxId = "walk", start = "20:00", end = "20:30")
        val plan = PlanCalendar(true, false, listOf(lunch, evening), pilot = true, canManage = true)
        show(sample(state = today.copy(calendar = plan)))
        rule.onNodeWithTag("day-move").assertTextContains("调整未开始活动的时段")
        tap("day-move")
        rule.onNodeWithText("排课中心 → 本周 → 选原日期 → 调整未开始活动的时段。").assertExists()
        rule.onNodeWithTag("day-move-sync").assertIsEnabled()
        tap("day-move-sync")
        assertEquals(listOf("night" to "handoff"), activityActions)
        absent("day-move", "day-start", "day-safe", "skip-night")
        assertEquals(listOf("https://example.test/base/#/reschedule"), launchUrls)
        rule.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.STARTED)
        rule.activityRule.scenario.moveToState(androidx.lifecycle.Lifecycle.State.RESUMED)
        rule.waitForIdle()
        assertEquals(1, readBacks)
        assertEquals(1, launchUrls.size)
        tap("day-change-readback")
        assertEquals(2, readBacks)
        rule.runOnIdle { current = sample(state = today.copy(calendar = plan)) }
        assertTrue(attempts.isEmpty() && starts.isEmpty())
        rule.onNodeWithTag("skip-night").assertIsEnabled()
        absent("skip-lunch", "day-start", "day-change-readback")
    }

    @Test fun halfDDoesNotPromiseCardio() {
        val half = Assignment("half", today.date, "formal", "D", "batch-D", start = "15:00", end = "17:00", half = true)
        val plan = PlanCalendar(true, false, listOf(half), pilot = true)
        val model = sample(day = "D", state = today.copy(calendar = plan))
        val row = model.rows.single { it.variant.isEmpty() }
        val env = dayJson.decodeFromString<DeliveryEnvelopeDto>(row.envelopeJson)
        val course = env.course.copy(source = env.course.source.copy(plan = "yangxia.plans/1", half = true))
        show(model.copy(rows = listOf(row.copy(half = true, envelopeJson = dayJson.encodeToString(
            env.copy(course = course, half = true))))))
        rule.onNodeWithTag("day-slot-half").assertTextContains("全身循环", substring = true)
            .assertTextContains("主课 · 综合 · 半量", substring = true)
        rule.onNodeWithText("单车", substring = true).assertDoesNotExist()
    }

    @Test fun waitingToReadBackCannotStartFromAnOldCourse() {
        val lesson = Assignment("original", today.date, "formal", "A", "batch-A", start = "15:00", end = "17:00")
        val plan = PlanCalendar(true, false, listOf(lesson), pilot = true, pendingChange = true)
        show(sample(state = today.copy(calendar = plan)))
        rule.onNodeWithTag("day-change-readback").assertIsEnabled()
        absent("day-start", "day-move", "day-safe", "warmup-confirm")
    }

    @Test fun additionalSymptomsDoNotRepeatTheSportOrLoseTheFirstAnswer() {
        show()
        tap("day-other")
        rule.onNodeWithText("不抵计划训练，也不作为加量依据。不适会用于安全判断。", substring = true).assertExists()
        tap(hasText("跑步"))
        rule.onNodeWithTag("day-minutes").performScrollTo().performTextInput("18")
        tap("day-other-next")
        tap(hasText("疼痛"))
        val first = checkNotNull(current)
        assertTrue(first.view.state.cannotStart)
        val activity = first.events.single()
        assertEquals(ACTIVITY_FORMAT, activity.schema)
        assertEquals("跑步", activity.category)
        assertEquals(18, activity.minutes)
        assertEquals(Symptoms(pain = true), activity.symptoms)
        tap(hasText("头晕"))
        tap(hasText("胸闷"))
        tap("day-other-save")
        val recorded = checkNotNull(current)
        assertEquals(listOf(activity), recorded.events.filter { it.schema == ACTIVITY_FORMAT })
        assertEquals(Symptoms(pain = true, dizzy = true, chest = true), recorded.view.state.symptoms)
        assertEquals(recorded.events.last().id, recorded.view.state.medicalIds.single())
        absent("day-start", "day-safe")
    }

    private fun retryUnwrittenAnswer() {
        val first = attempts.single()
        assertTrue(checkNotNull(current).pending.isEmpty())
        rule.onNodeWithText("存到手机后再继续核对，不用等联网", substring = true).assertExists()
        absent("day-start", "warmup-confirm", "day-relax-save")
        for (tag in listOf("day-safe", "day-edit", "day-arrange", "day-apply", "day-time")) {
            rule.onAllNodes(hasTestTag(tag) and isEnabled()).assertCountEquals(0)
        }
        tap("day-retry")
        assertEquals(listOf(first, first), attempts)
        assertEquals(first.id, checkNotNull(current).pending.single().id)
        absent("day-retry")
    }

    @Test fun unknownOriginalDateCannotBeReconstructedFromTodaysRefresh() {
        val old = sample(state = today.copy(date = LocalDate.parse(today.date).minusDays(4).toString())).view
        val held = checkNotNull(PendingSafetyReport.capture(old, DaySelection(setOf("pain"), null, "A")))
        assertFalse(held.verified)
        writes.safetyReports[held.id] = held
        show()
        rule.onNodeWithText("点选时没有核实原日期", substring = true).assertExists()
        rule.runOnIdle { current = sample() }
        rule.onNodeWithText("周复盘与个人进度", substring = true).assertExists()
        absent("day-retry-original", "day-safe", "day-start")
        rule.runOnIdle { current = sample(id = "another") }
        rule.onNodeWithText("点选时没有核实原日期", substring = true).assertDoesNotExist()
        rule.onNodeWithTag("day-safe").assertIsEnabled()
    }

    @Test fun failedStopIsStillHeldOnReturningFromAnotherScreenAndDoesNotLeakToAnotherProfile() {
        show(failFirstHit = true)
        tap("day-topic-pain")
        tap("day-pain")
        val original = checkNotNull(current)
        rule.runOnIdle { todayVisible = false }
        absent("day-retry")
        rule.runOnIdle { todayVisible = true }
        rule.onNodeWithTag("day-retry").assertIsEnabled()
        rule.runOnIdle { current = sample(id = "another") }
        absent("day-retry")
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        rule.runOnIdle { current = original }
        rule.onNodeWithText("已记下不适", substring = true).assertDoesNotExist()
        retryUnwrittenAnswer()
        assertTrue(checkNotNull(current).view.state.symptoms.pain)
        absent("day-start", "prior-no-pain", "prior-yes-pain")
        rule.onNodeWithTag("prior-done").assertIsNotEnabled()
    }

    @Test fun changingNoToYesCannotCloseThePreviousReportWhileTheSupplementIsUnsaved() {
        val model = sample()
        show(model, failFirstAppend = true)
        tap("day-topic-pain")
        tap("day-pain")
        for (q in model.view.spec.questions.filter { it.safety && it.id != "pain" }) tap("prior-no-${q.id}")
        rule.onNodeWithTag("prior-done").assertIsEnabled()
        tap("prior-yes-chest")
        val failed = additions.single()
        assertEquals(attempts.single().id, failed.priorId)
        rule.onNodeWithTag("prior-no-chest").assertIsNotSelected().assertIsNotEnabled()
        rule.onNodeWithTag("prior-done").assertIsNotEnabled()
        tap("prior-retry")
        assertEquals(listOf(failed, failed), additions)
        rule.onNodeWithTag("prior-yes-chest").assertIsSelected()
        tap("prior-done")
        val checked = checkNotNull(current)
        assertEquals(listOf(failed.id), checked.view.state.medicalIds)
        assertTrue(checked.view.state.pendingIds.isEmpty())
        absent("day-start", "day-safe")
    }

    @Test fun supplementKeepsItsRetryWhenThePendingListChanges() {
        val model = sample()
        show(model, failFirstAppend = true)
        tap("day-topic-pain")
        tap("day-pain")
        tap("prior-yes-chest")
        rule.runOnIdle { current = model }
        rule.onNodeWithText("待核对的记录有变化。请先保存刚补报的不适，再继续核对。").assertExists()
        rule.onNodeWithTag("prior-retry").assertIsEnabled()
        absent("day-start", "day-safe", "prior-done")
        assertEquals(attempts.single().id, additions.single().priorId)
    }

    @Test fun unsubmittedChoicesCanBeCorrectedWithoutRepeatingSafetyOrSavingAnExtraRestriction() {
        show()
        tap("day-safe")
        tap("day-tired")
        tap("day-reluctant")
        tap("day-notices")
        rule.onNodeWithText("保存后今天不能换回原课", substring = true).assertExists()
        rule.onNodeWithText("今天按上方的综合结果安排", substring = true).assertExists()
        rule.onNodeWithText("可以选精简版", substring = true).assertExists()
        tap("day-reluctant")
        tap("day-tired")
        assertTrue(attempts.isEmpty())
        absent("day-safe", "day-apply", "day-notices")
        tap("day-time")
        tap("day-apply")
        start("short", "time")
        assertEquals(setOf("time"), attempts.single().yes)
    }

    @Test fun failedShortChoiceMustRetryTheSameReportBeforeWarmup() {
        show(failFirstHit = true)
        adjust("精简版", "tired")
        retryUnwrittenAnswer()
        start("short", "tired")
    }

    @Test fun failedSleepReportMustRetryBeforeContinuingToday() {
        show(failFirstHit = true)
        tap("day-safe")
        tap("day-sleep")
        retryUnwrittenAnswer()
        assertEquals(listOf("walk30"), checkNotNull(current).view.state.allowedRelax)
        absent("day-relax-save", "day-start")
        rule.onNodeWithTag("day-sleep").assertIsNotEnabled()
        tap("day-apply")
        rule.onNodeWithTag("day-relax-save").assertIsNotEnabled()
        absent("day-start")
    }

    @Test fun existingRestDayKeepsOnlyTheScheduledStretchAfterReportingFatigue() {
        val slot = Assignment("scheduled", today.date, "recovery", relaxId = "stretch", start = "12:00", end = "12:20")
        val state = today.copy(decision = "按非训练日过", blocked = true, allowedRelax = listOf("walk", "stretch"),
            calendar = PlanCalendar(true, false, listOf(slot)))
        show(sample(state = state))
        absent("calendar-recovery-done", "stretch-open")
        rule.answerSafety()
        rule.onNodeWithTag("day-arrange").assertTextContains("没有新增情况", substring = true)
            .assertTextContains("查看安排 · 按非训练日过", substring = true)
        tap("day-edit")
        adjust("按非训练日过", "tired")
        rule.onNodeWithText("今天不练正式课。只保留符合所有条件的活动。").assertExists()
        rule.onNodeWithText("只在实际做完后确认。计时结束不打卡，独立活动不计主课。").assertExists()
        rule.onNodeWithTag("calendar-recovery-done").assertTextContains("我已完成这次全身拉伸").assertIsEnabled()
        rule.onNodeWithText("做了全身拉伸").assertDoesNotExist()
        assertEquals(listOf("stretch"), checkNotNull(current).view.state.allowedRelax)
        absent("day-start", "day-relax-save")
        rule.onNodeWithTag("stretch-open").assertIsEnabled()
        tap("calendar-recovery-done")
        val done = checkNotNull(current)
        assertEquals(slot.id, done.events.last().recoveryAssignmentId)
        assertTrue(done.view.state.appointments.single().completed)
        absent("day-start", "calendar-recovery-done")
    }

    @Test fun tiredAndShortOnTimeCanOnlyOpenShortLesson() {
        show()
        adjust("精简版", "tired", "time")
        assertEquals(listOf("short"), checkNotNull(current).view.state.allowedVariants)
        rule.onNodeWithText("算训练次数，也算进阶次数。不能作为加量依据。").assertExists()
        start("short", "tired", "time")
    }

    @Test fun reluctantChoiceRequiresPickingAnAvailableMinimumVersion() {
        show()
        adjust("最低可行", "reluctant")
        absent("day-start", "day-version-", "day-version-short")
        rule.onNodeWithTag("day-version-minimum-squat").assertIsNotSelected()
        rule.onNodeWithTag("day-version-minimum-push").assertIsNotSelected()
        tap("day-version-minimum-squat")
        rule.onNodeWithText("只计入训练下限，不算进阶次数，也不能作为加量依据。").assertExists()
        start("minimum-squat", "reluctant")
    }

    @Test fun missingShortLessonDoesNotFallBackToOriginalEvenAfterEditing() {
        val model = sample()
        show(model.copy(rows = model.rows.filterNot { it.variant == "short" }))
        adjust("没有可用的精简版课程", "time")
        absent("day-start", "warmup-confirm")
        tap("day-edit")
        tap("day-safe")
        tap("day-arrange")
        rule.onNodeWithTag("day-result").assertTextContains("没有可用的精简版课程", substring = true)
        rule.onNodeWithText("仍缺少版本时", substring = true).assertExists()
        absent("day-start", "warmup-confirm")
    }

    @Test fun aNewIncompatibleVersionWarnsBeforeSavingAndCanStillBeCorrected() {
        show()
        adjust("精简版", "time")
        tap("day-edit")
        tap("day-safe")
        tap("day-reluctant")
        rule.waitUntil(10_000) {
            rule.onAllNodes(hasTestTag("day-apply") and hasText("保留新限制，今天不练")).fetchSemanticsNodes().size == 1
        }
        rule.onNodeWithText("保存后，今天不能再练正式课", substring = true).assertExists()
        assertEquals(listOf("short"), checkNotNull(current).view.state.allowedVariants)
        tap("day-reluctant")
        tap("day-tired")
        tap("day-apply")
        start("short", "tired")
    }

    @Test fun conflictingAdjustmentsNeverOfferOriginalOrEitherReducedLesson() {
        show()
        adjust("没有共同可练的版本", "tired", "reluctant")
        rule.onNodeWithText("没有同时符合这些条件的课。今天不能换回原课。").assertExists()
        assertEquals(emptyList<String>(), checkNotNull(current).view.state.allowedVariants)
        absent("day-start", "warmup-confirm", "day-version-", "day-version-short",
            "day-version-minimum-push", "day-version-minimum-squat")
        tap("day-edit")
        tap("day-safe")
        tap("day-arrange")
        rule.onNodeWithText("按已有的限制，今天不能再练正式课。").assertExists()
        absent("day-start", "warmup-confirm")
    }

    @Test fun poorSleepAndAlcoholShareNoRelaxation() {
        show()
        adjust("按非训练日过", "sleep", "alcohol")
        assertEquals(emptyList<String>(), checkNotNull(current).view.state.allowedRelax)
        rule.onNodeWithText("没有共同允许的放松项目", substring = true).assertExists()
        absent("day-start", "day-relax-save")
        rule.onNodeWithText("计时 30 分钟").assertDoesNotExist()
    }

    @Test fun tiredAtGymUsesNonTrainingDay() {
        show(sample("18-39岁-健身房版"))
        adjust("按非训练日过", "tired")
        rule.onNodeWithText("只勾选实际做过的项目。计时不自动记录，放松不算训练。").assertExists()
        absent("calendar-recovery-done")
        assertEquals("按非训练日过", checkNotNull(current).view.state.decision)
        absent("day-start", "warmup-confirm", "day-version-short")
        rule.onNodeWithTag("day-relax-save").assertTextEquals("保存实际完成的项目").assertIsNotEnabled()
    }

    @Test fun teenHeadQuestionsAreVisibleBeforeProceedingAndMedicalReviewIsSeparate() {
        val s = sample("13-17岁-纯徒手版")
        show(s, offline = true)
        for (id in listOf("hit-head", "head-medical")) {
            rule.onNodeWithText(s.view.spec.questions.single { it.id == id }.text).assertExists()
            rule.onNodeWithTag("day-$id").assertIsEnabled()
        }
        absent("day-arrange", "day-start", "day-hot")
        tap("day-hit-head")
        val first = checkNotNull(current).view.state
        assertTrue(first.cannotStart && first.pendingIds.isNotEmpty() && first.medicalIds.isEmpty())
        absent("day-safe", "day-start", "day-arrange", "prior-yes-hit-head")
        tap("prior-yes-head-medical")
        val after = checkNotNull(current)
        assertEquals(listOf(after.events.last().id), after.view.state.medicalIds)
        assertTrue(after.view.state.cannotStart && after.view.state.cannotRelax)
        assertFalse(after.pending.any { "hit-head" in it.event || "head-medical" in it.event })
        rule.onNodeWithText(s.view.spec.questions.single { it.id == "head-medical" }.notice).assertExists()
        rule.onNodeWithTag("prior-done").assertIsNotEnabled()
        for (q in s.view.spec.questions.filter { it.safety && it.id !in setOf("hit-head", "head-medical") })
            tap("prior-no-${q.id}")
        tap("prior-done")
        val done = checkNotNull(current)
        assertEquals(true, done.events.last().teenSafetyChecked)
        assertTrue(done.view.state.pendingIds.isEmpty() && done.view.state.requiresReview && done.view.state.cannotStart)
        rule.onNodeWithText("和有管理权限的家长一起在网页「排课中心 → 每周状态与其他运动」", substring = true).assertExists()
        tap("day-other")
        rule.onNodeWithText("这里只补记已经做过的运动", substring = true).assertExists()
        assertEquals(done.events, checkNotNull(current).events)
        absent("day-safe", "day-arrange", "day-start")
    }

    @Test fun teenPriorReportUsesTheOriginalDateForTodayInTheQuestion() {
        show(sample("13-17岁-纯徒手版", state = today.copy(
            pendingIds = listOf("before"), pendingDates = mapOf("before" to previousDay),
        )))
        rule.onNodeWithText("原题里的“今天”指 $previousDay", substring = true).assertExists()
        rule.onNodeWithTag("prior-yes-hit-head").assertIsEnabled()
        rule.onNodeWithTag("prior-done").assertIsNotEnabled()
        absent("day-safe", "day-arrange", "day-start")
    }

    @Test fun teenWeatherUsesPublishedVersionAndCannotBeRemovedAfterAdoption() {
        show(sample("13-17岁-纯徒手版（稳定期）"))
        tap("day-safe")
        rule.onNodeWithTag("day-arrange").assertTextContains("天不热", substring = true)
        absent("day-start", "warmup-confirm")
        tap("day-hot")
        absent("day-arrange", "day-start", "warmup-confirm")
        tap("day-apply")
        assertEquals(listOf("hot"), checkNotNull(current).view.state.allowedVariants)
        start("hot", "hot")
        assertTrue(starts.single().second.teenSafetyChecked)
        tap("day-edit")
        tap("day-safe")
        tap("day-arrange")
        absent("day-start", "warmup-confirm", "day-version-")
    }

    @Test fun teenWeatherWithoutMatchingCourseNeverOffersOrdinaryTraining() {
        val s = sample("13-17岁-纯徒手版")
        show(s.copy(rows = s.rows.filterNot { it.variant == "hot" }))
        adjust("今天没有适用的天热减量课", "hot")
        rule.onNodeWithText("不用改选照常", substring = true).assertExists()
        absent("day-start", "warmup-confirm", "day-arrange", "day-relax-save")
        assertEquals(listOf("hot"), checkNotNull(current).view.state.allowedVariants)
        rule.runOnIdle { current = sample("13-17岁-纯徒手版", id = "another") }
        adjust("今天没有适用的天热减量课", "exam", "hot")
        assertEquals(emptyList<String>(), checkNotNull(current).view.state.allowedVariants)
        absent("day-start", "warmup-confirm", "day-arrange", "day-relax-save")
    }

    @Test fun teenSplitRechecksWeatherAndStopsIfItIsNowHot() {
        show(splitAfterSaving("13-17岁-纯徒手版"))
        tap("practice-next")
        rule.onNodeWithTag("day-hit-head").assertIsEnabled()
        rule.onNodeWithTag("day-head-medical").assertIsEnabled()
        tap("day-safe")
        absent("day-start", "warmup-confirm")
        tap("day-hot")
        tap("day-apply")
        absent("day-start", "warmup-confirm", "practice-next")
        assertTrue(checkNotNull(current).view.state.cannotStart)
        assertTrue(starts.isEmpty())
    }

    @Test fun mislabeledHotCourseWithoutDoseEvidenceCannotStart() {
        val s = sample("13-17岁-纯徒手版")
        val rows = s.rows.map { if (it.variant != "hot") it else it.copy(
            envelopeJson = it.envelopeJson.replace("这天每个动作少做一组", "旧整量说明")
        ) }
        show(s.copy(rows = rows))
        adjust("今天没有适用的天热减量课", "hot")
        absent("day-start", "warmup-confirm", "day-arrange", "day-relax-save")
        assertTrue(starts.isEmpty())
    }

    @Test fun warmupShowsTheFullCatCowFallbackBeforeTheNextStep() {
        val s = sample()
        show(s)
        tap("day-safe")
        tap("day-arrange")
        tap("warmup-open")
        val steps = s.view.spec.warmups.getValue("A").ordered()
        val at = steps.indexOfFirst { it.step.name == "猫牛式" }
        assertTrue(at >= 0)
        repeat(at) { tap("stretch-next") }
        val text = steps[at].step.text
        assertTrue("跪着膝盖还是疼" in text && "站姿版" in text)
        rule.onNodeWithText(text).performScrollTo().assertIsDisplayed()
    }

    @Test fun schoolSportsAndExamWeekUseTheVersionForThisTrainingDay() {
        val teen = "13-17岁-纯徒手版"
        show(sample(teen))
        adjust("精简版", "exam", "pe")
        start("pe", "exam", "pe")
        val nextDay = today.copy(date = LocalDate.parse(today.date).plusDays(1).toString())
        rule.runOnIdle {
            current = sample(teen, day = "B", state = nextDay)
            starts.clear()
        }
        absent("day-start", "day-apply", "day-arrange", "day-result")
        adjust("精简版", "pe", "exam")
        start("short", "pe", "exam")
    }

    @Test fun switchingProfileAndChangingDateClearAnswersEvenWithIdenticalCourses() {
        show()
        tap("day-safe")
        tap("day-tired")
        rule.runOnIdle { current = sample(id = "two") }
        absent("day-arrange", "day-apply", "day-result", "day-start")
        tap("day-safe")
        tap("day-arrange")
        tap("warmup-confirm")
        rule.onNodeWithTag("day-start").assertIsEnabled()
        val nextDay = today.copy(date = LocalDate.parse(today.date).plusDays(1).toString())
        rule.runOnIdle { current = sample(id = "two", state = nextDay) }
        absent("day-arrange", "day-apply", "day-result", "day-start")
        tap("day-safe")
        tap("day-arrange")
        rule.onNodeWithTag("day-start").assertIsNotEnabled()
    }

    private fun emptyDay(plan: PlanCalendar, date: String = today.date) =
        sample(state = today.copy(date = date, calendar = plan)).copy(rows = emptyList())

    @Test fun firstDraftAndUnscheduledDayPointToPublishingWithoutRoutineQuestions() {
        show(emptyDay(beforePublishing.copy(todayHint = "draft")))
        rule.onNodeWithTag("calendar-empty").assertTextContains("草稿尚未发布", substring = true)
            .assertTextContains("手机网页「排课 → 本周 → ${today.date}", substring = true)
            .assertTextContains("回手机刷新", substring = true)
        rule.onNodeWithTag("day-report").assertIsEnabled()
        absent("day-safe", "day-arrange", "day-text", "day-start")

        rule.runOnIdle { current = emptyDay(beforePublishing) }
        rule.onNodeWithTag("calendar-empty").assertTextContains("今天还没排课", substring = true)
            .assertTextContains("选择时段并发布", substring = true)
        absent("day-safe", "day-arrange", "day-text", "day-start")
        tap("day-report")
        tap("day-topic-chest")
        tap("day-chest")
        assertTrue(checkNotNull(current).view.state.symptoms.chest)
        absent("day-start", "warmup-confirm")
    }

    @Test fun firstDraftIsPrivateWhenPermissionOrCurrentDateIsMissing() {
        val draft = beforePublishing.copy(todayHint = "draft")
        show(emptyDay(draft.copy(canManage = false)))
        rule.onNodeWithTag("calendar-empty").assertTextContains("有管理权限的人", substring = true)
        rule.onNodeWithText("草稿", substring = true).assertDoesNotExist()
        absent("day-safe", "day-start")
        rule.runOnIdle { current = emptyDay(draft.copy(hintDate = LocalDate.parse(today.date).minusDays(1).toString())) }
        rule.onNodeWithTag("calendar-empty").assertTextContains("联网刷新", substring = true)
        rule.onNodeWithText("草稿", substring = true).assertDoesNotExist()
        rule.onNodeWithTag("day-report").assertIsEnabled()
        absent("day-safe", "day-start")
    }

    @Test fun offlineFirstDraftOnlyOffersRefreshAndReporting() {
        show(emptyDay(beforePublishing.copy(todayHint = "draft")), offline = true)
        rule.onNodeWithTag("calendar-empty").assertTextContains("联网刷新", substring = true)
        rule.onNodeWithText("草稿", substring = true).assertDoesNotExist()
        rule.onNodeWithTag("day-report").assertIsEnabled()
        absent("day-safe", "day-arrange", "day-start")
    }

    @Test fun refreshedNewWeekStillPointsToReviewOnlyIfTheWebPageRequiresIt() {
        val date = LocalDate.parse(today.date).plusDays(7).toString()
        val plan = pilot.copy(assignments = emptyList(), hintDate = date).withReceipt(pilot, emptyList(), fresh = true)
        assertFalse(plan.awaitingWeek)
        fun checkReviewHint() {
            rule.onNodeWithTag("calendar-empty").assertTextContains("手机网页「排课 → 本周 → $date", substring = true)
                .assertTextContains("若提示先复盘，到「评估复盘 → 周复盘与个人进度」核对网页标明的训练周", substring = true)
            absent("week-directions")
            absent("day-safe", "day-start")
        }
        show(emptyDay(plan.copy(todayHint = "draft"), date))
        checkReviewHint()
        rule.runOnIdle { current = emptyDay(plan, date) }
        checkReviewHint()
        rule.runOnIdle { current = emptyDay(plan.copy(todayHint = "rest"), date) }
        rule.onNodeWithTag("calendar-empty").assertTextEquals("今天计划休息")
        rule.onNodeWithTag("day-report").assertIsEnabled()
        absent("day-safe", "day-start")
    }

    @Test fun originalWeekPointsToAccountProfileAndWebMenuWithoutBorrowingReschedule() {
        val start = LocalDate.parse(today.date).minusDays(7).toString()
        val week = ReviewWeek("review", today.date, start, 1, 2)
        reviewWeek = week
        show(emptyDay(beforePublishing.copy(todayHint = "draft")))
        rule.onNodeWithTag("calendar-empty").assertTextContains("还没复盘", substring = true)
        rule.onNodeWithText("第 1 周 · 第 2 遍", substring = true).assertExists()
        absent("day-safe", "day-arrange", "day-start", "day-move")
        tap("week-directions")
        rule.onNodeWithText("https://example.test/base", substring = true).assertExists()
        rule.onNodeWithText("「更多」核对账号「松果」", substring = true)
            .assertTextContains("右上角选档案「样例」", substring = true)
        rule.onNodeWithText("评估复盘 → 周复盘与个人进度", substring = true)
            .assertTextContains(start, substring = true)
            .assertTextContains("也可只保存本周", substring = true)
        rule.onNodeWithText("底栏「排课」发布", substring = true).assertTextContains("「今天」点「刷新」", substring = true)
        assertTrue(activityActions.isEmpty() && launchUrls.isEmpty() && current?.events?.isEmpty() == true)
        rule.runOnIdle { reviewWeek = week.copy(kind = "decide") }
        rule.onNodeWithTag("calendar-empty").assertTextContains("复盘已保存，下一周还没定", substring = true)
        rule.onNodeWithText("「更多」核对账号", substring = true).assertDoesNotExist()
        tap("week-directions")
        rule.onNodeWithText("已存内容不用重填", substring = true)
            .assertTextContains("「下一周怎么走」选方向，点下方确认按钮", substring = true)
        rule.runOnIdle { reviewWeek = week.copy(kind = "check") }
        tap("week-directions")
        rule.onNodeWithText("点底栏「排课」，先处理列出的事项。").assertExists()
        rule.onNodeWithText("「下一周怎么走」", substring = true).assertDoesNotExist()
        rule.runOnIdle { reviewWeek = week.copy(kind = "decide") }
        rule.runOnIdle { current = emptyDay(beforePublishing.copy(canManage = false)) }
        absent("week-directions")
        rule.onNodeWithText("复盘已保存", substring = true).assertDoesNotExist()
        rule.runOnIdle { current = emptyDay(beforePublishing.copy(awaitingWeek = true)) }
        rule.onNodeWithTag("calendar-empty").assertTextContains("还没有取回本周安排", substring = true)
        absent("week-directions")
    }

    @Test fun nextTrainingWeekNeverDirectsMeToPublishToday() {
        val start = LocalDate.parse(today.date).plusDays(1).toString()
        val pre = beforePublishing.copy(weekStart = start, through = start, nextStart = start)
        // 旧的正文还在本机。周起日前看不到它，不影响补报入口。
        show(sample(state = today.copy(calendar = pre)))
        rule.onNodeWithTag("calendar-empty").assertTextContains("下周预排 → $start", substring = true)
        rule.runOnIdle { current = emptyDay(pre.copy(todayHint = "expired")) }
        rule.onNodeWithTag("calendar-empty").assertTextContains("下周预排 → $start", substring = true)
        absent("expired-directions")
        absent("day-safe", "day-arrange", "warmup-confirm", "day-start")
        rule.onNodeWithTag("day-report").assertIsEnabled()
        rule.runOnIdle { current = emptyDay(pre.copy(awaitingStart = true)) }
        rule.onNodeWithTag("calendar-empty").assertTextContains("课程已提前发布", substring = true)
        rule.runOnIdle { current = emptyDay(pre.copy(managed = true, assignments = listOf(main.copy(date = start)))) }
        rule.onNodeWithTag("calendar-empty").assertTextContains("查看后续安排", substring = true)
        tap("calendar-preview")
        rule.onNodeWithText("已看到后续安排", substring = true).assertExists()
        absent("day-safe", "day-start")
    }

    @Test fun completedTodayStillShowsTomorrowAndRefreshWithoutOfferingAnotherStart() {
        val tomorrow = LocalDate.parse(today.date).plusDays(1).toString()
        val next = beforePublishing.copy(weekStart = tomorrow, through = tomorrow, awaitingStart = true)
        val start = Start("done", "lesson-A-", "batch-A", "", false, 1, 1)
        val done = today.copy(calendar = next, starts = listOf(start),
            completedStartIds = listOf(start.id), closedStartIds = listOf(start.id))
        show(sample(state = done).copy(rows = emptyList()))
        rule.onNodeWithTag("calendar-next-start").assertTextContains(tomorrow, substring = true)
            .assertTextContains("课程已提前发布", substring = true).assertTextContains("刷新", substring = true)
        absent("day-safe", "day-start", "warmup-confirm", "calendar-empty")
        rule.onNodeWithTag("day-report").assertIsEnabled()
        rule.runOnIdle { current = sample(state = done.copy(calendar = next.copy(awaitingStart = false))) }
        absent("calendar-next-start")
    }

    @Test fun lastWeekSeparatesReviewAssessmentAndPublishing() {
        val start = LocalDate.parse(today.date).minusDays(6).toString()
        val week = ReviewWeek("review", today.date, start, 4)
        reviewWeek = week
        show(emptyDay(beforePublishing))
        tap("week-directions")
        rule.onNodeWithText("保存本周复盘后", substring = true)
            .assertTextContains("段末评估", substring = true).assertTextContains(start, substring = true)
        rule.onNodeWithText("复盘、评估和开下一段都不会自动发课", substring = true).assertExists()
        rule.onNodeWithText("到当天再刷新", substring = true).assertExists()
        rule.runOnIdle { reviewWeek = week.copy(kind = "check") }
        tap("week-directions")
        rule.onNodeWithText("点底栏「排课」，先处理列出的事项。").assertExists()
        rule.onNodeWithText("已存内容不用重填", substring = true).assertDoesNotExist()
        assertTrue(launchUrls.isEmpty() && current?.events?.isEmpty() == true)
    }

    @Test fun halfReminderNamesOnlyFormalTrainingOnATwoWalkDay() {
        val noon = Assignment("noon", today.date, "recovery", relaxId = "lunch", start = "12:00", end = "12:30")
        val night = noon.copy(id = "night", relaxId = "walk", start = "20:00", end = "20:30")
        val plan = pilot.copy(assignments = listOf(noon, night))
        val state = today.copy(calendar = plan, halfReminder = true)
        show(sample(state = state).copy(rows = emptyList()))
        rule.onNodeWithText("今天没有主课。独立活动", substring = true).assertExists()
        rule.onNodeWithText("首次恢复正式训练，只做一半的量", substring = true)
            .assertTextContains("独立活动按各自时段核对", substring = true)
        absent("day-start")
        rule.runOnIdle { current = sample(state = state.copy(recheckOn = today.date)).copy(rows = emptyList()) }
        rule.onNodeWithText("首次恢复正式训练", substring = true).assertDoesNotExist()
    }

    @Test fun lockedDayDoesNotOfferRepublishingOnEitherPhone() {
        show(emptyDay(beforePublishing.copy(managed = true, todayHint = "locked")))
        rule.onNodeWithTag("calendar-empty").assertTextContains("已锁定，不能重发", substring = true)
        absent("expired-directions", "day-start")
        rule.runOnIdle {
            current = emptyDay(beforePublishing.copy(managed = true, canManage = false))
            notice = com.yangxia.app.data.ScheduleNotice("one", "fixture", today.date, expired = false, locked = true)
        }
        rule.onNodeWithTag("calendar-empty").assertTextContains("已锁定，不能重发", substring = true)
        absent("expired-directions", "day-start")
        rule.runOnIdle { notice = notice?.copy(expired = true, locked = false) }
        rule.onNodeWithTag("calendar-empty").assertTextContains("重新发布", substring = true)
        rule.onNodeWithTag("expired-directions").assertExists()
    }

    @Test fun lastDayDraftAndExpiredPlanRemainVisibleAlongsideTheReview() {
        val start = LocalDate.parse(today.date).minusDays(6).toString()
        reviewWeek = ReviewWeek("review", today.date, start, 1, 1)
        show(emptyDay(beforePublishing.copy(todayHint = "draft")))
        rule.onNodeWithTag("calendar-empty").assertTextContains("草稿尚未发布", substring = true)
        rule.onNodeWithTag("week-directions").assertTextContains("还没复盘", substring = true)
        rule.runOnIdle { current = emptyDay(beforePublishing.copy(todayHint = "expired")) }
        rule.onNodeWithTag("calendar-empty").assertTextContains("安排已失效", substring = true)
        rule.onNodeWithTag("week-directions").assertExists()
        rule.runOnIdle { reviewWeek = reviewWeek?.copy(kind = "check") }
        rule.onNodeWithTag("calendar-empty").assertTextContains("核对条件", substring = true)
        absent("day-start", "day-safe")
    }

    @Test fun weekendNoticeDoesNotReplaceARestDayOrPreventPractice() {
        reviewWeek = ReviewWeek("review", today.date, LocalDate.parse(today.date).minusDays(6).toString(), 1)
        show(emptyDay(beforePublishing.copy(todayHint = "rest")))
        rule.onNodeWithTag("calendar-empty").assertTextEquals("今天计划休息")
        rule.onNodeWithTag("week-directions").assertExists()
        absent("day-safe", "day-start")
        rule.runOnIdle { current = sample(state = today.copy(calendar = beforePublishing)) }
        rule.onNodeWithTag("week-directions").assertExists()
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        absent("calendar-empty")
        rule.runOnIdle { current = sample(state = today.copy(calendar = pilot.copy(hintDate = today.date))) }
        rule.onNodeWithTag("week-directions").assertExists()
        tap("day-safe")
        rule.onNodeWithTag("day-arrange").assertIsEnabled()
        rule.runOnIdle { current = emptyDay(beforePublishing).let { it.copy(view = it.view.copy(
            state = it.view.state.copy(symptoms = Symptoms(chest = true), blocked = true, decision = "今天不练"))) } }
        absent("week-directions", "day-start", "day-safe")
    }

    @Test fun firstUnscheduledDayKeepsRecoveryGuidanceAndReporting() {
        val recovery = Recovery("original", LocalDate.parse(today.date).minusDays(1).toString(), "adult")
        val state = today.copy(calendar = beforePublishing, recoveries = listOf(recovery))
        show(sample(state = state).copy(rows = emptyList()))
        rule.onNodeWithText("病后第一次只能练半量课", substring = true)
            .assertTextContains("排课中心", substring = true)
        rule.onNodeWithTag("day-report").assertIsEnabled()
        absent("day-safe", "day-recover-adult", "day-start")
    }

    @Test fun undatedLessonRemainsPlayableAlongsideTheFirstDraft() {
        show(sample(state = today.copy(calendar = beforePublishing.copy(todayHint = "draft"))))
        absent("calendar-empty", "day-start")
        tap("day-safe")
        tap("day-arrange")
        start("")
    }

    @Test fun calendarGapsAndPauseOfferVoluntaryReportingWithoutRoutineQuestions() {
        val plan = PlanCalendar(true, false, emptyList())
        show(sample(state = today.copy(calendar = plan)))
        rule.onNodeWithTag("calendar-empty").assertExists()
        rule.onNodeWithTag("day-report").assertIsEnabled()
        absent("day-safe", "day-arrange", "day-start")
        rule.runOnIdle { current = sample(state = today.copy(calendar = plan.copy(paused = true, pauseId = "pause"))) }
        rule.onNodeWithTag("calendar-paused").assertExists()
        rule.onNodeWithText("排课中心 → 恢复计划", substring = true)
            .assertTextContains("请先同步所有设备", substring = true)
            .assertTextContains("请管理人到网页", substring = true)
            .assertTextContains("核对恢复条件。确认恢复后需重新发布安排。", substring = true)
        rule.onNodeWithTag("day-report").assertIsEnabled()
        absent("day-safe", "day-arrange", "day-start")
        tap("day-report")
        tap("day-topic-chest")
        tap("day-chest")
        val stopped = checkNotNull(current).view.state
        assertTrue(stopped.paused && stopped.symptoms.chest)
        assertEquals(stopped.pendingIds.single(), stopped.medicalIds.single())
        absent("prior-no-chest", "prior-yes-chest", "day-start")
    }
}
