package com.yangxia.app.ui.screens

import androidx.compose.ui.platform.testTag
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.player.CourseBlockDto
import com.yangxia.app.player.CourseItemDto
import com.yangxia.app.player.DeliveryEnvelopeDto
import com.yangxia.app.player.PreSessionCheckDto
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.PendingSessionEntity
import com.yangxia.app.ui.theme.YangXiaColors
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

private val todayJson = Json { ignoreUnknownKeys = true }

@Serializable
private data class PlanLengthDto(val timeline: TimelineLengthDto = TimelineLengthDto())

@Serializable
private data class TimelineLengthDto(val totalDuration: Double = 0.0)

/** 服务端预算的时间轴总长（分钟，向上取整）；没有预算的不写时长。 */
private fun minutesOf(course: CachedCourseEntity): Int? {
    val raw = course.precomputedPlanJson ?: return null
    val total = runCatching { todayJson.decodeFromString(PlanLengthDto.serializer(), raw).timeline.totalDuration }.getOrNull() ?: return null
    return if (total > 0) kotlin.math.ceil(total / 60.0).toInt() else null
}

private val SAFETY_STOP = "练的时候疼、头晕、胸闷，马上停下。"

@Composable
fun TodayScreen(
    profiles: List<CachedProfileEntity>,
    activeProfile: CachedProfileEntity?,
    isMobileBound: Boolean,
    courses: List<CachedCourseEntity>,
    pendingSessions: List<PendingSessionEntity>,
    clockSkewAlert: PendingSessionEntity?,
    busy: Boolean,
    error: String?,
    message: String?,
    onSelectProfile: (String) -> Unit,
    onRefresh: () -> Unit,
    onSyncPending: () -> Unit,
    onStartCourse: (CachedCourseEntity) -> Unit,
    onOpenSettings: () -> Unit,
    /** 外部链接指到的课：先选中它，练前确认照样要答。 */
    focusCourseId: String? = null,
    /** 选中的课显示出来了：后台先把时间轴算好，开练不用等。 */
    onCourseShown: (CachedCourseEntity) -> Unit = {},
    /** 阶段 9：拆成几部分的课，本机日期今天练完了哪几部分、哪一部分练的时候不舒服。 */
    partsToday: PartsToday = PartsToday(),
    /** 安全与适配 S1d：缺确认、本人撤回了的状态（null 是没拦），换了服务商要不要提示重新看。 */
    consentRequired: com.yangxia.app.consent.ConsentStatusDto? = null,
    suggestConsent: Boolean = false,
    onOpenConsent: () -> Unit = {},
    onSuggestLater: () -> Unit = {},
    onOpenSuggested: () -> Unit = {},
    /** 别的档案没传的练习记录几条（0 不显示）。 */
    orphanPending: Int = 0,
    onClearOrphans: () -> Unit = {},
    onKeepOrphans: () -> Unit = {},
) {
    val gate = com.yangxia.app.consent.ConsentLogic.gate(consentRequired)
    val donePartsToday = partsToday.done
    val activeCourses = courses.filter { it.status == "active" }
    val invalidatedCourses = courses.filter { it.status != "active" }
    // 阶段 9：一天拆成几部分的按天归在一起（选天，不选部分）；几部分按顺序练，练完前一部分才开后一部分
    val groups = remember(activeCourses) { dayGroups(activeCourses) }
    var selectedId by remember(focusCourseId) { mutableStateOf(focusCourseId) }
    val group = groups.firstOrNull { g -> g.any { it.courseRecordId == selectedId } } ?: groups.firstOrNull()
    val isParted = group != null && (group.size > 1 || group.first().parts > 1)
    // 几部分不全（有一部分作废了、或只同步到一部分）：不能开练，免得跳过一部分
    val incomplete = group != null && groupIncomplete(group)
    // 有一部分练的时候疼痛、头晕、胸闷：这一天剩下的部分不练
    val stoppedToday = isParted && group!!.any { it.courseRecordId in partsToday.stopped }
    val nextIdx = if (stoppedToday || incomplete) -1 else group?.indexOfFirst { it.courseRecordId !in donePartsToday } ?: -1
    val allPartsDone = isParted && !stoppedToday && !incomplete && nextIdx < 0
    val selected = group?.let { g -> if (isParted) g.getOrNull(nextIdx) ?: g.last() else g.first() }
    val env = remember(selected?.courseRecordId, selected?.envelopeJson) {
        selected?.let { c -> runCatching { todayJson.decodeFromString(DeliveryEnvelopeDto.serializer(), c.envelopeJson) }.getOrNull() }
    }
    androidx.compose.runtime.LaunchedEffect(selected?.courseRecordId, selected?.envelopeJson) {
        selected?.let(onCourseShown)
    }
    val minutes = remember(selected?.courseRecordId, selected?.precomputedPlanJson, env?.minutes) { env?.minutes ?: selected?.let(::minutesOf) }
    // 练前确认的回答只用来决定能不能开练，不存、不传
    val answers = remember(selected?.courseRecordId) { mutableStateMapOf<Int, Boolean>() }
    // 65 岁以上一律每次问摔倒：信封里没带的（迁移之前发的课）用同一句兜底
    val a65 = env?.course?.age == "a65" || activeProfile?.age == "a65"
    // 练前确认每一部分开练前都问（用户 2026-12-01 定：上午练完第 1 部分、中午差点摔倒，晚上开第 2 部分也要问到）
    val checks = env?.checks.orEmpty().let { cs ->
        if (a65 && cs.none { it.kind == "fall" }) listOf(PreSessionCheckDto.FALL_FALLBACK) + cs else cs
    }
    val stopCheck = checks.withIndex().firstOrNull { (i, c) -> c.blocks(answers[i]) }?.value
    val unanswered = checks.indices.any { answers[it] == null }
    val unreadable = selected != null && env == null
    val canWorkout = activeProfile?.supportedForWorkout != false && gate == com.yangxia.app.consent.TodayGate.OPEN

    Box(modifier = Modifier.fillMaxSize().background(YangXiaColors.Ground)) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(start = 18.dp, end = 18.dp, top = 14.dp, bottom = if (selected != null && canWorkout) 104.dp else 18.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            TodayHeader(activeProfile = activeProfile, busy = busy, onRefresh = onRefresh, onOpenSettings = onOpenSettings)

            // 多档案切换（扫码绑定的手机固定一个档案，不显示）
            if (!isMobileBound && profiles.size > 1) {
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    profiles.forEach { p ->
                        FilterChip(selected = p.profileId == activeProfile?.profileId, onClick = { onSelectProfile(p.profileId) }, label = { Text(p.code) })
                    }
                }
            }

            if (clockSkewAlert != null) {
                Banner(
                    title = "手机的时间比服务器快，先停了同步",
                    body = clockSkewAlert.lastErrorMessage ?: "把手机时间调准，再点\"立即同步\"。",
                    bg = YangXiaColors.DangerSoft, fg = YangXiaColors.Danger,
                )
            }
            if (activeProfile?.hasConflict == true) {
                Banner(
                    title = "有一条练习记录要先处理",
                    body = activeProfile.conflictMessage ?: "在网页上的周复盘里处理最近的不适记录；处理之前不发新课。",
                    bg = YangXiaColors.WarnSoft, fg = YangXiaColors.Warn,
                )
            }
            if (!error.isNullOrBlank()) Banner(title = null, body = error, bg = YangXiaColors.DangerSoft, fg = YangXiaColors.Danger)
            if (!message.isNullOrBlank()) Banner(title = null, body = message, bg = YangXiaColors.AccentSoft, fg = YangXiaColors.AccentStrong)

            if (pendingSessions.isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(YangXiaColors.InhaleSoft, RoundedCornerShape(14.dp))
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("还有 ${pendingSessions.size} 条练习记录没传上", fontSize = 14.sp, color = YangXiaColors.InhaleInk, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                    OutlinedButton(onClick = onSyncPending, enabled = !busy) { Text("立即同步", fontSize = 13.sp) }
                }
            }

            if (suggestConsent && gate == com.yangxia.app.consent.TodayGate.OPEN) ConsentSuggestCard(busy = busy, onOpen = onOpenSuggested, onLater = onSuggestLater)
            if (orphanPending > 0) OrphanCard(count = orphanPending, busy = busy, onClear = onClearOrphans, onKeep = onKeepOrphans)

            when {
                activeProfile != null && !activeProfile.supportedForWorkout -> InfoCard(
                    title = "6–12 岁家长版没有手机跟练",
                    body = "在网页上的「饮食与模板」看《${activeProfile.product}》，陪孩子做户外游戏。",
                )
                gate != com.yangxia.app.consent.TodayGate.OPEN && consentRequired != null -> ConsentGateCard(
                    gate = gate, status = consentRequired, profileCode = activeProfile?.code.orEmpty(), busy = busy, onOpen = onOpenConsent, onRefresh = onRefresh,
                )
                selected == null -> InfoCard(
                    title = "还没有发布的课",
                    body = "在网页上的「排课」发布这一周的课，再点右上角的「刷新」。",
                )
            }

            if (selected != null && canWorkout) {
                // 同时发了几天的课：先选练哪一天
                if (groups.size > 1) {
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        groups.forEach { g ->
                            val c = g.first()
                            FilterChip(
                                selected = g === group,
                                onClick = { selectedId = c.courseRecordId },
                                label = { Text("第 ${c.week} 周 ${c.day} 日${if (c.half) " 半量" else ""}${if (g.size > 1) " · ${g.size} 部分" else ""}") },
                            )
                        }
                    }
                }

                val partMinutes = remember(group) { if (isParted) group!!.map { c -> partMinutesOf(c) } else emptyList() }
                CourseHead(
                    course = selected,
                    env = env,
                    minutes = if (isParted) partMinutes.filterNotNull().takeIf { it.size == group!!.size }?.sum() else minutes,
                    trainingTag = trainingTag(env, selected, activeProfile),
                    totalLabel = isParted,
                )
                trainingLine(env, selected, activeProfile)?.let { TrainingLineCard(it) }
                if (isParted) PartsCard(parts = group!!, minutes = partMinutes, done = donePartsToday, nextIdx = nextIdx, stopped = stoppedToday, incomplete = incomplete)

                if (checks.isNotEmpty() && !allPartsDone && !stoppedToday && !incomplete) {
                    ChecksCard(checks = checks, answers = answers, onAnswer = { i, v -> answers[i] = v })
                }

                if (!allPartsDone && !stoppedToday) env?.course?.blocks?.takeIf { it.isNotEmpty() }?.let { MovesSection(blocks = it) }

                val followItems = env?.followItems().orEmpty()
                val notes = env?.noteLines().orEmpty()
                if (followItems.isNotEmpty() || notes.isNotEmpty()) FollowCard(followItems = followItems, notes = notes)

                Text(
                    "${(env?.declaration ?: "未经专业审核，不是医学建议，不能替代医生的判断").trimEnd('。')}。$SAFETY_STOP",
                    fontSize = 13.sp,
                    lineHeight = 21.sp,
                    color = YangXiaColors.Ink2,
                    modifier = Modifier.testTag("today-disclaimer"),
                )
            }

            // 服务端作废了的课：锁住、写原因
            if (invalidatedCourses.isNotEmpty()) {
                Text("作废了的课（不能再练）", fontSize = 14.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink2)
                invalidatedCourses.forEach { ic ->
                    Banner(
                        title = "第 ${ic.week} 周 ${ic.day} 日${if (ic.parts > 1) " · 第 ${ic.part} 部分" else ""}",
                        body = "作废原因：${ic.invalidatedReason ?: "档案进度或模板改过了，用新发的课"}",
                        bg = YangXiaColors.WarnSoft, fg = YangXiaColors.Warn,
                    )
                }
            }
        }

        if (selected != null && canWorkout) {
            StartBar(
                modifier = Modifier.align(Alignment.BottomCenter),
                enabled = !busy && !unreadable && !unanswered && stopCheck == null && !allPartsDone && !stoppedToday && !incomplete,
                label = when {
                    unreadable -> "这节课读不出来：点「刷新」重新同步"
                    incomplete -> "这一天的几部分不全：先点「刷新」"
                    stoppedToday -> "今天先停下，剩下的部分不练"
                    allPartsDone -> "今天这几部分都练完了"
                    stopCheck != null -> "今天先不跟练"
                    unanswered -> "先回答上面的练前确认"
                    isParted && (selected.part) > 1 -> "接着练第 ${selected.part} 部分"
                    isParted -> "开始第 1 部分"
                    else -> "开始跟练"
                },
                onClick = { onStartCourse(selected) },
            )
        }
    }
}

