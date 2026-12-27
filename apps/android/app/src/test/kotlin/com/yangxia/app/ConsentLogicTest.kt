package com.yangxia.app

import com.sun.net.httpserver.HttpServer
import com.yangxia.app.consent.ConsentHaveDto
import com.yangxia.app.consent.ConsentItemDto
import com.yangxia.app.consent.ConsentLogic
import com.yangxia.app.consent.ConsentNoticeDto
import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.consent.TodayGate
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.network.MobileTodayResponse
import com.yangxia.app.network.YangXiaApiClient
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetSocketAddress

/** 安全与适配 S1d：这台手机要看哪几条、今天页开不开、第一次练之前要不要先看；版本头、升级、登录失效。 */
class ConsentLogicTest {
    @Test fun 家庭管理人不能代签_当面办理只指向登记监护人的网页和孩子本人() {
        val guardian = item("风险告知", "监护人", "缺", false)
        val child = item("风险告知", "本人", "过期", false)
        val family = status("a13", true, guardian, child)
        assertEquals(TodayGate.WAIT, ConsentLogic.gate(family))
        assertTrue(ConsentLogic.steps(family).isEmpty())
        val hints = ConsentLogic.waiting(family)
        assertEquals(2, hints.size)
        assertTrue("登记监护人" in hints[0] && "有管理权限也不能代签" in hints[0])
        assertTrue("绑定手机或关联的本人账号" in hints[1] && "孩子在场且登记监护人的网页有「本人在场，一起看」" in hints[1])
        assertTrue("由孩子当面看完并亲自确认" in hints[1])
        val signed = family.copy(items = listOf(guardian.copy(status = "齐"), child))
        assertEquals(listOf(hints[1]), ConsentLogic.waiting(signed))
        val own = family.copy(items = listOf(guardian, child.copy(canConfirm = true)))
        assertEquals(listOf(hints[0]), ConsentLogic.waiting(own))
        assertEquals(listOf("安全须知"), ConsentLogic.steps(own).map { it.title })
    }

    private fun item(kind: String, by: String, status: String, can: Boolean, inPerson: Boolean = false, version: String? = "v-$kind") =
        ConsentItemDto(kind = kind, by = by, status = status, version = version, canConfirm = can, needInPerson = inPerson, have = ConsentHaveDto())

    private fun notice(kind: String, audience: String = "本人", version: String = "v-$kind") = ConsentNoticeDto(kind = kind, audience = audience, version = version, text = "$kind 全文")

    private fun status(age: String, managed: Boolean, vararg items: ConsentItemDto, withdrawn: String? = null) =
        ConsentStatusDto("p1", age, managed, withdrawn, items.toList(), listOf(notice("健康信息"), notice("风险告知"), notice("风险告知", "监护人")))

    @Test
    fun 设置仅开放同一档案同一正文的本人助手更新() {
        val channel = item("健康信息", "本人", "过期", true)
        val risk = item("风险告知", "本人", "齐", true)
        val current = status("a65", true, channel, risk)
        val settings = current.copy(items = current.items + risk.copy(scope = "菜单", status = "缺"))
        assertTrue(ConsentLogic.canOpenAssistantUpdate(settings, current))
        assertFalse(ConsentLogic.canOpenAssistantUpdate(settings, null))
        val invalid = listOf(
            current.copy(profileId = "p2"), current.copy(withdrawRequestedAt = "已撤回"),
            current.copy(notices = emptyList()), current.copy(notices = listOf(notice("健康信息").copy(text = "新版全文"))),
            status("a65", true, channel.copy(status = "齐"), risk),
            status("a65", true, channel.copy(needsHealthUpdate = true), risk),
            status("a65", true, channel.copy(canConfirm = false), risk),
            status("a65", true, channel.copy(needInPerson = true), risk),
            status("a65", true, channel.copy(version = "其他版本"), risk),
            status("a65", true, channel, risk.copy(status = "缺")),
            status("a13", false, channel, risk, item("风险告知", "监护人", "过期", false)),
            status("a13", false, channel.copy(by = "监护人"), risk),
        )
        invalid.forEach {
            assertFalse(ConsentLogic.canOpenAssistantUpdate(settings, it))
            assertFalse(ConsentLogic.canOpenAssistantUpdate(it, current))
        }
    }

