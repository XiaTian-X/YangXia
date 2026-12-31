package com.yangxia.app.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.yangxia.app.data.GuideStop
import com.yangxia.app.data.SaveResult
import com.yangxia.app.data.PendingSafetyReport
import com.yangxia.app.day.*
import com.yangxia.app.service.RelaxTimerService
import com.yangxia.app.service.TimerStartResult
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.DayCache
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.ui.ListeningSlot
import com.yangxia.app.ui.ListeningVisit
import com.yangxia.app.ui.SavedPractice
import com.yangxia.app.ui.theme.TabularNumTextStyle
import com.yangxia.app.ui.theme.YangXiaColors as C
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.concurrent.atomic.AtomicLong

// 原始不适的待核和就医要求跨日仍在。按原身份和档案查找，日期和时区不能用来绕过待存报告。
internal val DayView.guideIdentity get() = listOf(cache.owner, profileId)

/** 只有待写入的报告随当前登录留在内存，换页不能绕过重试。问卷还要按原题隔离。 */
class DayWrites(private val endedUnsaved: (DayView, DayEvent) -> Unit = { _, _ -> }) {
    internal data class Supplement(val question: String, val event: DayEvent)
    internal class ActivityCheck(val text: String, val verifiedAt: Long? = null, val starting: Boolean = false)
    private val activityChecks = mutableStateMapOf<List<String>, ActivityCheck>()
    private fun activityKey(v: DayView, slot: Assignment) = listOf(v.cache.owner, v.profileId, v.date, slot.id)
    internal fun awaitingReadback() = activityChecks.filterValues { it.verifiedAt == null }

    // 只承认失败后发起、同一身份同一天且已入库的完整读取。等页面也看到该版本再放开。
    internal fun acceptReadback(pending: Map<List<String>, ActivityCheck>, cache: DayCache) {
        if (pending.isEmpty() || cache.blocked != null) return
        val state = runCatching { dayJson.decodeFromString<DayState>(cache.state) }.getOrNull() ?: return
        for (slot in state.appointments) {
            val key = listOf(cache.owner, cache.profileId, state.date, slot.id)
            val old = pending[key] ?: continue
            if (activityChecks[key] === old) activityChecks[key] = ActivityCheck(old.text, cache.elapsedAtSync, old.starting)
        }
    }
    private val activeRequests = mutableStateMapOf<List<String>, ActivityCheck>()

    internal fun sending(v: DayView, slot: Assignment) = activeRequests.containsKey(activityKey(v, slot))

    // 开始可能已在原机生效，须先核实这一项。单纯跳过未核不影响其他时段。
    internal fun pendingStart(v: DayView) = v.state.appointments.firstOrNull {
        it.kind == "recovery" && !it.completed && it.activityState != "skipped" &&
            (activeRequests[activityKey(v, it)]?.starting == true || checkFor(v, it)?.starting == true)
    }

    // 发送中会先收到本机的待核快照。仅为同一在途请求保持禁用的按钮和协程，
    // 不改缓存；未收到已开始的回执不能打开引导。退出、失败或重建时仍按待核处理。
    internal fun displayWhileRegistering(raw: DayView): DayView {
        val slot = raw.state.pendingActivityStart ?: return raw
        if (!slot.isFridayRecovery || activeRequests[activityKey(raw, slot)]?.starting != true) return raw
        val plan = raw.state.calendar ?: return raw
        return raw.copy(state = raw.state.copy(calendar = plan.copy(pendingStartId = null)))
    }

    internal suspend fun request(v: DayView, slot: Assignment, uncertain: String,
        endUnrecorded: DayEvent? = null, starting: Boolean = false, send: suspend () -> Unit) {
        val key = activityKey(v, slot)
        if (sending(v, slot) || checkFor(v, slot) != null || failedFor(v, slot) !== endUnrecorded) return
        if (endUnrecorded != null && canRetry(v, slot, endUnrecorded)) return
        if (pendingStart(v) != null) return
        val turn = ActivityCheck(uncertain, starting = starting)
        activeRequests[key] = turn
        var verified = false
        try {
            send()
            verified = true
            // 只有用户确认放弃且已经核实服务端结束，才移除这一次未入库的填写。
            if (endUnrecorded != null && activeRequests[key] === turn &&
                failedCompletions[v.identity + slot.id] === endUnrecorded) {
                failedCompletions.remove(v.identity + slot.id)
                endedUnsaved(v, endUnrecorded)
            }
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (_: Exception) {
            // 收件不确定时在原时段提供只读核对，不能自动重发。
        } finally {
            if (activeRequests[key] === turn) {
                if (!verified) activityChecks[key] = turn
                activeRequests.remove(key)
            }
        }
    }

    internal fun checkFor(v: DayView, slot: Assignment) = activityChecks[activityKey(v, slot)]
        ?.takeIf { !slot.completed && slot.activityState != "skipped" &&
            (it.verifiedAt == null || v.cache.elapsedAtSync < it.verifiedAt) }
        ?: if (!sending(v, slot) && v.state.pendingActivityStart == slot) ActivityCheck("", starting = true) else null
    internal val selections = mutableStateMapOf<List<String>, DaySelection>()
    internal val supplements = mutableStateMapOf<List<String>, Supplement>()
    // 只在本次主动点击后打开一次。进程重启、切换身份或改日后只保留手动入口。
    internal var openCalendarFor: List<String>? = null
    internal var justSaved by mutableStateOf<SavedPractice?>(null)
    // 本机离线引导没有服务器开始回执。仅区分结束和跳过，不生成练习或完成记录。
    internal val localStarts = mutableStateMapOf<List<String>, Set<String>>()
    // 只保留当前请求的状态。离开页面或旋转后可在原时段核对，不在本机另记完成。
    internal class TimerAttempt(val identity: List<String>, val slot: String?, val item: String) {
        var pending by mutableStateOf(true)
    }
    internal var timerAttempt by mutableStateOf<TimerAttempt?>(null)
        private set

    // 和服务器回执待核分开。等待第一帧时只保留原项，不要求刷新或补记。
    internal fun startingTimer(view: DayView) = timerAttempt?.takeIf { it.pending && it.identity == view.identity }

    internal fun timerNotice(view: DayView): String? {
        val attempt = timerAttempt?.takeIf { !it.pending && it.identity == view.identity } ?: return null
        if (view.guideIdentity in guideStops || view.state.paused || view.state.needsSync ||
            view.state.calendar?.pendingChange == true || !view.permitsTimer(attempt.item, attempt.slot)) return null
        val slot = view.state.appointments.firstOrNull { it.id == attempt.slot }
        if (slot != null) {
            if (slot.id in view.pendingActivityIds || checkFor(view, slot) != null ||
                sending(view, slot) || failedFor(view, slot) != null) return null
            val activity = view.recoveryLesson(slot.id) ?: return null
            val registered = if (slot.activityState == "started") "已登记开始，" else ""
            return "${slot.period}${activity.label}${registered}计时未启动。需要计时，请核对原时段后点「重新计时」。"
        }
        val name = view.spec.relax.firstOrNull { it.id == attempt.item }?.label ?: return null
        return "${name}计时未启动。需要计时，请回到原活动点「重新计时」。"
    }

    internal fun beginTimer(identity: List<String>, slot: String?, item: String, offline: Boolean,
        dispatch: ((TimerStartResult) -> Unit) -> Boolean) {
        val attempt = TimerAttempt(identity, slot, item)
        timerAttempt = attempt
        val sent = dispatch { result ->
            if (timerAttempt === attempt && attempt.pending) {
                if (result == TimerStartResult.DECLINED) attempt.pending = false
                else {
                    timerAttempt = null
                    if (result == TimerStartResult.RUNNING && offline && slot != null)
                        localStarts[identity] = localStarts[identity].orEmpty() + slot
                }
            }
        }
        if (!sent) attempt.pending = false
    }
    internal val failedCompletions = mutableStateMapOf<List<String>, DayEvent>()
    // 保存失败与别处的同步可能交错。服务已核实完成或结束时，旧失败不能再挡住本日其他时段。
    internal fun failedFor(v: DayView, slot: Assignment): DayEvent? =
        if (slot.completed || slot.activityState == "skipped") null else failedCompletions[v.identity + slot.id]
    internal fun canRetry(v: DayView, slot: Assignment, event: DayEvent) =
        event.date == v.date && event.recoveryAssignmentId == slot.id && event.decision == v.state.decision &&
            v.permitsRecoveryConfirmation(slot)
    // 改按非训练日后，短时段可有单独的临时选项。已有未存填写或待核操作时，同项不能绕过原时段重做。
    internal fun permitsTemporary(v: DayView, id: String) = pendingStart(v) == null && v.permitsTemporary(id) &&
        v.state.appointments.none { it.relaxId == id && (sending(v, it) || failedFor(v, it) != null || checkFor(v, it) != null) }
    internal val sportStops = mutableStateMapOf<List<String>, DayEvent>()
    internal val safetyReports = mutableStateMapOf<String, PendingSafetyReport>()
    internal val guideStops = mutableStateMapOf<List<String>, GuideStop>()

    internal fun clear() {
        selections.clear()
        supplements.clear()
        sportStops.clear()
        guideStops.clear()
        safetyReports.clear()
        openCalendarFor = null
        justSaved = null
        localStarts.clear()
        timerAttempt = null
        failedCompletions.clear()
        activityChecks.clear()
        activeRequests.clear()
    }
}

class DayActions internal constructor(
    val screen: DayScreen,
    val rules: DayRules,
    val save: (DayView, DayEvent) -> Unit,
    val hit: (DayView, DaySelection, () -> Unit) -> Unit,
    val open: (CachedCourseEntity, DayAnswers) -> Unit,
    val sync: () -> Unit,
    val prepare: (CachedCourseEntity) -> Unit = {},
    val offline: Boolean = false,
    val append: (DayView, DayEvent, () -> Unit) -> Unit = { v,e,done -> save(v,e); done() },
    val freshDay: suspend (String) -> DayView? = { null },
    val watch: suspend (String) -> Unit = {},
    val writes: DayWrites = DayWrites(),
    val activity: suspend (DayView, Assignment, String) -> DayView = { _, _, _ -> error(REFRESH_DAY) },
    val webAddress: String = "",
    val calendarBrowser: (android.content.Context) -> ((String) -> Boolean)? = ::installedBrowser,
    val reload: () -> Unit = {},
    val lessonVolume: Int = 0,
    val forceOfflineVoice: Boolean = false,
    val reviewWeek: ReviewWeek? = null,
    val webAccount: String = "",
    val scheduleNotice: com.yangxia.app.data.ScheduleNotice? = null,
    internal val preview: ((ListeningSlot?) -> Unit)? = null,
    internal val listening: ListeningVisit? = null,
    val lessonReading: () -> Boolean = { com.yangxia.app.audio.LessonReader.active },
    val stopLessonReading: () -> Boolean = ::stopBreathingLesson,
    val speechDevice: DevicePrefs? = null,
    val speechPlan: (suspend (CachedCourseEntity, DayView, DevicePrefs, String?) -> PlayerPlanResultDto?)? = null,
)

@Composable
internal fun Panel(title: String, warning: Boolean = false, body: @Composable ColumnScope.() -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(if (warning) C.WarnSoft else C.Surface, RoundedCornerShape(18.dp))
            .border(1.dp, if (warning) C.WarnLine else C.CardLine, RoundedCornerShape(18.dp))
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (title.isNotEmpty()) Text(title, fontWeight = FontWeight.Bold, fontSize = 18.sp, color = if (warning) C.WarnInk else C.Ink)
        body()
    }
}