@Composable
private fun TodayHeader(activeProfile: CachedProfileEntity?, busy: Boolean, onRefresh: () -> Unit, onOpenSettings: () -> Unit) {
    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text("养夏 · 跟练", fontSize = 15.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Box(Modifier.size(8.dp).background(if (activeProfile != null) YangXiaColors.Accent else YangXiaColors.Muted, CircleShape))
                Text(activeProfile?.code ?: "还没有档案", fontSize = 13.sp, color = YangXiaColors.Ink2)
            }
        }
        OutlinedButton(
            onClick = onRefresh,
            enabled = !busy,
            shape = RoundedCornerShape(14.dp),
            border = BorderStroke(1.dp, YangXiaColors.Line),
            modifier = Modifier.heightIn(min = 44.dp),
        ) { Text(if (busy) "刷新中" else "刷新", fontSize = 14.sp, color = YangXiaColors.Ink) }
        Spacer(Modifier.width(8.dp))
        OutlinedButton(
            onClick = onOpenSettings,
            shape = RoundedCornerShape(14.dp),
            border = BorderStroke(1.dp, YangXiaColors.Line),
            modifier = Modifier.heightIn(min = 44.dp),
        ) { Text("设置", fontSize = 14.sp, color = YangXiaColors.Ink) }
    }
}

