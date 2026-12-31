package com.yangxia.app.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.data.GuideStop
import com.yangxia.app.day.*
import com.yangxia.app.network.serverBase
import com.yangxia.app.player.DeliveryEnvelopeDto
import com.yangxia.app.service.RelaxTimerService
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.WorkoutCheckpointStore
import com.yangxia.app.ui.theme.YangXiaColors as C
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal val Assignment.period get() = if (start.isBlank() || end.isBlank()) "" else "$start–$end · "

/** 只比较本次办理前后的可见时段。重发相同内容不会显示第二项。 */
private fun Assignment.sameSlot(other: Assignment) =
    date == other.date && start == other.start && end == other.end && kind == other.kind &&
        day == other.day && relaxId == other.relaxId && half == other.half && elective == other.elective

@Composable
private fun ReadbackResult(v: DayView, plan: PlanCalendar, offline: Boolean, title: (Assignment) -> String) {
    if (!plan.pilot || plan.hintDate != v.date) return
    var before by remember(v.identity) { mutableStateOf<List<Assignment>?>(null) }
    var changes by remember(v.identity, plan.pendingChange, plan.assignments) {
        mutableStateOf<List<Assignment>?>(null)
    }
    // 上传回执不能解除 pendingChange。只有完整取回当天安排后才给结果，不推断是谁改了课。
    LaunchedEffect(v.identity, plan.pendingChange, plan.assignments) {
        if (plan.pendingChange) {
            if (before == null) before = plan.assignments
        } else {
            val original = before ?: return@LaunchedEffect
            before = null
            changes = plan.assignments.filter { a -> a.date >= v.date && original.none(a::sameSlot) }
                .sortedWith(compareBy({ it.date }, { it.start }))
        }
    }
    val added = changes ?: return
    if (offline || v.state.needsSync || v.state.conflict || v.restoreReview) return
    Text(buildString {
        append("已刷新安排")
        for (a in added.take(2)) {
            val date = if (a.date == v.date) "今天" else a.date
            append("\n$date  ${title(a)}")
        }
        val remaining = added.drop(2)
        val today = remaining.count { it.date == v.date }
        val future = remaining.size - today
        if (today > 0) append("\n今天还有 $today 项变动，请在下方核对。")
        if (future > 0) append("\n后续还有 $future 项变动，点“查看后续安排”核对。")
    }, color = C.AccentStrong, fontWeight = FontWeight.Bold, modifier = Modifier.testTag("calendar-readback-result"))
}

private const val LOCKED_DAY = "今天的安排已锁定，不能重发。请在原手机核对记录，还有待传记录时请联网同步，不用补练。"

