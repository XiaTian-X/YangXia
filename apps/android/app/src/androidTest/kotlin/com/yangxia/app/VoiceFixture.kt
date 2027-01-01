package com.yangxia.app

import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.data.VoiceScriptSpec
import com.yangxia.app.data.VoiceScripts
import com.yangxia.app.data.VoiceStatus
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.data.voiceHash
import com.yangxia.app.data.voiceScope
import com.yangxia.app.network.VoiceBinding
import com.yangxia.app.network.VoiceManifest
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.DeliveryEnvelopeDto
import com.yangxia.app.player.PreSessionCheckDto
import com.yangxia.app.storage.CachedCourseEntity
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import kotlin.math.sin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

/** 真实样例由 contracts/fixtures 的发布物经 trainingExportFor + exportCourse 导出并核对。 */
internal fun voiceRow(repo: YangXiaRepository, id: String): CachedCourseEntity {
    val raw = InstrumentationRegistry.getInstrumentation().context.assets.open("voice-course.json")
        .bufferedReader().use { it.readText() }
    val course = repo.json.decodeFromString<CourseDto>(raw)
    val hash = voiceHash(raw.toByteArray())
    val envelope = DeliveryEnvelopeDto(profileId = id, day = "A", snapshotHash = hash, course = course,
        checks = listOf(PreSessionCheckDto(kind = "readiness")))
    return CachedCourseEntity("voice-record", id, course.id, course.name, 1, 1, "A", false, hash,
        repo.json.encodeToString(envelope), null, "active", null, "t", batchId = "voice-batch")
}

/** 隔离测试包内的合成音。按段改变频率，不采集或使用任何人的录音。 */
internal fun syntheticVoice(spec: VoiceScriptSpec = VoiceScripts.T022_R1): ByteArray {
    val bytes = ByteBuffer.allocate(spec.wavBytes).order(ByteOrder.LITTLE_ENDIAN)
    bytes.put("RIFF".toByteArray()).putInt(spec.wavBytes - 8).put("WAVEfmt ".toByteArray()).putInt(16)
        .putShort(1).putShort(1).putInt(44100).putInt(88200).putShort(2).putShort(16)
        .put("yxsg".toByteArray()).putInt(spec.tagBytes).put(spec.yxsgTag.toByteArray())
    if (spec.tagPad == 1) bytes.put(0)
    bytes.put("data".toByteArray()).putInt(spec.pcmBytes)
    for (second in 0 until spec.tailStart) {
        val frequency = 220 + (second % 7) * 40
        repeat(44_100) { i -> bytes.putShort((sin(2 * Math.PI * frequency * i / 44_100) * 1600).toInt().toShort()) }
    }
    return bytes.array()
}

