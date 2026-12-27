// 有记录的确认（安全与适配 S1d）：服务端给的确认状态、这台手机要看哪几条、告知文字怎么分段。纯逻辑，JVM 单测测。
package com.yangxia.app.consent

import kotlinx.serialization.Serializable

@Serializable
data class ConsentHaveDto(val version: String = "", val date: String = "", val via: String = "")

@Serializable
data class ConsentItemDto(
    val kind: String = "",
    val by: String = "",
    val scope: String = "训练",
    /** 齐、缺、过期。 */
    val status: String = "",
    /** 现在的告知是哪一版：确认时带上看的那一版。 */
    val version: String? = null,
    val canConfirm: Boolean = false,
    val needInPerson: Boolean = false,
    val why: String? = null,
    val have: ConsentHaveDto? = null,
    val needsHealthUpdate: Boolean = false,
)

@Serializable
data class ConsentNoticeDto(
    val kind: String = "",
    val audience: String = "",
    val scope: String = "训练",
    val version: String = "",
    val text: String = "",
)

@Serializable
data class ConsentStatusDto(
    val profileId: String = "",
    val age: String = "",
    val managed: Boolean = false,
    /** 本人在手机上撤回了、还没删的时间。 */
    val withdrawRequestedAt: String? = null,
    val items: List<ConsentItemDto> = emptyList(),
    val notices: List<ConsentNoticeDto> = emptyList(),
)

@Serializable
data class MobileConsentResponse(
    val blocked: Boolean = false,
    val status: ConsentStatusDto = ConsentStatusDto(),
)

/** 要在这台手机上看的一条。 */
data class ConsentStep(
    val kind: String,
    val version: String,
    val text: String,
    val scope: String = "训练",
) {
    val title: String get() = when {
        scope == "菜单" -> "菜单的安全须知"
        kind == "健康信息" -> "记哪些健康信息"
        else -> "安全须知"
    }
}

/** 今天页开不开：没拦、要本人在这台手机上看、等别的人（本人或监护人）确认、本人撤回了。 */
enum class TodayGate { OPEN, CONFIRM, WAIT, WITHDRAWN }

object ConsentLogic {
    private fun self(i: ConsentItemDto) = i.by == "本人" && i.canConfirm && !i.needInPerson

    /** 这台手机能替"本人"确认（管理员自己的手机看代管档案不行）。 */
    fun isSelf(s: ConsentStatusDto): Boolean = s.items.any { self(it) }

    private fun stepOf(s: ConsentStatusDto, i: ConsentItemDto): ConsentStep? {
        val version = i.version ?: return null
        val n = s.notices.firstOrNull { it.kind == i.kind && it.audience == i.by && it.scope == i.scope && it.version == version } ?: return null
        return ConsentStep(i.kind, version, n.text, i.scope)
    }

    fun trainingOnly(s: ConsentStatusDto) = s.copy(
        items = s.items.filter { it.scope == "训练" },
        notices = s.notices.filter { it.scope == "训练" },
    )

    internal fun assistantOnly(i: ConsentItemDto) =
        i.scope == "训练" && i.kind == "健康信息" && i.status == "过期" && !i.needsHealthUpdate

    /** 「以后再说」只收起今天页提示。设置要同时核对本次读到的正文和此刻可办的本人待办。 */
    internal fun canOpenAssistantUpdate(settings: ConsentStatusDto, current: ConsentStatusDto?): Boolean {
        if (current == null || settings.profileId.isBlank() || current.profileId != settings.profileId) return false
        fun update(s: ConsentStatusDto): ConsentStep? {
            if (s.withdrawRequestedAt != null || s.items.any {
                    it.scope == "训练" && (it.needsHealthUpdate || it.status != "齐" && !assistantOnly(it))
                }) return null
            val item = s.items.singleOrNull { self(it) && assistantOnly(it) } ?: return null
            return stepOf(s, item)?.takeIf { it.version.isNotBlank() && it.text.isNotBlank() }
        }
        val shown = update(settings) ?: return false
        return shown == update(current)
    }

    fun menuStep(s: ConsentStatusDto): ConsentStep? {
        if (s.withdrawRequestedAt != null) return null
        val item = s.items.firstOrNull { it.scope == "菜单" && it.kind == "风险告知" && self(it) } ?: return null
        return stepOf(s, item)
    }

    /** 要在这台手机上看、确认的几条，健康信息在前。 */
    fun steps(s: ConsentStatusDto): List<ConsentStep> =
        s.items.filter { it.scope == "训练" && self(it) && it.status != "齐" }.sortedBy { if (it.kind == "健康信息") 0 else 1 }.mapNotNull { stepOf(s, it) }

    fun gate(required: ConsentStatusDto?): TodayGate = when {
        required == null -> TodayGate.OPEN
        required.withdrawRequestedAt != null -> TodayGate.WITHDRAWN
        steps(required).isNotEmpty() -> TodayGate.CONFIRM
        else -> TodayGate.WAIT
    }

    private fun name(i: ConsentItemDto) = if (i.kind == "健康信息") "健康信息" else "安全须知"

