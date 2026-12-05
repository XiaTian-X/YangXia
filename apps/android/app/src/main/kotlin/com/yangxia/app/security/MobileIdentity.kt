package com.yangxia.app.security

import kotlinx.serialization.Serializable

/** 不把地址、显示名、发码人或会话令牌当作使用者。分隔符不能出现在服务端编号里。 */
@Serializable
data class MobileIdentity(val instanceId: String, val principalId: String) {
    init {
        require(validId(instanceId) && validId(principalId)) { VERIFY_IDENTITY }
    }
}

internal const val VERIFY_IDENTITY = "请联网核对登录身份和档案授权，确认手机和服务端都已升级。"
internal fun validId(id: String) = id.matches(Regex("[a-zA-Z0-9._~-]{1,160}"))

internal fun AuthCredentials.legacyOwner() =
    if (sessionKind == "mobile_bound") "bound|$serverUrl|$boundProfileId" else "account|$serverUrl|$username"

internal fun AuthCredentials.ownerOrNull(id: String): String? {
    val key = identity ?: return null
    val grant = grants[id]?.takeIf(::validId) ?: return null
    if (sessionKind == "mobile_bound") {
        if (boundProfileId != id || key.principalId != id) return null
    } else if (sessionKind != "mobile_account" || boundProfileId != null) return null
    return "v1|${key.instanceId}|$sessionKind|${key.principalId}|$grant"
}

// 在途回执只认原会话和本档授权。别的档案增删不能使已经收到的停练或撤回失效。
internal fun AuthCredentials.sameAccess(expected: AuthCredentials, id: String): Boolean =
    serverUrl == expected.serverUrl && token == expected.token &&
        ownerOrNull(id)?.let { it == expected.ownerOrNull(id) } == true

// 旧数据不能凭地址猜归属。碰到同一档案编号，先核对限制。
internal fun sameOrUnknownInstance(a: String, b: String): Boolean {
    fun instance(key: String) = if (key.startsWith("v1|")) key.substringAfter('|').substringBefore('|') else null
    return instance(a) == null || instance(b) == null || instance(a) == instance(b)
}
