package com.yangxia.app.ui.screens

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import com.yangxia.app.day.*
import com.yangxia.app.network.serverBase
import com.yangxia.app.service.RelaxTimerService
import com.yangxia.app.ui.theme.YangXiaColors as C
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

internal fun DayView.mainTitle(day: String?, half: Boolean) = when (day) {
    "A" -> "A · 下肢与臀部"
    "B" -> "B · 上肢推与核心"
    "C" -> "C · 上肢拉与背部"
    "B+C" -> "B+C · 上肢推与拉"
    "D" -> if (half) "D · 全身循环" else if (spec.venue == "home") "D · 单车与全身循环" else "D · 徒手有氧与全身循环"
    else -> "正式课 · ${day.orEmpty()} 日"
}

internal fun changeBrowserUrl(address: String): String? =
    serverBase(address)?.takeIf { it.startsWith("https://") }?.let { "$it/#/reschedule" }

/** 进浏览器前核对服务器上的原安排，不把 App 身份、日期或答案放进地址。 */
@Composable
internal fun ScheduleAdjustment(
    view: DayView, actions: DayActions, busy: Boolean, pendingAnswer: Boolean, moving: Boolean,
    request: () -> Unit, cancel: () -> Unit,
) {
    val slot = view.state.training ?: view.state.appointments.firstOrNull {
        it.kind == "recovery" && !it.completed && it.activityState == null
    } ?: return
    val main = slot.kind == "formal"
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val canManage = view.state.calendar?.canManage == true
    val url = changeBrowserUrl(actions.webAddress)?.takeIf { canManage }
    val browser = remember(context, url) { if (url == null) null else actions.calendarBrowser(context) }
    var confirm by remember { mutableStateOf(false) }
    var writing by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf("") }
    TextButton({
        if (pendingAnswer) confirm = true else request()
    }, enabled = !busy && !moving, modifier = Modifier.testTag("day-move")) {
        Text(when {
            !main -> if (canManage) "调整未开始活动的时段" else "怎么调整活动时段？"
            view.state.appointments.any { it.kind == "recovery" } ->
                if (canManage) "主课 · 查看可改日期" else "主课怎么调整日期？"
            else -> if (canManage) "查看可改日期" else "怎么调整日期？"
        })
    }
    if (confirm) AlertDialog(
        onDismissRequest = { confirm = false },
        title = { Text("先保存今天的限制？") },
        text = { Text("继续会先保存今天的调整，之后不能改回较强版本。只查看日期不会改课。") },
        dismissButton = { TextButton({ confirm = false }) { Text("返回选择") } },
        confirmButton = { TextButton({ confirm = false; request() }, enabled = !busy) { Text("保存限制并继续") } }
    )
    if (moving && !pendingAnswer) AlertDialog(
        onDismissRequest = { if (!writing) cancel() },
        title = { Text(if (main) "调整 ${view.date} · ${slot.day} 日" else "调整 ${view.date} 剩余活动") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                if (!canManage) Text("手机可核对和同步记录。请由有管理权限的家人登录原网页办理。")
                else if (url != null && browser != null) Text("请核对原站点 $url 和网页账号，再选原档案。")
                else Text("请用浏览器登录原站点。仅支持从手机直接打开已核对的 HTTPS 站点。")
                Text(if (main) "排课中心 → 本周 → 选原日期 → 改日期。" else "排课中心 → 本周 → 选原日期 → 调整未开始活动的时段。")
                Text("先同步所有使用过的设备，发布后回“今天”刷新。")
                if (view.state.appointments.any { (it.completed || it.activityState == "skipped") && it.kind == "recovery" })
                    Text("已完成或跳过的活动会保留。同步后请在 10 分钟内核对，过期请重新同步。")
                if (error.isNotBlank()) Text(error, color = C.WarnInk)
            }
        },
        dismissButton = { TextButton({ cancel() }, enabled = !writing) { Text("返回") } },
        confirmButton = {
            TextButton({
                if (!writing) {
                    writing = true
                    error = ""
                    scope.launch {
                        try {
                            if (url != null && browser != null) actions.writes?.openCalendarFor = view.identity
                            actions.activity(view, slot, "handoff")
                        } catch (e: CancellationException) { throw e }
                        catch (_: Exception) {
                            if (actions.writes?.openCalendarFor == view.identity) actions.writes.openCalendarFor = null
                            error = "未能核对原安排。请先联网刷新、结束计时并同步，再查看日期。"
                        }
                        finally { writing = false }
                    }
                }
            }, enabled = !busy && !writing, modifier = Modifier.testTag("day-move-sync")) {
                Text(if (writing) "正在核对…" else if (url != null && browser != null) "同步并打开浏览器" else "同步原安排")
            }
        }
    )
}

