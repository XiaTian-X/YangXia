// 安全与适配 S1d（设计稿"养夏 · 确认、撤回与删除设计"安卓 6 屏）：确认页、请升级、绑定失效 / 档案删了、设置里的确认和撤回、今天页的几张卡。
package com.yangxia.app.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.consent.ConsentLogic
import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.consent.ConsentStep
import com.yangxia.app.consent.TodayGate
import com.yangxia.app.ui.theme.YangXiaColors

/** 确认页怎么用：写进服务端记录、只在本机记"看过了"、只是再看一遍。 */
enum class ConsentMode { RECORD, LOCAL, READ }

private fun rich(text: String): AnnotatedString = buildAnnotatedString {
    for ((t, bold) in ConsentLogic.spans(text)) if (bold) withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(t) } else append(t)
}

private val labelRe = Regex("^([^：]{2,14}：)(.+)$")

@Composable
private fun NoticeBody(step: ConsentStep, size: TextUnit) {
    val blocks = remember(step) { ConsentLogic.blocks(step.text) }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        blocks.forEach { b ->
            when (b) {
                is ConsentLogic.Block.Heading -> Text(rich(b.text), fontSize = size * 1.1f, lineHeight = size * 1.6f, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
                is ConsentLogic.Block.Item -> Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(b.mark, fontSize = size, lineHeight = size * 1.7f, color = YangXiaColors.Ink2)
                    Text(rich(b.text), fontSize = size, lineHeight = size * 1.7f, color = YangXiaColors.Ink, modifier = Modifier.weight(1f))
                }
                is ConsentLogic.Block.Quote -> Text(
                    rich(b.text), fontSize = size, lineHeight = size * 1.7f, color = YangXiaColors.Ink2,
                    modifier = Modifier.fillMaxWidth().background(YangXiaColors.Surface2, RoundedCornerShape(12.dp)).padding(horizontal = 12.dp, vertical = 8.dp),
                )
                is ConsentLogic.Block.Para -> {
                    val m = if (step.kind == "健康信息") labelRe.find(b.text) else null
                    Text(
                        if (m != null) buildAnnotatedString {
                            withStyle(SpanStyle(fontWeight = FontWeight.Bold)) { append(m.groupValues[1]) }
                            append(m.groupValues[2])
                        } else rich(b.text),
                        fontSize = size, lineHeight = size * 1.7f, color = YangXiaColors.Ink,
                    )
                }
            }
        }
    }
}

/**
 * 告知全文：滚到底才能勾、才能确认。65 岁以上字大一号。
 * total > 1 的（13–17 岁两条、撤回以后重新确认）一条一条看。
 */
