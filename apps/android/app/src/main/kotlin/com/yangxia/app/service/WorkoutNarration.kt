package com.yangxia.app.service

import com.yangxia.app.audio.AndroidAudioEngine
import com.yangxia.app.audio.ExplanationOutput
import com.yangxia.app.audio.NarrationChoice
import com.yangxia.app.audio.RecordedExplanation
import com.yangxia.app.audio.permitsNarration
import com.yangxia.app.data.PreparedVoice
import com.yangxia.app.data.VoiceScriptSpec
import com.yangxia.app.data.VoiceScripts
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.data.hasRecordedWindow
import com.yangxia.app.player.PlaybackSettingsDto
import com.yangxia.app.player.TimelineEventDto
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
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

/**
 * IO 线程每建好一轨就登记。即使切回主线程时协程已取消，外层 finally 仍持有全部未交接资源。
 * 只有接收方明确接管才移交。单轨不可用不影响其余段，取消则整批退出。
 */
internal suspend fun prepareNarrationTracks(
    events: List<TimelineEventDto>,
    pins: Set<String>?,
    load: suspend () -> List<PreparedVoice>,
    allowed: (String) -> Boolean,
    build: (ByteArray, VoiceScriptSpec) -> ExplanationOutput,
    accept: (Int, RecordedExplanation) -> Boolean,
) {
    val staged = mutableListOf<Pair<Int, RecordedExplanation>>()
    try {
        withContext(Dispatchers.IO) {
            for (voice in load()) {
                ensureActive()
                val pin = voice.pin
                if (pins != null && pin !in pins) continue
                val spec = VoiceScripts.byId(voice.scriptId) ?: continue
                val index = events.indexOfFirst {
                    it.phaseGroup == voice.group && it.itemIndex == voice.itemIndex &&
                        it.state == "explain" && !it.narration.isNullOrBlank()
                }
                if (index < 0 || !allowed(pin)) continue
                val output = try {
                    build(voice.pcm, spec)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    continue
                }
                // 回调只保留许可编号，不延长整段 PCM 的生命周期。
                staged.add(index to RecordedExplanation(pin, events[index], output, spec) { allowed(pin) })
            }
        }
        val it = staged.iterator()
        while (it.hasNext()) {
            val (index, track) = it.next()
            if (track.valid() && accept(index, track)) it.remove()
        }
    } finally {
        staged.forEach { (_, track) -> track.close() }
    }
}

