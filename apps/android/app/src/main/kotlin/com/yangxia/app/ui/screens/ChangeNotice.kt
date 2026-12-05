package com.yangxia.app.ui.screens

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.yangxia.app.consent.ConsentStep
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.network.ChangeNoticeDto
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.ownerOrNull
import com.yangxia.app.security.sameAccess
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/** 换版的确认从服务端逐条取。独立于当前课的首次阅读，不缓存未提交的勾选。 */
@Composable
fun ChangeNoticeButton(repo: YangXiaRepository, creds: AuthCredentials, profileId: String, code: String) {
    key(creds.serverUrl, creds.token, profileId, creds.ownerOrNull(profileId)) {
        var open by remember { mutableStateOf(false) }
        OutlinedButton({ open = true }, modifier = Modifier.fillMaxWidth()) { Text("换场地或年龄段的告知") }
        if (open) ChangeNoticeDialog(repo, creds, profileId, code) { open = false }
    }
}

@Composable
private fun ChangeNoticeDialog(repo: YangXiaRepository, creds: AuthCredentials, profileId: String, code: String, close: () -> Unit) {
    val scope = rememberCoroutineScope()
    var data by remember { mutableStateOf<ChangeNoticeDto?>(null) }
    var busy by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf("") }
    fun load(product: String? = null, confirm: Boolean = false) {
        if (busy) return
        busy = true
        problem = ""
        scope.launch {
            try {
                val selected = repo.prefsStore.prefsFlow.first().activeProfileId.ifBlank { creds.boundProfileId.orEmpty() }
                check(selected == profileId && repo.tokenStore.loadCredentials()?.sameAccess(creds, profileId) == true)
                val result = repo.changeNotice(creds, profileId, product, if (confirm) checkNotNull(data) else null)
                check(result.profileId == profileId && result.product == product &&
                    repo.tokenStore.loadCredentials()?.sameAccess(creds, profileId) == true)
                data = result
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                data = null
                problem = if (e is ApiHttpException && e.status in listOf(403,409,422)) e.message
                    else "没能核对换版告知。请检查网络、当前档案和家里服务端的版本，再重新查看。"
            } finally { busy = false }
        }
    }
    LaunchedEffect(Unit) { load() }
    Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize().safeDrawingPadding()) {
            val view = data
            val need = view?.need
            val notice = need?.notice
            if (view?.product != null && need != null && need.by == "本人" && need.canConfirm && notice != null &&
                notice.audience == "本人" && notice.kind == need.kind && notice.scope == "训练" &&
                notice.text.isNotBlank() && notice.version.isNotBlank()) {
                key(view.product, view.version) {
                    ConsentScreen(
                        profileCode = "$code · 换到${view.product}", profileId = profileId,
                        step = ConsentStep(notice.kind, notice.version, notice.text), index = 0, total = 1,
                        mode = ConsentMode.RECORD, big = view.age == "a65", busy = busy, error = null,
                        onConfirm = { load(view.product, true) }, onBack = close,
                    )
                }
            } else {
                Column(Modifier.verticalScroll(rememberScrollState()).padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("$code · 换版告知", style = MaterialTheme.typography.titleLarge)
                    when {
                        problem.isNotEmpty() -> Text(problem)
                        busy -> Text("正在核对…")
                        view?.product != null -> {
                            Text(view.product)
                            Text(when {
                                need == null -> "这一版所需告知已齐。请回网页核对评估和开段条件。"
                                need.by == "监护人" -> "请监护人自己在网页确认，再回来查看。"
                                else -> "请本人使用自己的账号或绑定本档案的手机查看。"
                            })
                        }
                        view != null -> {
                            Text(if (view.products.isEmpty()) "现在没有适用的其他成品。" else "选网页上准备换到的成品。只记录本人确认，换版仍须回网页办理。")
                            view.products.forEach { p -> OutlinedButton({ load(p) }) { Text(p) } }
                        }
                    }
                    TextButton(close) { Text("返回设置") }
                }
            }
        }
    }
}
