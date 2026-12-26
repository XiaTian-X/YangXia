package com.yangxia.app.data

import com.yangxia.app.network.VOICE_WAV_BYTES
import com.yangxia.app.network.VoiceBinding
import com.yangxia.app.network.VoiceManifest
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.ownerOrNull
import com.yangxia.app.security.validId
import com.yangxia.app.storage.CachedCourseEntity
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.StandardCopyOption
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.abs
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

internal data class PreparedVoice(val pin: String, val group: String, val itemIndex: Int, val pcm: ByteArray)

internal enum class VoiceStatus { READY, DOWNLOADING, DEFERRED, RETRY, NO_SPACE, EXPIRED, OFF, NO_MATCH }
internal data class VoiceSetting(
    val profileId: String, val scope: String, val status: VoiceStatus, val batches: Set<String> = emptySet(),
)

internal data class VoiceScope(val profileId: String, val key: String, val preference: String)

internal fun AuthCredentials.voiceScope(id: String): VoiceScope? {
    val session = sessionId?.takeIf(::validId) ?: return null
    val owner = ownerOrNull(id) ?: return null
    // 本人账号能保留本机关闭选择。重新扫码是另一台受权设备，不能承接任何上次绑定的文件或选项。
    val account = voiceHash("$serverUrl\u0000$owner\u0000$id".toByteArray())
    val key = voiceHash("$account|$session".toByteArray())
    return VoiceScope(id, key, if (sessionKind == "mobile_bound") key else account)
}

private const val MAX_LEASE = 7L * 24 * 60 * 60 * 1000
private val cacheHash = Regex("[a-f0-9]{64}")

@Serializable
internal data class VoiceLease(
    val binding: VoiceBinding, val serverNow: Long, val elapsed: Long, val boot: Int,
    val pin: String = UUID.randomUUID().toString(),
    val selected: Boolean = true,
    val frozen: Boolean = false,
) {
    fun valid(now: Long, wall: Long, bootCount: Int): Boolean {
        val delta = now - elapsed
        return boot >= 0 && bootCount == boot && elapsed >= 0 && delta in 0 until MAX_LEASE &&
            serverNow > 0 && binding.until > serverNow && delta < binding.until - serverNow &&
            abs(wall - serverNow - delta) <= 300_000L
    }
}

/**
 * 索引、更新和清理由仓库共用的 stateLock 串行化。播放器每帧只查内存，不碰网络、文件和密钥。
 * 临时文件和播放副本只放在应用私有的 noBackupFilesDir 下，索引不含课程原文、令牌或账号名称。
 */
