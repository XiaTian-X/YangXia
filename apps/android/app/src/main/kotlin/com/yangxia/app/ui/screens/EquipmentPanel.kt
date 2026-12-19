package com.yangxia.app.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutSessionState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.yangxia.app.day.DayView
import com.yangxia.app.player.PreSessionCheckDto
import com.yangxia.app.storage.DevicePrefsStore
import com.yangxia.app.ui.theme.YangXiaColors
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.launch

private val kinds = linkedMapOf("none" to "没有或不确定", "low" to "低杠", "high" to "高杠", "both" to "两种都有")

/** 本机代号只帮助找器材。选过的地点也不带入任何现场回答。 */
@Composable
internal fun Places(v: DayView, selected: String, onChange: (String) -> Unit) {
    val ctx = LocalContext.current.applicationContext
    val prefs = remember(ctx) { DevicePrefsStore(ctx) }
    val owner = v.cache.owner
    val id = v.profileId
    val places by remember(owner,id) { prefs.places(id,owner) }.collectAsState(emptyMap())
    val scope = rememberCoroutineScope()
    var alias by remember { mutableStateOf("") }
    var edit by remember { mutableStateOf(false) }
    Text("这里有什么杠？按你实际能使用的高度区分。高杠不能代替低杠。")
    for ((name, kind) in places.toSortedMap()) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(onClick = { alias = name; onChange(kind) }, modifier = Modifier.weight(1f)) {
                Text("$name · ${kinds[kind].orEmpty()}")
            }
            TextButton(onClick = {
                if (alias == name) { alias = ""; onChange("none") }
                scope.launch { prefs.savePlace(id,owner,name,null) }
            }) { Text("删除") }
        }
    }
    if (alias.isNotEmpty()) Text("场地代号 · $alias")
    for ((kind, label) in kinds) {
        FilterChip(
            selected = selected == kind,
            onClick = { onChange(kind) },
            shape = RoundedCornerShape(12.dp),
            colors = FilterChipDefaults.filterChipColors(
                containerColor = YangXiaColors.Ground,
                selectedContainerColor = YangXiaColors.AccentSoft,
                selectedLabelColor = YangXiaColors.AccentStrong,
            ),
            border = FilterChipDefaults.filterChipBorder(
                enabled = true,
                selected = selected == kind,
                borderColor = YangXiaColors.Line,
                selectedBorderColor = YangXiaColors.Accent,
                selectedBorderWidth = 1.5.dp,
            ),
            label = { Text(label, modifier = Modifier.padding(vertical = 4.dp)) },
            modifier = Modifier.fillMaxWidth().testTag("bar-$kind"),
        )
    }
    TextButton(onClick = { edit = !edit }) { Text(if (edit) "收起" else "保存或修改常用场地") }
    if (edit) {
        OutlinedTextField(alias, { alias = it; onChange(selected) }, singleLine = true, label = { Text("场地代号") })
        Text("只在本机保存代号和杠型。代号限 1–12 个汉字、字母、数字、短横线或下划线。别填姓名、地址或身体数据。同名会更新。")
        Button(enabled = alias.matches(Regex("[\\p{L}0-9_-]{1,12}")), onClick = {
            val name = alias
            val kind = selected
            scope.launch { prefs.savePlace(id,owner,name,kind); edit = false }
        }) { Text("保存场地") }
    }
}

/** 换场地、离开界面或重新回答时，之前交给异步开练操作的凭据立即失效。 */
internal class FieldChecks {
    var kind by mutableStateOf("none")
    private var accepted by mutableStateOf(emptySet<String>())
    private val revision = AtomicLong()
    fun clear() { revision.incrementAndGet(); accepted = emptySet() }
    fun has(q: String) = q in accepted
    fun answer(q: String, yes: Boolean) {
        revision.incrementAndGet()
        accepted = if (yes) accepted + q else accepted - q
    }
    fun confirmed(questions: List<String>): (() -> List<String>)? {
        if (questions.isEmpty() || !questions.all(::has)) return null
        val token = revision.get()
        return { if (revision.get() == token) questions else emptyList() }
    }
}

@Composable
internal fun FieldQuestions(questions: List<String>, state: FieldChecks, isBar: Boolean, view: DayView? = null) {
    DisposableEffect(state) { onDispose { state.clear() } }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { state.clear() }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(YangXiaColors.Surface)
            .border(1.dp, YangXiaColors.CardLine, RoundedCornerShape(18.dp))
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text("每次按现场情况核对", fontWeight = FontWeight.Bold, fontSize = 16.sp, color = YangXiaColors.Ink)
        if (isBar && view != null) {
            Places(view, state.kind) { state.clear(); state.kind = it }
            if (state.kind !in setOf("low", "both")) {
                Text("这里没有合适的低杠。上方如有符合条件的无杠版本，可改选。没有就先不练，高杠动作仅供查阅。", fontSize = 14.sp, lineHeight = 20.sp, color = YangXiaColors.WarnInk)
                return@Column
            }
        }
        Text("只有能答“是”才点选，再点可取消。有一项不符合或不确定就不用这一版。换地方要重新核对。", fontSize = 13.sp, lineHeight = 20.sp, color = YangXiaColors.Ink2)
        if (!isBar) TextButton(onClick = { state.clear() }, modifier = Modifier.testTag("gear-clear")) {
            Text("换场地，重新核对")
        }
        for ((i, q) in questions.withIndex()) {
            val checked = state.has(q)
            FilterChip(
                selected = checked,
                onClick = { state.answer(q, !state.has(q)) },
                shape = RoundedCornerShape(12.dp),
                colors = FilterChipDefaults.filterChipColors(
                    containerColor = YangXiaColors.Ground,
                    selectedContainerColor = YangXiaColors.AccentSoft,
                    selectedLabelColor = YangXiaColors.AccentStrong,
                ),
                border = FilterChipDefaults.filterChipBorder(
                    enabled = true,
                    selected = checked,
                    borderColor = YangXiaColors.Line,
                    selectedBorderColor = YangXiaColors.Accent,
                    selectedBorderWidth = 1.5.dp,
                ),
                label = {
                    Text(
                        text = (if (checked) "已核对 · " else "") + q,
                        lineHeight = 20.sp,
                        fontWeight = if (checked) FontWeight.Bold else FontWeight.Normal,
                        modifier = Modifier.padding(vertical = 6.dp),
                    )
                },
                modifier = Modifier.fillMaxWidth().testTag("gear-$i"),
            )
        }
    }
}

