package com.yangxia.app.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.day.*
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.ui.theme.YangXiaColors as C

/** 只投影规则结论，不根据“累”等名称推断强度。预览和实际选课共用这个交集。 */
internal fun DayView.availableParts(rows: List<CachedCourseEntity>, result: Decision, part: Int): List<CachedCourseEntity> {
    val bound = state.starts.firstOrNull()
    return rows.filter { course ->
        course.part == part &&
            (bound == null || course.batchId == bound.batchId && course.variant == bound.variant && course.half == bound.half) &&
            (part > 1 && result.decision == "照常" || course.variant in result.variants) &&
            (state.allowedVariants?.contains(course.variant) != false) &&
            (state.recoveries.isEmpty() || course.half) &&
            (course.variant != "hot" || runCatching { checkEnvelope(course, rows, spec) }.isSuccess)
    }
}

internal const val INCOMPLETE_PARTS = "有些部分可能已作废或还没同步。请先联网点「刷新」，取齐后再继续，不要混用不同批次。仍不齐时，请有管理权限的人到手机网页「排课 → 本周 → 对应日期」或电脑「排课中心」核对发布。"

internal val DayState.halfLessonHelp get() = if (calendar?.managed == true)
    "请管理人和本人在网页「排课中心」点今天的日期，核对「半量安排」。管理人发布后回手机点「刷新」。"
else "请管理人和本人在网页「排课中心 → 发布跟练课程到手机」核对「半量课」。管理人发布后回手机点「刷新」。"

internal data class DayRecommendation(
    val title: String, val action: String, val explanation: String? = null, val incomplete: Boolean = false,
)

