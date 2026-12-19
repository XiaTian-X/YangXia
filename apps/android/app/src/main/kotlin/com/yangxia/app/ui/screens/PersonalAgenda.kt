package com.yangxia.app.ui.screens

import android.os.SystemClock
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.day.*
import com.yangxia.app.storage.PersonalReminderStore
import com.yangxia.app.ui.theme.YangXiaColors as C
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private val workdays = (1..5).toSet()
private fun weekdaysLabel(days: Set<Int>) = when (days) {
    emptySet<Int>() -> "仅本次"
    workdays -> "工作日"
    (1..7).toSet() -> "每天"
    else -> "每周" + days.sorted().joinToString("、") { "一二三四五六日"[it - 1].toString() }
}

private data class PersonalEdit(val item: PersonalItem? = null, val following: Boolean = false)

/** 合并显示，服务端条目的操作仍由原日历处理。个人提醒不产生到点自动开练或系统通知。 */
@Composable
internal fun PersonalAgenda(
    v: DayView,
    busy: Boolean,
    onRecordSport: (String, (String) -> Unit) -> Unit,
    slotContent: @Composable (Assignment) -> Unit = {},
) {
    if (v.spec.age !in setOf("a18", "a40") || v.spec.venue !in setOf("home", "bw") || v.cache.owner.isBlank()) {
        for (slot in v.state.appointments) key(slot.id) { slotContent(slot) }
        return
    }
    key(v.identity) { AgendaBody(v, busy, onRecordSport, slotContent) }
}