/** 只有对应日期、已完整回读且有管理权的账号才有草稿等依据。 */
internal fun PlanCalendar.emptyMessage(date: String, offline: Boolean, awaiting: Boolean): String {
    val path = "手机网页「排课 → 本周 → $date」"
    val start = weekStart
    val futureWeek = start != null && start > date
    val later = assignments.any { it.date > date }
    val preview = "点「查看后续安排」核对，到了当天再点「刷新」。"
    val held = if (futureWeek) "这个训练周从 $start 开始。" else ""
    // awaitingWeek 表示手机还未完整取回课表，不能据此判断上周是否已复盘。
    val review = "若提示先复盘，到「评估复盘 → 周复盘与个人进度」核对网页标明的训练周。"
    return when {
        pendingChange -> "正在核对改课结果。取回安排前不能开原课。"
        awaitingWeek -> "还没有取回本周安排。请联网点上方「刷新」，仍未取到请管理人在网页「排课」核对。"
        unverifiedStart -> "这节课还缺训练周起日。请联网点「刷新」，仍未取到请管理人核对服务端版本。"
        futureWeek && later -> held + preview
        futureWeek && (offline || awaiting || !pilot || !canManage || hintDate != date) ->
            held + "到开始日请联网点「刷新」，再核对可用安排。"
        futureWeek && awaitingStart -> held + "课程已提前发布。到开始日请联网点「刷新」取课。"
        futureWeek && through != null && start <= through -> {
            val tab = if (nextStart != null && start >= nextStart) "下周预排" else "本周"
            held + "可在手机网页「排课 → $tab → $start」提前安排。到当天再点「刷新」。"
        }
        futureWeek -> held + "开始日还不在可排日期内。请到网页「排课」查看预排开放时间。"
        awaitingStart -> "已到训练周开始日，请联网点「刷新」取回课程。"
        weekEnd != null && date > weekEnd -> "这个训练周已于 $weekEnd 结束。" +
            (if (offline || awaiting || hintDate != date) "若还没同步，请先联网点「刷新」。" else "") +
            if (canManage) "请到手机网页「排课」查看待办。若已更正，到「评估复盘」核对下一段的条件和限制。"
            else "请有管理权限的人到网页「排课」核对后续安排。"
        later && todayHint == null && !offline && !awaiting && hintDate == date -> "今天没有已发布的安排。" + preview
        offline || awaiting || !pilot || hintDate != date -> "暂时无法核对今天的安排。请联网刷新，仍未取到时请管理人在$path 核对。"
        !canManage -> "今天暂未取到可用安排。请先联网刷新，仍没有请有管理权限的人在$path 核对发布结果。"
        todayHint == "rest" -> "今天计划休息"
        todayHint == "locked" -> LOCKED_DAY
        todayHint == "draft" -> "今天的草稿尚未发布。请在$path 核对后发布，回手机刷新。$review"
        todayHint == "expired" -> "今天的安排已失效。请在$path 核对后重新发布，回手机刷新。$review"
        todayHint == null -> "今天还没排课。要安排今天，请到$path 选择时段并发布，回手机刷新。$review"
        else -> "无法识别今天的安排。请在$path 核对并更新手机端。"
    }
}

/** 旧网页遇到新地址可能自动打开上次的档案。这里只给路径，不启动补办、改期或写入。 */
@Composable
internal fun ReviewPath(week: ReviewWeek, profile: CachedProfileEntity, actions: DayActions, primary: Boolean) {
    var show by remember(week, profile.profileId, actions.webAddress, actions.webAccount) { mutableStateOf(false) }
    if (primary) {
        Text(week.title, fontWeight = FontWeight.Bold, modifier = Modifier.testTag("calendar-empty"))
        Text(week.period, color = C.Ink2)
    }
    TextButton({ show = !show }, modifier = Modifier.testTag("week-directions")) {
        Text(if (show) "收起网页办理步骤" else if (primary) "查看网页办理步骤" else "${week.title} · 查看步骤")
    }
    if (show) {
        if (!primary) Text(week.period, color = C.Ink2)
        val site = serverBase(actions.webAddress)?.takeIf { it.startsWith("https://") }
        Text("1　先同步用过的设备", fontWeight = FontWeight.Bold)
        if (week.kind == "return")
            Text("有待传记录时，在原手机「今天」点「立即同步」或待传记录旁的同步按钮。同步后回网页重新核对。")
        Text(if (site == null) "用浏览器打开平常使用的可信养夏网页。"
            else "用浏览器打开原站点\n$site")
        val account = actions.webAccount.takeIf { it.isNotBlank() }?.let { "「$it」" }.orEmpty()
        Text("2　在手机网页「更多」核对账号$account。账号不对先退出重登。回到右上角选档案「${profile.code}」· ${profile.product}。")
        Text("3　核对 ${week.start} 开始的第 ${week.week} 周", fontWeight = FontWeight.Bold)
        Text(when (week.kind) {
            "check" -> "点底栏「排课」，先处理列出的事项。"
            "return" -> "点底栏「排课 → 恢复训练」，核对原周和间隔。若待办有变化，按页首提示办理。恢复后还需另行发布。"
            else -> "点底栏「评估复盘 → 周复盘与个人进度」，选 ${week.start} 开始的训练周。" +
                when {
                    week.week == 4 -> "保存本周复盘后，按网页提示核对段末评估。也可只保存本周。"
                    week.kind == "decide" -> "已存内容不用重填。在「下一周怎么走」选方向，点下方确认按钮。"
                    else -> "按实际记录填写，在「下一周怎么走」选好后保存。也可只保存本周。"
                }
        })
        if (week.week == 4) Text("复盘、评估和开下一段都不会自动发课。若已办理，先核对原来的结果。")
        Text("4　允许排课后，在底栏「排课」发布。回到客户端「今天」点「刷新」。", color = C.Ink2)
        Text("未来的课点「查看后续安排」，到当天再刷新。", color = C.Ink2)
        Text("电脑网页对应「评估与复盘」和「排课中心」。", color = C.Ink2)
    }
}

