package com.yangxia.app.ui.screens

import androidx.compose.ui.platform.testTag
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.withFrameNanos
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.player.CourseDto
import com.yangxia.app.day.GripPrompt
import com.yangxia.app.day.lessonName
import com.yangxia.app.day.CHECK_FOLLOW
import com.yangxia.app.day.SeniorPolicy
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.ui.theme.TabularNumTextStyle
import com.yangxia.app.ui.theme.YangXiaColors
import kotlinx.coroutines.CompletableDeferred
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** 整体感受（核心库 Feeling）。 */
private val FEELING_OPTIONS = listOf("轻松", "正好", "吃力")
private val SYMPTOM_OPTIONS = listOf("疼痛", "头晕", "胸闷")
/** 每个动作的感受：成品原话三选一（核心库 FEELS），找级照它核对。 */
val ITEM_FEELS = listOf("做不到下限或后面几下变形", "能做到下限，最后两下有点难", "做到上限还很轻松")

/** 一个动作的补充（核心库 ItemNote）。 */
data class ItemNote(val feel: String? = null, val spare: Int? = null, val reverted: Boolean = false)

/** 每次练完新建，随 ViewModel 跨旋转保留。只在内存中，陪护选择仍须重新核对。 */
class SummaryDraft internal constructor(session: WorkoutSessionState? = null) {
    private val owner = session?.originalOwner
    private val profile = session?.profileId
    private val record = session?.courseRecordId
    private val start = session?.startEventId
    private val snapshot = session?.courseSnapshotHash
    internal var supervision by mutableStateOf(session?.supervision)
    internal fun matches(s: WorkoutSessionState) =
        profile == s.profileId && owner == s.originalOwner && record == s.courseRecordId &&
            start == s.startEventId && snapshot == s.courseSnapshotHash

    internal val feeling = mutableStateOf<String?>(null)
    internal val symptoms = mutableStateListOf<String>().apply { addAll(session?.reportedSymptoms.orEmpty()) }
    internal val notes = mutableStateMapOf<Int, ItemNote>()
    internal val note = mutableStateOf("")
    internal var detailsExpanded by mutableStateOf(false)
    internal var leftTrainingDay by mutableStateOf(false)
    internal var saveFailed by mutableStateOf(false)

    // 当天记录可以同时保存，不能用它的 busy 标志判断本次总结是否已提交。
    internal var submitting by mutableStateOf(false)
    private val supplements = mutableListOf<CompletableDeferred<Boolean>>()
    internal var warning by mutableStateOf<CompletableDeferred<Unit>?>(null)
    internal fun edit(change: () -> Unit) { if (!submitting) change() }

    internal fun supplement() = if (submitting) CompletableDeferred<Boolean>().also { supplements.add(it) } else null

    internal fun submissionFailed() {
        submitting = false
        saveFailed = true
        // 下一次会连同所有新增不适一起保存。
        supplements.clear()
    }

    internal suspend fun awaitSupplements() {
        // 等待时可能继续报告其他不适。每项都要核对本机结果。
        var index = 0
        var missed = false
        while (index < supplements.size) {
            if (!supplements[index++].await()) missed = true
        }
        if (missed) {
            val acknowledgement = CompletableDeferred<Unit>()
            warning = acknowledgement
            acknowledgement.await()
        }
    }
}

/** {"itemIndex": {feel, spare, reverted}}：只写填了的。 */
fun perItemToJson(perItem: Map<Int, ItemNote>): String {
    val obj = buildJsonObject {
        perItem.forEach { (i, n) ->
            if (n.feel == null && n.spare == null && !n.reverted) return@forEach
            put(i.toString(), buildJsonObject {
                n.feel?.let { put("feel", it) }
                n.spare?.let { put("spare", it) }
                if (n.reverted) put("reverted", true)
            })
        }
    }
    return Json.encodeToString(kotlinx.serialization.json.JsonObject.serializer(), obj)
}