@Composable
private fun CourseHead(course: CachedCourseEntity, env: DeliveryEnvelopeDto?, minutes: Int?, trainingTag: Pair<String, Boolean>? = null, totalLabel: Boolean = false) {
    val src = env?.course?.source
    val items = env?.course?.allItems().orEmpty()
    val sets = env?.course?.blocks.orEmpty().filter { it.kind != "circuit" }.flatMap { b -> b.items.map { it.sets ?: 1 } }.distinct()
    val phase = src?.phase?.takeIf { it.isNotBlank() }?.let { if (it.endsWith("期")) it else "${it}期" } ?: "起始期"
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            listOfNotNull("今天", src?.product?.takeIf { it.isNotBlank() }, "${phase}第 ${course.segment} 段").joinToString(" · "),
            fontSize = 13.sp,
            color = YangXiaColors.Ink2,
        )
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                "第 ${course.week} 周 · ${course.day} 日${if (course.half) "（半量）" else ""}",
                fontSize = 30.sp,
                lineHeight = 36.sp,
                fontWeight = FontWeight.Black,
                color = YangXiaColors.Ink,
                modifier = Modifier.align(Alignment.CenterVertically),
            )
            if (trainingTag != null) {
                val (label, solid) = trainingTag
                Text(
                    label,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Bold,
                    color = if (solid) Color.White else YangXiaColors.InhaleInk,
                    modifier = Modifier
                        .align(Alignment.CenterVertically)
                        .testTag("today-training-tag")
                        .background(if (solid) YangXiaColors.Accent else YangXiaColors.InhaleSoft, RoundedCornerShape(50))
                        .padding(horizontal = 10.dp, vertical = 3.dp),
                )
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            if (minutes != null) Text(if (totalLabel) "一共约 $minutes 分钟" else "约 $minutes 分钟", fontSize = 14.sp, color = YangXiaColors.Ink2)
            if (items.isNotEmpty()) Text("${items.size} 个跟练动作", fontSize = 14.sp, color = YangXiaColors.Ink2)
            if (sets.size == 1 && items.isNotEmpty()) Text("每个 ${sets[0]} 组", fontSize = 14.sp, color = YangXiaColors.Ink2)
        }
    }
}

