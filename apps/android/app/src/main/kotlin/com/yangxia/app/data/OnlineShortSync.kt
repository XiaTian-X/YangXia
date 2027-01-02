package com.yangxia.app.data

import android.content.Context
import android.os.SystemClock
import android.provider.Settings
import com.yangxia.app.audio.OnlineShortPlayback
import com.yangxia.app.audio.bundledShortAudio
import com.yangxia.app.audio.shortVoiceLibrary
import com.yangxia.app.audio.verifyOnlineShort
import com.yangxia.app.day.checkEnvelope
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.player.CourseDto
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.CredentialState
import com.yangxia.app.security.ownerOrNull
import com.yangxia.app.security.sameAccess
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.LocalCollection
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** 普通课没有讲解窗口也可独立使用短包。 */
internal fun CourseDto.acceptsOnlineShort(): Boolean {
    val s = source
    val rules = VoiceScripts.byId(VoiceScripts.DEFAULT_SCRIPT_ID)?.match ?: return false
    return rules.approvedProducts[s.product] == age && s.plan == rules.planFormat &&
        s.templates == rules.templatesVersion && s.phase == rules.phase && s.type == rules.segmentType &&
        s.day in setOf("A", "B", "C", "D") && s.week in 1..4 &&
        s.offlineId.isNullOrEmpty() && s.half != true && s.variant.isNullOrEmpty() && edited != true && coaching?.part == null
}

