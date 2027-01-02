package com.yangxia.app.ui.screens

import com.yangxia.app.data.REVIEW_CONFLICT
import com.yangxia.app.data.SaveResult
import com.yangxia.app.day.EntryAction
import com.yangxia.app.day.RECEIPT_LOCK
import com.yangxia.app.day.sameGroup
import com.yangxia.app.day.historyLabel
import com.yangxia.app.day.lessonName
import com.yangxia.app.day.circuitNotice
import com.yangxia.app.day.displayFollowItems
import com.yangxia.app.day.hasFollowList
import com.yangxia.app.day.CHECK_FOLLOW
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
import androidx.compose.runtime.key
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
import com.yangxia.app.player.tempoSecondsText
import com.yangxia.app.player.DeliveryEnvelopeDto
import com.yangxia.app.player.PreSessionCheckDto
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.PendingSessionEntity
import com.yangxia.app.storage.LocalCollection
import com.yangxia.app.ui.practiceLabel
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
    onOpenSettings: () -> Unit,
    /** 外部链接指到的课：先选中它，练前确认照样要答。 */
    focusCourseId: String? = null,
    /** 安全与适配 S1d：缺确认、本人撤回了的状态（null 是没拦），换了服务商要不要提示重新看。 */
    consentRequired: com.yangxia.app.consent.ConsentStatusDto? = null,
    suggestConsent: Boolean = false,
    onOpenConsent: () -> Unit = {},
    onSuggestLater: () -> Unit = {},
    onOpenSuggested: () -> Unit = {},
    dayActions: DayActions? = null,
    entryAction: EntryAction? = null,
    pendingNotice: String? = null,
    receiptNotice: String? = null,
    firstLook: com.yangxia.app.consent.ConsentLogic.FirstLook? = null,
    localCollection: LocalCollection = LocalCollection.OPEN,
    voiceUpdate: String? = null,
    dismissVoiceUpdate: () -> Unit = {},
) {
    val required = consentRequired?.forRequiredTraining()
    val gate = com.yangxia.app.consent.ConsentLogic.gate(required)
    val withdrawn = consentRequired?.withdrawRequestedAt != null || localCollection == LocalCollection.WITHDRAWN
    val withdrawalPending = localCollection == LocalCollection.WITHDRAWAL_PENDING && !withdrawn
    val held = localCollection != LocalCollection.OPEN || consentRequired.holdsCollection()
    val hasQueue = pendingSessions.isNotEmpty() || pendingNotice != null || (dayActions?.screen?.pendingDayCount ?: 0) > 0
    val knownHealthGap = localCollection == LocalCollection.HEALTH || consentRequired?.items?.any {
        it.scope == "训练" && it.kind == "健康信息" && (it.status == "缺" || it.needsHealthUpdate)
    } == true
    val day = dayActions?.screen?.view?.takeIf { it.profileId == activeProfile?.profileId }
    // 受限回执不会带回课程详情。本机可能仍有旧信封，不能用它补出作废课名或待传详情。
    val canDescribe = !held && gate == com.yangxia.app.consent.TodayGate.OPEN && firstLook == null && activeProfile?.supportedForWorkout == true &&
        day != null && day.cache.blocked == null && day.spec.age == activeProfile.age
    val invalidatedCourses = if (canDescribe)
        courses.filter { it.profileId == activeProfile?.profileId && it.status == "invalidated" } else emptyList()
    val saved = dayActions?.writes?.justSaved?.takeIf { it.receipt == message }
    val pendingReports = day?.pendingReportDates.orEmpty().takeIf { canDescribe }.orEmpty()
    val reportPending = pendingReports.isNotEmpty()
    // 补传不依赖开练资格。风险须知待重读、没有当天题库时也要先给求助入口。
    val transfer = !held && (!canDescribe || day?.state?.cannotStart == true) &&
        (hasQueue || receiptNotice != null || dayActions?.screen?.problem == RECEIPT_LOCK)
    val hidden = saved != null && (!canDescribe || saved.profileId != activeProfile?.profileId ||
        day?.cache?.owner != saved.owner ||
        saved.result == SaveResult.WITHDRAWN)
    // 从网页回来先看到核对结果。只切换滚动位置，保留回答、待写记录和前后台监听。
    val scroll = key(activeProfile?.profileId, day?.cache?.owner, day?.date, day?.state?.calendar?.pendingChange == true,
        activeProfile?.hasConflict, held, transfer) {
        rememberScrollState()
    }

    Box(modifier = Modifier.fillMaxSize().background(YangXiaColors.Ground)) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(scroll)
                .padding(start = 18.dp, end = 18.dp, top = 14.dp, bottom = 18.dp),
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

            if (!withdrawn && activeProfile != null && activeProfile.age != "a06") {
                val stop = canDescribe && (reportPending || day?.state?.symptoms?.any == true ||
                    day?.state?.fallIds?.isNotEmpty() == true)
                when {
                    held && (knownHealthGap || withdrawalPending) && hasQueue -> Banner(null, transferEmergency(activeProfile.age, paused = true),
                        YangXiaColors.DangerSoft, YangXiaColors.Danger)
                    stop || !held && activeProfile.hasConflict && !transfer -> Banner("请先停练", emergencyNotice(activeProfile.age),
                        YangXiaColors.DangerSoft, YangXiaColors.Danger)
                    transfer -> Banner(null, transferEmergency(activeProfile.age), YangXiaColors.DangerSoft, YangXiaColors.Danger)
                }
            }
            if (!held && clockSkewAlert != null) {
                Banner(
                    title = "手机的时间比服务器快，先停了同步",
                    body = clockSkewAlert.lastErrorMessage ?: "把手机时间调准，再点\"立即同步\"。",
                    bg = YangXiaColors.DangerSoft, fg = YangXiaColors.Danger,
                )
            }
            if (reportPending) {
                val date = pendingReports.first()
                Banner(
                    title = if (pendingReports.size == 1) "$date 的不适记录还在本机"
                        else "$date 等 ${pendingReports.size} 天的不适记录还在本机",
                    body = "尚未核实服务器收件。安全后请用这台手机联网同步，不用重记或重练。",
                    bg = YangXiaColors.WarnSoft, fg = YangXiaColors.WarnInk,
                )
                if (clockSkewAlert == null) OutlinedButton(
                    onClick = onSyncPending, enabled = !busy, modifier = Modifier.testTag("pending-report-sync"),
                ) { Text("同步本机记录") }
            }
            if (!held && activeProfile?.hasConflict == true) {
                // 旧缓存、扫码绑定、待核授权或离线时不给原周详情，也不把本机待核误报成已收件。
                val calendar = day?.state?.calendar
                val details = canDescribe && !isMobileBound && !reportPending && dayActions?.offline == false &&
                    (calendar?.pilot != true || calendar.canManage) && entryAction == null && error == null
                Banner(
                    title = "请先核对记录和进度",
                    body = activeProfile.conflictMessage?.takeIf { details } ?: REVIEW_CONFLICT,
                    bg = YangXiaColors.WarnSoft, fg = YangXiaColors.WarnInk,
                )
            }
            if (!error.isNullOrBlank()) Banner(title = null, body = error, bg = YangXiaColors.DangerSoft, fg = YangXiaColors.Danger)
            if (hidden) {
                Banner(title = null, body = if (saved?.result == SaveResult.WITHDRAWN)
                    "已撤回同意，练习记录留在本机。请回原档案核对授权。"
                else "练习记录已按原身份保存。请在原档案核对授权和同步状态，不用重记。",
                    bg = YangXiaColors.WarnSoft, fg = YangXiaColors.WarnInk)
            } else if (!message.isNullOrBlank()) {
                Banner(title = null, body = message, bg = YangXiaColors.AccentSoft, fg = YangXiaColors.AccentStrong)
                saved?.noticeOn(day?.date)?.let {
                    Banner(title = null, body = it, bg = YangXiaColors.WarnSoft, fg = YangXiaColors.WarnInk)
                }
            }

            if (receiptNotice != null && !held && activeProfile != null) {
                Banner("原记录收件结果", receiptNotice + "\n收件不会解除停练限制，也不表示今天已取到课。",
                    YangXiaColors.Surface, YangXiaColors.Ink)
            }
            if (held && hasQueue && !withdrawalPending && (knownHealthGap || withdrawn)) {
                val reason = if (withdrawn) "已撤回，暂停收记录。" else "健康信息待核对，暂停收记录。"
                Banner(null, reason + "原记录留在本机，不要卸载、清数据或换账号重记。",
                    YangXiaColors.WarnSoft, YangXiaColors.WarnInk)
            }
            if (!held && activeProfile != null && pendingNotice != null && !canDescribe) {
                Banner(null, pendingNotice, YangXiaColors.WarnSoft, YangXiaColors.WarnInk)
                if (clockSkewAlert == null && pendingSessions.isEmpty() &&
                    (consentRequired != null || firstLook != null || (dayActions?.screen?.pendingDayCount ?: 0) == 0)) {
                    OutlinedButton(onClick = onSyncPending, enabled = !busy) { Text("联网后核对") }
                }
            }
            if (!held && pendingSessions.isNotEmpty()) {
                PendingPracticeCard(
                    pendingSessions, courses,
                    day?.cache?.takeIf { cache ->
                        canDescribe &&
                            pendingSessions.all { it.profileId == cache.profileId && it.owner == cache.owner }
                    }?.timezone,
                    busy, onSyncPending,
                )
            }

            if (!held && suggestConsent && gate == com.yangxia.app.consent.TodayGate.OPEN) ConsentSuggestCard(busy = busy, onOpen = onOpenSuggested, onLater = onSuggestLater)

            when {
                activeProfile?.age == "a06" -> InfoCard(
                    title = "6–12 岁家长版没有手机跟练",
                    body = emergencyNotice("a06") + "请登记监护人在手机网页「档案」选择代号，核对「训练安全须知」。到「排课」打开家长版，更新交接卡和纸页。",
                )
                withdrawalPending -> InfoCard("撤回结果待核对",
                    "本机已暂停跟练和补传，待传原件仍保留。请联网点右上角「刷新」核对，不会自动再次撤回。若服务端未撤回，仍要办理请到「设置 → 不想用了」。")
                localCollection == LocalCollection.WITHDRAWN && required?.withdrawRequestedAt == null ->
                    InfoCard("已撤回同意", "请联网点右上角「刷新」，核对原档案的确认状态。")
                localCollection == LocalCollection.HEALTH && !consentRequired.holdsCollection() ->
                    InfoCard("先核对健康信息", "请联网点右上角「刷新」，只办仍缺的确认。办好后回「今天」同步。")
                gate != com.yangxia.app.consent.TodayGate.OPEN && required != null -> ConsentGateCard(
                    gate = gate, status = required, profileCode = activeProfile?.code.orEmpty(), busy = busy, onOpen = onOpenConsent, onRefresh = onRefresh,
                )
                held && activeProfile != null -> InfoCard("正在核对收件状态", "暂时无法核实时，请联网点右上角「刷新」。")
                firstLook != null -> {
                    Banner("这台手机还没读过本版须知", if (firstLook.record) "以前的确认仍在。请本人看完，阅读和确认会记在这份档案中。"
                        else "以前的确认仍在。请本人读一遍，本次已读只记在这台手机上。",
                        YangXiaColors.Surface, YangXiaColors.Ink)
                    Action(if (firstLook.record) "去看、确认" else "阅读本版安全须知", !busy, "first-look", onOpenConsent)
                }
                activeProfile != null && !activeProfile.supportedForWorkout -> InfoCard(
                    title = "暂时无法跟练", body = "请联网刷新。仍无法取课时，请有管理权限的人到同一站点「排课」核对。")
                dayActions != null && activeProfile != null -> DayPanel(
                    dayActions, activeProfile, courses, focusCourseId, busy,
                    when {
                        dayActions.offline || entryAction == null -> null
                        isMobileBound -> EntryAction.REVIEW_ON_WEB
                        else -> entryAction
                    },
                    saved = saved,
                )
                else -> InfoCard("还不能开练", "请先选择档案并联网刷新")
            }

            if (canDescribe && voiceUpdate != null && !reportPending && day?.state?.cannotStart == false) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(voiceUpdate, modifier = Modifier.weight(1f), color = YangXiaColors.Ink2)
                    androidx.compose.material3.TextButton(onClick = onOpenSettings, enabled = !busy) { Text("查看") }
                    androidx.compose.material3.TextButton(onClick = dismissVoiceUpdate, enabled = !busy) { Text("暂不提醒") }
                }
            }

            // 服务端作废了的课：锁住、写原因
            if (invalidatedCourses.isNotEmpty()) {
                Text("作废了的课（不能再练）", fontSize = 14.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink2)
                invalidatedCourses.forEach { ic ->
                    Banner(
                        title = remember(ic) { "${ic.historyLabel()} · 第 ${ic.week} 周" },
                        body = "作废原因：${ic.invalidatedReason ?: "档案进度或模板改过了，用新发的课"}",
                        bg = YangXiaColors.WarnSoft, fg = YangXiaColors.Warn,
                    )
                }
            }
        }

    }
}