    @Test
    fun 没拦的照常开_拦着的看这台手机能不能确认() {
        assertEquals(TodayGate.OPEN, ConsentLogic.gate(null))
        val bound = status("a65", true, item("健康信息", "本人", "齐", true), item("风险告知", "本人", "缺", true))
        assertEquals(TodayGate.CONFIRM, ConsentLogic.gate(bound))
        assertEquals(listOf("安全须知"), ConsentLogic.steps(bound).map { it.title })
        // 管理员自己的手机：替不了本人
        val admin = status("a65", true, item("健康信息", "本人", "齐", false), item("风险告知", "本人", "缺", false))
        assertEquals(TodayGate.WAIT, ConsentLogic.gate(admin))
        assertFalse(ConsentLogic.isSelf(admin))
        assertTrue(ConsentLogic.waiting(admin).single().startsWith("本人的安全须知：这是你的手机，替不了本人"))
        // 孩子自己确认完了，还缺监护人的：等
        val teen = status("a13", true, item("健康信息", "监护人", "缺", false), item("健康信息", "本人", "齐", true), item("风险告知", "本人", "齐", true))
        assertEquals(TodayGate.WAIT, ConsentLogic.gate(teen))
        assertTrue(ConsentLogic.isSelf(teen))
        assertEquals(listOf("还缺监护人的健康信息。请登记监护人用自己的网页账号确认。其他家庭成员有管理权限也不能代签。"), ConsentLogic.waiting(teen))
        // 监护人的手机看独立 13–17 岁档案：只能用孩子的手机；没有"本人在场"这条路
        val parent = status("a13", false, item("健康信息", "监护人", "缺", false), item("健康信息", "本人", "缺", false))
        assertEquals(2, ConsentLogic.waiting(parent).size)
        val binding = ConsentLogic.waiting(parent)[1]
        assertTrue("用孩子自己的手机扫码绑定" in binding && "登记监护人" in binding && "今天 → 去看、确认" in binding)
        assertFalse("本人在旁边" in binding || "本人在场" in binding || "关联" in binding)
        assertTrue(ConsentLogic.waiting(status("a18", false, item("风险告知", "本人", "缺", true, version = null))).single().contains("模板更新"))
        assertEquals("你的监护人", ConsentLogic.deleter(status("a13", true)))
        assertEquals("你的监护人", ConsentLogic.deleter(status("a06", true)))
        assertEquals(listOf("家里的管理员", "你的监护人", "你自己"), listOf(status("a65", true), status("a13", false), status("a18", false)).map { ConsentLogic.deleter(it) })
        // 本人撤回了
        assertEquals(TodayGate.WITHDRAWN, ConsentLogic.gate(status("a65", true, item("健康信息", "本人", "缺", true), withdrawn = "2026-12-02T00:00:00Z")))
    }

    @Test
    fun 要看的几条_健康信息在前_要当面的和没有告知的不算() {
        val s = status("a13", true, item("风险告知", "本人", "缺", true), item("健康信息", "本人", "过期", true), item("风险告知", "监护人", "缺", false))
        assertEquals(listOf("健康信息", "风险告知"), ConsentLogic.steps(s).map { it.kind })
        assertEquals("健康信息 全文", ConsentLogic.steps(s).first().text)
        assertTrue(ConsentLogic.steps(status("a65", true, item("风险告知", "本人", "缺", true, inPerson = true))).isEmpty())
        // 告知不是现在这一版的（刚刚变了）：不拿旧的给人看
        assertTrue(ConsentLogic.steps(status("a65", true, item("风险告知", "本人", "缺", true, version = "v-新"))).isEmpty())
        assertTrue(ConsentLogic.steps(status("a65", true, item("风险告知", "本人", "缺", true, version = null))).isEmpty())
    }

