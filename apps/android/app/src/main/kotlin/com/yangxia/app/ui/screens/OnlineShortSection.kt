package com.yangxia.app.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.data.OnlineShortAction
import com.yangxia.app.data.OnlineShortChoice
import com.yangxia.app.data.OnlineShortSetting
import com.yangxia.app.data.ShortNotice
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.theme.YangXiaColors
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

internal fun ShortNotice.shortHint(): String = when (this) {
    ShortNotice.EXPIRED -> "下载版口令已到期。联网后回「今天」点「刷新」重新核对。"
    ShortNotice.REVOKED -> "部分下载版口令已撤回。受影响的课程按可用声音播放。"
    ShortNotice.STOPPED -> "原口令版已停止新用。已开始的课按原许可继续，下次开练改用可用的本机声音。"
    ShortNotice.RETRY -> "口令更新未完成。有效的原版仍可用，联网后回「今天」点「刷新」。"
    ShortNotice.SPACE -> "手机空间不足。请先删除不用的口令下载，再重试。"
    ShortNotice.INVALID -> "这份口令没能通过核对。请重新下载。仍不可用时回「今天」点「刷新」。"
    ShortNotice.CONFLICT -> "口令版本有冲突，暂不使用有问题的版本。请让管理员核对后回「今天」点「刷新」。"
    ShortNotice.SERVER_UPDATE -> "暂时无法核对口令。请确认服务器已更新，再回「今天」点「刷新」。"
}

