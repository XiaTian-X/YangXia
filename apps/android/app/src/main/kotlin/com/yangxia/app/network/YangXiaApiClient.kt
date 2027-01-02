package com.yangxia.app.network

import com.yangxia.app.data.PlaybackPreferences
import com.yangxia.app.data.PlaybackSnapshot
import com.yangxia.app.data.VoiceScripts
import com.yangxia.app.security.MobileIdentity

import com.yangxia.app.BuildConfig
import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.consent.MobileConsentResponse
import com.yangxia.app.player.PlayerPlanResultDto
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.suspendCancellableCoroutine
import com.yangxia.app.security.AuthCredentials
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okhttp3.RequestBody.Companion.toRequestBody
import okio.BufferedSink
import java.io.IOException
import java.net.Proxy
import java.net.ProxySelector
import java.net.SocketAddress
import java.net.URI
import java.util.concurrent.TimeUnit

@Serializable
data class ChangeNeedDto(
    val kind: String, val by: String, val canConfirm: Boolean,
    val notice: com.yangxia.app.consent.ConsentNoticeDto? = null,
)

@Serializable
data class ChangeNoticeDto(
    val profileId: String, val version: Int, val products: List<String>,
    val product: String? = null, val age: String? = null, val need: ChangeNeedDto? = null,
)

class ApiHttpException(
    val status: Int,
    val code: String,
    override val message: String,
    /** 服务端给的 details（比如要升到哪一版）。 */
    val details: JsonObject? = null,
) : IOException(message) {
    /** 登录失效、档案删了、设备被下线：只认养夏服务端的这几个码（反代、别的服务回的 401 不算）。 */
    val isAuthLost: Boolean get() = status == 401 && code in AUTH_LOST_CODES

    /** 这一版太旧，要先装新版（取课、配对、登录会收到；交练习记录不会）。 */
    val isUpgradeRequired: Boolean get() = status == 426 && code == "UPGRADE_REQUIRED"

    val minVersionCode: Int? get() = runCatching { details?.get("minAndroidVersionCode")?.jsonPrimitive?.int }.getOrNull()

    private companion object {
        val AUTH_LOST_CODES = setOf("SESSION_INVALID", "SESSION_EXPIRED", "SESSION_REVOKED", "UNAUTHENTICATED")
    }
}

// 老站点对协议 2 的清单请求也回 404。新站点的明确拒绝、单个文件失效均另行处理。
internal fun needsVoiceServerUpdate(clip: VoiceBinding?, status: Int, protocol: String?) =
    clip == null && status == 404 && protocol != "2"

/** 健康检查只回 ok（不透露有没有初始化、模板版本）。 */
@Serializable
data class HealthResponse(
    val ok: Boolean = false,
)

/** 有没有初始化：needsSetup = true 表示还没有管理员（要用启动日志里的一次性初始化口令在网页上建）。 */
@Serializable
data class SetupStatusResponse(
    val needsSetup: Boolean = true,
)

@Serializable
data class MobileSession(val kind: String, val boundProfileId: String? = null, val id: String? = null)

@Serializable
data class IdentityResponse(val mobileIdentity: MobileIdentity, val session: MobileSession)

@Serializable
data class LoginResponse(
    val mobileIdentity: MobileIdentity,
    val ok: Boolean = false,
    val token: String = "",
    val sessionId: String = "",
    val expiresAt: String = "",
)

@Serializable
data class PairResponse(
    val mobileIdentity: MobileIdentity,
    val ok: Boolean = false,
    val token: String = "",
    val sessionId: String = "",
    val profileId: String = "",
    val profileCode: String = "",
    val expiresAt: String = "",
)

@Serializable
data class MobileActiveCourseDto(
    val id: String,
    val courseId: String = "",
    val segment: Int = 1,
    val week: Int = 1,
    val day: String = "",
    val half: Boolean = false,
    /** 阶段 9：一天拆成几部分时第几部分、一共几部分（旧服务端没有，按 1 / 1）。 */
    val part: Int = 1,
    val parts: Int = 1,
    val snapshotHash: String = "",
    val updatedAt: String = "",
    /** 保留服务端原始 JSON 信封，避免 DTO 往返重序列化剥离 coaching.floor 等安全字段。 */
    val envelope: JsonObject,
    val batchId: String = "",
    val variant: String = "",
)

