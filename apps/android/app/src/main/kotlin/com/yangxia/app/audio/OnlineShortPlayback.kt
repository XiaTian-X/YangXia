package com.yangxia.app.audio

import java.util.concurrent.atomic.AtomicBoolean

/** 内容可在同一授权范围复用，播放引用只属于一次试听或一次开练。 */
internal data class OnlineShortAudio(
    val bank: ShortVoiceBank,
    val contentId: String,
    val compatId: String,
)

/** 仅在进程内传递。断点只写 pin，恢复时必须另由持有授权的仓储重新核实。 */
class OnlineShortPlayback internal constructor(
    internal val pin: String,
    internal val audio: OnlineShortAudio,
    allowed: () -> Boolean,
) {
    private val invalid = AtomicBoolean(false)
    internal val allowed: () -> Boolean = {
        // 失效不可逆。一次离线误判也不能在半组突然切回先前的声音。
        if (!invalid.get() && !runCatching(allowed).getOrDefault(false)) invalid.set(true)
        !invalid.get()
    }
}

/** 仅约束动作长讲解。换气教学、声音下限、已撤销的录音都不由“只看文字”开关授予。 */
internal class NarrationChoice(
    val sameVoiceTextOnly: Boolean,
    private val short: OnlineShortPlayback?,
    private val stillSelected: () -> Boolean = { true },
) {
    fun allowTrack(authorized: Boolean): Boolean =
        authorized && (!sameVoiceTextOnly || (short == null || short.allowed()) && stillSelected())

    fun allowSystem(state: String): Boolean = state != "explain" || !sameVoiceTextOnly
}

/** 整句和同拍双声都按完整采样数核对。到点不能追赶、截尾或补第二声。 */
internal fun OfflinePhrase.latestShortStart(windowSeconds: Double): Long? {
    if (rate <= 0 || !windowSeconds.isFinite() || pcm.isEmpty()) return null
    val spare = windowSeconds - pcm.size.toDouble() / rate
    if (spare < 0) return null
    return (spare * 1000).toLong().coerceAtMost(150)
}
