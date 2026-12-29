package com.yangxia.app.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.withFrameNanos
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.data.PlaybackPreferences
import com.yangxia.app.ui.PlaybackDraft
import com.yangxia.app.ui.PlaybackEditor
import com.yangxia.app.ui.theme.YangXiaColors

private fun PlaybackPreferences.leadText() = when (lead?.content) {
    null -> "随课程"
    "all" -> "每次都领读"
    "0" -> "不领读"
    else -> "前 ${lead.content} 次"
}

private fun PlaybackPreferences.describe() = listOf(
    "领呼吸${leadText()}",
    when (after) { "quiet" -> "领完后安静"; "pluck" -> "领完后提示音"; else -> "领完后随课程" },
    when (timing) { "on-up" -> "每次开始时计次"; "on-rep" -> "每次做完时计次"; else -> "计次随课程" },
).joinToString(" · ")

private fun PlaybackDraft.summary(): String {
    if (choosingCount) return "请先选择领呼吸次数，或恢复全程领读。"
    if (!canSave) return "修改后可同步到这份档案。"
    if (changes.timing != null && changes.after == null && changes.lead == null) {
        val lead = choice.lead?.content
        val same = when (lead) {
            null -> "领呼吸仍随课程"
            "all" -> "仍为全程领读"
            "0" -> "领呼吸仍为不领读"
            else -> "领呼吸仍为 $lead 次"
        }
        return "只改报数时机，$same。"
    }
    return "本次修改" + listOfNotNull(
        changes.lead?.let { "领呼吸次数" }, changes.after?.let { "领完后的提示" }, changes.timing?.let { "报数时机" },
    ).joinToString("、") + "。"
}

@Composable
internal fun PlaybackCard(code: String, editor: PlaybackEditor, busy: Boolean) {
    val panel by editor.state.collectAsState()
    val enabled = !busy && !panel.busy && !panel.needsRead
    // 保存失败时卡片可能从整张表单收起成一段提示。只在主动保存后定位一次。
    val reply = remember(editor) { BringIntoViewRequester() }
    var revealReply by remember(editor) { mutableStateOf(false) }
    LaunchedEffect(editor, revealReply, panel.busy, panel.message) {
        if (revealReply && !panel.busy) {
            if (panel.message.isNotEmpty()) {
                withFrameNanos { }
                reply.bringIntoView()
            }
            revealReply = false
        }
    }
    val feedback: @Composable () -> Unit = {
        if (panel.message.isNotEmpty()) Text(panel.message, color = YangXiaColors.AccentStrong,
            modifier = Modifier.bringIntoViewRequester(reply).semantics { liveRegion = LiveRegionMode.Polite })
    }
    Card(
        colors = CardDefaults.cardColors(containerColor = YangXiaColors.Surface),
        shape = RoundedCornerShape(18.dp), border = BorderStroke(1.dp, YangXiaColors.CardLine),
    ) {
        Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("「$code」的播报设置", fontWeight = FontWeight.Bold, fontSize = 16.sp, color = YangXiaColors.Ink)
            if (panel.needsRead) {
                feedback()
                if (!panel.busy) OutlinedButton(onClick = editor::reload, enabled = !busy) { Text("重新核对档案设置") }
                return@Column
            }
            val draft = panel.draft ?: return@Column
            val choice = draft.choice
            fun change(value: PlaybackPreferences) = editor.edit(draft, draft.copy(choice = value))
            if (panel.compare) Text("档案当前设置 · ${draft.base.values.describe()}", color = YangXiaColors.Ink2)
            if (!draft.choosingCount) {
                val ordinary = when (val lead = choice.lead) {
                    null -> "按次动作逐次报数，每组前两次用换气提示音。"
                    PlaybackPreferences.ALL -> guidedRepsText()
                    else -> if (lead.content == "0") "按次动作不领呼吸，逐次报数。"
                        else guidedRepsText(lead.content.toInt())
                }
                Text("新版普通课 · $ordinary", fontSize = 13.sp, color = YangXiaColors.Ink2,
                    modifier = Modifier.testTag(if (choice.lead == null) "speech-default" else "speech-choice"))
            }
            Text("新版培训课和保留教学全程领呼吸，不报次数。按秒动作照常倒数，保留必要的换气提示。原版课沿用原口令。",
                fontSize = 13.sp, color = YangXiaColors.Ink2)
            Text("什么时候计次" + if (choice.timing == null) " · 随课程" else "")
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(selected = choice.timing == "on-up", enabled = enabled, onClick = { change(choice.copy(timing = "on-up")) },
                    label = { Text("每次开始时") }, modifier = Modifier.weight(1f))
                FilterChip(selected = choice.timing == "on-rep", enabled = enabled, onClick = { change(choice.copy(timing = "on-rep")) },
                    label = { Text("每次做完时") }, modifier = Modifier.weight(1f))
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                val all = choice.lead == PlaybackPreferences.ALL && !draft.choosingCount
                Column(Modifier.weight(1f)) {
                    Text("全程领呼吸")
                    if (!draft.choosingCount) Text("当前选择 · ${choice.leadText()}", fontSize = 13.sp, color = YangXiaColors.Ink2)
                }
                Switch(checked = all, enabled = enabled, onCheckedChange = { editor.edit(draft, draft.toggleAll(it)) })
            }
            if (draft.choosingCount || choice.lead != PlaybackPreferences.ALL) {
                var open by remember(editor) { mutableStateOf(false) }
                Box {
                    OutlinedButton(onClick = { open = true }, enabled = enabled) {
                        Text(if (draft.choosingCount || choice.lead == null) "选择领呼吸次数" else "更改次数")
                    }
                    DropdownMenu(expanded = open && enabled, onDismissRequest = { open = false }) {
                        for (count in 0..10) DropdownMenuItem(
                            text = { Text(if (count == 0) "不领读" else "前 $count 次") },
                            onClick = { open = false; editor.edit(draft, draft.chooseCount(count)) },
                        )
                    }
                }
            }
            Text("领完后" + if (choice.after == null) " · 随课程" else "")
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(selected = choice.after == "pluck", enabled = enabled, onClick = { change(choice.copy(after = "pluck")) },
                    label = { Text("响提示音") }, modifier = Modifier.weight(1f))
                FilterChip(selected = choice.after == "quiet", enabled = enabled, onClick = { change(choice.copy(after = "quiet")) },
                    label = { Text("安静") }, modifier = Modifier.weight(1f))
            }
            feedback()
            if (draft.canSave || draft.choosingCount || panel.message.isEmpty()) Text(draft.summary(), fontSize = 13.sp, color = YangXiaColors.Ink2,
                modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            if (draft.canSave || draft.choosingCount)
                TextButton(onClick = { editor.edit(draft, PlaybackDraft(draft.base)) }, enabled = enabled) { Text("撤销本次修改") }
            Button(onClick = { revealReply = true; editor.save(draft) }, enabled = enabled && draft.canSave,
                colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.Accent),
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("sync-playback")) {
                Text(when {
                    panel.busy -> "正在核对…"
                    draft.choosingCount -> "请选择次数"
                    !draft.canSave -> "没有待同步的修改"
                    draft.changes.wire.size == 1 -> "同步这项修改"
                    else -> "同步这 ${draft.changes.wire.size} 项修改"
                })
            }
        }
    }
}