@Composable
internal fun SchedulePreview(
    v: DayView, plan: PlanCalendar, actions: DayActions, busy: Boolean,
    onRecordSport: (String, (String) -> Unit) -> Unit,
    focus: DayFocus, slots: List<Assignment>, target: Assignment?,
    lessons: Map<String, String>, profile: CachedProfileEntity, week: ReviewWeek?,
) {
    if (plan.paused) {
        Text("训练计划已暂停" + (plan.pauseDate?.let { " · $it 起" } ?: ""), fontWeight = FontWeight.Bold, color = C.WarnInk, modifier = Modifier.testTag("calendar-paused"))
        Text("进度和记录已保留。请先同步所有设备，再请管理人到网页「排课中心 → 恢复计划」核对恢复条件。确认恢复后需重新发布安排。")
        PersonalAgenda(v, busy, onRecordSport)
        return
    }
    fun title(a: Assignment): String {
        val label = v.slotTitle(a, lessons[a.id])
        if (!a.hasValidPeriod()) return "$label · 时段不完整，请联网刷新"
        val opened = v.state.starts.filter { it.batchId == a.batchId }
        val status = when {
            a.kind == "formal" && opened.isNotEmpty() -> when {
                opened.any { it.id in v.state.closedStartIds && it.id !in v.state.completedStartIds } -> " · 已提前结束"
                opened.size == opened.first().parts && opened.all { it.id in v.state.completedStartIds } -> " · 已完成"
                opened.size < opened.first().parts && opened.all { it.id in v.state.completedStartIds } ->
                    " · 已记录 ${opened.size}／${opened.first().parts} 部分"
                else -> " · 已开练"
            }
            a.date == v.date && a.id in v.pendingActivityIds -> " · 已存本机，待传"
            a.completed -> " · 已完成"
            // skipped 同时表示跳过和中止，不能据此推断实际做过多少。
            a.activityState == "skipped" -> " · 已结束，未记完成"
            a.activityState == "started" || a.date == v.date && a.id in actions.writes.localStarts[v.identity].orEmpty() -> " · 待核对结果"
            else -> ""
        }
        return a.period + label + status
    }
    ReadbackResult(v, plan, actions.offline, ::title)
    val today = v.state.appointments
    // 第七天仍可能办今天的安排。过了原周或需先核对条件时以原周待办为先。
    val currentWeek = !plan.beforeStart(v.date) && (plan.weekEnd == null || v.date <= plan.weekEnd)
    val hint = plan.todayHint.takeIf { currentWeek && plan.pilot && plan.canManage && plan.hintDate == v.date }
    val sameDayPlan = week != null && week.kind != "check" && hint in setOf("draft", "expired") &&
        java.time.LocalDate.parse(week.start).plusDays(6).toString() == v.date
    val canExplain = currentWeek && week?.kind != "check" && !actions.offline && !profile.hasConflict && !v.state.cannotStart &&
        !v.reviewRestricted && today.isEmpty()
    val locked = canExplain && (actions.scheduleNotice?.locked == true || hint == "locked")
    val expired = canExplain && (actions.scheduleNotice?.expired == true || hint == "expired")
    val primary = today.isEmpty() && hint != "rest" && !sameDayPlan && !expired && !locked
    if (today.isEmpty()) {
        if (locked) {
            Text(LOCKED_DAY, modifier = Modifier.testTag("calendar-empty"), color = C.WarnInk, fontWeight = FontWeight.Bold)
        } else if (expired) {
            Text("${v.date} 的原安排已失效。请有管理权限的人在网页核对后重新发布，再回「今天」刷新。",
                modifier = Modifier.testTag("calendar-empty"), color = C.WarnInk, fontWeight = FontWeight.Bold)
            var expanded by remember(v.identity) { mutableStateOf(false) }
            TextButton({ expanded = !expanded }, Modifier.testTag("expired-directions")) {
                Text(if (expanded) "收起网页办理位置" else "查看网页办理位置")
            }
            if (expanded) {
                Text("请用原站点。手机网页先在「更多」核对账号，右上角选「${profile.code}」。")
                Text("点底栏「排课」或电脑网页「排课中心」，核对 ${v.date} 的原安排和可用时段，再按原条件「按日发布」。")
                Text("若有其他限制请先核对页首提示，展开「其他待办与提醒」。手机打不开时可用可信电脑，地址不明请问家里的部署人。")
            }
        } else if (week != null && primary) ReviewPath(week, profile, actions, true)
        else if (!profile.hasConflict && !v.reviewRestricted && (!busy || plan.pendingChange || plan.awaitingWeek))
            Text(plan.emptyMessage(v.date, actions.offline, v.state.needsSync),
                modifier = Modifier.testTag("calendar-empty"), fontWeight = FontWeight.Bold)
    } else if (today.all { it.kind == "recovery" } && today.any { !it.completed && it.activityState != "skipped" }) {
        Text(if (today.any { it.elective != null }) "今天没有主课。恢复选修与其他活动分开记录，过了时间不会自动跳过。"
            else "今天没有主课。独立活动按时段分别记录，过了时间不会自动跳过。", color = C.Ink2)
    }
    if (slots.size > 1) Text("点要做的那一项，按当时的状态核对。", color = C.Ink2)
    var now by remember(v.identity) { mutableStateOf("") }
    LaunchedEffect(v.cache.syncedAt, v.cache.elapsedAtSync, v.identity, slots.size > 1) {
        if (slots.size <= 1) return@LaunchedEffect
        while (true) {
            val millis = v.cache.syncedAt + android.os.SystemClock.elapsedRealtime() - v.cache.elapsedAtSync
            val local = java.time.Instant.ofEpochMilli(millis).atZone(java.time.ZoneId.of(v.cache.timezone))
            now = if (local.toLocalDate().toString() == v.date) local.toLocalTime().toString().take(5) else ""
            kotlinx.coroutines.delay(60_000L - millis % 60_000L)
        }
    }
    val upcoming = slots.firstOrNull { now.isNotEmpty() && it.end > now }
    val pendingStart = actions.writes.pendingStart(v)
    PersonalAgenda(v,busy,onRecordSport) { a ->
        if (a in slots) {
            val chosen = a == target
            val label = when {
                chosen -> "查看本次"
                a == upcoming -> if (a.start <= now) "当前时段 · 核对" else "下一项 · 核对"
                else -> "核对"
            }
            OutlinedButton(
                onClick = { focus.request(a.id, !chosen) }, enabled = !busy && !focus.stopFailed,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("day-slot-${a.id}"),
                colors = ButtonDefaults.outlinedButtonColors(containerColor = if (chosen) C.AccentSoft else C.Surface),
                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
            ) {
                Text(title(a), fontWeight = FontWeight.Bold, color = C.AccentStrong, modifier = Modifier.weight(1f))
                Text(label, color = C.Ink2, fontSize = 13.sp, modifier = Modifier.padding(start = 6.dp))
            }
        } else Text(title(a), fontWeight = FontWeight.Bold,
            color = if (a.completed || a.activityState == "skipped") C.Muted else C.AccentStrong)
        if (plan.pilot && !plan.pendingChange && a.kind == "recovery" && !a.completed && a.activityState != "skipped") {
            if (a.elective != null && !v.state.cannotRelax && !v.restoreReview && pendingStart == null) {
                val hint = when {
                    !v.ownsFridayRecovery(a) && a.activityState == "started" ->
                        "请用开始这节选修的原手机和本人账号联网刷新，核对结果。"
                    v.ownsFridayRecovery(a) && a.activityState == "started" && plan.fridayRecoveryOn != v.date ->
                        "这次选修已登记开始，当前只能结束，不记完成。请先核对原手机的记录，不用重做。"
                    v.ownsFridayRecovery(a) && (v.state.decision != "照常" || v.state.halfReminder) ->
                        if (a.activityState == "started") "今天的状态不适合继续。请结束这次选修，不记完成。"
                        else "今天的状态不适合恢复选修。可以跳过，不用补练。"
                    !v.canUseFridayRecovery(a) || profile.product != FRIDAY_PRODUCT || profile.trainingAfterMax ->
                        "暂不能打开这节选修。请用本人账号联网刷新，仍不适用时到网页「排课 → 本周」核对。"
                    else -> null
                }
                if (hint != null) Text(hint, color = C.WarnInk, modifier = Modifier.testTag("friday-unavailable"))
            }
            if (a.elective == null || v.ownsFridayRecovery(a) || actions.writes.checkFor(v, a) != null)
                SkipActivity(v, a, actions, busy || pendingStart != null && a != pendingStart, pendingAdjustment = a == target && focus.dirty)
        }
    }
    if (today.isNotEmpty()) Text(if (today.any { it.kind == "formal" }) "预留时段 · 热身 → 正式训练 → 练后整理"
        else "时间为预留时段，不会自动开练。", color = C.Ink2, fontSize = 14.sp)
    if (week != null && !primary) ReviewPath(week, profile, actions, false)
    val future = plan.assignments.filter { it.date > v.date }.sortedWith(compareBy({ it.date }, { it.start }))
    if (future.isNotEmpty()) {
        var show by remember(v.identity) { mutableStateOf(false) }
        TextButton({ show = !show }, Modifier.testTag("calendar-preview")) {
            Text(if (show) "收起后续安排" else "查看后续安排")
        }
        if (show) {
            Text("已看到后续安排。到当天再在「今天」点「刷新」，核对课程和时段。", color = C.Ink2)
            future.forEach { Text("${it.date}  ${title(it)}") }
        }
    }
}

