package com.yangxia.app.data

import com.yangxia.app.network.OnlineShortBinding
import com.yangxia.app.network.OnlineShortManifest
import com.yangxia.app.security.validId
import com.yangxia.app.storage.CachedCourseEntity
import java.util.UUID
import kotlin.math.abs
import kotlinx.serialization.Serializable

internal enum class OnlineShortAction { DOWNLOAD, PREVIEW, USE, RESTORE, DELETE, DISMISS, REFRESH }
internal enum class ShortNotice { EXPIRED, REVOKED, STOPPED, RETRY, SPACE, INVALID, CONFLICT, SERVER_UPDATE }

/** 提交操作时只回传不透明标识。不能凭过期的 UI 状态取得许可。 */
internal data class OnlineShortChoice(
    val profileId: String,
    val scope: String,
    val token: String,
    val timbre: String,
    val sequence: Long,
    val synthetic: Boolean,
    val until: Long,
    val bytes: Int,
    val bundled: Boolean,
    val installed: Boolean,
    val selected: Boolean,
    val downloading: Boolean,
    val upgrade: Boolean,
    val dismissed: Boolean,
    val latest: Boolean,
    val frozen: Boolean,
    val recommended: Boolean = false,
    val edition: String = "",
    val sharedVersions: Int = 1,
    val selectedElsewhere: Boolean = false,
)

internal data class OnlineShortSetting(
    val choices: List<OnlineShortChoice>,
    val notice: ShortNotice?,
    val contentBlockedTones: Set<String> = emptySet(),
    val blockedBundledTones: Set<String> = emptySet(),
    val contentStateUnknown: Boolean = false,
    val blockedRoot: Boolean = false,
    val toneNotices: Map<String, ShortNotice> = emptyMap(),
) {
    fun update(timbre: String) = choices.firstOrNull {
        !contentStateUnknown && it.timbre == timbre && it.upgrade && it.latest && !it.dismissed &&
            !it.downloading && !it.bundled && !it.installed && !it.selected
    }
}

internal fun OnlineShortBinding.matches(key: VoiceScope, row: CachedCourseEntity) =
    row.profileId == key.profileId && row.courseRecordId == courseRecordId && row.batchId == batchId &&
        row.snapshotHash == snapshotHash && row.status == "active" && !row.half &&
        row.variant.isEmpty() && row.part == 1 && row.parts == 1

// 缓存只共用同一授权域内的已核字节。选用记录和续播引用仍各按发行身份与本课许可核对。
internal fun OnlineShortBinding.mediaKey() =
    voiceHash("$timbre|$sourceKind|$contentId|$compatId".toByteArray())

internal fun OnlineShortBinding.releaseKey() = voiceHash(
    listOf(seriesId, revision, releaseSeq, mediaKey(), supersedes.orEmpty()).joinToString("|").toByteArray(),
)

private const val SHORT_MAX_AGE = 7L * 24 * 60 * 60 * 1000

@Serializable
internal data class ShortLease(
    val clip: OnlineShortBinding, val serverNow: Long, val start: Long, val boot: Int,
    val pin: String = UUID.randomUUID().toString(), val frozen: Boolean = false,
) {
    val end: Long get() = minOf(clip.until, serverNow + SHORT_MAX_AGE)
    fun valid(now: Long, wall: Long, currentBoot: Int): Boolean {
        val delta = now - start
        return currentBoot >= 0 && currentBoot == boot && start >= 0 && serverNow > 0 &&
            delta in 0 until SHORT_MAX_AGE && end > serverNow && delta < end - serverNow &&
            abs(wall - serverNow - delta) <= 300_000L
    }
}

@Serializable
internal data class ShortRevision(val series: String, val seq: Long, val revision: String, val key: String)