/** 管理一场训练内已核准的一段或多段受控动作讲解音轨。除准备文件外，所有状态都与课程时钟在主线程串行推进。 */
internal class WorkoutNarration(
    private val repo: YangXiaRepository,
    private val engine: AndroidAudioEngine,
    private val settings: PlaybackSettingsDto,
    private val forced: Boolean,
    private val restored: WorkoutPlaybackBus.ResumePayload?,
    events: List<TimelineEventDto>,
    private val choice: NarrationChoice = NarrationChoice(false, null),
) : AutoCloseable {
    private val tracks = mutableListOf<RecordedExplanation>()
    private var current: RecordedExplanation? = null
    private val lesson = LessonIntro(events.firstOrNull(), restored != null)
    private var group = restored?.let { events.getOrNull(it.nextEventIdx - 1) }
        ?.takeIf { it.state == "explain" || it.state == "breathing" }?.phaseGroup
    private var fallback: String? = when {
        group == null -> null
        restored?.voiceWasActive == true -> "text"
        else -> "systemPaused"
    }
    private var activeScriptId: String? = if (group != null && restored?.voiceWasActive == true) {
        restored.voiceScriptId ?: VoiceScripts.DEFAULT_SCRIPT_ID
    } else null
    private var closed = false
    private var prepared = false
    val pin: String?
        get() = if (prepared) tracks.map { it.pin }.joinToString(",").ifEmpty { null } else restored?.voicePin
    val scriptId: String?
        get() = current?.spec?.scriptId ?: activeScriptId
    val state: String?
        get() = current?.state ?: when (fallback) {
            "system" -> when {
                engine.narrating -> "system"
                engine.narrationCompleted -> "systemDone"
                else -> "systemText"
            }
            else -> fallback
        }

    /** 不走网络。开练时读取一次，旧断点没有指定修订时绝不引入后来才发布的录音。 */
    suspend fun prepare(payload: WorkoutPlaybackBus.StartPayload, cursor: () -> Int) {
        try {
            if (!permitsNarration(settings, forced) || payload.originalOwner == null ||
                restored != null && restored.voicePin == null ||
                payload.plan.timeline.events.none { it.state == "explain" && !it.narration.isNullOrBlank() }
            ) return
            val restoredPins = restored?.voicePin
                ?.split(",")
                ?.map(String::trim)
                ?.filter(String::isNotEmpty)
                ?.toSet()
            if (restored != null && restoredPins.isNullOrEmpty()) return

            val events = payload.plan.timeline.events
            val output = engine.activeShort()
            val timbre = output?.audio?.bank?.timbre?.takeIf { it == payload.shortTimbre }
            prepareNarrationTracks(events, restoredPins, load = {
                // 课件显示和实际播放的快照必须对应。
                if (payload.course.id != payload.plan.course.id || !payload.course.hasRecordedWindow()) emptyList()
                else repo.prepareVoices(
                    payload.profileId, payload.courseRecordId, payload.courseSnapshotHash,
                    payload.originalOwner, payload.plan, restoredPins,
                    shortTimbre = timbre,
                    shortContentId = output?.audio?.contentId,
                    sameVoiceTextOnly = choice.sameVoiceTextOnly,
                    shortCompatId = output?.audio?.compatId,
                    shortPin = output?.source?.pin,
                )
            }, allowed = { choice.allowTrack(repo.voiceAllowed(it)) }, build = engine::prepareRecording) { firstIdx, track ->
                if (closed) return@prepareNarrationTracks false
                val start = events[firstIdx]
                val nowCursor = cursor()
                if (restored?.voiceWasActive == true && group == start.phaseGroup &&
                    (restored.voiceScriptId ?: VoiceScripts.DEFAULT_SCRIPT_ID) == track.spec.scriptId &&
                    nowCursor == restored.nextEventIdx
                ) {
                    track.restorePaused(restored.elapsedSec, gain(start))
                    current = track
                    activeScriptId = track.spec.scriptId
                } else if (nowCursor > firstIdx) {
                    // 该段首拍已过，不在半途中改用录音。
                    return@prepareNarrationTracks false
                }
                tracks.add(track)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // 可选资源损坏、AudioTrack 不可用都不改变课程和本机限制。
        } finally {
            prepared = true
        }
    }

    private fun gain(event: TimelineEventDto) = (settings.voiceVolume * event.voiceVolScale).roundToInt().coerceIn(0, 100)

    fun checkPermission() {
        if (tracks.isEmpty()) return
        val iter = tracks.iterator()
        while (iter.hasNext()) {
            val track = iter.next()
            if (track.valid()) continue
            iter.remove()
            if (track === current) {
                if (track.state != null) {
                    fallback = if (repo.voiceRevoked(track.pin)) "revoked" else "text"
                    activeScriptId = track.spec.scriptId
                }
                current = null
            }
            track.close()
        }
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
        val matched = if (event.state == "explain") tracks.firstOrNull { it.matches(event) } else null
        fallback = when {
            volume <= 0 -> "muted"
            !permitsNarration(settings, forced) -> "builtin"
            matched != null -> {
                // 切断上一段可能残留的 TTS 和短词元，首拍的提示音随后由服务正常派发。
                engine.stopAllPlayback()
                if (matched.start(event, elapsed, volume)) {
                    current = matched
                    activeScriptId = matched.spec.scriptId
                    null
                } else {
                    current = null
                    activeScriptId = null
                    system(event.state, text, volume)
                }
            }
            else -> system(event.state, text, volume)
        }
    }

    private fun system(state: String, text: String, volume: Int) =
        if (choice.allowSystem(state) && runCatching { engine.speakNarration(text, volume) }.getOrDefault(false)) {
            "system"
        } else "systemText"

    fun tick(elapsed: Double) {
        checkPermission()
        current?.tick(elapsed)
    }

    fun pause(elapsed: Double) {
        current?.pause(elapsed)
        if (fallback == "system") fallback = if (engine.narrationCompleted) "systemDone" else "systemPaused"
    }

    fun resume() {
        checkPermission()
        current?.resume()
        if (fallback == "systemPaused") fallback = "systemText"
    }

    fun leave() {
        lesson.clear()
        current?.leave()
        current = null
        activeScriptId = null
        engine.stopNarration()
        group = null
        fallback = null
    }

    override fun close() {
        closed = true
        current = null
        activeScriptId = null
        tracks.forEach { it.close() }
        tracks.clear()
        engine.stopNarration()
    }
}
