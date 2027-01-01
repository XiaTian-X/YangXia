package com.yangxia.app.data

import android.content.Context
import android.os.SystemClock
import android.provider.Settings
import com.yangxia.app.day.checkEnvelope
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.network.VoiceBinding
import com.yangxia.app.network.VoiceManifest
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.CredentialState
import com.yangxia.app.security.ownerOrNull
import com.yangxia.app.security.sameAccess
import com.yangxia.app.storage.CachedCourseEntity
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/**
 * 只在收到课程之后请求可选录音。今天页和前台服务使用同一份缓存、在途任务和撤回信号。
 * 登录和课程的写入与录音落地共用一把锁，网络传输、音频校验和暂存均在锁外。
 */
internal class VoiceSync private constructor(private val appContext: Context, private val lock: Mutex) {
    companion object {
        private var shared: VoiceSync? = null

        @Synchronized
        fun get(context: Context, lock: Mutex): VoiceSync =
            shared ?: VoiceSync(context.applicationContext, lock).also { shared = it }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val pending = mutableMapOf<VoiceScope, Job>()

    // 刷新必须重新取许可，但登录后紧接着刷新时，同一份文件可能已经在路上。
    // 按 (VoiceScope, digest) 区分多篇稿本在途下载，互不踩踏。
    private class Transfer(val login: AuthCredentials, val clip: VoiceBinding, val bytes: Deferred<ByteArray>) {
        fun matches(next: AuthCredentials, id: String, binding: VoiceBinding): Boolean =
            login.sameAccess(next, id) && clip.copy(until = binding.until) == binding
    }
    private val transfers = mutableMapOf<Pair<VoiceScope, String>, Transfer>()

    private fun cancelTransfer(key: VoiceScope, digest: String) {
        transfers.remove(key to digest)?.bytes?.cancel()
    }

    private fun cancelScopeTransfers(key: VoiceScope, predicate: (Transfer) -> Boolean = { true }) {
        val doomed = transfers.entries.filter { it.key.first == key && predicate(it.value) }.map { it.key }
        for (k in doomed) transfers.remove(k)?.bytes?.cancel()
    }

    private fun cancelRequest(key: VoiceScope) {
        pending.remove(key)?.cancel()
        cancelScopeTransfers(key)
    }

    private val cache = VoiceCache(
        appContext.noBackupFilesDir.resolve("training-voice-v1"),
        runCatching { Settings.Global.getInt(appContext.contentResolver, Settings.Global.BOOT_COUNT) }.getOrDefault(-1),
        SystemClock::elapsedRealtime,
    )

    fun allowed(pin: String) = cache.allowed(pin)
    fun revoked(pin: String) = cache.revoked(pin)

    // 以下四个入口均由仓库持锁调用。换人、撤回和作废不能等待上一个请求结束。
    fun forgetExcept(login: AuthCredentials?, ids: List<String>) {
        val keep = ids.mapNotNull { login?.voiceScope(it) }.toSet()
        pending.keys.filterNot { it in keep }.forEach(::cancelRequest)
        cache.forgetExcept(keep)
    }

    fun drop(login: AuthCredentials?, id: String) {
        val key = login?.voiceScope(id) ?: return
        cancelRequest(key)
        cache.drop(key)
    }

    fun retain(login: AuthCredentials?, id: String, ids: Set<String>) {
        val key = login?.voiceScope(id) ?: return
        cache.retain(key, ids)
        if (ids.isEmpty()) cancelRequest(key)
        else cancelScopeTransfers(key) { !cache.needsDigest(key, it.clip.digest) }
    }

    fun request(repo: YangXiaRepository, login: AuthCredentials, id: String, replace: Boolean = false) {
        val key = login.voiceScope(id) ?: return
        if (!cache.enabled(key)) return cancelRequest(key)
        if (replace) pending.remove(key)?.cancel()
        if (pending[key]?.isActive == true) return
        pending[key] = scope.launch {
            try {
                sync(repo, login, key)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                lock.withLock {
                    currentCoroutineContext().ensureActive()
                    cancelScopeTransfers(key)
                    // 断网仅沿用尚未到期的许可。旧站点、明确拒绝或无法核对的清单不允许继续使用。
                    cache.syncFailure(key, e)
                }
            } finally {
                lock.withLock {
                    if (pending[key] === currentCoroutineContext()[Job]) {
                        pending.remove(key)
                        cancelScopeTransfers(key)
                    }
                }
            }
        }
    }

    private fun credentials(repo: YangXiaRepository, key: VoiceScope): AuthCredentials? {
        val state = repo.tokenStore.readState() as? CredentialState.Ready ?: return null
        return state.credentials.takeIf { !state.needsVerification && it.voiceScope(key.profileId) == key }
    }

    private suspend fun rows(
        repo: YangXiaRepository, login: AuthCredentials, key: VoiceScope,
    ): List<CachedCourseEntity> {
        currentCoroutineContext().ensureActive()
        val id = key.profileId
        check(credentials(repo, key)?.sameAccess(login, id) == true && cache.enabled(key))
        val day = repo.db.dayDao().cache(id)
        if (day == null || day.blocked != null || day.owner != login.ownerOrNull(id)) return emptyList()
        val rows = repo.db.courseDao().listByProfile(id)
        return rows.filter {
            it.status == "active" && !it.half && it.variant.isEmpty() && it.part == 1 && it.parts == 1 &&
                runCatching { checkEnvelope(it, rows).course.hasRecordedWindow() }.getOrDefault(false)
        }
    }

    private suspend fun sync(repo: YangXiaRepository, login: AuthCredentials, key: VoiceScope) {
        val id = key.profileId
        val candidates = lock.withLock { rows(repo, login, key) }
        if (candidates.isEmpty()) {
            lock.withLock { currentCoroutineContext().ensureActive(); cache.retain(key, emptySet()) }
            return
        }
        val timbre = VoiceScripts.bundledTimbre(appContext)
        cache.downloadVoices(
            key, lock,
            rows = {
                rows(repo, login, key).filter { row ->
                    candidates.any { row.courseRecordId == it.courseRecordId && row.batchId == it.batchId &&
                        row.snapshotHash == it.snapshotHash }
                }
            },
            manifest = { repo.api.voiceManifest(login, id, timbre) },
            onAccepted = { needed ->
                cancelScopeTransfers(key) { tr -> needed.none { tr.matches(login, id, it) } }
            },
            builtinOnly = { repo.prefsStore.prefsFlow.first().forceOfflineVoice },
            fetch = { clip ->
                val slot = key to clip.digest
                val transfer = lock.withLock {
                    currentCoroutineContext().ensureActive()
                    if (!cache.needsDigest(key, clip.digest)) return@withLock null
                    val old = transfers[slot]
                    if (old != null && old.matches(login, id, clip)) old else {
                        cancelTransfer(key, clip.digest)
                        Transfer(login, clip, scope.async { repo.api.voiceFile(login, id, clip, timbre) })
                            .also { transfers[slot] = it }
                    }
                }
                if (transfer == null) null else try {
                    transfer.bytes.await()
                } catch (_: CancellationException) {
                    // 单课作废时继续其他下载。整批被替换时留给新清单决定能否复用。
                    currentCoroutineContext().ensureActive()
                    null
                } finally {
                    lock.withLock {
                        currentCoroutineContext().ensureActive()
                        if (transfers[slot] === transfer) transfers.remove(slot)
                    }
                }
            },
        )
    }

    suspend fun prepareAll(
        repo: YangXiaRepository, id: String, courseId: String, snapshot: String, owner: String?,
        plan: PlayerPlanResultDto, pins: Set<String>?,
    ): List<PreparedVoice> = withContext(Dispatchers.IO) {
        try {
            val login = repo.tokenStore.loadCredentials() ?: return@withContext emptyList()
            val key = login.voiceScope(id) ?: return@withContext emptyList()
            if (owner == null || login.ownerOrNull(id) != owner || !plan.course.hasRecordedWindow()) {
                return@withContext emptyList()
            }
            suspend fun currentLeases(): List<VoiceLease> {
                val row = rows(repo, login, key).singleOrNull {
                    it.courseRecordId == courseId && it.snapshotHash == snapshot && it.courseId == plan.course.id
                } ?: return emptyList()
                return cache.candidates(key, row, pins)
            }
            val leases = lock.withLock { currentLeases() }.filter { it.binding.matchesPlan(plan) }
            if (leases.isEmpty()) return@withContext emptyList()
            val out = mutableListOf<PreparedVoice>()
            for (lease in leases) {
                val pcm = cache.readPcm(key, lease)
                val frozen = lock.withLock {
                    if (currentLeases().any { it.pin == lease.pin }) cache.freeze(key, lease, pcm) else null
                }
                if (frozen != null) out.add(frozen)
            }
            out
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            emptyList() // 取不到录音时课程仍按原时钟与原设置进行。
        }
    }

    suspend fun prepare(
        repo: YangXiaRepository, id: String, courseId: String, snapshot: String, owner: String?,
        plan: PlayerPlanResultDto, pin: String?,
    ): PreparedVoice? {
        val pinSet = pin?.split(",")?.map(String::trim)?.filter(String::isNotEmpty)?.toSet()
        if (pin != null && pinSet.isNullOrEmpty()) return null
        return prepareAll(repo, id, courseId, snapshot, owner, plan, pinSet).firstOrNull()
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    fun settings(repo: YangXiaRepository, key: VoiceScope): Flow<VoiceSetting?> =
        cache.changed.transformLatest {
            do {
                val missing = lock.withLock { if (credentials(repo, key) != null) cache.uncheckedFiles(key) else emptyList() }
                for (binding in missing) {
                    val stamp = cache.verifyStored(key, binding)
                    lock.withLock { cache.checked(key, binding, stamp) }
                }
                val value = lock.withLock { if (credentials(repo, key) != null) cache.setting(key) else null }
                emit(value)
                if (value?.status != VoiceStatus.READY && value?.status != VoiceStatus.PARTIAL) break
                delay(15_000)
            } while (true)
        }.flowOn(Dispatchers.IO)

    suspend fun setEnabled(repo: YangXiaRepository, value: VoiceSetting, enabled: Boolean) = withContext(Dispatchers.IO) {
        lock.withLock {
            val id = value.profileId
            val login = repo.tokenStore.loadCredentials() ?: return@withLock
            val key = login.voiceScope(id)?.takeIf { it.key == value.scope } ?: return@withLock
            if (credentials(repo, key) == null) return@withLock
            cancelRequest(key)
            cache.setEnabled(key, enabled)
            if (enabled) request(repo, login, id)
        }
    }
}

/** 清单和整档拒绝由外层统一处理。只有未经明确拒绝的断网可沿用未过期的本机许可。 */
internal fun VoiceCache.syncFailure(key: VoiceScope, error: Exception) {
    when {
        error is ApiHttpException -> drop(key, serverUpdate = error.code == "VOICE_SERVER_UPDATE")
        error is IOException -> failed(key)
        else -> drop(key)
    }
}

/** 每次重核后替换整份待取列表。网络和音频校验在锁外，核身份、收清单和安装都在同一把锁内。 */
internal suspend fun VoiceCache.downloadVoices(
    key: VoiceScope,
    lock: Mutex,
    rows: suspend () -> List<CachedCourseEntity>,
    manifest: suspend () -> VoiceManifest,
    onAccepted: (List<VoiceBinding>) -> Unit,
    builtinOnly: suspend () -> Boolean,
    fetch: suspend (VoiceBinding) -> ByteArray?,
) {
    suspend fun refresh(): ArrayDeque<VoiceBinding> {
        val start = downloadStartMillis()
        val latest = manifest()
        return lock.withLock {
            currentCoroutineContext().ensureActive()
            ArrayDeque(accept(key, rows(), latest, start).also(onAccepted))
        }
    }

    val attempted = mutableSetOf<VoiceBinding>()
    val attempts = mutableMapOf<Pair<String, String>, Int>()
    var pending = refresh()
    var deferred = false
    while (pending.isNotEmpty()) {
        val clip = pending.removeFirst()
        val stamp = verifyStored(key, clip)
        if (lock.withLock {
                currentCoroutineContext().ensureActive()
                checked(key, clip, stamp) || !needsDigest(key, clip.digest)
            }) continue
        if (builtinOnly()) {
            deferred = true
            continue // 后面的文件可能已经存好，只需校验。
        }
        // 不因续期重取同一个失败的文件。即使连续换版，每个动作也只补取一次。
        val slot = clip.courseRecordId to clip.phaseGroup
        if (!attempted.add(clip.copy(until = 0))) continue
        val count = attempts[slot] ?: 0
        if (count >= 2) continue
        attempts[slot] = count + 1
        try {
            val bytes = fetch(clip) ?: continue
            currentCoroutineContext().ensureActive()
            val staged = stage(key, clip, bytes)
            try {
                lock.withLock {
                    currentCoroutineContext().ensureActive()
                    val target = activeBindingForDigest(key, clip.digest, rows())
                    if (target != null) install(key, target, staged)
                }
            } finally {
                staged.delete()
            }
        } catch (e: ApiHttpException) {
            if (e.status == 404) {
                // 可能刚刚切换默认、换稿或撤回。不能拿过时的候选继续下载，也不能误停仍获准的在练旧稿。
                pending = try {
                    refresh()
                } catch (failure: IOException) {
                    if (failure !is ApiHttpException) lock.withLock {
                        currentCoroutineContext().ensureActive()
                        unconfirmed(key, clip.permission)
                    }
                    throw failure
                }
            } else if (e.status !in 500..599) throw e
        } catch (_: IOException) {
            // 这一份传输中断或落盘失败，继续核对后续稿本。
        } catch (_: IllegalArgumentException) {
            // 这一份长度、摘要或音频结构异常，不能安装。
        }
    }
    lock.withLock {
        currentCoroutineContext().ensureActive()
        if (setting(key)?.status == VoiceStatus.DOWNLOADING) failed(key, deferred)
    }
}