@Composable
internal fun PendingPracticeCard(
    sessions: List<PendingSessionEntity>,
    courses: List<CachedCourseEntity>,
    timezone: String?,
    busy: Boolean,
    onSync: () -> Unit,
) {
    if (sessions.isEmpty()) return
    var showAll by remember(sessions.first().owner, sessions.first().profileId) { mutableStateOf(false) }
    Column(
        modifier = Modifier.fillMaxWidth().background(YangXiaColors.InhaleSoft, RoundedCornerShape(14.dp))
            .padding(horizontal = 14.dp, vertical = 10.dp).testTag("practice-pending"),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("${sessions.size} 条练习已存本机，待同步", fontSize = 15.sp, color = YangXiaColors.InhaleInk,
                fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            OutlinedButton(onClick = onSync, enabled = !busy) { Text("立即同步", fontSize = 14.sp) }
        }
        if (timezone == null) {
            Text("原记录在这台手机上。联网后用原账号或配对身份核对，勿卸载、清数据或重记。", color = YangXiaColors.InhaleInk)
        } else {
            Text("开练时间按当前档案时区显示。请用这台手机同步，不用重记。", fontSize = 13.sp, color = YangXiaColors.InhaleInk)
            (if (showAll) sessions else sessions.take(2)).forEach { session ->
                Text(remember(session, timezone, courses) { session.practiceLabel(timezone, courses) },
                    fontSize = 14.sp, color = YangXiaColors.InhaleInk)
            }
            if (sessions.size > 2) OutlinedButton(onClick = { showAll = !showAll }) {
                Text(if (showAll) "收起记录" else "查看全部 ${sessions.size} 条")
            }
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
internal fun CourseHead(course: CachedCourseEntity, env: DeliveryEnvelopeDto?, minutes: Int?, trainingTag: Pair<String, Boolean>? = null, totalLabel: Boolean = false) {
    val src = env?.course?.source
    val lesson = remember(course, env) { course.lessonName(env) }
    val items = env?.course?.allItems().orEmpty()
    val sets = env?.course?.blocks.orEmpty().filter { it.kind != "circuit" }.flatMap { b -> b.items.map { it.sets ?: 1 } }.distinct()
    val phase = src?.phase?.takeIf { it.isNotBlank() }?.let { if (it.endsWith("期")) it else "${it}期" } ?: "起始期"
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            listOfNotNull("今天", src?.product?.takeIf { it.isNotBlank() }, "${phase}第 ${course.segment} 段",
                if (lesson != null) "第 ${course.week} 周" else null).joinToString(" · "),
            fontSize = 13.sp,
            color = YangXiaColors.Ink2,
        )
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                lesson?.title ?: if (env?.course?.edited == true) env.course.name
                    else "第 ${course.week} 周 · ${course.day} 日${if (course.half) "（半量）" else ""}",
                fontSize = 30.sp,
                lineHeight = 36.sp,
                fontWeight = FontWeight.Black,
                color = YangXiaColors.Ink,
                modifier = Modifier.align(Alignment.CenterVertically).testTag("today-lesson-title"),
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
        if (lesson != null) {
            Text(lesson.details(teacher = if (trainingTag == null) lesson.training else null),
                color = YangXiaColors.AccentStrong, fontWeight = FontWeight.Bold,
                modifier = Modifier.testTag("today-lesson-details"))
            if (env != null) {
                val notice = remember(course, env) {
                    if (!course.hasFollowList()) CHECK_FOLLOW else env.circuitNotice(row = course)
                }
                if (notice != null) Text(notice, color = YangXiaColors.WarnInk, fontWeight = FontWeight.Bold)
            }
        }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            if (lesson != null) Text("自动跟练", fontSize = 14.sp, color = YangXiaColors.Ink2)
            if (minutes != null) Text(if (totalLabel) "一共约 $minutes 分钟" else "约 $minutes 分钟", fontSize = 14.sp, color = YangXiaColors.Ink2)
            else if (lesson != null) Text("时长待核对", fontSize = 14.sp, color = YangXiaColors.Ink2)
            if (items.isNotEmpty()) Text("${items.size} 个跟练动作", fontSize = 14.sp, color = YangXiaColors.Ink2)
            if (sets.size == 1 && items.isNotEmpty()) Text("每个 ${sets[0]} 组", fontSize = 14.sp, color = YangXiaColors.Ink2)
        }
    }
}