    @Test
    fun 第一次练之前看一遍_独立成年人只记在本机_代管的和少年写进记录() {
        val adult = status("a18", false, item("健康信息", "本人", "齐", true), item("风险告知", "本人", "齐", true))
        assertFalse(ConsentLogic.firstLook(adult, emptySet())!!.record)
        assertNull(ConsentLogic.firstLook(adult, setOf(ConsentLogic.seenKey("p1", "v-风险告知"))))
        assertTrue(ConsentLogic.firstLook(adult, setOf(ConsentLogic.seenKey("p1", "旧版")))!!.step.version == "v-风险告知")
        assertTrue(ConsentLogic.firstLook(status("a65", true, item("风险告知", "本人", "齐", true)), emptySet())!!.record)
        assertTrue(ConsentLogic.firstLook(status("a13", false, item("风险告知", "本人", "齐", true)), emptySet())!!.record)
        // 没带告知文字的：照样要看（按条目和版本判）
        val bare = adult.copy(notices = emptyList())
        assertNull(ConsentLogic.firstLook(bare, emptySet()))
        assertTrue(ConsentLogic.needsLook(bare, emptySet()))
        assertFalse(ConsentLogic.needsLook(bare, setOf(ConsentLogic.seenKey("p1", "v-风险告知"))))
        assertFalse(ConsentLogic.needsLook(status("a65", true, item("风险告知", "本人", "齐", false)), emptySet()))
        // 管理员自己的手机看代管档案：不是本人，不用看
        assertNull(ConsentLogic.firstLook(status("a65", true, item("风险告知", "本人", "齐", false)), emptySet()))
    }

    @Test
    fun 菜单独立于训练_只显示本人有权确认且版本一致的告知() {
        val own = item("风险告知", "本人", "缺", true).copy(scope = "菜单")
        val menu = notice("风险告知").copy(scope = "菜单", text = "菜单全文")
        val train = status("a13", false, item("风险告知", "本人", "齐", true))
        val both = train.copy(items = listOf(own) + train.items, notices = listOf(menu) + train.notices)
        assertEquals(train, ConsentLogic.trainingOnly(both))
        assertTrue(ConsentLogic.steps(both).isEmpty())
        assertEquals("风险告知 全文", ConsentLogic.firstLook(both, emptySet())!!.step.text)
        val step = ConsentLogic.menuStep(both)!!
        assertEquals("菜单", step.scope)
        assertEquals("菜单全文", step.text)
        assertEquals("菜单的安全须知", step.title)
        assertNull(ConsentLogic.menuStep(train))
        assertNull(ConsentLogic.menuStep(both.copy(withdrawRequestedAt = "今天")))
        assertNull(ConsentLogic.menuStep(both.copy(items = listOf(own.copy(by = "监护人")))))
        assertNull(ConsentLogic.menuStep(both.copy(items = listOf(own.copy(canConfirm = false)))))
        assertNull(ConsentLogic.menuStep(both.copy(notices = listOf(menu.copy(version = "旧版")))))
    }

