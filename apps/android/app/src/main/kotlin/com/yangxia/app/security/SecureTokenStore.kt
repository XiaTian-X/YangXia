package com.yangxia.app.security

import android.content.Context
import android.content.SharedPreferences
import java.security.MessageDigest
import javax.crypto.BadPaddingException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

/** 登录和明文许可只有在写盘成功后才能生效。KTX edit 不返回 commit 的结果。 */
internal fun SharedPreferences.commitChecked(edit: SharedPreferences.Editor.() -> Unit) {
    check(this.edit().apply(edit).commit())
}

data class AuthCredentials(
    val serverUrl: String,
    val token: String,
    val sessionKind: String,
    val boundProfileId: String?,
    val boundProfileCode: String?,
    val username: String?,
    val identity: MobileIdentity? = null,
    val grants: Map<String, String> = emptyMap(),
    /** 只用来隔离当前登录的私人声音，旧凭据在下次联网核对前没有此项。 */
    val sessionId: String? = null,
)

internal data class CredentialProblem(val message: String, val retryable: Boolean = false)
internal class CredentialException(val problem: CredentialProblem) : IllegalStateException(problem.message)

internal sealed interface CredentialState {
    data object Empty : CredentialState
    data class Ready(val credentials: AuthCredentials, val needsVerification: Boolean) : CredentialState
    data class Locked(val problem: CredentialProblem) : CredentialState
}

internal class PreparedCredentials(
    val credentials: AuthCredentials, val encrypted: String, val generation: Long,
)

