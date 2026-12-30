package com.yangxia.app.ui.screens

import android.os.SystemClock
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.yangxia.app.day.*
import com.yangxia.app.service.RelaxTimerService
import com.yangxia.app.ui.theme.TabularNumTextStyle
import com.yangxia.app.ui.theme.YangXiaColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

/** 只在前台带练。准备、换侧和原文没有时长的动作都由本人推进。 */
@Composable
internal fun StretchGuide(
    v: DayView, sequence: StretchSequence, label: String, a: DayActions,
    relaxId: String? = null, policy: SeniorPolicy? = null, assignmentId: String? = null,
    warmup: Boolean = false, checkedSupervision: String? = null, product: String? = null, canStart: Boolean = true,
    guideKey: String? = null, breathFloor: Boolean = false, onFinish: (() -> Unit)? = null,
) {
    val positions = remember(sequence) { runCatching { sequence.ordered() }.getOrNull() } ?: return
    val otherTimer by RelaxTimerService.timer.collectAsState()
    fun permits(day: DayView): Boolean {
        if (day.guideIdentity in a.writes.guideStops) return false
        if (warmup) return !day.state.cannotStart && day.state.pendingIds.isEmpty() && sequence in day.spec.warmups.values
        if (day.state.cannotRelax || sequence !in day.spec.stretches.values) return false
        if (assignmentId != null && assignmentId in day.pendingActivityIds) return false
        return relaxId == null || day.permitsTimer(relaxId, assignmentId)
    }
    if (otherTimer != null || !permits(v)) return
    var open by remember(v.identity, sequence, guideKey, assignmentId) { mutableStateOf(false) }
    val slot = assignmentId?.let { id -> v.state.appointments.singleOrNull { it.id == id } }
    val elective = slot?.isFridayRecovery == true
    if (slot?.elective != null && (!elective || guideKey != "rest" || product != FRIDAY_PRODUCT ||
            !v.canUseFridayRecovery(slot) || a.offline && slot.activityState != "started")) return
    var seen by remember(v.identity, sequence, guideKey, assignmentId) {
        mutableStateOf(slot != null && (slot.activityState == "started" || slot.id in a.writes.localStarts[v.identity].orEmpty()))
    }
    if (slot != null && v.state.calendar?.pilot == true) {
        ScheduledTimer(v, slot, a, label, canStart, Modifier.testTag("stretch-open")) { open = true }
    } else GuideOpenButton(label, if (warmup) "warmup-open" else "stretch-open", warmup, a.stopLessonReading) {
        open = true
    }
    if (!open) return
    // 重组可能先收到新的当天限制。始终与打开这次引导时的状态比对。
    if (v.spec.age == "a65" && policy == null && !warmup && checkedSupervision == null) return
    val chapters = remember(v.spec, guideKey, product, sequence, warmup, relaxId, slot?.relaxId) {
        when {
            warmup || guideKey == null -> emptyList()
            guideKey == "rest" && (slot?.relaxId != "stretch" || relaxId != "stretch") -> emptyList()
            guideKey != "rest" && (assignmentId != null || relaxId != null) -> emptyList()
            else -> stretchChapters(product, v.spec, sequence, guideKey)
        }
    }
    val chaptered = chapters.isNotEmpty()
    val rest = chaptered && guideKey == "rest"
    // 原机开始回执和整套原文均核实后才接入选修图声，不能退回同名普通拉伸。
    if (elective && (!rest || slot.activityState != "started")) return
    // 图示资格独立于章节、点读和登记。临时说明没有时段，不能从最近一节选修借资格。
    val use = remember(product, v.spec, sequence, guideKey, warmup, relaxId, assignmentId) {
        guideUse(product, v.spec, sequence, guideKey, warmup, relaxId, assignmentId)
    }
    val check = rememberSeniorCheck(policy)
    val openingState = remember { v.state }
    var index by remember { mutableIntStateOf(0) }
    val position = positions[index]
    val step = position.step
    val duration = step.seconds
    val alternativeText = if (use != null) sequence.alternativeText(step) else null
    var alternative by remember(index) { mutableStateOf(false) }
    // 看完替代不能自动恢复原图或点读。同一动作换侧也保留抑制，直到本人明确回原动作。
    var suppress by remember(step, use) { mutableStateOf(false) }
    val swapped = use != null && position.swapsGuideSide()
    val direction = when {
        suppress -> sequence.alternativeDirections(step)
        warmup -> v.spec.warmupText(step)
        swapped -> position.guideText(step.text)
        use == GuideUse.REST -> closingDirections(step)
        else -> step.text
    }
    val breathing = when {
        suppress -> ""
        swapped -> position.guideText(step.breathing)
        else -> step.breathing
    }
    var elapsed by remember(index) { mutableLongStateOf(0L) }
    var running by remember(index) { mutableStateOf(false) }
    var valid by remember(index) { mutableStateOf(false) }
    var stopped by remember { mutableStateOf(false) }
    val finished = duration != null && elapsed >= duration * 1000L
    val latest by rememberUpdatedState(a)
    val chapter = chapters.firstOrNull { index in it }
    val levels = StretchVolumes.select(chaptered, a.speechDevice, breathFloor)
    val sound = remember(index, levels) { StretchGuideSound(levels) }
    var audioFailed by remember(sound) { mutableStateOf(false) }
    var foreground by remember { mutableStateOf(false) }
    fun closeGuide() {
        if (elective) stopRecoveryVoice()
        sound.close()
        running = false
        valid = false
        seen = true
        open = false
    }
    fun nextPosition() {
        if (!open || !foreground || !valid || stopped || running || alternative ||
            v.state != openingState || positions.getOrNull(index) !== position ||
            elective && !stopRecoveryVoice()) return
        valid = false
        sound.close()
        if (index == positions.lastIndex) {
            closeGuide()
            if (!rest) onFinish?.invoke()
        } else index++
    }
    DisposableEffect(sound) { onDispose { sound.close() } }
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) {
        if (elective) stopRecoveryVoice()
        sound.pause()
        running = false
        valid = false
        foreground = false
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { foreground = true }
    suspend fun allowed(): Boolean {
        val current = try { latest.freshDay(v.profileId) }
            catch (e: CancellationException) { throw e }
            catch (_: Exception) { null }
        return current != null && current.identity == v.identity && current.state == openingState &&
            current.spec == v.spec && permits(current)
    }
    LaunchedEffect(sound, running, foreground, v.state, check.ready) {
        if (!check.ready || !foreground || stopped || v.state != openingState) {
            if (elective) stopRecoveryVoice()
            sound.pause()
            running = false
            valid = false
            if (v.state != openingState) stopped = true
            return@LaunchedEffect
        }
        val base = SystemClock.elapsedRealtime() - elapsed
        val turn = if (running) sound.begin() else null
        var checked = -1L
        while (true) {
            val moment = stretchMoment(step, base, checked, turn != null, SystemClock::elapsedRealtime, ::allowed)
            if (!open || !foreground || !check.ready || stopped || (turn != null && !sound.current(turn))) break
            if (moment == null) {
                if (elective) stopRecoveryVoice()
                sound.close()
                stopped = true
                running = false
                valid = false
                break
            }
            checked = moment.checked
            valid = true
            if (running && duration != null && turn != null) {
                elapsed = moment.elapsed
                if (!sound.tick(turn, moment.phase, moment.end)) audioFailed = true
                if (moment.end) {
                    running = false
                    break
                }
            }
            delay(if (running) 100 else 1000)
        }
    }
    // 标题和正文使用同一个准入结果。看图只定位当前示意，不启动播放或计时。
    val showMedia = use != null && foreground && valid && !stopped && check.ready && !alternative && v.state == openingState
    val media = remember(showMedia, use, position, running, finished, suppress) {
        if (showMedia) guideMedia(use, position, running, finished, suppress, ::hasGuideFigure) else GuideMedia.NONE
    }
    val jump = remember(index, media) { PracticeJump() }
    val guidedStretch = use == GuideUse.REST || use == GuideUse.COOLDOWN
    AlertDialog(
        onDismissRequest = ::closeGuide,
        containerColor = YangXiaColors.Surface,
        title = {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    if (!stopped && (chapter != null || use != null && duration != null)) {
                        // 原说明较长时，首屏和滚动后都能看到时间与换气文字。
                        val clock = when {
                            finished -> " · 计时结束"
                            running && duration != null -> {
                                val phase = step.phase((elapsed / 1000).toInt())
                                " · " + (duration - elapsed / 1000) + " 秒" + if (phase.isBlank()) "" else " · $phase"
                            }
                            elapsed > 0 && duration != null -> " · 已暂停，剩余 ${duration - elapsed / 1000} 秒"
                            duration != null -> " · " + when {
                                step.perSide -> "每侧 ${stretchTime(duration)}"
                                step.name == "猫牛式和婴儿式" -> "共用 ${stretchTime(duration)}"
                                else -> stretchTime(duration)
                            }
                            else -> ""
                        }
                        Text(
                            text = (chapter?.let { it.title + " · " + (chapters.indexOf(it) + 1) + "/" + chapters.size + " 章" }
                                ?: if (warmup) "热身" else if (relaxId != null) "放松" else "练后整理") + clock,
                            color = YangXiaColors.AccentStrong, fontSize = 14.sp, lineHeight = 18.sp,
                            fontWeight = FontWeight.Bold, modifier = Modifier.testTag("stretch-chapter"),
                        )
                    }
                    Text(
                        text = when {
                            stopped -> "已停止"
                            alternative -> "替代做法 · 仅查看"
                            suppress -> "${index + 1} / ${positions.size}  ${step.alternativeName}" +
                                if (position.side == 2) " · 换另一侧" else if (position.side == 1) " · 第一侧" else ""
                            else -> "${index + 1} / ${positions.size}  ${position.title}"
                        },
                        fontSize = 18.sp, lineHeight = 23.sp, fontWeight = FontWeight.Bold,
                        color = YangXiaColors.Ink,
                    )
                }
                if (media == GuideMedia.PREVIEW) {
                    TextButton(
                        { if (!elective || stopRecoveryVoice()) jump.request++ },
                        modifier = Modifier.testTag("stretch-show-figure"),
                        contentPadding = PaddingValues(horizontal = 4.dp),
                    ) { Text("看图") }
                }
            }
        },
        text = {
            val view = LocalView.current
            DisposableEffect(view, running) {
                val old = view.keepScreenOn
                if (running) view.keepScreenOn = true
                onDispose { view.keepScreenOn = old }
            }
            if (stopped) Text("当天状态或档案已变化。请返回「今天」刷新，" +
                if (assignmentId != null) "核对原时段和当天状态。" else "核对当天状态和原项目。",
                color = YangXiaColors.Ink)
            else if (!check.ready) {
                Column(Modifier.verticalScroll(rememberScrollState())) { SeniorFields(check) }
            } else key(index) {
                val scroll = rememberScrollState()
                // 阅读过下方注意事项再点开始时，回到当前动作。计时中不抢滚动或换项。
                LaunchedEffect(running, alternative) {
                    if (use != null || chaptered && running) scroll.scrollTo(0)
                }
                Column(Modifier.fillMaxWidth().verticalScroll(scroll),
                    verticalArrangement = Arrangement.spacedBy(if (chaptered) 6.dp else 10.dp)) {
                    Text(
                        text = if (elective) "不适就停。手空、稳住后再操作。计时可选，不会自动打卡。"
                        else "不适就停。回到安全姿势再操作手机。不会自动打卡。",
                        fontSize = 13.sp,
                        lineHeight = 19.sp,
                        color = YangXiaColors.WarnInk,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(YangXiaColors.WarnSoft)
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                    )
                    if (showStretchRiseNote(guidedStretch, index, position)) {
                        Text(STRETCH_RISE_NOTE, fontSize = 13.sp, lineHeight = 19.sp,
                            color = YangXiaColors.WarnInk, modifier = Modifier.testTag("stretch-rise-note"))
                    }
                    if (alternative) {
                        if (foreground && valid && v.state == openingState) RecoveryAlternative(sequence, step, position.side)
                        else Text("正在重新核对今天的状态…", color = YangXiaColors.Ink2)
                        StopGuide(v, a, ::closeGuide)
                        return@Column
                    }
                    if (chaptered && finished && !suppress) {
                        Text(stretchReturnHint(position, index == positions.lastIndex, rest),
                            fontSize = 15.sp, lineHeight = 21.sp, fontWeight = FontWeight.Bold,
                            color = YangXiaColors.AccentStrong, modifier = Modifier.testTag("stretch-return-hint"))
                    }
                    if (chaptered && !swapped && !suppress && position.side == 2 && !finished) {
                        Text("这次换到另一侧。原文如有左右示例，请对调左右。", fontSize = 13.sp,
                            lineHeight = 19.sp, color = YangXiaColors.AccentStrong)
                    }
                    if (index == 0 && !guidedStretch && !chaptered) StretchGuideNotes(product, sequence)
                    // 仅在明确的单项保持时前置静姿，急停与退出始终可达，换侧及共用收尾不猜姿势。
                    if (media == GuideMedia.STILL && use != null) {
                        StopGuide(v, a, ::closeGuide)
                        GuideFigure(use.scope, step.name, still = true)
                    }
                    if (finished && suppress) Text("计时结束，先慢慢回位。按实际情况继续或退出。", color = YangXiaColors.AccentStrong)
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(16.dp))
                            .background(YangXiaColors.Ground)
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        step.sideLabel?.takeUnless { suppress }?.let {
                            Text(
                                text = if (swapped) "本侧文字已对调左右，以本侧说明为准。" else it,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Bold,
                                color = YangXiaColors.AccentStrong,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(50))
                                    .background(YangXiaColors.AccentSoft)
                                    .padding(horizontal = 9.dp, vertical = 2.dp),
                            )
                        }
                        Text(direction,
                            fontWeight = FontWeight.Bold, fontSize = 15.sp, lineHeight = 22.sp, color = YangXiaColors.Ink)
                        if (breathing.isNotBlank()) Text(breathing, fontSize = 13.sp, lineHeight = 19.sp, color = YangXiaColors.Ink2)
                        if (suppress) Text(when {
                            step.name == "猫牛式和婴儿式" -> "两项共用 4 分钟，自行换项。原动作示意已关闭。"
                            duration == null -> "原动作示意已关闭，按上方说明自行完成。"
                            else -> "原动作示意已关闭。计时不自动记录。"
                        }, color = YangXiaColors.Ink2)
                        if (chaptered && !rest && step.perSide && duration != null) {
                            Text("本次按每侧 $duration 秒计时。", fontSize = 13.sp, lineHeight = 19.sp,
                                fontWeight = FontWeight.Medium, color = YangXiaColors.AccentStrong)
                        }
                    }
                    if (elective && !running && foreground && valid && v.state == openingState) {
                        // 手扶墙、托腿时无需触屏。只翻阅下一项，绝不补计时或发完成回执。
                        if (!finished) {
                            Text(if (index == positions.lastIndex)
                                "可自行计时。两项共用 4 分钟，自行换项。"
                            else "可自行计时，按原文做完并回稳后再继续。",
                                fontSize = 13.sp, color = YangXiaColors.Ink2)
                            OutlinedButton(::nextPosition, Modifier.fillMaxWidth().testTag("recovery-manual")) {
                                Text(when {
                                    index == positions.lastIndex -> "已回稳，返回核对"
                                    position.side == 1 -> "已回稳，换另一侧"
                                    else -> "已回稳，看下一项"
                                })
                            }
                        }
                        if (!suppress) key(v.identity, assignmentId, index) {
                            RecoveryVoice(position, finished, running, stopped, foreground, valid, a.speechDevice,
                                alternativeAvailable = alternativeText != null && !finished)
                        }
                    }
                    if (alternativeText != null && !running && !finished && foreground && valid && v.state == openingState) {
                        TextButton({
                            if (stopRecoveryVoice()) alternative = true
                        }, Modifier.testTag("recovery-alternative")) { Text("查看原文的替代做法") }
                        if (suppress) TextButton({ suppress = false }, Modifier.testTag("recovery-original")) {
                            Text("回到原动作")
                        }
                    }
                    if (duration != null && chaptered && (audioFailed || levels.end == 0)) {
                        Text(if (audioFailed) "提示音暂不可用，请看屏幕。" else "到时不响铃，请看屏幕。",
                            fontSize = 13.sp, lineHeight = 19.sp, color = YangXiaColors.Ink2,
                            modifier = Modifier.testTag("stretch-silent"))
                    }
                    if (duration == null) {
                        if (!suppress) Text(
                            text = "按原文自行掌握，做完再继续。",
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                            color = YangXiaColors.Ink,
                        )
                    } else {
                        val phase = step.phase((elapsed / 1000).toInt())
                        val leftSec = (duration - elapsed / 1000).coerceAtLeast(0)
                        val progress = if (duration > 0) (1f - elapsed.toFloat() / (duration * 1000f)).coerceIn(0f, 1f) else 0f
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(16.dp))
                                .background(if (finished) YangXiaColors.AccentSoft else YangXiaColors.Surface)
                                .border(1.dp, if (finished) YangXiaColors.Accent else YangXiaColors.Line, RoundedCornerShape(16.dp))
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (finished) {
                                Text(if (chaptered) "计时结束" else "到时间了，慢慢回位", fontSize = 20.sp, fontWeight = FontWeight.Bold, color = YangXiaColors.AccentStrong)
                            } else {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Row(verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                        Text(
                                            text = "$leftSec",
                                            fontSize = 32.sp,
                                            lineHeight = 34.sp,
                                            fontWeight = FontWeight.Black,
                                            color = YangXiaColors.Ink,
                                            style = TabularNumTextStyle,
                                        )
                                        Text(
                                            text = "秒 / 共 $duration 秒",
                                            fontSize = 13.sp,
                                            color = YangXiaColors.Ink2,
                                            style = TabularNumTextStyle,
                                            modifier = Modifier.padding(bottom = 3.dp),
                                        )
                                    }
                                    if (running && phase.isNotEmpty()) {
                                        val isIn = phase.contains("吸")
                                        Row(
                                            modifier = Modifier
                                                .clip(RoundedCornerShape(50))
                                                .background(if (isIn) YangXiaColors.InhaleSoft else YangXiaColors.ExhaleSoft)
                                                .padding(horizontal = 10.dp, vertical = 4.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            Box(Modifier.size(7.dp).clip(CircleShape).background(if (isIn) YangXiaColors.Inhale else YangXiaColors.Exhale))
                                            Text(
                                                text = phase,
                                                fontSize = 13.sp,
                                                fontWeight = FontWeight.Bold,
                                                color = if (isIn) YangXiaColors.InhaleInk else YangXiaColors.ExhaleInk,
                                            )
                                        }
                                    }
                                }
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .height(6.dp)
                                        .clip(RoundedCornerShape(3.dp))
                                        .background(YangXiaColors.Surface2),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxWidth(progress)
                                            .fillMaxHeight()
                                            .background(YangXiaColors.Accent),
                                    )
                                }
                                if (phase.isNotEmpty()) {
                                    Text(when {
                                        !chaptered -> "单声吸气，双声呼气。"
                                        levels.breath == 0 || audioFailed -> "请看屏幕上的吸气、呼气提示。"
                                        else -> "跟随屏幕换气。有声时，单声吸气，双声呼气。"
                                    }, fontSize = 12.sp, color = YangXiaColors.Ink2)
                                }
                            }
                        }
                    }
                    if ((chaptered || use != null) && media != GuideMedia.STILL) StopGuide(v, a, ::closeGuide)
                    if (use != null) {
                        key(v.identity, assignmentId, index, use, running) {
                            when (media) {
                                GuideMedia.NONE, GuideMedia.STILL -> Unit
                                GuideMedia.TEXT -> Text(
                                    if (position.side == 2) "本侧暂无匹配示意，请看本侧说明。"
                                    else "本项暂无匹配示意，请看原文。",
                                    color = YangXiaColors.Ink2, modifier = Modifier.testTag("guide-text-only"),
                                )
                                GuideMedia.PREVIEW -> PracticeAnchor(jump) {
                                    GuideFigure(
                                        use.scope, step.name, position.side, beforePlay = ::stopRecoveryVoice,
                                        stopKey = RecoveryReading.figureStopKey,
                                    )
                                }
                            }
                        }
                    }
                    if (chaptered && index == 0) {
                        Text(
                            if (seen && rest && !elective) "已做过的不用重做。要看余下动作，退出后点「先看动作和示意图」，按章节查看。整轮做完再确认。"
                            else if (seen) "引导从头显示，已做过的不用重做。可退出引导，按实际情况核对。"
                            else if (rest) "退出引导后回到原时段，按实际情况核对。"
                            else "这次整理随原课记录，退出引导不会改变主课记录。",
                            fontSize = 13.sp, lineHeight = 19.sp, color = YangXiaColors.Ink2,
                            modifier = Modifier.testTag("stretch-return-note"),
                        )
                    }
                    if (index == 0 && (chaptered || guidedStretch)) {
                        Text("本次拉伸注意事项", fontWeight = FontWeight.Bold, color = YangXiaColors.Ink,
                            modifier = Modifier.testTag("stretch-notes-title"))
                        StretchGuideNotes(product, sequence)
                    }
                    Text(sequence.source, style = MaterialTheme.typography.bodySmall, color = YangXiaColors.Muted)
                    if (!chaptered && use == null) StopGuide(v, a, ::closeGuide)
                }
            }
        },
        confirmButton = {
            if (!stopped && check.ready && v.state == openingState) {
                if (policy != null && !running) TextButton({ check.choose(null) }) { Text("重核陪护") }
                if (alternative) {
                    Button({ suppress = true; alternative = false }, Modifier.testTag("recovery-back")) { Text("返回本项") }
                } else if (duration != null && !finished) {
                    Button({
                        if (running) {
                            sound.pause()
                            check.choose(null)
                            running = false
                        } else if (valid && foreground && open && (!elective || stopRecoveryVoice())) running = true
                    }, enabled = valid, modifier = Modifier.testTag("stretch-timer")) {
                        Text(if (running) "暂停" else if (elapsed > 0) "继续" else if (elective) "开始计时" else "就位后开始")
                    }
                } else {
                    Button({
                        nextPosition()
                    }, enabled = valid, modifier = Modifier.testTag("stretch-next")) {
                        Text(when {
                            index == positions.lastIndex && rest -> "返回核对"
                            index == positions.lastIndex && chaptered && onFinish != null -> "我已完成整理"
                            index == positions.lastIndex && onFinish != null -> "已完成"
                            index == positions.lastIndex -> "结束"
                            position.side == 1 -> "换侧"
                            else -> "下一项"
                        })
                    }
                }
            }
        },
        dismissButton = {
            TextButton(::closeGuide, modifier = if (chaptered) Modifier.testTag("stretch-exit") else Modifier) {
                Text(when {
                    stopped -> "返回"
                    chaptered -> "退出引导"
                    else -> "提前结束"
                })
            }
        },
    )
}

@Composable
private fun StretchGuideNotes(product: String?, sequence: StretchSequence) {
    sequence.notes.forEach {
        Text(originalGuide(product, it), fontSize = 13.sp, lineHeight = 19.sp, color = YangXiaColors.Ink2)
    }
}