@Serializable
data class MobileInvalidatedCourseDto(
    val id: String,
    val courseId: String = "",
    val segment: Int = 1,
    val week: Int = 1,
    val day: String = "",
    val half: Boolean = false,
    /** 阶段 9：一天拆成几部分的，作废的是第几部分。 */
    val part: Int = 1,
    val parts: Int = 1,
    val invalidatedReason: String? = null,
    val updatedAt: String = "",
    val displayTitle: String? = null,
)

@Serializable
data class MobileTodayProfileDto(
    val grantId: String = "",
    val grantChanged: Boolean = true,
    val id: String = "",
    val code: String = "",
    val age: String = "",
    val stage: String = "",
    val product: String = "",
    val timezone: String = "",
    val week: Int? = null,
    val version: Int = 1,
    val hasConflict: Boolean = false,
    val conflict: JsonObject? = null,
    /** 阶段 9：现在这一周是培训期第几遍、或者用完次数以后保留提示的周；不是培训期是 null。 */
    val training: MobileTrainingWeekDto? = null,
)

@Serializable
data class MobileTrainingWeekDto(
    val segment: Int = 0,
    val week: Int = 0,
    val attempt: Int = 0,
    val afterMax: Boolean = false,
)

@Serializable
data class MobileTodayResponse(
    val declaration: String = "未经专业审核，不是医学建议，不能替代医生的判断",
    val profile: MobileTodayProfileDto = MobileTodayProfileDto(),
    val supported: Boolean = true,
    val message: String? = null,
    val playback: JsonObject? = null,
    val activeCourses: List<MobileActiveCourseDto> = emptyList(),
    val invalidatedCourses: List<MobileInvalidatedCourseDto> = emptyList(),
    /** 安全与适配 S1：缺确认、本人撤回了，不给课，写缺哪几条和告知全文；没拦是 null。 */
    val consentRequired: ConsentStatusDto? = null,
    /** 不拦课、但可以顺便重新确认的（换了大模型服务商）。 */
    val consentSuggested: ConsentStatusDto? = null,
    val canCollectDayEvents: Boolean = false,
    val serverNow: String? = null,
    val readiness: JsonObject? = null,
    val screeningRequired: Boolean = false,
    val dayState: JsonObject? = null,
    /** 服务端只给办理方向，不下发评估和具体缺项。 */
    val entryAction: String? = null,
    /** 可缺省的网页指路。单独解析，未知提示不影响原有取课和安全限制。 */
    val reviewGuide: JsonElement? = null,
    /** 仅本次取今天可用的日期提示，不参与判断课程资格。 */
    val scheduleNotice: JsonElement? = null,
)

@Serializable
data class MobileProfileListItem(
    val grantId: String,
    val grantChanged: Boolean,
    val id: String,
    val code: String,
    val age: String,
    val stage: String = "",
    val product: String,
    val version: Int? = null,
    val hasWorkoutCourses: Boolean = true,
    val hasConflict: Boolean = false,
    val playback: JsonObject? = null,
)

@Serializable
data class MotionBatchClipDto(
    val hash: String = "",
    val clip: JsonElement,
)

@Serializable
data class MotionsBatchResponse(
    val templateVersion: String = "",
    val clips: Map<String, MotionBatchClipDto> = emptyMap(),
    val unchanged: List<String> = emptyList(),
    val missing: List<String> = emptyList(),
)

@Serializable
data class SessionSyncResponse(
    val ok: Boolean = false,
    val status: String = "",
    val id: String? = null,
    val hasConflict: Boolean = false,
    val timezone: String? = null,
    val profileVersion: Int? = null,
    val activeCourseRecordIds: List<String>? = null,
    val canCollectDayEvents: Boolean = false,
    val screeningRequired: Boolean = false,
    val readiness: JsonObject? = null,
    val serverNow: String? = null,
    val dayState: JsonObject? = null,
    // 旧服务端没有当前有效行清单。收到限制信号或幂等回应后，需要重新取今天的课。
    val safetyOnly: Boolean = false,
    val staleCourse: Boolean = false,
    val invalidatedCourses: List<JsonElement> = emptyList(),
    val receiptOnly: Boolean = false,
    val receiptKind: String? = null,
    val receiptRequestId: String? = null,
    val receiptProfileId: String? = null,
    val receiptStartEventId: String? = null,
    val recheckRequired: Boolean = false,
)