@Composable
private fun ChecksCard(checks: List<PreSessionCheckDto>, answers: Map<Int, Boolean>, onAnswer: (Int, Boolean) -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("today-checks")
            .background(YangXiaColors.WarnSoft, RoundedCornerShape(20.dp))
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text("练之前先确认", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.WarnInk)
        checks.forEachIndexed { i, c ->
            val a = answers[i]
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("${c.ask}？", fontSize = 15.sp, lineHeight = 23.sp, color = YangXiaColors.Ink)
                if (c.kind == "fall") {
                    YesNo(label = c.ask, yes = "有", no = "没有", noFirst = true, value = a, onChange = { onAnswer(i, it) })
                    if (a == true) {
                        Text(
                            c.stop ?: "今天先不跟练：告诉家人，先问医生。",
                            modifier = Modifier.fillMaxWidth().background(YangXiaColors.DangerSoft, RoundedCornerShape(12.dp)).padding(12.dp),
                            fontSize = 14.sp,
                            lineHeight = 22.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = YangXiaColors.Danger,
                        )
                    }
                } else {
                    YesNo(label = c.ask, yes = "是", no = "不是", noFirst = false, value = a, onChange = { onAnswer(i, it) })
                    val rec = when (c.recorded) { true -> "是"; false -> "否"; null -> "没确认（按保守版本）" }
                    val differs = a != null && c.recorded != null && a != c.recorded
                    Text(
                        "档案记的是：$rec。${c.hint ?: "和档案记的不一样时，照成品原文换做法"}",
                        fontSize = 13.sp,
                        lineHeight = 21.sp,
                        fontWeight = if (differs) FontWeight.Bold else FontWeight.Normal,
                        color = YangXiaColors.WarnInk,
                    )
                    if (c.blocks(a)) {
                        Text(
                            c.stop ?: "今天和档案记的不一样，这节课是照档案排的：先在网页上改训练条件、重新发课，再来练",
                            modifier = Modifier.fillMaxWidth().background(YangXiaColors.DangerSoft, RoundedCornerShape(12.dp)).padding(12.dp),
                            fontSize = 14.sp,
                            lineHeight = 22.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = YangXiaColors.Danger,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun YesNo(label: String, yes: String, no: String, noFirst: Boolean, value: Boolean?, onChange: (Boolean) -> Unit) {
    val options = if (noFirst) listOf(false to no, true to yes) else listOf(true to yes, false to no)
    Row(modifier = Modifier.fillMaxWidth().semantics { contentDescription = label }, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        options.forEach { (v, text) ->
            val on = value == v
            Box(
                modifier = Modifier
                    .weight(1f)
                    .height(46.dp)
                    .background(if (on) YangXiaColors.Accent else YangXiaColors.Surface, RoundedCornerShape(14.dp))
                    .then(if (on) Modifier else Modifier.border(1.dp, YangXiaColors.WarnLine, RoundedCornerShape(14.dp)))
                    .semantics { selected = on }
                    .clickable(role = Role.RadioButton) { onChange(v) },
                contentAlignment = Alignment.Center,
            ) {
                Text(text, fontSize = 16.sp, fontWeight = if (on) FontWeight.Bold else FontWeight.Normal, color = if (on) Color.White else YangXiaColors.Ink)
            }
        }
    }
}

private data class MoveRow(val n: Int, val item: CourseItemDto, val spec: String)

private fun moveRows(blocks: List<CourseBlockDto>): List<MoveRow> {
    val all = blocks.flatMap { b -> b.items.map { b to it } }
    return all.mapIndexed { idx, (b, it) ->
        val amount = when {
            it.mode == "timed" -> "${it.duration ?: 0} 秒"
            it.perSide -> "每侧 ${it.reps ?: 0} 次"
            else -> "${it.reps ?: 0} 次"
        }
        val head = if (b.kind == "circuit") "${b.rounds ?: 1} 轮 × $amount" else "${it.sets ?: 1} 组 × $amount"
        val last = idx == all.lastIndex
        val rest = when {
            b.kind == "circuit" -> if (b.items.lastOrNull() === it && (b.restBetweenRounds ?: 0) > 0) "轮间休息 ${b.restBetweenRounds} 秒" else null
            last && (it.sets ?: 1) <= 1 -> null
            it.rest > 0 -> "休息 ${it.rest} 秒"
            else -> null
        }
        MoveRow(idx + 1, it, listOfNotNull(head, rest).joinToString(" · "))
    }
}

/** 节奏小标签：起 = 发力（呼），下 = 还原（吸），停 = 顶点或底部停住。 */
private enum class Beat { IN, OUT, HOLD }

private fun beatsOf(item: CourseItemDto): List<Pair<String, Beat>> {
    if (item.mode == "timed") return listOf("保持 ${item.duration ?: 0} 秒" to Beat.HOLD)
    val tp = item.tempo ?: return emptyList()
    val up = "起 ${tp.up} 秒 · 呼" to Beat.OUT
    val down = "下 ${tp.down} 秒 · 吸" to Beat.IN
    val top = tp.top?.takeIf { it > 0 }?.let { "停 $it 秒" to Beat.HOLD }
    val bottom = tp.bottom?.takeIf { it > 0 }?.let { "停 $it 秒" to Beat.HOLD }
    return if (tp.start == "down") listOfNotNull(down, bottom, up, top) else listOfNotNull(up, top, down, bottom)
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun MovesSection(blocks: List<CourseBlockDto>) {
    val rows = remember(blocks) { moveRows(blocks) }
    val open = remember(blocks) { mutableStateMapOf<Int, Boolean>() }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.Bottom) {
            Text("跟练的动作", fontSize = 18.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink, modifier = Modifier.weight(1f))
            Text("点开看原文和要领", fontSize = 13.sp, color = YangXiaColors.Ink2)
        }
        rows.forEach { r ->
            val expanded = open[r.n] == true
            val hasMore = r.item.quote.isNotEmpty() || !r.item.note.isNullOrBlank()
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(YangXiaColors.Surface, RoundedCornerShape(18.dp))
                    .border(1.dp, YangXiaColors.CardLine, RoundedCornerShape(18.dp))
                    .then(if (hasMore) Modifier.clickable { open[r.n] = !expanded } else Modifier)
                    .padding(horizontal = 14.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Box(
                        modifier = Modifier.size(40.dp).background(YangXiaColors.Surface2, RoundedCornerShape(12.dp)),
                        contentAlignment = Alignment.Center,
                    ) { Text("${r.n}", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink2) }
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(r.item.name.ifBlank { r.item.exercise }, fontSize = 17.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
                        Text(r.spec, fontSize = 14.sp, color = YangXiaColors.Ink2)
                        val beats = beatsOf(r.item)
                        if (beats.isNotEmpty()) {
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                beats.forEach { (label, kind) -> BeatPill(label, kind) }
                            }
                        }
                    }
                    if (hasMore) Text(if (expanded) "收起" else "原文", fontSize = 13.sp, color = YangXiaColors.Muted)
                }
                if (expanded) {
                    Column(
                        modifier = Modifier.fillMaxWidth().background(YangXiaColors.Ground, RoundedCornerShape(12.dp)).padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        r.item.quote.forEach { q -> Text("「$q」", fontSize = 14.sp, lineHeight = 22.sp, color = YangXiaColors.Ink) }
                        r.item.note?.takeIf { it.isNotBlank() }?.let { Text(it, fontSize = 13.sp, lineHeight = 20.sp, color = YangXiaColors.Ink2) }
                    }
                }
            }
        }
    }
}

@Composable
private fun BeatPill(label: String, kind: Beat) {
    val (bg, fg) = when (kind) {
        Beat.IN -> YangXiaColors.InhaleSoft to YangXiaColors.InhaleInk
        Beat.OUT -> YangXiaColors.ExhaleSoft to YangXiaColors.ExhaleInk
        Beat.HOLD -> YangXiaColors.Surface2 to YangXiaColors.Ink2
    }
    Text(
        label,
        modifier = Modifier.background(bg, RoundedCornerShape(999.dp)).padding(horizontal = 8.dp, vertical = 2.dp),
        fontSize = 12.sp,
        color = fg,
    )
}

@Composable
private fun FollowCard(followItems: List<Pair<String, String>>, notes: List<String>) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(YangXiaColors.Surface, RoundedCornerShape(18.dp))
            .border(1.dp, YangXiaColors.CardLine, RoundedCornerShape(18.dp))
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (followItems.isNotEmpty()) {
            Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("照成品做", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
                Text("不在跟练里", fontSize = 13.sp, color = YangXiaColors.Ink2)
            }
            Text(
                followItems.map { it.first }.filter { it.isNotBlank() }.distinct().joinToString(" · "),
                fontSize = 14.sp,
                lineHeight = 24.sp,
                color = YangXiaColors.Ink,
            )
            followItems.map { it.second }.filter { it.isNotBlank() }.distinct().forEach {
                Text(it, fontSize = 13.sp, lineHeight = 20.sp, color = YangXiaColors.Ink2)
            }
        }
        if (notes.isNotEmpty()) {
            if (followItems.isNotEmpty()) Spacer(Modifier.height(2.dp))
            Text("这一次的提醒", fontSize = 15.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
            notes.forEach { Text(it, fontSize = 13.sp, lineHeight = 20.sp, color = YangXiaColors.Ink2) }
        }
    }
}

@Composable
private fun Banner(title: String?, body: String, bg: Color, fg: Color) {
    Column(
        modifier = Modifier.fillMaxWidth().background(bg, RoundedCornerShape(14.dp)).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        if (title != null) Text(title, fontWeight = FontWeight.Bold, color = fg, fontSize = 14.sp)
        Text(body, fontSize = 13.sp, lineHeight = 20.sp, color = fg)
    }
}

@Composable
private fun InfoCard(title: String, body: String) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(YangXiaColors.Surface, RoundedCornerShape(18.dp))
            .border(1.dp, YangXiaColors.CardLine, RoundedCornerShape(18.dp))
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(title, fontWeight = FontWeight.Bold, fontSize = 16.sp, color = YangXiaColors.Ink)
        Text(body, fontSize = 14.sp, lineHeight = 21.sp, color = YangXiaColors.Ink2)
    }
}