@Composable
private fun AgendaBody(
    v: DayView, busy: Boolean, onRecordSport: (String, (String) -> Unit) -> Unit,
    slotContent: @Composable (Assignment) -> Unit,
) {
    val context = LocalContext.current
    val store = remember(v.cache) { PersonalReminderStore(context, v) }
    val date = LocalDate.parse(v.date)
    val plan = v.state.calendar?.assignments.orEmpty()
    val appointments = v.state.appointments
    var snapshot by remember { mutableStateOf<PersonalReminderStore.Snapshot?>(null) }
    var reload by remember { mutableIntStateOf(0) }
    var readFailed by remember { mutableStateOf(false) }
    var writing by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var editing by remember { mutableStateOf<PersonalEdit?>(null) }
    var waiting by remember { mutableStateOf<Any?>(null) }
    var unlinked by remember { mutableStateOf<Pair<PersonalItem, String>?>(null) }
    var expanded by remember { mutableStateOf<String?>(null) }
    var future by remember { mutableStateOf(false) }
    var history by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(store, reload) {
        readFailed = false
        try {
            store.snapshots.collect { snapshot = it }
        } catch (e: CancellationException) { throw e }
        catch (_: Exception) { snapshot = null; readFailed = true }
    }
    val current = snapshot
    if (current == null) {
        for (slot in appointments) key(slot.id) { slotContent(slot) }
        if (readFailed) TextButton({ reload++ }) { Text("本机个人提醒读取失败，点此重试") }
        return
    }
    val entries = current.reminders
    val today = remember(entries, date) { entries.on(date) }
    val upcoming = remember(entries, date) { (1L..7L).flatMap { entries.on(date.plusDays(it)) } }
    val limited = v.state.cannotStart || v.state.cannotRelax || v.state.decision != "照常" ||
        v.state.pendingIds.isNotEmpty() || v.hasConsumedUnclosedStart || v.restoreReview
    // 运动提醒与补记事实分开。后者的类别限制与“记其他运动”一致，提交前仍走原校验。
    val limitedReport = v.state.cannotStart || v.state.pendingIds.isNotEmpty() || v.state.recoveries.isNotEmpty()
    val locked = busy || writing || waiting != null || unlinked != null
    val scheduled = today.filter { it.mark == PersonalMark.OPEN }
    val finished = today.filterNot { it.mark == PersonalMark.OPEN }
    var now by remember { mutableStateOf("") }
    LaunchedEffect(v.cache, scheduled.isNotEmpty()) {
        if (scheduled.isEmpty()) return@LaunchedEffect
        while (true) {
            val millis = v.cache.syncedAt + SystemClock.elapsedRealtime() - v.cache.elapsedAtSync
            val local = Instant.ofEpochMilli(millis).atZone(ZoneId.of(v.cache.timezone))
            now = if (local.toLocalDate() == date) local.toLocalTime().toString().take(5) else "24:00"
            delay(60_000L - millis % 60_000L)
        }
    }
    val next = if (now.isEmpty()) null else scheduled.firstOrNull { item ->
        (!limited || item.kind == PersonalKind.MEDITATE) && item.time.end > now && !item.conflicts(appointments) &&
            appointments.none { !it.completed && it.activityState != "skipped" && it.end > now && it.start <= item.time.start }
    }
    fun save(link: Pair<PersonalItem, String>? = null, transform: (PersonalReminders) -> PersonalReminders) {
        if (writing) return
        writing = true
        message = null
        scope.launch {
            try {
                snapshot = store.update(current, transform)
                editing = null
                expanded = null
                unlinked = null
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) {
                unlinked = link
                message = if (e is IllegalArgumentException && e.message?.any { it in '一'..'龥' } == true) e.message
                    else "个人提醒没有保存，请重试。"
            } finally {
                writing = false
            }
        }
    }
    fun link(item: PersonalItem, id: String) {
        save(item to id) { it.mark(item, PersonalMark.RECORDED, eventId = id) }
    }
    fun record(item: PersonalItem) {
        val sport = item.kind.sport ?: return
        if (waiting != null || writing || unlinked != null) return
        val request = Any()
        waiting = request
        onRecordSport(sport) { id ->
            if (waiting === request) {
                waiting = null
                if (id.isNotBlank()) link(item, id)
            }
        }
    }
    @Composable fun PersonalRow(item: PersonalItem) {
        key(item.id) {
            val isToday = item.day == v.date
            val conflict = item.conflicts(plan)
            val remind = !conflict && (!limited || item.kind == PersonalKind.MEDITATE)
            val open = (expanded ?: next?.id) == item.id
            val label = when {
                conflict -> "时段重叠"
                !remind && isToday -> "提醒暂停"
                next == item && now >= item.time.start -> "已到时间"
                next == item -> "下一项"
                else -> "个人"
            }
            val prefix = if (isToday) "" else item.day.drop(5) + "  "
            TextButton({ expanded = if (open) "" else item.id },
                modifier = Modifier.fillMaxWidth().testTag("personal-row-${item.day}-${item.time.start}")) {
                Text(prefix + item.time.start + "–" + item.time.end + " · " + item.kind.label,
                    modifier = Modifier.weight(1f), color = C.Ink)
                Text("$label ${if (open) "⌃" else "⌄"}", color = if (conflict) C.WarnInk else C.AccentStrong)
            }
            if (conflict) Text("你已有安排。可改这次个人提醒，或到网页“排课中心”改课。", color = C.WarnInk)
            if (open) {
                Text(weekdaysLabel(item.weekdays) + " · 仅在这台手机的今天页提醒。完成提醒不计训练或习惯达标。",
                    fontSize = 14.sp, color = C.Ink2)
                if (isToday && item.kind.sport != null && !locked && editing == null) {
                    val available = v.localActivities.filter { it.category == item.kind.sport && !entries.linked(it.id) }
                    if (available.isNotEmpty()) {
                        Text("这次运动已经记过？选同一次的待传记录，不会重复打卡。", color = C.Ink2)
                        for ((index, event) in available.withIndex()) {
                            TextButton({
                                if (!writing && waiting == null) link(item, event.id)
                            }, modifier = Modifier.testTag("personal-link-$index")) {
                                Text("关联${event.savedAt} 保存的${event.category} · ${event.minutes} 分钟")
                            }
                        }
                    } else Text("如果已经记录过这次运动，只需完成提醒，不要再记一次。", color = C.Ink2)
                }
                PersonalActions(item, isToday, !locked && editing == null,
                    canRecord = !limitedReport || item.kind == PersonalKind.WALK || item.kind == PersonalKind.DANCE,
                    edit = { editing = PersonalEdit(item, it) }, record = { record(item) },
                    close = { mark, following -> save { it.mark(item, mark, following) } })
            }
        }
    }
    // 只按档案时区的开始时刻合并。晚到的新安排不覆盖本地提醒。
    var p = 0
    for (slot in appointments) {
        while (p < scheduled.size && scheduled[p].time.start < slot.start) PersonalRow(scheduled[p++])
        key(slot.id) { slotContent(slot) }
    }
    while (p < scheduled.size) PersonalRow(scheduled[p++])
    if (finished.isNotEmpty()) {
        TextButton({ history = !history }, Modifier.testTag("personal-history")) {
            Text(if (history) "收起已处理提醒" else "个人提醒已处理 ${finished.size} 项")
        }
        if (history) for (item in finished) {
            val state = when (item.mark) {
                PersonalMark.RECORDED -> "已记其他运动"
                PersonalMark.DONE -> "提醒已完成"
                else -> "本次已跳过"
            }
            Text("${item.time.start} · ${item.kind.label} · $state", color = C.Ink2)
        }
    }
    if (upcoming.isNotEmpty()) {
        TextButton({ future = !future }, Modifier.testTag("personal-future")) {
            Text(if (future) "收起后续个人提醒" else "查看未来 7 天个人提醒")
        }
        if (future) for (item in upcoming) {
            if (item.mark == PersonalMark.OPEN) PersonalRow(item)
            else Text("${item.day.drop(5)}  ${item.time.start} · ${item.kind.label} · 本次已跳过", color = C.Ink2)
        }
    }
    if (waiting != null) Text("请到“记其他运动”填写实际情况。记录保存后会关联本次提醒。", color = C.Ink2)
    unlinked?.let { (item, id) ->
        Text("运动已保存，提醒未关联。不要再记一次运动。", color = C.WarnInk)
        TextButton({ link(item, id) }, enabled = !writing) { Text("重试关联这次提醒") }
        TextButton({ unlinked = null; message = null }, enabled = !writing) { Text("暂不关联") }
    }
    if (editing == null) {
        TextButton({ editing = PersonalEdit(); message = null }, Modifier.testTag("personal-add"), enabled = !locked) {
            Text("＋ 添加个人活动或习惯")
        }
    } else editing?.let { target ->
        PersonalEditor(target, v.date, locked, cancel = { editing = null; message = null }) { kind, ranges, repeat ->
            save { model ->
                if (target.item != null) model.reschedule(target.item, ranges.single(), target.following, plan)
                else model.add(kind, date, ranges, repeat, plan)
            }
        }
    }
    message?.let { Text(it, color = C.WarnInk, modifier = Modifier.testTag("personal-error")) }
}

