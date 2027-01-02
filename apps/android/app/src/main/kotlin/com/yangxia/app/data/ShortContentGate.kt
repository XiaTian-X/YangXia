package com.yangxia.app.data

import android.content.Context
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

private val contentIdPattern = Regex("[a-f0-9]{64}")

@Serializable
internal data class ShortStops(
    val ids: Set<String> = emptySet(),
    val tones: Set<String> = emptySet(),
    val unknown: Boolean = false,
) {
    fun allows(id: String) = !unknown && contentIdPattern.matches(id) && id !in ids
}

// 这里没有登录令牌、原件、个人采用摘要或可播放的授权。停用只能收紧，退出、过期、清缓存和旧站空应答均不能解除。
internal class ShortStopStore(private val root: File) {
    private val states = mutableMapOf<String, ShortStops>()
    private data class Active(val scope: VoiceScope?, val visit: String, val stops: ShortStops)
    @Volatile private var active: Active? = null
    private var generation = 0L

    private fun file(key: String) = root.resolve(voiceHash(key.toByteArray()) + ".json")
    private val requests = mutableMapOf<String, Int>()
    private fun guard(key: String) = file(key).let { it.resolveSibling(it.name + ".checking") }
    private fun read(preference: String): ShortStops = runCatching {
        val source = file(preference)
        val pending = !Files.notExists(source.resolveSibling(source.name + ".pending").toPath(), NOFOLLOW_LINKS)
        if (Files.notExists(source.toPath(), NOFOLLOW_LINKS)) return@runCatching ShortStops(unknown = pending)
        require(Files.isRegularFile(source.toPath(), NOFOLLOW_LINKS) && source.length() in 1..4_194_304L)
        val bytes = source.readText()
        val text = bytes.substringAfter('\n')
        require(voiceHash((preference + text).toByteArray()) == bytes.substringBefore('\n'))
        val value = Json.decodeFromString<ShortStops>(text)
        require(value.ids.all(contentIdPattern::matches) && value.tones.all { it == "male" || it == "female" })
        if (pending) value.copy(unknown = true) else value
    }.getOrElse { ShortStops(unknown = true) }

    private fun persist(preference: String, value: ShortStops) {
        root.mkdirs()
        val source = file(preference)
        val stage = source.resolveSibling(source.name + ".pending")
        val text = Json.encodeToString(value)
        FileOutputStream(stage).use {
            it.write((voiceHash((preference + text).toByteArray()) + "\n" + text).toByteArray())
            it.fd.sync()
        }
        Files.move(stage.toPath(), source.toPath(), ATOMIC_MOVE)
        check(read(preference) == value)
    }

    @Synchronized fun state(key: VoiceScope) = states.getOrPut(key.preference) {
        val stored = read(key.preference)
        if (Files.notExists(guard(key.preference).toPath(), NOFOLLOW_LINKS)) stored else stored.copy(unknown = true)
    }

    // 先落盘再请求。收到清单才发现磁盘已满时，即使建不出 .pending，离线重启也不会重用旧许可。
    @Synchronized private fun begin(key: VoiceScope) {
        state(key)
        val name = key.preference
        val count = requests[name] ?: 0
        if (count == 0) {
            root.mkdirs()
            val marker = guard(name)
            if (Files.notExists(marker.toPath(), NOFOLLOW_LINKS)) Files.createFile(marker.toPath())
            if (!Files.isRegularFile(marker.toPath(), NOFOLLOW_LINKS)) throw IOException("无法保存短口令核对状态")
            FileOutputStream(marker).use { it.write(1); it.fd.sync() }
        }
        requests[name] = count + 1
    }

    @Synchronized private fun finish(key: VoiceScope) {
        val name = key.preference
        val count = requests.getValue(name)
        if (count > 1) {
            requests[name] = count - 1
            return
        }
        requests.remove(name)
        // 正常断网且没有未写入的限制，可以继续使用原本有效的离线许可。
        if (!state(key).unknown) runCatching { Files.deleteIfExists(guard(name).toPath()) }
    }

    suspend fun <T> checking(key: VoiceScope, requestAndStore: suspend () -> T): T {
        begin(key)
        try {
            return requestAndStore()
        } finally {
            finish(key)
        }
    }

    @Synchronized fun lock() { active = null }

    @Synchronized fun activate(key: VoiceScope?) {
        if (active != null && active?.scope == key) return
        active = null
        val known = key?.let(::state) ?: ShortStops()
        active = Active(key, (++generation).toString(), known)
    }

    @Synchronized fun record(
        key: VoiceScope, ids: Set<String>, affected: Set<String> = emptySet(), complete: Boolean = false,
    ): ShortStops {
        val old = state(key)
        val valid = ids.all(contentIdPattern::matches) && affected.all { it == "male" || it == "female" }
        val next = ShortStops(old.ids + ids.filter(contentIdPattern::matches), old.tones + affected,
            !valid || (old.unknown && !complete))
        if (next == old && !old.unknown) return old
        fun replace(value: ShortStops) {
            states[key.preference] = value
            active?.takeIf { it.scope?.preference == key.preference }?.let { active = it.copy(stops = value) }
        }
        // 先通知播放线程，再原子落盘。失败不使用旧许可，待完整清单重新核对。
        replace(if (old.unknown) next.copy(unknown = true) else next)
        try {
            persist(key.preference, next)
            replace(next)
        } catch (_: Exception) {
            replace(next.copy(unknown = true))
        }
        return state(key)
    }

    fun scopeKey(): String? = active?.takeUnless { it.stops.unknown }?.visit
    fun allowed(contentId: String) = active?.stops?.allows(contentId) == true
}

private object ShortStopHolder {
    @Volatile private var current: ShortStopStore? = null
    fun get(context: Context): ShortStopStore = current ?: synchronized(this) {
        current ?: ShortStopStore(context.applicationContext.noBackupFilesDir.resolve("short-stops-v1")).also { current = it }
    }
    fun peek() = current
}

internal fun contentStops(context: Context) = ShortStopHolder.get(context)
internal fun activateShortContentScope(context: Context, scope: VoiceScope?) = contentStops(context).activate(scope)
internal fun stopShortContents(context: Context, scope: VoiceScope, ids: Set<String>) {
    contentStops(context).record(scope, ids)
}

// 播放线程只读当前快照。切档后即使又快速切回，旧队列的 visit 亦不能复用。
@Suppress("UNUSED_PARAMETER")
internal fun shortContentScopeKey(context: Context): String? = ShortStopHolder.peek()?.scopeKey()
@Suppress("UNUSED_PARAMETER")
internal fun shortContentAllowed(context: Context, contentId: String): Boolean =
    ShortStopHolder.peek()?.allowed(contentId) == true
