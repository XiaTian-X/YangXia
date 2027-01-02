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
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.audio.hasDualShortVoices
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.data.OnlineShortAction
import com.yangxia.app.data.OnlineShortChoice
import com.yangxia.app.data.OnlineShortSetting
import com.yangxia.app.data.VoiceSetting
import com.yangxia.app.data.VoiceStatus
import com.yangxia.app.ui.theme.TabularNumTextStyle
import com.yangxia.app.ui.theme.YangXiaColors
import com.yangxia.app.ui.PlaybackEditor
import com.yangxia.app.ui.SettingsConsentRead
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.math.roundToInt

private enum class ShortVoiceAssets { CHECKING, SINGLE, DUAL, UNAVAILABLE }

@Composable
internal fun SettingsScreen(
    serverUrl: String,
    trust: com.yangxia.app.network.HttpTrustState,
    onReviewHttp: (Boolean) -> Unit,
    profileCode: String?,
    playbackEditor: PlaybackEditor?,
    sampleError: String?,
    pendingSessionCount: Int,
    allowTailscale: Boolean,
    devicePrefs: DevicePrefs,
    busy: Boolean,
    message: String?,
    error: String?,
    onBack: () -> Unit,
    onToggleTailscale: (Boolean) -> Unit,
    onUpdateDevicePrefs: ((DevicePrefs) -> DevicePrefs) -> Unit,
    onStopSample: () -> Unit,
    onTestOfflineVoice: () -> Unit,
    onOpenReminders: () -> Unit,
    placeView: com.yangxia.app.day.DayView? = null,
    onLogout: () -> Unit,
    /** 只有本档已核实的状态才能显示办理入口。 */
    consent: com.yangxia.app.consent.ConsentStatusDto? = null,
    consentRead: SettingsConsentRead? = null,
    onRetryConsent: () -> Unit = {},
    changeNotice: @Composable () -> Unit = {},
    onReadConsent: () -> Unit = {},
    onMenuConsent: () -> Unit = {},
    assistantUpdate: com.yangxia.app.consent.ConsentStatusDto? = null,
    onOpenSuggested: (() -> Unit)? = null,
    onWithdraw: () -> Unit = {},
    onReconfirm: () -> Unit = {},
    /** 撤回之前还有几条传不上去（null 是没在问）。 */
    withdrawLeft: Int? = null,
    withdrawalPending: Boolean = false,
    onWithdrawForce: () -> Unit = {},
    onWithdrawCancel: () -> Unit = {},
    totalPending: Int = pendingSessionCount,
    connection: String = "",
    voiceSetting: VoiceSetting? = null,
    onUseRecording: (VoiceSetting, Boolean) -> Unit = { _, _ -> },
    onlineShort: OnlineShortSetting? = null,
    onOnlineShort: (OnlineShortChoice, OnlineShortAction) -> Unit = { _, _ -> },
) {
    val app = LocalContext.current.applicationContext
    val shortVoices by produceState(ShortVoiceAssets.CHECKING, app) {
        value = withContext(Dispatchers.IO) {
            try {
                when {
                    hasDualShortVoices(app) -> ShortVoiceAssets.DUAL
                    app.assets.list("audio").orEmpty().any { it == "male" || it == "female" } -> ShortVoiceAssets.UNAVAILABLE
                    else -> ShortVoiceAssets.SINGLE
                }
            } catch (_: java.io.IOException) {
                ShortVoiceAssets.UNAVAILABLE
            }
        }
    }
    var advancedOpen by remember { mutableStateOf(false) }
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

        if (withdrawalPending) {
            Text("撤回结果待核对。请回「今天」联网点「刷新」，待传记录仍在本机。")
        } else if (consent == null && consentRead != null) {
            if (consentRead.failed) {
                Card(colors = CardDefaults.cardColors(containerColor = YangXiaColors.WarnSoft)) {
                    Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("没能加载确认与撤回设置", fontSize = 17.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.WarnInk)
                        Text("联网后再试。这里只核对状态，不会提交确认或撤回。", color = YangXiaColors.WarnInk)
                        OutlinedButton(onClick = onRetryConsent, enabled = !busy,
                            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("重新加载确认状态") }
                    }
                }
            } else Text("正在加载确认状态…", color = YangXiaColors.Ink)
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
                        onValueChange = { v ->
                            val volume = v.roundToInt()
                            if (volume == 0) onStopSample()
                            onUpdateDevicePrefs { it.copy(voiceVol = volume) }
                        },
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
                    Column(Modifier.weight(1f)) {
                        Text("只用内置短口令", fontSize = 14.sp, color = YangXiaColors.Ink)
                        Text("开启后不使用下载的口令，也不朗读长讲解或播放自录讲解。", fontSize = 12.sp, color = YangXiaColors.Ink2)
                    }
                    Switch(
                        modifier = Modifier.testTag("builtin-only-switch"),
                        checked = devicePrefs.forceOfflineVoice,
                        onCheckedChange = { checked ->
                            onStopSample()
                            onUpdateDevicePrefs { it.copy(forceOfflineVoice = checked) }
                        },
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
                val blockedSample = onlineShort?.contentStateUnknown == true || onlineShort?.blockedRoot == true ||
                    onlineShort?.blockedBundledTones?.contains(devicePrefs.shortTimbre) == true
                if (shortVoices == ShortVoiceAssets.DUAL || !onlineShort?.choices.isNullOrEmpty()) {
                    Text("短口令声音", fontSize = 14.sp, fontWeight = FontWeight.Medium, color = YangXiaColors.Ink)
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        listOf("female" to "女声", "male" to "男声").forEach { (id, label) ->
                            val selected = devicePrefs.shortTimbre == id
                            FilterChip(
                                modifier = Modifier.weight(1f).testTag("short-timbre-$id"),
                                selected = selected,
                                onClick = {
                                    if (!selected) {
                                        onStopSample()
                                        onUpdateDevicePrefs { it.copy(shortTimbre = id) }
                                    }
                                },
                                label = { Text(label) },
                            )
                        }
                    }
                    if (!withdrawalPending && onlineShort != null && !onlineShort.contentStateUnknown) {
                        val other = if (devicePrefs.shortTimbre == "male") "female" else "male"
                        if (onlineShort.choices.any { it.timbre == other && it.latest && !it.installed &&
                                !it.bundled && !it.downloading && !it.dismissed }) {
                            val label = if (other == "male") "男声" else "女声"
                            Text("${label}有可下载版本。点上方「$label」切换偏好并查看，下载后需另选使用。",
                                fontSize = 13.sp, lineHeight = 18.sp, color = YangXiaColors.Ink2)
                        }
                    }
                    if (!blockedSample) Text(if (shortVoices == ShortVoiceAssets.DUAL)
                        "下次新开练时，报数、领呼和报时用所选声音。动作讲解按实际可用的声音单独核对。"
                    else "选用下载版后，适用课程下次新开练时生效。没有可用下载版时沿用手机原来的声音。",
                        fontSize = 13.sp, lineHeight = 18.sp, color = YangXiaColors.Ink2)
                } else if (shortVoices == ShortVoiceAssets.UNAVAILABLE) {
                    Text("男女声包未能完整加载，暂用原内置声音。请重新安装完整的双音色更新。",
                        fontSize = 13.sp, lineHeight = 18.sp, color = YangXiaColors.Danger)
                }
                if (onlineShort != null && !withdrawalPending) {
                    OnlineShortSection(onlineShort, devicePrefs, busy) { choice, action ->
                        onStopSample()
                        onOnlineShort(choice, action)
                    }
                }
                OutlinedButton(onClick = onTestOfflineVoice,
                    enabled = !blockedSample && devicePrefs.voiceVol > 0 && shortVoices != ShortVoiceAssets.CHECKING,
                    modifier = Modifier.fillMaxWidth().testTag("sample-voice")) {
                    val label = when {
                        shortVoices != ShortVoiceAssets.DUAL -> "内置语音"
                        devicePrefs.shortTimbre == "male" -> "男声"
                        else -> "女声"
                    }
                    val source = if (onlineShort?.choices?.any { it.timbre == devicePrefs.shortTimbre && !it.bundled } == true &&
                        shortVoices == ShortVoiceAssets.DUAL) "内置" else ""
                    Text("试听$source$label（3、2、1、开始）")
                }
                if (devicePrefs.voiceVol == 0)
                    Text("语音已静音，调高上方的语音音量后可试听。", fontSize = 13.sp, color = YangXiaColors.Ink2)
                else if (sampleError != null)
                    Text(sampleError, fontSize = 13.sp, color = YangXiaColors.Danger)

                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Text("关键节拍震动反馈", fontSize = 13.sp)
                    Switch(
                        checked = devicePrefs.vibrate,
                        onCheckedChange = { checked -> onUpdateDevicePrefs { it.copy(vibrate = checked) } },
                    )
                }

                TextButton(onClick = { advancedOpen = !advancedOpen }) {
                    Text(if (advancedOpen) "收起进阶设置" else "进阶设置")
                }
                if (advancedOpen) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text("缺少同声时仅看文字", fontSize = 14.sp, color = YangXiaColors.Ink)
                            Text("未确认和口令同声的动作讲解只显示文字，不改用系统朗读。领呼和必要提示照常保留。",
                                fontSize = 12.sp, color = YangXiaColors.Ink2)
                        }
                        Switch(
                            modifier = Modifier.testTag("same-voice-text-only"),
                            checked = devicePrefs.sameVoiceTextOnly,
                            onCheckedChange = { checked -> onUpdateDevicePrefs { it.copy(sameVoiceTextOnly = checked) } },
                        )
                    }
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text("使用服务器准备的播放时间轴", fontSize = 14.sp, color = YangXiaColors.Ink)
                            Text("默认由手机安排报数和提示音的时间。切换后请到「今天」页首点「刷新」。",
                                fontSize = 12.sp, color = YangXiaColors.Ink2)
                        }
                        Switch(
                            modifier = Modifier.testTag("precomputed-switch"),
                            checked = devicePrefs.useServerPrecomputed,
                            onCheckedChange = { checked -> onUpdateDevicePrefs { it.copy(useServerPrecomputed = checked) } },
                        )
                    }
                }
            }
        }

        if (!profileCode.isNullOrBlank() && playbackEditor != null) {
            PlaybackCard(profileCode, playbackEditor, busy)
        }

        if (!withdrawalPending && consent != null) ConsentSettingsSection(
            status = consent, pendingCount = pendingSessionCount, busy = busy, onRead = onReadConsent,
            onWithdraw = onWithdraw, onReconfirm = onReconfirm, onMenu = onMenuConsent,
            assistantUpdate = assistantUpdate, onOpenSuggested = onOpenSuggested,
        )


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
            text = { Text("继续时会再次尝试同步。收到本次撤回的完整回执后，只清掉其中仍未传出的记录，无法找回。已同步的记录仍在服务器上。若要保留本机记录，请选「先不撤回」，回「今天」核对健康信息和同步结果。") },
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