@Composable
internal fun Action(label: String, enabled: Boolean = true, tag: String = "", run: () -> Unit) {
    Button(
        onClick = run,
        enabled = enabled,
        shape = RoundedCornerShape(16.dp),
        modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp).testTag(tag),
        colors = ButtonDefaults.buttonColors(containerColor = C.Accent),
    ) { Text(label, fontSize = 16.sp, fontWeight = FontWeight.Bold) }
}

@Composable
internal fun Pick(label: String, selected: Boolean, enabled: Boolean = true, tag: String = "", action: () -> Unit) {
    FilterChip(
        selected = selected,
        onClick = action,
        enabled = enabled,
        shape = RoundedCornerShape(14.dp),
        colors = FilterChipDefaults.filterChipColors(
            containerColor = C.Ground,
            labelColor = C.Ink,
            selectedContainerColor = C.AccentSoft,
            selectedLabelColor = C.AccentStrong,
            disabledContainerColor = C.Ground.copy(alpha = 0.6f),
            disabledSelectedContainerColor = C.AccentSoft.copy(alpha = 0.75f),
        ),
        border = FilterChipDefaults.filterChipBorder(
            enabled = enabled,
            selected = selected,
            borderColor = C.Line,
            selectedBorderColor = C.Accent,
            selectedBorderWidth = 1.5.dp,
        ),
        label = {
            Text(
                text = label,
                fontSize = 14.sp,
                lineHeight = 21.sp,
                fontWeight = if (selected) FontWeight.Bold else FontWeight.Normal,
                modifier = Modifier.padding(vertical = 7.dp),
            )
        },
        modifier = Modifier.fillMaxWidth().heightIn(min = 46.dp).testTag(tag),
    )
}

@Composable
private fun UnverifiedReport() {
    Text("点选时没有核实原日期。这条报告不能自动补存，刷新也不能补回当时的日期依据。请先停练，保留原设备和记录。到网页「评估与复盘 → 周复盘与个人进度」核对原周的不适，不要改填到今天。", color = C.WarnInk)
}

