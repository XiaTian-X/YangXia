package com.yangxia.app.ui.screens

import com.yangxia.app.day.Readiness
import com.yangxia.app.day.StretchPosition
import com.yangxia.app.day.StretchSequence
import com.yangxia.app.day.dayJson
import kotlinx.serialization.encodeToString
import okio.ByteString.Companion.encodeUtf8

// 18–39 岁居家起始版第七章。只在本版文字中显示原条件，不据此推断个人情况或增加站起步骤。
internal const val STRETCH_RISE_NOTE = "有高血压（包括吃药控制住的）时，做完趴着、躺着的动作，先侧身坐起来，停两三口气再站起来。"

internal fun showStretchRiseNote(chaptered: Boolean, index: Int, position: StretchPosition): Boolean =
    chaptered && (index == 0 || when (position.step.name) {
        "臀肌 · 仰卧 4 字", "婴儿式", "猫牛式和婴儿式", "收尾深呼吸" -> true
        "髋屈肌 · 跪姿弓步" -> position.side == 2
        else -> false
    })

/** 只描述原顺序中的连续位置。不切课程、不设新的计时或确认点。 */
internal data class StretchChapter(val title: String, val startIndex: Int, val count: Int, val seconds: Int) {
    operator fun contains(index: Int) = index in startIndex until startIndex + count
}

// 原成品解码后的完整说明、限制、侧别、呼吸和用量。版本不明时沿用原引导，不猜章节。
// 与独立读卡的校验各自生效。本映射不能用作打开读卡、判定适用或记录活动的依据。
private const val REST_SEQUENCE = "21ef1b3b84de2d143b8ff09e5058f4792ee8caabc4c47061d336a5bf6a6c0e0f"
private const val LEG_SEQUENCE = "700e681e0dbd4f20d014f25d8e86233580b4039d261c39eb47b13dd2276180d0"

internal fun stretchChapters(
    product: String?,
    spec: Readiness,
    sequence: StretchSequence,
    key: String,
): List<StretchChapter> {
    if (product != "18-39岁-居家版" || spec.age != "a18" || spec.venue != "home" ||
        spec.version != 1 || spec.week !in 1..4 || spec.stretches[key] != sequence) return emptyList()
    val hash = dayJson.encodeToString(sequence).encodeUtf8().sha256().hex()
    val groups = when {
        key == "rest" && hash == REST_SEQUENCE -> listOf("下肢灵活性" to 5, "背部与手臂" to 4, "放松整理" to 1)
        key == "A" && hash == LEG_SEQUENCE -> listOf("腿臀拉伸" to 5, "收尾深呼吸" to 1)
        else -> return emptyList()
    }
    var step = 0
    var offset = 0
    return groups.map { (title, size) ->
        val block = sequence.steps.subList(step, step + size)
        val count = block.size + block.count { it.perSide }
        val seconds = block.sumOf { (it.seconds ?: return emptyList()) * if (it.perSide) 2 else 1 }
        val chapter = StretchChapter(title, offset, count, seconds)
        step += size
        offset += count
        chapter
    }
}

/** 提示只解释当前页，不根据剩余时间推断本人已回位。 */
internal fun stretchReturnHint(position: StretchPosition, last: Boolean, rest: Boolean): String = when {
    last && rest -> "先慢慢回位。回到原时段，再核对整轮是否做完。"
    last -> "这段计时已结束。请按实际情况确认本次整理。"
    position.side == 1 -> "慢慢回位，稳住后再换另一侧。"
    else -> "慢慢回位，稳住后再看下一项。"
}
