package com.yangxia.app.ui.screens

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.yangxia.app.audio.LessonReader.State
import com.yangxia.app.day.StretchPosition

/** 只取已经核过整套 rest 的当前动作，不从档案或整页提示拼出声音。 */
internal data class RecoveryLines(val explanation: String, val release: String)

/** 屏幕与点读都从原文调用一次。sideLabel 是使用说明，不参与对调。 */
internal fun recoverySideText(position: StretchPosition, text: String): String {
    if (position.side != 2 || !position.step.perSide ||
        (position.step.name != "臀肌 · 仰卧 4 字" && position.step.name != "胸椎旋转 · 穿针")) return text
    return buildString(text.length) {
        text.forEach { append(when (it) { '左' -> '右'; '右' -> '左'; else -> it }) }
    }
}

internal fun recoveryLines(position: StretchPosition): RecoveryLines? {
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
    val caution = if (step.name in setOf("髋屈肌 · 跪姿弓步", "胸椎旋转 · 穿针", "婴儿式", "猫牛式和婴儿式"))
        "跪着膝盖疼就停下，先看拉伸注意事项里的替代做法。" else ""
    val exit = if (last) {
        "两项自行切换。回来时吸气，慢慢回位。稳住后回到原时段核对。"
    } else {
        val line = step.breathing.substringAfterLast("→", "").trim()
        if (!line.startsWith("吸气，")) return null
        "$line。稳住后再操作手机。"
    }
    return RecoveryLines(label + caution + spoken(step.text) + spoken(step.breathing), exit)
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
        // 只保留点读中的请求。失败时仍可重试，不能误停课前教学或其他播放。
        var active by mutableStateOf<RecoveryReading?>(null)
            private set
    }
}

/** 按键事件先停后交接。停止失败只挡新的播放与推进，不挡退出、停练或求助。 */
internal fun stopRecoveryVoice(): Boolean = RecoveryReading.active?.stop() ?: true