@Composable
internal fun DayPanel(
    actions: DayActions, profile: CachedProfileEntity, courses: List<CachedCourseEntity>, focusId: String?, busy: Boolean,
    entryAction: EntryAction? = null, saved: SavedPractice? = null,
) {
    val v = actions.screen.view?.takeIf { it.profileId == profile.profileId && it.spec.age == profile.age }
        ?.let(actions.writes::displayWhileRegistering)
    if (v == null) {
        val problem = actions.screen.problem.ifBlank { REFRESH_DAY }
        Panel("暂时不能开练", true) {
            Text(when {
                entryAction == null -> problem
                problem == SCREEN_REQUIRED -> "安全筛查尚未完成。请在网页核对原档，仍需遵守原有限制。"
                problem == REFRESH_DAY -> "当前没有可用的当天安排，请先核对原档。"
                else -> problem
            })
            if (problem == REFRESH_TEEN) {
                Action("刷新今天的课程", !busy, "practice-refresh", actions.reload)
            } else if (saved?.profileId == profile.profileId && saved.notice == null && saved.next != null &&
                saved.result != SaveResult.WITHDRAWN) {
                Text("请联网刷新。仍未取到时，请有管理权限的人到网页「排课中心」按原训练日核对发布结果。")
                Action("刷新今天的课程", !busy, "practice-refresh", actions.reload)
            }
        }
        SyncDays(actions.screen.pendingDayCount, busy, actions.sync)
        if (entryAction != null) EntryPanel(profile.profileId, entryAction)
        return
    }
    val s = v.state
    val currentSave = saved?.takeIf { it.appliesTo(v.date) }
    val heldByReceipt = currentSave?.holds(v.date) == true
    val calendar = s.calendar
    if (calendar != null) {
        var foreground by remember { mutableStateOf(false) }
        var away by remember(v.identity) { mutableStateOf(false) }
        LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
            foreground = true
            if (away && calendar.pendingChange) actions.reload()
            away = false
        }
        LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { foreground = false; away = true }
        DisposableEffect(v.identity) {
            onDispose {
                if (actions.writes.openCalendarFor == v.identity) actions.writes.openCalendarFor = null
            }
        }
        val timer by RelaxTimerService.timer.collectAsState()
        if (foreground && timer == null && !calendar.pendingChange) LaunchedEffect(v.profileId, v.cache.owner) { actions.watch(v.profileId) }
    }
    val time = Instant.ofEpochMilli(v.cache.syncedAt).atZone(ZoneId.of(v.cache.timezone)).format(DateTimeFormatter.ofPattern("MM-dd HH:mm"))
    val writes = actions.writes
    val identity = v.identity
    // 必须在清理过期的普通调整之前识别原档未落盘的不适。切档不泄露原报告，换日不重写日期。
    val previous = writes.safetyReports.values.firstOrNull {
        it.original.guideIdentity == v.guideIdentity && it.original.identity != identity
    }
    if (previous != null) {
        Panel("先保存 ${previous.original.date} 的不适", true) {
            Text("今天是 ${v.date}。这条报告还没存好，暂不开练。")
            if (!previous.verified) UnverifiedReport()
            else if (previous.original.date > v.date)
                Text("原报告日期晚于今天。请核对手机时间和原档时区，联网刷新。不要改成今天的情况。")
            else Action("重试保存原报告", !busy, "day-retry-original") {
                val done = {
                    writes.selections.remove(previous.original.identity)
                    writes.sportStops.remove(previous.original.identity)
                    writes.supplements.remove(previous.original.identity)
                    Unit
                }
                if (previous.selection != null) actions.hit(v, previous.selection, done)
                else actions.append(v, checkNotNull(previous.event), done)
            }
        }
        return
    }
    val held = writes.sportStops[identity]
    val guideStop = writes.guideStops[v.guideIdentity]
    var sport by remember(v.identity) { mutableStateOf<Pair<String,(String) -> Unit>?>(null) }
    var other by remember(v.identity) { mutableStateOf(false) }
    val recordSport: (String, (String) -> Unit) -> Unit = { category, saved ->
        sport = category to saved
    }
    val saving = writes.selections[identity]
    val adding = writes.supplements[identity]
    val timer by RelaxTimerService.timer.collectAsState()
    val slots = s.appointments
    val rows = courses.filter(v::permitsCourse)
    // 后续日期的课也要按自己的实收快照取名，不能从今天的 rows 或当前场地猜测。
    val lessons = remember(v, courses) {
        calendar?.assignments.orEmpty().filter { it.kind == "formal" }
            .associate { it.id to v.assignmentName(it, courses) }
    }
    // 首次按日发布前，只有草稿也会返回 managed=false。保留原来不绑日期的实课与已开练记录。
    val emptyPilotDay = calendar != null && (calendar.pilot || calendar.beforeStart(v.date) || calendar.unverifiedStart || calendar.awaitingStart) &&
        slots.isEmpty() && rows.isEmpty() && s.starts.isEmpty()
    val localStarts = writes.localStarts[identity].orEmpty()
    val starting = writes.startingTimer(v)
    val active = writes.pendingStart(v) ?: slots.firstOrNull { !it.completed && it.kind == "recovery" && it.activityState != "skipped" &&
        (it.id == timer?.assignmentId || it.id == starting?.slot || it.activityState == "started" || it.id in localStarts) }
    val pilot = calendar?.pilot == true && calendar.managed
    val focusable = if (heldByReceipt || v.hasConsumedUnclosedStart || v.restoreReview || held != null || guideStop != null) emptyList()
        else s.focusableSlots().filter {
            (active == null || it.id == active.id) && when (it.kind) {
                "formal" -> rows.isNotEmpty()
                else -> (it.elective == null || profile.product == FRIDAY_PRODUCT && !profile.trainingAfterMax) &&
                    (v.recoveryLesson(it.id) != null || v.needsMoreTime(it))
            }
        }
    // 普通刷新、其他未开始活动的跳过，不应重置本次判断。更换身份、时段或实收课程则重新核对。
    val layout = slots.map { it.copy(activityState = null, completed = false) }
    val snapshots = rows.map { it.courseRecordId to it.snapshotHash }.sortedBy { it.first }
    val focus = remember(identity, layout, snapshots, calendar?.pendingChange) {
        // 仅在试听覆盖着今天页且页面重建时恢复。退出试听本身不重建，也不转移本人填写。
        DayFocus().apply {
            val original = actions.listening?.takeIf { it.identity == identity }?.selection
            if (original != null && actions.preview != null && calendar?.pendingChange == false &&
                original.slots == slots && original.courses == snapshots && focusable.any { it.id == original.id })
                keep(original.id)
        }
    }
    // 新限制可以收起其他入口，但不能把本次回答挪给另一项或强迫本人再答。
    val selected = slots.firstOrNull { it.id == focus.selected && !it.completed && it.activityState != "skipped" &&
        (active == null || active.id == it.id) }
    val target = focusable.firstOrNull { it.id == selected?.id }
        ?: selected?.takeIf { pilot && !s.needsSync && !s.paused && s.starts.isEmpty() &&
            s.decision in setOf("按非训练日过", "精简版", "最低可行") }
        // 保存主课不替本人选择下一项独立活动，即使只剩一个时段。
        ?: focusable.singleOrNull()?.takeUnless { it.kind == "recovery" && s.starts.isNotEmpty() && active == null }
    val locked = busy || other || sport != null || held != null || guideStop != null || saving != null || adding != null
    val after = remember(v, courses, currentSave) { v.practiceNext(currentSave, courses) }
    val links = remember(focus, s.starts, currentSave, after?.problem) {
        PracticeLinks(after?.next != null && currentSave?.requested == true && !currentSave.presented)
    }
    SideEffect { if (after?.next != null) currentSave?.presented = true }
    if (after != null && held == null && guideStop == null && saving == null && adding == null &&
        (target?.kind != "recovery" || after.problem != null) && !profile.hasConflict) {
        PracticeActions(after, links, s.training?.period.orEmpty(), locked, actions.reload)
    }
    Panel("今天 · ${v.date}") {
        // 锁屏时系统可能重建页面，原计时按钮此时还在当天核对步骤之后。
        if (timer == null && !heldByReceipt && !profile.hasConflict && guideStop == null && held == null)
            writes.timerNotice(v)?.let {
                Text(it, color = C.WarnInk, modifier = Modifier.testTag("day-timer-declined"))
            }
        val week = actions.reviewWeek?.takeIf {
            !locked && !heldByReceipt && !profile.hasConflict && !actions.offline && !v.hasConsumedUnclosedStart &&
                it.matches(v) && calendar?.missingRows(courses) == false
        }
        if (calendar != null && (calendar.managed || calendar.paused || emptyPilotDay)) {
            SchedulePreview(v, calendar, actions, locked, recordSport, focus, focusable, target, lessons,
                profile, week)
            if (!profile.hasConflict && !busy && !heldByReceipt && guideStop == null && held == null && saving == null) {
                remember(v, courses) { v.pickupNotice(courses) }?.let {
                    if (!it.complete)
                        Text(it.text, color = C.WarnInk, modifier = Modifier.testTag("today-course-missing"))
                    else if (!actions.offline)
                        Text(it.text, color = C.AccentStrong, modifier = Modifier.testTag("today-course-received"))
                }
            }
            SlotSwitchNotice(focus, focusable, locked)
            val canRead = !locked && entryAction == null && !heldByReceipt && !profile.hasConflict && active == null && timer == null &&
                !s.needsSync && !v.reviewRestricted && !focus.dirty && slots.none {
                    writes.sending(v, it) || writes.failedFor(v, it) != null || writes.checkFor(v, it) != null
                }
            StretchReading(v, profile.product, canRead)
        } else {
            PersonalAgenda(v, locked, recordSport)
            // 没启用周课表的原发布仍可照常跟练。
            if (week != null) ReviewPath(week, profile, actions, false)
            // 今天的实练记录与明天的预发课各自保留。这里只提示日期，不能替换完成或不适状态。
            if (calendar != null && calendar.awaitingStart && calendar.beforeStart(v.date) && s.starts.isNotEmpty()) {
                Text("新训练周从 ${calendar.weekStart} 开始。课程已提前发布，到开始日请联网点「刷新」取课。",
                    modifier = Modifier.testTag("calendar-next-start"), color = C.Ink2)
            } else if (rows.isEmpty() && !s.cannotStart && !profile.hasConflict && !v.reviewRestricted && s.starts.isEmpty() && week == null) {
                Text("今天还没取到可核实的课程。请联网点「刷新」。仍没有时，请管理人在网页「排课 → 发布跟练课程到手机 → 选择训练日」核对原版本。", color = C.Ink2)
            }
        }
        Text((if (actions.offline) "离线 · " else "") + "上次同步 $time（${v.cache.timezone}）" +
            if (s.needsSync) "" else "\n${s.recheckOn} 起须联网复核",
            fontSize = 13.sp, lineHeight = 18.sp, color = if (actions.offline) C.WarnInk else C.Ink2)
        if (calendar?.pendingChange == true) ChangeReadback(calendar, actions, busy, identity)
        else if (s.needsSync && week?.kind == "return")
            Text("完成网页核对前，暂停跟练和放松引导，仍可补报、同步。办理后回「今天」点「刷新」。", color = C.WarnInk)
        else if (s.needsSync) Text("请联网点「刷新」并完成复核。复核前暂停跟练和放松引导，仍可补报、同步。", color = C.WarnInk)
        if (!s.needsSync && s.halfReminder) Text(
            "中断后首次恢复正式训练，只做一半的量。请按当天核对结果确认半量课。" +
                if (calendar?.assignments?.any { it.date == v.date && it.kind == "recovery" } == true)
                    "独立活动按各自时段核对。" else "",
            color = C.WarnInk)
        Text(if (actions.offline) "离线时看不到其他设备的新限制。今天只用这台手机，换设备前先联网同步。"
            else "今天只用这一台，换设备前先联网同步。", color = C.WarnInk, fontSize = 13.sp, lineHeight = 18.sp)
        PendingActivityNotice(v, allowDetails = !profile.hasConflict && entryAction == null &&
            !heldByReceipt && held == null && guideStop == null)
        SyncDays(v.queued, busy, actions.sync, v.hasPriorPending)
    }
    sport?.let { (kind, saved) ->
        key(v.identity, kind, saved) {
            OtherSport(v, actions, busy, writes, kind, saved)
            TextButton({ saved(""); sport = null }, enabled = !busy && held == null) { Text("关闭本次运动记录") }
        }
    }
    // 本机写入与网络同步分开。换批次、撤课或限制变严都不能丢掉尚未写入的选择。
    LaunchedEffect(identity) {
        // 新的档案日或规则不能重放旧选择。切换到另一份档案时不能丢掉原档案的待写报告。
        fun obsolete(key: List<String>) = key != identity && key[0] == v.cache.owner && key[1] == v.profileId
        writes.selections.keys.removeAll(::obsolete)
        writes.localStarts.keys.removeAll(::obsolete)
        writes.supplements.keys.removeAll(::obsolete)
        writes.sportStops.keys.removeAll(::obsolete)
    }
    val reported = remember(v.identity) { mutableMapOf<String, String>() }
    fun DaySelection.signal() = fall ?: yes.singleOrNull()?.takeIf { id -> v.spec.questions.any { it.id == id && it.safety } }
    fun submit(choice: DaySelection) {
        val previous = writes.selections[identity]
        if (previous != null && previous != choice) return
        // 只恢复本人尚未写入的这一次报告。已经入库的历史记录仍须逐题核对。
        choice.signal()?.let { reported[choice.id] = it }
        writes.selections[identity] = choice
        actions.hit(v, choice) { writes.selections.remove(identity, choice) }
    }
    saving?.let { choice ->
        if (!busy) Panel("今天的情况还没有存好", true) {
            Text("先别开练。请按原记录重试保存，存到手机后再继续核对，不用等联网。")
            Action("重试保存", true, "day-retry") { submit(choice) }
        }
    }
    if (adding != null && adding.event.priorId !in s.pendingIds) {
        Panel("补报还没有存好", true) {
            Text("待核对的记录有变化。请先保存刚补报的不适，再继续核对。")
            Action("重试保存", !busy, "prior-retry") {
                actions.append(v, adding.event) { writes.supplements.remove(identity, adding) }
            }
        }
        return
    }
    if (s.training?.completed == false && rows.isEmpty() && !s.paused && !s.needsSync && after?.problem == null)
        Text("本次正式课尚未取到或已撤回。请在「今天」联网刷新，仍未取到时请管理人在网页「排课中心 → 本周 → ${v.date}」核对发布结果。", color = C.WarnInk)
    val batches = rows.groupBy { it.batchId }
    val bound = s.starts.firstOrNull()?.batchId
    var chosen by remember(v.identity, focusId) { mutableStateOf<String?>(null) }
    LaunchedEffect(focusId, rows) {
        if (chosen == null && focusId != null) chosen = rows.find { it.courseRecordId == focusId }?.batchId
    }
    val batch = bound ?: chosen?.takeIf { it in batches } ?: batches.keys.firstOrNull()
    if (bound == null && batches.size > 1 && !s.blocked) {
        Panel("今天练哪一课") {
            for ((id, group) in batches) {
                val c = group.firstOrNull { it.variant.isEmpty() && it.part == 1 } ?: group.first()
                val title = remember(c) { c.lessonName()?.let { "${it.label} · 第 ${c.week} 周" } }
                Pick(title ?: ("第 ${c.week} 周 ${c.day} 日" + if (c.half) " · 半量" else ""), batch == id, !busy && saving == null) { chosen = id }
            }
        }
    }
    val group = batches[batch].orEmpty()
    val next = s.completedStartIds.size + 1
    // 跳过未开始的另一项不能打断计时或清空正在选择的调整。只有实际结束活动才重新核对。
    val startedHere = remember(v.identity) { mutableStateMapOf<String, Boolean>() }
    val appointments = s.appointments
    SideEffect {
        for (slot in appointments) if (slot.activityState == "started") startedHere[slot.id] = true
    }
    val finishedActivities = if (calendar?.pilot == true) appointments.filter {
        it.kind == "recovery" && (it.completed || it.activityState == "skipped" && (startedHere[it.id] == true || it.id in localStarts))
    }.map { it.id } else emptyList()
    val entry = entryAction.takeUnless { it == EntryAction.REVIEW_ON_WEB && rows.isNotEmpty() }
    key(v.identity) {
        if (guideStop != null) {
            val date = guideStop.event.date
            Panel("请先停下，${date} 的不适还没有存好", true) {
                Text("先别开练。按《安全须知》处理，必要时就医。")
                if (date < v.date && !guideStop.dateVerified) {
                    UnverifiedReport()
                } else if (date > v.date) {
                    Text("请核对手机时间和原档时区，联网刷新。不能改为今天的情况。")
                } else {
                    Text("请按原日期重试保存，存到手机后再逐项核对。")
                    Action("重试保存", !busy, "guide-stop-retry") { actions.saveGuideStop(v, guideStop) }
                }
            }
        } else if (held != null) {
            Panel("请先停下，运动中的不适尚未存好", true) {
                Text("按《安全须知》处理。写入本机前暂停开练和活动引导。")
                if (sport == null && !other) Action("重试保存这次不适", !busy, "sport-retry") {
                    actions.append(v,held) { writes.sportStops.remove(identity,held) }
                }
            }
        } else if (s.pendingIds.isNotEmpty()) {
            DayLimits(v, profile.product)
            if (entry != null) EntryPanel(v.profileId, entry)
            // 同一条补答新增就医等限制时，保留已经逐题核对的回答。
            PriorSafety(v, actions, busy || saving != null, reported, writes)
        } else key(focus, target?.id, finishedActivities, s.paused, batch, next, s.needsSync, s.conflict, s.requiresReview,
            v.hasConsumedUnclosedStart, s.cannotStart && s.decision != "按非训练日过") {
            // 选中独立活动时，让标题直接接上本时段的核对。主课整理仍可从上方单独查看。
            if (target?.kind == "recovery" && s.completedStartIds.isNotEmpty() && !heldByReceipt &&
                after?.problem == null && !links.checking && saving == null && adding == null && active == null) {
                CompletedPart(v, group, actions, busy)
            }
            SelectedSlot(v, focus, target, lessons[target?.id]) {
                Questions(v, group, profile, actions, busy, next, entry, saving, saving?.signal(),
                    focus, target, focusable.isNotEmpty() && target == null, emptyPilotDay,
                    links, after, heldByReceipt, lessons[s.training?.id], ::submit)
            }
        }
        // 其他运动的首项不适会立刻停练，仍须留在原表单中供本人继续补报。
        if (sport == null) OutlinedButton({ other = !other }, enabled = !busy && held == null && guideStop == null, modifier = Modifier.fillMaxWidth().testTag("day-other")) { Text(if (other) "收起其他运动" else "记其他运动") }
        if (other) OtherSport(v, actions, busy, writes)
    }
    if (actions.preview != null && !heldByReceipt && !profile.hasConflict && !v.reviewRestricted &&
        slots.none { writes.sending(v, it) || writes.checkFor(v, it) != null || writes.failedFor(v, it) != null } &&
        !s.cannotRelax && !focus.dirty && entryAction == null && !s.halfReminder && !v.hasConsumedUnclosedStart) {
        val reading = actions.lessonReading()
        OutlinedButton(
            onClick = { actions.preview(target?.let { ListeningSlot(it.id, slots, snapshots) }) },
            enabled = !locked && active == null && timer == null && !reading,
            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("today-listening"),
        ) { Text("冥想与放松试听 · 不记录完成") }
        if (reading) {
            // 讲解卡可能已收起。停止失败时仍由原朗读占用，重试不代替本人开始试听。
            var stopFailed by remember(identity) { mutableStateOf(false) }
            if (stopFailed) Text("还不能确认朗读已停止。请重试，或等朗读结束。", color = C.WarnInk)
            else Text("课前讲解正在朗读。请先停止朗读，再点试听。", color = C.Ink2)
            TextButton(
                onClick = { stopFailed = !actions.stopLessonReading() },
                modifier = Modifier.testTag("listening-stop-reading"),
            ) { Text(if (stopFailed) "重试停止朗读" else "停止朗读") }
        } else if (active != null || timer != null) Text("请先处理当前活动，再试听。", color = C.Ink2)
    }
    Text("未经专业审核，不是医学建议，不能替代医生的判断。练的时候疼、头晕、胸闷，马上停下。", color = C.Ink2, modifier = Modifier.testTag("today-disclaimer"))
}

