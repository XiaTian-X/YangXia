// 安全与适配 S1d（设计稿"养夏 · 确认、撤回与删除设计"安卓 6 屏）：确认页、请升级、绑定失效 / 档案删了、设置里的确认和撤回、今天页的几张卡。
package com.yangxia.app.ui.screens

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.height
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
        // 旧服的告知仍须完整呈现对应版本，单列急救提醒，不替本人改写或确认原文。
        step.legacyEmergencyHelp()?.let { correction ->
            Text(correction,
                fontSize = size, lineHeight = size * 1.6f, fontWeight = FontWeight.Bold, color = YangXiaColors.Danger)
        }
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
    firstRecord: Boolean = false,
    assistantUpdate: Boolean = false,
    returnToSettings: Boolean = false,
) {
    BackHandler(onBack = onBack)
    // 每一条从头来：滚动位置、看没看到底、勾没勾都跟着这一条
    androidx.compose.runtime.key(profileId, step, mode, assistantUpdate, returnToSettings) {
    val scroll = rememberScrollState()
    val legacy = step.legacyEmergencyHelp() != null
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
                    listOf(profileCode, when {
                        legacy -> "旧版，仅供查阅"
                        mode == ConsentMode.READ -> "再看一遍"
                        step.scope == "菜单" -> "排菜单时用"
                        assistantUpdate -> "使用助手前再确认"
                        else -> "练之前先看完"
                    }, if (total > 1) "第 ${index + 1} 条，共 $total 条" else null).filterNotNull().joinToString(" · "),
                    fontSize = 13.sp, color = YangXiaColors.Ink2, modifier = Modifier.weight(1f),
                )
                TextButton(onClick = onBack, modifier = Modifier.heightIn(min = 44.dp)) { Text(when {
                    mode == ConsentMode.READ && index + 1 < total -> "看下一条"
                    mode == ConsentMode.READ || legacy -> "返回"
                    else -> "以后再看"
                }, fontSize = 14.sp, color = YangXiaColors.Ink2) }
            }
            Text(step.title, fontSize = 24.sp, lineHeight = 32.sp, fontWeight = FontWeight.Black, color = YangXiaColors.Ink)
        }
        Column(
            Modifier.weight(1f).fillMaxWidth().verticalScroll(scroll).padding(start = 18.dp, end = 18.dp, top = 14.dp, bottom = 28.dp).testTag("consent-text"),
        ) {
            if (mode == ConsentMode.LOCAL && !legacy) {
                Text("本档案的正式确认已齐全。请本人在自己的手机上阅读本版须知。已读状态只记在这台手机上。", color = YangXiaColors.Ink2)
                Spacer(Modifier.height(12.dp))
            }
            if (firstRecord && mode == ConsentMode.RECORD && !legacy) {
                Text("这台手机还没读过本版须知。以前的确认仍在。请本人在这台手机上看完并确认，记录会同步到这份档案。", color = YangXiaColors.Ink2)
                Spacer(Modifier.height(12.dp))
            }
            NoticeBody(step, if (big) 20.sp else 17.sp)
        }
        if (mode != ConsentMode.READ && !legacy) {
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
                ) { Text(when {
                    busy -> "正在记…"
                    step.scope == "菜单" -> "确认菜单须知，返回设置"
                    index + 1 < total -> "确认，看下一条"
                    mode == ConsentMode.LOCAL -> "标记本机已读，返回今天"
                    returnToSettings -> "确认，返回设置"
                    else -> "确认，返回今天"
                }, fontSize = 18.sp, fontWeight = FontWeight.Bold) }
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

private fun recoveryHint(status: ConsentStatusDto): String {
    val health = status.items.filter { it.kind == "健康信息" && it.scope == "训练" }
    return if (status.age == "a13" && health.any { it.by == "本人" && it.status == "齐" } &&
        health.any { it.by == "监护人" && it.status != "齐" })
        "请登记监护人用自己的网页账号打开「档案」核对，办好后回「今天」刷新。"
    else "还没取到本人要看的最新告知。如需恢复，请回「今天」联网刷新。"
}

