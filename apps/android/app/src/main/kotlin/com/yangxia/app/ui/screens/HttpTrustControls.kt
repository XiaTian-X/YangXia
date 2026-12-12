package com.yangxia.app.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.network.HttpTrustState
import com.yangxia.app.network.serverBase
import com.yangxia.app.ui.AppScreen
import com.yangxia.app.ui.HttpReview
import com.yangxia.app.ui.theme.YangXiaColors

@Composable
internal fun HttpTrustControls(address: String, trust: HttpTrustState, enabled: Boolean, review: (Boolean) -> Unit, connecting: Boolean = false) {
    val base = serverBase(address)
    if (base?.startsWith("http://") == true) {
        if (trust.allows(base)) {
            Text(if (connecting) "此地址已允许明文 HTTP。请核对后手动登录或绑定。" else "此地址已允许明文 HTTP，仅在可信网络使用。", color = YangXiaColors.Ink2, fontSize = 13.sp)
        } else {
            Text("此地址尚未获准使用明文 HTTP。请先核对地址。", color = YangXiaColors.Danger, fontSize = 14.sp)
            OutlinedButton({ review(false) }, enabled = enabled, modifier = Modifier.fillMaxWidth().testTag("http-review")) {
                Text("核对明文地址")
            }
        }
    }
    if (trust.remembered) ForgetHttpButton(enabled) { review(true) }
}

@Composable
internal fun ForgetHttpButton(enabled: Boolean, onClick: () -> Unit) {
    TextButton(onClick, enabled = enabled, modifier = Modifier.testTag("http-forget")) {
        Text("清除本机已记住的 HTTP 许可")
    }
}

@Composable
internal fun HttpTrustDialog(prompt: HttpReview, resolve: (HttpReview, Boolean) -> Unit) {
    val forget = prompt.base == null
    val offline = !forget && prompt.screen == AppScreen.TODAY
    AlertDialog(
        onDismissRequest = { resolve(prompt, false) },
        title = { Text(if (forget) "清除明文许可？" else "允许明文 HTTP 连接？") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                if (forget) {
                    Text("清除后，本机不再向原地址发送新的 HTTP 请求。已发出的请求无法收回。登录信息、待传记录和限制会保留。")
                } else {
                    Text(checkNotNull(prompt.base), color = YangXiaColors.Ink, modifier = Modifier.testTag("http-address"))
                    Text("明文连接可能让网络中的人读取或篡改密码、配对码、登录令牌和练习记录。请优先使用 HTTPS。", color = YangXiaColors.Danger)
                    Text("请核对完整地址，只在可信网络使用。本机只记住最近一次允许的 HTTP 地址，退出后仍有效。可在连接页或设置中清除。")
                    Text(when (prompt.screen) {
                        AppScreen.CONNECT -> "确认后还需手动登录或绑定。"
                        AppScreen.LOST -> "允许后将联网核验原登录。取消后仍须暂停。"
                        else -> "允许后将联网刷新并尝试补传。"
                    })
                }
                if (prompt.failed) Text("未能保存更改。本次已暂停明文连接，请在重启前重试。", color = YangXiaColors.Danger)
            }
        },
        confirmButton = {
            TextButton({ resolve(prompt, true) }, enabled = !prompt.saving, modifier = Modifier.testTag("http-confirm")) {
                Text(if (forget) "确认清除" else "信任此地址")
            }
        },
        dismissButton = {
            TextButton({ resolve(prompt, false) }, enabled = !prompt.saving, modifier = Modifier.testTag("http-cancel")) {
                Text(if (offline) "暂时离线" else "取消")
            }
        },
    )
}