@Composable
private fun SyncDays(count: Int, busy: Boolean, sync: () -> Unit, includesEarlier: Boolean = false) {
    if (count > 0) OutlinedButton(sync, enabled = !busy) {
        Text(if (includesEarlier) "还有 ${count} 条记录待传，点此同步" else "还有 ${count} 条当天记录待传，点此同步")
    }
}

@Composable
private fun EntryPanel(id: String, action: EntryAction) {
    if (action == EntryAction.REVIEW_ON_WEB) {
        var expanded by remember(id) { mutableStateOf(false) }
        OutlinedButton(onClick = { expanded = !expanded }, modifier = Modifier.fillMaxWidth()) {
            Text(if (expanded) "收起网页核对方法" else "在哪里核对原档案？")
        }
        if (expanded) {
            Text("自己管理的档案，请用原账号登录养夏网页。家人代管的档案，请有管理权限的家人登录，与你当面核对。")
            Text("打开“家庭与档案”，选择原档代号，在这份档案的设置里查看下一步。如有旧设备授权限制，重新登录或绑定也不能解除限制。")
        }
        return
    }
    var details by remember(id) { mutableStateOf(false) }
    Panel("本次不能自行调整首次开始日", true) {
        Text("手机曾获准访问这份档案，无法排除离线记录。请保留原档和原设备。")
        OutlinedButton(onClick = { details = !details }, modifier = Modifier.fillMaxWidth().testTag("entry-details")) {
            Text(if (details) "收起说明" else "查看原档限制")
        }
        if (details) {
            Text("登录养夏网页，打开“家庭与档案”，选择原档代号，在该档案的设置里查看原因。已有安全问题仍须补答，无需为补办新增当天记录。")
            Text("如有待传记录，请在原设备的“今天”页同步。同步只能补齐记录，解绑、退出或反复同步都不能清除旧授权历史。不要卸载或清空数据。")
        }
    }
}

@Composable
private fun DayLimits(v: DayView, product: String) {
    val s = v.state
    val spec = v.spec
    Panel(when {
        v.restoreReview -> "备份恢复后有未核对的限制"
        s.paused -> "计划已暂停，仍可补报实际情况"
        s.needsSync -> "先联网刷新并核对档案"
        s.conflict -> "当天开练记录有冲突。请先同步所有设备，再到网页「排课中心 → 每周状态与其他运动」与本人核对。"
        s.pendingIds.isNotEmpty() -> "已停练，继续补完安全问题"
        spec.age == "a13" && s.medicalIds.isNotEmpty() -> "继续停练，先核对医生是否同意恢复"
        s.fallIds.isNotEmpty() -> "摔倒后停练，安全后告诉家人并问医生"
        else -> if (s.blocked) s.decision else "请先完成病后复核"
    }, true) {
        if (v.restoreReview) Text("请恢复匹配的备份，或从保留原记录的设备补传，再联网刷新。不要另填新报告代替原记录。核对完成前仍保留限制。")
        if (s.decision != "按非训练日过") Text("不能换一节课继续。若有其他情况，请一并核对。")
        if (s.medicalIds.isNotEmpty()) Text(
            if (spec.age == "a13") "按《安全须知》处理。医生同意恢复后，请同步所有设备，和有管理权限的家长一起在网页「排课中心 → 每周状态与其他运动」核对本次医生同意。"
            else "安全后问医生，并在网页「排课中心 → 每周状态与其他运动」核对本次医生同意。不能只换成半量课。"
        )
        if (s.symptoms.any) Text("已记下不适。停止训练，按《安全须知》处理，必要时就医。")
        for (id in s.fallIds) Text("摔倒报告 · ${id.takeLast(8)}")
        for (r in s.recoveries.filter { it.kind == "senior" }) Text("病后报告 · ${r.id.takeLast(8)}")
        if (s.fallIds.isNotEmpty() || s.recoveries.any { it.kind == "senior" }) {
            Text("先同步所有设备，请管理人和本人按网页「排课中心」的待办顺序核对。" +
                if (s.fallIds.isNotEmpty()) "如需重筛，先完成重筛，再核对摔倒触发评估。" else "")
            Text("未关联的报告请到「评估与复盘 → 评估 → 触发 → 核对手机报告」选对应编号。按实际发生日期填写，已有对应评估可直接关联。已关联的不用重做，按待办继续。")
        }
        if (s.recoveries.isNotEmpty()) Text(spec.recovery)
        if (spec.moveDay.isNotBlank() && !s.requiresReview && !s.symptoms.any && s.fallIds.isEmpty() &&
            s.pendingIds.isEmpty() && (spec.age != "a13" || s.decision == "按非训练日过"))
            Text(spec.moveDayGuide(product))
    }
}