internal fun DayActions.saveGuideStop(v: DayView, stop: GuideStop) {
    val key = v.guideIdentity
    if (writes.guideStops[key] !== stop) return
    append(v, stop.event) { writes.guideStops.remove(key, stop) }
}

@Composable
internal fun StopGuide(v: DayView, a: DayActions, onStop: () -> Unit = {}) {
    val context = LocalContext.current
    Text("出现不适，请立即停止。" + emergencyNotice(v.spec.age) + "安全后再点选实际情况。", color = C.WarnInk)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        for ((label, symptom) in listOf(
            "疼痛" to Symptoms(pain = true), "头晕" to Symptoms(dizzy = true), "胸闷" to Symptoms(chest = true)
        )) {
            OutlinedButton({
                onStop()
                RelaxTimerService.stop(context)
                if (v.guideIdentity !in a.writes.guideStops) {
                    val stop = GuideStop(v, symptom)
                    a.writes.guideStops[v.guideIdentity] = stop
                    a.saveGuideStop(v, stop)
                }
            }) { Text(label, color = C.Danger) }
        }
    }
}

/** 完成热身只对本次核对有效，离开、换版或改答后连在途确认一起作废。 */
internal class WarmupConfirmation {
    private val revision = AtomicLong()
    var ready by mutableStateOf(false)
        private set
    fun clear() {
        revision.incrementAndGet()
        ready = false
    }
    fun onSaved(): () -> Unit {
        val token = revision.get()
        return { if (token == revision.get()) ready = true }
    }
    fun capture(): () -> Boolean {
        val token = revision.get()
        val confirmed = ready
        return { confirmed && revision.get() == token }
    }
}