internal class VoiceCache(
    private val root: File,
    private val bootCount: Int,
    private val elapsed: () -> Long,
    private val wall: () -> Long = System::currentTimeMillis,
) {
    // 损坏标记只用于显示恢复入口，不写入许可，也不让旧断点录音变为新课的默认录音。
    private data class Index(val entries: List<VoiceLease> = emptyList(), val damaged: Boolean = false)
    private val indexes = mutableMapOf<VoiceScope, Index>()
    private val playing = ConcurrentHashMap<String, VoiceLease>()
    // 只用时间戳避免每次短轮询重复读文件。首次打开、文件变化和实际开播总是重新核实内容。
    private val verified = mutableMapOf<File, Long>()
    @Volatile private var revoked = emptySet<String>()
    fun revoked(pin: String) = pin in revoked
    private val progress = mutableMapOf<VoiceScope, VoiceStatus>()
    val changed = MutableStateFlow(0L)
    private fun folder(scope: VoiceScope) = root.resolve(scope.key)
    private fun disabled(scope: VoiceScope) = root.resolve("off-" + scope.preference)
    private fun index(scope: VoiceScope) = folder(scope).resolve("clips.json")
    private fun recoveryHint(scope: VoiceScope) = folder(scope).resolve("needs-refresh")
    private fun audio(scope: VoiceScope, binding: VoiceBinding): File {
        require(cacheHash.matches(binding.digest))
        return folder(scope).resolve(binding.digest + ".wav")
    }

    private fun knownFile(file: File) = file.length() == VOICE_WAV_BYTES.toLong() &&
        verified[file] == file.lastModified()

    fun allowed(pin: String) = playing[pin]?.current() == true
    private fun VoiceLease.current() = valid(elapsed(), wall(), bootCount)
    fun enabled(scope: VoiceScope) = !disabled(scope).exists()

    private fun readIndex(file: File): Index = runCatching {
        if (!Files.isRegularFile(file.toPath(), LinkOption.NOFOLLOW_LINKS)) return Index()
        require(file.length() in 1..1_048_576L)
        val entries = Json.decodeFromString<List<VoiceLease>>(file.readText())
        // 正常清空会删除索引。旧录音仍能续播时，也不能掩盖当前录音损坏。
        val (valid, invalid) = entries.partition { cacheHash.matches(it.binding.digest) }
        Index(valid, damaged = entries.isEmpty() || invalid.any { it.selected })
    }.getOrDefault(Index(damaged = true))

    private fun load(scope: VoiceScope) = indexes.getOrPut(scope) {
        val result = readIndex(index(scope))
        if (Files.isRegularFile(recoveryHint(scope).toPath(), LinkOption.NOFOLLOW_LINKS))
            result.copy(damaged = true) else result
    }.entries

    // 进程可能在写完临时文件后、替换索引前退出。只回收本应用录音目录里的播放副本。
    // 不跟随链接。新进程尚无下载，运行中仅在本档已无许可时清掉所有临时文件。
    private fun prune(dir: File, entries: List<VoiceLease>, cold: Boolean = false) {
        runCatching {
            if (!Files.isDirectory(dir.toPath(), LinkOption.NOFOLLOW_LINKS)) return
            val keep = entries.filter { it.current() }.mapTo(mutableSetOf()) { it.binding.digest + ".wav" }
            dir.listFiles()?.forEach { file ->
                val temp = file.name == "pending.json" ||
                    (file.name.startsWith("receiving-") && file.extension == "part")
                val orphan = file.extension == "wav" && file.name !in keep
                if ((orphan || (temp && (cold || entries.isEmpty()))) && !file.isDirectory) {
                    verified.remove(file)
                    file.delete()
                }
            }
        }
    }

    init {
        // VoiceSync 是进程内单例。冷启动时即使没有重新联网或切回原档案也要清理。
        runCatching {
            root.listFiles()?.filter { cacheHash.matches(it.name) &&
                Files.isDirectory(it.toPath(), LinkOption.NOFOLLOW_LINKS) }?.forEach {
                prune(it, readIndex(it.resolve("clips.json")).entries, cold = true)
            }
        }
    }

    private fun save(scope: VoiceScope, entries: List<VoiceLease>, keepHint: Boolean = false) {
        val old = load(scope)
        // 先让原音轨失效。即使磁盘空间不足或进程中断也不能回滚到旧许可。
        for (prior in old) {
            val fresh = entries.firstOrNull { it.pin == prior.pin }
            if (fresh == null) playing.remove(prior.pin)
            else playing.replace(prior.pin, fresh)
        }
        // 即使有效条目没变，收到新清单也要替换坏索引，避免重启后再提示重试。
        if (old == entries && indexes[scope]?.damaged == keepHint) {
            if (entries.isEmpty()) prune(folder(scope), entries)
            return
        }
        indexes[scope] = Index()
        val file = index(scope)
        try {
            if (file.exists() && !file.delete()) throw IOException("无法清理旧的录音许可")
            // 本地清理可能重写索引。仅用一个空文件保留提示，不把坏条目或过期许可写回去。
            if (keepHint) {
                file.parentFile!!.mkdirs()
                recoveryHint(scope).createNewFile()
            } else Files.deleteIfExists(recoveryHint(scope).toPath())
            if (entries.isNotEmpty()) {
                file.parentFile!!.mkdirs()
                val stage = file.resolveSibling("pending.json")
                stage.writeText(Json.encodeToString(entries))
                Files.move(stage.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE)
            }
            indexes[scope] = Index(entries, damaged = keepHint)
        } finally {
            val saved = indexes[scope]?.entries.orEmpty()
            if (saved.isEmpty()) old.forEach { playing.remove(it.pin) }
            changed.value++
            prune(folder(scope), saved)
        }
    }

    fun setEnabled(scope: VoiceScope, enabled: Boolean) {
        val marker = disabled(scope)
        if (!enabled) {
            drop(scope)
            root.mkdirs()
            check(marker.exists() || marker.createNewFile())
        } else {
            check(!marker.exists() || marker.delete())
            progress[scope] = VoiceStatus.DOWNLOADING
        }
        changed.value++
    }

    fun forgetExcept(keep: Set<VoiceScope>) {
        indexes.keys.filterNot { it in keep }.forEach { drop(it) }
        val allowed = keep.map { it.key }.toSet()
        runCatching {
            root.listFiles()?.filter { it.isDirectory && it.name !in allowed }?.forEach { it.deleteRecursively() }
        }
    }

    fun drop(scope: VoiceScope) {
        // 先在内存作废，即使系统暂时拒绝清理目录，也不能从旧文件重新加载许可。
        indexes.put(scope, Index())?.entries?.forEach { playing.remove(it.pin) }
        progress.remove(scope)
        verified.keys.removeAll { it.parentFile == folder(scope) }
        changed.value++
        runCatching {
            index(scope).delete()
            if (folder(scope).deleteRecursively()) indexes.remove(scope)
        }
    }

    fun retain(scope: VoiceScope, ids: Set<String>) {
        val old = load(scope)
        val keep = old.filter { it.binding.courseRecordId in ids && it.current() }
        val damaged = indexes[scope]?.damaged == true
        if (old.size != keep.size || (ids.isEmpty() && damaged)) {
            progress[scope] = if (old.any { it.binding.courseRecordId in ids && !it.current() })
                VoiceStatus.EXPIRED else VoiceStatus.NO_MATCH
            // 此方法由今天、作废和回执共用。磁盘拒写时只丢本档可选声音，不能中断原有课程更新。
            try {
                save(scope, keep, keepHint = damaged && ids.isNotEmpty())
            } catch (_: IOException) {
                drop(scope)
            } catch (_: SecurityException) {
                drop(scope)
            }
        } else if (ids.isEmpty() && scope in progress && progress[scope] != VoiceStatus.NO_MATCH) {
            // 重开开关或旧许可已过期时，索引可能已经为空。没有可用课时不会再收到下载结果。
            progress[scope] = VoiceStatus.NO_MATCH
            changed.value++
        }
    }

    /** 新课只从当前清单选。普通换声或停止默认时，可以保留已经开练且仍有许可的旧修订，期限绝不顺延。 */
    fun accept(
        scope: VoiceScope, rows: List<CachedCourseEntity>, manifest: VoiceManifest, start: Long,
    ): List<VoiceBinding> {
        check(enabled(scope))
        val old = load(scope)
        val allowed = manifest.allowedPermissions.toSet()
        val removed = old.filter { it.frozen && it.binding.permission !in allowed }.map { it.pin }
        if (removed.isNotEmpty()) revoked = removed.toSet()
        val current = manifest.voices.filter { clip ->
            clip.permission in allowed && rows.any { it.profileId == scope.profileId && clip.matches(it) }
        }
        require(current.distinctBy { it.courseRecordId }.size == current.size)
        val next = current.mapNotNull { binding ->
            val previous = old.firstOrNull {
                it.current() && it.binding.copy(until = binding.until) == binding
            }
            val lease = VoiceLease(binding, manifest.serverNow, start, bootCount)
            if (!lease.current()) null else if (previous == null) lease
                else lease.copy(pin = previous.pin, frozen = previous.frozen)
        }
        val retired = old.filter { entry ->
            entry.frozen && entry.current() && entry.binding.permission in allowed &&
                rows.any { it.profileId == scope.profileId && entry.binding.matches(it) } &&
                next.none { it.pin == entry.pin }
        }.map { it.copy(selected = false) }
        val statuses = next.map { it.binding }.distinctBy { it.digest }
        val needed = statuses.filterNot { knownFile(audio(scope, it)) }
        val state = when {
            current.isNotEmpty() && next.isEmpty() -> VoiceStatus.EXPIRED
            needed.isNotEmpty() -> VoiceStatus.DOWNLOADING
            next.isNotEmpty() -> VoiceStatus.READY
            else -> VoiceStatus.NO_MATCH
        }
        if (old.isNotEmpty() || current.isNotEmpty() || scope in progress || indexes[scope]?.damaged == true)
            progress[scope] = state
        save(scope, next + retired)
        changed.value++
        return needed
    }

    /** 首次加载或文件变动后在锁外重验，不能只按长度判断完整。 */
    fun verifyStored(scope: VoiceScope, binding: VoiceBinding): Long? {
        val file = audio(scope, binding)
        val stamp = file.lastModified()
        return stamp.takeIf {
            file.length() == VOICE_WAV_BYTES.toLong() && isVoiceWav(file.readBytes(), binding.digest)
        }
    }

    fun unchecked(scope: VoiceScope): VoiceBinding? =
        load(scope).firstOrNull { entry ->
            val file = audio(scope, entry.binding)
            entry.selected && entry.current() && file.isFile && !knownFile(file)
        }?.binding

    fun checked(scope: VoiceScope, binding: VoiceBinding, stamp: Long?): Boolean {
        if (!enabled(scope) || load(scope).none { it.selected && it.binding == binding }) return false
        val file = audio(scope, binding)
        if (knownFile(file)) return true
        if (stamp == null || stamp != file.lastModified()) {
            verified.remove(file)
            file.delete()
            return false
        }
        verified[file] = stamp
        progress[scope] = VoiceStatus.READY
        changed.value++
        return true
    }

    /** 完整校验和暂存都在锁外完成，只在最终仍被授权时原子换入。 */
    fun stage(scope: VoiceScope, binding: VoiceBinding, bytes: ByteArray): File {
        require(isVoiceWav(bytes, binding.digest))
        val temp = File.createTempFile("receiving-", ".part", folder(scope))
        try {
            temp.writeBytes(bytes)
            return temp
        } catch (e: Exception) {
            temp.delete()
            throw e
        }
    }

    fun install(scope: VoiceScope, binding: VoiceBinding, staged: File) {
        check(enabled(scope) && load(scope).any { it.binding == binding && it.selected && it.current() })
        val file = audio(scope, binding)
        Files.move(staged.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE)
        verified[file] = file.lastModified()
        progress[scope] = VoiceStatus.READY
        changed.value++
    }

    fun failed(scope: VoiceScope, deferred: Boolean = false) {
        val entries = load(scope)
        if (entries.any { it.selected && !knownFile(audio(scope, it.binding)) } ||
            progress[scope] == VoiceStatus.DOWNLOADING) {
            progress[scope] = when {
                deferred -> VoiceStatus.DEFERRED
                root.usableSpace < VOICE_WAV_BYTES -> VoiceStatus.NO_SPACE
                else -> VoiceStatus.RETRY
            }
            changed.value++
        }
    }

    fun setting(scope: VoiceScope): VoiceSetting? {
        if (!enabled(scope)) return VoiceSetting(scope.profileId, scope.key, VoiceStatus.OFF)
        val old = load(scope)
        if (old.any { !it.current() }) retain(scope, old.map { it.binding.courseRecordId }.toSet())
        val live = load(scope).filter { it.selected && it.current() }
        val state = when {
            indexes[scope]?.damaged == true -> VoiceStatus.RETRY
            live.isNotEmpty() && live.all { knownFile(audio(scope, it.binding)) } -> VoiceStatus.READY
            live.isNotEmpty() && progress[scope] == VoiceStatus.READY -> VoiceStatus.RETRY
            else -> progress[scope] ?: if (live.isNotEmpty()) VoiceStatus.RETRY else return null
        }
        return VoiceSetting(scope.profileId, scope.key, state, live.map { it.binding.batchId }.toSet())
    }

    fun candidate(scope: VoiceScope, row: CachedCourseEntity, pin: String?): VoiceLease? {
        if (!enabled(scope) || row.profileId != scope.profileId) return null
        return load(scope).singleOrNull {
            (if (pin == null) it.selected else it.frozen && it.pin == pin) &&
                it.current() && it.binding.matches(row)
        }
    }

    fun readPcm(scope: VoiceScope, entry: VoiceLease): ByteArray? {
        val file = audio(scope, entry.binding)
        if (file.length() != VOICE_WAV_BYTES.toLong()) return null
        val data = file.readBytes()
        return if (isVoiceWav(data, entry.binding.digest)) data.copyOfRange(62, data.size) else null
    }

    fun freeze(scope: VoiceScope, entry: VoiceLease, pcm: ByteArray?): PreparedVoice? {
        val current = load(scope)
        val active = current.firstOrNull { it.pin == entry.pin && it.current() } ?: return null
        val file = audio(scope, active.binding)
        if (pcm == null) {
            verified.remove(file)
            file.delete()
            failed(scope)
            return null
        }
        verified[file] = file.lastModified()
        val pinned = active.copy(frozen = true)
        if (!active.frozen) save(scope, current - active + pinned, keepHint = indexes[scope]?.damaged == true)
        else changed.value++
        playing[entry.pin] = pinned
        return PreparedVoice(entry.pin, active.binding.phaseGroup, active.binding.itemIndex, pcm)
    }
}