/** 今天页：没确认、等别人确认、本人撤回了的那张卡（不给课）。 */
@Composable
fun ConsentGateCard(gate: TodayGate, status: ConsentStatusDto, profileCode: String, busy: Boolean, onOpen: () -> Unit, onRefresh: () -> Unit) {
    val self = ConsentLogic.isSelf(status)
    val training = status.items.filter { it.scope == "训练" }
    val childConfirmed = status.age == "a13" && self &&
        training.any { it.by == "本人" && it.kind == "风险告知" && it.status == "齐" } &&
        training.none { it.by == "本人" && it.status != "齐" } &&
        training.any { it.by == "监护人" && it.status != "齐" }
    when (gate) {
        TodayGate.OPEN -> Unit
        TodayGate.CONFIRM -> Panel {
            val steps = ConsentLogic.steps(status)
            val old = steps.firstOrNull()?.legacyEmergencyHelp() != null
            val update = training.any { it.kind == "风险告知" && it.by == "本人" && it.status == "过期" }
            Text(when {
                old -> "原站点仍在使用旧版须知"
                update -> "新版安全须知待本人确认"
                else -> "先看完告知，再练"
            }, fontSize = 22.sp, lineHeight = 30.sp, fontWeight = FontWeight.Black, color = YangXiaColors.Ink)
            Text(if (old) "先请管理人更新配套模板和服务，再回「今天」刷新。"
                else "请本人核对${steps.joinToString("、") { it.title }}。已有效的确认不用重签。",
                fontSize = 15.sp, lineHeight = 24.sp, color = YangXiaColors.Ink)
            Button(onClick = onOpen, enabled = !busy, shape = RoundedCornerShape(16.dp), colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.Accent), modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp)) {
                Text(if (old) "查看更正与旧文" else "去看、确认", fontSize = 17.sp, fontWeight = FontWeight.Bold)
            }
            if (status.age == "a13" && training.any { it.by == "监护人" && it.status != "齐" })
                Text("你和登记监护人可分别办理。请登记监护人用自己的网页账号，在手机「档案」或电脑「家庭与档案」选同一代号。")
            Text("计划未经专业审核，不是医学建议，不能替代医生的判断。", fontSize = 13.sp, lineHeight = 21.sp, color = YangXiaColors.Ink2)
        }
        TodayGate.WAIT -> Panel {
            val waiting = ConsentLogic.waiting(status)
            Text(when {
                waiting.isEmpty() -> "确认结果待核对，暂时不能取课"
                childConfirmed -> "本人已确认，还差监护人这一份"
                else -> "${profileCode}还有告知没确认，先不能取课"
            },
                fontSize = 22.sp, lineHeight = 30.sp, fontWeight = FontWeight.Black, color = YangXiaColors.Ink)
            waiting.forEachIndexed { i, t -> GateTip("${i + 1}", t) }
            if (waiting.isEmpty()) Text("请用原账号联网刷新，只办仍缺的项。仍无法核实时，请管理人核对配套模板和服务。")
            else Text("手机网页点「档案」，电脑点「家庭与档案」，选「$profileCode」核对。有效的那份不用重签。")
            OutlinedButton(onClick = onRefresh, enabled = !busy, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth().heightIn(min = 52.dp)) {
                Text(if (waiting.isEmpty()) "联网刷新核对" else "确认好了，再取一次", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
            }
            Text("计划未经专业审核，不是医学建议，不能替代医生的判断。", fontSize = 13.sp, lineHeight = 21.sp, color = YangXiaColors.Ink2)
        }
        TodayGate.WITHDRAWN -> Panel(bg = YangXiaColors.DangerSoft, line = Color(0xFFF0C9C1)) {
            Text("已经撤回同意", fontSize = 22.sp, lineHeight = 30.sp, fontWeight = FontWeight.Black, color = Color(0xFF7A2416))
            Text("已经停课、停助手，不再收记录。删除档案要去网页。手机刷新发现档案消失时会清理缓存。绑定或登录失效时会锁课，没传的记录可能仍留在本机，请按手机提示处理。${if (status.age == "a13") "若要恢复，请孩子本人和登记监护人分别核对。" else ""}", fontSize = 15.sp, lineHeight = 24.sp, color = Color(0xFF7A2416))
            val left = ConsentLogic.steps(status).isNotEmpty()
            if (self && !left) Text(recoveryHint(status), fontSize = 15.sp, fontWeight = FontWeight.Bold, color = Color(0xFF7A2416))
            if (status.items.isEmpty() || self && !left) OutlinedButton(onClick = onRefresh, enabled = !busy) { Text("联网刷新，查看确认状态") }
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
        Text("健康信息的说明或接收方有更新。要用助手，请重新看完并确认。训练仍按「今天」的状态和限制核对。", fontSize = 15.sp, lineHeight = 24.sp, color = YangXiaColors.InhaleInk)
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Button(onClick = onOpen, enabled = !busy, shape = RoundedCornerShape(14.dp), colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.InhaleInk), modifier = Modifier.weight(1f).heightIn(min = 48.dp)) { Text("看一遍、确认", fontSize = 15.sp) }
            OutlinedButton(onClick = onLater, shape = RoundedCornerShape(14.dp), modifier = Modifier.weight(1f).heightIn(min = 48.dp)) { Text("以后再说", fontSize = 15.sp, color = YangXiaColors.InhaleInk) }
        }
    }
}

