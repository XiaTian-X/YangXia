package com.yangxia.app.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.data.VoiceSetting
import com.yangxia.app.data.VoiceStatus
import com.yangxia.app.ui.theme.TabularNumTextStyle
import com.yangxia.app.ui.theme.YangXiaColors
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.math.roundToInt

@Composable
internal fun SettingsScreen(
    serverUrl: String,
    trust: com.yangxia.app.network.HttpTrustState,
    onReviewHttp: (Boolean) -> Unit,
    profileCode: String?,
    profilePlaybackJson: String?,
    pendingSessionCount: Int,
    allowTailscale: Boolean,
    devicePrefs: DevicePrefs,
    busy: Boolean,
    message: String?,
    error: String?,
    onBack: () -> Unit,
    onToggleTailscale: (Boolean) -> Unit,
    onUpdateDevicePrefs: ((DevicePrefs) -> DevicePrefs) -> Unit,
    onSyncProfilePlayback: (breathLead: JsonElement?, breathAfter: String?, countTiming: String?) -> Unit,
    onTestOfflineVoice: () -> Unit,
    onOpenReminders: () -> Unit,
    placeView: com.yangxia.app.day.DayView? = null,
    onLogout: () -> Unit,
    /** 安全与适配 S1d：这份档案的确认（取不到是 null，不显示）。 */
    consent: com.yangxia.app.consent.ConsentStatusDto? = null,
    changeNotice: @Composable () -> Unit = {},
    onReadConsent: () -> Unit = {},
    onMenuConsent: () -> Unit = {},
    onWithdraw: () -> Unit = {},
    onReconfirm: () -> Unit = {},
    /** 撤回之前还有几条传不上去（null 是没在问）。 */
    withdrawLeft: Int? = null,
    onWithdrawForce: () -> Unit = {},
    onWithdrawCancel: () -> Unit = {},
    totalPending: Int = pendingSessionCount,
    connection: String = "",
    voiceSetting: VoiceSetting? = null,
    onUseRecording: (VoiceSetting, Boolean) -> Unit = { _, _ -> },
) {
    val parsedPb = remember(profilePlaybackJson) {
        profilePlaybackJson?.let { runCatching { Json.parseToJsonElement(it).jsonObject }.getOrNull() }
    }
    var breathAfter by remember(profileCode, profilePlaybackJson) {
        mutableStateOf(parsedPb?.get("breathAfter")?.jsonPrimitive?.content ?: "pluck")
    }
    var countTiming by remember(profileCode, profilePlaybackJson) {
        mutableStateOf(parsedPb?.get("countTiming")?.jsonPrimitive?.content ?: "on-up")
    }
    var breathLeadAll by remember(profileCode, profilePlaybackJson) {
        mutableStateOf(parsedPb?.get("breathLead")?.jsonPrimitive?.content == "all")
    }
    var confirmLogoutOpen by remember { mutableStateOf(false) }
    BackHandler(enabled = withdrawLeft == null && !confirmLogoutOpen, onBack = onBack)

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(YangXiaColors.Ground)
            .verticalScroll(rememberScrollState())
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("跟练与设备设置", fontSize = 20.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
            OutlinedButton(
                onClick = onBack,
                shape = RoundedCornerShape(14.dp),
                border = BorderStroke(1.dp, YangXiaColors.Line),
                modifier = Modifier.heightIn(min = 44.dp),
            ) { Text("返回", color = YangXiaColors.Ink) }
        }

        if (!error.isNullOrBlank()) {
            Card(
                colors = CardDefaults.cardColors(containerColor = YangXiaColors.DangerSoft),
                shape = RoundedCornerShape(14.dp),
                elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
            ) {
                Text(error, modifier = Modifier.padding(12.dp), fontSize = 13.sp, color = YangXiaColors.Danger)
            }
        }
        if (!message.isNullOrBlank()) {
            Card(
                colors = CardDefaults.cardColors(containerColor = YangXiaColors.AccentSoft),
                shape = RoundedCornerShape(14.dp),
                elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
            ) {
                Text(message, modifier = Modifier.padding(12.dp), fontSize = 13.sp, color = YangXiaColors.AccentStrong)
            }
        }

        val sliderColors = SliderDefaults.colors(
            thumbColor = YangXiaColors.Accent,
            activeTrackColor = YangXiaColors.Accent,
            inactiveTrackColor = YangXiaColors.Surface2,
        )

        // 第一层：设备本机偏好（仅存本机）
        Card(
            colors = CardDefaults.cardColors(containerColor = YangXiaColors.Surface),
            shape = RoundedCornerShape(18.dp),
            border = BorderStroke(1.dp, YangXiaColors.CardLine),
            elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
        ) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("本机播放设置（仅留在本机）", fontWeight = FontWeight.Bold, fontSize = 16.sp, color = YangXiaColors.Ink)
                Column {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text("语音音量", fontSize = 13.sp, fontWeight = FontWeight.Medium, color = YangXiaColors.Ink)
                        Text("${devicePrefs.voiceVol}%", fontSize = 13.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Accent, style = TabularNumTextStyle)
                    }
                    Slider(
                        value = devicePrefs.voiceVol.toFloat(),
                        onValueChange = { v -> onUpdateDevicePrefs { it.copy(voiceVol = v.roundToInt()) } },
                        valueRange = 0f..100f,
                        colors = sliderColors,
                    )
                }
                Column {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text("打点提示音音量", fontSize = 13.sp, fontWeight = FontWeight.Medium, color = YangXiaColors.Ink)
                        Text("${devicePrefs.cueVol}%", fontSize = 13.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Accent, style = TabularNumTextStyle)
                    }
                    Slider(
                        value = devicePrefs.cueVol.toFloat(),
                        onValueChange = { v -> onUpdateDevicePrefs { it.copy(cueVol = v.roundToInt()) } },
                        valueRange = 0f..100f,
                        colors = sliderColors,
                    )
                }
                Column {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text("换气提示音音量", fontSize = 13.sp, fontWeight = FontWeight.Medium, color = YangXiaColors.Ink)
                        Text("${devicePrefs.breathVol}%", fontSize = 13.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Accent, style = TabularNumTextStyle)
                    }
                    Slider(
                        value = devicePrefs.breathVol.toFloat(),
                        onValueChange = { v -> onUpdateDevicePrefs { it.copy(breathVol = v.roundToInt()) } },
                        valueRange = 0f..100f,
                        colors = sliderColors,
                    )
                    Text("有安全下限时自动保持 ≥ 15%", fontSize = 12.sp, color = YangXiaColors.Ink2)
                }
                Text("打点音色", fontSize = 13.sp, color = YangXiaColors.Ink2)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("woodblock" to "木鱼/钟", "marimba" to "马林巴", "perc" to "打击").forEach { (id, label) ->
                        FilterChip(
                            selected = devicePrefs.soundStyle == id,
                            onClick = { onUpdateDevicePrefs { it.copy(soundStyle = id) } },
                            label = { Text(label) },
                        )
                    }
                }

                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Text("强制使用内置 27 词元离线语音兜底", fontSize = 13.sp, modifier = Modifier.weight(1f))
                    Switch(
                        checked = devicePrefs.forceOfflineVoice,
                        onCheckedChange = { checked -> onUpdateDevicePrefs { it.copy(forceOfflineVoice = checked) } },
                    )
                }
                voiceSetting?.let { voice ->
                    val today = placeView?.let { view -> view.state.calendar?.takeIf { it.managed }?.on(view.date) }
                        ?.firstOrNull { it.kind == "formal" }
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text("使用自录讲解", fontSize = 14.sp, color = YangXiaColors.Ink)
                            Text(recordingHint(voice, devicePrefs, today?.batchId),
                                fontSize = 12.sp, lineHeight = 18.sp, color = YangXiaColors.Ink2)
                        }
                        Switch(checked = voice.status != VoiceStatus.OFF,
                            modifier = Modifier.testTag("recorded-voice-switch"),
                            onCheckedChange = { onUseRecording(voice, it) })
                    }
                }
                OutlinedButton(onClick = onTestOfflineVoice, modifier = Modifier.fillMaxWidth()) {
                    Text("试听内置离线语音（3-2-1-开始）")
                }

                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Text("关键节拍震动反馈", fontSize = 13.sp)
                    Switch(
                        checked = devicePrefs.vibrate,
                        onCheckedChange = { checked -> onUpdateDevicePrefs { it.copy(vibrate = checked) } },
                    )
                }

                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Text("改用服务端预计算时间轴（QuickJS 回退开关）", fontSize = 13.sp, modifier = Modifier.weight(1f))
                    Switch(
                        checked = devicePrefs.useServerPrecomputed,
                        onCheckedChange = { checked -> onUpdateDevicePrefs { it.copy(useServerPrecomputed = checked) } },
                    )
                }
            }
        }

        // 第二层：档案级播放偏好（双向同步至服务端）
        if (!profileCode.isNullOrBlank()) {
            Card(
                colors = CardDefaults.cardColors(containerColor = YangXiaColors.Surface),
                shape = RoundedCornerShape(18.dp),
                border = BorderStroke(1.dp, YangXiaColors.CardLine),
                elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("档案级播报偏好（同步至服务端 · $profileCode）", fontWeight = FontWeight.Bold, fontSize = 16.sp, color = YangXiaColors.Ink)
                    Text("注：65 岁以上或高血压保守模式下，领完以后仍自动保留换气提示音。", fontSize = 12.sp, color = YangXiaColors.Ink2)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilterChip(selected = breathAfter == "pluck", onClick = { breathAfter = "pluck" }, label = { Text("领完后提示音") })
                        FilterChip(selected = breathAfter == "quiet", onClick = { breathAfter = "quiet" }, label = { Text("领完后安静") })
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilterChip(selected = countTiming == "on-rep", onClick = { countTiming = "on-rep" }, label = { Text("完成时报数") })
                        FilterChip(selected = countTiming == "on-up", onClick = { countTiming = "on-up" }, label = { Text("起身时报数") })
                    }
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        Text("全程语音领呼吸（不限前 3 次）", fontSize = 13.sp)
                        Switch(checked = breathLeadAll, onCheckedChange = { breathLeadAll = it })
                    }
                    Button(
                        onClick = {
                            onSyncProfilePlayback(
                                if (breathLeadAll) JsonPrimitive("all") else JsonPrimitive(3),
                                breathAfter,
                                countTiming,
                            )
                        },
                        enabled = !busy,
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.Accent),
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    ) {
                        Text("同步档案偏好到服务端", fontWeight = FontWeight.Bold)
                    }
                }
            }
        }

        if (consent != null) ConsentSettingsSection(status = consent, pendingCount = pendingSessionCount, busy = busy, onRead = onReadConsent, onWithdraw = onWithdraw, onReconfirm = onReconfirm, onMenu = onMenuConsent)


        changeNotice()

        // 网络与后台保活设置
        Card(
            colors = CardDefaults.cardColors(containerColor = YangXiaColors.Surface),
            shape = RoundedCornerShape(18.dp),
            border = BorderStroke(1.dp, YangXiaColors.CardLine),
            elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
        ) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("连接与提醒", fontWeight = FontWeight.Bold, fontSize = 16.sp, color = YangXiaColors.Ink)
                Text("$connection · 当前档案 ${profileCode ?: "未选择"}")
                Text("断网只能执行本机已知限制。同一天请只用一台设备，换设备或换绑前先联网同步。")
                Text("退出后清除可读缓存，保留待传记录和限制。只有原身份及档案授权仍有效才能补传。")
                Text("当前服务端：$serverUrl", fontSize = 12.sp, color = YangXiaColors.Ink2)
                HttpTrustControls(serverUrl, trust, !busy, onReviewHttp)
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Text("允许 Tailscale (100.64/10) 明文", fontSize = 13.sp)
                    Switch(checked = allowTailscale, onCheckedChange = onToggleTailscale)
                }
                placeView?.let { v ->
                    androidx.compose.runtime.key(v.identity) {
                        var show by remember { mutableStateOf(false) }
                        var kind by remember { mutableStateOf("none") }
                        OutlinedButton({ show = !show }, Modifier.fillMaxWidth()) {
                            Text(if (show) "收起常用场地" else "常用场地与单杠")
                        }
                        if (show) {
                            Text("这里只记场地代号和器材。高杠暂不安排跟练。每次开练仍需现场核对。")
                            Places(v,kind) { kind = it }
                        }
                    }
                }
                OutlinedButton(onClick = onOpenReminders, modifier = Modifier.fillMaxWidth()) {
                    Text("通知、闹钟与省电设置")
                }
                OutlinedButton(
                    enabled = !busy,
                    onClick = {
                        if (totalPending > 0) confirmLogoutOpen = true else onLogout()
                    },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("退出登录 / 解绑设备", color = YangXiaColors.Danger)
                }
            }
        }
    }

    if (withdrawLeft != null) {
        AlertDialog(
            onDismissRequest = onWithdrawCancel,
            title = { Text("「${profileCode.orEmpty()}」还有 $withdrawLeft 条记录传不上去") },
            text = { Text("撤回后服务器不再接收。继续会清掉本机这几条未传记录，无法找回。也可以先联网补传。") },
            confirmButton = { TextButton(onClick = onWithdrawForce) { Text("不要了，照样撤回", color = YangXiaColors.Danger) } },
            dismissButton = { TextButton(onClick = onWithdrawCancel) { Text("先不撤回") } },
        )
    }

    if (confirmLogoutOpen) {
        AlertDialog(
            onDismissRequest = { confirmLogoutOpen = false },
            title = { Text("存在未同步的离线练习记录") },
            text = { Text("当前身份还有 $totalPending 条未上传的记录。退出后保留待传和限制。建议先联网同步，特别是准备换绑或交接时。") },
            confirmButton = {
                TextButton(onClick = {
                    confirmLogoutOpen = false
                    onLogout()
                }) {
                    Text("退出并保留待传", color = YangXiaColors.Danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmLogoutOpen = false }) {
                    Text("取消")
                }
            },
        )
    }
}