@Composable
private fun StartBar(modifier: Modifier, enabled: Boolean, label: String, onClick: () -> Unit) {
    Column(modifier = modifier.fillMaxWidth().testTag("today-startbar").background(YangXiaColors.Ground)) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(YangXiaColors.Line))
        Button(
            onClick = onClick,
            enabled = enabled,
            modifier = Modifier.padding(start = 18.dp, end = 18.dp, top = 12.dp, bottom = 18.dp).fillMaxWidth().height(60.dp),
            shape = RoundedCornerShape(20.dp),
            colors = ButtonDefaults.buttonColors(
                containerColor = YangXiaColors.Accent,
                contentColor = Color.White,
                disabledContainerColor = YangXiaColors.Surface2,
                disabledContentColor = YangXiaColors.Ink2,
            ),
        ) {
            Text(if (enabled) "▶  $label" else label, fontSize = 19.sp, fontWeight = FontWeight.Bold)
        }
    }
}

// ---------------- 阶段 9：培训期标记、拆成几部分 ----------------

/** 一天拆成几部分的归成一组（同一段、同一周、同一天、半量与否），组里按第几部分排；不拆的一节一组。 */
internal fun dayGroups(active: List<CachedCourseEntity>): List<List<CachedCourseEntity>> {
    val out = mutableListOf<MutableList<CachedCourseEntity>>()
    for (c in active) {
        val g = if (c.parts > 1) out.firstOrNull { x -> x.first().let { it.parts > 1 && it.segment == c.segment && it.week == c.week && it.day == c.day && it.half == c.half } } else null
        if (g != null) g.add(c) else out.add(mutableListOf(c))
    }
    return out.map { g -> g.sortedBy { it.part } }
}

