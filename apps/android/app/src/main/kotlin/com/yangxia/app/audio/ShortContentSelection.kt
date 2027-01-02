package com.yangxia.app.audio

import android.content.Context
import com.yangxia.app.data.shortContentAllowed
import com.yangxia.app.data.shortContentScopeKey

/** 一次试听或开练的音源，引用相同才允许已准备的样点开声。 */
internal class ShortOutput(val audio: OnlineShortAudio, val source: OnlineShortPlayback? = null)

/** 引擎锁内使用。只查当前作用域的内存快照，不在节拍上读磁盘或计算摘要。 */
internal class ShortContentSelection(
    selected: OnlineShortAudio?,
    root: OnlineShortAudio?,
    private val scopeKey: () -> String?,
    private val allowed: (String) -> Boolean,
) {
    private val originalScope = scopeKey()
    private var detached = false
    private var remote: ShortOutput? = null
    private val fallback = root?.let {
        // 停用后只允许可核实的根录音，不把其文字转送给系统朗读。
        val bank = it.bank
        ShortOutput(it.copy(bank = ShortVoiceBank(bank.clips, bank.sampleRate, bank.timbre, embedded = true)))
    }
    private var local = selected?.let { ShortOutput(it) } ?: fallback

    private fun inScope(): Boolean {
        if (originalScope == null || originalScope != scopeKey()) detached = true
        return !detached
    }

    private fun valid(audio: OnlineShortAudio): Boolean = inScope() &&
        runCatching { allowed(audio.contentId) }.getOrDefault(false) && inScope()

    fun bind(playback: OnlineShortPlayback?): Boolean {
        remote = playback?.let { ShortOutput(it.audio, it) }
        return current()?.source != null
    }

    fun local(): ShortOutput? {
        val selected = local ?: return null
        if (valid(selected.audio)) return selected
        local = fallback?.takeIf { it !== selected && it.audio.contentId != selected.audio.contentId && valid(it.audio) }
        return local
    }

    fun current(): ShortOutput? {
        val active = remote ?: return local()
        // 内容停用优先于单份许可撤回，不能经由别名或过期回退路径重播它。
        val authorized = active.source?.allowed() == true
        if (!valid(active.audio)) {
            local = fallback?.takeIf { it.audio.contentId != active.audio.contentId }
        } else if (authorized) return active
        remote = null
        return local()
    }

    fun retains(output: ShortOutput): Boolean {
        if (output.source != null) return current() === output
        // 在线包本拍放不下而预备内置退路时，也要先处理原包刚刚收到的整份停用。
        if (remote != null) current()
        return local() === output
    }
}

internal fun ShortVoiceLibrary.selection(context: Context, timbre: String?): ShortContentSelection =
    ShortContentSelection(localAudio(timbre), rootAudio, { shortContentScopeKey(context) }) {
        shortContentAllowed(context, it)
    }

internal fun playableBundledTimbre(context: Context, timbre: String?): String? =
    shortVoiceLibrary(context).selection(context, timbre).local()?.audio?.bank?.timbre

internal fun hasPlayableBundledShort(context: Context, timbre: String?): Boolean =
    shortVoiceLibrary(context).selection(context, timbre).local() != null