@Composable
internal fun Warmup(
    v: DayView, row: CachedCourseEntity, env: DeliveryEnvelopeDto, a: DayActions, gate: WarmupConfirmation, busy: Boolean,
) {
    val course = env.course
    val plan = remember(row, v.spec) { v.spec.preparation(row, course.allItems().map { it.exercise }, env.followItems()) }
    var guided by remember(gate) { mutableStateOf(false) }
    Panel(if (gate.ready) "本次热身已确认" else "先热身 · 第 ${row.part} 部分") {
        if (gate.ready) {
            Text("确认身体和现场条件仍适合，再自行开始正式训练。")
            return@Panel
        }
        if (plan.sequence != null) {
            Text(plan.sequence.durationHint())
            Text(plan.sequence.source, color = C.Ink2)
            Text("晨练或冬季请核对适用的时长。原文未写明组合时自行掌握，不叠加计时。", color = C.Ink2)
            if (!guided && !busy) {
                key(v.identity, v.state, row.courseRecordId, row.snapshotHash) {
                    PracticePreview(v.spec, course.source.product, plan.sequence, row.day, warmup = true, stopLesson = a.stopLessonReading)
                }
                StretchGuide(v, plan.sequence, "跟做本次热身", a, warmup = true,
                    product = course.source.product, guideKey = row.day) { guided = true }
            }
            if (guided) Text("热身步骤已结束。请核对以下提示后再确认。", color = C.AccentStrong)
        } else {
            Text("没有匹配的热身组合。请看《${course.source.product}》对应训练日的热身原文，不要拼接其他天的动作。拿不准先不练。", color = C.WarnInk)
        }
        // 旧课没有本次清单时，不能用通用的训练日说明推断前置有氧。
        val notice = remember(row, env) { env.circuitNotice(row.hasFollowList(), row) }
        if (notice != CHECK_FOLLOW)
            plan.manualBefore?.let { Text(it, fontWeight = FontWeight.Bold) }
        plan.specific?.let {
            Text("需要专项热身时，播放器会在正式组前暂停。请按原文核对后继续。", fontWeight = FontWeight.Bold)
            Text(originalGuide(course.source.product, it))
        }
        Text("只热身不算正式训练。请另留时间做手动项目，做过的不用重复。")
        Action(if (guided) "本次热身已完成" else "我已按本次原文自行完成热身", !busy, "warmup-confirm") {
            val saved = gate.onSaved()
            // 开练回执已到但未开播时，重试仍要重新核对，不追加第二条开练前热身。
            if (v.state.calendar != null && v.state.starts.none { it.courseRecordId == row.courseRecordId }) {
                a.append(v, v.guideEvent(row, "warmup"), saved)
            } else saved()
        }
        StopGuide(v, a) { gate.clear() }
    }
}