@Composable
private fun Questions(
    v: DayView, rows: List<CachedCourseEntity>, p: CachedProfileEntity, a: DayActions, busy: Boolean,
    next: Int, entryAction: EntryAction?, saving: DaySelection?, unsavedSignal: String?,
    focus: DayFocus, target: Assignment?, pickSlot: Boolean, emptyPilotDay: Boolean,
    links: PracticeLinks, after: PracticeNext?, heldByReceipt: Boolean, lesson: String?, submit: (DaySelection) -> Unit,
) {
    val context = LocalContext.current
    val s = v.state
    val spec = v.spec
    val day = rows.firstOrNull()?.day.orEmpty()
    val hasStop = s.cannotStart
    val unclosedStart = v.hasConsumedUnclosedStart
    val endedEarly = s.starts.any { it.id in s.closedStartIds && it.id !in s.completedStartIds }
    val finished = s.starts.firstOrNull()?.let { next > it.parts } == true || s.training?.completed == true
    val continuation = next > 1 && !finished
    val scheduled = s.calendar?.managed == true
    val activity = s.appointments.any { it.kind == "recovery" && !it.completed && it.activityState != "skipped" }
    val pilot = scheduled && s.calendar?.pilot == true
    val hasLesson = !unclosedStart && !endedEarly && !finished && rows.isNotEmpty()
    val formal = hasLesson && (!pilot || target?.kind == "formal")
    val rest = s.decision == "按非训练日过"
    val textOnly = !scheduled && rows.isEmpty() && s.starts.isEmpty()
    var stable by remember { mutableStateOf(false) }
    var applied by remember { mutableStateOf(false) }
    var moving by remember { mutableStateOf(false) }
    var skipMain by remember { mutableStateOf(false) }
    val timer by RelaxTimerService.timer.collectAsState()
    val startedActivity = a.writes.startingTimer(v) != null ||
        s.appointments.any { !it.completed && (it.activityState == "started" || it.id == timer?.assignmentId) }
    var yes by remember { mutableStateOf(emptySet<String>()) }
    // 主课已结束时按独立活动的准入判断。精简版或最低可行版即使完成，也不能引导剩余活动。
    val remainingBlocked = finished && activity && s.starts.isNotEmpty() && !s.cannotRelax &&
        !v.restoreReview && (rest || s.decision == "精简版" || s.decision == "最低可行")
    val unavailableActivity = !formal && !finished && scheduled && activity &&
        (s.decision == "精简版" || s.decision == "最低可行")
    val eligibleActivity = activity && (!pilot || target?.kind == "recovery") &&
        (target?.elective == null || v.recoveryLesson(target.id) != null)
    // 主课缓存缺失只影响整理、续练。独立活动仍须通过本时段的可用性和当天状态检查。
    val separateActivity = finished && target?.kind == "recovery" && v.recoveryLesson(target.id) != null
    val waiting = (after?.problem != null && !separateActivity) || (!stable && continuation && after?.next != null &&
        !links.immediate && links.next.request == 0 && focus.locate == 0)
    // 发送时保留原计时按钮及其协程。回执不明时只留核对和补报，不再选择另一项。
    val pendingStart = a.writes.pendingStart(v)
    val mustCheckStart = pendingStart != null && !a.writes.sending(v, pendingStart)
    val canAssess = !mustCheckStart && !waiting && !heldByReceipt && !emptyPilotDay && !unavailableActivity && !pickSlot && !unclosedStart && !endedEarly && !remainingBlocked && when {
        hasStop -> rest && !s.cannotRelax && s.starts.isEmpty() && (yes.isNotEmpty() || eligibleActivity || spec.relax.any { a.writes.permitsTemporary(v, it.id) })
        else -> formal || textOnly || eligibleActivity && !s.cannotRelax
    }
    var recovery by remember(s.recoveries) { mutableStateOf(emptySet<String>()) }
    var reporting by remember { mutableStateOf(false) }
    var sent by remember { mutableStateOf<String?>(null) }
    // 拆课沿用首次选定的版本，天气改变时也不能在下一部分继续整量。
    val more = spec.questions.filter { !it.safety && (!continuation || it.id == "hot") }
    val needChoice = more.isNotEmpty()
    val dirty = !applied && yes.isNotEmpty() && !rest && more.none { it.id in yes && it.outcome == "按非训练日过" }
    SideEffect {
        focus.dirty = dirty
        links.checking = stable || reporting || saving != null || sent != null
    }
    var confirmEdit by remember { mutableStateOf(false) }
    val ready = stable && (!needChoice || applied) && canAssess && sent == null
    val current = remember(ready, yes, s.recoveries, recovery) { java.util.concurrent.atomic.AtomicBoolean(ready) }
    DisposableEffect(current) { onDispose { current.set(false) } }
    fun edit() {
        current.set(false)
        RelaxTimerService.stop(context)
        stable = false
        yes = emptySet()
        applied = false
        moving = false
        skipMain = false
        recovery = emptySet()
    }
    if (confirmEdit && dirty) AlertDialog(
        onDismissRequest = { confirmEdit = false },
        title = { Text("重新核对这次状态？") },
        text = { Text("还有没采用的调整。放弃后重新核对，已保存的限制不撤销。") },
        dismissButton = { TextButton({ confirmEdit = false }) { Text("返回选择") } },
        confirmButton = { TextButton({ confirmEdit = false; edit() }, enabled = !busy) { Text("放弃未采用的选择") } },
    )
    fun report(id: String) {
        if (sent != null || saving != null) return
        edit()
        val fall = id.takeIf { it == "near" || it == "fall" }
        val request = DaySelection(if (fall == null) setOf(id) else emptySet(), fall, day)
        sent = id
        submit(request)
    }

    if (remainingBlocked) Panel("今天不再引导剩余活动", true) {
        Text("正式课已完成，记录保留。今天的状态限制已生效，不用重练或补做。", modifier = Modifier.testTag("day-remaining-blocked"))
    } else if (hasStop && (!rest || !stable || s.cannotRelax)) DayLimits(v, p.product)
    if (entryAction != null) EntryPanel(p.profileId, entryAction)
    val signal = sent ?: unsavedSignal
    if (signal != null) {
        Panel("今天先停练", true) {
            StopNotices(v, a, setOf(signal))
            if (busy) Text("正在保存本次情况…")
        }
        return
    }
    if (saving != null) return
    // 仅查看改期路径，无需生成当天答案。已选择的调整仍在下方先确认保存，再核对原安排。
    val earlyMain = !stable && hasLesson && s.training != null && s.decision == "照常" && s.allowedVariants == null &&
        rows.any { it.part == 1 && it.variant.isEmpty() } && dayGroups(rows).none(::groupIncomplete)
    val localPending = s.appointments.any { !it.completed && it.activityState != "skipped" &&
        it.id in a.writes.localStarts[v.identity].orEmpty() }
    if (localPending && !startedActivity && !hasStop)
        Text("改期前，请先核对离线开始的活动。做完后确认完成，未做完请联网后在上方选“结束这次，不记完成”。", color = C.Ink2)
    val awaitingActivity = s.appointments.any { a.writes.sending(v, it) || a.writes.checkFor(v, it) != null || a.writes.failedFor(v, it) != null }
    if (!heldByReceipt && !awaitingActivity && s.calendar?.pilot == true && !v.restoreReview && !startedActivity && !localPending && !hasStop && !rest &&
        s.starts.isEmpty() && s.recoveries.isEmpty() && yes.isEmpty() && s.allowedVariants?.isEmpty() != true &&
        (earlyMain || s.training == null && activity)) {
        ScheduleAdjustment(v, a, lesson, busy, false, moving, request = { moving = true }, cancel = { moving = false })
    }
    if (!heldByReceipt && !hasStop && !remainingBlocked) {
        when {
            unclosedStart && after?.problem != null -> Unit // 已有本次保存回执，只重查课表
            unclosedStart -> Panel("今天这一部分已开练", true) {
                Text("这次开练还没有结束记录，今天不能重复开练。原设备若还留着总结，请先保存。只有原记录还在才能补传。练过但已放弃记录，不能选「确认当天未练」。" +
                    "请同步所有设备。若网页提示需要暂停计划，请管理人先核对暂停的影响，再按提示到「排课中心 → 每周状态与其他运动」与本人核对。",
                    modifier = Modifier.testTag("today-unclosed-start"))
            }
            endedEarly -> Text("今天已提前结束，剩下的部分不再练。")
            finished -> Text(when {
                !activity -> "今天的主课已记录，不再开第二次。"
                pilot && pickSlot -> "主课已记录。要做独立活动时，点对应时段核对当时的状态。"
                else -> "主课已记录。做下一项活动前，请核对现在的状态。"
            })
            scheduled && s.appointments.isEmpty() -> Unit
            scheduled && s.training == null && !activity -> Text(when {
                s.appointments.any { it.elective != null } -> "今天已没有待做的项目。选修与其他时段的结果见上方。"
                s.appointments.any { it.activityState == "skipped" } -> "今天没有待做的独立活动。"
                else -> "今天的独立活动已完成。"
            })
        }
    }
    if (pendingStart == null && target?.kind != "recovery" && s.completedStartIds.isNotEmpty() && yes.isEmpty() && !reporting && !heldByReceipt && after?.problem == null) {
        PracticeAnchor(links.guide) { CompletedPart(v, rows, a, busy) }
    }
    if (!canAssess) {
        if (emptyPilotDay && !hasStop && s.recoveries.isNotEmpty()) Text(
            if (s.allowedVariants?.contains("") == false) "病后第一次只能练半量课。今天已保存的限制只允许其他版本，不能和半量课一起用。"
            else "病后第一次只能练半量课。准备恢复时，请本人和管理人先在网页「排课中心」核对半量安排。",
            color = C.WarnInk,
        )
        if (unavailableActivity) Text("今天已保留减量限制，不能继续已排的独立活动。已完成的记录保留。" +
            if (hasLesson && !localPending && !startedActivity) "要核对主课，请点上方主课时段。" else "", color = C.WarnInk)
        if (!pickSlot && rest && !s.cannotRelax && !eligibleActivity && spec.relax.none { a.writes.permitsTemporary(v, it.id) })
            Text("今天没有共同允许的放松项目，暂停引导。")
        OutlinedButton({ reporting = !reporting }, Modifier.fillMaxWidth().testTag("day-report"), enabled = !busy) {
            Text(if (reporting) "收起补报" else "补报今天的情况")
        }
        if (reporting) Panel("补报今天的情况") {
            DailySafety(spec, busy, false, {}, { if (sent == null) report(it) })
        }
        return
    }
    if (!stable) {
        PracticeAnchor(links.next) {
            Panel(when {
                continuation -> "继续第 $next 部分前，身体有变化吗？"
                finished || activity && !formal -> "活动前，身体怎么样？"
                else -> "今天适合练吗？"
            }) {
                DailySafety(spec, busy, true, {
                    if (sent == null) {
                        target?.let { focus.keep(it.id) }
                        stable = true
                    }
                }, { if (sent == null) report(it) })
            }
        }
        return
    }

    // 每次选择都重新取交集。切换答案时立即卸下旧引导，不在重算期间继续用上一次的结果。
    val answer = remember(yes, day) { mutableStateOf<Decision?>(null) }
    var failed by remember(yes, day) { mutableStateOf(false) }
    var retry by remember { mutableIntStateOf(0) }
    LaunchedEffect(yes, day, retry) {
        failed = false
        try { answer.value = a.rules.decide(v.cache.spec, yes, day) }
        catch (e: kotlinx.coroutines.CancellationException) { throw e }
        catch (_: Exception) { failed = true }
    }
    val result = answer.value?.let { if (formal && next == 1) v.continuingDecision(it, yes, day) else it }
    val info = result?.let { v.recommendation(rows, it, next, !formal && activity, target?.id, "hot" in yes) }
    Panel(when {
        ready -> if (info == null) "今天怎么安排" else ""
        spec.age == "a13" -> if (continuation) "现在的天气" else "今天的天气、学习和运动"
        else -> "今天有哪些变化？"
    }) {
        if (!ready) {
            val locked = rest || more.any { it.id in yes && it.outcome == "按非训练日过" }
            DailyAdjustments(more, yes, busy, spec.age, locked, info, result,
                continuing = s.allowedVariants != null && s.decision != "照常", choose = { q ->
                if (q.id in yes) {
                    if (!locked) yes = yes - q.id
                } else {
                    yes = yes + q.id
                    // 原规则要求改为非训练日时立即收紧，追加选择继续取交集。
                    if (locked || q.outcome == "按非训练日过")
                        submit(DaySelection(yes, null, day))
                }
            }, apply = {
                if (!applied && result != null) {
                    if (yes.isNotEmpty() && !rest && result.decision != "按非训练日过")
                        submit(DaySelection(yes, null, day))
                    applied = true
                }
            })
        } else if (info != null) RecommendationText(info, result, more.filter { it.id in yes })
        if (failed) {
            Text("暂时无法核对今天的规则。请重试，仍不能继续时联网刷新。", color = C.WarnInk)
            Action("重新核对", !busy) { retry++ }
        } else if (result == null) Text("正在核对今天的安排…")
        if (p.trainingWeek == 1 && formal && (yes.isNotEmpty() || rest)) Text(when (spec.age) {
            "a65" -> "停练不算练过。培训周至少练两次，再按掌握评估决定下一周。"
            "a13" -> "这一练跳过后可能需要重练培训周，按掌握评估决定。"
            else -> "跳过不算练过。本周没能按计划练全，可能需要重练培训周。"
        }, color = C.Ink2, fontSize = 14.sp)
        if ((ready || yes.isNotEmpty()) && s.calendar?.pilot == true && formal && !continuation && !hasStop && s.starts.isEmpty() &&
            s.training != null && result != null && result.decision != "按非训练日过" && !rest) {
            val pending = yes.isNotEmpty() && !applied
            fun keepLimits() {
                if (pending) submit(DaySelection(yes, null, day))
                applied = true
            }
            if (startedActivity) Text("先结束正在进行的活动并同步，再调整或开始主课。", color = C.WarnInk)
            else if (!awaitingActivity && !localPending && s.recoveries.isEmpty() && v.availableParts(rows, result, next).isNotEmpty()) {
                ScheduleAdjustment(v,a,lesson,busy,pending,moving,request = {
                    keepLimits()
                    moving = true
                },cancel = { moving = false })
            }
            if (skipMain) Text("这次不练正式课，课表未撤销。其他活动仍按今天的限制核对。")
            else TextButton({
                keepLimits()
                skipMain = true
                current.set(false)
            }, enabled = !busy, modifier = Modifier.testTag("day-skip-main")) {
                Text(if (pending) "保留今天的限制，这次先不练正式课" else "这次先不练正式课")
            }
        }
        ChangeDayAnswer(busy) { if (dirty) confirmEdit = true else edit() }
    }
    if (!ready || result == null) return
    if (pilot && rest && target?.kind == "formal" && s.appointments.any { v.recoveryLesson(it.id) != null })
        Text("今天不练主课。要做允许的独立活动，请点上方对应时段。", color = C.Ink2)
    if (s.recoveries.isNotEmpty() && !hasStop && formal && !skipMain && !moving && !startedActivity && !localPending &&
        !dayGroups(rows).any(::groupIncomplete) && v.availableParts(rows, result, next).isNotEmpty()) Panel("病后第一次只用半量", true) {
        for (kind in s.recoveries.map { it.kind }.distinct()) {
            val ids = s.recoveries.filter { it.kind == kind }.map { it.id }
            val label = when (kind) {
                "adult" -> "病已好。如曾发烧，已退烧满 48 小时"
                "teen" -> "精神和胃口已恢复，又等满了 2 天"
                else -> "请在网页完成病后复核"
            }
            Pick(label, recovery.containsAll(ids), !busy && kind != "senior", "day-recover-$kind") {
                recovery = if (recovery.containsAll(ids)) recovery - ids.toSet() else recovery + ids
            }
        }
    }
    val newStop = result.symptoms.any || result.recovery != null || result.medical ||
        result.decision in setOf("今天不练","生病停练")
    if (!newStop && !s.paused) {
        val answers = DayAnswers(v.identity, yes, true, recovered = recovery,
            teenSafetyChecked = spec.age == "a13" && applied && more.any { it.id == "hot" },
            stillCurrent = {
                current.get() && v.guideIdentity !in a.writes.guideStops && a.writes.startingTimer(v) == null &&
                    s.appointments.none { !it.completed && it.activityState != "skipped" &&
                        it.id in a.writes.localStarts[v.identity].orEmpty() }
            })
        if (s.calendar?.managed == true) {
            val appointments = if (pilot) listOfNotNull(target) else s.appointments
            for (slot in appointments) key(slot.id) {
                when {
                    slot.kind == "formal" && formal && !skipMain && !moving && !startedActivity && !localPending && !hasStop && result.decision != "按非训练日过" ->
                        CourseChoice(v, rows, p, result, answers, next, a, busy || focus.stopFailed)
                    slot.kind == "recovery" && !slot.completed && slot.activityState != "skipped" -> {
                        val option = v.recoveryLesson(slot.id)
                        when {
                            a.writes.checkFor(v, slot) != null -> Text("本次结果还没核实，请在上方时段处刷新。", color = C.WarnInk)
                            option == null && a.writes.failedFor(v, slot) != null ->
                                Text("这次完成未保存，请先核对上方原时段，不要重做。", color = C.WarnInk)
                            slot.elective != null && (result.decision != "照常" || option == null ||
                                p.product != FRIDAY_PRODUCT || p.trainingAfterMax) ->
                                Text("这次恢复选修暂不可用，原安排保留。请在上方核对时段。", color = C.WarnInk)
                            option != null && (result.decision == "照常" ||
                                rest && option.id in result.relax) ->
                                RelaxPanel(v, listOf(option), spec.week ?: p.trainingWeek, true, a, busy, p.product, slot.id)
                            v.needsMoreTime(slot) -> Text(
                                "${slot.period}${v.durationMismatch(slot)}请重新核对安排，不压缩时长。临时放松另记。",
                                color = C.WarnInk, modifier = Modifier.testTag("calendar-recheck-duration"),
                            )
                            s.starts.any { it.id !in s.closedStartIds } -> Text("正式课进行中，请先结束并保存。")
                            else -> Text("本次独立活动不符合当前安排或限制，先不进行。", color = C.WarnInk)
                        }
                    }
                }
            }
        } else if (!hasStop && textOnly && result.decision != "按非训练日过") {
            // 上方已说明仅记录状态或如何核对半量安排。
            if (s.recoveries.isEmpty() && result.decision == "照常") Action("记录今天照常（不计为训练）", !busy, "day-text") {
                a.save(v, DayEvent(v.date, decision = "照常"))
            }
        } else if (!hasStop && formal && result.decision != "按非训练日过") CourseChoice(v, rows, p, result, answers, next, a, busy)
    }
    if (!newStop && !s.cannotRelax && spec.age != "a65" && !continuation && !unclosedStart) {
        val permitted = spec.relax.filter { v.permitsRelax(it.id) && (yes.isEmpty() || it.id in result.relax) }
        if (result.optionalRest && !s.blocked && formal) {
            val postpone = spec.age == "a13" && "pe" in yes
            OutlinedButton({
                a.save(v, DayEvent(v.date, decision = if (postpone) "今天不练" else "按非训练日过", allowedRelax = if (postpone) emptyList() else permitted.map { it.id }))
            }, enabled = !busy) {
                Text(if (postpone) "今天不练，可按计划挪到明天或跳过" else "改按非训练日过，今天不再开课")
            }
            if (postpone) Text(spec.moveDay)
        }
        if (rest) {
            if (spec.moveDay.isNotBlank()) Text(spec.moveDayGuide(p.product))
            val unscheduled = permitted.filter { a.writes.permitsTemporary(v, it.id) }
            if (unscheduled.isNotEmpty()) RelaxPanel(v, unscheduled, rows.firstOrNull()?.week ?: spec.week ?: p.trainingWeek, true, a, busy, p.product)
        } else if (!s.blocked && yes.isEmpty() && s.calendar?.managed != true) {
            var show by remember { mutableStateOf(false) }
            OutlinedButton({ show = !show }) { Text(if (show) "收起放松说明" else "非训练日 · 查看放松说明") }
            if (show) RelaxPanel(v, spec.relax.filter { v.permitsRelax(it.id) }, rows.firstOrNull()?.week ?: spec.week ?: p.trainingWeek, false, a, busy, p.product)
        }
    }
}