internal fun recordingHint(voice: VoiceSetting, prefs: DevicePrefs, todayBatch: String?): String {
    val muted = prefs.voiceVol == 0
    val noMatch = "这节课没有对应的自录讲解。"
    val refresh = "联网后回到「今天」点「刷新」"
    val status = when (voice.status) {
        VoiceStatus.OFF -> return "已清除本档案的本机录音。重新开启后会在联网时准备。"
        VoiceStatus.RETRY -> "录音暂时不可用。能否开练请按「今天」的提示核对。"
        VoiceStatus.PARTIAL -> "部分录音暂未下载或需要重新核对。"
        VoiceStatus.SERVER_UPDATE -> "未能核对自录讲解。请先确认服务端已更新。"
        VoiceStatus.DEFERRED -> "录音暂未下载。"
        VoiceStatus.EXPIRED -> "录音需要联网更新。"
        VoiceStatus.NO_SPACE -> "手机空间不足。请先腾出空间。"
        VoiceStatus.DOWNLOADING -> "正在准备录音。能否开练请按「今天」的提示核对。"
        VoiceStatus.NO_MATCH -> noMatch
        VoiceStatus.READY -> when {
            todayBatch != null && todayBatch !in voice.batches -> noMatch
            muted || prefs.forceOfflineVoice -> "录音已保存到本机。"
            prefs.sameVoiceTextOnly -> "已保存到本机。只有核实同声的动作讲解才会播放，其余看文字。"
            else -> "已保存到本机，有对应讲解时会自动播放。"
        }
    }
    return buildString {
        append(status)
        if (muted) append("语音已静音，请调高上方的语音音量。")
        if (prefs.forceOfflineVoice) append("要听录音，请先关闭「只用内置短口令」。")
        if (voice.status in setOf(VoiceStatus.RETRY, VoiceStatus.PARTIAL, VoiceStatus.DEFERRED, VoiceStatus.EXPIRED,
                VoiceStatus.NO_SPACE, VoiceStatus.SERVER_UPDATE))
            append("${refresh}重试。")
        append("关闭自录讲解会清除本档案的本机录音。")
    }
}