/** 阶段 9：本机记的今天练完了哪几部分（课程记录 id）、哪几部分练的时候不舒服（这一天剩下的不练）。 */
data class PartsToday(val done: Set<String> = emptySet(), val stopped: Set<String> = emptySet())

/** 本机记录"课程记录 id|日期"或"课程记录 id|日期|stop"，只取 `today` 这一天的。 */
internal fun partsToday(entries: Set<String>, today: String): PartsToday {
    val todays = entries.map { it.split('|') }.filter { it.getOrNull(1) == today && it[0].isNotBlank() }
    return PartsToday(
        done = todays.map { it[0] }.toSet(),
        stopped = todays.filter { it.getOrNull(2) == "stop" }.map { it[0] }.toSet(),
    )
}

/** 一天拆成几部分的这一组不全（部分号不是 1 到 parts）：有一部分作废了，或者只同步到一部分。 */
internal fun groupIncomplete(g: List<CachedCourseEntity>): Boolean {
    val of = g.firstOrNull()?.parts ?: return false
    return of > 1 && g.map { it.part } != (1..of).toList()
}

private fun partMinutesOf(c: CachedCourseEntity): Int? =
    runCatching { todayJson.decodeFromString(DeliveryEnvelopeDto.serializer(), c.envelopeJson).minutes }.getOrNull() ?: minutesOf(c)