@Composable
fun ConsentScreen(
    profileCode: String,
    step: ConsentStep,
    index: Int,
    total: Int,
    mode: ConsentMode,
    big: Boolean,
    busy: Boolean,
    error: String?,
    onConfirm: () -> Unit,
    onBack: () -> Unit,
    profileId: String = profileCode,
) {
    BackHandler(onBack = onBack)
    // 每一条从头来：滚动位置、看没看到底、勾没勾都跟着这一条
    androidx.compose.runtime.key(profileId, step, mode) {
    val scroll = rememberScrollState()
    var end by remember { mutableStateOf(false) }
    var checked by remember { mutableStateOf(false) }
    // 底下的留白不算内容：读屏把最后一段读进来就算看到底
    val slack = with(androidx.compose.ui.platform.LocalDensity.current) { 36.dp.roundToPx() }
    LaunchedEffect(Unit) {
        snapshotFlow { scroll.maxValue != Int.MAX_VALUE && scroll.value >= scroll.maxValue - slack }.collect { if (it) end = true }
    }
    Column(Modifier.fillMaxSize().background(YangXiaColors.Ground)) {
        Column(
            Modifier.fillMaxWidth().background(YangXiaColors.Surface).padding(start = 18.dp, end = 10.dp, top = 8.dp, bottom = 10.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    listOf(profileCode, if (mode == ConsentMode.READ) "再看一遍" else if (step.scope == "菜单") "排菜单时用" else "练之前先看完", if (total > 1) "第 ${index + 1} 条，共 $total 条" else null).filterNotNull().joinToString(" · "),
                    fontSize = 13.sp, color = YangXiaColors.Ink2, modifier = Modifier.weight(1f),
                )
                TextButton(onClick = onBack, modifier = Modifier.heightIn(min = 44.dp)) { Text(if (mode != ConsentMode.READ) "以后再看" else if (index + 1 < total) "看下一条" else "返回", fontSize = 14.sp, color = YangXiaColors.Ink2) }
            }
            Text(step.title, fontSize = 24.sp, lineHeight = 32.sp, fontWeight = FontWeight.Black, color = YangXiaColors.Ink)
        }
        Column(
            Modifier.weight(1f).fillMaxWidth().verticalScroll(scroll).padding(start = 18.dp, end = 18.dp, top = 14.dp, bottom = 28.dp).testTag("consent-text"),
        ) { NoticeBody(step, if (big) 20.sp else 17.sp) }
        if (mode != ConsentMode.READ) {
            Column(
                Modifier.fillMaxWidth().background(YangXiaColors.Surface).padding(start = 18.dp, end = 18.dp, top = 12.dp, bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (!error.isNullOrBlank()) Text(error, fontSize = 14.sp, lineHeight = 21.sp, color = YangXiaColors.Danger)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 64.dp)
                        .background(if (!end) Color(0xFFF3F1EC) else if (checked) Color(0xFFF2F8F4) else YangXiaColors.Surface, RoundedCornerShape(16.dp))
                        .border(2.dp, if (checked && end) YangXiaColors.Accent else Color(0xFFCFC8BA), RoundedCornerShape(16.dp))
                        .toggleable(value = checked, enabled = end && !busy, role = Role.Checkbox) { checked = it }
                        .padding(horizontal = 10.dp, vertical = 8.dp)
                        .testTag("consent-check"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Checkbox(checked = checked, onCheckedChange = null, enabled = end && !busy, colors = CheckboxDefaults.colors(checkedColor = YangXiaColors.Accent), modifier = Modifier.size(40.dp))
                    Column {
                        Text(if (step.kind == "健康信息") "我看完了，同意记这些" else "我自己看完了，知道了这些", fontSize = 17.sp, lineHeight = 24.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
                        Text(
                            when {
                                !end -> "往下看完，才能勾"
                                mode == ConsentMode.LOCAL -> "只在这台手机上记，不传上去"
                                else -> "记成：本人 · 手机"
                            },
                            fontSize = 13.sp, color = YangXiaColors.Ink2,
                        )
                    }
                }
                Button(
                    onClick = onConfirm,
                    enabled = end && checked && !busy,
                    shape = RoundedCornerShape(18.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.Accent),
                    modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("consent-ok"),
                ) { Text(if (busy) "正在记…" else if (step.scope == "菜单") "确认菜单须知，返回设置" else if (index + 1 < total) "确认，看下一条" else "确认，去看今天的课", fontSize = 18.sp, fontWeight = FontWeight.Bold) }
            }
        }
    }
    }
}

@Composable
private fun Panel(bg: Color = YangXiaColors.Surface, line: Color = YangXiaColors.CardLine, content: @Composable ColumnScope.() -> Unit) {
    Column(
        Modifier.fillMaxWidth().background(bg, RoundedCornerShape(22.dp)).border(1.dp, line, RoundedCornerShape(22.dp)).padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
        content = content,
    )
}

