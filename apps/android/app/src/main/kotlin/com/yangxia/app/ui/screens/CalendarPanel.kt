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
import com.yangxia.app.player.DeliveryEnvelopeDto
import com.yangxia.app.service.RelaxTimerService
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.WorkoutCheckpointStore
import com.yangxia.app.ui.theme.YangXiaColors as C
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal val Assignment.period get() = if (start.isBlank() || end.isBlank()) "" else "$start–$end · "

/** 只比较本次办理前后的可见时段。重发相同内容不会显示第二项。 */
private fun Assignment.sameSlot(other: Assignment) =
    date == other.date && start == other.start && end == other.end && kind == other.kind &&
        day == other.day && relaxId == other.relaxId && half == other.half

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

@Composable
internal fun SchedulePreview(
    v: DayView, plan: PlanCalendar, actions: DayActions, busy: Boolean,
    onRecordSport: (String, (String) -> Unit) -> Unit,
) {
    if (plan.paused) {
        Text("训练计划已暂停" + (plan.pauseDate?.let { " · $it 起" } ?: ""), fontWeight = FontWeight.Bold, color = C.WarnInk, modifier = Modifier.testTag("calendar-paused"))
        Text("进度和记录已保留。请先同步所有设备，再到网页「排课中心」核对恢复条件。确认恢复后需重新发布安排。")
        PersonalAgenda(v, busy, onRecordSport)
        return
    }
    if (!plan.managed) {
        PersonalAgenda(v,busy,onRecordSport)
        return
    }
    fun title(a: Assignment): String {
        val label = if (a.kind == "formal" && plan.pilot) v.mainTitle(a.day, a.half) + if (a.half) " · 半量" else ""
            else if (a.kind == "formal") "正式课 · ${a.day} 日" else
            "独立恢复 · " + (v.scheduledOption(a)?.label ?: "需重新核对")
        val opened = v.state.starts.filter { it.batchId == a.batchId }
        val status = when {
            a.kind == "formal" && opened.isNotEmpty() -> when {
                opened.any { it.id in v.state.closedStartIds && it.id !in v.state.completedStartIds } -> " · 已提前结束"
                opened.size == opened.first().parts && opened.all { it.id in v.state.completedStartIds } -> " · 已完成"
                else -> " · 已开练"
            }
            a.completed -> " · 已完成"
            a.activityState == "skipped" -> " · 已跳过"
            a.activityState == "started" -> " · 待结束"
            else -> ""
        }
        return a.period + label + status
    }
    ReadbackResult(v, plan, actions.offline, ::title)
    val today = v.state.appointments
    if (today.isEmpty()) Text(when (plan.todayHint.takeIf { !actions.offline && plan.hintDate == v.date }) {
        "rest" -> "今天计划休息"
        "draft" -> "今天的草稿尚未发布。请在网页排课中心核对后发布。"
        "expired" -> "今天的安排已失效，请到网页排课中心核对。"
        else -> "今天没有排课"
    }, modifier = Modifier.testTag("calendar-empty"), fontWeight = FontWeight.Bold)
    PersonalAgenda(v,busy,onRecordSport) { a ->
        Text(title(a), fontWeight = FontWeight.Bold,
            color = if (a.completed || a.activityState == "skipped") C.Muted else C.AccentStrong)
        if (plan.pilot && !plan.pendingChange && a.kind == "recovery" && !a.completed && a.activityState != "skipped")
            SkipActivity(v, a, actions, busy)
    }
    if (today.isNotEmpty()) Text(if (today.any { it.kind == "formal" }) "预留时段 · 热身 → 正式训练 → 练后整理"
        else "时间为预留时段，不会自动开练。", color = C.Ink2, fontSize = 14.sp)
    val future = plan.assignments.filter { it.date > v.date }.sortedWith(compareBy({ it.date }, { it.start }))
    if (future.isNotEmpty()) {
        var show by remember(v.identity) { mutableStateOf(false) }
        TextButton({ show = !show }, Modifier.testTag("calendar-preview")) {
            Text(if (show) "收起后续安排" else "查看后续安排")
        }
        if (show) future.forEach { Text("${it.date}  ${title(it)}") }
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
    Text("出现不适，请立即停止。回到安全姿势后点选实际情况，立即记录并停练。", color = C.WarnInk)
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
                StretchGuide(v, plan.sequence, "跟做本次热身", a, warmup = true) { guided = true }
            }
            if (guided) Text("热身步骤已结束。请核对以下提示后再确认。", color = C.AccentStrong)
        } else {
            Text("没有匹配的热身组合。请看《${course.source.product}》对应训练日的热身原文，不要拼接其他天的动作。拿不准先不练。", color = C.WarnInk)
        }
        plan.manualBefore?.let { Text(it, fontWeight = FontWeight.Bold) }
        plan.specific?.let {
            Text("需要专项热身时，播放器会在正式组前暂停。请按原文核对后继续。", fontWeight = FontWeight.Bold)
            Text(it)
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
    if (s.calendar?.stretched?.contains(row.courseRecordId) == true) {
        Text("本次练后整理已记录", color = C.AccentStrong)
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
    Panel(if (row.parts > 1) "已保存第 ${row.part} 部分" else "已保存本次训练") {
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
                Text(guide.durationHint())
                if (!busy) StretchGuide(v, guide, label, a, checkedSupervision = supervision) {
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