@Serializable
internal data class ShortCatalog(
    val entries: List<ShortLease> = emptyList(),
    val selected: Map<String, String> = emptyMap(),
    val dismissed: Set<String> = emptySet(),
    val known: List<ShortRevision> = emptyList(),
    // 文件可能由另一种封装的、内容一致的发行版提供。这里只用它校验文件，不能拿它核播放许可。
    val files: List<OnlineShortBinding> = emptyList(),
) {
    fun trim(keep: List<ShortLease>): ShortCatalog {
        val live = keep.filterNot { it.frozen }.map { it.clip.releaseKey() }.toSet()
        val needed = keep.map { it.clip.mediaKey() }.toSet()
        return copy(
            entries = keep,
            selected = selected.filterValues { it in live },
            dismissed = dismissed.intersect(live),
            files = files.filter { it.mediaKey() in needed },
        )
    }

    /** 同一版在不同课程出现多次只算一份，冻结引用另行阻止删除。 */
    fun sharing(clip: OnlineShortBinding): Set<String> {
        val media = clip.mediaKey()
        return entries.filter { !it.frozen && it.clip.mediaKey() == media }.mapTo(mutableSetOf()) { it.clip.releaseKey() }
    }

    fun newest(clip: OnlineShortBinding): Boolean =
        known.none { it.series == clip.seriesId && it.seq > clip.releaseSeq }

    /** 同系列的旧包仍可有许可，但不再是可切换的新版。出现倒退不续旧许可，已选且仍获准的原件只用到原期限。 */
    fun reconcile(
        scope: VoiceScope, rows: List<CachedCourseEntity>, manifest: OnlineShortManifest,
        start: Long, boot: Int, current: (ShortLease) -> Boolean,
    ): Triple<ShortCatalog, ShortNotice?, Map<String, ShortNotice>> {
        require(manifest.serverNow > 0 && manifest.allowedPermissions.all(::validId))
        val allowed = manifest.allowedPermissions.toSet()
        val candidates = manifest.packs.filter { b ->
            b.permission in allowed && b.valid() && rows.any { b.matches(scope, it) }
        }.distinct()
        val versions = candidates.map { ShortRevision(it.seriesId, it.releaseSeq, it.revision, it.releaseKey()) }.distinct()
        val allVersions = known + versions
        val collisions = versions.filter { v ->
            allVersions.any { seen ->
                (seen.revision == v.revision || seen.series == v.series && seen.seq == v.seq) && seen.key != v.key
            }
        }
        val conflict = collisions.mapTo(mutableSetOf()) { it.series }
        versions.groupBy { it.series }.forEach { (series, candidates) ->
            val high = known.filter { it.series == series }.maxOfOrNull { it.seq } ?: 0L
            if (candidates.maxOf { it.seq } < high) conflict.add(series)
        }
        val next = candidates.filterNot { it.seriesId in conflict }.mapNotNull { clip ->
            val old = entries.firstOrNull { !it.frozen && current(it) &&
                it.clip.copy(until = clip.until, default = clip.default) == clip }
            val lease = ShortLease(clip, manifest.serverNow, start, boot)
            when {
                !current(lease) -> null
                old == null -> lease
                else -> lease.copy(pin = old.pin)
            }
        }
        // 停止新用后，仅保留原有断点。明确撤回或换课立即作废，不借同一媒体的新许可接续。
        val deadlines = candidates.groupBy { it.permission }.mapValues { (_, items) -> items.minOf { it.until } }
        // allowedPermissions 包含只可续播的许可。若目录倒退或同系列其他版本冲突，
        // 仅保留本次仍明确列为可新用的原选择，且该版自身不能有同号异物。
        fun stillOffered(clip: OnlineShortBinding): Boolean =
            clip.seriesId in conflict && selected[clip.timbre] == clip.releaseKey() &&
                collisions.none { it.revision == clip.revision || it.series == clip.seriesId && it.seq == clip.releaseSeq } &&
                candidates.any { offered ->
                    clip.copy(until = offered.until, default = offered.default) == offered
                }
        val retained = entries.filter { lease ->
            current(lease) && lease.clip.permission in allowed && rows.any { lease.clip.matches(scope, it) } &&
                (lease.frozen || stillOffered(lease.clip))
        }.mapNotNull { lease ->
            // 冻结的是所选声音。续期不能延长本次引用，提前到期则须同步收紧。
            val until = deadlines[lease.clip.permission] ?: lease.clip.until
            if (until >= lease.clip.until) lease else lease.copy(clip = lease.clip.copy(until = until)).takeIf(current)
        }
        val updated = trim(next + retained).copy(
            known = (known + versions.filterNot { it.series in conflict }).distinct(),
        )
        val kept = updated.entries.mapTo(mutableSetOf()) { it.pin }
        val lost = entries.filter { (it.frozen || it.clip.releaseKey() in selected.values) && it.pin !in kept &&
            (it.frozen || updated.entries.none { row -> !row.frozen && row.clip.releaseKey() == it.clip.releaseKey() &&
                row.clip.courseRecordId == it.clip.courseRecordId && row.clip.permission == it.clip.permission }) }
        val status = when {
            lost.any { it.clip.permission !in allowed } -> ShortNotice.REVOKED
            lost.any { it.clip.permission !in deadlines } -> ShortNotice.STOPPED
            conflict.isNotEmpty() -> ShortNotice.CONFLICT
            lost.isNotEmpty() -> ShortNotice.STOPPED
            candidates.isNotEmpty() && next.isEmpty() -> ShortNotice.EXPIRED
            else -> null
        }
        val changes = lost.groupBy { it.clip.timbre }.mapValues { (_, versions) ->
            when {
                versions.any { it.clip.permission !in allowed } -> ShortNotice.REVOKED
                versions.any { it.clip.permission !in deadlines } -> ShortNotice.STOPPED
                versions.any { it.clip.seriesId in conflict } -> ShortNotice.CONFLICT
                else -> ShortNotice.STOPPED
            }
        }
        return Triple(updated, status, changes)
    }
}