@Composable
internal fun ChecksCard(checks: List<PreSessionCheckDto>, answers: Map<Int, Boolean>, onAnswer: (Int, Boolean) -> Unit) {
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
                    val differs = a != null && c.recorded != null && a != c.recorded
                    Text(
                        c.conditionHint(),
                        fontSize = 13.sp,
                        lineHeight = 21.sp,
                        fontWeight = if (differs) FontWeight.Bold else FontWeight.Normal,
                        color = YangXiaColors.WarnInk,
                    )
                    if (c.blocks(a)) {
                        Text(
                            c.stop ?: if (c.requiresYes) "这项条件还没确认，先不开练。"
                            else "今天的条件和档案不一致。请先到网页「家庭与档案」更新训练条件，再到「排课中心」重新发课，回手机刷新。",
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
            it.mode == "alternating" -> {
                val first = if (it.alternate?.first == "leftLeg") "左腿配右手" else "右腿配左手"
                "每侧 ${it.reps} 次，共 ${2 * (it.reps ?: 0)} 次。先$first，每次换边。语音报总数，不念左右。"
            }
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
    if (item.mode == "alternating") return listOf("伸 ${tp.up.tempoSecondsText()} · 呼" to Beat.OUT, "收 ${tp.down.tempoSecondsText()} · 吸" to Beat.IN)
    val up = "起 ${tp.up.tempoSecondsText()} · 呼" to Beat.OUT
    val down = "下 ${tp.down.tempoSecondsText()} · 吸" to Beat.IN
    val top = tp.top?.takeIf { it > 0 }?.let { "停 ${it.tempoSecondsText()}" to Beat.HOLD }
    val bottom = tp.bottom?.takeIf { it > 0 }?.let { "停 ${it.tempoSecondsText()}" to Beat.HOLD }
    return tp.ordered(up, top, down, bottom)
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun MovesSection(blocks: List<CourseBlockDto>) {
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
internal fun FollowCard(followItems: List<Pair<String, String>>, notes: List<String>, halfCircuit: Boolean = false) {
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
                Text(if (halfCircuit) "本次半量限制" else "照成品做", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
                Text("不在跟练里", fontSize = 13.sp, color = YangXiaColors.Ink2)
            }
            followItems.forEach { (name, reason) ->
                Text(name, fontSize = 14.sp, lineHeight = 24.sp, color = YangXiaColors.Ink)
                if (reason.isNotBlank()) Text(reason, fontSize = 13.sp, lineHeight = 20.sp, color = YangXiaColors.Ink2)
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

/** 一天拆成几部分的归成一组（同档案、同一次发布、同版本），组里按第几部分排；不拆的一节一组。 */
internal fun dayGroups(active: List<CachedCourseEntity>): List<List<CachedCourseEntity>> {
    val out = mutableListOf<MutableList<CachedCourseEntity>>()
    for (c in active) {
        val g = if (c.parts > 1) out.firstOrNull { x -> x.first().let { it.parts > 1 && it.sameGroup(c) } } else null
        if (g != null) g.add(c) else out.add(mutableListOf(c))
    }
    return out.map { g -> g.sortedBy { it.part } }
}

/** 一天拆成几部分的这一组不全（部分号不是 1 到 parts）：有一部分作废了，或者只同步到一部分。 */
internal fun groupIncomplete(g: List<CachedCourseEntity>): Boolean {
    val of = g.firstOrNull()?.parts ?: return false
    return of > 1 && g.map { it.part } != (1..of).toList()
}

internal fun partMinutesOf(c: CachedCourseEntity): Int? =
    runCatching { todayJson.decodeFromString(DeliveryEnvelopeDto.serializer(), c.envelopeJson).minutes }.getOrNull() ?: minutesOf(c)

/** 培训期的课标"培训期 · 第 N 遍"（第几遍照服务端给的这一周）；用完次数以后保留提示的周标"保留培训期提示"。第二个值：实心绿。 */
internal fun trainingTag(env: DeliveryEnvelopeDto?, c: CachedCourseEntity, p: CachedProfileEntity?): Pair<String, Boolean>? {
    if (env?.course?.coaching?.training != true) return null
    val now = p?.trainingAttempt?.takeIf { p.trainingSegment == c.segment && p.trainingWeek == c.week }
    return when {
        now != null && p.trainingAfterMax -> "保留培训期提示" to false
        now != null -> "培训期 · 第 $now 遍" to true
        c.week == 1 -> "培训期" to true
        else -> "保留培训期提示" to false
    }
}

internal fun trainingLine(env: DeliveryEnvelopeDto?, c: CachedCourseEntity, p: CachedProfileEntity?): String? {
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
internal fun TrainingLineCard(text: String) {
    Row(
        modifier = Modifier.fillMaxWidth().testTag("today-training-line").background(YangXiaColors.InhaleSoft, RoundedCornerShape(16.dp)).padding(horizontal = 12.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(text, fontSize = 14.sp, lineHeight = 22.sp, color = YangXiaColors.InhaleInk)
    }
}

@Composable
internal fun PartsCard(parts: List<CachedCourseEntity>, minutes: List<Int?>, done: Set<String>, nextIdx: Int, stopped: Boolean = false, incomplete: Boolean = false) {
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
                INCOMPLETE_PARTS,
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
            val follow = env?.displayFollowItems(row = c).orEmpty().map { listOf(it.first, it.second).filter(String::isNotBlank).joinToString(" · ") }.filter { it.isNotBlank() }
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
                    Text("第 ${c.part} 部分${minutes.getOrNull(i)?.let { " · 自动跟练约 $it 分钟" } ?: ""}", fontSize = 15.sp, fontWeight = FontWeight.Bold, color = if (locked) YangXiaColors.Ink2 else YangXiaColors.Ink)
                    if (moves.isNotBlank()) Text(moves, fontSize = 12.sp, lineHeight = 18.sp, color = YangXiaColors.Ink2)
                    if (follow.isNotEmpty()) Text("照成品做：${follow.joinToString("、")}", fontSize = 12.sp, lineHeight = 18.sp, color = YangXiaColors.Ink2)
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
        Text("各部分合计算一次训练。每部分都要按原文热身、拉伸。", fontSize = 12.sp, lineHeight = 18.sp, color = YangXiaColors.Ink2)
    }
}