@Composable
fun SummaryScreen(
    profileCode: String,
    course: CourseDto,
    /** 照实际播放过的拍子算出的完成组数（只读）。 */
    initialSetsDone: List<Int>,
    busy: Boolean,
    /** 实际跟练的时长（秒：只算播放过的拍子，暂停、按"下一段"跳过的都不算）；0 不显示。 */
    elapsedSec: Double = 0.0,
    /** 能标"当场退回"的动作（itemIndex）；null 表示服务端没给，照旧都显示。 */
    revertible: Set<Int>? = null,
    onSubmit: (symptoms: List<String>, feel: String, note: String, perItem: Map<Int, ItemNote>) -> Unit,
    onDiscard: () -> Unit,
    /** 阶段 9：拆成几部分的课，这是第几部分（不是最后一部分时能"接着练下一部分"）。 */
    nextPartMinutes: Int? = null,
    onSubmitAndContinue: ((symptoms: List<String>, feel: String, note: String, perItem: Map<Int, ItemNote>) -> Unit)? = null,
    /** 点了"结束"、没播完：拆成几部分的这一部分不算练完（不给"接着练"，今天不能再开）。 */
    endedEarly: Boolean = false,
    /** 下一部分开练前有练前确认要答：接着练先回今天页答完再开始。 */
    nextPartAsks: Boolean = false,
    stopReason: String? = null,
    gripText: String? = null,
    gripPrompt: GripPrompt? = null,
    onAdvanceGrip: (GripPrompt) -> Unit = {},
    onCloseGrip: () -> Unit = {},
    onSymptom: ((String) -> Unit)? = null,
    manualSets: androidx.compose.runtime.MutableIntState? = null,
    balancePolicy: SeniorPolicy? = null,
    draft: SummaryDraft = remember(profileCode, course.id) { SummaryDraft() },
    error: String? = null,
    trainingDate: String? = null,
    followItems: List<Pair<String, String>> = emptyList(),
    timeLabel: String? = null,
    followKnown: Boolean = true,
) {
    val part = course.coaching?.part?.takeIf { it.of > 1 }
    val more = part != null && part.n < part.of
    val items = remember(course) { course.allItems() }
    val planned = remember(course) { course.plannedPerItem() }
    val allSets = initialSetsDone == planned.map { it.first }
    val canContinue = more && !endedEarly && trainingDate == null && stopReason == null && allSets
    val gym = course.source.product.contains("健身房")
    var feeling by draft.feeling
    val symptoms = draft.symptoms
    val notes = draft.notes
    var note by draft.note
    val doneSets = items.indices.sumOf { initialSetsDone.getOrElse(it) { 0 } }
    val lesson = remember(course) { course.lessonName() }
    val missingFollow = !followKnown
    val totalSets = planned.sumOf { it.first }
    val editable = !draft.submitting
    val blocked = busy || !editable
    val failure = draft.saveFailed && editable
    val feedback = remember(draft) { BringIntoViewRequester() }
    LaunchedEffect(failure) {
        if (failure) {
            withFrameNanos { }
            feedback.bringIntoView()
        }
    }
    val canDiscard = !blocked && symptoms.isEmpty() && draft.warning == null
    // 切换总结、跨日、开始保存或新增不适时，原来的放弃确认都不再有效。
    var confirmingDiscard by remember(draft, trainingDate, canDiscard) { mutableStateOf(false) }

    if (confirmingDiscard && canDiscard) AlertDialog(
        onDismissRequest = { confirmingDiscard = false },
        title = { Text(if (part == null) "不保存本次练习记录？" else "不保存第 ${part.n} 部分的练习记录？") },
        text = {
            Text(
                (if (trainingDate != null) "原训练日 $trainingDate。" else "") +
                    "开练记录会保留。放弃后，这份练习记录无法恢复或补传。即使只练了一部分，也请返回总结按实际情况保存。",
                modifier = Modifier.verticalScroll(rememberScrollState()),
            )
        },
        dismissButton = { Button(onClick = { confirmingDiscard = false }) { Text("返回总结") } },
        confirmButton = {
            TextButton(onClick = {
                if (confirmingDiscard && !busy && !draft.submitting && symptoms.isEmpty()) {
                    confirmingDiscard = false
                    onDiscard()
                }
            }) { Text("确认不保存", color = YangXiaColors.Danger) }
        },
    )

    draft.warning?.let { ack ->
        AlertDialog(
            onDismissRequest = {},
            text = { Text("练习记录已保存，不用重记。未能确认补报的不适是否都已保存。今天先停练，回原设备的原档案核对。今天漏报的在「今天」补报，往日情况到网页「评估与复盘 → 周复盘与个人进度」核对原周。") },
            confirmButton = { Button(onClick = { ack.complete(Unit) }) { Text("知道了，返回") } },
        )
    }

    SummaryLayout(
        hasError = error != null || failure,
        form = {
            Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
                Text(if (draft.submitting) "正在处理本次记录…" else "本次练习还没保存",
                    color = YangXiaColors.WarnInk, fontSize = 14.sp, modifier = Modifier.testTag("summary-status"))
                val title = when {
                    endedEarly && part == null -> "本次提前结束"
                    part != null && endedEarly -> "第 ${part.n} 部分提前结束了"
                    part != null -> "第 ${part.n}／${part.of} 部分播放结束"
                    course.coaching?.manualAlternate != null || course.coaching?.manualStand != null ||
                        course.coaching?.seniorGuide != null || missingFollow || followItems.isNotEmpty() -> "自动播放结束"
                    else -> "播放结束，请核对本次练习"
                }
                Text(title, fontSize = 28.sp, fontWeight = FontWeight.Black, color = YangXiaColors.Ink, modifier = Modifier.testTag("summary-title"))
                (timeLabel ?: trainingDate?.let { "原训练日 $it" })?.let {
                    Text(it, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink, modifier = Modifier.testTag("summary-time"))
                }
                Text(
                    if (lesson != null) "$profileCode · ${lesson.label}" else
                        "$profileCode · ${course.name}" + if (part != null) " · 一共 ${part.of} 部分" else "",
                    fontSize = 14.sp,
                    color = YangXiaColors.Ink2,
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (elapsedSec >= 1) {
                    val t = elapsedSec.toInt()
                    Stat("%02d:%02d".format(t / 60, t % 60), "用时", Modifier.weight(1f))
                }
                Stat("$doneSets / $totalSets", if (planned.any { it.second == "轮" }) "计入组或轮" else "已计入组数", Modifier.weight(1f))
                Stat("${items.size}", "原定动作", Modifier.weight(1f))
            }

            if (course.coaching?.manualAlternate != null) Text("这里只统计自动跟练部分。肩点手动组数不写进记录，已做过的不用重复。")
            stopReason?.let { Text(it, color = YangXiaColors.Danger) }
            Section("练的时候有没有这些情况", sub = "按实际情况补报。点选后立即停练，不能撤销。") {
                if (adultEmergency(course.age))
                    Text(EMERGENCY_NOTICE, color = YangXiaColors.Danger, modifier = Modifier.testTag("summary-emergency"))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    SYMPTOM_OPTIONS.forEach { s ->
                        val on = s in symptoms
                        Toggle(s, on, danger = true, enabled = !on, modifier = Modifier.weight(1f)) {
                            if (s !in symptoms) { symptoms.add(s); onSymptom?.invoke(s) }
                        }
                    }
                }
                if (symptoms.isNotEmpty()) {
                    Text(
                        (if (trainingDate != null) "请先停练，原课不再继续。" else if (more) "今天先停下，第 ${part.n + 1} 部分不练。" else "") +
                            (if (adultEmergency(course.age)) "下次先不加量，按《安全须知》处理。头晕站不稳请就医。安全后再记录。"
                             else "下次先不加量，照成品\"疼了怎么办\"处理；头晕站不稳、胸闷胸痛，去看医生。"),
                        modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(YangXiaColors.DangerSoft).padding(12.dp),
                        color = Color(0xFF7A2416),
                        fontSize = 14.sp,
                        lineHeight = 21.sp,
                    )
                }
            }

            Section("整体感受 · 必选") {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FEELING_OPTIONS.forEach { f ->
                        Toggle(f, feeling == f, enabled = editable, modifier = Modifier.weight(1f)) { draft.edit { feeling = f } }
                    }
                }
            }

            if (part != null && !endedEarly && trainingDate == null && stopReason == null && symptoms.isEmpty()) {
                Text(when {
                    !allSets -> "本部分有未计入的组或轮，请保存实际记录，回到「今天」核对。"
                    more && onSubmitAndContinue == null -> "暂时无法核对下一部分。请先保存，回到「今天」刷新后核对。"
                    else -> "各部分需当天按顺序练完，合计算一次训练。"
                }, color = YangXiaColors.Ink2)
            }
            if (trainingDate == null && !endedEarly && stopReason == null && symptoms.isEmpty() && followItems.isNotEmpty()) {
                Text("下列项目不计入自动跟练，请对照原安排核对，做过的不用重复。")
                FollowCard(followItems, emptyList(), halfCircuit = course.source.half == true && lesson?.category == "综合")
            }
            if (missingFollow && trainingDate == null && !endedEarly && stopReason == null && symptoms.isEmpty()) {
                Text(if (lesson != null) "$CHECK_FOLLOW，做过的不用重复。" else "未能核实另做项目清单。请按原安排核对，做过的不用重复。", color = YangXiaColors.WarnInk)
            }
            if (course.coaching?.manualStand != null) Text("这里只统计自动跟练部分。坐站起按实际情况复盘，已做过的不用重复。")
            val balance = course.coaching?.seniorGuide?.balance.orEmpty()
            if (balance.isNotEmpty()) {
                when {
                    trainingDate != null -> Text("原训练日已过，不再继续平衡练习。")
                    endedEarly || stopReason != null || symptoms.isNotEmpty() ->
                        Text("已提前结束或有停练情况，不继续平衡练习。请照实保存记录。")
                    balancePolicy == null ->
                        Text("日期、课程或当前限制无法核准，已收起平衡练习。仍可保存本次记录。")
                    else -> {
                        Text("喝了酒的当天不做平衡练习。", color = YangXiaColors.WarnInk)
                        Text("平衡练习只做一次。继续前重新核对陪护和扶法，已做过的不用重复。")
                        val context = LocalContext.current
                        val check = key(draft) {
                            ManualSeniorFields(balancePolicy, draft.supervision, enabled = !blocked) { mode ->
                                val st = WorkoutPlaybackBus.state.value
                                val saved = draft.matches(st) && !draft.submitting && draft.symptoms.isEmpty() &&
                                    WorkoutPlaybackBus.retainSupervision(context, st, mode)
                                if (saved) draft.supervision = mode
                                saved
                            }
                        }
                        if (check != null) {
                            if (check.mode != "family") Text("若有上下台阶，这次跳过。")
                            balance.forEach { Text(it) }
                        }
                    }
                }
            }
            if (trainingDate == null && course.coaching?.manualAlternate?.at == items.size && manualSets != null &&
                !endedEarly && stopReason == null && symptoms.isEmpty()) {
                    val show = manualAlternateAction(course, course.id, !blocked, manualSets, atEnd = true)
                OutlinedButton(onClick = { show?.invoke() }, enabled = show != null,
                    modifier = Modifier.testTag("summary-manual-card")) {
                    Text("最后一项 · 肩点卡（已做 ${manualSets.intValue} 组）")
                }
            }

            if (trainingDate == null && endedEarly && gripText != null && symptoms.isEmpty() && stopReason == null) {
                if (gripPrompt != null) GripCard(gripPrompt, blocked, onAdvanceGrip, onCloseGrip)
                else Text("当前无法确认剩余整组，先停下。仅握力累时可核对成品中全身循环的说明和本次安排，不沿用划船报数。")
            }

            if (!allSets) {
                val incomplete = items.mapIndexedNotNull { i, item ->
                    val count = initialSetsDone.getOrNull(i) ?: 0
                    val (target, unit) = planned[i]
                    if (count < target) "${item.name} $count / $target $unit" else null
                }
                Text("未全部计入 · " + incomplete.joinToString("、"), color = YangXiaColors.WarnInk,
                    modifier = Modifier.testTag("summary-incomplete"))
            }
            OutlinedButton(
                onClick = { draft.detailsExpanded = !draft.detailsExpanded },
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("summary-details"),
            ) {
                Text(if (draft.detailsExpanded) "收起每个动作和备注" else "每个动作和备注 · 选填")
            }
            if (draft.detailsExpanded) Section("每个动作", sub = "做了几组照实际跟练算，不能改。感受选最接近的一句（可以不选），周复盘、找级照它核对") {
                items.forEachIndexed { i, item ->
                    val done = initialSetsDone.getOrElse(i) { 0 }
                    val plan = planned.getOrElse(i) { 1 to "组" }
                    val n = notes[i] ?: ItemNote()
                    Column(
                        modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(YangXiaColors.Surface)
                            .border(1.dp, Color(0xFFE9E4DA), RoundedCornerShape(18.dp)).padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                            Text(item.name, fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink, modifier = Modifier.weight(1f))
                            Text(
                                if (done == 0) "0 / ${plan.first} ${plan.second} · 未计入" else "$done / ${plan.first} ${plan.second}",
                                fontSize = 13.sp,
                                color = if (done == 0) YangXiaColors.Ink2 else YangXiaColors.AccentStrong,
                                style = TabularNumTextStyle,
                                modifier = Modifier.clip(RoundedCornerShape(50)).background(if (done == 0) YangXiaColors.Surface2 else YangXiaColors.AccentSoft).padding(horizontal = 10.dp, vertical = 3.dp),
                            )
                        }
                        if (done > 0) {
                            ITEM_FEELS.forEach { f ->
                                val on = n.feel == f
                                Row(
                                    modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp).clip(RoundedCornerShape(12.dp))
                                        .background(if (on) YangXiaColors.AccentSoft else YangXiaColors.Ground)
                                        .border(1.5.dp, if (on) YangXiaColors.Accent else Color.Transparent, RoundedCornerShape(12.dp))
                                        .clickable(enabled = editable, role = Role.RadioButton) { draft.edit { notes[i] = n.copy(feel = if (on) null else f) } }
                                        .padding(horizontal = 12.dp, vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Box(
                                        modifier = Modifier.size(14.dp).clip(CircleShape)
                                            .border(if (on) 4.dp else 2.dp, if (on) YangXiaColors.Accent else Color(0xFFA5AEA8), CircleShape)
                                            .background(Color.White),
                                    )
                                    Text(f, fontSize = 15.sp, color = YangXiaColors.Ink)
                                }
                            }
                            if (gym) {
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Text("最后一组还能做几下", fontSize = 15.sp, color = YangXiaColors.Ink, modifier = Modifier.weight(1f))
                                    OutlinedButton(
                                        enabled = editable,
                                        onClick = { draft.edit { notes[i] = n.copy(spare = ((n.spare ?: 1) - 1).coerceAtLeast(0)) } },
                                        modifier = Modifier.size(42.dp),
                                        shape = RoundedCornerShape(12.dp),
                                        contentPadding = androidx.compose.foundation.layout.PaddingValues(0.dp),
                                    ) { Text("−", fontSize = 17.sp, fontWeight = FontWeight.Bold) }
                                    Text(
                                        text = n.spare?.toString() ?: "—",
                                        fontSize = 17.sp,
                                        fontWeight = FontWeight.Bold,
                                        color = YangXiaColors.Ink,
                                        textAlign = TextAlign.Center,
                                        style = TabularNumTextStyle,
                                        modifier = Modifier.widthIn(min = 36.dp),
                                    )
                                    OutlinedButton(
                                        enabled = editable,
                                        onClick = { draft.edit { notes[i] = n.copy(spare = ((n.spare ?: -1) + 1).coerceAtMost(30)) } },
                                        modifier = Modifier.size(42.dp),
                                        shape = RoundedCornerShape(12.dp),
                                        contentPadding = androidx.compose.foundation.layout.PaddingValues(0.dp),
                                    ) { Text("+", fontSize = 17.sp, fontWeight = FontWeight.Bold) }
                                }
                            }
                            // 只给在难度阶梯上、现在不是最低一级的动作（服务端按训练单和档案算；旧服务端没给的照旧都显示）
                            if (revertible == null || i in revertible) {
                                Row(
                                    modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp).clickable(enabled = editable, role = Role.Checkbox) {
                                        draft.edit { notes[i] = n.copy(reverted = !n.reverted) }
                                    },
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Checkbox(checked = n.reverted, enabled = editable, onCheckedChange = { draft.edit { notes[i] = n.copy(reverted = it) } })
                                    Text("升了级做不到，当场退回上一级", fontSize = 15.sp, color = Color(0xFF2D3B33))
                                }
                            }
                        }
                    }
                }
            }

            if (draft.detailsExpanded) Section("备注", sub = "不写病名、用药、血压体重数字") {
                OutlinedTextField(value = note, enabled = editable,
                    onValueChange = { draft.edit { if (it.codePointCount(0, it.length) <= 500) note = it } },
                    modifier = Modifier.fillMaxWidth().testTag("summary-note"), minLines = 2)
            }
        },
    ) {
        Column(Modifier.fillMaxWidth().testTag("summary-bottom").background(YangXiaColors.Surface)) {
            Box(Modifier.fillMaxWidth().height(1.dp).background(YangXiaColors.Line))
            Column(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (failure) Text("还没存到这台手机，先别退出。已保留本次填写，请重试保存原记录。",
                    color = YangXiaColors.Danger, modifier = Modifier.testTag("summary-failure")
                        .bringIntoViewRequester(feedback).semantics { liveRegion = LiveRegionMode.Assertive })
                if (error != null && editable) Text(error, color = YangXiaColors.Danger, fontSize = 14.sp)
                if (trainingDate != null) {
                    Text((if (endedEarly) "这次提前结束，" else "") + "原课不再继续。记录仍归原训练日，保存后回到今天页核对新安排。",
                        fontSize = 13.sp, lineHeight = 20.sp, color = YangXiaColors.Ink2,
                        modifier = Modifier.testTag(if (endedEarly) "summary-early" else "summary-previous"))
                } else if (part != null && endedEarly && symptoms.isEmpty()) {
                    Text("本部分已提前结束，今天不再开练。", fontSize = 13.sp, lineHeight = 20.sp, color = YangXiaColors.Ink2, modifier = Modifier.testTag("summary-early"))
                }
                if (canContinue && onSubmitAndContinue != null && symptoms.isEmpty() && !failure) {
                    // 拆成几部分、还有下一部分：接着练（要当天练完）；也可以先存着，今天晚点再练
                    Button(
                        onClick = { if (symptoms.isEmpty()) feeling?.let { onSubmitAndContinue(emptyList(), it, note, notes.toMap()) } },
                        enabled = !blocked && feeling != null,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 58.dp).testTag("summary-continue"),
                        shape = RoundedCornerShape(20.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.Accent),
                    ) {
                        Column(horizontalAlignment = Alignment.CenterHorizontally) {
                            Text(if (blocked) "正在保存…" else if (feeling == null) "先选整体感受" else "保存，核对第 ${part.n + 1} 部分", fontSize = 17.sp, fontWeight = FontWeight.Bold)
                            if (feeling != null && !blocked) Text(listOfNotNull(nextPartMinutes?.let { "约 $it 分钟" }, if (nextPartAsks) "重新自查和热身" else "先核对练前条件").joinToString(" · "), fontSize = 12.sp)
                        }
                    }
                    OutlinedButton(
                        onClick = { feeling?.let { onSubmit(symptoms.toList(), it, note, notes.toMap()) } },
                        enabled = !blocked && feeling != null,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("summary-later"),
                        shape = RoundedCornerShape(14.dp),
                    ) { Text("保存，今天晚点再练", fontSize = 15.sp, color = YangXiaColors.Ink) }
                } else {
                    Button(
                        onClick = { feeling?.let { onSubmit(symptoms.toList(), it, note, notes.toMap()) } },
                        enabled = !blocked && feeling != null,
                        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("summary-save"),
                        shape = RoundedCornerShape(20.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = if (more && symptoms.isNotEmpty()) YangXiaColors.Danger else YangXiaColors.Accent),
                    ) {
                        Text(
                            when {
                                blocked -> "正在保存…"
                                feeling == null -> "先选整体感受"
                                failure -> "重试保存原记录"
                                trainingDate != null -> "补存 ${trainingDate.takeLast(5).replace('-', '/')} 的练习记录"
                                symptoms.isNotEmpty() -> "保存记录，今天停练"
                                endedEarly || !allSets || stopReason != null -> "保存实际记录"
                                else -> "保存本次练习记录"
                            },
                            fontSize = 18.sp,
                            fontWeight = FontWeight.Bold,
                        )
                    }
                }
                Row(horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Text((if (part != null) "每部分各存一条练习记录。" else "") + "离线时先存到手机，联网后自动尝试同步。", fontSize = 12.sp, color = YangXiaColors.Ink2, modifier = Modifier.weight(1f))
                    if (symptoms.isEmpty()) Text("不保存", fontSize = 14.sp, color = YangXiaColors.Danger,
                        modifier = Modifier.clickable(enabled = canDiscard, role = Role.Button) { confirmingDiscard = true }.padding(8.dp))
                }
            }
        }
    }
}

