package com.yangxia.app.ui.screens

import com.yangxia.app.day.*
import kotlinx.serialization.encodeToString
import okio.ByteString.Companion.encodeUtf8

/** 只决定是否给原说明配图。不能用这个结果选课、登记、改变音量或代替章节和资格校验。 */
internal enum class GuideUse(val scope: String) {
    REST("rest"), WARMUP("warmup"), COOLDOWN("cooldown"),
}

// 以 dayJson 解码后完整序列为准。即使动作名没变，支点、备注、呼吸或动作顺序变化也须重新核对。
private val warmupSources = mapOf(
    "A" to "526cbec36fc88a6b7fa9e984f0c4843afced1d73fd5625f0d1b926ae98e93743",
    "B" to "0091e140f5b6d7cc8f34971b18d4d3824b879cfa7ec064523011f708c019df39",
    "C" to "e3790ea54078e8f57f8c92bd6d6f937cda1f22bdc3d91764a4284b8c6a6b37ed",
)
private val cooldownSources = mapOf(
    "A" to LEG_SEQUENCE,
    "B" to "e32d15fd5a156e9dda5c5f3861a8b3a65476a622219dedf3e799f2c64d3a5bb0",
    "C" to "9ed71a05897224e35b1ff12e8a2ec7fb895652c985ac13f3913a8695ea5f0ae5",
    "D" to "3eb860282ecce640ca2a05ec1ec56690174e2e26eaf5417e4a8a5fe095a74f99",
)

internal fun guideUse(
    product: String?, spec: Readiness, source: StretchSequence, key: String?, warmup: Boolean,
    relaxId: String? = null, assignmentId: String? = null,
): GuideUse? {
    if (product != FRIDAY_PRODUCT || spec.age != "a18" || spec.venue != "home" ||
        spec.version != 1 || spec.week !in 1..4) return null
    if (relaxId != null) {
        // 临时活动没有 guideKey 和时段，只给已核的本项加图，不开启预约预览、选修点读或打卡。
        if (warmup || relaxId != "stretch" || source != spec.stretches["rest"] ||
            (if (assignmentId == null) key != null else key != "rest")) return null
        return GuideUse.REST.takeIf { source.guideDigest() == REST_SEQUENCE }
    }
    if (assignmentId != null || key == null) return null
    val original = if (warmup) spec.warmups else spec.stretches
    val approved = if (warmup) warmupSources else cooldownSources
    if (source != original[key] || source.guideDigest() != approved[key]) return null
    return if (warmup) GuideUse.WARMUP else GuideUse.COOLDOWN
}

internal fun StretchSequence.guideDigest() = dayJson.encodeToString(this).encodeUtf8().sha256().hex()

// 只有这些原文明确写了左右例子。另一侧不重新解释其他字句，也不翻转示例图。
internal fun StretchPosition.swapsGuideSide() = recoverySwapsSides(this) ||
    (side == 2 && step.perSide && step.name in setOf("后三角 · 横臂", "三头 · 举臂屈肘"))

internal fun StretchPosition.guideText(text: String): String {
    if (!swapsGuideSide()) return text
    if (recoverySwapsSides(this)) return recoverySideText(this, text)
    return buildString(text.length) {
        text.forEach { append(when (it) { '左' -> '右'; '右' -> '左'; else -> it }) }
    }
}

internal enum class GuideMedia { NONE, TEXT, PREVIEW, STILL }

/** 输入均来自已允许的原引导。运行时不使用预览的最后一帧；无明确侧别就不留下示例侧。 */
internal fun guideMedia(
    use: GuideUse?, position: StretchPosition, running: Boolean, finished: Boolean, suppressed: Boolean,
    available: (String, String, Int, Boolean) -> Boolean,
): GuideMedia {
    if (use == null || suppressed || finished) return GuideMedia.NONE
    val step = position.step
    if (step.name in setOf("收尾深呼吸", "升温", "关节绕环")) return GuideMedia.NONE
    if (running && (position.side != 0 || step.name !in setOf("背阔肌", "婴儿式") ||
            use == GuideUse.WARMUP)) return GuideMedia.NONE
    if ((step.perSide && position.side !in 1..2) || (!step.perSide && position.side != 0)) return GuideMedia.NONE
    if (position.side == 2) return GuideMedia.TEXT
    if (!available(use.scope, step.name, position.side, running)) return if (running) GuideMedia.NONE else GuideMedia.TEXT
    return if (running) GuideMedia.STILL else GuideMedia.PREVIEW
}