/** 培训期的课标"培训期 · 第 N 遍"（第几遍照服务端给的这一周）；用完次数以后保留提示的周标"保留培训期提示"。第二个值：实心绿。 */
private fun trainingTag(env: DeliveryEnvelopeDto?, c: CachedCourseEntity, p: CachedProfileEntity?): Pair<String, Boolean>? {
    if (env?.course?.coaching?.training != true) return null
    val now = p?.trainingAttempt?.takeIf { p.trainingSegment == c.segment && p.trainingWeek == c.week }
    return when {
        now != null && p.trainingAfterMax -> "保留培训期提示" to false
        now != null -> "培训期 · 第 $now 遍" to true
        c.week == 1 -> "培训期" to true
        else -> "保留培训期提示" to false
    }
}

private fun trainingLine(env: DeliveryEnvelopeDto?, c: CachedCourseEntity, p: CachedProfileEntity?): String? {
    val co = env?.course?.coaching ?: return null
    if (co.training != true) return null
    val b = co.breathing
    val sec = b?.let { (it.inhale + it.exhale) * it.count }
    val now = p?.trainingAttempt?.takeIf { p.trainingSegment == c.segment && p.trainingWeek == c.week }
    return if (c.week > 1 || (now != null && p.trainingAfterMax)) {
        "第 1 周练了${if (now != null) " $now 遍" else "几遍"}还没掌握：这一段的课照样先做呼吸练习，每个动作第一组前先讲要领"
    } else {
        "这一周是培训期：开头先做${if (sec != null) " $sec 秒" else ""}呼吸练习，每个动作第一组前先讲要领，讲完自动开始"
    }
}

