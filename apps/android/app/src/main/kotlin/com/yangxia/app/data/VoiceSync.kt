package com.yangxia.app.data

import android.content.Context
import android.os.SystemClock
import android.provider.Settings
import com.yangxia.app.day.checkEnvelope
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.network.VoiceBinding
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
import kotlinx.coroutines.async
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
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
internal class VoiceSync private constructor(context: Context, private val lock: Mutex) {
    companion object {
        private var shared: VoiceSync? = null

        @Synchronized
        fun get(context: Context, lock: Mutex): VoiceSync =
            shared ?: VoiceSync(context.applicationContext, lock).also { shared = it }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val pending = mutableMapOf<VoiceScope, Job>()

    // 刷新必须重新取许可，但登录后紧接着刷新时，同一份文件可能已经在路上。
    // 在途任务只返回字节。只有持有最新清单且仍通过身份核对的任务能落盘。
    private class Transfer(val login: AuthCredentials, val clip: VoiceBinding, val bytes: Deferred<ByteArray>) {
        fun matches(next: AuthCredentials, id: String, binding: VoiceBinding): Boolean =
            login.sameAccess(next, id) && clip.copy(until = binding.until) == binding
    }
    private val transfers = mutableMapOf<VoiceScope, Transfer>()

    private fun cancelTransfer(key: VoiceScope) {
        transfers.remove(key)?.bytes?.cancel()
    }

    private fun cancelRequest(key: VoiceScope) {
        pending.remove(key)?.cancel()
        cancelTransfer(key)
    }

    private val cache = VoiceCache(
        context.noBackupFilesDir.resolve("training-voice-v1"),
        runCatching { Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT) }.getOrDefault(-1),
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
        if (ids.isEmpty() || transfers[key]?.clip?.let { it.courseRecordId !in ids } == true) cancelRequest(key)
        cache.retain(key, ids)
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
                    // 先释放失败的请求，避免收到失败提示后立即刷新仍复用同一结果。
                    cancelTransfer(key)
                    // 断网仅沿用尚未到期的许可。旧站点、明确拒绝或无法核对的清单不允许继续使用。
                    if (e is ApiHttpException || e !is IOException) cache.drop(key)
                    else cache.failed(key)
                }
            } finally {
                lock.withLock {
                    if (pending[key] === currentCoroutineContext()[Job]) {
                        pending.remove(key)
                        cancelTransfer(key)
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
            it.status == "active" && it.week == 1 && it.day == "A" && !it.half && it.variant.isEmpty() &&
                it.parts == 1 && runCatching { checkEnvelope(it, rows).course.hasRecordedWindow() }.getOrDefault(false)
        }
    }

    private suspend fun sync(repo: YangXiaRepository, login: AuthCredentials, key: VoiceScope) {
        val id = key.profileId
        val candidates = lock.withLock { rows(repo, login, key) }
        if (candidates.isEmpty()) {
            lock.withLock { currentCoroutineContext().ensureActive(); cache.retain(key, emptySet()) }
            return
        }
        val start = SystemClock.elapsedRealtime()
        val manifest = repo.api.voiceManifest(login, id)
        val downloads = lock.withLock {
            val active = rows(repo, login, key).filter { row ->
                candidates.any { row.courseRecordId == it.courseRecordId && row.batchId == it.batchId &&
                    row.snapshotHash == it.snapshotHash }
            }
            val needed = cache.accept(key, active, manifest, start)
            val transfer = transfers[key]
            if (transfer != null && needed.none { transfer.matches(login, id, it) }) cancelTransfer(key)
            needed
        }
        for (clip in downloads) {
            val stamp = cache.verifyStored(key, clip)
            if (lock.withLock {
                    currentCoroutineContext().ensureActive()
                    cache.checked(key, clip, stamp)
                }) continue
            if (repo.prefsStore.prefsFlow.first().forceOfflineVoice) {
                lock.withLock { currentCoroutineContext().ensureActive(); cache.failed(key, deferred = true) }
                return
            }
            val transfer = lock.withLock {
                currentCoroutineContext().ensureActive()
                val old = transfers[key]
                if (old != null && old.matches(login, id, clip)) old else {
                    cancelTransfer(key)
                    Transfer(login, clip, scope.async { repo.api.voiceFile(login, id, clip) })
                        .also { transfers[key] = it }
                }
            }
            val bytes = transfer.bytes.await()
            val staged = try {
                currentCoroutineContext().ensureActive()
                cache.stage(key, clip, bytes)
            } catch (_: IllegalArgumentException) {
                lock.withLock {
                    currentCoroutineContext().ensureActive()
                    cancelTransfer(key)
                    cache.failed(key)
                }
                return
            }
            try {
                lock.withLock {
                    if (rows(repo, login, key).any(clip::matches)) cache.install(key, clip, staged)
                }
            } finally {
                staged.delete()
            }
        }
    }

    suspend fun prepare(
        repo: YangXiaRepository, id: String, courseId: String, snapshot: String, owner: String?,
        plan: PlayerPlanResultDto, pin: String?,
    ): PreparedVoice? = withContext(Dispatchers.IO) {
        try {
            val login = repo.tokenStore.loadCredentials() ?: return@withContext null
            val key = login.voiceScope(id) ?: return@withContext null
            if (owner == null || login.ownerOrNull(id) != owner || !plan.course.hasRecordedWindow()) return@withContext null
            suspend fun candidate(): VoiceLease? {
                val row = rows(repo, login, key).singleOrNull {
                    it.courseRecordId == courseId && it.snapshotHash == snapshot && it.courseId == plan.course.id
                } ?: return null
                return cache.candidate(key, row, pin)
            }
            val lease = lock.withLock { candidate() } ?: return@withContext null
            if (!lease.binding.matchesPlan(plan)) return@withContext null
            val pcm = cache.readPcm(key, lease)
            lock.withLock {
                if (candidate()?.pin == lease.pin) cache.freeze(key, lease, pcm) else null
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null // 取不到录音时课程仍按原时钟与原设置进行。
        }
    }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    fun settings(repo: YangXiaRepository, key: VoiceScope): Flow<VoiceSetting?> =
        cache.changed.transformLatest {
            do {
                val missing = lock.withLock { if (credentials(repo, key) != null) cache.unchecked(key) else null }
                if (missing != null) {
                    val stamp = runCatching { cache.verifyStored(key, missing) }.getOrNull()
                    lock.withLock { cache.checked(key, missing, stamp) }
                }
                val value = lock.withLock { if (credentials(repo, key) != null) cache.setting(key) else null }
                emit(value)
                if (value?.status != VoiceStatus.READY) break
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