    /** 这台手机确认不了、还缺着的：写请谁在哪确认（一条一句）。 */
    fun waiting(s: ConsentStatusDto): List<String> {
        val left = s.items.filter { it.scope == "训练" && it.status != "齐" && !self(it) }
        val out = mutableListOf<String>()
        left.filter { it.by == "监护人" }.map { name(it) }.distinct().takeIf { it.isNotEmpty() }
            ?.let { out += "还缺监护人的${it.joinToString("、")}。请登记监护人用自己的网页账号确认。其他家庭成员有管理权限也不能代签。" }
        left.filter { it.by == "本人" }.map { name(it) }.distinct().takeIf { it.isNotEmpty() }?.let {
            val what = "${if (s.age == "a13") "孩子本人" else "本人"}的${it.joinToString("、")}"
            // 手机上无法区分代管青少年的登记监护人和仅有管理权限的账号，不推断当前人能代办或发码。
            out += when {
                s.age == "a13" && s.managed -> "还缺$what。请孩子用绑定手机或关联的本人账号，在「今天 → 去看、确认」亲自办理。" +
                    "孩子在场且登记监护人的网页有「本人在场，一起看」时，也可由孩子当面看完并亲自确认。"
                s.age == "a13" -> "还缺$what。请孩子打开自己的绑定手机，在「今天 → 去看、确认」亲自办理。" +
                    "还没绑定时，请登记监护人在网页点「手机扫码绑定」，用孩子自己的手机扫码绑定。"
                s.managed -> "$what：这是你的手机，替不了本人。请本人在绑定手机或本人账号里点「今天 → 去看、确认」。" +
                    "本人在场且网页有「本人在场，一起看」时，也可由本人当面确认。"
                else -> "还缺$what。请本人用自己的账号或绑定手机，在「今天 → 去看、确认」亲自办理。"
            }
        }
        if (s.items.any { it.scope == "训练" && it.status != "齐" && it.version == null }) out += "成品里找不到《安全须知》：请管理员先把模板更新好。"
        return out
    }

    /** 撤回以后档案由谁在网页上删。 */
    fun deleter(s: ConsentStatusDto): String = if (s.age in setOf("a06", "a13")) "你的监护人" else if (s.managed) "家里的管理员" else "你自己"

    fun seenKey(profileId: String, version: String) = "$profileId|$version"

    /**
     * 每台设备第一次练之前看一遍安全须知（决定 2）：这台手机就是本人的、没看过这一版的。
     * 代管的人、13–17 岁的确认写进记录；独立成年人只在本机记"看过了"。
     */
    data class FirstLook(val step: ConsentStep, val record: Boolean, val age: String = "")

    /** 这台手机要不要先看：按条目和看过的版本判，不看有没有告知文字（确认接口的回应可能不带已经齐的那几条）。 */
    fun needsLook(s: ConsentStatusDto, seen: Set<String>): Boolean {
        val item = s.items.firstOrNull { it.scope == "训练" && it.kind == "风险告知" && self(it) } ?: return false
        return item.version != null && seenKey(s.profileId, item.version) !in seen
    }

    fun firstLook(s: ConsentStatusDto, seen: Set<String>): FirstLook? {
        val item = s.items.firstOrNull { it.scope == "训练" && it.kind == "风险告知" && self(it) } ?: return null
        val step = stepOf(s, item) ?: return null
        if (seenKey(s.profileId, step.version) in seen) return null
        return FirstLook(step, record = s.managed || s.age == "a13", age = s.age)
    }

    /** 告知里的一段：标题、清单项、引用、分隔线、正文。 */
    sealed interface Block {
        data class Heading(val text: String) : Block
        data class Item(val text: String, val mark: String) : Block
        data class Quote(val text: String) : Block
        data class Para(val text: String) : Block
    }

    /** 把告知分段（成品《安全须知》是 Markdown，健康信息是一行一条）。 */
    fun blocks(text: String): List<Block> {
        val out = mutableListOf<Block>()
        for (raw in text.replace("\r\n", "\n").split("\n")) {
            val line = raw.trim()
            if (line.isEmpty() || Regex("^-{3,}$").matches(line)) continue
            val h = Regex("^#{1,6}\\s+(.+)$").find(line)
            val li = Regex("^[-*]\\s+(.+)$").find(line)
            val ol = Regex("^(\\d+)\\.\\s+(.+)$").find(line)
            when {
                h != null -> out += Block.Heading(h.groupValues[1])
                li != null -> out += Block.Item(li.groupValues[1], "·")
                ol != null -> out += Block.Item(ol.groupValues[2], "${ol.groupValues[1]}.")
                line.startsWith(">") -> line.removePrefix(">").trim().takeIf { it.isNotEmpty() }?.let { out += Block.Quote(it) }
                else -> out += Block.Para(line)
            }
        }
        return out
    }

    /** 一段文字按 **加粗** 切开：文字、是不是粗体。 */
    fun spans(text: String): List<Pair<String, Boolean>> {
        val out = mutableListOf<Pair<String, Boolean>>()
        var last = 0
        for (m in Regex("\\*\\*([^*]+)\\*\\*").findAll(text)) {
            if (m.range.first > last) out += text.substring(last, m.range.first) to false
            out += m.groupValues[1] to true
            last = m.range.last + 1
        }
        if (last < text.length) out += text.substring(last) to false
        return out
    }
}
