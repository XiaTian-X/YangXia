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
import com.yangxia.app.day.*
import com.yangxia.app.service.RelaxTimerService
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.ui.theme.TabularNumTextStyle
import com.yangxia.app.ui.theme.YangXiaColors as C
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.concurrent.atomic.AtomicLong

/** 题目答案仅在 Compose 内存中使用。传给业务层的是瞬时判定输入，重启/换人后重问。 */
class DayActions(
    val screen: DayScreen,
    val rules: DayRules,
    val save: (DayView, DayEvent) -> Unit,
    val hit: (DayView, Set<String>, String?, String) -> Unit,
    val open: (CachedCourseEntity, DayAnswers) -> Unit,
    val sync: () -> Unit,
    val prepare: (CachedCourseEntity) -> Unit = {},
    val offline: Boolean = false,
    val append: (DayView, DayEvent, () -> Unit) -> Unit = { v,e,done -> save(v,e); done() },
    val freshDay: suspend (String) -> DayView? = { null },
    val watch: suspend (String) -> Unit = {},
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
        Text(title, fontWeight = FontWeight.Bold, fontSize = 18.sp, color = if (warning) C.WarnInk else C.Ink)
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
internal fun DayPanel(
    actions: DayActions, profile: CachedProfileEntity, courses: List<CachedCourseEntity>, focusId: String?, busy: Boolean,
    entryAction: EntryAction? = null,
) {
    val v = actions.screen.view?.takeIf { it.profileId == profile.profileId && it.spec.age == profile.age }
    if (v == null) {
        val problem = actions.screen.problem.ifBlank { REFRESH_DAY }
        Panel("暂时不能开练", true) {
            Text(when {
                entryAction == null -> problem
                problem == SCREEN_REQUIRED -> "安全筛查尚未完成。请在网页核对原档，仍需遵守原有限制。"
                problem == REFRESH_DAY -> "当前没有可用的当天安排，请先核对原档。"
                else -> problem
            })
        }
        SyncDays(actions.screen.pendingDayCount, busy, actions.sync)
        if (entryAction != null) EntryPanel(profile.profileId, entryAction)
        return
    }
    val s = v.state
    val calendar = s.calendar
    if (calendar != null) {
        var foreground by remember { mutableStateOf(false) }
        LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { foreground = true }
        LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { foreground = false }
        val timer by RelaxTimerService.timer.collectAsState()
        if (foreground && timer == null) LaunchedEffect(v.profileId, v.cache.owner) { actions.watch(v.profileId) }
    }
    val time = Instant.ofEpochMilli(v.cache.syncedAt).atZone(ZoneId.of(v.cache.timezone)).format(DateTimeFormatter.ofPattern("MM-dd HH:mm"))
    Panel("今天 · ${v.date}") {
        if (calendar != null) SchedulePreview(v, calendar)
        Text((if (actions.offline) "离线 · " else "") + "上次同步 $time（${v.cache.timezone}）")
        if (s.needsSync) Text("请联网刷新并完成复核。之前暂停跟练和放松引导，仍可补报和同步。", color = C.WarnInk)
        else Text("按档案日期，从 ${s.recheckOn} 起须重新联网复核。")
        if (!s.needsSync && s.halfReminder) Text("中断后回来第一次只做一半的量。请核对半量课，缺课时到网页重新发布。", color = C.WarnInk)
        Text("断网时看不到其他设备的新限制。今天只用这一台，联网同步后再换设备。", color = C.WarnInk)
        SyncDays(v.queued, busy, actions.sync)
    }
    val rows = courses.filter(v::permitsCourse)
    if (s.training != null && rows.isEmpty() && !s.paused) Text("本次正式课尚未取到或已撤回，请联网刷新并核对。", color = C.WarnInk)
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
                val c = group.first()
                Pick("第 ${c.week} 周 ${c.day} 日" + if (c.half) " · 半量" else "", batch == id, !busy) { chosen = id }
            }
        }
    }
    val group = batches[batch].orEmpty()
    val next = s.completedStartIds.size + 1
    // 安全信号会让服务端主动撤课。保留当前界面已选的提醒，让本人继续补齐其它情况。
    key(v.identity, s.appointments.map { it.id }, s.paused, chosen, next) {
        Questions(v, group, profile, actions, busy, next, entryAction.takeUnless { it == EntryAction.REVIEW_ON_WEB && rows.isNotEmpty() })
        var other by remember { mutableStateOf(false) }
        OutlinedButton({ other = !other }, Modifier.fillMaxWidth().testTag("day-other")) { Text(if (other) "收起其他运动" else "记其他运动") }
        if (other) OtherSport(v, actions, busy)
    }
    Text("未经专业审核，不是医学建议，不能替代医生的判断。练的时候疼、头晕、胸闷，马上停下。", color = C.Ink2, modifier = Modifier.testTag("today-disclaimer"))
}