@Composable
internal fun SkipActivity(view: DayView, slot: Assignment, actions: DayActions, busy: Boolean, pendingAdjustment: Boolean) {
    val timer by RelaxTimerService.timer.collectAsState()
    val scope = rememberCoroutineScope()
    var asking by remember { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val started = slot.activityState == "started" || slot.id in actions.writes.localStarts[view.identity].orEmpty()
    TextButton({ asking = true }, enabled = !busy && !saving && timer?.assignmentId != slot.id,
        modifier = Modifier.testTag("skip-${slot.id}")) {
        Text(if (started) "结束这次，不记完成" else "只跳过这次")
    }
    if (asking) AlertDialog(
        onDismissRequest = { asking = false },
        title = { Text(if (started) "结束这次活动？" else "跳过${slot.period}${view.scheduledOption(slot)?.label ?: "这次活动"}？") },
        text = { Text((if (pendingAdjustment) "将放弃这次未采用的调整，已保存的限制保留。" else "") +
            "不记完成，不改变其他时段和主课。若有不适，请在今天页报告。") },
        dismissButton = { TextButton({ asking = false }) { Text("返回") } },
        confirmButton = { TextButton({
            asking = false
            saving = true
            scope.launch {
                try { actions.activity(view, slot, "skip") }
                catch (e: CancellationException) { throw e }
                catch (_: Exception) { failed = true }
                finally { saving = false }
            }
        }, enabled = !busy && !saving && timer?.assignmentId != slot.id, modifier = Modifier.testTag("skip-confirm")) { Text(if (started) "确认结束" else "确认跳过") } }
    )
    if (failed) Text(if (started) "未能确认结束，请回到开始计时的原设备联网核对。"
        else "未能确认跳过。可以不做这一次，联网刷新后再核对。", color = C.WarnInk)
}

/** 登记原编号后再启动该次计时。离线只沿用原有准入与计时，不生成完成事实。 */
@Composable
internal fun ScheduledTimer(view: DayView, slot: Assignment?, actions: DayActions, label: String, enabled: Boolean, modifier: Modifier = Modifier, start: () -> Unit) {
    val scope = rememberCoroutineScope()
    var sending by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val currentStart by rememberUpdatedState(start)
    OutlinedButton({
        if (slot == null || view.state.calendar?.pilot != true) start()
        else if (actions.offline) {
            start()
            val starts = actions.writes.localStarts
            starts[view.identity] = starts[view.identity].orEmpty() + slot.id
        } else if (!sending) {
            sending = true
            scope.launch {
                try {
                    val updated = actions.activity(view, slot, "start")
                    if (updated.recoveryLesson(slot.id) != null && RelaxTimerService.timer.value == null) currentStart()
                } catch (e: CancellationException) { throw e }
                catch (_: Exception) { failed = true }
                finally { sending = false }
            }
        }
    }, enabled = enabled && !sending, modifier = modifier) { Text(if (sending) "正在核对这一次…" else label) }
    if (failed) Text("本次计时未启动，请刷新核对后再试。", color = C.WarnInk)
}

/** 手工办理、浏览器返回或进程重启均不能从旧日历直接开练。 */
@Composable
internal fun ChangeReadback(plan: PlanCalendar, actions: DayActions, busy: Boolean, identity: List<String>) {
    val context = LocalContext.current
    val url = changeBrowserUrl(actions.webAddress)?.takeIf { plan.canManage }
    var failed by remember(identity) { mutableStateOf(false) }
    // 此处只在本机等待标记落盘、入口已切为回读模式后挂载。发起改日的对话框已经销毁。
    LaunchedEffect(identity) {
        if (actions.writes?.openCalendarFor == identity) {
            actions.writes.openCalendarFor = null
            if (url != null) failed = actions.calendarBrowser(context)?.invoke(url) != true
        }
    }
    if (failed) Text("浏览器未打开，请按下方路径手动办理。", color = C.WarnInk)
    Text("改课后需要核对原安排。请在网页核对账号和原档案，进入排课中心。即使没有改动，回来也请先联网刷新。", color = C.WarnInk)
    if (url != null) {
        val open = remember(context) { actions.calendarBrowser(context) }
        if (open != null) TextButton({ open(url) }, enabled = !busy) { Text("打开网页排课中心") }
    }
    Action("已回到今天，刷新安排", !busy, "day-change-readback", actions.reload)
}