/** 今天页：没确认、等别人确认、本人撤回了的那张卡（不给课）。 */
@Composable
fun ConsentGateCard(gate: TodayGate, status: ConsentStatusDto, profileCode: String, busy: Boolean, onOpen: () -> Unit, onRefresh: () -> Unit) {
    val self = ConsentLogic.isSelf(status)
    when (gate) {
        TodayGate.OPEN -> Unit
        TodayGate.CONFIRM -> Panel {
            Text("先看完告知，再练", fontSize = 22.sp, lineHeight = 30.sp, fontWeight = FontWeight.Black, color = YangXiaColors.Ink)
            Text("${ConsentLogic.steps(status).joinToString("、") { it.title }}还没看完、没确认，先不给课。看完大概要几分钟。", fontSize = 15.sp, lineHeight = 24.sp, color = YangXiaColors.Ink)
            Button(onClick = onOpen, enabled = !busy, shape = RoundedCornerShape(16.dp), colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.Accent), modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp)) {
                Text("去看、确认", fontSize = 17.sp, fontWeight = FontWeight.Bold)
            }
            Text("计划未经专业审核，不是医学建议，不能替代医生的判断。", fontSize = 13.sp, lineHeight = 21.sp, color = YangXiaColors.Ink2)
        }
        TodayGate.WAIT -> Panel {
            Text("${profileCode}还有告知没确认，先不能取课", fontSize = 22.sp, lineHeight = 30.sp, fontWeight = FontWeight.Black, color = YangXiaColors.Ink)
            ConsentLogic.waiting(status).forEachIndexed { i, t -> GateTip("${i + 1}", t) }
            OutlinedButton(onClick = onRefresh, enabled = !busy, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp)) {
                Text("确认好了，再取一次", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
            }
            Text("练过的记录照常上传。计划未经专业审核，不是医学建议，不能替代医生的判断。", fontSize = 13.sp, lineHeight = 21.sp, color = YangXiaColors.Ink2)
        }
        TodayGate.WITHDRAWN -> Panel(bg = YangXiaColors.DangerSoft, line = Color(0xFFF0C9C1)) {
            Text("已经撤回同意", fontSize = 22.sp, lineHeight = 30.sp, fontWeight = FontWeight.Black, color = Color(0xFF7A2416))
            Text("已经停课、停助手，不再收练习记录。删除档案要去网页。手机刷新发现档案消失时会清理缓存。绑定或登录失效时会锁课，没传的记录可能仍留在本机，请按手机提示处理。${if (status.age == "a13") "点错了的，监护人也要在网页上重新确认，才恢复。" else ""}", fontSize = 15.sp, lineHeight = 24.sp, color = Color(0xFF7A2416))
            if (status.items.isEmpty()) OutlinedButton(onClick = onRefresh, enabled = !busy) { Text("联网刷新，查看确认状态") }
            val left = ConsentLogic.steps(status).isNotEmpty()
            if (self && !left) Text("你的看完了，等监护人在网页上确认。", fontSize = 15.sp, fontWeight = FontWeight.Bold, color = Color(0xFF7A2416))
            if (self && left) OutlinedButton(onClick = onOpen, enabled = !busy, shape = RoundedCornerShape(14.dp), border = BorderStroke(1.dp, Color(0xFFE8B9B0)), modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp)) {
                Text("点错了：重新看完、确认", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = Color(0xFF7A2416))
            }
        }
    }
}

@Composable
private fun GateTip(no: String, body: String) {
    Row(Modifier.fillMaxWidth().background(YangXiaColors.Ground, RoundedCornerShape(14.dp)).padding(12.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Box(Modifier.size(26.dp).background(YangXiaColors.AccentSoft, RoundedCornerShape(9.dp)), contentAlignment = Alignment.Center) { Text(no, fontSize = 14.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.AccentStrong) }
        Text(body, fontSize = 15.sp, lineHeight = 24.sp, color = YangXiaColors.Ink, modifier = Modifier.weight(1f))
    }
}

/** 今天页的健康信息更新提示。 */
@Composable
fun ConsentSuggestCard(busy: Boolean, onOpen: () -> Unit, onLater: () -> Unit) {
    Column(Modifier.fillMaxWidth().background(YangXiaColors.InhaleSoft, RoundedCornerShape(18.dp)).padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text("健康信息的说明或接收方有更新。课照常练。要用助手，请重新看完并确认健康信息。", fontSize = 15.sp, lineHeight = 24.sp, color = YangXiaColors.InhaleInk)
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Button(onClick = onOpen, enabled = !busy, shape = RoundedCornerShape(14.dp), colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.InhaleInk), modifier = Modifier.weight(1f).heightIn(min = 48.dp)) { Text("看一遍、确认", fontSize = 15.sp) }
            OutlinedButton(onClick = onLater, shape = RoundedCornerShape(14.dp), modifier = Modifier.weight(1f).heightIn(min = 48.dp)) { Text("以后再说", fontSize = 15.sp, color = YangXiaColors.InhaleInk) }
        }
    }
}

