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

internal data class PreparedVoice(
    val pin: String,
    val group: String,
    val itemIndex: Int,
    val pcm: ByteArray,
    val scriptId: String = VoiceScripts.DEFAULT_SCRIPT_ID,
)

internal enum class VoiceStatus { READY, DOWNLOADING, DEFERRED, PARTIAL, RETRY, NO_SPACE, EXPIRED, OFF, NO_MATCH, SERVER_UPDATE }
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
    val requirePair: Boolean = false,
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

    private fun knownFile(file: File, binding: VoiceBinding): Boolean {
        val spec = binding.specOrNull() ?: return false
        return file.length() == spec.wavBytes.toLong() && verified[file] == file.lastModified()
    }

    private fun allSelectedReady(scope: VoiceScope): Boolean {
        val live = load(scope).filter { it.selected && it.current() }
        return live.isNotEmpty() && live.all { knownFile(audio(scope, it.binding), it.binding) }
    }

    fun allowed(pin: String) = playing[pin]?.current() == true
    internal fun downloadStartMillis(): Long = elapsed()

    private fun VoiceLease.current() = valid(elapsed(), wall(), bootCount)
    fun enabled(scope: VoiceScope) = !disabled(scope).exists()

    private fun readIndex(file: File): Index = runCatching {
        if (!Files.isRegularFile(file.toPath(), LinkOption.NOFOLLOW_LINKS)) return Index()
        require(file.length() in 1..1_048_576L)
        val entries = Json.decodeFromString<List<VoiceLease>>(file.readText())
        // 正常清空会删除索引。旧录音仍能续播时，也不能掩盖当前录音损坏。
        val (valid, invalid) = entries.partition { cacheHash.matches(it.binding.digest) && it.binding.specOrNull() != null }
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

    fun drop(scope: VoiceScope, serverUpdate: Boolean = false) {
        // 先在内存作废，即使系统暂时拒绝清理目录，也不能从旧文件重新加载许可。
        indexes.put(scope, Index())?.entries?.forEach { playing.remove(it.pin) }
        if (serverUpdate) progress[scope] = VoiceStatus.SERVER_UPDATE else progress.remove(scope)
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

    /** 单件已失效，重新核权又断网。只停用该许可，保留其余未过期的许可和刷新提示。 */
    fun unconfirmed(scope: VoiceScope, permission: String) {
        val keep = load(scope).filter { it.binding.permission != permission && it.current() }
        save(scope, keep, keepHint = true)
    }

    /** 新课只从当前清单选。普通换声、切默认音色或停止默认时，可以保留已经开练且仍有许可的旧修订，期限绝不顺延。 */
    fun accept(
        scope: VoiceScope, rows: List<CachedCourseEntity>, manifest: VoiceManifest, start: Long,
    ): List<VoiceBinding> {
        check(enabled(scope))
        val old = load(scope)
        val allowed = manifest.allowedPermissions.toSet()
        fun validPair(clip: VoiceBinding) = clip.pairingId == null ||
            manifest.supportsPlan && clip.pairingId in manifest.allowedPairings &&
                clip.sameVoice(clip.requestedTimbre, clip.shortContentId, clip.shortCompatId, clip.shortRevision)
        val removed = old.filter { it.frozen && it.binding.permission !in allowed }.map { it.pin }
        if (removed.isNotEmpty()) revoked = revoked + removed
        val current = manifest.voices.filter { clip ->
            validPair(clip) && clip.permission in allowed && rows.any { it.profileId == scope.profileId && clip.matches(it) }
        }
        require(current.distinctBy { it.courseRecordId to it.phaseGroup }.size == current.size)
        val next = current.mapNotNull { binding ->
            val previous = old.firstOrNull {
                // 同一音色重新被选中时，不能把已退下的练中断点续成新许可。
                it.selected && !it.frozen && it.current() && it.binding.copy(until = binding.until) == binding
            }
            val lease = VoiceLease(binding, manifest.serverNow, start, bootCount)
            if (!lease.current()) null else if (previous == null) lease
                else lease.copy(pin = previous.pin, frozen = previous.frozen)
        }
        val retired = old.filter { entry ->
            entry.frozen && entry.current() && (!entry.requirePair || validPair(entry.binding)) && entry.binding.permission in allowed &&
                rows.any { it.profileId == scope.profileId && entry.binding.matches(it) } &&
                next.none { it.pin == entry.pin }
        }.map {
            // 解除同声关系不撤销独立的收听许可。原课只去掉失效关联，不延长原期限。
            val clip = if (validPair(it.binding)) it.binding else it.binding.copy(
                pairingId = null, shortContentId = null, shortCompatId = null, shortRevision = null)
            it.copy(selected = false, binding = clip)
        }
        val statuses = next.map { it.binding }.distinctBy { it.digest }
        val needed = statuses.filterNot { knownFile(audio(scope, it), it) }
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
        val spec = binding.specOrNull() ?: return null
        val file = audio(scope, binding)
        val stamp = file.lastModified()
        return stamp.takeIf { readWave(file, binding, spec) != null }
    }

    fun uncheckedFiles(scope: VoiceScope): List<VoiceBinding> =
        load(scope).filter { entry ->
            val file = audio(scope, entry.binding)
            entry.selected && entry.current() && file.isFile && !knownFile(file, entry.binding)
        }.map { it.binding }.distinctBy { it.digest }

    fun unchecked(scope: VoiceScope): VoiceBinding? = uncheckedFiles(scope).firstOrNull()

    fun checked(scope: VoiceScope, binding: VoiceBinding, stamp: Long?): Boolean {
        if (!enabled(scope) || load(scope).none { it.selected && it.binding == binding }) return false
        val file = audio(scope, binding)
        if (knownFile(file, binding)) return true
        if (stamp == null || stamp != file.lastModified()) {
            verified.remove(file)
            // 锁外读取可能晚于另一次原子安装。坏文件由下一次正确的文件直接替换。
            return false
        }
        verified[file] = stamp
        if (allSelectedReady(scope)) progress[scope] = VoiceStatus.READY
        changed.value++
        return true
    }

    /** 完整校验和暂存都在锁外完成，只在最终仍被授权时原子换入。 */
    fun stage(scope: VoiceScope, binding: VoiceBinding, bytes: ByteArray): File {
        val spec = requireNotNull(binding.specOrNull()) { "未识别的受控稿本" }
        require(isVoiceWav(bytes, binding.digest, spec.scriptId))
        val temp = File.createTempFile("receiving-", ".part", folder(scope))
        try {
            temp.writeBytes(bytes)
            return temp
        } catch (e: Exception) {
            temp.delete()
            throw e
        }
    }

    fun needsDigest(scope: VoiceScope, digest: String): Boolean =
        enabled(scope) && load(scope).any { it.selected && it.current() && it.binding.digest == digest }

    fun activeBindingForDigest(scope: VoiceScope, digest: String, rows: List<CachedCourseEntity>): VoiceBinding? =
        if (!enabled(scope)) null
        else load(scope).firstOrNull { lease ->
            lease.selected && lease.current() && lease.binding.digest == digest &&
                rows.any { it.profileId == scope.profileId && lease.binding.matches(it) }
        }?.binding

    fun install(scope: VoiceScope, binding: VoiceBinding, staged: File) {
        check(enabled(scope) && load(scope).any { it.binding == binding && it.selected && it.current() })
        val file = audio(scope, binding)
        Files.move(staged.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE)
        verified[file] = file.lastModified()
        if (allSelectedReady(scope)) progress[scope] = VoiceStatus.READY
        changed.value++
    }

    fun failed(scope: VoiceScope, deferred: Boolean = false) {
        val missing = load(scope).filter {
            it.selected && it.current() && !knownFile(audio(scope, it.binding), it.binding)
        }
        val neededBytes = missing.maxOfOrNull { it.binding.wavBytes } ?: VOICE_WAV_BYTES
        if (missing.isNotEmpty() || progress[scope] == VoiceStatus.DOWNLOADING) {
            progress[scope] = when {
                deferred -> VoiceStatus.DEFERRED
                root.usableSpace < neededBytes -> VoiceStatus.NO_SPACE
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
        val ready = live.count { knownFile(audio(scope, it.binding), it.binding) }
        val state = when {
            indexes[scope]?.damaged == true -> VoiceStatus.RETRY
            live.isNotEmpty() && ready == live.size -> VoiceStatus.READY
            ready > 0 && progress[scope] !in setOf(VoiceStatus.DOWNLOADING, VoiceStatus.DEFERRED, VoiceStatus.NO_SPACE) ->
                VoiceStatus.PARTIAL
            live.isNotEmpty() && progress[scope] in setOf(VoiceStatus.READY, VoiceStatus.NO_MATCH) -> VoiceStatus.RETRY
            else -> progress[scope] ?: if (live.isNotEmpty()) VoiceStatus.RETRY else return null
        }
        return VoiceSetting(scope.profileId, scope.key, state, live.map { it.binding.batchId }.toSet())
    }

    /** 按单课匹配全部有效租约（按动作顺序排序）；恢复断点时仅匹配冻结的 pins。 */
    fun candidates(scope: VoiceScope, row: CachedCourseEntity, pins: Set<String>? = null): List<VoiceLease> {
        if (!enabled(scope) || row.profileId != scope.profileId) return emptyList()
        return load(scope).filter {
            (if (pins == null) it.selected else it.frozen && it.pin in pins) &&
                it.current() && it.binding.matches(row)
        }.sortedBy { it.binding.itemIndex }
    }

    fun readyBindings(scope: VoiceScope, row: CachedCourseEntity): List<VoiceBinding> =
        candidates(scope, row).map { it.binding }.filter { knownFile(audio(scope, it), it) }

    fun candidate(scope: VoiceScope, row: CachedCourseEntity, pin: String?): VoiceLease? =
        candidates(scope, row, pin?.let(::setOf)).singleOrNull()

    private fun readWave(file: File, binding: VoiceBinding, spec: VoiceScriptSpec): ByteArray? = try {
        if (file.length() != spec.wavBytes.toLong()) null
        else file.readBytes().takeIf { isVoiceWav(it, binding.digest, spec.scriptId) }
    } catch (_: IOException) {
        null // 清理、换版或局部读盘失败只影响这一份。
    } catch (_: SecurityException) {
        null
    }

    fun readPcm(scope: VoiceScope, entry: VoiceLease): ByteArray? {
        val spec = entry.binding.specOrNull() ?: return null
        val data = readWave(audio(scope, entry.binding), entry.binding, spec) ?: return null
        return data.copyOfRange(spec.pcmOffset, data.size)
    }

    fun freeze(scope: VoiceScope, entry: VoiceLease, pcm: ByteArray?, requirePair: Boolean = false): PreparedVoice? {
        val current = load(scope)
        val active = current.firstOrNull { it.pin == entry.pin && it.current() } ?: return null
        val file = audio(scope, active.binding)
        if (pcm == null) {
            // 旧读数不足以删除文件。即使恰逢安装成功，重新校验也无需重新下载。
            verified.remove(file)
            if (progress[scope] != VoiceStatus.DOWNLOADING) failed(scope)
            return null
        }
        verified[file] = file.lastModified()
        if (requirePair && active.binding.pairingId == null) return null
        val pinned = active.copy(frozen = true, requirePair = requirePair)
        if (active != pinned) save(scope, current - active + pinned, keepHint = indexes[scope]?.damaged == true)
        else changed.value++
        playing[entry.pin] = pinned
        return PreparedVoice(entry.pin, active.binding.phaseGroup, active.binding.itemIndex, pcm, active.binding.scriptId)
    }
}