    @Test
    fun 手机菜单请求显式携带用途_训练兼容原接口() = runBlocking {
        val requests = mutableListOf<Pair<String, String>>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { ex ->
            requests += ex.requestURI.toString() to ex.requestBody.bufferedReader().readText()
            ex.sendResponseHeaders(200, 2)
            ex.responseBody.use { it.write("{}".toByteArray()) }
        }
        server.start()
        try {
            val url = "http://127.0.0.1:${server.address.port}"
            val api = YangXiaApiClient(allowTailscale = { false }, httpTrust = trustedHttp(url))
            api.fetchConsents(url, "t", "p")
            api.fetchConsents(url, "t", "p", includeMenu = true)
            api.confirmConsent(url, "t", "p", "风险告知", "v", scope = "菜单")
            assertEquals("/api/mobile/consents?profileId=p", requests[0].first)
            assertTrue(requests[1].first.contains("includeMenu=1"))
            assertEquals(Json.parseToJsonElement("""{"profileId":"p","kind":"风险告知","scope":"菜单","seenVersion":"v"}"""), Json.parseToJsonElement(requests[2].second))
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun 告知分段_标题清单引用正文加粗() {
        val b = ConsentLogic.blocks("## 安全须知\n\n- **胸痛**：马上停\n  - 二级\n1. 第一条\n> 引用\n>\n---\n存在哪：服务器\n")
        assertEquals(
            listOf(
                ConsentLogic.Block.Heading("安全须知"),
                ConsentLogic.Block.Item("**胸痛**：马上停", "·"),
                ConsentLogic.Block.Item("二级", "·"),
                ConsentLogic.Block.Item("第一条", "1."),
                ConsentLogic.Block.Quote("引用"),
                ConsentLogic.Block.Para("存在哪：服务器"),
            ),
            b,
        )
        assertEquals(listOf("坐下，" to false, "马上打 120" to true, "，别走" to false), ConsentLogic.spans("坐下，**马上打 120**，别走"))
    }

    @Test
    fun 今天接口的确认字段_旧服务端没有也读得出() {
        val json = Json { ignoreUnknownKeys = true }
        assertNull(json.decodeFromString(MobileTodayResponse.serializer(), "{}").consentRequired)
        val r = json.decodeFromString(
            MobileTodayResponse.serializer(),
            """{"consentRequired":{"profileId":"p","age":"a65","managed":true,"withdrawRequestedAt":null,"items":[{"kind":"风险告知","by":"本人","scope":"训练","status":"缺","version":"R1-x","message":"缺","have":null,"canConfirm":true,"needInPerson":false,"why":null}],"notices":[{"kind":"风险告知","audience":"本人","scope":"训练","version":"R1-x","text":"全文"}]},"consentSuggested":null}""",
        )
        assertEquals(TodayGate.CONFIRM, ConsentLogic.gate(r.consentRequired))
    }

    /** 版本头每个请求都带；426 带最低版本，401 是登录失效。 */
    @Test
    fun 版本头_要升级_登录失效() = runBlocking {
        val seen = mutableListOf<String?>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { ex ->
            seen += ex.requestHeaders.getFirst("X-YangXia-Client")
            val (code, body) = when (ex.requestURI.path) {
                "/api/mobile/today" -> 426 to """{"ok":false,"code":"UPGRADE_REQUIRED","message":"请先装新版","details":{"minAndroidVersionCode":4}}"""
                "/api/mobile/consents" -> 401 to """{"ok":false,"code":"SESSION_EXPIRED","message":"登录已过期"}"""
                else -> 200 to """{"ok":true}"""
            }
            val bytes = body.toByteArray()
            ex.sendResponseHeaders(code, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            val url = "http://127.0.0.1:${server.address.port}"
            val api = YangXiaApiClient(allowTailscale = { false }, httpTrust = trustedHttp(url))
            api.health(url)
            val up = runCatching { api.fetchToday(url, "t", null) }.exceptionOrNull() as ApiHttpException
            assertTrue(up.isUpgradeRequired)
            assertEquals(4, up.minVersionCode)
            val lost = runCatching { api.fetchConsents(url, "t", "p") }.exceptionOrNull() as ApiHttpException
            assertTrue(lost.isAuthLost)
            assertNull(lost.minVersionCode)
            assertEquals(listOf("android/3", "android/3", "android/3"), seen)
            assertEquals(3, BuildConfig.VERSION_CODE)
        } finally {
            server.stop(0)
        }
    }
}
