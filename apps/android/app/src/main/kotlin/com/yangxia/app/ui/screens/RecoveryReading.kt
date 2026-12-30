package com.yangxia.app.ui.screens

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.yangxia.app.audio.LessonReader.State
import com.yangxia.app.day.StretchPosition
import com.yangxia.app.day.StretchStep

/** 只取已经核过整套 rest 的当前动作，不从档案或整页提示拼出声音。 */
internal data class RecoveryLines(val explanation: String, val release: String)

/** 仅在宿主已核实原表后使用。第一侧不代表右侧，只有两条原例写明了左右。 */
internal fun recoverySwapsSides(position: StretchPosition): Boolean =
    position.side == 2 && position.step.perSide &&
        position.step.name in setOf("臀肌 · 仰卧 4 字", "胸椎旋转 · 穿针")

/** 屏幕与点读都从原文调用一次。sideLabel 是使用说明，不参与对调。 */
internal fun recoverySideText(position: StretchPosition, text: String): String {
    if (!recoverySwapsSides(position)) return text
    return buildString(text.length) {
        text.forEach { append(when (it) { '左' -> '右'; '右' -> '左'; else -> it }) }
    }
}

private const val ORIGINAL_CLOSING_DIRECTIONS =
    "四足跪姿（手在肩膀正下方、膝盖在髋部正下方），先塌腰抬头、再弓背低头。唤醒脊柱。婴儿式的姿势照上一项。两项合计 4 分钟，自行换项。"

/** 只展开已核收尾的原文指代。不带入前一项查看过的替代做法或单项计时。 */
internal fun closingDirections(step: StretchStep): String {
    if (step.name != "猫牛式和婴儿式" || step.perSide || step.seconds != 240 ||
        step.text != ORIGINAL_CLOSING_DIRECTIONS) return step.text
    return step.text.replace("婴儿式的姿势照上一项。", "婴儿式。跪坐，上身趴下双臂前伸，额头触地。")
}

internal fun recoveryLines(position: StretchPosition, alternativeAvailable: Boolean = false): RecoveryLines? {
    val (step, side) = position
    val last = step.name == "猫牛式和婴儿式"
    val paired = when (step.name) {
        "股四头肌", "腘绳肌", "臀肌 · 仰卧 4 字", "髋屈肌 · 跪姿弓步",
        "小腿 · 弓步压墙", "二头 · 墙面", "胸椎旋转 · 穿针" -> true
        "背阔肌", "婴儿式", "猫牛式和婴儿式" -> false
        else -> return null
    }
    if (step.perSide != paired || (if (paired) side !in 1..2 else side != 0) ||
        step.seconds != (if (last) 240 else 30) || step.text.isBlank() || step.breathing.isBlank()) return null

    // 对调示例的左右，不调换受拉侧和支撑侧，也不把「另一侧」强制指定为左边。
    fun spoken(text: String): String {
        val line = recoverySideText(position, text)
        return line.replace("4 字", "四字").replace(" / ", "和").replace("→", "。")
            .replace("（", "，").replace("）", "，").replace("，，", "，").replace("，。", "。")
    }
    val label = when (side) {
        1 -> "第一侧。"
        2 -> "另一侧。"
        else -> ""
    }
    val caution = if (step.name in setOf("髋屈肌 · 跪姿弓步", "胸椎旋转 · 穿针", "婴儿式", "猫牛式和婴儿式")) {
        "跪着膝盖疼就停下。" + if (alternativeAvailable) "稳住后，可点本项的“查看原文的替代做法”。" else ""
    } else ""
    val exit = if (last) {
        "两项自行切换。回来时吸气，慢慢回位。稳住后回到原时段核对。"
    } else {
        val line = step.breathing.substringAfterLast("→", "").trim()
        if (!line.startsWith("吸气，")) return null
        "$line。稳住后再操作手机。"
    }
    return RecoveryLines(label + caution + spoken(closingDirections(step)) + spoken(step.breathing), exit)
}

/** 一次点击一个请求。系统引擎负责离线中文、音频焦点和超时。界面只负责取消和交接。 */
internal interface RecoveryReadout {
    fun start(text: String, volume: Int)
    fun stop(): Boolean
}

internal class RecoveryReading(private val create: ((State) -> Unit) -> RecoveryReadout) {
    var state by mutableStateOf(State.IDLE)
        private set
    private var current: RecoveryReadout? = null
    private var closed = false

    fun read(text: String, volume: Int) {
        if (closed || active != null || volume <= 0 || text.isBlank()) return
        lateinit var request: RecoveryReadout
        request = create { result ->
            if (current === request) {
                if (state == State.STOP_FAILED && (result == State.PREPARING || result == State.PLAYING))
                    return@create
                state = result
                if (result != State.PREPARING && result != State.PLAYING && result != State.STOP_FAILED)
                    clear()
            }
        }
        current = request
        active = this
        state = State.PREPARING
        // 启动引擎前通知图示暂停。即使同一帧就结束或失败，也不能丢掉停图信号。
        figureStopKey++
        request.start(text, volume)
    }

    private fun clear() {
        current = null
        if (active === this) active = null
    }

    fun stop(): Boolean {
        val request = current ?: return true
        if (!request.stop()) {
            state = State.STOP_FAILED
            return false
        }
        clear()
        state = State.IDLE
        return true
    }

    fun close() {
        closed = true
        stop()
    }

    companion object {
        // 只发停止信号，不切侧、不驱动计时。重新点播或拖动前须由 stopRecoveryVoice 确认停声。
        var figureStopKey by mutableIntStateOf(0)
            private set

        // 只保留点读中的请求。失败时仍可重试，不能误停课前教学或其他播放。
        var active by mutableStateOf<RecoveryReading?>(null)
            private set
    }
}

/** 按键事件先停后交接。停止失败只挡新的播放与推进，不挡退出、停练或求助。 */
internal fun stopRecoveryVoice(): Boolean = RecoveryReading.active?.stop() ?: true