/** 升级页可涉及多个档案。只按当前授权尝试补传，不推断年龄或是否可练。 */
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
                Text(if (pendingCount > 0) "还有 $pendingCount 条记录没传" else "当前身份没有可补传的记录", fontSize = 17.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
                if (pendingCount > 0) Text("若现在有急症，请立即停下呼救。中国大陆拨打 120，其他地区拨当地急救电话。", color = YangXiaColors.Danger)
                Text(if (pendingCount > 0) "安全后请尝试联网补传。无法同步时覆盖安装，保留待传。" else "请覆盖安装，保留本机待核记录。", fontSize = 15.sp, lineHeight = 24.sp, color = YangXiaColors.Ink2)
                if (pendingCount > 0 && loggedIn) OutlinedButton(onClick = onUpload, enabled = !busy, shape = RoundedCornerShape(14.dp), modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("现在传", fontSize = 15.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink) }
                if (!message.isNullOrBlank()) Text(message, fontSize = 14.sp, color = YangXiaColors.AccentStrong)
                if (!error.isNullOrBlank()) Text(error, fontSize = 14.sp, color = YangXiaColors.Danger)
            }
        }
        Button(onClick = onRetry, enabled = !busy, shape = RoundedCornerShape(18.dp), colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.Accent), modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp)) { Text("装好了，再试一次", fontSize = 18.sp, fontWeight = FontWeight.Bold) }
        TextButton(onClick = onBack, modifier = Modifier.fillMaxWidth().heightIn(min = 44.dp)) { Text(if (loggedIn) "先回今天页" else "回连接页", fontSize = 14.sp, color = YangXiaColors.Ink2) }
    }
}

@Composable
fun CheckingLoginScreen() {
    Box(Modifier.fillMaxSize().background(YangXiaColors.Ground).padding(18.dp), contentAlignment = Alignment.Center) {
        Text("正在检查本机登录信息…", fontSize = 18.sp, color = YangXiaColors.Ink)
    }
}