/** 请升级：这一版太旧，取不了新课；没传的练习记录照样能传。 */
@Composable
fun UpgradeScreen(versionName: String, versionCode: Int, minVersionCode: Int?, pendingCount: Int, busy: Boolean, message: String?, error: String?, loggedIn: Boolean, onUpload: () -> Unit, onRetry: () -> Unit, onBack: () -> Unit) {
    BackHandler(onBack = onBack)
    Column(Modifier.fillMaxSize().background(YangXiaColors.Ground).padding(18.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Text("养夏 · 跟练", fontSize = 15.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
            Panel {
                Text("请先装新版，再取课", fontSize = 24.sp, lineHeight = 32.sp, fontWeight = FontWeight.Black, color = YangXiaColors.Ink)
                Text("家里的服务器更新了，这一版太旧，取不了新课。", fontSize = 16.sp, lineHeight = 26.sp, color = YangXiaColors.Ink)
                Column(Modifier.fillMaxWidth().background(YangXiaColors.Ground, RoundedCornerShape(16.dp)).padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text("怎么装", fontSize = 15.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
                    Text("1. 找部署养夏的家人要新的安装包", fontSize = 15.sp, lineHeight = 24.sp, color = YangXiaColors.Ink)
                    Text("2. 直接装，盖在旧的上面", fontSize = 15.sp, lineHeight = 24.sp, color = YangXiaColors.Ink)
                    Text("不要先卸载：卸载会丢掉还没传的练习记录", fontSize = 15.sp, lineHeight = 24.sp, fontWeight = FontWeight.Bold, color = Color(0xFF7A2416))
                }
                Text("这台手机：$versionName（$versionCode）${minVersionCode?.let { " · 要 $it 以上" } ?: ""}", fontSize = 13.sp, color = YangXiaColors.Ink2)
            }
            Panel {
                Text(if (pendingCount > 0) "还有 $pendingCount 条练习记录没传" else "练过的记录都传好了", fontSize = 17.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
                Text(if (pendingCount > 0) "旧版也能传，不受影响。先传完再装新版。" else "可以放心装新版。", fontSize = 15.sp, lineHeight = 24.sp, color = YangXiaColors.Ink2)
                if (pendingCount > 0 && loggedIn) OutlinedButton(onClick = onUpload, enabled = !busy, shape = RoundedCornerShape(14.dp), modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("现在传", fontSize = 15.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink) }
                if (!message.isNullOrBlank()) Text(message, fontSize = 14.sp, color = YangXiaColors.AccentStrong)
                if (!error.isNullOrBlank()) Text(error, fontSize = 14.sp, color = YangXiaColors.Danger)
            }
        }
        Button(onClick = onRetry, enabled = !busy, shape = RoundedCornerShape(18.dp), colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.Accent), modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp)) { Text("装好了，再试一次", fontSize = 18.sp, fontWeight = FontWeight.Bold) }
        TextButton(onClick = onBack, modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp)) { Text(if (loggedIn) "先回今天页（已经下好的课还能练）" else "回连接页", fontSize = 14.sp, color = YangXiaColors.Ink2) }
    }
}

/** 绑定失效、账号登录失效（课锁住）；或者档案从账号里消失了（已经清掉）。 */
@Composable
fun LostScreen(kind: String, goneCodes: List<String>, pendingCount: Int, busy: Boolean, onClearPending: () -> Unit, onContinue: () -> Unit) {
    val gone = kind == "gone"
    var cleared by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().background(YangXiaColors.Ground).padding(18.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Text("养夏 · 跟练", fontSize = 15.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
            Panel {
                Text(
                    when (kind) {
                        "gone" -> "「${goneCodes.joinToString("、")}」的档案不在了"
                        "account" -> "要重新登录"
                        else -> "这台手机的绑定失效了"
                    },
                    fontSize = 24.sp, lineHeight = 32.sp, fontWeight = FontWeight.Black, color = YangXiaColors.Ink,
                )
                Text(
                    when (kind) {
                        "gone" -> "档案删了，或者不再关联你的账号。这台手机上它的课程、练到第几部分${if (pendingCount > 0) "" else "、没传的记录"}，都已经清掉。${if (pendingCount > 0) "" else "别的档案不受影响。"}"
                        "account" -> "登录到期了，或者账号停用了。缓存的课先锁住，不能练。重新登录以后接着用。"
                        else -> "可能是家里的管理员让这台设备下线了，或者档案删了。缓存的课先锁住，不能练。要接着练，请管理员重新给你绑定码。"
                    },
                    fontSize = 16.sp, lineHeight = 26.sp, color = YangXiaColors.Ink,
                )
            }
            if (pendingCount > 0) Panel(bg = YangXiaColors.WarnSoft, line = YangXiaColors.WarnLine) {
                Text("还有 $pendingCount 条练习记录没传", fontSize = 17.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.WarnInk)
                if (gone) Text("先替你留着，不会传到别的档案里；确认不要了，再清掉。", fontSize = 15.sp, lineHeight = 24.sp, color = YangXiaColors.WarnInk)
                else Text("先替你留着。重新${if (kind == "account") "登录同一个账号" else "绑定同一份档案"}就会传上去；确认不要了，再清掉。", fontSize = 15.sp, lineHeight = 24.sp, color = YangXiaColors.WarnInk)
                ClearButton("这 $pendingCount 条练习记录没传上去，清掉就回不来了。", enabled = !busy) { cleared = true; onClearPending() }
            }
            if (pendingCount == 0 && cleared) Panel { Text("已经清掉。", fontSize = 15.sp, color = YangXiaColors.Ink) }
        }
        Button(onClick = onContinue, enabled = !busy, shape = RoundedCornerShape(18.dp), colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.Accent), modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp)) {
            Text(when (kind) { "gone" -> "看别的档案"; "account" -> "重新登录"; else -> "扫码重新绑定" }, fontSize = 18.sp, fontWeight = FontWeight.Bold)
        }
    }
}