/** 预约和收到回执之间可能改答或离开页面。即使改回相同答案，旧请求也不能复用。 */
internal class ConditionChecks {
    private val revision = AtomicLong()
    var answers by mutableStateOf(emptyMap<Int, Boolean>())
        private set

    fun answer(index: Int, yes: Boolean) {
        revision.incrementAndGet()
        answers = answers + (index to yes)
    }

    fun clear() {
        revision.incrementAndGet()
        answers = emptyMap()
    }

    // 仓库在事务线程也要核对，回调只读版本和不可变快照。
    fun capture(): () -> Map<Int, Boolean> {
        val token = revision.get()
        val snapshot = answers
        return { if (revision.get() == token) snapshot else emptyMap() }
    }
}

@Composable
private fun CourseChoice(
    v: DayView, rows: List<CachedCourseEntity>, p: CachedProfileEntity, result: Decision, answers: DayAnswers,
    part: Int, a: DayActions, busy: Boolean,
) {
    val s = v.state
    // 与上方综合结果共用缺课说明，未收齐仍不可开练。
    if (dayGroups(rows).any(::groupIncomplete)) return
    val choices = v.availableParts(rows, result, part)
    if (choices.isEmpty()) {
        if ("hot" !in answers.yes && v.spec.moveDay.isNotBlank()) Text(v.spec.moveDayGuide(p.product))
        return
    }
    var id by remember(choices.map { it.courseRecordId }) { mutableStateOf(choices.singleOrNull()?.courseRecordId) }
    if (choices.size > 1) Panel("选择这一次的课") {
        for (c in choices) {
            val label = remember(c, v.spec) {
                val name = c.lessonName()
                when {
                    name == null -> v.spec.label(c.variant)
                    c.variant.startsWith("minimum-") -> name.label
                    c.variant == "grip" -> name.state ?: name.label
                    else -> v.spec.label(c.variant)
                }
            }
            Pick(label, id == c.courseRecordId, !busy, "day-version-${c.variant}") { id = c.courseRecordId }
        }
    }
    val c = choices.firstOrNull { it.courseRecordId == id } ?: return
    val lesson = remember(c, rows, v.spec) { runCatching { checkedLesson(c, rows, v.spec) }.getOrNull() }
    if (lesson == null) { Text("课程不完整或版本不兼容，请更新并重新取课。"); return }
    val env = lesson.envelope
    val policy = v.seniorPolicy(env.course)
    if (v.spec.age == "a65" && policy == null) { Text("旧课缺少陪护条件，请重新发布。"); return }
    key(c.courseRecordId, c.snapshotHash) {
        val group = rows.filter { it.sameGroup(c) }.sortedBy { it.part }
        val checks = independentChecks(env.checks,v.spec.age == "a65")
        val conditions = remember { ConditionChecks() }
        DisposableEffect(conditions) { onDispose { conditions.clear() } }
        LifecycleEventEffect(Lifecycle.Event.ON_STOP) { conditions.clear() }
        val ok = checks.withIndex().all { (i,q) -> conditions.answers[i] != null && !q.blocks(conditions.answers[i]) }
        val recovered = answers.recovered == s.recoveries.map { it.id }.toSet()
        val minutes = group.map(::partMinutesOf)
        CourseHead(c, env, minutes.filterNotNull().takeIf { it.size == group.size }?.sum(), trainingTag(env,c,p), group.size > 1)
        trainingLine(env,c,p)?.let { TrainingLineCard(it) }
        Text(when (decisionOf(c.variant)) {
            "精简版" -> (if (c.variant == "hot") "${v.spec.label(c.variant)}。只按这份课练，不补组。" else "") +
                "算训练次数，也算进阶次数。不能作为加量依据。"
            "最低可行" -> "只计入训练下限，不算进阶次数，也不能作为加量依据。"
            else -> if (c.half) "本次是半量课，沿用半量周限制。" else if (c.variant == "grip") "握力累了换超人式" else v.spec.label(c.variant)
        })
        if (group.size > 1) PartsCard(group, minutes,
            s.done, part - 1, false, false)
        LevelCards(v, env.checks.filter { it.kind == "level" })
        lesson.replacement?.let { item ->
            val cues = checkNotNull(item.cues)
            Panel("${c.day}2 · ${item.name}") {
                Text("${item.sets} 组，每组 ${item.reps} 次，组间休息 ${item.rest} 秒")
                Text("只换这一项。重新从轻选重，这次替代不能作为原动作加量的依据。")
                Text(cues.how, modifier = Modifier.testTag("gym-method"))
                Text(cues.points)
                Text("常见错误 · ${cues.errors}")
                Text(cues.force)
                Text(cues.breath.orEmpty())
                Text("有不适就停止。器材不合适时可以重选，原课条件也不满足就先等或结束。", color = C.WarnInk)
            }
        }
        val gear = env.checks.filter { it.kind == "gear" }.map { it.ask }
        val field = remember { FieldChecks() }
        if (gear.isNotEmpty()) FieldQuestions(gear, field, c.variant == "low-bar", v)
        val proof = field.confirmed(gear)
        val here = gear.isEmpty() || proof != null
        if (checks.isNotEmpty()) ChecksCard(checks, conditions.answers, conditions::answer)
        val supervision = rememberSeniorCheck(policy)
        SeniorFields(supervision)
        val mode = supervision.mode
        val conflict = policy != null && mode != null && !supervisionFits(env.checks,mode)
        if (conflict) Text("这份课与本次陪护条件不符，请重新核对并发课。")
        if (policy != null && mode != null && env.checks.any { it.condition == "本次上下台阶陪同" })
            Text(if (mode == "family") "做上下台阶时须家人一直在旁。" else "这次没有家人全程在旁，跳过上下台阶。")
        val timer by RelaxTimerService.timer.collectAsState()
        val readyHere = ok && recovered && here && supervision.ready && !conflict && !s.cannotStart && timer == null &&
            a.writes.startingTimer(v) == null
        val needsWarmup = v.spec.schedule != null || s.calendar?.managed == true
        val confirmation = remember(readyHere, conditions.answers, mode, s.training?.id, field.kind, answers.yes) { WarmupConfirmation() }
        DisposableEffect(confirmation) { onDispose { confirmation.clear() } }
        LifecycleEventEffect(Lifecycle.Event.ON_STOP) { confirmation.clear() }
        // 只在本次选择中有效，不把账号、日期或原文写进朗读标识。
        val offer = remember(v.identity, c.courseRecordId, c.snapshotHash, c.part) {
            OfferedLesson(v.identity, c.courseRecordId, c.snapshotHash, c.part)
        }
        val lessonKey = remember(offer) { java.util.UUID.randomUUID().toString() }
        var provided by remember(offer) { mutableStateOf(false) }
        var stopFailed by remember(offer) { mutableStateOf(false) }
        val device = a.speechDevice
        val resolve = a.speechPlan
        if (device == null || resolve == null) {
            LaunchedEffect(c) { a.prepare(c) }
        } else key(v.identity, v.state, c, p.playbackJson, device, busy) {
            if (!busy) CourseSpeechPanel(
                course = env.course, device = device, enabled = readyHere && !stopFailed && !p.hasConflict,
                prepare = { a.prepare(c) }, resolve = { resolve(c, v, device, p.playbackJson) },
            )
        }
        BreathingLesson(env.course, a.lessonVolume, a.forceOfflineVoice, lessonKey, enabled = !busy && readyHere) { key, ready ->
            if (key == lessonKey) provided = ready
        }
        if (stopFailed) {
            Text("刚才没能确认朗读已停止。重试只停止朗读，不会开练。", color = C.Danger)
            Action("重试停止朗读", !busy, "lesson-stop-retry") {
                stopFailed = !stopBreathingLesson()
            }
        }
        if (needsWarmup && readyHere) {
            Warmup(v, c, env, a, confirmation, busy)
        }
        val canStart = !busy && readyHere && (!needsWarmup || confirmation.ready)
        if (env.course.coaching?.manualStand != null) {
            Text(
                text = "先完成开练核对，再按屏幕提示练坐站起。坐稳后自行开始后续播放。",
                fontSize = 14.sp,
                lineHeight = 21.sp,
                color = C.Ink,
                modifier = Modifier
                    .fillMaxWidth()
                    .background(C.Surface, RoundedCornerShape(16.dp))
                    .border(1.dp, C.CardLine, RoundedCornerShape(16.dp))
                    .padding(horizontal = 14.dp, vertical = 12.dp),
            )
        }
        // 只在当前部分已有原件、版本和开练资格均核实时显示。缺示例不改变原开练条件。
        if (!busy && readyHere && !stopFailed && !p.hasConflict && p.product == env.course.source.product &&
            s.calendar?.templateHash == env.templateHash) key(v.identity, v.state, offer) {
            CourseMotionPreview(c, env, available = { hasGuideFigure("preview", it) }) { id ->
                GuideFigure("preview", id, beforePlay = ::stopRecoveryVoice, stopKey = RecoveryReading.figureStopKey)
            }
        }
        ManualAlternatePreview(env.course)
        if (env.course.blocks.isNotEmpty()) MovesSection(env.course.blocks)
        val displayFollow = remember(c, env) { env.displayFollowItems(row = c) }
        if (displayFollow.isNotEmpty() || env.notes.isNotEmpty()) FollowCard(displayFollow, env.noteLines(),
            halfCircuit = c.half && c.lessonName(env)?.category == "综合")
        if (v.spec.gripNotice(env.course) != null) {
            Text(
                text = "握力累了请先暂停。停播后核对剩余整组，能确认时可手动替换。不要沿用划船报数。",
                fontSize = 14.sp,
                lineHeight = 21.sp,
                color = C.WarnInk,
                modifier = Modifier
                    .fillMaxWidth()
                    .background(C.WarnSoft, RoundedCornerShape(16.dp))
                    .border(1.dp, C.WarnLine, RoundedCornerShape(16.dp))
                    .padding(horizontal = 14.dp, vertical = 10.dp),
            )
        }
        Action(when {
            timer != null -> "先结束恢复计时"
            !supervision.ready || conflict -> "先核对这次陪护"
            !here -> "先核对现场器材"
            !ok -> "先核对练前条件"
            !recovered -> "先核对病后恢复要求"
            needsWarmup && !confirmation.ready -> "先完成本次热身"
            c.part > 1 -> "接着练第 ${c.part} 部分"
            c.parts > 1 -> "开始第 1 部分"
            else -> "核对完毕，开始跟练"
        }, canStart && !stopFailed, "day-start") {
            stopFailed = !stopBreathingLesson()
            if (!stopFailed) a.open(c, answers.copy(conditions = conditions.capture(), equipment = proof, supervision = supervision.capture(),
                warmup = if (needsWarmup) confirmation.capture() else null,
                offeredLesson = offer.takeIf { provided }))
        }
    }
}