internal fun DayView.recommendation(
    rows: List<CachedCourseEntity>, result: Decision, part: Int, activityOnly: Boolean, assignment: String? = null,
    hot: Boolean = false,
): DayRecommendation {
    val rest = "按非训练日过"
    val elective = state.appointments.singleOrNull { it.id == assignment && it.isFridayRecovery }
    if (activityOnly && elective != null) {
        if (result.decision == "照常" && recoveryLesson(elective.id) != null)
            return DayRecommendation(FRIDAY_TITLE, "查看恢复选修")
        return DayRecommendation("今天先不做恢复选修", "保留今天的限制", "原安排保留，不用补练。其他时段按当天限制分别核对。")
    }
    if (state.decision == rest || result.decision == rest) {
        val possible = when {
            state.cannotRelax -> false
            result.decision == "照常" -> state.allowedRelax?.any { !state.reservedForFridayRecovery(it) } == true
            else -> result.relax.any { state.allowedRelax?.contains(it) != false && !state.reservedForFridayRecovery(it) }
        }
        return if (possible) DayRecommendation(rest, "查看今天可做的活动", "今天不练正式课。只保留符合所有条件的活动。")
        else DayRecommendation(rest, "今天休息", "今天没有共同允许的放松项目，暂停引导。")
    }
    if (activityOnly) return if (result.decision == "照常" && state.decision == "照常" &&
        state.appointments.any { it.kind == "recovery" && !it.completed && (assignment == null || it.id == assignment) && recoveryLesson(it.id) != null })
        DayRecommendation("按今天的独立活动安排", "查看活动")
    else DayRecommendation("今天先休息", "保留今天的限制", "当前调整不适用于已排的独立活动。")
    if (hot && availableParts(rows, result, part).isEmpty())
        return DayRecommendation("今天没有适用的天热减量课", "保留限制，今天不练",
            "今天没有同时满足这些条件的课，先不开始，不用改选照常。")
    if (rows.isEmpty() && state.recoveries.isEmpty())
        return DayRecommendation("仅记录今天的情况", "保存今天的情况", "暂无可播放的课。记录当天情况不算训练。")
    if (dayGroups(rows).any(::groupIncomplete))
        return DayRecommendation("课程还没收全", "保留今天的限制", INCOMPLETE_PARTS, incomplete = true)
    if (part > 1) return if (availableParts(rows, result, part).isEmpty())
        DayRecommendation("原版本暂不可用", "核对原课", "请先刷新，核对原课。各部分要用同一版本。")
    else DayRecommendation("继续第 ${part} 部分", "查看本部分", "沿用本次已选版本，重新核对现场条件。")
    if (result.variants.isEmpty())
        return DayRecommendation("没有共同可练的版本", "保留限制，今天不练",
            if (state.allowedVariants?.isEmpty() == true) "没有同时符合这些条件的课。今天不能换回原课。"
            else "没有同时符合这些条件的课。可以核对当前选择，保存后今天不能换回原课。")
    val parts = availableParts(rows, result, part)
    if (parts.isEmpty() && (rows.isNotEmpty() || state.recoveries.isNotEmpty())) {
        val recovering = state.recoveries.isNotEmpty()
        val conflict = state.allowedVariants?.let { allowed -> result.variants.none { it in allowed } } == true
        return when {
            state.allowedVariants?.isEmpty() == true -> DayRecommendation("没有共同可练的版本", "保留限制，今天不练",
                "按已有的限制，今天不能再练正式课。")
            conflict && result.decision != "照常" -> DayRecommendation("没有共同可练的版本", "保留新限制，今天不练",
                "新选择和原有限制没有共同适用的课。保存后，今天不能再练正式课。")
            // 核心库只发布不叠加其他版本的半量课。即使尚未取到课，也先核对两份限制能否同时满足。
            recovering && state.allowedVariants?.contains("") == false ->
                DayRecommendation("今天不能练正式课", "保留今天的限制",
                    "病后第一次只能练半量课。今天已保存的限制只允许其他版本，不能和半量课一起用。")
            recovering && "" !in result.variants ->
                DayRecommendation("半量课不能叠加其他版本", "保留限制，今天不练",
                    "病后第一次只能练半量课，不能同时用${result.decision}。请先核对选择。保存后，今天不能再练正式课。")
            conflict -> DayRecommendation("与已保存的安排不符", "保留今天的限制",
                "今天已有限制，不能改练原课。点下方“情况有变，重新核对”按实际情况选择，没有合适版本就休息。")
            recovering && rows.none { it.half } -> DayRecommendation("需要半量课", "保留今天的限制", state.halfLessonHelp)
            else -> DayRecommendation("今天没有可用的${result.decision}课程", "保留今天的限制", "先在今天页刷新。仍缺少版本时，在网页「排课中心」核对今天的安排和已发布课程，不能换回更强的课。")
        }
    }
    val half = parts.isNotEmpty() && parts.all { it.half }
    val version = when {
        parts.singleOrNull()?.variant == "hot" -> spec.label("hot")
        result.decision == "照常" && half -> "半量课"
        else -> (if (half) "半量 · " else "") + result.decision
    }
    return DayRecommendation(version, "采用$version")
}

@Composable
internal fun RecommendationText(info: DayRecommendation, result: Decision, reasons: List<Question>? = null) {
    val notices = result.notices.map { it.currentEmergencyNotice() }.distinct()
    Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Text((if (reasons != null) "今天的安排 · " else "按当前选择 · ") + info.title,
            fontWeight = FontWeight.Bold, color = C.AccentStrong, fontSize = 17.sp,
            modifier = Modifier.testTag("day-result"))
        if (!reasons.isNullOrEmpty()) Text("本次选择 · " + reasons.joinToString("、") { it.text.removeSuffix("吗？") },
            color = C.Ink2, fontSize = 14.sp)
        info.explanation?.let {
            Text(it, color = C.Ink2, modifier = if (info.incomplete) Modifier.testTag("today-parts-incomplete") else Modifier)
        }
        // 调整项的单条建议可能与实际可选结果不同。停练提示不走这里，始终直接展示。
        val grouped = result.decision !in setOf("今天不练", "生病停练") && !result.symptoms.any && !result.medical &&
            notices.isNotEmpty() && (notices.size > 1 || info.explanation != null)
        var details by remember(result, info) { mutableStateOf(false) }
        if (grouped) TextButton({ details = !details }, Modifier.testTag("day-notices")) {
            Text(if (details) "收起原文提示" else "查看各项原文提示")
        }
        if (grouped && details) Text("各项提示可能不同，今天按上方的综合结果安排。", color = C.Ink2, fontSize = 14.sp)
        if (!grouped || details) notices.forEach { Text(it, color = C.WarnInk, fontSize = 14.sp) }
    }
}