/** 界面与播放服务各自构建仓库，必须共用同一个锁和受阻状态。 */
class SecureTokenStore internal constructor(
    private val keys: CredentialKeys, preferences: () -> SharedPreferences,
) {
    internal constructor(context: Context, keys: CredentialKeys) : this(keys, {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    })
    constructor(context: Context) : this(context, AndroidCredentialKeys)

    private val prefs by lazy(preferences)
    internal val problem = blocked.asStateFlow()

    internal fun readState(): CredentialState = synchronized(lock) { read(retry = false) }
    internal fun retryRead(): CredentialState = synchronized(lock) { read(retry = true) }

    fun loadCredentials(): AuthCredentials? = (readState() as? CredentialState.Ready)?.credentials

    private fun read(retry: Boolean): CredentialState {
        blocked.value?.let { if (!retry || writeFailed) return CredentialState.Locked(it) }
        return try {
            val snapshot = prefs.all
            val changing = snapshot[KEY_CHANGING] as Boolean? ?: false
            val blob = snapshot[KEY_TOKEN_ENC] as String?
            val state = if (blob == null) {
                // 首次登录发布前中断可能只剩切换标记。孤立的会话字段不能当作空白安装。
                require(sessionKeys.none(snapshot::containsKey))
                CredentialState.Empty
            } else {
                val key = keys.existing() ?: return lockRead(CredentialProblem(
                    "未找到原登录密钥。请重新读取，若仍找不到，原登录可能无法恢复。"))
                val token = key.decryptToken(blob)
                val c = decode(snapshot, token)
                CredentialState.Ready(c, changing || c.identity == null)
            }
            verifiedSession = (state as? CredentialState.Ready)?.credentials?.let { digest(it.serverUrl, it.token) }
            blocked.value = null
            state
        } catch (e: Exception) {
            readFailure(e)
        }
    }

    private fun readFailure(e: Exception): CredentialState.Locked {
        val message = when (e) {
            is BadPaddingException -> "本机登录信息未通过密文校验，无法确认原登录。"
            is IllegalArgumentException, is ClassCastException -> "本机登录信息格式有误或不完整，无法确认原登录。"
            else -> "暂时无法访问本机安全存储。请解锁手机后重新读取。"
        }
        return lockRead(e.credentialProblem(message))
    }

    private fun lockRead(issue: CredentialProblem): CredentialState.Locked {
        blocked.value = issue
        return CredentialState.Locked(issue)
    }

    private fun decode(fields: Map<String, *>, token: String): AuthCredentials {
        fun string(key: String) = fields[key] as String?
        val identity = string(KEY_IDENTITY)?.let { Json.decodeFromString<MobileIdentity>(it) }
        val grants = string(KEY_GRANTS)
        // 旧版没有身份和授权两项，保留原凭据，交给仓库联网迁移。
        require(identity == null || (grants != null && fields.containsKey(KEY_SESSION_KIND)))
        return AuthCredentials(
            serverUrl = string(KEY_SERVER_URL).orEmpty().trim(),
            token = token,
            sessionKind = string(KEY_SESSION_KIND) ?: "mobile_account",
            boundProfileId = string(KEY_BOUND_PROFILE_ID),
            boundProfileCode = string(KEY_BOUND_PROFILE_CODE),
            username = string(KEY_USERNAME),
            identity = identity,
            grants = Json.decodeFromString(grants ?: "{}"),
            sessionId = string(KEY_SESSION_ID)?.takeIf(::validId),
        ).also { validate(it) }
    }

    private fun validate(c: AuthCredentials) {
        require(c.serverUrl.isNotBlank() && c.token.isNotBlank())
        when (c.sessionKind) {
            "mobile_account" -> require(c.boundProfileId == null && c.boundProfileCode == null && !c.username.isNullOrBlank())
            "mobile_bound" -> require(!c.boundProfileId.isNullOrBlank() && c.username == null &&
                (c.identity == null || c.identity.principalId == c.boundProfileId))
            else -> throw IllegalArgumentException()
        }
        require(c.grants.keys.all { validId(it) && c.ownerOrNull(it) != null })
    }

    /** 仅供失效回执核对。解密失败不丢上次核实的会话，也不能用此摘要恢复访问。 */
    internal fun matchesSession(server: String, token: String): Boolean = synchronized(lock) {
        verifiedSession?.contentEquals(digest(server, token)) == true
    }

    private fun digest(server: String, token: String) =
        MessageDigest.getInstance("SHA-256").digest("$server\u0000$token".toByteArray())

    private fun current(): CredentialState = when (val state = read(retry = false)) {
        is CredentialState.Locked -> throw CredentialException(state.problem)
        else -> state
    }

    /** 登录、兑换一次性绑定码前先验证密钥可用。无凭据时失败允许在连接页重试。 */
    internal fun preflight() = synchronized(lock) {
        check(current() == CredentialState.Empty) { "请先退出原登录" }
        try {
            val key = keys.existing() ?: keys.create()
            val probe = key.encryptToken("yangxia")
            check(checkNotNull(keys.existing()).decryptToken(probe) == "yangxia")
        } catch (e: Exception) {
            throw CredentialException(e.credentialProblem("本机暂时无法安全保存登录信息。请求尚未发送，请解锁手机后重试。"))
        }
    }

    internal fun prepare(creds: AuthCredentials): PreparedCredentials = synchronized(lock) {
        val empty = current() == CredentialState.Empty
        try {
            val next = creds.copy(serverUrl = creds.serverUrl.trim().trimEnd('/'), grants = creds.grants.toMap())
            validate(next)
            val key = keys.existing() ?: if (empty) keys.create() else error("缺少原密钥")
            PreparedCredentials(next, key.encryptToken(next.token), generation)
        } catch (e: Exception) {
            val issue = e.credentialProblem("本机暂时无法安全保存登录信息，请稍后重试。")
            if (!empty) blocked.value = issue
            throw CredentialException(issue)
        }
    }

    internal fun commit(prepared: PreparedCredentials) = synchronized(lock) {
        blocked.value?.let { throw CredentialException(it) }
        check(generation == prepared.generation) { VERIFY_IDENTITY }
        val c = prepared.credentials
        persist {
            putString(KEY_SERVER_URL, c.serverUrl)
            putString(KEY_TOKEN_ENC, prepared.encrypted)
            putString(KEY_SESSION_KIND, c.sessionKind)
            putString(KEY_SESSION_ID, c.sessionId)
            putString(KEY_BOUND_PROFILE_ID, c.boundProfileId)
            putString(KEY_BOUND_PROFILE_CODE, c.boundProfileCode)
            putString(KEY_USERNAME, c.username)
            putString(KEY_IDENTITY, c.identity?.let { Json.encodeToString(it) })
            putString(KEY_GRANTS, Json.encodeToString(c.grants))
            remove(KEY_CHANGING)
        }
        generation++
        verifiedSession = digest(c.serverUrl, c.token)
    }

    fun saveCredentials(creds: AuthCredentials) = synchronized(lock) { commit(prepare(creds)) }

    // 收到当前会话失效时，即使密钥暂不可用也要持久锁住旧权限。
    fun beginAccessChange() = synchronized(lock) {
        persist { putBoolean(KEY_CHANGING, true) }
    }

    fun needsVerification() = synchronized(lock) {
        if (blocked.value != null) return@synchronized true
        try {
            val snapshot = prefs.all
            (snapshot[KEY_CHANGING] as Boolean? == true) ||
                (KEY_TOKEN_ENC in snapshot && KEY_IDENTITY !in snapshot)
        } catch (e: Exception) {
            readFailure(e)
            true
        }
    }

    // commit 返回 false 时内存可能已经换成新值。普通重读和明确重试都不能据此恢复访问。
    private fun persist(edit: SharedPreferences.Editor.() -> Unit) {
        try {
            prefs.commitChecked(edit)
        } catch (_: Exception) {
            writeFailed = true
            val issue = CredentialProblem("本机登录信息未能可靠保存，请退出本机登录后重试。")
            blocked.value = issue
            throw CredentialException(issue)
        }
    }

    /** 明确退出或失效时同步清凭据。上次写入失败后强制产生一次实际变更，避免空提交。 */
    fun clearToken() = synchronized(lock) {
        persist {
            sessionKeys.forEach { remove(it) }
            if (writeFailed && !prefs.contains(KEY_CHANGING)) putBoolean(KEY_CHANGING, false)
            else remove(KEY_CHANGING)
        }
        generation++
        verifiedSession = null
        writeFailed = false
        blocked.value = null
    }

    fun getServerUrl(): String = synchronized(lock) {
        (prefs.all[KEY_SERVER_URL] as? String)?.trim().orEmpty()
    }

    fun setAllowTailscaleCleartext(allow: Boolean) = synchronized(lock) {
        if (!writeFailed) prefs.edit().putBoolean(KEY_ALLOW_TAILSCALE, allow).apply()
    }

    fun isAllowTailscaleCleartext(): Boolean = synchronized(lock) {
        prefs.all[KEY_ALLOW_TAILSCALE] == true
    }

    companion object {
        private val lock = Any()
        private val blocked = MutableStateFlow<CredentialProblem?>(null)
        private var verifiedSession: ByteArray? = null
        private var generation = 0L
        private var writeFailed = false

        private const val PREFS_NAME = "yangxia_secure_prefs"
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_ALLOW_TAILSCALE = "allow_tailscale_cleartext"
        private const val KEY_TOKEN_ENC = "token_enc"
        private const val KEY_SESSION_ID = "session_id"
        private const val KEY_SESSION_KIND = "session_kind"
        private const val KEY_BOUND_PROFILE_ID = "bound_profile_id"
        private const val KEY_BOUND_PROFILE_CODE = "bound_profile_code"
        private const val KEY_CHANGING = "changing_access"
        private const val KEY_IDENTITY = "identity"
        private const val KEY_GRANTS = "grants"
        private const val KEY_USERNAME = "username"
        private val sessionKeys = listOf(KEY_TOKEN_ENC, KEY_SESSION_KIND, KEY_SESSION_ID, KEY_BOUND_PROFILE_ID,
            KEY_BOUND_PROFILE_CODE, KEY_USERNAME, KEY_IDENTITY, KEY_GRANTS)
    }
}