@Composable
private fun SyncDays(count: Int, busy: Boolean, sync: () -> Unit) {
    if (count > 0) OutlinedButton(sync, enabled = !busy) { Text("还有 ${count} 条当天记录待传，点此同步") }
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
private fun Questions(
    v: DayView, rows: List<CachedCourseEntity>, p: CachedProfileEntity, a: DayActions, busy: Boolean,
    next: Int, entryAction: EntryAction?,
) {
    val s = v.state
    val spec = v.spec
    val day = rows.firstOrNull()?.day.orEmpty()
    val continuation = next > 1
    var yes by remember { mutableStateOf(emptySet<String>()) }
    var fall by remember { mutableStateOf<String?>(null) }
    var checked by remember { mutableStateOf(false) }
    var extrasChecked by remember { mutableStateOf(false) }
    var recovery by remember(s.recoveries) { mutableStateOf(emptySet<String>()) }
    val answer = remember(yes, day) { mutableStateOf<Decision?>(null) }
    LaunchedEffect(yes, day) { answer.value = runCatching { a.rules.decide(v.cache.spec, yes, day) }.getOrNull() }
    val result = answer.value
    val hasStop = s.cannotStart
    if (hasStop || s.pendingIds.isNotEmpty()) Panel(when {
        v.restoreReview -> "备份恢复后有未核对的限制"
        s.paused -> "计划已暂停，仍可补报实际情况"
        s.needsSync -> "先联网刷新并核对档案"
        s.conflict -> "请先在网页复盘核对"
        s.pendingIds.isNotEmpty() -> "已停练，继续补完安全问题"
        s.fallIds.isNotEmpty() -> "摔倒后先告诉家人，问医生并完成触发评估"
        else -> if (s.blocked) s.decision else "请先完成病后复核"
    }, true) {
        if (v.restoreReview) Text("请恢复匹配的备份，或从保留原记录的设备补传，再联网刷新。不要另填新报告代替原记录。核对完成前仍保留限制。")
        Text("不能换一节课继续。若有其他情况，请一并核对。")
        if (s.medicalIds.isNotEmpty()) Text("先问医生，并在网页排课或复盘里核对本次医生同意。不能只换成半量课。")
        if (s.symptoms.any) Text("已记下不适。停止训练，按《安全须知》处理，必要时就医。")
        for (id in s.fallIds) Text("摔倒报告 · ${id.takeLast(8)}")
        for (r in s.recoveries.filter { it.kind == "senior" }) Text("病后报告 · ${r.id.takeLast(8)}")
        if (s.fallIds.isNotEmpty() || s.recoveries.any { it.kind == "senior" })
            Text("到网页「评估与复盘」选择对应编号的报告，按实际发生日填写触发评估。")
        if (s.recoveries.isNotEmpty()) Text(spec.recovery)
        if (spec.moveDay.isNotBlank()) Text(spec.moveDay)
    }
    if (s.pendingIds.isNotEmpty()) {
        result?.notices?.distinct()?.forEach { Text(it, color = C.WarnInk) }
        key(s.pendingIds) { PriorSafety(v,a,busy) }
    }
    // 先显示已有的停练、补答和同步提示。办理方向不改变练前结论。
    if (entryAction != null) EntryPanel(p.profileId, entryAction)
    if (s.pendingIds.isNotEmpty()) return
    if (yes.isEmpty() && fall == null) CompletedPart(v, rows, a, busy)
    val noTraining = s.paused || s.calendar?.managed == true && s.appointments.isEmpty()
    Panel(if (noTraining) "补充今天的情况" else if (continuation) "再核对一次安全情况" else "今天适合练吗？") {
        Text("选出所有符合的情况。逐题答案只在本机临时使用。停止信号会立即锁定，今天不能改回。")
        fun mark(id: String) {
            yes = yes + id
            checked = false
            extrasChecked = false
            a.hit(v, yes, fall, day)
        }
        if (spec.age == "a65") {
            for ((value,label) in listOf("near" to "上次练完后差点摔倒", "fall" to "上次练完后摔倒过")) {
                Pick(label, fall == value, !busy && fall != "fall" && fall != value, "day-$value") {
                    fall = value
                    checked = false
                    a.hit(v, yes, fall, day)
                }
            }
        }
        for (q in spec.questions.filter { it.safety }) {
            Pick(q.text, q.id in yes, !busy && q.id !in yes, "day-${q.id}") { mark(q.id) }
            if (q.id in yes) Text(q.notice, color = C.WarnInk)
        }
        if (fall != null) Text("先告诉家人，问医生。照《安全须知》处理。", color = C.WarnInk)
        val positive = fall != null || spec.questions.any { it.safety && it.id in yes }
        Action(if (checked) "安全项已核对" else if (positive) "安全项已全部核对，保留已有情况" else "以上都没有",
            !busy && !checked && result != null, "day-safe") {
            checked = true
        }
        if (p.trainingWeek == 1 && rows.isNotEmpty()) Text(when (spec.age) {
            "a65" -> "停练不算练过。培训周至少练两次，再按掌握评估决定下一周。"
            "a13" -> "这一练跳过后可能需要重练培训周，按掌握评估决定。"
            else -> "这次不算练过。本周没能按计划练全，可能需要重练培训周。"
        })
        if (checked && !noTraining && !continuation && (!hasStop || s.decision == "按非训练日过") && result != null) {
            val more = spec.questions.filterNot { it.safety }
            if (more.isNotEmpty()) {
                Text("还有这些情况吗？可多选。选中后只会收紧今天的安排。", fontWeight = FontWeight.Bold)
                for (q in more) Pick(q.text, q.id in yes, !busy && q.id !in yes && !extrasChecked, "day-${q.id}") {
                    yes = yes + q.id
                    extrasChecked = false
                    if (q.outcome == "按非训练日过" || s.decision == "按非训练日过") a.hit(v, yes, fall, day)
                }
                Action(if (extrasChecked) "已核对今天的安排" else if (more.none { it.id in yes }) "其余都没有" else "按所选情况安排",
                    !busy && !extrasChecked, "day-arrange") {
                    // 先收齐非停止选项，再一次取交集。考试周和体育课后同时命中可能改变允许的版本。
                    if (yes.isNotEmpty() && !s.blocked) a.hit(v, yes, fall, day)
                    extrasChecked = true
                }
            }
        }
    }
    if (result == null) { Text("正在核对规则。若一直无法继续，请联网刷新。"); return }
    result.notices.distinct().forEach { Text(it, color = C.WarnInk) }
    if (s.recoveries.isNotEmpty() && !hasStop) Panel("病后第一次只用半量", true) {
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
    val ready = checked && (extrasChecked || continuation || spec.questions.all { it.safety }) && s.pendingIds.isEmpty()
    val newStop = result.symptoms.any || result.recovery != null || result.medical || fall != null ||
        result.decision in setOf("今天不练","生病停练")
    if (ready && !newStop && !s.paused) {
        val answers = DayAnswers(v.identity, yes, true, fall = fall, recovered = recovery)
        if (s.calendar?.managed == true) {
            if (rows.isEmpty() && s.recoveries.isNotEmpty() && !hasStop) Text("请先在网页发布半量课，再刷新。")
            for (slot in s.appointments) key(slot.id) {
                when {
                    slot.kind == "formal" && !hasStop && !slot.completed && rows.isNotEmpty() ->
                        CourseChoice(v, rows, p, result, answers, next, a, busy)
                    slot.kind == "recovery" && !slot.completed -> {
                        val option = v.recoveryLesson(slot.id)
                        when {
                            option != null && (result.decision == "照常" ||
                                result.decision == "按非训练日过" && option.id in result.relax) ->
                                RelaxPanel(v, listOf(option), spec.week ?: p.trainingWeek, true, a, busy, slot.id)
                            v.needsMoreTime(slot) -> Text(
                                "${slot.period}当前做法需要更长时间。请重新核对安排，不压缩时长。可按下方允许的临时放松单独记录。",
                                color = C.WarnInk, modifier = Modifier.testTag("calendar-recheck-duration"),
                            )
                            s.starts.any { it.id !in s.closedStartIds } -> Text("正式课进行中，请先结束并保存。")
                            else -> Text("本次独立恢复不符合当前安排或限制，先不进行。", color = C.WarnInk)
                        }
                    }
                }
            }
        } else if (!hasStop && rows.isEmpty()) {
            Text("还没有可播放的课。仅文字日也可在这里记录当天状态。")
            if (s.recoveries.isNotEmpty()) Text("请先在网页发布半量课，再刷新。")
            else if (result.decision == "照常") Action("记录今天照常（不计为训练）", !busy, "day-text") {
                a.save(v, DayEvent(v.date, decision = "照常"))
            }
        } else if (!hasStop) CourseChoice(v, rows, p, result, answers, next, a, busy)
    }
    if (!newStop && !s.cannotRelax && spec.age != "a65" && !continuation) {
        val permitted = spec.relax.filter { v.permitsRelax(it.id) && (yes.isEmpty() || it.id in result.relax) }
        if (ready && result.optionalRest && !s.blocked) {
            val postpone = spec.age == "a13" && "pe" in yes
            OutlinedButton({
                a.save(v, DayEvent(v.date, decision = if (postpone) "今天不练" else "按非训练日过", allowedRelax = if (postpone) emptyList() else permitted.map { it.id }))
            }, enabled = !busy) {
                Text(if (postpone) "今天不练，按成品挪到明天或跳过" else "改按非训练日过，今天不再开课")
            }
            if (postpone) Text(spec.moveDay)
        }
        if (s.decision == "按非训练日过") {
            Text(spec.moveDay)
            if (permitted.isEmpty()) Text("今天没有共同允许的放松项目，暂停引导。")
            val unscheduled = permitted.filter { v.permitsTemporary(it.id) }
            if (unscheduled.isNotEmpty()) RelaxPanel(v, unscheduled, rows.firstOrNull()?.week ?: spec.week ?: p.trainingWeek, true, a, busy)
        } else if (!s.blocked && yes.isEmpty() && s.calendar?.managed != true) {
            var show by remember { mutableStateOf(false) }
            OutlinedButton({ show = !show }) { Text(if (show) "收起放松说明" else "非训练日 · 查看放松说明") }
            if (show) RelaxPanel(v, spec.relax.filter { v.permitsRelax(it.id) }, rows.firstOrNull()?.week ?: spec.week ?: p.trainingWeek, false, a, busy)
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
    val bound = s.starts.firstOrNull()
    if (bound != null && s.starts.any { it.id in s.closedStartIds && it.id !in s.completedStartIds }) {
        Text("今天已结束，剩下的部分不再练。")
        return
    }
    if (bound != null && part > bound.parts) { Text("今天已练完，不再开第二次。"); return }
    if (dayGroups(rows).any { groupIncomplete(it) }) {
        Text("这一天的几部分不全，请先刷新。", modifier = Modifier.testTag("today-parts-incomplete"))
        return
    }
    val choices = rows.filter { c ->
        c.part == part && (bound == null || c.batchId == bound.batchId && bound.variant == c.variant && c.half == bound.half) &&
            (if (part > 1) answers.yes.isEmpty() else c.variant in result.variants) &&
            (s.allowedVariants == null || c.variant in s.allowedVariants) &&
            (s.recoveries.isEmpty() || c.half)
    }
    if (choices.isEmpty()) {
        Text("没有符合这些条件的可播放版本。按成品原文处理，不能改用强度更高的课。", color = C.WarnInk)
        Text(v.spec.moveDay)
        return
    }
    var id by remember(choices.map { it.courseRecordId }) { mutableStateOf(choices.singleOrNull()?.courseRecordId) }
    if (choices.size > 1) Panel("选择这一次的课") {
        for (c in choices) Pick(v.spec.label(c.variant), id == c.courseRecordId, !busy, "day-version-${c.variant}") { id = c.courseRecordId }
    }
    val c = choices.firstOrNull { it.courseRecordId == id } ?: return
    val lesson = remember(c, rows, v.spec) { runCatching { checkedLesson(c, rows, v.spec) }.getOrNull() }
    if (lesson == null) { Text("课程不完整或版本不兼容，请更新并重新取课。"); return }
    val env = lesson.envelope
    val policy = v.seniorPolicy(env.course)
    if (v.spec.age == "a65" && policy == null) { Text("旧课缺少陪护条件，请重新发布。"); return }
    key(c.courseRecordId, c.snapshotHash) {
        val group = rows.filter { it.sameGroup(c) }.sortedBy { it.part }
        LaunchedEffect(c.courseRecordId, c.snapshotHash) { a.prepare(c) }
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
            "精简版" -> "计入训练和进阶次数。这一次不能作为加量依据。"
            "最低可行" -> "只计入训练下限，不计进阶次数。这一次不能作为加量依据。"
            else -> if (c.half) "本次是半量课，沿用半量周限制。" else v.spec.label(c.variant)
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
        val readyHere = ok && recovered && here && supervision.ready && !conflict && !s.cannotStart && timer == null
        val needsWarmup = v.spec.schedule != null || s.calendar?.managed == true
        val confirmation = remember(readyHere, conditions.answers, mode, s.training?.id, field.kind, answers.yes) { WarmupConfirmation() }
        DisposableEffect(confirmation) { onDispose { confirmation.clear() } }
        LifecycleEventEffect(Lifecycle.Event.ON_STOP) { confirmation.clear() }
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
        ManualAlternatePreview(env.course)
        if (env.course.blocks.isNotEmpty()) MovesSection(env.course.blocks)
        if (env.follow.isNotEmpty() || env.notes.isNotEmpty()) FollowCard(env.followItems(), env.noteLines())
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
        }, canStart, "day-start") {
            a.open(c, answers.copy(conditions = conditions.capture(), equipment = proof, supervision = supervision.capture(),
                warmup = if (needsWarmup) confirmation.capture() else null))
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
        Box(Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp)).background(C.Line)) {
            Box(Modifier.fillMaxWidth(progress).fillMaxHeight().background(C.Accent))
        }
    }
}

@Composable
private fun RelaxPanel(
    v: DayView, choices: List<Relax>, week: Int?, record: Boolean, a: DayActions, busy: Boolean,
    assignmentId: String? = null,
) {
    val context = LocalContext.current
    val timer by RelaxTimerService.timer.collectAsState()
    var done by remember(choices, v.state.decision) { mutableStateOf(emptySet<String>()) }
    val slot = v.state.appointments.firstOrNull { it.id == assignmentId }
    Panel(if (slot != null) slot.period + "独立恢复课" else if (record) "按非训练日过" else "放松说明") {
        Text(if (record) "不算训练。只勾选实际做过的项目，计时不会自动记录。" else "这里只查看和计时，不记为放松日。")
        timer?.takeIf { it.assignmentId == assignmentId }?.let { RelaxTimerCard(it) { RelaxTimerService.stop(context) } }
        for (r in choices) {
            Text(r.label, fontWeight = FontWeight.Bold)
            Text(r.text)
            if (r.kind == "stretch" && v.state.starts.isEmpty()) v.spec.stretches["rest"]?.let { StretchGuide(v,it,"跟做非训练日拉伸",a,r.id, assignmentId = assignmentId) }
            val sec = if (r.week3Seconds != null && week == null) null else r.duration(week ?: 1)
            if (sec != null && r.kind in listOf("walk","breathe")) {
                if (r.kind == "walk") WalkReminder(timer)
                else Text("请保持亮屏。单声吸气，双声呼气。按自己的节奏，觉得不适就停。")
                OutlinedButton({ RelaxTimerService.start(context, v.profileId, v.date, sec, r.inhaleSeconds, r.exhaleSeconds, r.id, assignmentId) }, enabled = timer == null && !busy) {
                    Text("计时 ${sec / 60} 分钟")
                }
            }
            if (record) Pick("做了${r.label}", r.id in done, !busy && timer == null, if (assignmentId != null) "calendar-recovery-done" else "") {
                done = if (r.id in done) done - r.id else done + r.id
            }
        }
        if (assignmentId != null) {
            Action("确认完成本次恢复", done.isNotEmpty() && !busy && timer == null, "calendar-recovery-save") {
                a.save(v, DayEvent(v.date, decision = v.state.decision, recoveryAssignmentId = assignmentId))
                done = emptySet()
            }
            StopGuide(v, a)
        } else if (record) Action("保存实际完成的项目", done.isNotEmpty() && !busy, "day-relax-save") {
            a.save(v, DayEvent(v.date, decision = "按非训练日过", relaxIds = done.sorted(),
                relax = choices.filter { it.id in done }.map { it.kind }.distinct().sorted()))
            done = emptySet()
        }
    }
}

@Composable
private fun OtherSport(v: DayView, a: DayActions, busy: Boolean) {
    var kind by remember { mutableStateOf("") }
    var minutes by remember { mutableStateOf("") }
    var symptoms by remember { mutableStateOf(Symptoms()) }
    val s = v.state
    val limited = s.cannotStart || s.pendingIds.isNotEmpty() || s.recoveries.isNotEmpty()
    val kinds = if (limited) listOf("散步","太极和广场舞") else activities
    var confirm by remember { mutableStateOf(false) }
    Panel("记其他运动") {
        Text("这是你自己的活动，养夏没有给出处方。单独汇总，不能抵计划训练或作为加量依据。不适会用于安全判断。")
        if (limited) Text("当前有限制，只能记录允许的活动。这张表只记实际情况。", color = C.WarnInk)
        val n = minutes.toIntOrNull() ?: 0
        if (!confirm) {
            for (k in kinds) Pick(k, kind == k, !busy) { kind = k }
            OutlinedTextField(minutes, { if (it.length <= 4 && it.all(Char::isDigit)) minutes = it }, label = { Text("大约几分钟") },
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), singleLine = true, modifier = Modifier.testTag("day-minutes"))
            Action("核对类别和分钟，继续", kind in kinds && n in 1..1440 && !busy, "day-other-next") { confirm = true }
            return@Panel
        }
        Text("$kind · 约 $n 分钟")
        Text("出现不适请停止，按《安全须知》处理。选中第一项时立即保存并停练，还可以继续补充其他不适。")
        fun mark(x: Symptoms) {
            val first = !symptoms.any
            symptoms += x
            if (first) a.save(v, DayEvent(v.date, symptoms, schema = ACTIVITY_FORMAT, category = kind, minutes = n))
            else a.save(v, DayEvent(v.date, symptoms, decision = "今天不练"))
        }
        Pick("疼痛", symptoms.pain, !busy && !symptoms.pain) { mark(Symptoms(pain = true)) }
        Pick("头晕", symptoms.dizzy, !busy && !symptoms.dizzy) { mark(Symptoms(dizzy = true)) }
        Pick("胸闷", symptoms.chest, !busy && !symptoms.chest) { mark(Symptoms(chest = true)) }
        Action(if (symptoms.any) "已核对全部不适" else "没有这些情况，保存", !busy, "day-other-save") {
            if (!symptoms.any) a.save(v, DayEvent(v.date, schema = ACTIVITY_FORMAT, category = kind, minutes = n))
            kind = ""
            minutes = ""
            symptoms = Symptoms()
            confirm = false
        }
        if (!symptoms.any) OutlinedButton({ confirm = false }) { Text("返回修改") }
    }
}

