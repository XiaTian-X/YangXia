package com.yangxia.app.ui.screens

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.yangxia.app.network.serverBase
import com.yangxia.app.ui.theme.YangXiaColors as C

// 不调用登录、扫码、网络或管理接口。浏览器无法继承 App 对明文地址的逐请求核验。
internal fun entryBrowserUrl(address: String): String? =
    serverBase(address)?.takeIf { it.startsWith("https://") }?.let { "$it/#/open" }

/** 只让可处理普通 HTTPS 网页的浏览器打开，不把站点交给仅声明该域名的应用。 */
internal fun installedBrowser(context: Context): ((String) -> Boolean)? = runCatching {
    val pm = context.packageManager
    val web = Intent(Intent.ACTION_VIEW, Uri.parse("https://")).addCategory(Intent.CATEGORY_BROWSABLE)
    val browsers = pm.queryIntentActivities(web, PackageManager.MATCH_DEFAULT_ONLY)
        .filter { it.activityInfo.exported }
        .map { it.activityInfo.packageName }.distinct()
    if (browsers.isEmpty()) return null
    val preferred = web.resolveActivity(pm)?.packageName?.takeIf { it in browsers }
    fun launch(url: String): Boolean = runCatching {
        fun target(pkg: String) = Intent(Intent.ACTION_VIEW, Uri.parse(url))
            .addCategory(Intent.CATEGORY_BROWSABLE).setPackage(pkg)
        val intent = when {
            preferred != null -> target(preferred)
            browsers.size == 1 -> target(browsers.single())
            else -> Intent.createChooser(target(browsers.first()), "选择浏览器")
                .putExtra(Intent.EXTRA_INITIAL_INTENTS, browsers.drop(1).map(::target).toTypedArray())
        }
        context.startActivity(intent)
        true
    }.getOrDefault(false)
    ::launch
}.getOrNull()

@Composable
internal fun EntryBrowser(
    address: String,
    enabled: Boolean,
    findBrowser: (Context) -> ((String) -> Boolean)? = ::installedBrowser,
) {
    val context = LocalContext.current
    val url = remember(address) { entryBrowserUrl(address) }
    var show by remember(address, enabled) { mutableStateOf(false) }
    var failed by remember(address) { mutableStateOf(false) }
    val browser = if (url == null) null else remember(context) { findBrowser(context) }
    val canOpen = url != null && browser != null && !failed
    Column(
        Modifier.fillMaxWidth().background(C.InhaleSoft, RoundedCornerShape(14.dp)).padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Text("以前建过档，但还没开始第 1 周？", fontWeight = FontWeight.Bold, color = C.InhaleInk)
        Text("请先在网页补办。提前登录 App 或扫码绑定可能会让这份档案无法自行补办。", color = C.InhaleInk, fontSize = 14.sp)
        OutlinedButton(
            onClick = { show = true }, enabled = enabled,
            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("entry-guide"),
        ) {
            Text(if (canOpen) "在手机浏览器补办" else "查看网页办理方法", color = C.InhaleInk)
        }
    }
    if (show) AlertDialog(
        onDismissRequest = { show = false },
        title = { Text(if (canOpen) "请核对养夏网页地址" else "如何在网页补办") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (canOpen) {
                    Text(url.removeSuffix("/#/open"), fontWeight = FontWeight.SemiBold, modifier = Modifier.testTag("entry-address"))
                    Text("确认这是你平常使用的养夏站点再打开。浏览器需要单独核对账号，App 不会自动登录或绑定。")
                } else {
                    Text(when {
                        failed || url != null -> "未能打开浏览器，请改用手机或电脑上的浏览器。"
                        serverBase(address)?.startsWith("http://") == true ->
                            "浏览器不能沿用 App 的明文连接保护。网页补办无需给 App 开通明文许可。"
                        else -> "可以在上方填写完整的 HTTPS 服务端地址，再点“在手机浏览器补办”。"
                    })
                    Text("也可以直接用手机或电脑打开平常使用的可信养夏网页，无需登录 App 或扫码。")
                }
                Text("核对网页账号和原档代号，打开“家庭与档案 → 这份档案的设置”。代管档案请有管理权限的家人与你当面办理。")
                Text("两项都缺，点“补办入门和年度复评”或“继续补办”。只缺入门，点“继续入门评估”或“重新确定首次开始日”。如提示先重新筛查，保存后回到原档。")
                Text("找不到原档或看到“创建管理员”时，请先核对站点和账号，别重新建档。", color = C.WarnInk)
            }
        },
        confirmButton = {
            if (canOpen) {
                TextButton(
                    enabled = enabled, modifier = Modifier.testTag("entry-open"),
                    onClick = {
                        if (browser(url)) show = false else failed = true
                    },
                ) { Text("确认地址并打开") }
            } else TextButton({ show = false }) { Text("知道了") }
        },
        dismissButton = {
            if (canOpen) TextButton({ show = false }) { Text("返回核对") }
        },
    )
}
