package com.yangxia.app

import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.network.HttpTrust
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.CredentialState
import com.yangxia.app.security.MobileIdentity
import com.yangxia.app.storage.WorkoutSymptomInbox
import org.json.JSONObject

internal fun AuthCredentials.verified(vararg ids: String, principal: String = boundProfileId ?: "a") =
    copy(identity = MobileIdentity("fixture", principal), grants = ids.associateWith { "grant-$it" })

internal fun directory(vararg ids: String) = 200 to """{"profiles":[${ids.joinToString(",") {
    """{"id":"$it","code":"样例","age":"a18","product":"样例"}"""
}}]}"""

/** 旧用例共用的身份握手。新用例可指定实例、账号、配对和换绑情况。 */
internal class FixtureIdentity {
    var instance = "fixture"
    var principal = "a"
    var bound: String? = null
    var generation = ""
    var changed = false
    private fun identity() = JSONObject().put("instanceId", instance).put("principalId", bound ?: principal)
    fun me() = 200 to JSONObject().put("mobileIdentity", identity()).put("session", JSONObject()
        .put("kind", if (bound == null) "mobile_account" else "mobile_bound").put("boundProfileId", bound)).toString()

    fun decorate(req: ConsentFlowDeviceTest.Req, response: Pair<Int, String>): Pair<Int, String> {
        if (response.first !in 200..299 || req.path !in listOf("/api/auth/login","/api/auth/pair","/api/mobile/profiles","/api/mobile/today")) return response
        val body = runCatching { JSONObject(response.second) }.getOrNull() ?: return response
        fun grant(p: JSONObject) {
            p.put("grantId", "grant-" + p.optString("id") + generation).put("grantChanged", changed)
        }
        when (req.path) {
            "/api/auth/login" -> {
                bound = null
                principal = JSONObject(req.body).getString("username").lowercase()
                body.put("mobileIdentity", identity())
            }
            "/api/auth/pair" -> {
                bound = body.getString("profileId")
                body.put("mobileIdentity", identity())
            }
            "/api/mobile/profiles" -> body.optJSONArray("profiles")?.let { list ->
                repeat(list.length()) { grant(list.getJSONObject(it)) }
            }
            "/api/mobile/today" -> body.optJSONObject("profile")?.let { grant(it) }
        }
        return response.first to body.toString()
    }
}

/** 读取受阻时也会返回空令牌。只在确实空白的隔离包上写入合成数据。 */
private fun fixtureInbox() = InstrumentationRegistry.getInstrumentation().targetContext
    .getSharedPreferences(WorkoutSymptomInbox.NAME, android.content.Context.MODE_PRIVATE)

internal fun YangXiaRepository.isEmptyFixture(): Boolean {
    if (InstrumentationRegistry.getInstrumentation().targetContext.packageName == "com.yangxia.app" ||
        tokenStore.readState() !is CredentialState.Empty || fixtureInbox().all.isNotEmpty()) return false
    val data = db.openHelper.readableDatabase
    return listOf("cached_profiles", "cached_courses", "pending_sessions", "pending_day", "day_cache", "day_holds", "start_ticket")
        .none { table -> data.query("SELECT 1 FROM $table LIMIT 1").use { it.moveToFirst() } }
}

/** 普通退出会保留队列。只有空白隔离测试包才能在用例结束时清合成数据。 */
internal suspend fun YangXiaRepository.clearFixture() {
    check(InstrumentationRegistry.getInstrumentation().targetContext.packageName != "com.yangxia.app")
    for (p in db.profileDao().listAll()) {
        val id = p.profileId
        for (owner in db.dayDao().pendingOwners(id)) prefsStore.setWithdrawalPending(id, owner, false)
    }
    tokenStore.clearToken()
    logout()
    check(httpTrust.forget())
    check(fixtureInbox().edit().clear().commit())
    db.pendingSessionDao().clearAll()
    db.dayDao().apply { clearAll(); clearHolds(); clearTickets() }
}

/** 只为合成数据的回环服务显式设置许可。正式网络层不为测试地址开例外。 */
internal fun approveFixtureServer(url: String) {
    val app = InstrumentationRegistry.getInstrumentation().targetContext
    check(app.packageName != "com.yangxia.app")
    check(Regex("http://(127[.]0[.]0[.]1|localhost):[0-9]+").matches(url))
    check(HttpTrust(app).approve(url))
}
