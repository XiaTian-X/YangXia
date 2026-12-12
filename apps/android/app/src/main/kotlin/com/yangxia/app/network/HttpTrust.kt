package com.yangxia.app.network

import android.content.Context
import android.content.SharedPreferences
import com.yangxia.app.security.commitChecked
import java.io.IOException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okio.ByteString.Companion.encodeUtf8

private fun Char.ambiguous() = isISOControl() || isWhitespace() || category == CharCategory.FORMAT

/** 手输、扫码、老会话和实际请求共用。拒绝 OkHttp 会宽容修正的歧义写法，保留反代基路径。 */
internal fun serverBase(raw: String): String? {
    val text = raw.trim(' ')
    if (!text.startsWith("http://", true) && !text.startsWith("https://", true)) return null
    if (text.any { it.ambiguous() || it in "\\?#" }) return null
    val authority = text.substringAfter("://").substringBefore('/')
    if (authority.isEmpty() || '@' in authority || '%' in authority || authority.endsWith(':')) return null
    val url = text.trimEnd('/').toHttpUrlOrNull() ?: return null
    if (url.host.startsWith('.') || ".." in url.host) return null
    // 不接受系统解析器可能另作解释的缩写或带前导零的数字地址。
    if (url.host.all { it.isDigit() || it == '.' }) {
        val parts = url.host.split('.')
        if (parts.size != 4 || parts.any { it.toIntOrNull()?.takeIf { n -> n in 0..255 }?.toString() != it }) return null
    }
    val path = text.substringAfter("://").substringAfter('/', "").trimEnd('/')
    if (path.isNotEmpty()) {
        // 点段（含转义形式）会在解析时折叠，不能把另一条路径误当成已经确认的基路径。
        val segments = url.pathSegments
        if (segments.size != path.count { it == '/' } + 1 || segments.any { segment ->
                segment.isEmpty() || segment.any { it.ambiguous() || it in "/\\?#%\uFFFD" }
            }) return null
    }
    return url.toString().trimEnd('/')
}

internal class HttpApprovalRequired : IOException("未允许此地址使用明文 HTTP。请核对服务端地址，或暂时离线。")

private fun digest(base: String) = base.encodeUtf8().sha256().hex()

/** 每次写入都换一个实例。撤销又批准同一地址，也不会放行之前排队的请求。 */
internal class HttpTrustState(private val hash: String?, val remembered: Boolean = hash != null) {
    fun allows(base: String): Boolean {
        val normalized = serverBase(base) ?: return false
        return normalized.startsWith("https://") || (hash != null && hash == digest(normalized))
    }
}

/** 设备上只记一个地址的摘要，与账号、绑定和健康告知分开。界面、服务和重建的仓库共用。 */
internal class HttpTrust internal constructor(private val preferences: () -> SharedPreferences) {
    companion object {
        private const val HASH = "base_sha256"
        private const val STAMP = "stamp"
        private var device: HttpTrust? = null

        @Synchronized
        operator fun invoke(context: Context): HttpTrust {
            val app = context.applicationContext
            return device ?: HttpTrust { app.getSharedPreferences("yangxia_http_trust", Context.MODE_PRIVATE) }
                .also { device = it }
        }
    }

    private val current = MutableStateFlow(try {
        HttpTrustState(preferences().all[HASH] as String?)
    } catch (_: Exception) {
        HttpTrustState(null, remembered = true)
    })
    val state = current.asStateFlow()

    fun approve(base: String): Boolean {
        val normalized = serverBase(base)?.takeIf { it.startsWith("http://") } ?: return false
        return persist(digest(normalized))
    }

    fun forget(): Boolean = persist(null)

    @Synchronized
    private fun persist(hash: String?): Boolean {
        // 先中止旧许可。commit 失败也可能已改内存，不能重读它放行，保留清除入口。
        current.value = HttpTrustState(null, remembered = true)
        try {
            val prefs = preferences()
            // null 删除旧摘要。翻转一位使同值重试也会实际写盘，确认成功后才发布许可。
            val stamp = prefs.all[STAMP] != true
            prefs.commitChecked {
                putString(HASH, hash)
                putBoolean(STAMP, stamp)
            }
        } catch (_: Exception) {
            return false
        }
        current.value = HttpTrustState(hash)
        return true
    }

    fun check(base: String, expected: HttpTrustState) {
        if (base.startsWith("https://")) return
        if (current.value !== expected || !expected.allows(base)) throw HttpApprovalRequired()
    }
}