internal fun recordingHint(voice: VoiceSetting, prefs: DevicePrefs, todayBatch: String?): String = when {
    voice.status == VoiceStatus.OFF -> "已清除本档案的本机录音。重新开启后会在联网时准备。"
    voice.status == VoiceStatus.RETRY -> {
        val next = when {
            prefs.forceOfflineVoice -> "想听录音，请先关闭上方的强制内置选项。"
            prefs.voiceVol == 0 -> "当前已静音，想听录音请调高语音音量。"
            else -> "可以照常跟练。"
        }
        "录音暂时不可用。${next}联网后回到「今天」点「刷新」重试。"
    }
    prefs.forceOfflineVoice -> "当前只使用内置短词。想听录音，请关闭上方的强制内置选项。"
    prefs.voiceVol == 0 -> "语音已静音，调高上方的语音音量即可。"
    voice.status == VoiceStatus.DEFERRED -> "录音暂未下载。联网后回「今天」点「刷新」。"
    voice.status == VoiceStatus.EXPIRED -> "录音需要联网更新。联网后回「今天」点「刷新」。"
    voice.status == VoiceStatus.NO_SPACE -> "手机空间不足，这次先按原设置跟练。腾出空间后回「今天」点「刷新」。"
    voice.status == VoiceStatus.DOWNLOADING -> "正在准备录音，照常跟练即可。"
    voice.status == VoiceStatus.NO_MATCH || todayBatch != null && todayBatch !in voice.batches ->
        "这节课没有对应的自录讲解，报数和提示音照常。"
    else -> "已保存到本机，有对应讲解时会自动播放。关闭会清除本档案的本机录音。"
}
