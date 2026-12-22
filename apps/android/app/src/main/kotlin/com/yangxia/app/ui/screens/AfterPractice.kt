package com.yangxia.app.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import com.yangxia.app.data.SaveResult
import com.yangxia.app.day.*
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.ui.SavedPractice

/** 只显示已核对的去向。实际整理、练前问答和开练仍使用「今天」的原入口。 */
internal data class PracticeNext(
    val guide: Boolean = false, val next: Int? = null,
    val problem: String? = null, val refresh: Boolean = false,
)

internal fun DayView.practiceNext(saved: SavedPractice?, courses: List<CachedCourseEntity>): PracticeNext? {
    val first = state.starts.firstOrNull()
    // 再次进来只恢复当天尚有下一部分的事实，不恢复“接着练”的选择或原来的答案。
    val resumed = first != null && state.completedStartIds.size in 1 until first.parts
    if (saved == null && !resumed) return null
    // 另一次开练已占用，按原逻辑处理断点或未开播预约，不能用上一部分覆盖它。
    if (state.starts.any { it.id !in state.completedStartIds && it.id != saved?.startId }) return null
    if (saved != null && (saved.profileId != profileId || saved.owner != cache.owner || saved.day != date ||
            saved.result == SaveResult.CLOCK || saved.result == SaveResult.WITHDRAWN || saved.notice != null)) return null
    if (state.pendingIds.isNotEmpty() || state.symptoms.any || state.conflict || state.requiresReview ||
        state.conflictIds.isNotEmpty() || restoreReview) return null
    if (state.paused) return PracticeNext(problem = "计划已暂停。请同步各设备，再到网页「排课中心」核对恢复条件。")
    if (state.needsSync) return PracticeNext(problem = "还需联网刷新，取回今天的安排后再核对。", refresh = true)
    if (state.cannotStart || state.cannotRelax || state.starts.any {
            it.id in state.closedStartIds && it.id !in state.completedStartIds
        }) return null

    val next = saved?.next ?: first?.let { (state.completedStartIds.size + 1).takeIf { n -> n <= it.parts } }
    fun unavailable(): PracticeNext {
        val prefix = when {
            saved != null && courses.any { it.profileId == profileId && it.courseRecordId == saved.recordId && it.status == "invalidated" } ->
                "原课已作废，不再继续。"
            next != null -> "暂时无法核对第 $next 部分。各部分要用同一版本。"
            else -> "暂时无法核对本次练后整理。"
        }
        val path = if (state.calendar?.managed == true) "排课中心 → 本周 → $date" else "排课中心 → 发布跟练课程到手机"
        return PracticeNext(problem = "$prefix 请联网刷新。仍未取到时，请有管理权限的人到网页「$path」核对发布结果。", refresh = true)
    }

    val row = completedPart(courses) ?: return unavailable()
    if (saved != null && (saved.startId !in state.completedStartIds ||
            state.starts.none { it.id == saved.startId && it.courseRecordId == saved.recordId } ||
            row.courseRecordId != saved.recordId || row.snapshotHash != saved.snapshot)) return unavailable()
    // checkEnvelope 同时核对同批所有部分，不能拿另一版或不完整的缓存补位。
    val env = runCatching { checkEnvelope(row, courses, spec) }.getOrNull() ?: return unavailable()
    if (next != null && (next != row.part + 1 || next > row.parts || state.training?.completed == true ||
            state.calendar?.let { it.pilot && it.managed } == true && state.training?.hasValidPeriod() != true ||
            courses.none { it.sameGroup(row) && it.part == next && permitsCourse(it) })) return unavailable()
    // 与 CompletedPart 共用原课的手动项、整理顺序和长者陪护条件。只有文字说明时保留原卡，不给空快捷入口。
    val guide = state.calendar?.stretched?.contains(row.courseRecordId) != true &&
        (spec.age != "a65" || seniorPolicy(env.course) != null) &&
        (runCatching { afterPractice(courses)?.ordered() }.getOrNull() != null ||
            spec.manualAfter(row, env.followItems()) != null)
    return if (guide || next != null) PracticeNext(guide, next) else null
}

/** 每次点击只定位一次。刷新、旋转或换档不能重放上一次的滚动请求。 */
internal class PracticeLinks(val immediate: Boolean) {
    val guide = PracticeJump()
    val next = PracticeJump()
    var checking by mutableStateOf(false)
}

internal class PracticeJump {
    var request by mutableIntStateOf(0)
    var seen = 0
}

@Composable
internal fun PracticeAnchor(link: PracticeJump, content: @Composable () -> Unit) {
    val anchor = remember { BringIntoViewRequester() }
    val height = with(LocalDensity.current) { 300.dp.toPx() }
    val sequence = link.request
    LaunchedEffect(link, sequence) {
        if (sequence > link.seen) {
            link.seen = sequence
            withFrameNanos { }
            anchor.bringIntoView(Rect(0f, 0f, 1f, height))
        }
    }
    Column(Modifier.fillMaxWidth().bringIntoViewRequester(anchor), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        content()
    }
}

@Composable
internal fun PracticeActions(
    dest: PracticeNext, links: PracticeLinks, period: String, busy: Boolean, refresh: () -> Unit,
) {
    if (dest.problem != null) {
        Panel("先核对今天的安排", true) {
            Text(dest.problem, modifier = Modifier.testTag("practice-problem"))
            if (dest.refresh) Action("刷新今天的课程", !busy, "practice-refresh", refresh)
        }
        return
    }
    if (links.checking) return
    Panel(period + if (dest.next != null) "第 ${dest.next - 1} 部分已记录" else "接下来") {
        if (dest.guide) Action("查看练后整理", !busy, "practice-guide") { links.guide.request++ }
        if (dest.next != null) {
            Text("沿用本次版本，继续前重新核对身体和现场条件，按要求热身。")
            val label = "核对第 ${dest.next} 部分"
            if (dest.guide) OutlinedButton(
                { links.next.request++ }, enabled = !busy,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("practice-next"),
            ) { Text(label) }
            else Action(label, !busy, "practice-next") { links.next.request++ }
        }
    }
}