@Composable
internal fun OnlineShortSection(
    setting: OnlineShortSetting,
    prefs: DevicePrefs,
    busy: Boolean,
    onAction: (OnlineShortChoice, OnlineShortAction) -> Unit,
) {
    val choices = setting.choices.filter { it.timbre == prefs.shortTimbre && (it.latest || it.installed || it.selected) }
    val name = if (prefs.shortTimbre == "male") "男声" else "女声"
    val blocked = setting.blockedRoot || prefs.shortTimbre in setting.blockedBundledTones
    val canRestore = !blocked && !setting.contentStateUnknown
    val undoLabel = if (canRestore) "恢复内置" else "取消选用下载版"
    val enabled = !busy && !prefs.forceOfflineVoice && !setting.contentStateUnknown
    val readyToPlay = enabled && prefs.voiceVol > 0
    if (setting.contentStateUnknown) {
        Text("暂时无法核实口令。请联网后回「今天」点「刷新」。核对前仅保留安全提示和文字。",
            fontSize = 13.sp, color = YangXiaColors.WarnInk)
    }
    if (setting.blockedRoot) Text("本机内置口令已停用，必要提示仍保留。", fontSize = 13.sp,
        color = YangXiaColors.WarnInk)
    for ((tone, label) in listOf("female" to "女声", "male" to "男声")) {
        if (tone in setting.contentBlockedTones || tone in setting.blockedBundledTones) {
            val detail = if (tone in setting.blockedBundledTones)
                "内置文件仍保留，停用的内容不会播放。" else "其他获准的版本仍可使用。"
            val next = if (!setting.contentStateUnknown && !prefs.forceOfflineVoice &&
                setting.choices.any { it.timbre == tone && it.latest && !it.bundled && !it.selected })
                "可在「$label」下另选版本。" else ""
            Text("$label · 指定口令内容已停用。${detail}${next}必要提示仍保留。",
                fontSize = 13.sp, color = YangXiaColors.WarnInk)
        }
        setting.toneNotices[tone]?.let {
            Text("$label · ${it.shortHint()}", fontSize = 13.sp, color = YangXiaColors.WarnInk)
        }
    }
    setting.notice?.takeUnless { it in setting.toneNotices.values }?.let {
        Text(it.shortHint(), fontSize = 13.sp, color = YangXiaColors.WarnInk)
    }
    if (choices.isEmpty()) return
    if (prefs.forceOfflineVoice && choices.any { !it.bundled }) {
        Text("要试听或选用下载版，请先关闭「只用内置短口令」。", fontSize = 13.sp)
    }
    if (choices.any { it.bundled }) Text("$name · 已内置，无需下载", fontSize = 14.sp)
    fun edition(item: OnlineShortChoice) = listOfNotNull(
        "家庭推荐".takeIf { item.recommended },
        "系列 ${item.edition}".takeIf { item.edition.isNotBlank() },
        "第 ${item.sequence} 版",
    ).joinToString(" · ")
    val busyDownloading = setting.choices.any { it.downloading }
    for (item in choices) {
        if (item.bundled && !item.selected && !item.installed) {
            if (item.recommended || choices.size > 1) Text(edition(item), fontSize = 12.sp)
            continue
        }
        val title = when {
            item.bundled -> "已与内置口令相同"
            item.selected && !item.installed -> "$name · 需要重新下载"
            item.selected && !canRestore && (prefs.forceOfflineVoice || setting.contentStateUnknown) ->
                "$name · 已选用，下载版暂不播放"
            item.selected && prefs.forceOfflineVoice -> "$name · 已选用，暂用内置"
            item.selected -> "$name · 下次新开练使用"
            !item.latest -> "$name · 已有更新版本"
            item.upgrade -> "${name}口令有更新"
            else -> "另一个${name}版本"
        }
        val info = if (item.synthetic) "合成声音" else "真人录音"
        Card(colors = CardDefaults.cardColors(containerColor = YangXiaColors.Surface2)) {
            Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(title, fontWeight = FontWeight.Medium, fontSize = 14.sp)
                Text("$info · ${edition(item)} · 仅适用于本档案获准的课程", fontSize = 12.sp)
                if (item.installed && item.sharedVersions > 1)
                    Text("${item.sharedVersions} 个版本共用这份下载。", fontSize = 12.sp)
                if (item.installed || item.bundled) {
                    val until = SimpleDateFormat("MM月dd日 HH:mm", Locale.CHINA).format(Date(item.until))
                    Text("本机已备好。部分课程离线可用至 $until，届时联网刷新。", fontSize = 12.sp)
                    if (!item.bundled) OutlinedButton(
                        onClick = { onAction(item, OnlineShortAction.PREVIEW) }, enabled = readyToPlay,
                        modifier = Modifier.fillMaxWidth().testTag("short-preview"),
                    ) { Text("试听下载版$name") }
                    if (!item.selected && item.latest && !item.bundled) {
                        Button(
                            onClick = { onAction(item, OnlineShortAction.USE) }, enabled = enabled,
                            modifier = Modifier.fillMaxWidth().testTag("short-use"),
                        ) { Text("下次跟练使用") }
                        Text("已经开始的课继续用原来的声音。", fontSize = 12.sp)
                    }
                } else if (item.latest || item.selected) {
                    val size = String.format(Locale.ROOT, "%.1f MB", item.bytes / 1_000_000.0)
                    Button(
                        onClick = { onAction(item, OnlineShortAction.DOWNLOAD) },
                        enabled = readyToPlay && !busyDownloading,
                        modifier = Modifier.fillMaxWidth().testTag("short-download"),
                    ) { Text(if (item.downloading) "正在下载…" else "下载并试听（$size）") }
                    if (!item.selected) Text("试听不切换声音，也不记练习。", fontSize = 12.sp)
                    if (item.upgrade && !item.dismissed) TextButton(
                        onClick = { onAction(item, OnlineShortAction.DISMISS) }, enabled = !busy,
                    ) { Text("这个版本暂不提醒") }
                }
                if (item.selected) {
                    TextButton(
                        onClick = { onAction(item, OnlineShortAction.RESTORE) }, enabled = !busy,
                        modifier = Modifier.heightIn(min = 48.dp).testTag("short-restore"),
                    ) { Text(undoLabel) }
                    if (blocked) {
                        val local = if (setting.blockedRoot) "内置口令" else "内置$name"
                        Text("取消后不会恢复已停用的$local。必要提示仍保留。", fontSize = 12.sp)
                    }
                } else if (item.installed) {
                    if (item.selectedElsewhere)
                        Text("另一个版本已选用这份下载。先在已选版本上点「$undoLabel」，再删除。", fontSize = 12.sp)
                    if (item.frozen)
                        Text("上次跟练还要用这份下载，结束后再删除。", fontSize = 12.sp)
                    if (!item.selectedElsewhere && !item.frozen)
                        DeleteShortDownload(item, busy) { onAction(item, OnlineShortAction.DELETE) }
                }
            }
        }
    }
}

@Composable
private fun DeleteShortDownload(item: OnlineShortChoice, busy: Boolean, remove: () -> Unit) {
    var confirm by remember(item) { mutableStateOf(false) }
    TextButton(
        onClick = { if (item.sharedVersions > 1) confirm = true else remove() },
        enabled = !busy, modifier = Modifier.heightIn(min = 48.dp).testTag("short-delete"),
    ) { Text("删除下载") }
    if (confirm) AlertDialog(
        onDismissRequest = { confirm = false },
        title = { Text("删除共用下载？") },
        text = { Text("这 ${item.sharedVersions} 个版本都会移除本机下载。服务器上的版本和其他档案不受影响。") },
        confirmButton = {
            TextButton(onClick = { confirm = false; remove() }, enabled = !busy) { Text("确认删除") }
        },
        dismissButton = { TextButton(onClick = { confirm = false }) { Text("取消") } },
    )
}