@Composable
internal fun DailyAdjustments(
    questions: List<Question>, selected: Set<String>, busy: Boolean, age: String, locked: Boolean,
    info: DayRecommendation?, result: Decision?, continuing: Boolean, choose: (Question) -> Unit, apply: () -> Unit,
) {
    val (rest, adjustable) = questions.partition { it.outcome == "按非训练日过" }
    val weather = adjustable.singleOrNull { it.id == "hot" }
    val gap = Arrangement.spacedBy(6.dp)
    @Composable fun Choice(q: Question) {
        val on = q.id in selected
        FilterChip(selected = on, onClick = { choose(q) }, enabled = !busy && (!on || !locked),
            colors = FilterChipDefaults.filterChipColors(selectedContainerColor = C.AccentSoft,
                disabledSelectedContainerColor = C.AccentSoft),
            label = { Text((if (on) "已选 · " else "") + q.text.removeSuffix("吗？"), lineHeight = 20.sp,
                color = if (on) C.AccentStrong else C.Ink, fontWeight = if (on) FontWeight.Bold else FontWeight.Normal) },
            modifier = Modifier.heightIn(min = 48.dp).testTag("day-${q.id}"))
    }
    if (weather != null) Choice(weather)
    if (rest.isNotEmpty()) {
        Text(if (locked) "今天按非训练日过。追加情况也会立即生效，不能取消。" else "点选以下任一项，立即改为非训练日，今天不能取消。",
            color = C.Ink2, fontSize = 14.sp, lineHeight = 20.sp)
        FlowRow(horizontalArrangement = gap, verticalArrangement = gap) { rest.forEach { Choice(it) } }
    }
    val title = when {
        locked -> "还有其他情况吗？"
        age == "a13" -> "今天的其他情况"
        else -> "精力和时间"
    }
    val hint = when {
        adjustable.isEmpty() || locked -> ""
        selected.isEmpty() -> " · 可多选"
        else -> " · 可多选，再点取消"
    }
    val other = adjustable.filterNot { it == weather }
    if (weather == null || other.isNotEmpty()) {
        if (!locked || other.isNotEmpty()) Text(title + hint, fontSize = 16.sp, fontWeight = FontWeight.Bold)
        FlowRow(horizontalArrangement = gap, verticalArrangement = gap) { other.forEach { Choice(it) } }
    }
    // 空选择只作预览，不能替本人作答。预览采用当前可用课程和已保存限制的交集。
    if (selected.isEmpty()) {
        val answer = when {
            weather != null -> if (locked || continuing) "天不热，没有新增情况" else "天不热，也没有上述情况"
            locked || continuing -> "没有新增情况"
            age == "a13" || adjustable.isEmpty() -> "没有上述情况，状态如常"
            else -> "没有上述情况，精力和时间都够"
        }
        FilterChip(selected = false, onClick = apply, enabled = !busy && info != null,
            label = { Column {
                Text(answer, lineHeight = 20.sp)
                if (info != null) Text("查看安排 · ${info.title}", color = C.Ink2, fontSize = 14.sp, lineHeight = 20.sp,
                    modifier = Modifier.testTag("day-plan-preview"))
            } },
            modifier = Modifier.heightIn(min = 48.dp).testTag("day-arrange"))
    } else if (info != null && result != null) {
        RecommendationText(info, result)
        if (!locked && result.decision in setOf("精简版", "最低可行") && info.explanation == null)
            Text("采用后，今天不能换回更强的课。", color = C.WarnInk, fontSize = 14.sp)
        val label = if (weather != null && weather.id !in selected) "天不热，${info.action}" else info.action
        Action(label, !busy, "day-apply", apply)
    }
}

@Composable
internal fun ChangeDayAnswer(busy: Boolean, onEdit: () -> Unit) {
    TextButton(onClick = onEdit, enabled = !busy, modifier = Modifier.fillMaxWidth().testTag("day-edit")) {
        Text("情况有变，重新核对")
    }
}