@Composable
private fun PersonalActions(
    item: PersonalItem, isToday: Boolean, enabled: Boolean, canRecord: Boolean,
    edit: (Boolean) -> Unit, record: () -> Unit, close: (PersonalMark, Boolean) -> Unit,
) {
    var confirm by remember { mutableStateOf(false) }
    val recurring = item.weekdays.isNotEmpty()
    if (confirm) {
        Text("删除 ${item.day} ${item.time.start} 的这次提醒？已保存的记录不受影响。")
        FlowRow {
            TextButton({ close(PersonalMark.REMOVED, false) }, enabled = enabled, modifier = Modifier.testTag("personal-delete-once")) { Text("只删本次") }
            if (recurring) TextButton({ close(PersonalMark.REMOVED, true) }, enabled = enabled,
                modifier = Modifier.testTag("personal-delete-series")) { Text("本次及以后") }
            TextButton({ confirm = false }) { Text("返回") }
        }
        return
    }
    FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        if (isToday) {
            OutlinedButton({ close(PersonalMark.DONE, false) }, enabled = enabled, modifier = Modifier.testTag("personal-done")) {
                Text("完成提醒")
            }
            if (canRecord && item.kind.sport != null)
                OutlinedButton(record, enabled = enabled, modifier = Modifier.testTag("personal-record")) { Text("记为其他运动") }
        }
        TextButton({ close(PersonalMark.SKIPPED, false) }, enabled = enabled, modifier = Modifier.testTag("personal-skip")) { Text("本次跳过") }
        TextButton({ edit(false) }, enabled = enabled, modifier = Modifier.testTag("personal-edit")) { Text("改本次") }
        if (recurring) TextButton({ edit(true) }, enabled = enabled, modifier = Modifier.testTag("personal-edit-series")) { Text("改本次及以后") }
        TextButton({ confirm = true }, enabled = enabled, modifier = Modifier.testTag("personal-delete")) { Text("删除") }
    }
}