internal class OnlineShortSync private constructor(private val app: Context, private val lock: Mutex) {
    companion object {
        private var shared: OnlineShortSync? = null

        @Synchronized
        fun get(context: Context, lock: Mutex): OnlineShortSync =
            shared ?: OnlineShortSync(context.applicationContext, lock).also { shared = it }
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val pending = mutableMapOf<VoiceScope, Job>()
    private val stops = contentStops(app)
    private class Receipt(val media: String, val courseId: String, val contentId: String, val job: Job)
    private val receiving = mutableMapOf<VoiceScope, Receipt>()
    private val cache = OnlineShortCache(
        app.noBackupFilesDir.resolve("short-voice-v1"),
        runCatching { Settings.Global.getInt(app.contentResolver, Settings.Global.BOOT_COUNT) }.getOrDefault(-1),
        SystemClock::elapsedRealtime, System::currentTimeMillis,
        { bundledShortAudio(app, it) },
        { manifest, gzip, timbre -> verifyOnlineShort(app, manifest, gzip, timbre) },
    )

    init {
        cache.onExpired = { key, pin -> scope.launch { lock.withLock { cache.abandon(key, pin) } } }
    }

    fun forgetExcept(login: AuthCredentials?, ids: List<String>) {
        val keep = ids.mapNotNull { login?.voiceScope(it) }.toSet()
        pending.keys.filterNot { it in keep }.forEach { pending.remove(it)?.cancel() }
        receiving.keys.filterNot { it in keep }.forEach { receiving.remove(it)?.job?.cancel() }
        cache.forgetExcept(keep)
    }

    fun drop(login: AuthCredentials?, id: String) {
        val key = login?.voiceScope(id) ?: return
        pending.remove(key)?.cancel()
        receiving.remove(key)?.job?.cancel()
        cache.drop(key)
    }

    fun retain(login: AuthCredentials?, id: String, ids: Set<String>) {
        val key = login?.voiceScope(id) ?: return
        if (ids.isEmpty()) pending.remove(key)?.cancel()
        if (receiving[key]?.courseId !in ids) receiving.remove(key)?.job?.cancel()
        cache.retain(key, ids)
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
        if (credentials(repo, key)?.sameAccess(login, id) != true) return emptyList()
        val owner = login.ownerOrNull(id) ?: return emptyList()
        if (repo.prefsStore.collectionLimits.first().forOwner(id, owner) != LocalCollection.OPEN) return emptyList()
        val day = repo.db.dayDao().cache(id)
        if (day == null || day.blocked != null || day.owner != owner) return emptyList()
        val rows = repo.db.courseDao().listByProfile(id)
        return rows.filter {
            it.status == "active" && !it.half && it.variant.isEmpty() && it.part == 1 && it.parts == 1 &&
                runCatching {
                    val envelope = checkEnvelope(it, rows)
                    val course = envelope.course
                    course.acceptsOnlineShort() && course.source.day == it.day && course.source.week == it.week &&
                        !envelope.half && envelope.templateVersion == course.source.templates
                }.getOrDefault(false)
        }
    }

    /** 只核清单，不自动收件。调用方可以在锁外等候这次核权，再按课向长稿端声明对应的发行号。 */
    fun request(repo: YangXiaRepository, login: AuthCredentials, id: String, replace: Boolean = false): Job? {
        val key = login.voiceScope(id) ?: return null
        if (replace) pending.remove(key)?.cancel()
        pending[key]?.takeIf { it.isActive }?.let { return it }
        return scope.launch {
            try {
                val initial = lock.withLock {
                    if (credentials(repo, key)?.sameAccess(login, id) != true) return@launch
                    val prefs = repo.prefsStore.prefsFlow.first()
                    if (prefs.activeProfileId.ifBlank { login.boundProfileId.orEmpty() } == id) stops.activate(key)
                    applyStops(key, stops.state(key))
                    val owner = login.ownerOrNull(id) ?: return@launch
                    if (repo.prefsStore.collectionLimits.first().forOwner(id, owner) != LocalCollection.OPEN) return@launch
                    rows(repo, login, key).also { cache.retain(key, it.map { row -> row.courseRecordId }.toSet()) }
                }
                if (initial.isEmpty() && repo.db.profileDao().getById(id)?.age !in setOf("a18", "a40")) return@launch
                val start = SystemClock.elapsedRealtime()
                val catalog = stops.checking(key) {
                    val response = repo.api.shortManifest(login, id)
                    // 已收到的有效收紧信号不因刷新被替换而丢失。只写回响应原属的身份，不以旧包清单放宽新会话。
                    if (!response.blockedContentIds.isNullOrEmpty() || response.completeStops) withContext(NonCancellable) {
                        lock.withLock {
                            if (credentials(repo, key)?.sameAccess(login, id) == true) {
                                val ids = response.blockedContentIds.orEmpty().toSet()
                                val tones = cache.matchedTones(key, ids) + response.packs.filter { it.contentId in ids }.map { it.timbre }
                                val before = stops.state(key)
                                val updated = stops.record(key, ids, tones, complete = response.completeStops)
                                applyStops(key, updated)
                                if (updated != before) cache.changed.value++
                            }
                        }
                    }
                    response
                }
                lock.withLock {
                    currentCoroutineContext().ensureActive()
                    if (credentials(repo, key)?.sameAccess(login, id) != true || stops.state(key).unknown) return@launch
                    val current = rows(repo, login, key).filter { row ->
                        initial.any { it.courseRecordId == row.courseRecordId &&
                            it.snapshotHash == row.snapshotHash && it.batchId == row.batchId }
                    }
                    currentCoroutineContext().ensureActive()
                    cache.accept(key, current, catalog.copy(blockedContentIds = stops.state(key).ids.toList()), start)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                lock.withLock {
                    currentCoroutineContext().ensureActive()
                    // 暂时断网不延长也不撤销原有许可。不能把旧站点的不支持当成服务器许可。
                    if (e is IOException && (e !is ApiHttpException || e.status >= 500)) {
                        if (cache.setting(key, receiving[key]?.media) != null) cache.notice(key, ShortNotice.RETRY)
                    } else {
                        val hadChoice = cache.setting(key, receiving[key]?.media) != null
                        cache.retain(key, emptySet())
                        if (hadChoice) cache.notice(key, if (e is ApiHttpException) ShortNotice.SERVER_UPDATE
                            else ShortNotice.INVALID)
                    }
                }
            } finally {
                val job = currentCoroutineContext()[Job]
                withContext(NonCancellable) { lock.withLock { if (pending[key] === job) pending.remove(key) } }
            }
        }.also { pending[key] = it }
    }

    private fun applyStops(key: VoiceScope, stopped: ShortStops) {
        if (stopped.ids.isEmpty() && !stopped.unknown) return
        receiving[key]?.takeIf { !stopped.allows(it.contentId) }?.let { it.job.cancel() }
        if (stopped.unknown) cache.retain(key, emptySet())
        cache.blockContent(key, stopped.ids)
    }

    private fun available(key: VoiceScope): Boolean {
        val state = stops.state(key)
        applyStops(key, state)
        return !state.unknown
    }

    fun revision(key: VoiceScope, courseId: String, snapshot: String, timbre: String?) =
        if (available(key)) cache.revision(key, courseId, snapshot, timbre) else null

    fun revisionForPin(key: VoiceScope, pin: String): String? = if (available(key)) cache.revisionForPin(key, pin) else null

    fun preview(key: VoiceScope, courseId: String, snapshot: String, timbre: String?, batch: String? = null) =
        if (available(key)) cache.resolve(key, courseId, snapshot, timbre, null, resume = false, preview = true, batch = batch) else null

    suspend fun checkedResolve(
        repo: YangXiaRepository, login: AuthCredentials, key: VoiceScope,
        courseId: String, snapshot: String, timbre: String?, pin: String?, resume: Boolean,
    ): OnlineShortPlayback? {
        val payload = try {
            val row = rows(repo, login, key).singleOrNull {
                it.courseRecordId == courseId && it.snapshotHash == snapshot
            }
            row?.let { resolve(key, courseId, snapshot, timbre, pin, resume, it.batchId) }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            cache.notice(key, ShortNotice.RETRY)
            null
        }
        if (resume && pin != null && payload == null) cache.abandon(key, pin)
        return payload
    }

    fun resolve(
        key: VoiceScope, courseId: String, snapshot: String, timbre: String?, pin: String?, resume: Boolean, batch: String? = null,
    ): OnlineShortPlayback? = try {
        if (available(key)) cache.resolve(key, courseId, snapshot, timbre, pin, resume, batch = batch) else null
    } catch (_: Exception) {
        cache.notice(key, ShortNotice.RETRY)
        null
    }

    suspend fun releaseUnused(repo: YangXiaRepository, key: VoiceScope, idle: () -> Boolean) =
        withContext(Dispatchers.IO) {
            lock.withLock {
                val login = credentials(repo, key) ?: return@withLock
                if (!idle()) return@withLock
                val original = repo.checkpointStore.load()?.takeIf { it.canResume }?.record
                val keep = original?.takeIf { it.profileId == key.profileId &&
                    it.originalOwner == login.ownerOrNull(key.profileId) }?.onlineShortPin
                if (idle()) cache.releaseUnused(key, keep)
            }
        }

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    fun settings(repo: YangXiaRepository, key: VoiceScope): Flow<OnlineShortSetting?> =
        cache.changed.transformLatest {
            do {
                val value = lock.withLock {
                    if (credentials(repo, key) == null) return@withLock null
                    val state = stops.state(key)
                    applyStops(key, state)
                    val normal = cache.setting(key, receiving[key]?.media)
                    if (state.ids.isEmpty() && !state.unknown) return@withLock normal
                    val library = shortVoiceLibrary(app)
                    val builtIn = setOf("female", "male").filterTo(mutableSetOf()) { tone ->
                        library.bundled(tone)?.contentId in state.ids
                    }
                    val blockedRoot = !library.available && library.rootAudio?.let {
                        it.bank.timbre == null && it.contentId in state.ids
                    } == true
                    if (!blockedRoot && builtIn.isEmpty() && state.tones.isEmpty() && !state.unknown) return@withLock normal
                    (normal ?: OnlineShortSetting(emptyList(), null)).copy(
                        contentBlockedTones = state.tones + builtIn,
                        blockedBundledTones = builtIn,
                        blockedRoot = blockedRoot,
                        contentStateUnknown = state.unknown,
                    )
                }
                emit(value)
                if (value?.choices.isNullOrEmpty()) break
                delay(15_000)
            } while (true)
        }.flowOn(Dispatchers.IO)

    suspend fun act(
        repo: YangXiaRepository, choice: OnlineShortChoice, action: OnlineShortAction,
    ): OnlineShortPlayback? = withContext(Dispatchers.IO) {
        val id = choice.profileId
        val login = repo.tokenStore.loadCredentials() ?: return@withContext null
        val key = login.voiceScope(id)?.takeIf { it.key == choice.scope } ?: return@withContext null
        suspend fun candidate(): ShortLease? {
            val prefs = repo.prefsStore.prefsFlow.first()
            if (prefs.activeProfileId.ifBlank { login.boundProfileId.orEmpty() } != id || prefs.shortTimbre != choice.timbre) return null
            if (action in setOf(OnlineShortAction.DOWNLOAD, OnlineShortAction.PREVIEW, OnlineShortAction.USE) &&
                (prefs.forceOfflineVoice || (action != OnlineShortAction.USE && prefs.voiceVol == 0))) return null
            if (!available(key)) return null
            val lease = cache.candidate(key, choice)?.takeIf { stops.state(key).allows(it.clip.contentId) } ?: return null
            return lease.takeIf { rows(repo, login, key).any { row -> lease.clip.matches(key, row) } }
        }
        var receivingNow: Receipt? = null
        var target: ShortLease? = null
        try {
            val lease = lock.withLock {
                val current = candidate() ?: return@withContext null
                if (action == OnlineShortAction.PREVIEW) return@withContext cache.preview(key, current)
                if (action != OnlineShortAction.DOWNLOAD) {
                    if (action == OnlineShortAction.REFRESH) request(repo, login, id, true)
                    else cache.change(key, current, action)
                    if (action == OnlineShortAction.USE || action == OnlineShortAction.RESTORE)
                        VoiceSync.get(app, lock).request(repo, login, id, true)
                    return@withContext null
                }
                val option = cache.setting(key, receiving[key]?.media)?.choices?.singleOrNull { it.token == choice.token }
                    ?: return@withContext null
                if (option.bundled || option.installed) return@withContext cache.preview(key, current)
                if (key in receiving || !option.latest && !option.selected) return@withContext null
                if (!cache.enoughSpace(key, current.clip)) {
                    cache.notice(key, ShortNotice.SPACE)
                    return@withContext null
                }
                target = current
                receivingNow = Receipt(current.clip.mediaKey(), current.clip.courseRecordId, current.clip.contentId, currentCoroutineContext().job)
                    .also { receiving[key] = it }
                cache.notice(key, null)
                current
            }

            val bytes = repo.api.shortFile(login, id, lease.clip)
            currentCoroutineContext().ensureActive()
            val temp = cache.stage(key, lease.clip, bytes)
            try {
                lock.withLock {
                    val latest = candidate() ?: return@withContext null
                    if (latest.pin != lease.pin || receiving[key] != receivingNow) return@withContext null
                    cache.install(key, latest, temp)
                    cache.preview(key, latest)
                }
            } finally {
                temp.delete()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            lock.withLock {
                currentCoroutineContext().ensureActive()
                if (credentials(repo, key)?.sameAccess(login, id) == true && receivingNow == receiving[key]) {
                    if (e is ApiHttpException && e.status in 400..499) {
                        target?.let { cache.invalidate(key, it.clip.permission) }
                        request(repo, login, id, true)
                    } else cache.notice(key, if (e is IOException) ShortNotice.RETRY else ShortNotice.INVALID)
                }
            }
            null
        } finally {
            if (receivingNow != null) withContext(NonCancellable) {
                lock.withLock {
                    if (receiving[key] == receivingNow) {
                        receiving.remove(key)
                        cache.changed.value++
                    }
                }
            }
        }
    }
}