@Composable
private fun TrainingLineCard(text: String) {
    Row(
        modifier = Modifier.fillMaxWidth().testTag("today-training-line").background(YangXiaColors.InhaleSoft, RoundedCornerShape(16.dp)).padding(horizontal = 12.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(text, fontSize = 14.sp, lineHeight = 22.sp, color = YangXiaColors.InhaleInk)
    }
}

@Composable
private fun PartsCard(parts: List<CachedCourseEntity>, minutes: List<Int?>, done: Set<String>, nextIdx: Int, stopped: Boolean = false, incomplete: Boolean = false) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag("today-parts")
            .background(YangXiaColors.Surface, RoundedCornerShape(18.dp))
            .border(1.dp, YangXiaColors.CardLine, RoundedCornerShape(18.dp))
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            Text("今天拆成 ${parts.first().parts} 部分", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
            Text(
                "要当天练完",
                fontSize = 12.sp,
                fontWeight = FontWeight.Bold,
                color = YangXiaColors.WarnInk,
                modifier = Modifier.background(YangXiaColors.WarnSoft, RoundedCornerShape(50)).padding(horizontal = 8.dp, vertical = 2.dp),
            )
        }
        if (incomplete) {
            Text(
                "这一天的几部分不全（有一部分作废了，或者还没同步到）：先点「刷新」；还不行，请家人在网页上重新发布这一天。",
                fontSize = 13.sp, lineHeight = 20.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Warn,
                modifier = Modifier.testTag("today-parts-incomplete"),
            )
        }
        if (stopped) {
            Text(
                "练的时候不舒服：今天先停下，剩下的部分不练。下次先不加量，照成品\"疼了怎么办\"处理。",
                fontSize = 13.sp, lineHeight = 20.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Danger,
                modifier = Modifier.testTag("today-parts-stopped"),
            )
        }
        parts.forEachIndexed { i, c ->
            val env = remember(c.envelopeJson) { runCatching { todayJson.decodeFromString(DeliveryEnvelopeDto.serializer(), c.envelopeJson) }.getOrNull() }
            val moves = env?.course?.allItems().orEmpty().joinToString("、") { it.name }
            val isDone = c.courseRecordId in done
            val isNext = i == nextIdx
            val locked = !isDone && !isNext
            val follow = env?.followItems().orEmpty().map { it.first }.filter { it.isNotBlank() }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("today-part-${c.part}")
                    .semantics { contentDescription = "第 ${c.part} 部分：${if (isDone) "今天练完了" else if (isNext) "接下来练这个" else if (stopped) "今天不练" else "练完前一部分再开"}" }
                    .background(if (isNext) Color(0xFFF2F8F4) else if (locked) Color(0xFFF3F1EC) else YangXiaColors.Surface, RoundedCornerShape(14.dp))
                    .then(if (isNext) Modifier.border(1.5.dp, YangXiaColors.Accent, RoundedCornerShape(14.dp)) else Modifier)
                    .padding(10.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    modifier = Modifier.size(30.dp).background(if (isNext) YangXiaColors.Accent else if (isDone) YangXiaColors.AccentSoft else Color(0xFFE4E0D7), RoundedCornerShape(10.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(if (isDone) "✓" else if (locked) "锁" else "${c.part}", fontSize = if (locked) 11.sp else 14.sp, fontWeight = FontWeight.Bold, color = if (isNext) Color.White else if (isDone) YangXiaColors.AccentStrong else YangXiaColors.Muted)
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text("第 ${c.part} 部分${minutes.getOrNull(i)?.let { " · 约 $it 分钟" } ?: ""}", fontSize = 15.sp, fontWeight = FontWeight.Bold, color = if (locked) YangXiaColors.Ink2 else YangXiaColors.Ink)
                    if (moves.isNotBlank()) Text(moves, fontSize = 12.sp, lineHeight = 18.sp, color = YangXiaColors.Ink2)
                    if (follow.isNotEmpty()) Text("练完这一部分照成品做：${follow.joinToString("、")}", fontSize = 12.sp, lineHeight = 18.sp, color = YangXiaColors.Ink2)
                    // 锁住的那一部分：原因单独一行放在动作下面，不和动作名抢一行的宽度（K60 上挤得把"平板"断成两行）
                    if (locked) Text(if (stopped) "今天不练" else if (incomplete) "先刷新" else "练完第 ${c.part - 1} 部分再开", fontSize = 12.sp, lineHeight = 18.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Muted)
                }
                if (!locked) Text(
                    if (isDone) "练完了" else if (i == 0) "先练这个" else "接着练",
                    fontSize = 12.sp,
                    fontWeight = if (isNext) FontWeight.Bold else FontWeight.Normal,
                    color = if (isNext) YangXiaColors.AccentStrong else YangXiaColors.Ink2,
                )
            }
        }
        Text("几部分算一次训练；热身、拉伸每部分都照成品做。", fontSize = 12.sp, lineHeight = 18.sp, color = YangXiaColors.Ink2)
    }
}
