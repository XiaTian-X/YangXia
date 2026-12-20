package com.yangxia.app.service

import com.yangxia.app.audio.AndroidAudioEngine
import com.yangxia.app.audio.RecordedExplanation
import com.yangxia.app.audio.permitsNarration
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.data.hasRecordedWindow
import com.yangxia.app.player.PlaybackSettingsDto
import com.yangxia.app.player.TimelineEventDto
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.math.roundToInt

/** 只认自动呼吸练习的原始首拍，旧计划缺失视图数据时继续走原旁白。 */
internal fun TimelineEventDto.isLessonHead(): Boolean {
    val practice = view.practice ?: return false
    return state == "breathing" && practice.n == 1 && practice.phase == "inhale" &&
        practice.secLeft > 0 && cueType == "up" && !narration.isNullOrBlank()
}

/** 只消费原时间轴的第一拍。错过、跳走或恢复后即使调回起点，也不能沿用课前页的状态。 */
internal class LessonIntro(first: TimelineEventDto?, restored: Boolean) {
    private var head = first?.takeIf { !restored && it.isLessonHead() }

    fun consume(event: TimelineEventDto, provided: Boolean): Boolean {
        val suppress = provided && event === head
        clear()
        return suppress
    }

    fun clear() { head = null }
}

/** 每场至多一份已核准的 T022 音轨。除准备文件外，所有状态都与课程时钟在主线程串行推进。 */
internal class WorkoutNarration(
    private val repo: YangXiaRepository,
    private val engine: AndroidAudioEngine,
    private val settings: PlaybackSettingsDto,
    private val forced: Boolean,
    private val restored: WorkoutPlaybackBus.ResumePayload?,
    events: List<TimelineEventDto>,
) : AutoCloseable {
    private var recording: RecordedExplanation? = null
    private val lesson = LessonIntro(events.firstOrNull(), restored != null)
    private var group = restored?.let { events.getOrNull(it.nextEventIdx - 1) }
        ?.takeIf { it.state == "explain" || it.state == "breathing" }?.phaseGroup
    private var fallback: String? = when {
        group == null -> null
        restored?.voiceWasActive == true -> "text"
        else -> "systemPaused"
    }
    private var closed = false
    private var prepared = false
    val pin: String? get() = if (prepared) recording?.pin else restored?.voicePin
    val state: String? get() = recording?.state ?: when (fallback) {
        "system" -> when {
            engine.narrating -> "system"
            engine.narrationCompleted -> "systemDone"
            else -> "systemText"
        }
        else -> fallback
    }

    /** 不走网络。开练时读取一次，旧断点没有指定修订时绝不引入后来才发布的录音。 */
    suspend fun prepare(payload: WorkoutPlaybackBus.StartPayload, cursor: () -> Int) {
        var candidate: RecordedExplanation? = null
        try {
            if (!permitsNarration(settings, forced) || payload.originalOwner == null ||
                restored != null && restored.voicePin == null ||
                payload.plan.timeline.events.none { it.state == "explain" && !it.narration.isNullOrBlank() }) return
            val events = payload.plan.timeline.events
            val first = withContext(Dispatchers.IO) {
                // 屏幕显示和播放计划各自带课程，恢复时不能让两份快照错配。
                if (payload.course.id != payload.plan.course.id || !payload.course.hasRecordedWindow()) return@withContext null
                val voice = repo.prepareVoice(payload.profileId, payload.courseRecordId, payload.courseSnapshotHash,
                    payload.originalOwner, payload.plan, restored?.voicePin) ?: return@withContext null
                if (restored != null && restored.voicePin != voice.pin) return@withContext null
                val index = events.indexOfFirst { it.phaseGroup == voice.group && it.itemIndex == voice.itemIndex &&
                    it.state == "explain" && !it.narration.isNullOrBlank() }
                val pin = voice.pin // 回调不捕获整份 PCM
                if (index < 0 || !repo.voiceAllowed(pin)) return@withContext null
                candidate = RecordedExplanation(pin, events[index], engine.prepareRecording(voice.pcm)) {
                    repo.voiceAllowed(pin)
                }
                index
            } ?: return
            val track = candidate ?: return
            if (closed || !track.valid()) return
            val start = events[first]
            if (restored?.voiceWasActive == true && group == start.phaseGroup && cursor() == restored.nextEventIdx) {
                track.restorePaused(restored.elapsedSec, gain(start))
            } else if (cursor() > first) {
                // 讲解首拍已由原策略处理。不能半路切换或在回看时引入迟到的录音。
                return
            }
            recording = track
            candidate = null
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // 可选资源损坏、AudioTrack 不可用都不改变课程和本机限制。
        } finally {
            prepared = true
            candidate?.close()
        }
    }

    private fun gain(event: TimelineEventDto) = (settings.voiceVolume * event.voiceVolScale).roundToInt().coerceIn(0, 100)

    fun checkPermission() {
        val track = recording ?: return
        if (track.valid()) return
        if (track.state != null) fallback = if (repo.voiceRevoked(track.pin)) "revoked" else "text"
        recording = null
        track.close()
    }

    fun dispatch(event: TimelineEventDto, elapsed: Double, suppressBreathingNarration: Boolean = false) {
        val skipIntro = lesson.consume(event, suppressBreathingNarration)
        val next = event.phaseGroup.takeIf { event.state == "explain" || event.state == "breathing" }
        if (next != group) {
            leave()
            group = next
        }
        val text = event.narration?.takeIf { it.isNotBlank() } ?: return
        // 只分开长旁白。短词、方向提示和计时仍由服务按同一原事件派发。
        if (skipIntro) {
            fallback = "systemText"
            return
        }
        val volume = gain(event)
        fallback = when {
            volume <= 0 -> "muted"
            !permitsNarration(settings, forced) -> "builtin"
            event.state == "explain" && recording?.matches(event) == true -> {
                // 切断上一段可能残留的 TTS 和短词元，首拍的提示音随后由服务正常派发。
                engine.stopAllPlayback()
                if (recording?.start(event, elapsed, volume) == true) null else system(text, volume)
            }
            else -> system(text, volume)
        }
    }

    private fun system(text: String, volume: Int) =
        if (runCatching { engine.speakNarration(text, volume) }.getOrDefault(false)) "system" else "systemText"

    fun tick(elapsed: Double) {
        checkPermission()
        recording?.tick(elapsed)
    }

    fun pause(elapsed: Double) {
        recording?.pause(elapsed)
        if (fallback == "system") fallback = if (engine.narrationCompleted) "systemDone" else "systemPaused"
    }

    fun resume() {
        checkPermission()
        recording?.resume()
        if (fallback == "systemPaused") fallback = "systemText"
    }

    fun leave() {
        lesson.clear()
        recording?.leave()
        engine.stopNarration()
        group = null
        fallback = null
    }

    override fun close() {
        closed = true
        recording?.close()
        recording = null
        engine.stopNarration()
    }
}