@Composable
internal fun LevelCards(v: DayView, cards: List<PreSessionCheckDto>) {
    if (cards.isEmpty()) return
    val ctx = LocalContext.current.applicationContext
    val prefs = remember(ctx) { DevicePrefsStore(ctx) }
    val id = v.profileId
    val owner = v.cache.owner
    val seen by remember(owner, id) { prefs.seenLevels(id, owner) }.collectAsState(null)
    val scope = rememberCoroutineScope()
    for (card in cards) {
        val hash = remember(card) { DevicePrefsStore.digest(listOf(card.condition, card.ask, card.hint).joinToString("\u0000")) }
        key(hash) {
            val read = seen?.contains(hash) == true
            var show by remember { mutableStateOf(false) }
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(18.dp))
                    .background(YangXiaColors.Surface)
                    .border(1.dp, YangXiaColors.CardLine, RoundedCornerShape(18.dp))
                    .padding(horizontal = 14.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(card.ask, fontWeight = FontWeight.Bold, fontSize = 15.sp, color = YangXiaColors.Ink)
                if (!read || show) {
                    Text(card.hint.orEmpty(), fontSize = 14.sp, lineHeight = 21.sp, color = YangXiaColors.Ink2)
                    TextButton(onClick = {
                        show = false
                        if (!read) scope.launch { prefs.markLevel(id, owner, hash) }
                    }) { Text(if (read) "收起要领" else "看过了，下次收起") }
                } else TextButton(onClick = { show = true }) { Text("再看要领") }
            }
        }
    }
}

@Composable
internal fun equipmentToggle(st: WorkoutSessionState): () -> Unit {
    val ctx = LocalContext.current
    var open by remember(st.startEventId,st.status) { mutableStateOf(false) }
    val senior = st.course?.age == "a65"
    val needsCheck = st.status == WorkoutPhaseStatus.PAUSED && (st.gear.isNotEmpty() || senior)
    if (open && needsCheck) {
        val fields = remember { FieldChecks() }
        val check = rememberSeniorCheck(st.seniorPolicy)
        fun ready() = (st.gear.isEmpty() || fields.confirmed(st.gear) != null) &&
            (!senior || (st.seniorPolicy != null && check.ready))
        fun cancel() {
            WorkoutPlaybackBus.resumeChecks.cancel()
            open = false
        }
        DisposableEffect(st.startEventId) { onDispose { WorkoutPlaybackBus.resumeChecks.cancel() } }
        LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { cancel() }
        AlertDialog(
            onDismissRequest = { cancel() },
            containerColor = YangXiaColors.Surface,
            title = { Text(if (senior) "继续前重新核对陪护" else "继续前核对器材", fontWeight = FontWeight.Bold, color = YangXiaColors.Ink) },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    SeniorFields(check)
                    if (st.gear.isNotEmpty()) FieldQuestions(st.gear, fields, false)
                }
            },
            confirmButton = {
                Button(enabled = ready(), onClick = {
                    if (ready()) {
                        // 保持弹窗到实际恢复，期间仍可取消或改答。只有这次提交的原选择仍有效才继续。
                        val gear = st.gear
                        val equipment = fields.confirmed(gear)
                        val mode = check.mode
                        val supervision = check.capture()
                        WorkoutPlaybackBus.togglePause(ctx, st.startEventId, mode) {
                            (gear.isEmpty() || equipment?.invoke() == gear) &&
                                (!senior || (mode != null && supervision() == mode))
                        }
                    }
                }) { Text("继续跟练") }
            },
            dismissButton = { TextButton(onClick = { cancel() }) { Text("保持暂停") } },
        )
    }
    val pending = st.specificPending
    if (pending != null) {
        LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { WorkoutPlaybackBus.resumeChecks.cancel() }
        DisposableEffect(st.startEventId, pending) { onDispose { WorkoutPlaybackBus.resumeChecks.cancel() } }
    }
    return {
        if (needsCheck) open = true
        else if (pending != null) WorkoutPlaybackBus.togglePause(ctx, st.startEventId) {
            WorkoutPlaybackBus.state.value.specificPending == pending
        }
        else WorkoutPlaybackBus.togglePause(ctx)
    }
}