internal class VoiceFixture(
    private val row: CachedCourseEntity,
    private val second: VoiceScriptSpec? = null,
) : AutoCloseable {
    private val socket = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
    val baseUrl = "http://127.0.0.1:${socket.localPort}"
    private val wave = syntheticVoice()
    private val digest = voiceHash(wave)
    private val otherWave = second?.let(::syntheticVoice)
    private val otherDigest = otherWave?.let(::voiceHash)
    @Volatile var revoked = false
    private val received = AtomicInteger()
    val downloads get() = received.get()
    val manifests = AtomicInteger()
    @Volatile var holdFile: CountDownLatch? = null
    @Volatile var corrupt = false
    @Volatile var revokeSecond = false
    @Volatile var oldServer = false
    private val requestedTimbre = VoiceScripts.bundledTimbre(InstrumentationRegistry.getInstrumentation().targetContext)
    @Volatile var switchDuringDownload = false
    @Volatile private var switched = false

    init {
        approveFixtureServer(baseUrl)
        thread(isDaemon = true) {
            while (!socket.isClosed) {
                val client = runCatching { socket.accept() }.getOrNull() ?: break
                // 暂停播放文件的响应时，后一次刷新仍必须能取回授权清单。
                thread(isDaemon = true) {
                    runCatching {
                        client.use { connection ->
                            connection.soTimeout = 5000
                            val reader = connection.getInputStream().bufferedReader()
                            val path = reader.readLine().split(" ")[1]
                            val headers = generateSequence { reader.readLine() }.takeWhile { it.isNotEmpty() }
                                .associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
                            val now = System.currentTimeMillis()
                            // 练中仍许可 A。改选 B 后，拿取 B 的瞬间又改选 C。
                            val revision = when {
                                switched -> "C"
                                switchDuringDownload -> "B"
                                else -> "revision"
                            }
                            val body = if (revision == "revision") wave else wave.copyOf().also {
                                it[101] = revision.first().code.toByte()
                            }
                            val clip = VoiceBinding(row.courseRecordId, row.batchId, row.snapshotHash, 0, "ex-0-explain",
                                "de39d9bff0248704437dda46ebca90ef931ba8a6b6bfc37afa2719990d9da5a6",
                                revision, if (body === wave) digest else voiceHash(body),
                                if (revision == "revision") "permission" else "permission-$revision", now + 3600_000L)
                            val other = second?.takeUnless { revokeSecond }?.let {
                                clip.copy(itemIndex = 1, phaseGroup = "ex-1-explain", narrationHash = it.match.narrationHash,
                                    revision = "other", permission = "extra", digest = checkNotNull(otherDigest),
                                    scriptId = it.scriptId, wavBytes = it.wavBytes)
                            }
                            val file = path == "/api/mobile/courses/${row.courseRecordId}/voice"
                            val manifest = path == "/api/mobile/profiles/${row.profileId}/voices"
                            if (file || manifest) {
                                check(headers["x-yangxia-voice"] == "2" && headers["x-yangxia-identity"] == "1")
                                check(headers["x-yangxia-voice-timbre"] == requestedTimbre)
                                if (file) check(headers["x-yangxia-voice-snapshot"] == row.snapshotHash)
                                check(!headers["x-yangxia-grant"].isNullOrEmpty() && headers["authorization"]?.startsWith("Bearer ") == true)
                            }
                            if (manifest) manifests.incrementAndGet()
                            val unavailable = manifest && oldServer || file && revision == "B"
                            val data = when {
                                unavailable -> {
                                    if (file) {
                                        received.incrementAndGet()
                                        check(headers["x-yangxia-voice-revision"] == "B")
                                        switched = true
                                    }
                                    """{"code":"VOICE_UNAVAILABLE","message":"unavailable"}""".toByteArray()
                                }
                                file && !revoked && other != null && headers["x-yangxia-voice-script"] == other.scriptId -> {
                                    check(headers["x-yangxia-voice-revision"] == other.revision)
                                    check(headers["x-yangxia-voice-permission"] == other.permission)
                                    received.incrementAndGet()
                                    checkNotNull(otherWave)
                                }
                                file && !revoked -> {
                                    check(headers["x-yangxia-voice-revision"] == clip.revision)
                                    check(headers["x-yangxia-voice-permission"] == clip.permission)
                                    check(headers["x-yangxia-voice-snapshot"] == clip.snapshotHash)
                                    received.incrementAndGet()
                                    holdFile?.let { check(it.await(10, TimeUnit.SECONDS)) }
                                    if (corrupt) body.copyOf().also { it[99] = 42 } else body
                                }
                                manifest -> Json.encodeToString(VoiceManifest(now,
                                    if (revoked) emptyList() else listOfNotNull(clip, other),
                                    if (revoked) emptyList() else listOfNotNull("permission", clip.permission, other?.permission).distinct())).toByteArray()
                                path.endsWith("/version") -> """{"version":1,"templateHash":""}""".toByteArray()
                                else -> "{}".toByteArray()
                            }
                            connection.getOutputStream().run {
                                val type = if (file && !unavailable) "audio/wav" else "application/json"
                                val status = if (unavailable) "404 Not Found" else "200 OK"
                                val protocol = if (oldServer) "" else "X-YangXia-Voice: 2\r\n"
                                write("HTTP/1.1 $status\r\n${protocol}Content-Type: $type\r\nContent-Length: ${data.size}\r\nConnection: close\r\n\r\n".toByteArray())
                                write(data)
                            }
                        }
                    }
                }
            }
        }
    }

    suspend fun download(repo: YangXiaRepository) = waitFor(repo, VoiceStatus.READY)
    suspend fun withdraw(repo: YangXiaRepository) {
        revoked = true
        waitFor(repo, VoiceStatus.NO_MATCH)
    }

    suspend fun waitFor(repo: YangXiaRepository, status: VoiceStatus) {
        val login = checkNotNull(repo.tokenStore.loadCredentials())
        check(login.serverUrl == baseUrl)
        val key = checkNotNull(login.voiceScope(row.profileId))
        repo.refreshVoice(row.profileId)
        withTimeout(15_000L) { repo.voices.settings(repo, key).first { it?.status == status } }
    }

    override fun close() {
        holdFile?.countDown()
        socket.close()
    }
}