/** "不要了，清掉"：再问一句才清。 */
@Composable
private fun ClearButton(warning: String, enabled: Boolean, onClear: () -> Unit) {
    var ask by remember { mutableStateOf(false) }
    OutlinedButton(onClick = { ask = true }, enabled = enabled, shape = RoundedCornerShape(14.dp), border = BorderStroke(1.dp, YangXiaColors.WarnLine), modifier = Modifier.heightIn(min = 46.dp)) { Text("不要了，清掉", fontSize = 15.sp, fontWeight = FontWeight.Bold, color = Color(0xFF7A2416)) }
    if (ask) {
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { ask = false },
            title = { Text("确定清掉？") },
            text = { Text(warning) },
            confirmButton = { TextButton(onClick = { ask = false; onClear() }, modifier = Modifier.heightIn(min = 48.dp)) { Text("清掉", fontWeight = FontWeight.Bold, color = YangXiaColors.Danger) } },
            dismissButton = { TextButton(onClick = { ask = false }, modifier = Modifier.heightIn(min = 48.dp)) { Text("先留着", color = YangXiaColors.Ink) } },
        )
    }
}

/** 今天页、设置：别的档案没传的练习记录（以前绑的、以前登录的账号的），问过才清。 */
@Composable
fun OrphanCard(count: Int, busy: Boolean, onClear: () -> Unit, onKeep: (() -> Unit)?) {
    Panel(bg = YangXiaColors.WarnSoft, line = YangXiaColors.WarnLine) {
        Text("还有 $count 条别的档案没传的练习记录", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.WarnInk)
        Text("这台手机以前绑过、登录过的。不会传到现在的档案里；重新绑定、登录回去就能传。", fontSize = 14.sp, lineHeight = 22.sp, color = YangXiaColors.WarnInk)
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            ClearButton("这 $count 条是别的档案的，清掉就回不来了。", enabled = !busy, onClear = onClear)
            if (onKeep != null) OutlinedButton(onClick = onKeep, shape = RoundedCornerShape(14.dp), modifier = Modifier.heightIn(min = 46.dp)) { Text("先留着", fontSize = 15.sp, color = YangXiaColors.Ink) }
        }
    }
}