/** 失效后不显示旧档案的代号、数量或删除入口。 */
@Composable
fun LostScreen(
    kind: String, busy: Boolean, onContinue: () -> Unit, onLogout: () -> Unit,
    reason: String? = null, message: String? = null, onForgetHttp: (() -> Unit)? = null,
) {
    var confirmExit by remember(kind) { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().background(YangXiaColors.Ground).padding(18.dp).verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Text("养夏 · 跟练", fontSize = 15.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
        Panel {
            Text(when (kind) {
                "storage" -> "暂时无法读取本机登录信息"
                "upgrade" -> "升级后请联网核对原登录身份"
                "gone" -> "档案访问权限已变化"
                "account" -> "要重新登录"
                else -> "这台手机的绑定失效了"
            }, fontSize = 24.sp, fontWeight = FontWeight.Black, color = YangXiaColors.Ink)
            if (kind == "storage") {
                reason?.let { Text(it, color = YangXiaColors.Ink) }
                Text("待传记录和限制已保留。重新读取前不能查看档案、开练或同步。请勿卸载或清除应用数据。")
            } else Text("待传记录和限制保留在本机。原授权有效时可用原身份联网同步。已换绑或无法确认归属的记录不能靠重新登录恢复，请保持暂停，与档案持有人核对旧设备和停练情况。")
            if (kind == "upgrade") {
                reason?.let { Text(it, color = YangXiaColors.Danger) }
                message?.let { Text(it, color = YangXiaColors.Ink) }
                Text("请先升级服务端并用原登录重试。退出后将无法通过原凭据核对旧记录。")
            }
        }
        Button(onClick = onContinue, enabled = !busy, modifier = Modifier.fillMaxWidth()) {
            Text(when (kind) {
                "storage" -> "重新读取"
                "upgrade" -> if (busy) "正在核对" else "联网重试"
                "gone" -> "查看当前可用档案"
                "account" -> "重新登录"
                else -> "扫码重新绑定"
            })
        }
        if (kind == "upgrade") {
            if (onForgetHttp != null) ForgetHttpButton(!busy, onForgetHttp)
            OutlinedButton(onClick = onLogout, enabled = !busy) { Text("无法恢复原登录，退出并保留旧记录") }
        }
        if (kind == "storage") OutlinedButton(onClick = { confirmExit = true }, enabled = !busy, modifier = Modifier.fillMaxWidth()) {
            Text("退出本机登录")
        }
    }
    if (confirmExit) {
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { confirmExit = false },
            title = { Text("要退出本机登录吗？") },
            text = { Text("将清除本机登录信息和可读缓存，保留待传记录和限制。只有原身份和授权仍有效才能补传。退出后可能无法再核对旧记录。服务端可能仍保留这次登录，请到网页的设备管理撤销。") },
            confirmButton = {
                TextButton(enabled = !busy, onClick = { confirmExit = false; onLogout() }) {
                    Text("确认退出并保留待传", color = YangXiaColors.Danger)
                }
            },
            dismissButton = { TextButton(onClick = { confirmExit = false }) { Text("取消") } }
        )
    }
}