@OptIn(ExperimentalSerializationApi::class)
class YangXiaApiClient internal constructor(
    private val allowTailscale: () -> Boolean,
    private val httpTrust: HttpTrust,
    dns: Dns = Dns.SYSTEM,
    private val versionCode: Int = BuildConfig.VERSION_CODE,
    /** 带着令牌的请求收到登录失效（哪个接口都一样）：不靠每个调用的地方记得处理。 */
    private val onAuthLost: suspend (serverUrl: String, token: String) -> Unit = { _, _ -> },
    private val json: Json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
    },
) {
    private val safeDns = SafePrivateNetDns(allowTailscale, dns)

    /** 局域网明文 HTTP 请求绝不经由系统 HTTP 代理转发，防止不可信 Wi-Fi 代理窃取 Bearer Token。 */
    internal val cleartextNoProxySelector: ProxySelector = object : ProxySelector() {
        private val systemDefault = ProxySelector.getDefault()
        override fun select(uri: URI?): List<Proxy> {
            if (uri?.scheme.equals("http", ignoreCase = true)) {
                return listOf(Proxy.NO_PROXY)
            }
            return runCatching { systemDefault?.select(uri) }.getOrNull().orEmpty().ifEmpty { listOf(Proxy.NO_PROXY) }
        }
        override fun connectFailed(uri: URI?, sa: SocketAddress?, ioe: IOException?) {
            runCatching { systemDefault?.connectFailed(uri, sa, ioe) }
        }
    }

    private val httpsClient = OkHttpClient.Builder()
        .dns(dns)
        .proxySelector(cleartextNoProxySelector)
        .addInterceptor(SafePrivateNetAppInterceptor(safeDns))
        .addNetworkInterceptor(SafePrivateNetNetworkInterceptor(allowTailscale, safeDns))
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .build()

    // 只有 HTTP 才使用私网解析缓存。同名服务改用 HTTPS 后不再沿用旧地址或私网限制。
    private val httpClient = httpsClient.newBuilder().dns(safeDns).build()

    private val UUID_RE = Regex("^[0-9a-fA-F-]{36}$")
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    // 登录、配对、本人确认与偏好保存每次只发送一次。408、503 也不能由网络层重交。
    private class SingleUseBody(private val body: RequestBody) : RequestBody() {
        override fun contentType() = body.contentType()
        override fun contentLength() = body.contentLength()
        override fun writeTo(sink: BufferedSink) = body.writeTo(sink)
        override fun isOneShot() = true
    }

    private fun buildUrl(base: String, pathSegments: List<String>, query: Map<String, String>) = base.toHttpUrl().newBuilder().let { b ->
        for (seg in pathSegments) b.addPathSegment(seg)
        for ((k, v) in query) b.addQueryParameter(k, v)
        b.build()
    }

    private suspend fun executeJson(
        serverUrl: String,
        pathSegments: List<String>,
        query: Map<String, String> = emptyMap(),
        method: String = "GET",
        token: String? = null,
        bodyJson: String? = null,
        grant: String? = null,
        singleUse: Boolean = false,
        receipt: Boolean = false,
        approval: HttpTrustState = httpTrust.state.value,
    ): String = withContext(Dispatchers.IO) {
        val reqBuilder = requestBuilder(serverUrl, pathSegments, query, grant, token, approval)
        if (receipt) reqBuilder.header("X-YangXia-Receipt", "1")
        when (method.uppercase()) {
            "GET" -> reqBuilder.get()
            "POST", "PATCH" -> {
                val body = (bodyJson ?: "{}").toRequestBody(jsonMedia)
                reqBuilder.method(method.uppercase(), if (singleUse) SingleUseBody(body) else body)
            }
            "DELETE" -> reqBuilder.delete(bodyJson?.toRequestBody(jsonMedia))
        }
        val request = reqBuilder.build()
        client(request).newCall(request).execute().use { resp ->
            if (!resp.isSuccessful) apiFailure(resp, serverUrl, token)
            resp.body?.string().orEmpty()
        }
    }

    private fun client(request: Request) = if (request.url.isHttps) httpsClient else httpClient

    private fun requestBuilder(
        serverUrl: String, pathSegments: List<String>, query: Map<String, String>,
        grant: String?, token: String?, approval: HttpTrustState,
    ): Request.Builder {
        // 旧登录按原始 serverUrl 核对失效和迁移，只有请求地址与 HTTP 许可用规范化结果。
        val base = requireNotNull(serverBase(serverUrl)) { "服务端地址无效，请核对地址" }
        httpTrust.check(base, approval)
        val url = buildUrl(base, pathSegments, query)
        // 每个请求带客户端版本：太旧的版本服务端不给课（看不到安全须知的确认）
        val reqBuilder = Request.Builder().url(url).header("X-YangXia-Client", "android/$versionCode").header("X-YangXia-Course", "4")
            .header("X-YangXia-Identity", "1")
            .header("X-YangXia-Calendar", "1")
            .header("X-YangXia-Activities", "1")
            .header("X-YangXia-Recovery", "1")
            .header("X-YangXia-Teen-Safety", "1")
            .header("X-YangXia-Speech", "1")
        if (!url.isHttps) reqBuilder.tag(HttpRequestApproval::class.java, HttpRequestApproval(url, httpTrust, approval))
        if (grant != null) reqBuilder.header("X-YangXia-Grant", grant)
        if (!token.isNullOrBlank()) {
            reqBuilder.header("Authorization", "Bearer $token")
        }
        return reqBuilder
    }

    private suspend fun apiFailure(resp: Response, serverUrl: String, token: String?): Nothing {
        // 错误正文中断时也保留拒绝状态。私人音频端点绝不把整个文件当作错误文本读入内存。
        val raw = runCatching { resp.peekBody(64 * 1024L).string() }.getOrDefault("")
        var code = "HTTP_${resp.code}"
        var message = "服务端返回错误 (${resp.code})"
        var details: JsonObject? = null
        runCatching {
            val obj = json.parseToJsonElement(raw).jsonObject
            obj["code"]?.jsonPrimitive?.content?.let { code = it }
            obj["message"]?.jsonPrimitive?.content?.let { message = it }
            details = obj["details"] as? JsonObject
        }
        val err = ApiHttpException(resp.code, code, message, details)
        if (err.isAuthLost && !token.isNullOrBlank()) onAuthLost(serverUrl, token)
        throw err
    }

    internal suspend fun voiceManifest(login: AuthCredentials, id: String, timbre: String? = null): VoiceManifest {
        val bytes = voiceRequest(login, id, listOf("api","mobile","profiles",id,"voices"), null, timbre)
        return json.decodeFromString(VoiceManifest.serializer(), bytes.decodeToString())
    }

    internal suspend fun shortManifest(login: AuthCredentials, id: String): OnlineShortManifest {
        val bytes = voiceRequest(login, id, listOf("api","mobile","profiles",id,"voice-packs"), null, packRequest = true)
        return json.decodeFromString(OnlineShortManifest.serializer(), bytes.decodeToString(throwOnInvalidSequence = true))
    }

    internal suspend fun shortFile(login: AuthCredentials, id: String, clip: OnlineShortBinding): ByteArray {
        require(clip.valid())
        return voiceRequest(login, id, listOf("api","mobile","courses",clip.courseRecordId,"voice-pack"),
            null, packRequest = true, short = clip)
    }

    internal suspend fun voicePlan(login: AuthCredentials, id: String, choices: List<VoicePlanChoice>): VoiceManifest {
        val bytes = voiceRequest(login, id, listOf("api","mobile","profiles",id,"voice-plan"), null,
            plan = json.encodeToString(VoicePlanRequest.serializer(), VoicePlanRequest(choices)))
        val manifest = json.decodeFromString(VoiceManifest.serializer(), bytes.decodeToString(throwOnInvalidSequence = true))
        check(manifest.supportsPlan && manifest.voices.all { v ->
            choices.any { it.courseRecordId == v.courseRecordId && it.snapshotHash == v.snapshotHash &&
                it.timbre == v.requestedTimbre && (v.shortRevision == null || it.shortRevision == v.shortRevision) }
        })
        return manifest
    }

    internal suspend fun voiceFile(login: AuthCredentials, id: String, clip: VoiceBinding, timbre: String? = null): ByteArray =
        voiceRequest(login, id, listOf("api","mobile","courses",clip.courseRecordId,"voice"), clip, clip.requestedTimbre ?: timbre)

    /** 走和取课相同的地址、凭据及明文许可，只接收受限响应。关闭或换人也要中止在途读取。 */
    private suspend fun voiceRequest(
        login: AuthCredentials, id: String, path: List<String>, clip: VoiceBinding?, timbre: String? = null,
        packRequest: Boolean = false, short: OnlineShortBinding? = null, plan: String? = null,
    ): ByteArray = withContext(Dispatchers.IO) {
        val expectedBytes = if (clip == null) short?.fileBytes else {
            val spec = requireNotNull(VoiceScripts.byId(clip.scriptId)) { "未登记的受控稿本" }
            require(clip.wavBytes == spec.wavBytes) { "录音字节数与受控稿本不符" }
            spec.wavBytes
        }
        val request = requestBuilder(login.serverUrl, path, emptyMap(), login.grants.getValue(id),
            login.token, httpTrust.state.value).header("X-YangXia-Voice", "2")
            .header("Cache-Control", "no-store").apply {
                if (packRequest) {
                    header("X-YangXia-Voice-Pack", "1")
                    if (short == null) header("X-YangXia-Voice-Blocks", "1")
                }
                else header("X-YangXia-Voice-Plan", "1")
                if (short != null) {
                    header("X-YangXia-Voice-Revision", short.revision)
                    header("X-YangXia-Voice-Permission", short.permission)
                    header("X-YangXia-Voice-Snapshot", short.snapshotHash)
                }
                if (plan != null) post(plan.toRequestBody(jsonMedia))
                if (clip?.pairingId != null) {
                    header("X-YangXia-Short-Revision", requireNotNull(clip.shortRevision))
                    header("X-YangXia-Voice-Pairing", clip.pairingId)
                }
                if (VoiceScripts.isValidTimbre(timbre)) {
                    header("X-YangXia-Voice-Timbre", timbre!!)
                }
                if (clip != null) {
                    header("X-YangXia-Voice-Revision", clip.revision)
                    header("X-YangXia-Voice-Permission", clip.permission)
                    header("X-YangXia-Voice-Snapshot", clip.snapshotHash)
                    header("X-YangXia-Voice-Script", clip.scriptId)
                }
            }.build()
        val call = client(request).newCall(request)
        call.execute().use { resp ->
            if (packRequest && resp.header("X-YangXia-Voice-Pack") != "1" && (resp.isSuccessful || resp.code == 404))
                throw ApiHttpException(404, "VOICE_SERVER_UPDATE", "请更新服务端后再检查短口令。")
            if (plan != null && resp.isSuccessful) check(resp.header("X-YangXia-Voice-Plan") == "1")
            if (!packRequest && needsVoiceServerUpdate(clip, resp.code, resp.header("X-YangXia-Voice"))) {
                throw ApiHttpException(404, "VOICE_SERVER_UPDATE", "请确认服务端已更新，再刷新自录讲解。")
            }
            if (!resp.isSuccessful) apiFailure(resp, login.serverUrl, login.token)
            val body = requireNotNull(resp.body)
            val limit = expectedBytes ?: if (packRequest) 2 * 1024 * 1024 else 256 * 1024
            require(resp.code == 200 && body.contentLength() <= limit)
            suspendCancellableCoroutine { continuation ->
                continuation.invokeOnCancellation { call.cancel() }
                continuation.resumeWith(runCatching {
                    val source = body.source()
                    require(!source.request(limit + 1L))
                    source.readByteArray().also { require(expectedBytes == null || it.size == expectedBytes) }
                })
            }
        }
    }

    suspend fun health(serverUrl: String): HealthResponse {
        val raw = executeJson(serverUrl, listOf("api", "health"))
        return json.decodeFromString(HealthResponse.serializer(), raw)
    }

    suspend fun setupStatus(serverUrl: String): SetupStatusResponse {
        val raw = executeJson(serverUrl, listOf("api", "setup", "status"))
        return json.decodeFromString(SetupStatusResponse.serializer(), raw)
    }

    internal suspend fun login(
        serverUrl: String, username: String, password: String, deviceName: String,
        approval: HttpTrustState = httpTrust.state.value,
    ): LoginResponse {
        val body = buildJsonObject {
            put("username", username)
            put("password", password)
            put("kind", "mobile_account")
            put("deviceName", deviceName)
        }.toString()
        val raw = executeJson(serverUrl, listOf("api", "auth", "login"), method = "POST", bodyJson = body, singleUse = true, approval = approval)
        return json.decodeFromString(LoginResponse.serializer(), raw)
    }

    internal suspend fun redeemPairCode(
        serverUrl: String, code: String, deviceName: String, approval: HttpTrustState = httpTrust.state.value,
    ): PairResponse {
        val body = buildJsonObject {
            put("code", code)
            put("deviceName", deviceName)
        }.toString()
        val raw = executeJson(serverUrl, listOf("api", "auth", "pair"), method = "POST", bodyJson = body, singleUse = true, approval = approval)
        return json.decodeFromString(PairResponse.serializer(), raw)
    }

    suspend fun identity(serverUrl: String, token: String): IdentityResponse =
        json.decodeFromString(IdentityResponse.serializer(), executeJson(serverUrl, listOf("api", "auth", "me"), token = token))

    suspend fun refreshToken(serverUrl: String, token: String) {
        executeJson(serverUrl, listOf("api", "auth", "refresh"), method = "POST", token = token)
    }

    suspend fun logout(serverUrl: String, token: String) {
        executeJson(serverUrl, listOf("api", "auth", "logout"), method = "POST", token = token)
    }

    suspend fun listProfiles(serverUrl: String, token: String): List<MobileProfileListItem> {
        val raw = executeJson(serverUrl, listOf("api", "mobile", "profiles"), token = token)
        val obj = json.parseToJsonElement(raw).jsonObject
        // 不像养夏服务端的回应（地址被别的服务接走了）：报错，不当成"一份档案都没有"
        val arr = obj["profiles"] as? JsonArray ?: throw IOException("服务器的回应不对：检查服务端地址")
        return arr.map { json.decodeFromJsonElement(MobileProfileListItem.serializer(), it) }
            .also { list -> if (list.any { !UUID_RE.matches(it.id) }) throw IOException("服务器的回应不对：检查服务端地址") }
    }

    @Serializable
    data class CalendarVersion(val version: Int, val templateHash: String, val date: String? = null, val nextStart: String? = null)

    suspend fun calendarVersion(serverUrl: String, token: String, profileId: String, grant: String): CalendarVersion {
        val raw = executeJson(serverUrl, listOf("api", "mobile", "profiles", profileId, "version"), token = token, grant = grant)
        return json.decodeFromString(CalendarVersion.serializer(), raw)
    }

    suspend fun fetchToday(serverUrl: String, token: String, profileId: String?): MobileTodayResponse {
        val query = if (!profileId.isNullOrBlank()) mapOf("profileId" to profileId) else emptyMap()
        val raw = executeJson(serverUrl, listOf("api", "mobile", "today"), query = query, token = token)
        return json.decodeFromString(MobileTodayResponse.serializer(), raw)
    }

    private fun profileQuery(profileId: String?) = if (!profileId.isNullOrBlank()) mapOf("profileId" to profileId) else emptyMap()

    /** 要哪几条确认、这台手机能不能确认、告知全文。 */
    suspend fun fetchConsents(serverUrl: String, token: String, profileId: String?, includeMenu: Boolean = false,
        checkingWithdrawal: Boolean = false): MobileConsentResponse {
        val query = if (includeMenu) profileQuery(profileId) + ("includeMenu" to "1") else profileQuery(profileId)
        val raw = executeJson(serverUrl, listOf("api", "mobile", "consents"), query = query, token = token)
        if (checkingWithdrawal) {
            // 缺字段不能按“尚未撤回”处理，尤其是代理页和旧缓存。
            val result = json.parseToJsonElement(raw).jsonObject
            val status = result.getValue("status").jsonObject
            check("withdrawRequestedAt" in status && result["blocked"] in setOf(JsonPrimitive(true), JsonPrimitive(false)))
        }
        return json.decodeFromString(MobileConsentResponse.serializer(), raw)
    }

    /** 在手机上确认本人那一份；seenVersion 是看的那一版（看过以后变了，服务端不收）。 */
    suspend fun confirmConsent(serverUrl: String, token: String, profileId: String?, kind: String, seenVersion: String, scope: String = "训练"): MobileConsentResponse {
        val body = buildJsonObject {
            if (!profileId.isNullOrBlank()) put("profileId", profileId)
            put("kind", kind)
            put("scope", scope)
            put("seenVersion", seenVersion)
        }.toString()
        val raw = executeJson(serverUrl, listOf("api", "mobile", "consents"), method = "POST", token = token,
            bodyJson = body, singleUse = true)
        return json.decodeFromString(MobileConsentResponse.serializer(), raw)
    }

    suspend fun changeNotice(serverUrl: String, token: String, profileId: String, product: String?, confirm: ChangeNoticeDto?): ChangeNoticeDto {
        val path = listOf("api", "mobile", "change-notice")
        val raw = if (confirm == null) {
            executeJson(serverUrl, path, query = profileQuery(profileId) + (product?.let { mapOf("product" to it) } ?: emptyMap()), token = token)
        } else {
            val need = requireNotNull(confirm.need)
            require(confirm.profileId == profileId && product != null && confirm.product == product && need.by == "本人" && need.canConfirm)
            val body = buildJsonObject {
                put("profileId",profileId)
                put("product",product)
                put("expectedVersion",confirm.version)
                put("kind",need.kind)
                put("seenVersion",requireNotNull(need.notice).version)
            }
            executeJson(serverUrl,path,method = "POST",token = token,bodyJson = body.toString(),singleUse = true)
        }
        return json.decodeFromString(ChangeNoticeDto.serializer(), raw)
    }

    /** 本人撤回同意：立即停课、停助手；删档案在网页上做。 */
    /** 请求号只用于核实本次回执。没有完整回执时只读核对，不重发撤回。 */
    suspend fun withdraw(serverUrl: String, token: String, profileId: String): String {
        require(profileId.isNotBlank())
        val requestId = java.util.UUID.randomUUID().toString()
        val body = buildJsonObject { put("profileId", profileId); put("requestId", requestId) }.toString()
        val raw = executeJson(serverUrl, listOf("api", "mobile", "withdraw"), method = "POST",
            token = token, bodyJson = body, singleUse = true)
        val ack = json.parseToJsonElement(raw).jsonObject
        val at = ack.getValue("withdrawRequestedAt").jsonPrimitive.content
        val invalidated = ack.getValue("invalidatedCourses").jsonPrimitive.int
        check(ack["ok"] == JsonPrimitive(true) && ack["profileId"] == JsonPrimitive(profileId) &&
            ack["requestId"] == JsonPrimitive(requestId) && ack["withdrawRequestedAt"] == JsonPrimitive(at) &&
            invalidated >= 0 && ack["invalidatedCourses"] == JsonPrimitive(invalidated))
        java.time.Instant.parse(at)
        return at
    }

    suspend fun fetchCoursePrecomputedPlan(serverUrl: String, token: String, courseRecordId: String): PlayerPlanResultDto? {
        val raw = executeJson(
            serverUrl,
            listOf("api", "mobile", "courses", courseRecordId),
            query = mapOf("withTimeline" to "1"),
            token = token,
        )
        val obj = json.parseToJsonElement(raw).jsonObject
        val planEl = obj["precomputedPlan"] ?: return null
        return json.decodeFromJsonElement(PlayerPlanResultDto.serializer(), planEl)
    }

    suspend fun fetchMotionsBatch(
        serverUrl: String,
        token: String,
        ids: List<String>,
        knownHashes: Map<String, String>,
    ): MotionsBatchResponse {
        val body = buildJsonObject {
            put("ids", buildJsonArray { ids.forEach { add(JsonPrimitive(it)) } })
            put("knownHashes", buildJsonObject { knownHashes.forEach { (k, v) -> put(k, v) } })
        }.toString()
        val raw = executeJson(serverUrl, listOf("api", "mobile", "motions", "batch"), method = "POST", token = token, bodyJson = body)
        return json.decodeFromString(MotionsBatchResponse.serializer(), raw)
    }

    suspend fun activityAction(
        serverUrl: String, token: String, profileId: String, grant: String,
        date: String, version: Int, assignmentId: String, action: String,
    ): SessionSyncResponse {
        val body = buildJsonObject {
            put("profileId", profileId)
            put("activityAction", buildJsonObject {
                put("date", date)
                put("expectedVersion", version)
                put("assignmentId", assignmentId)
                put("action", action)
            })
        }
        val raw = executeJson(serverUrl, listOf("api", "mobile", "day-events"),
            method = "POST", token = token, bodyJson = body.toString(), grant = grant)
        return json.decodeFromString(SessionSyncResponse.serializer(), raw)
    }

    suspend fun syncDay(serverUrl: String, token: String, profileId: String, event: JsonObject, offline: Boolean, grant: String): SessionSyncResponse {
        val body = buildJsonObject {
            put("profileId", profileId)
            put("event", event)
            if (offline) put("offline", true)
        }.toString()
        val raw = executeJson(serverUrl, listOf("api", "mobile", "day-events"), method = "POST", token = token, bodyJson = body, grant = grant, receipt = true)
        return json.decodeFromString(SessionSyncResponse.serializer(), raw)
    }

    suspend fun syncSession(
        serverUrl: String,
        token: String,
        profileId: String,
        idempotencyKey: String,
        courseRecordId: String?,
        courseSnapshotHash: String?,
        sessionJson: String,
        startEventId: String? = null,
        completed: Boolean? = null,
        grant: String,
    ): SessionSyncResponse {
        val sessionEl = json.parseToJsonElement(sessionJson)
        val body = buildJsonObject {
            put("profileId", profileId)
            put("idempotencyKey", idempotencyKey)
            if (!courseRecordId.isNullOrBlank()) put("courseRecordId", courseRecordId)
            if (!courseSnapshotHash.isNullOrBlank()) put("courseSnapshotHash", courseSnapshotHash)
            if (startEventId != null) {
                put("startEventId", startEventId)
                put("completed", completed == true)
            }
            put("session", sessionEl)
        }.toString()
        val raw = executeJson(serverUrl, listOf("api", "mobile", "sessions"), method = "POST", token = token, bodyJson = body, grant = grant,
            receipt = startEventId != null)
        return json.decodeFromString(SessionSyncResponse.serializer(), raw)
    }

    internal suspend fun patchPlayback(
        serverUrl: String, token: String, base: PlaybackSnapshot, changes: PlaybackPreferences,
    ): PlaybackSnapshot {
        changes.requireWritable()
        val desired = base.values.applying(changes)
        require(desired.changesFrom(base.values) == changes)
        val body = buildJsonObject {
            put("profileId", base.id)
            put("expectedVersion", base.version)
            put("playback", changes.wire)
        }
        val raw = executeJson(serverUrl, listOf("api", "mobile", "playback"), method = "PATCH",
            token = token, bodyJson = body.toString(), grant = base.grantId, singleUse = true)
        val receipt = json.parseToJsonElement(raw).jsonObject
        // 服务端返回合并后的完整值。残缺或与本次请求不符的回执必须重新读取。
        check(receipt["ok"] == JsonPrimitive(true) && receipt["version"] == JsonPrimitive(base.version + 1) &&
            receipt["playback"] == desired.wire) { "暂时无法核对保存结果" }
        return base.copy(version = base.version + 1, values = desired)
    }
}