@Composable
private fun WalkReminder(timer: RelaxTimerService.Timer?) {
    val context = LocalContext.current
    var allowed by remember(context) { mutableStateOf(RelaxTimerService.canScheduleEnd(context)) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        allowed = RelaxTimerService.canScheduleEnd(context)
    }
    val walking = timer?.takeIf { it.walking }
    when {
        walking?.exactEnd == true -> Text("已安排到点提醒。省电设置仍可能让提醒延迟。")
        walking != null -> Text("本次未安排系统提醒，息屏可能延迟。可另用系统计时器。", color = C.WarnInk)
        allowed -> Text("只在到点时提醒。省电设置可能让息屏提醒延迟，没试过时可先用系统计时器。")
        else -> Text("未开启闹钟和提醒，息屏可能延迟。可另用系统计时器。", color = C.WarnInk)
    }
    Text("走路时收好手机，注意看路。")
    if (!allowed) {
        AlarmSettingsButton()
        if (walking != null) Text("开启后从下次计时生效。")
    }
}

internal fun relaxEndNotice(device: DevicePrefs?): String {
    val end = if (device != null && device.cueVol <= 0) "到点提示音已关。" else "到点音量跟随「打点提示音音量」。"
    return end + "到点振动独立于跟练的「关键节拍震动反馈」，实际提醒取决于手机。"
}

internal fun relaxBreathNotice(device: DevicePrefs?): String {
    val direction = if (device != null && device.breathVol <= 0) "换气提示音已关，请保持亮屏看吸气和呼气。"
        else "请保持亮屏。单声吸气，双声呼气。"
    return direction + "按自己的节奏，觉得不适就停。"
}

@Composable
internal fun RelaxTimerCard(tm: RelaxTimerService.Timer, onStop: () -> Unit) {
    val progress = if (tm.total > 0) (tm.left.toFloat() / tm.total).coerceIn(0f, 1f) else 0f
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .background(C.Ground)
            .border(1.dp, C.Line, RoundedCornerShape(16.dp))
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(if (tm.walking) "正在散步计时" else "正在呼吸放松计时", fontSize = 12.sp, color = C.Ink2)
        // 按整项换行，不能让倒计时挤掉停止按钮。
        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                text = "%02d:%02d".format(tm.left / 60, tm.left % 60),
                modifier = Modifier.align(Alignment.CenterVertically).testTag("relax-time"),
                fontSize = 30.sp,
                lineHeight = 34.sp,
                fontWeight = FontWeight.Black,
                color = C.Ink,
                style = TabularNumTextStyle,
            )
            if (tm.phase.isNotEmpty()) {
                val (background, dot, ink) = when {
                    tm.phase.contains("吸") -> Triple(C.InhaleSoft, C.Inhale, C.InhaleInk)
                    tm.phase.contains("呼") -> Triple(C.ExhaleSoft, C.Exhale, C.ExhaleInk)
                    else -> Triple(C.AccentSoft, C.Accent, C.AccentStrong)
                }
                Row(
                    modifier = Modifier.align(Alignment.CenterVertically).testTag("relax-phase")
                        .clip(RoundedCornerShape(50)).background(background)
                        .padding(horizontal = 10.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Box(Modifier.size(7.dp).clip(CircleShape).background(dot))
                    Text(tm.phase, fontSize = 13.sp, fontWeight = FontWeight.Bold, color = ink)
                }
            }
            OutlinedButton(
                onClick = onStop,
                modifier = Modifier.align(Alignment.CenterVertically).testTag("relax-stop"),
                shape = RoundedCornerShape(12.dp),
                border = BorderStroke(1.dp, C.WarnLine),
            ) {
                Text("结束计时", modifier = Modifier.testTag("relax-stop-label"), color = C.Danger, fontWeight = FontWeight.SemiBold)
            }
        }
        if (tm.soundUnavailable) Text(
            if (tm.left == 0) "到点提示音未能播放。" else "这次换气提示音未能播放，请看屏幕上的提示。",
            color = C.WarnInk,
        )
        Box(Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)).background(C.Line)) {
            Box(Modifier.fillMaxWidth(progress).fillMaxHeight().background(C.Accent))
        }
    }
}

internal fun PlanCalendar?.timerHint(offline: Boolean): String {
    val first = "先停计时，再按实际情况确认。"
    return first + when {
        this == null || !pilot || pendingChange -> "没做完不要记为完成。"
        offline -> "没做完请联网后在本次时段下选择「结束这次，不记完成」。"
        else -> "没做完可在本次时段下选择「结束这次，不记完成」。"
    }
}

@Composable
private fun RelaxPanel(
    v: DayView, choices: List<Relax>, week: Int?, record: Boolean, a: DayActions, busy: Boolean,
    product: String, assignmentId: String? = null,
) {
    val context = LocalContext.current
    val timer by RelaxTimerService.timer.collectAsState()
    var done by remember(choices, v.state.decision) { mutableStateOf(emptySet<String>()) }
    val slot = v.state.appointments.firstOrNull { it.id == assignmentId }
    val timing = timer != null || a.writes.startingTimer(v) != null
    val failed = slot?.let { a.writes.failedFor(v, it) }
    val elective = slot?.isFridayRecovery == true
    Panel(when {
        elective -> slot?.period.orEmpty() + FRIDAY_TITLE
        slot != null -> slot.period + "独立活动"
        record -> "按非训练日过"
        else -> "放松说明"
    }) {
        Text(when {
            elective -> "计时约 12 分钟，换姿和休息另留时间。只有整轮做完才确认，选修不抵主课。"
            slot != null -> "只在实际做完后确认。计时结束不打卡，独立活动不计主课。"
            record -> "只勾选实际做过的项目。计时不自动记录，放松不算训练。"
            else -> "这里只查看和计时，不记为放松日。"
        })
        timer?.takeIf { it.assignmentId == assignmentId }?.let { RelaxTimerCard(it) { RelaxTimerService.stop(context) } }
        if (failed == null && choices.any { it.kind in listOf("walk", "breathe") &&
                it.seconds != null && (it.week3Seconds == null || week != null) }) {
            Text(relaxEndNotice(a.speechDevice), color = C.Ink2, modifier = Modifier.testTag("relax-end-notice"))
        }
        for (r in choices) {
            if (!elective) Text(r.label, fontWeight = FontWeight.Bold)
            Text(r.text)
            // 这次已经做过，保留说明、停止和原编号重试，不能再次启动计时或拉伸引导。
            if (failed != null) continue
            if (r.kind == "stretch" && v.state.starts.isEmpty()) v.spec.stretches["rest"]?.let { guide ->
                // 临时放松、普通说明和已排时段各自沿用原资格。预览不能调用登记开始的 ScheduledTimer。
                val scheduled = slot != null && v.state.calendar?.pilot == true && r.id == "stretch" &&
                    v.recoveryLesson(slot.id) == r && slot.id !in v.pendingActivityIds
                val chapters = remember(scheduled, product, v.spec) {
                    if (scheduled) stretchChapters(product, v.spec, guide, "rest") else emptyList()
                }
                val started = chapters.isNotEmpty() && slot != null &&
                    (slot.activityState == "started" || slot.id in a.writes.localStarts[v.identity].orEmpty())
                if (chapters.isNotEmpty()) {
                    if (started) Text(
                        (if (a.offline) "这次还没记完成。今天请在原手机联网核对上方时段。重新打开从第一项显示，做过的不用重做。"
                        else "这次还没记完成。重新打开从第一项显示，做过的不用重做。只做了一部分，可在上方原时段选「结束这次，不记完成」。") +
                            if (!elective && !busy) "要看余下动作，点「先看动作和示意图」按章节查看。整轮做完再确认。" else "",
                        modifier = Modifier.testTag("stretch-no-credit"), color = C.WarnInk,
                    )
                    if (!busy) key(v.identity, v.state, assignmentId) {
                        StretchPreview(guide, chapters, afterPractice = false, elective = elective)
                    }
                }
                if (elective && !started && a.offline) Text(
                    "首次开始选修需联网。请联网刷新后再打开引导，查看动作不会记完成。",
                    color = C.WarnInk, modifier = Modifier.testTag("friday-connect"),
                )
                val open = when {
                    started -> "重新打开引导"
                    elective -> "开始恢复选修"
                    else -> "跟做非训练日拉伸"
                }
                StretchGuide(v, guide, open,
                    a, r.id, assignmentId = assignmentId, product = product, canStart = !busy && !timing,
                    guideKey = if (scheduled) "rest" else null)
            }
            val sec = if (r.week3Seconds != null && week == null) null else r.duration(week ?: 1)
            if (sec != null && r.kind in listOf("walk","breathe")) {
                if (r.kind == "walk") WalkReminder(timer)
                else Text(relaxBreathNotice(a.speechDevice))
                ScheduledTimer(v, slot, a, "计时 ${sec / 60} 分钟", !timing && !busy,
                    item = r, seconds = sec)
            }
            if (record && assignmentId == null) Pick("做了${r.label}", r.id in done, !busy && !timing) {
                done = if (r.id in done) done - r.id else done + r.id
            }
        }
        if (assignmentId != null) {
            val choice = choices.singleOrNull()
            val event = remember(v.identity, assignmentId, v.state.decision) {
                DayEvent(v.date, decision = v.state.decision, recoveryAssignmentId = assignmentId)
            }
            if (timer?.assignmentId == assignmentId)
                Text(v.state.calendar.timerHint(a.offline), color = C.Ink2)
            val retryAllowed = failed == null || slot != null && a.writes.canRetry(v, slot, failed)
            if (failed != null) Text(
                if (retryAllowed)
                    "本机还没保存成功。退出登录或关闭应用可能丢失这次填写。请在原手机重试保存，不要重做活动。"
                else if (v.state.calendar?.pilot == true) "当天状态已变，不能按原选择保存。请在上方这个时段核对如何结束，不要重做。"
                else "当天状态已变，不能按原选择保存。请在原手机刷新核对，不要重做。",
                color = C.WarnInk,
            )
            if (!elective || slot?.activityState == "started") {
                val label = when {
                    failed != null -> "重试保存本次完成"
                    elective -> "两侧、各项和收尾都已做完，确认完成"
                    else -> "我已完成这次${choice?.label.orEmpty()}"
                }
                Action(label, !busy && !timing && slot != null && choice != null && retryAllowed &&
                    !a.writes.sending(v, slot) && slot.id !in v.pendingActivityIds &&
                    v.permitsRecoveryConfirmation(slot) && v.recoveryLesson(slot.id)?.id == choice.id,
                    "calendar-recovery-done") {
                    if (slot != null && !a.writes.sending(v, slot) && a.writes.checkFor(v, slot) == null)
                        a.save(v, failed ?: event)
                }
            }
            StopGuide(v, a)
        } else if (record) Action("保存实际完成的项目", done.isNotEmpty() && !busy && !timing, "day-relax-save") {
            a.save(v, DayEvent(v.date, decision = "按非训练日过", relaxIds = done.sorted(),
                relax = choices.filter { it.id in done }.map { it.kind }.distinct().sorted()))
            done = emptySet()
        }
    }
}