/** 保存成功或离线入队后才出现。以实际完成部分而非用户预选日匹配。 */
@Composable
internal fun CompletedPart(v: DayView, rows: List<CachedCourseEntity>, a: DayActions, busy: Boolean) {
    val row = v.completedPart(rows) ?: return
    val s = v.state
    if (row.courseRecordId in v.unverifiedStretchCourseIds) {
        Panel(if (row.parts > 1) "第 ${row.part} 部分的整理待核对" else "本次练后整理待核对") {
            Text("暂时无法确认整理日期，已做的不用重做。请联网点「今天」右上角的「刷新」。有待传记录时先同步。", Modifier.testTag("stretch-date-unverified"))
            Text("若仍提示待核对，请让家里维护养夏的人核对服务端版本。", color = C.Ink2)
            if (!a.offline) Action("刷新今天的课程", !busy, "stretch-date-refresh", a.reload)
            StopGuide(v, a)
        }
        return
    }
    if (s.calendar?.stretched?.contains(row.courseRecordId) == true) {
        Text(if (row.courseRecordId in v.pendingStretchCourseIds) "本次练后整理已存本机，待传"
            else "本次练后整理已记录", color = C.AccentStrong)
        return
    }
    val env = remember(row, rows, v.spec) { runCatching { checkEnvelope(row,rows,v.spec) }.getOrNull() } ?: return
    val start = s.starts.singleOrNull { it.courseRecordId == row.courseRecordId } ?: return
    val context = LocalContext.current
    val retained = if (v.spec.age == "a65") {
        // 服务端回执只含开练时的陪护。还要核对本机恢复播放时加严的要求，缺证明时须家人在旁。
        key(v.profileId, v.cache.owner, start.id, row.courseRecordId, row.snapshotHash) {
            val mode by produceState<String?>(initialValue = null) {
                value = withContext(Dispatchers.IO) {
                    WorkoutCheckpointStore(context).completedSupervision(
                        v.profileId, v.cache.owner, start.id, row.courseRecordId, row.snapshotHash,
                    )
                } ?: "family"
            }
            mode
        } ?: return
    } else null
    val policy = if (v.spec.age == "a65") v.seniorPolicy(env.course)?.retaining(start.supervision) ?: return else null
    val guide = v.afterPractice(rows)?.takeIf { runCatching { it.ordered() }.isSuccess }
    val manual = v.spec.manualAfter(row, env.followItems())
    val label = if (row.parts > 1) "跟做第 ${row.part} 部分练后整理" else "跟做本次练后整理"
    Panel(if (row.parts > 1) "已保存第 ${row.part} 部分" else "本次主课已保存") {
        row.lessonName(env)?.let { Text(it.label, color = C.AccentStrong) }
        Text("先核对是否仍适合整理，出现不适先停。退出整理不会丢失已保存的记录。")
        val supervision = if (policy != null) key(v.profileId, v.cache.owner, start.id, row.courseRecordId, row.snapshotHash) {
            ManualSeniorFields(policy, retained, enabled = !busy) { selected ->
                WorkoutCheckpointStore(context).retainCompletedSupervision(
                    v.profileId, v.cache.owner, start.id, row.courseRecordId, row.snapshotHash, selected,
                )
            }
        }?.mode ?: return@Panel else null
        var checked by remember(row.courseRecordId, manual) { mutableStateOf(false) }
        if (manual != null) {
            Text(manual, fontWeight = FontWeight.Bold)
            Text("已完成的项目无需重复。")
            Pick("已按原文核对并处理本次手动项目", checked, !busy, "guide-manual") { checked = !checked }
        }
        if (manual == null || checked) {
            if (guide == null) {
                Text("本版本缺少对应整理。请核对《${env.course.source.product}》与本次实际动作，按适用原文整理，无法确定时先不做。", color = C.WarnInk)
            } else {
                val product = env.course.source.product
                val chapters = remember(product, v.spec, guide, row.day) {
                    stretchChapters(product, v.spec, guide, row.day)
                }
                if (chapters.isEmpty()) Text(guide.durationHint())
                if (!busy) key(v.identity, v.state, row.courseRecordId, row.snapshotHash) {
                    if (chapters.isEmpty()) PracticePreview(v.spec, product, guide, row.day, warmup = false)
                    else StretchPreview(guide, chapters, afterPractice = true)
                }
                if (!busy) StretchGuide(v, guide, label, a, checkedSupervision = supervision, product = product,
                    guideKey = row.day, breathFloor = env.course.coaching?.floor == "pluck") {
                    if (s.calendar != null) a.save(v, v.guideEvent(row, "stretch"))
                }
            }
            if (s.calendar != null) Action("已按适用原文自行完成整理", !busy, "guide-manual-complete") {
                a.save(v, v.guideEvent(row, "stretch"))
            }
        }
        StopGuide(v, a)
    }
}
