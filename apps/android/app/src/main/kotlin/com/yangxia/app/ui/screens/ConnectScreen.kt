package com.yangxia.app.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.ui.theme.YangXiaColors
import com.yangxia.app.ui.ConnectionForm
import com.yangxia.app.network.HttpTrustState
import com.yangxia.app.network.serverBase
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** 不复用输入框中的地址或旧码。只有码时让使用者核对地址后手动绑定。 */
internal fun parsePairScan(raw: String): Pair<String?, String>? {
    val value = raw.trim()
    val format = Regex("[0-9a-fA-F]{32}")
    if (format.matches(value)) return null to value
    return runCatching {
        val obj = Json.parseToJsonElement(value).jsonObject
        require(obj["type"]?.jsonPrimitive?.content == "yangxia_pair")
        val code = obj.getValue("code").jsonPrimitive
        require(code.isString && format.matches(code.content))
        val address = obj["serverUrl"]?.jsonPrimitive?.let {
            require(it.isString && serverBase(it.content) != null)
            it.content
        }
        address to code.content
    }.getOrNull()
}

@Composable
internal fun ConnectScreen(
    form: ConnectionForm,
    trust: HttpTrustState,
    onReviewHttp: (Boolean) -> Unit,
    allowTailscale: Boolean,
    busy: Boolean,
    error: String?,
    message: String?,
    onToggleTailscale: (Boolean) -> Unit,
    onOpenReminders: () -> Unit,
    onLoginPassword: (serverUrl: String, username: String, password: String) -> Unit,
    onLoginPairCode: (serverUrl: String, pairCode: String) -> Unit,
    onRequestQrScan: () -> Unit,
) {
    val serverUrl = form.address
    val modePair = form.pairing
    val pairCode = form.code
    val enabled = !busy && !form.scanning
    var username by remember(modePair) { mutableStateOf("") }
    var password by remember(modePair, serverUrl) { mutableStateOf("") }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(YangXiaColors.Ground)
            .verticalScroll(rememberScrollState())
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("养夏跟练 · 连接服务端", fontSize = 22.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.Ink)
        Card(
            colors = CardDefaults.cardColors(containerColor = YangXiaColors.InhaleSoft),
            shape = RoundedCornerShape(14.dp),
            elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
        ) {
            Text(
                "未经专业审核，不是医学建议，不能替代医生的判断",
                modifier = Modifier.fillMaxWidth().padding(12.dp),
                fontSize = 13.sp,
                color = YangXiaColors.InhaleInk,
            )
        }

        if (!error.isNullOrBlank()) {
            Card(
                colors = CardDefaults.cardColors(containerColor = YangXiaColors.DangerSoft),
                shape = RoundedCornerShape(14.dp),
                elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
            ) {
                Text(error, modifier = Modifier.fillMaxWidth().padding(12.dp), fontSize = 13.sp, color = YangXiaColors.Danger)
            }
        }
        if (!message.isNullOrBlank()) {
            Card(
                colors = CardDefaults.cardColors(containerColor = YangXiaColors.AccentSoft),
                shape = RoundedCornerShape(14.dp),
                elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
            ) {
                Text(message, modifier = Modifier.fillMaxWidth().padding(12.dp), fontSize = 13.sp, color = YangXiaColors.AccentStrong)
            }
        }

        Card(
            colors = CardDefaults.cardColors(containerColor = YangXiaColors.Surface),
            shape = RoundedCornerShape(18.dp),
            border = BorderStroke(1.dp, YangXiaColors.CardLine),
            elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
        ) {
            Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = serverUrl,
                    onValueChange = form::editAddress,
                    enabled = enabled,
                    label = { Text("服务端地址（优先使用 HTTPS）") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                HttpTrustControls(serverUrl, trust, enabled, onReviewHttp, connecting = true)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text("允许 Tailscale (100.64/10) 明文", fontSize = 13.sp, color = YangXiaColors.Ink2)
                    Switch(
                        checked = allowTailscale,
                        enabled = enabled,
                        onCheckedChange = onToggleTailscale,
                    )
                }

                EntryBrowser(serverUrl, enabled)

                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(selected = modePair, enabled = enabled, onClick = { form.selectMode(true) }, label = { Text("扫码 / 绑定码") })
                    FilterChip(selected = !modePair, enabled = enabled, onClick = { form.selectMode(false) }, label = { Text("账号密码") })
                }

                Text(
                    if (modePair) "在网页「家庭与档案」选原代号，点“手机扫码绑定”。同一台手机可直接粘贴绑定码，只连接这一份档案。"
                    else "用这个家庭站点的本人账号登录，选择原档案。连好后到“今天”刷新，核对代号和日期。",
                    fontSize = 14.sp, lineHeight = 20.sp, color = YangXiaColors.Ink2,
                )
                if (modePair) {
                    OutlinedButton(
                        enabled = enabled,
                        onClick = onRequestQrScan,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("扫描网页端 5 分钟配对二维码")
                    }
                    if (form.problem.isNotEmpty()) Text(form.problem, color = YangXiaColors.Danger)
                    OutlinedTextField(
                        value = pairCode,
                        onValueChange = form::editCode,
                        enabled = enabled,
                        label = { Text("或粘贴配对码") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Button(
                        onClick = { onLoginPairCode(serverUrl, pairCode) },
                        enabled = enabled && serverUrl.isNotBlank() && pairCode.isNotBlank(),
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.Accent),
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    ) {
                        Text(if (busy) "绑定中..." else "绑定此档案设备", fontWeight = FontWeight.Bold)
                    }
                } else {
                    OutlinedTextField(
                        value = username,
                        enabled = enabled,
                        onValueChange = { username = it },
                        label = { Text("用户名") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = password,
                        enabled = enabled,
                        onValueChange = { password = it },
                        label = { Text("密码") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Button(
                        onClick = { onLoginPassword(serverUrl, username, password) },
                        enabled = enabled && serverUrl.isNotBlank() && username.isNotBlank() && password.isNotBlank(),
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = YangXiaColors.Accent),
                        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    ) {
                        Text(if (busy) "登录中..." else "登录", fontWeight = FontWeight.Bold)
                    }
                }
            }
        }
        OutlinedButton(
            onClick = onOpenReminders,
            enabled = enabled,
            shape = RoundedCornerShape(14.dp),
            border = BorderStroke(1.dp, YangXiaColors.Line),
            modifier = Modifier.fillMaxWidth().heightIn(min = 46.dp),
        ) {
            Text("通知、闹钟与省电设置", color = YangXiaColors.Ink)
        }
        Spacer(Modifier.height(12.dp))
    }
}
