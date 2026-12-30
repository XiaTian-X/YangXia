package com.yangxia.app.ui.screens

import androidx.activity.compose.LocalActivity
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
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.yangxia.app.day.*
import com.yangxia.app.network.serverBase
import com.yangxia.app.service.RelaxTimerService
import com.yangxia.app.ui.theme.YangXiaColors as C
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

internal fun changeBrowserUrl(address: String): String? =
    serverBase(address)?.takeIf { it.startsWith("https://") }?.let { "$it/#/reschedule" }

/** 进浏览器前核对服务器上的原安排，不把 App 身份、日期或答案放进地址。 */
@Composable
internal fun ScheduleAdjustment(
    view: DayView, actions: DayActions, lesson: String?, busy: Boolean, pendingAnswer: Boolean, moving: Boolean,
    request: () -> Unit, cancel: () -> Unit,
) {
    val slot = view.state.training ?: view.state.appointments.firstOrNull {
        it.kind == "recovery" && it.elective == null && !it.completed && it.activityState == null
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
        title = { Text(if (main) "调整 ${view.date} · ${lesson ?: UNKNOWN_LESSON}" else "调整 ${view.date} 剩余活动") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                if (!canManage) Text("手机可核对和同步记录。请由有管理权限的家人登录原网页办理。")
                else if (url != null && browser != null) Text("请核对原站点 $url 和网页账号，再选原档案。")
                else Text("请用浏览器登录原站点。仅支持从手机直接打开已核对的 HTTPS 站点。")
                Text(if (main) "排课中心 → 本周 → 选原日期 → 改日期。" else "排课中心 → 本周 → 选原日期 → 调整未开始活动的时段。")
                if (!main && view.state.appointments.any { it.isFridayRecovery })
                    Text("恢复选修保留在周五 20:00–20:20，只调整其他活动。")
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
    val started = slot.activityState == "started" || slot.id in actions.writes.localStarts[view.identity].orEmpty()
    val failed = actions.writes.failedFor(view, slot)
    val resolve = failed != null && !actions.writes.canRetry(view, slot, failed)
    val ending = started || resolve
    var asking by remember(view.identity, slot, started, actions.offline, failed, resolve, view.state.decision) { mutableStateOf(false) }
    val saving = actions.writes.sending(view, slot) || actions.writes.startingTimer(view) != null
    val check = actions.writes.checkFor(view, slot)
    if (check != null) {
        if (check.starting) Text("${slot.period} 这次是否已开始还没核实。请先联网刷新原安排，再选其他活动或主课。",
            color = C.WarnInk, modifier = Modifier.testTag("pending-activity-start"))
        else Text(check.text, color = C.WarnInk)
        TextButton(actions.reload, enabled = !busy, modifier = Modifier.testTag("check-activity-${slot.id}")) {
            Text("刷新核对原安排")
        }
        return
    }
    if (failed != null && !resolve) {
        Text("这次完成还没有保存好。退出后可能丢失，请在原手机核对本次活动，不重复做。", color = C.WarnInk)
        return
    }
    if (resolve) {
        Text("这次完成未保存。当前限制不允许按原选择重试，不要重做。可先刷新核对，或结束这次，不记完成。", color = C.WarnInk)
        TextButton(actions.reload, enabled = !busy && !saving, modifier = Modifier.testTag("verify-unsaved-${slot.id}")) {
            Text("刷新核对原安排")
        }
    }
    TextButton({ asking = true }, enabled = !busy && !saving && !actions.offline && timer?.assignmentId != slot.id,
        modifier = Modifier.testTag("skip-${slot.id}")) {
        Text(if (ending) "结束这次，不记完成" else "只跳过这次")
    }
    if (asking) AlertDialog(
        onDismissRequest = { asking = false },
        title = { Text((if (ending) "结束" else "跳过") + slot.period + (if (slot.isFridayRecovery) FRIDAY_TITLE else view.scheduledOption(slot)?.label ?: "这次活动") + "？") },
        text = { Text((if (resolve) "确认后放弃这次未保存的完成填写。已保存的限制和不适记录会保留。" else "") +
            (if (pendingAdjustment) "将放弃这次未采用的调整，已保存的限制保留。" else "") +
            "不记完成，不改变其他时段和主课。若有不适，请在今天页报告。") },
        dismissButton = { TextButton({ asking = false }) { Text("返回") } },
        confirmButton = { TextButton({
            asking = false
            scope.launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                val message = if (ending) "未能确认结束，请在原手机联网刷新核对。"
                    else "未能确认跳过。可以不做这一次，请在原手机联网刷新核对。"
                actions.writes.request(view, slot, message, endUnrecorded = failed) {
                    val actual = actions.activity(view, slot, "skip")
                    if (resolve) check(actual.identity == view.identity &&
                        actual.state.appointments.any { it.id == slot.id && it.activityState == "skipped" })
                }
            }
        }, enabled = !busy && !saving && timer?.assignmentId != slot.id, modifier = Modifier.testTag("skip-confirm")) { Text(if (ending) "确认结束" else "确认跳过") } }
    )
    if (actions.offline) Text(if (ending) "要结束且不记完成，请先联网核对原安排。" else "离线时可以不做。要标为跳过，请先联网。", color = C.Ink2)
}

/** 登记原编号后再启动该次计时。离线只沿用原有准入与计时，不生成完成事实。 */
@Composable
internal fun ScheduledTimer(
    view: DayView, slot: Assignment?, actions: DayActions, label: String, enabled: Boolean,
    modifier: Modifier = Modifier, item: Relax? = null, seconds: Int = 0, start: () -> Unit = {},
) {
    val scope = rememberCoroutineScope()
    val sending = slot != null && actions.writes.sending(view, slot)
    val currentStart by rememberUpdatedState(start)
    val activity = LocalActivity.current
    val writes = actions.writes
    val attempt = writes.timerAttempt?.takeIf {
        item != null && it.item == item.id && it.identity == view.identity && it.slot == slot?.id
    }
    val displayed by rememberUpdatedState(view)
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var visit by remember(lifecycle) { mutableLongStateOf(0L) }
    val elective = slot?.isFridayRecovery == true
    val waitForNetwork = elective && actions.offline && slot?.activityState != "started"
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) {
        visit++
        if (item != null) RelaxTimerService.leftPage(activity)
    }
    OutlinedButton({
        val clicked = visit
        fun launchFromPage() {
            if (item == null) {
                // 离页只取消这次打开引导的意图。已登记的原时段仍可由本人重新点开核对。
                if (visit != clicked || lifecycle.currentState != Lifecycle.State.RESUMED) return
                if (elective && (slot == null ||
                    displayed.state.appointments.none { it.id == slot.id && it.isFridayRecovery && it.activityState == "started" } ||
                    displayed.recoveryLesson(slot.id) == null)) return
                currentStart() // 原拉伸引导
                if (!elective && actions.offline && slot != null && view.state.calendar?.pilot == true)
                    writes.localStarts[view.identity] = writes.localStarts[view.identity].orEmpty() + slot.id
                return
            }
            writes.beginTimer(view.identity, slot?.id, item.id, actions.offline && view.state.calendar?.pilot == true) { reply ->
                clicked == visit && lifecycle.currentState == Lifecycle.State.RESUMED && activity != null &&
                    view.guideIdentity !in writes.guideStops &&
                    RelaxTimerService.tryStart(activity, view.profileId, view.date, seconds, item.inhaleSeconds,
                        item.exhaleSeconds, item.id, slot?.id, reply)
            }
        }
        if (slot == null || view.state.calendar?.pilot != true || actions.offline) launchFromPage()
        else if (!sending) {
            scope.launch(start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                actions.writes.request(view, slot, "还没核实是否开始。计时未启动，请先联网刷新原安排。", starting = true) {
                    val updated = actions.activity(view, slot, "start")
                    // 回执写入与今天页重组有先后。引导必须从页面实际看到的已开始状态进入。
                    check(updated.identity == view.identity && updated.state.appointments.any {
                        it.id == slot.id && it.elective == slot.elective && it.activityState == "started" && !it.completed
                    })
                    val shown = withTimeoutOrNull(8_000L) {
                        snapshotFlow { displayed }.first {
                            it.identity == updated.identity && it.cache.version >= updated.cache.version &&
                                it.state == updated.state
                        }
                    }
                    check(shown != null)
                    if (shown.recoveryLesson(slot.id) != null && RelaxTimerService.timer.value == null) launchFromPage()
                }
            }
        }
    }, enabled = enabled && !sending && !waitForNetwork && attempt?.pending != true, modifier = modifier) {
        Text(when {
            sending -> "正在核对这一次…"
            attempt?.pending == true -> "正在启动计时…"
            attempt != null && enabled -> "未启动 · 重新$label"
            else -> label
        })
    }
    if (attempt?.pending == false && !sending && enabled) {
        val registered = if (slot?.activityState == "started") "活动已登记开始，" else ""
        Text("${registered}计时未启动。已做的不用重做。重新计时时，看到倒计时再收起手机。",
            color = C.WarnInk, modifier = Modifier.testTag("timer-start-declined"))
    }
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