@Composable
private fun OtherSport(
    v: DayView, a: DayActions, busy: Boolean, writes: DayWrites, preset: String? = null, linked: (String) -> Unit = {},
) {
    val context = LocalContext.current
    var kind by remember { mutableStateOf(preset.orEmpty()) }
    var recorded by remember { mutableStateOf(false) }
    var submitted by remember { mutableStateOf<DayEvent?>(null) }
    var minutes by remember { mutableStateOf("") }
    var symptoms by remember { mutableStateOf(Symptoms()) }
    val s = v.state
    val limited = s.cannotStart || s.pendingIds.isNotEmpty() || s.recoveries.isNotEmpty()
    val kinds = if (limited) listOf("散步","太极和广场舞") else activities
    var confirm by remember { mutableStateOf(false) }
    Panel("记其他运动") {
        Text("这是你自行安排的活动，养夏未提供处方。单独汇总，不抵计划训练，也不作为加量依据。不适会用于安全判断。")
        if (limited) Text("这里只补记已经做过的运动。列表里的项目不代表现在可以做，原有的停练和恢复要求仍然有效。", color = C.WarnInk)
        val n = minutes.toIntOrNull() ?: 0
        if (!confirm) {
            if (recorded) {
                Text("本次运动已记在手机上。")
                return@Panel
            }
            if (preset == null) for (k in kinds) Pick(k, kind == k, !busy) { kind = k }
            else Text(if (kind in kinds) kind else "当前限制下不能记录这类运动。若有不适，请在今天页补报。")
            OutlinedTextField(minutes, { if (it.length <= 4 && it.all(Char::isDigit)) minutes = it }, label = { Text("大约几分钟") },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), singleLine = true, modifier = Modifier.testTag("day-minutes"))
            Action("核对类别和分钟，继续", kind in kinds && n in 1..1440 && !busy, "day-other-next") { confirm = true }
            return@Panel
        }
        Text("$kind · 约 $n 分钟")
        Text("出现不适请停止。" + emergencyNotice(v.spec.age) + "安全后再补报。选中第一项时立即保存并停练，还可以继续补充其他不适。")
        fun saveActual(e: DayEvent) {
            if (e.symptoms.any) {
                RelaxTimerService.stop(context)
                writes.sportStops[v.identity] = e
            } else submitted = e
            a.append(v,e) {
                writes.sportStops.remove(v.identity,e)
                submitted = null
                if (e.schema == ACTIVITY_FORMAT) {
                    linked(e.id)
                    recorded = preset != null
                }
                if (!e.symptoms.any) {
                    kind = ""
                    minutes = ""
                    confirm = false
                }
            }
        }
        (writes.sportStops[v.identity] ?: submitted)?.let { pending ->
            if (!busy) Action("重试保存本次运动", tag = "sport-retry") { saveActual(pending) }
            return@Panel
        }
        fun mark(x: Symptoms) {
            val first = !symptoms.any
            symptoms += x
            if (first) saveActual(DayEvent(v.date, symptoms, schema = ACTIVITY_FORMAT, category = kind, minutes = n))
            else saveActual(DayEvent(v.date, symptoms, decision = "今天不练"))
        }
        Pick("疼痛", symptoms.pain, !busy && !symptoms.pain) { mark(Symptoms(pain = true)) }
        Pick("头晕", symptoms.dizzy, !busy && !symptoms.dizzy) { mark(Symptoms(dizzy = true)) }
        Pick("胸闷", symptoms.chest, !busy && !symptoms.chest) { mark(Symptoms(chest = true)) }
        Action(if (symptoms.any) "已核对全部不适" else "没有这些情况，保存", !busy, "day-other-save") {
            if (!symptoms.any) saveActual(DayEvent(v.date, schema = ACTIVITY_FORMAT, category = kind, minutes = n))
            else {
                kind = ""
                minutes = ""
                symptoms = Symptoms()
                confirm = false
            }
        }
        if (!symptoms.any) OutlinedButton({ confirm = false }) { Text("返回修改") }
    }
}

/** 历史未答项单独逐项核对。只引用这一屏显示的编号，不能用今天的否定答案清掉。 */
@Composable
private fun PriorSafety(v: DayView, a: DayActions, busy: Boolean, reported: Map<String, String>, writes: DayWrites) {
    val ids = v.state.pendingIds
    val identity = v.identity
    val adding = writes.supplements[identity]
    val id = adding?.event?.priorId ?: ids.minWith(compareBy({ v.state.pendingDates[it] }, { it }))
    val date = v.state.pendingDates[id]
    if (date == null) {
        Text("这条待核记录缺少日期。请先联网刷新，再逐条补答。")
        return
    }
    val questions = v.spec.questions.filter { it.safety }.toMutableList()
    if (v.spec.age == "a65") {
        questions += Question("fall","摔倒过吗？","今天不练","安全后告诉家人，问医生并完成触发评估。")
        questions += Question("near","差点摔倒过吗？","今天不练","安全后告诉家人，问医生。")
    }
    // 只沿用本页亲自报告、且待核编号和报告日均匹配的那一个肯定项。
    val known = reported[id]?.takeIf { date == v.date }
    val answers = remember(id, date) { mutableStateMapOf<String,Boolean>().apply { if (known != null) put(known,true) } }
    fun event(q: Question) = DayEvent(v.date,
        Symptoms(q.symptom == "pain",q.symptom == "dizzy",q.symptom == "chest"),
        decision = "今天不练", recovery = q.recovery, medical = true.takeIf { q.medical },
        priorId = id, priorDate = date, fall = q.id.takeIf { it == "fall" || it == "near" })
    fun append(entry: DayWrites.Supplement) {
        val existing = writes.supplements[identity]
        if (existing != null && existing != entry) return
        answers.remove(entry.question)
        writes.supplements[identity] = entry
        a.append(v, entry.event) {
            answers[entry.question] = true
            writes.supplements.remove(identity, entry)
        }
    }
    Panel(if (known != null) "已停练，补充其他情况" else "补完之前的安全核对",true) {
        val hits = answers.filterValues { it }.keys + listOfNotNull(adding?.question)
        if (date != v.date) Text("核对的是 $date 的记录。若现在出现急症，请先呼救，安全后再补答。")
        if (hits.isNotEmpty()) StopNotices(v, a, hits)
        if (known != null) {
            Text("已记下刚才的情况，无需再答这一项。先按提示处理，方便时再核对其余问题。")
            questions.firstOrNull { it.id == known }?.let {
                Text("已报 · ${it.text.removeSuffix("吗？")}", fontWeight = FontWeight.Bold)
            }
        } else Text("还剩 ${ids.size} 条。请本人只回想 $date 这一次（${id.takeLast(8)}）。除了已记下的情况，当时还有下面这些情况吗？想不起来请先不提交。")
        Text(if (known != null) "今天继续停练。刚才已报的情况不能取消，其他答案只在本机临时核对。"
            else "新增限制从今天起保留。逐题答案只在本机临时使用。补完后仍按当天限制执行。")
        if (date != v.date && v.spec.age == "a13") Text("下面原题里的“今天”指 $date。今天新发生的情况请另行报告。", color = C.WarnInk)
        for (q in questions) {
            if (q.id == known) continue
            Text(q.text)
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                FilterChip(answers[q.id] == true, {
                    append(DayWrites.Supplement(q.id, event(q)))
                }, label = { Text("当时有") }, enabled = !busy && adding == null && answers[q.id] != true, modifier = Modifier.testTag("prior-yes-${q.id}"))
                FilterChip(answers[q.id] == false, { answers[q.id] = false }, label = { Text("当时没有") },
                    enabled = !busy && adding == null && answers[q.id] != true, modifier = Modifier.testTag("prior-no-${q.id}"))
            }
            if (answers[q.id] == true || adding?.question == q.id) Text("已选当时有。安全后按本条上方提示核对。", color = C.WarnInk)
            if (adding?.question == q.id && !busy) {
                Text("这一项还没有存好，先重试保存，再核对其余问题。")
                Action("重试保存这一项", true, "prior-retry") { append(adding) }
            }
        }
        Action("已逐项核对当时的情况", !busy && adding == null && questions.all { it.id in answers }, "prior-done") {
            if (identity in writes.supplements) return@Action
            a.save(v, DayEvent(v.date, decision = "照常", priorId = id, priorDate = date, checkedIds = listOf(id),
                teenSafetyChecked = true.takeIf { v.spec.age == "a13" }))
        }
    }
}