/** 设置里的"确认过的"和"不想用了"（这台手机就是本人的才有撤回）。 */
@Composable
fun ConsentSettingsSection(status: ConsentStatusDto, pendingCount: Int, busy: Boolean, onRead: () -> Unit, onWithdraw: () -> Unit, onReconfirm: () -> Unit, onMenu: () -> Unit = {}) {
    var ask by remember(status.profileId) { mutableStateOf(false) }
    val mine = status.items.filter { it.scope == "训练" }
    Panel {
        Text("确认过的", fontSize = 17.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
        mine.forEach { i ->
            Column {
                Text("${if (i.kind == "健康信息") "健康信息" else "安全须知"}${if (i.by == "监护人") " · 监护人" else ""}", fontSize = 15.sp, color = YangXiaColors.Ink)
                Text(
                    when {
                        i.status == "齐" && i.have != null -> "${i.have.date} · 在${if (i.have.via == "网页·当面") "网页当面" else i.have.via}确认"
                        i.status == "过期" -> "要重新确认"
                        else -> "还没确认"
                    },
                    fontSize = 13.sp, color = YangXiaColors.Ink2,
                )
            }
        }
        if (status.notices.any { it.audience == "本人" && it.scope == "训练" }) TextButton(onClick = onRead, modifier = Modifier.heightIn(min = 44.dp)) { Text("再看一遍全文", fontSize = 15.sp, color = YangXiaColors.AccentStrong) }
    }
    val menu = status.items.filter { it.scope == "菜单" }
    if (menu.isNotEmpty() && status.withdrawRequestedAt == null) Panel {
        Text("菜单的安全须知", fontSize = 17.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
        Text("需要排菜单时再看。有没有确认这一项都不影响取课。", fontSize = 14.sp, color = YangXiaColors.Ink2)
        menu.forEach { item ->
            val note = when {
                item.version == null -> "请先更新模板"
                item.status == "齐" -> "已确认"
                item.by == "监护人" -> "请在网页上确认"
                !item.canConfirm -> "请本人用自己的账号或绑定的手机确认"
                item.status == "过期" -> "须知已变，请重新确认"
                else -> "还没确认"
            }
            Text("${item.by} · $note", fontSize = 15.sp, color = YangXiaColors.Ink)
        }
        if (ConsentLogic.menuStep(status) != null) {
            val read = menu.any { it.by == "本人" && it.status == "齐" }
            TextButton(onClick = onMenu, enabled = !busy, modifier = Modifier.heightIn(min = 44.dp)) {
                Text(if (read) "再看一遍菜单须知" else "看菜单须知", fontSize = 15.sp, color = YangXiaColors.AccentStrong)
            }
        }
    }
    if (!ConsentLogic.isSelf(status)) return
    if (status.withdrawRequestedAt != null) {
        Panel(bg = YangXiaColors.DangerSoft, line = Color(0xFFF0C9C1)) {
            Text("已经撤回", fontSize = 18.sp, fontWeight = FontWeight.Bold, color = Color(0xFF7A2416))
            Text("已经停课、停助手，不再收练习记录。", fontSize = 15.sp, lineHeight = 24.sp, color = Color(0xFF7A2416))
            if (ConsentLogic.steps(status).isEmpty()) Text("你的看完了，等监护人在网页上确认。", fontSize = 15.sp, color = Color(0xFF7A2416))
            else OutlinedButton(onClick = onReconfirm, enabled = !busy, shape = RoundedCornerShape(14.dp), border = BorderStroke(1.dp, Color(0xFFE8B9B0)), modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp)) { Text("点错了：重新看完、确认", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = Color(0xFF7A2416)) }
        }
    } else {
        Panel(line = Color(0xFFF0C9C1)) {
            Text("不想用了", fontSize = 17.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
            Text("撤回同意：马上停课，助手也不再读你的档案。档案和记录由${ConsentLogic.deleter(status)}在网页「家庭与档案」里删掉。只是换手机的，用最下面的「退出登录 / 解绑设备」，不用撤回。", fontSize = 15.sp, lineHeight = 24.sp, color = YangXiaColors.Ink)
            OutlinedButton(onClick = { ask = true }, enabled = !busy, shape = RoundedCornerShape(14.dp), border = BorderStroke(1.dp, Color(0xFFE8B9B0)), modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp)) { Text("撤回同意…", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Danger) }
        }
    }
    if (ask) {
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { ask = false },
            title = { Text("确定不想用了？", fontSize = 22.sp, fontWeight = FontWeight.Black) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("· 马上停课、停助手", fontSize = 16.sp)
                    Text("· 档案、练习记录等${ConsentLogic.deleter(status)}在网页上删，删了回不来", fontSize = 16.sp)
                    Text("· 已经发给大模型服务商的、别人手里的备份删不到", fontSize = 16.sp)
                    if (pendingCount > 0) Text("还有 $pendingCount 条练习记录没传：会先传上去再撤回。", fontSize = 15.sp, color = YangXiaColors.WarnInk)
                    Text("只想歇一阵的，不用撤回。", fontSize = 15.sp, color = YangXiaColors.Ink2)
                }
            },
            confirmButton = { TextButton(onClick = { ask = false; onWithdraw() }, modifier = Modifier.heightIn(min = 48.dp)) { Text("撤回同意", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Danger) } },
            dismissButton = { TextButton(onClick = { ask = false }, modifier = Modifier.heightIn(min = 48.dp)) { Text("还要用", fontSize = 16.sp, color = YangXiaColors.Ink) } },
        )
    }
}
