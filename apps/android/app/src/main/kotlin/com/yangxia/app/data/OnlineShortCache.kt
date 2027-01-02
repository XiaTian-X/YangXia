package com.yangxia.app.data

import com.yangxia.app.audio.OnlineShortAudio
import com.yangxia.app.audio.OnlineShortPlayback
import com.yangxia.app.network.OnlineShortBinding
import com.yangxia.app.network.OnlineShortManifest
import com.yangxia.app.network.unpack
import com.yangxia.app.storage.CachedCourseEntity
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

/** 每个站点、授权、档案、会话有独立目录。除收件暂存和播放器的 allowed 外由仓库锁保护。 */
internal class OnlineShortCache(
    private val root: File,
    private val boot: Int,
    private val elapsed: () -> Long,
    private val wall: () -> Long,
    private val bundled: (String) -> OnlineShortAudio?,
    private val decode: (ByteArray, ByteArray, String) -> OnlineShortAudio,
) {
    private val catalogs = mutableMapOf<VoiceScope, ShortCatalog>()
    private val heard = ConcurrentHashMap<String, ShortLease>()
    private val retired = ConcurrentHashMap.newKeySet<String>()
    var onExpired: (VoiceScope, String) -> Unit = { _, _ -> }
    private val notices = mutableMapOf<VoiceScope, ShortNotice>()
    private val verified = mutableMapOf<File, Long>()
    private val unavailable = ConcurrentHashMap<VoiceScope, Set<String>>()
    private val changes = mutableMapOf<VoiceScope, Map<String, ShortNotice>>()
    val changed = MutableStateFlow(0L)

    private fun folder(key: VoiceScope): File {
        require(key.key.matches(Regex("[a-f0-9]{64}")))
        return root.resolve(key.key)
    }

    private fun media(key: VoiceScope, clip: OnlineShortBinding) = folder(key).resolve(clip.mediaKey() + ".pack")
    private fun current(lease: ShortLease) = lease.valid(elapsed(), wall(), boot)
    private fun OnlineShortBinding.sameAudio(audio: OnlineShortAudio?) =
        audio != null && audio.contentId == contentId && audio.compatId == compatId

    fun notice(key: VoiceScope, notice: ShortNotice?, tones: Map<String, ShortNotice> = emptyMap()) {
        if (notice == null) notices.remove(key) else notices[key] = notice
        if (tones.isEmpty()) changes.remove(key) else changes[key] = tones
        changed.value++
    }

    private fun prune(key: VoiceScope, catalog: ShortCatalog, cold: Boolean = false) {
        val keep = catalog.files.map { media(key, it) }.toSet()
        runCatching {
            folder(key).listFiles()?.forEach { file ->
                if (file.extension == "pack" && file !in keep || cold && file.extension == "part") {
                    verified.remove(file)
                    file.delete()
                }
            }
        }
    }

    private fun load(key: VoiceScope) = catalogs.getOrPut(key) {
        val file = folder(key).resolve("index.json")
        val catalog = runCatching {
            if (!file.exists()) return@runCatching ShortCatalog()
            require(Files.isRegularFile(file.toPath(), NOFOLLOW_LINKS) && file.length() in 1..4_194_304L)
            Json.decodeFromString<ShortCatalog>(file.readText()).also { saved ->
                require(saved.entries.all { it.clip.valid() && UUID.fromString(it.pin).toString() == it.pin })
                require(saved.entries.distinctBy { it.pin }.size == saved.entries.size)
                require(saved.files.all { it.valid() })
            }
        }.getOrElse {
            notice(key, ShortNotice.INVALID)
            ShortCatalog()
        }
        prune(key, catalog, cold = true)
        catalog
    }

    /** 原子替换，普通下载失败不损坏旧索引。撤权写盘失败则先作废原许可。 */
    private fun save(key: VoiceScope, next: ShortCatalog, restrictive: Boolean = false) {
        val old = load(key)
        if (old == next) return
        val live = next.entries.associateBy { it.pin }
        for (prior in old.entries) {
            val nextLease = live[prior.pin]
            if (nextLease == null) heard.remove(prior.pin)
            else if (nextLease.end < prior.end) heard.replace(prior.pin, nextLease)
        }
        val dir = folder(key)
        val pending = dir.resolve("index.part")
        try {
            dir.mkdirs()
            pending.writeText(Json.encodeToString(next))
            if (pending.length() > 4_194_304L) throw IOException("声音索引过大")
            Files.move(pending.toPath(), dir.resolve("index.json").toPath(), ATOMIC_MOVE)
            catalogs[key] = next
            prune(key, next)
            changed.value++
        } catch (e: Exception) {
            if (restrictive) drop(key)
            throw e
        } finally {
            pending.delete()
        }
    }

    fun forgetExcept(keep: Set<VoiceScope>) {
        (catalogs.keys + notices.keys).filterNot { it in keep }.forEach(::drop)
        unavailable.keys.retainAll(keep)
        val allowed = keep.map { it.key }.toSet()
        runCatching {
            root.listFiles()?.filter { it.name !in allowed && Files.isDirectory(it.toPath(), NOFOLLOW_LINKS) }
                ?.forEach { it.deleteRecursively() }
        }
    }

    fun drop(key: VoiceScope) {
        catalogs.put(key, ShortCatalog())?.entries?.forEach { heard.remove(it.pin) }
        verified.keys.removeAll { it.parentFile == folder(key) }
        runCatching { folder(key).deleteRecursively() }
        notice(key, null)
    }

    fun retain(key: VoiceScope, ids: Set<String>) {
        val catalog = load(key)
        val keep = catalog.entries.filter { it.clip.courseRecordId in ids && current(it) }
        if (keep.size == catalog.entries.size) return
        runCatching {
            save(key, catalog.trim(keep), restrictive = true)
            val expired = catalog.entries.filter { it.clip.courseRecordId in ids && !current(it) }
            if (expired.isNotEmpty()) notice(key, ShortNotice.EXPIRED, expired.associate { it.clip.timbre to ShortNotice.EXPIRED })
        }.onFailure { notice(key, ShortNotice.RETRY) }
    }

    fun matchedTones(key: VoiceScope, blocked: Set<String>): Set<String> {
        if (blocked.isEmpty()) return emptySet()
        val catalog = load(key)
        return (catalog.entries.map { it.clip } + catalog.files)
            .filter { it.contentId in blocked }.mapTo(mutableSetOf()) { it.timbre }
    }

    // 许可到期或单版撤回不调用这里。指定内容停用后，不得换封装、音色名或发行系列再使用。
    fun blockContent(key: VoiceScope, blocked: Set<String>) {
        if (blocked.isEmpty()) return
        require(blocked.all { it.matches(Regex("[0-9a-f]{64}")) })
        val ids = unavailable[key].orEmpty() + blocked
        val modified = ids != unavailable[key]
        unavailable[key] = ids
        val old = load(key)
        val keep = old.entries.filterNot { it.clip.contentId in ids }
        val clean = old.trim(keep).copy(files = old.files.filterNot { it.contentId in ids })
        // 已收件但还在等待安装的临时文件不在播放目录中。
        folder(key).listFiles()?.forEach { file ->
            if (file.extension == "part" && file.name.substringAfter("short-").substringBefore('-') in ids) file.delete()
        }
        if (clean != old) save(key, clean, restrictive = true)
        else if (modified) changed.value++
    }

    fun accept(key: VoiceScope, rows: List<CachedCourseEntity>, manifest: OnlineShortManifest, start: Long) {
        blockContent(key, manifest.blockedContentIds.orEmpty().toSet())
        val old = load(key)
        val denied = unavailable[key].orEmpty()
        val safe = if (denied.isEmpty()) manifest else manifest.copy(packs = manifest.packs.filterNot { it.contentId in denied })
        val (accepted, status, tones) = old.reconcile(key, rows, safe, start, boot, ::current)
        // APK 已含同一版本时，先等仍在跟练的原引用退出，再清除重复下载。
        val next = accepted.copy(files = accepted.files.filterNot { clip ->
            clip.sameAudio(bundled(clip.timbre)) &&
                accepted.entries.none { it.frozen && it.clip.mediaKey() == clip.mediaKey() }
        })
        val retained = next.entries.associateBy { it.pin }
        save(key, next, restrictive = old.entries.any { (retained[it.pin]?.end ?: 0L) < it.end })
        notice(key, status, tones)
    }

    fun invalidate(key: VoiceScope, permission: String) {
        val old = load(key)
        save(key, old.trim(old.entries.filterNot { it.clip.permission == permission }), restrictive = true)
        notice(key, ShortNotice.RETRY)
    }

    // 设置页只保留实际可恢复的那个断点。尚未开练或已经结束的引用不得阻塞删除下载。
    fun releaseUnused(key: VoiceScope, resumePin: String?) {
        val old = load(key)
        val keep = old.entries.filterNot { it.frozen && it.pin != resumePin }
        if (keep.size == old.entries.size) return
        runCatching { save(key, old.trim(keep)) }.onFailure { notice(key, ShortNotice.RETRY) }
    }

    fun abandon(key: VoiceScope, pin: String) {
        val old = load(key)
        val keep = old.entries.filterNot { it.frozen && it.pin == pin }
        if (keep.size == old.entries.size) return
        runCatching { save(key, old.trim(keep), restrictive = true) }
            .onSuccess { retired.remove(pin) }
            .onFailure { notice(key, ShortNotice.RETRY) }
    }

    private fun checked(binding: OnlineShortBinding, bytes: ByteArray): OnlineShortAudio {
        val (manifest, gzip) = binding.unpack(bytes)
        val audio = decode(manifest, gzip, binding.timbre)
        require(binding.sameAudio(audio))
        return audio
    }

    fun enoughSpace(key: VoiceScope, binding: OnlineShortBinding) =
        folder(key).usableSpace >= binding.fileBytes + 1_048_576L

    // 网络、解析及写入临时文件均在锁外。安装前再次核整包及原课授权。
    fun stage(key: VoiceScope, clip: OnlineShortBinding, bytes: ByteArray): File {
        require(clip.valid() && clip.contentId !in unavailable[key].orEmpty())
        checked(clip, bytes)
        val temp = File.createTempFile("short-${clip.contentId}-", ".part", folder(key))
        try {
            temp.writeBytes(bytes)
            require(temp.length() == clip.fileBytes.toLong())
            checked(clip, temp.readBytes())
            require(clip.contentId !in unavailable[key].orEmpty())
            return temp
        } catch (e: Exception) {
            temp.delete()
            throw e
        }
    }

    fun install(key: VoiceScope, lease: ShortLease, staged: File) {
        val old = load(key)
        val clip = lease.clip
        require(clip.contentId !in unavailable[key].orEmpty() && lease in old.entries && current(lease) && !lease.frozen &&
            (old.newest(clip) || old.selected[clip.timbre] == clip.releaseKey()))
        val file = media(key, clip)
        Files.move(staged.toPath(), file.toPath(), ATOMIC_MOVE)
        val metadata = old.files.filterNot { it.mediaKey() == clip.mediaKey() } + clip
        save(key, old.copy(files = metadata))
        verified[file] = file.lastModified()
        notice(key, null)
    }

    private fun read(key: VoiceScope, clip: OnlineShortBinding): OnlineShortAudio? {
        if (clip.contentId in unavailable[key].orEmpty()) return null
        val builtIn = bundled(clip.timbre)
        if (clip.sameAudio(builtIn)) return builtIn
        val source = load(key).files.singleOrNull { it.mediaKey() == clip.mediaKey() } ?: return null
        val file = media(key, clip)
        return runCatching {
            require(Files.isRegularFile(file.toPath(), NOFOLLOW_LINKS) && file.length() == source.fileBytes.toLong())
            checked(source, file.readBytes()).also { verified[file] = file.lastModified() }
        }.getOrElse {
            verified.remove(file)
            val old = load(key)
            val keep = old.entries.filterNot { it.frozen && it.clip.mediaKey() == source.mediaKey() }
            runCatching {
                save(key, old.trim(keep).copy(files = old.files - source), restrictive = true)
            }
            notice(key, ShortNotice.INVALID)
            null
        }
    }

    fun setting(key: VoiceScope, downloading: String?): OnlineShortSetting? {
        val old = load(key)
        if (old.entries.any { !current(it) }) retain(key, old.entries.map { it.clip.courseRecordId }.toSet())
        val catalog = load(key)
        val live = catalog.entries.filterNot { it.frozen }
        val codes = live.map { it.clip.seriesId }.distinct().groupingBy { it.take(8) }.eachCount()
        val items = live.groupBy { it.clip.releaseKey() }.map { (token, group) ->
            val clip = group.first().clip
            val selected = catalog.selected[clip.timbre]
            val prior = catalog.entries.firstOrNull { !it.frozen && it.clip.releaseKey() == selected }?.clip
            val shared = catalog.sharing(clip)
            val installed = bundled(clip.timbre)
            val file = media(key, clip)
            val ready = catalog.files.any { it.mediaKey() == clip.mediaKey() } &&
                (file.isFile && verified[file] == file.lastModified() || read(key, clip) != null)
            val newer = if (prior == null) clip.supersedes != null && installed?.contentId == clip.supersedes
                else prior.seriesId == clip.seriesId && prior.releaseSeq < clip.releaseSeq && prior.contentId != clip.contentId
            OnlineShortChoice(
                key.profileId, key.key, token, clip.timbre, clip.releaseSeq, clip.sourceKind == "synthetic",
                group.minOf { it.end }, clip.fileBytes, clip.sameAudio(installed), ready,
                selected == token, downloading == clip.mediaKey(), newer, token in catalog.dismissed,
                catalog.newest(clip), catalog.entries.any { it.frozen && it.clip.mediaKey() == clip.mediaKey() },
                sharedVersions = shared.size,
                selectedElsewhere = selected != null && selected != token && selected in shared,
                recommended = clip.default,
                edition = clip.seriesId.take(8).let { if (codes[it] == 1) it else clip.seriesId },
            )
        }.sortedWith(compareByDescending<OnlineShortChoice> { it.selected }.thenByDescending { it.recommended })
        // 本人已选优先，然后展示家庭推荐。其余保持目录顺序，不跨系列比较发行号。
        val status = notices[key]
        return if (items.isEmpty() && status == null) null else OnlineShortSetting(items, status, toneNotices = changes[key].orEmpty())
    }

    fun candidate(key: VoiceScope, choice: OnlineShortChoice): ShortLease? {
        if (key.profileId != choice.profileId || key.key != choice.scope) return null
        val catalog = load(key)
        return catalog.entries.firstOrNull { !it.frozen && current(it) &&
            it.clip.releaseKey() == choice.token && it.clip.timbre == choice.timbre &&
            catalog.sharing(it.clip).size == choice.sharedVersions }
    }

    fun change(key: VoiceScope, lease: ShortLease, action: OnlineShortAction) {
        val old = load(key)
        val clip = lease.clip
        if (lease !in old.entries || lease.frozen || !current(lease)) return
        val token = clip.releaseKey()
        val next = when (action) {
            OnlineShortAction.USE -> {
                if (!old.newest(clip) || read(key, clip) == null) return
                old.copy(selected = old.selected + (clip.timbre to token))
            }
            OnlineShortAction.RESTORE -> {
                if (old.selected[clip.timbre] != token) return
                val keep = old.entries.filterNot { it.frozen && it.clip.timbre == clip.timbre }
                old.trim(keep).copy(selected = old.selected - clip.timbre)
            }
            OnlineShortAction.DELETE -> {
                if (old.entries.any { (it.frozen || it.clip.releaseKey() in old.selected.values) &&
                        it.clip.mediaKey() == clip.mediaKey() }) return
                old.copy(files = old.files.filterNot { it.mediaKey() == clip.mediaKey() })
            }
            OnlineShortAction.DISMISS -> old.copy(dismissed = old.dismissed + token)
            else -> return
        }
        save(key, next, restrictive = action == OnlineShortAction.RESTORE)
        notice(key, null)
    }

    fun preview(key: VoiceScope, lease: ShortLease): OnlineShortPlayback? {
        if (!current(lease) || lease !in load(key).entries) return null
        return playable(key, lease, read(key, lease.clip) ?: return null)
    }

    private fun playable(key: VoiceScope, lease: ShortLease, audio: OnlineShortAudio): OnlineShortPlayback {
        heard[lease.pin] = lease
        return OnlineShortPlayback(lease.pin, audio) {
            val active = heard[lease.pin]
            if (active != null && active.clip.contentId !in unavailable[key].orEmpty() && current(active)) true else {
                if (active != null && heard.remove(lease.pin, active) && active.frozen) {
                    // 本拍先停。索引在锁外调度清理，校时后也不能在本次练习把口令换回去。
                    retired.add(lease.pin)
                    onExpired(key, lease.pin)
                }
                false
            }
        }
    }

    fun revisionForPin(key: VoiceScope, pin: String): String? {
        val lease = heard[pin]?.takeIf(::current) ?: return null
        val catalog = load(key)
        if (!lease.frozen && catalog.selected[lease.clip.timbre] != lease.clip.releaseKey()) return null
        return lease.clip.revision.takeIf { catalog.entries.any { it.pin == pin && current(it) &&
            it.clip.releaseKey() == lease.clip.releaseKey() } }
    }

    fun revision(key: VoiceScope, courseId: String, snapshot: String, timbre: String?): String? {
        if (timbre == null) return null
        val catalog = load(key)
        val candidates = catalog.entries.filter {
            !it.frozen && current(it) && it.clip.timbre == timbre &&
                it.clip.courseRecordId == courseId && it.clip.snapshotHash == snapshot
        }.map { it.clip }
        val chosen = candidates.singleOrNull { it.releaseKey() == catalog.selected[timbre] }
        // 内置一致只能省下载，不能把本机合成声音认作另一个发行者声称的真人录音。
        return chosen?.takeIf { read(key, it) != null }?.revision
    }

    fun resolve(
        key: VoiceScope, courseId: String, snapshot: String, timbre: String?,
        pin: String?, resume: Boolean, preview: Boolean = false, batch: String? = null,
    ): OnlineShortPlayback? {
        if (timbre == null || resume && (pin == null || pin in retired)) return null
        val catalog = load(key)
        val lease = catalog.entries.singleOrNull {
            it.clip.courseRecordId == courseId && it.clip.snapshotHash == snapshot && it.clip.timbre == timbre &&
                (batch == null || it.clip.batchId == batch) && current(it) && if (resume) it.frozen && it.pin == pin
                else !it.frozen && catalog.selected[timbre] == it.clip.releaseKey()
        } ?: return null
        val audio = read(key, lease.clip) ?: return null
        if (preview || resume) return playable(key, lease, audio)
        val frozen = lease.copy(frozen = true, pin = UUID.randomUUID().toString())
        val keep = catalog.entries.filterNot { it.frozen && it.clip.courseRecordId == courseId }
        save(key, catalog.copy(entries = keep + frozen))
        return playable(key, frozen, audio)
    }
}