private data class PersonalInput(val start: String = "", val end: String = "")

@Composable
private fun PersonalEditor(
    target: PersonalEdit, date: String, locked: Boolean, cancel: () -> Unit,
    save: (PersonalKind, List<PersonalTime>, Set<Int>) -> Unit,
) {
    val item = target.item
    var kind by remember { mutableStateOf(item?.kind) }
    var more by remember { mutableStateOf(false) }
    var inputs by remember {
        mutableStateOf(listOf(if (item == null) PersonalInput() else PersonalInput(item.time.start, item.time.end)))
    }
    var repeat by remember { mutableStateOf("仅今天") }
    var days by remember { mutableStateOf(emptySet<Int>()) }
    var error by remember { mutableStateOf<String?>(null) }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (item == null) {
            Text("添加个人活动或习惯", fontWeight = FontWeight.Bold)
            Text("仅在这台手机的今天页提醒。按档案当地时间，退出登录后清除。提醒不会自动开练或打卡。", color = C.Ink2, fontSize = 14.sp)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                for (type in PersonalKind.entries.take(if (more) PersonalKind.entries.size else 4)) {
                    FilterChip(kind == type, { kind = type }, label = { Text(type.label) },
                        enabled = !locked, modifier = Modifier.testTag("personal-kind-${type.name}"))
                }
                if (!more) TextButton({ more = true }) { Text("更多") }
            }
        } else {
            val scope = if (target.following) "本次及以后 · 保留其他单次改动" else "只改本次"
            Text("${item.day} · ${item.kind.label} · $scope", fontWeight = FontWeight.Bold)
        }
        Text("按 24 小时制填写时段，例如 0830。", color = C.Ink2, fontSize = 14.sp)
        inputs.forEachIndexed { i, input ->
            @Composable fun RowScope.ClockField(value: String, start: Boolean) {
                OutlinedTextField(value, { text ->
                    if (text.length <= 5 && text.all { it.isDigit() || it == ':' || it == '：' }) {
                        inputs = inputs.toMutableList().also {
                            it[i] = if (start) it[i].copy(start = text) else it[i].copy(end = text)
                        }
                        error = null
                    }
                }, label = { Text(if (start) "开始" else "结束") }, singleLine = true, enabled = !locked,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    modifier = Modifier.weight(1f).testTag("personal-${if (start) "start" else "end"}-$i"))
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                ClockField(input.start, true)
                ClockField(input.end, false)
            }
            if (inputs.size > 1) TextButton({ inputs = inputs.filterIndexed { j, _ -> j != i } }, enabled = !locked) {
                Text("移除第 ${i + 1} 个时段")
            }
        }
        if (item == null) {
            TextButton({ inputs = inputs + PersonalInput() }, Modifier.testTag("personal-add-time"), enabled = !locked) {
                Text("＋ 再加时段")
            }
            Text("从 $date 起", fontWeight = FontWeight.Bold)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                for (label in listOf("仅今天", "工作日", "指定星期")) {
                    FilterChip(repeat == label, { repeat = label }, label = { Text(label) },
                        enabled = !locked, modifier = Modifier.testTag("personal-repeat-$label"))
                }
            }
            if (repeat == "指定星期") FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                for (n in 1..7) {
                    FilterChip(n in days, { days = if (n in days) days - n else days + n },
                        label = { Text("周" + "一二三四五六日"[n - 1]) },
                        enabled = !locked, modifier = Modifier.testTag("personal-weekday-$n"))
                }
            }
            if (repeat != "仅今天") Text("按周重复。各时段分别保留，之后可单独修改或取消。", color = C.Ink2)
        }
        error?.let { Text(it, color = C.WarnInk) }
        Action("保存个人提醒", !locked && kind != null && (repeat != "指定星期" || days.isNotEmpty()), "personal-save") {
            val times = try {
                inputs.map { PersonalTime(PersonalTime.parse(it.start), PersonalTime.parse(it.end)) }
            } catch (e: IllegalArgumentException) {
                error = e.message
                return@Action
            }
            error = null
            save(checkNotNull(kind), times, when (repeat) {
                "工作日" -> workdays
                "指定星期" -> days
                else -> emptySet()
            })
        }
        TextButton(cancel, enabled = !locked) { Text("取消") }
    }
}