/** 设置里的"确认过的"和"不想用了"（这台手机就是本人的才有撤回）。 */
@Composable
fun ConsentSettingsSection(
    status: ConsentStatusDto, pendingCount: Int, busy: Boolean, onRead: () -> Unit, onWithdraw: () -> Unit,
    onReconfirm: () -> Unit, onMenu: () -> Unit = {}, assistantUpdate: ConsentStatusDto? = null,
    onOpenSuggested: (() -> Unit)? = null,
) {
    val mine = status.items.filter { it.scope == "训练" }
    val update = onOpenSuggested?.takeIf { ConsentLogic.canOpenAssistantUpdate(status, assistantUpdate) }
    val mustConfirm = mine.any { it.status != "齐" && !ConsentLogic.assistantOnly(it) }
    Panel {
        Text("确认过的", fontSize = 17.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
        mine.forEach { i ->
            Column {
                Text("${if (i.kind == "健康信息") "健康信息" else "安全须知"}${if (i.by == "监护人") " · 监护人" else ""}", fontSize = 15.sp, color = YangXiaColors.Ink)
                val optional = ConsentLogic.assistantOnly(i)
                val self = i.by == "本人" && i.canConfirm && !i.needInPerson
                Text(
                    when {
                        i.status == "齐" && i.have != null -> "${i.have.date} · 在${if (i.have.via == "网页·当面") "网页当面" else i.have.via}确认"
                        i.status == "齐" -> "已确认"
                        status.withdrawRequestedAt != null -> "已撤回"
                        i.by == "监护人" -> (if (optional) "使用助手前" else "训练前") +
                            "请登记监护人到手机网页「档案」或电脑「家庭与档案」选同一代号确认。"
                        optional && !self -> "使用助手前，请" +
                            (if (status.age == "a13") "孩子本人用绑定手机" else "本人用自己的跟练手机") +
                            "到「设置 → 确认过的」核对助手更新。"
                        optional -> "仅使用助手前需确认这次更新。训练仍按「今天」核对。" + when {
                            update != null -> ""
                            mustConfirm -> "请先办好训练缺项。"
                            else -> "请回「今天」刷新，再到「设置」核对。"
                        }
                        self -> "训练前需本人确认。请回「今天」刷新，按提示办理。"
                        else -> (if (status.age == "a13") "请孩子本人用绑定手机" else "请本人用自己的跟练手机") +
                            "回「今天」核对训练缺项。"
                    },
                    fontSize = 14.sp, lineHeight = 21.sp, color = YangXiaColors.Ink2,
                )
                if (optional && self && update != null) OutlinedButton(
                    onClick = update, enabled = !busy, modifier = Modifier.heightIn(min = 48.dp),
                ) { Text("查看助手更新并确认") }
            }
        }
        if (status.notices.any { it.audience == "本人" && it.scope == "训练" }) {
            if (status.withdrawRequestedAt == null && mine.any { it.status != "齐" })
                Text("「再看一遍全文」只供阅读，不会提交确认。", fontSize = 13.sp, color = YangXiaColors.Ink2)
            TextButton(onClick = onRead, enabled = !busy, modifier = Modifier.heightIn(min = 44.dp)) {
                Text("再看一遍全文", fontSize = 15.sp, color = if (busy) YangXiaColors.Ink2 else YangXiaColors.AccentStrong)
            }
        }
    }
    val menu = status.items.filter { it.scope == "菜单" }
    if (menu.isNotEmpty() && status.withdrawRequestedAt == null) Panel {
        Text("菜单的安全须知", fontSize = 17.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
        Text("需要排菜单时再看。训练须知和当天限制另行核对。", fontSize = 14.sp, color = YangXiaColors.Ink2)
        menu.forEach { item ->
            val note = when {
                item.version == null -> "请先更新模板"
                item.status == "齐" -> "已确认"
                item.by == "监护人" -> "请在网页上确认"
                !item.canConfirm && status.age == "a13" && !status.managed ->
                    "请孩子用绑定手机，在「设置 → 菜单的安全须知」点「看菜单须知」亲自确认"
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
            Text("已经停课、停助手，不再收记录。", fontSize = 15.sp, lineHeight = 24.sp, color = Color(0xFF7A2416))
            if (ConsentLogic.steps(status).isEmpty()) Text(recoveryHint(status), fontSize = 15.sp, color = Color(0xFF7A2416))
            else OutlinedButton(onClick = onReconfirm, enabled = !busy, shape = RoundedCornerShape(14.dp), border = BorderStroke(1.dp, Color(0xFFE8B9B0)), modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp)) { Text("点错了：重新看完、确认", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = Color(0xFF7A2416)) }
        }
        return
    }
    // 仅在本档仍可撤回时保留首次弹窗。收到另一端的撤回后，恢复使用也要由本人重新打开。
    var ask by remember(status.profileId) { mutableStateOf(false) }
    Panel(line = Color(0xFFF0C9C1)) {
        Text("不想用了", fontSize = 17.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
        Text("撤回同意：马上停课，助手也不再读你的档案。档案和记录由${ConsentLogic.deleter(status)}在网页「家庭与档案」里删掉。只是换手机的，用最下面的「退出登录 / 解绑设备」，不用撤回。", fontSize = 15.sp, lineHeight = 24.sp, color = YangXiaColors.Ink)
        OutlinedButton(onClick = { ask = true }, enabled = !busy, shape = RoundedCornerShape(14.dp), border = BorderStroke(1.dp, Color(0xFFE8B9B0)), modifier = Modifier.fillMaxWidth().heightIn(min = 50.dp)) { Text("撤回同意…", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Danger) }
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
                    if (pendingCount > 0) {
                        val paused = mine.any { it.kind == "健康信息" && (it.status == "缺" || it.needsHealthUpdate) }
                        val next = if (paused) "健康信息确认不齐，暂不能补传。想保留记录，请先回「今天」核对。"
                            else "会先尝试同步。仍有待传时，会再问你是否放弃这些记录。"
                        Text("还有 $pendingCount 条记录没传。$next", fontSize = 15.sp, color = YangXiaColors.WarnInk)
                    }
                    Text("只想歇一阵的，不用撤回。", fontSize = 15.sp, color = YangXiaColors.Ink2)
                }
            },
            confirmButton = { TextButton(onClick = { ask = false; onWithdraw() }, enabled = !busy, modifier = Modifier.heightIn(min = 48.dp)) { Text("撤回同意", fontSize = 16.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Danger) } },
            dismissButton = { TextButton(onClick = { ask = false }, modifier = Modifier.heightIn(min = 48.dp)) { Text("还要用", fontSize = 16.sp, color = YangXiaColors.Ink) } },
        )
    }
}