/** 历史未答项单独逐项核对。只引用这一屏显示的编号，不能用今天的否定答案清掉。 */
@Composable
private fun PriorSafety(v: DayView, a: DayActions, busy: Boolean) {
    val ids = v.state.pendingIds
    val id = ids.minWith(compareBy({ v.state.pendingDates[it] }, { it }))
    val date = v.state.pendingDates[id]
    if (date == null) {
        Text("这条待核记录缺少日期。请先联网刷新，再逐条补答。")
        return
    }
    val questions = v.spec.questions.filter { it.safety }.toMutableList()
    if (v.spec.age == "a65") {
        questions += Question("fall","摔倒过吗？","今天不练","先告诉家人，问医生并完成触发评估。")
        questions += Question("near","差点摔倒过吗？","今天不练","先告诉家人，问医生。")
    }
    val answers = remember { mutableStateMapOf<String,Boolean>() }
    fun event(q: Question) = DayEvent(v.date,
        Symptoms(q.symptom == "pain",q.symptom == "dizzy",q.symptom == "chest"),
        decision = "今天不练", recovery = q.recovery, medical = true.takeIf { q.medical },
        priorId = id, priorDate = date, fall = q.id.takeIf { it == "fall" || it == "near" })
    Panel("补完之前的安全核对",true) {
        Text("还剩 ${ids.size} 条。请本人只回想 $date 这一次（${id.takeLast(8)}）。除了已记下的情况，当时还有下面这些情况吗？想不起来请先不提交。")
        Text("新增限制从今天起保留。逐题答案只在本机临时使用。补完后还要核对今天的状态。")
        for (q in questions) {
            Text(q.text)
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                FilterChip(answers[q.id] == true, {
                    a.append(v,event(q)) { answers[q.id] = true }
                }, label = { Text("当时有") }, enabled = !busy && answers[q.id] != true, modifier = Modifier.testTag("prior-yes-${q.id}"))
                FilterChip(answers[q.id] == false, { answers[q.id] = false }, label = { Text("当时没有") },
                    enabled = !busy && answers[q.id] != true, modifier = Modifier.testTag("prior-no-${q.id}"))
            }
            if (answers[q.id] == true) Text(q.notice)
        }
        Action("已逐项核对当时的情况", !busy && questions.all { it.id in answers }, "prior-done") {
            a.save(v,DayEvent(v.date,decision="照常",priorId=id,priorDate=date,checkedIds=listOf(id)))
        }
    }
}