/** 普通窗口先量操作栏，正文只在剩余区域滚动。键盘挤压或大字时改成整页滚动。 */
@Composable
private fun SummaryLayout(hasError: Boolean, form: @Composable () -> Unit, actions: @Composable () -> Unit) {
    val scroll = rememberScrollState()
    BoxWithConstraints(Modifier.fillMaxSize().background(YangXiaColors.Ground)) {
        val wholePage = hasError || maxHeight < 460.dp || maxWidth < 320.dp || LocalDensity.current.fontScale >= 1.4f
        Column(Modifier.fillMaxSize().then(if (wholePage) Modifier.verticalScroll(scroll) else Modifier)) {
            val body = if (wholePage) Modifier else Modifier.weight(1f).verticalScroll(scroll)
            Column(
                modifier = body.fillMaxWidth().padding(horizontal = 18.dp, vertical = 20.dp),
                verticalArrangement = Arrangement.spacedBy(18.dp),
            ) { form() }
            actions()
        }
    }
}

@Composable
private fun Stat(value: String, label: String, modifier: Modifier) {
    Column(
        modifier = modifier.clip(RoundedCornerShape(16.dp)).background(YangXiaColors.Surface).border(1.dp, Color(0xFFE9E4DA), RoundedCornerShape(16.dp)).padding(horizontal = 12.dp, vertical = 10.dp),
    ) {
        Text(value, fontSize = 22.sp, lineHeight = 26.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink, style = TabularNumTextStyle)
        Text(label, fontSize = 12.sp, color = YangXiaColors.Ink2)
    }
}

@Composable
private fun Section(title: String, sub: String? = null, content: @Composable () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Column {
            Text(title, fontSize = 17.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
            if (sub != null) Text(sub, fontSize = 13.sp, color = YangXiaColors.Ink2, lineHeight = 19.sp)
        }
        content()
    }
}

@Composable
private fun Toggle(label: String, on: Boolean, modifier: Modifier = Modifier, danger: Boolean = false, enabled: Boolean = true, onClick: () -> Unit) {
    val bg = when {
        on && danger -> YangXiaColors.Danger
        on -> YangXiaColors.Accent
        else -> YangXiaColors.Surface
    }
    Box(
        modifier = modifier.heightIn(min = 50.dp).clip(RoundedCornerShape(14.dp)).background(bg)
            .border(1.dp, if (on) Color.Transparent else YangXiaColors.Line, RoundedCornerShape(14.dp))
            .semantics { selected = on }
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Text(label, fontSize = 16.sp, fontWeight = if (on) FontWeight.Bold else FontWeight.Normal, color = if (on) Color.White else YangXiaColors.Ink)
    }
}
