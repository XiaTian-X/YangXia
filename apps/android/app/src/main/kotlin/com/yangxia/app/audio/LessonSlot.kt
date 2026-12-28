package com.yangxia.app.audio

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.referentialEqualityPolicy
import androidx.compose.runtime.setValue

/** 主线程一次只允许一份课前朗读。即使离开界面，也要等原实例停稳才能开练。 */
internal class LessonSlot {
    // 界面读取 LessonReader.active 即可订阅同一份占用状态。停止失败时仍由原实例占用。
    private var owner by mutableStateOf<Any?>(null, referentialEqualityPolicy())
    private var halt: (() -> Boolean)? = null

    fun owns(reader: Any) = reader === owner
    val occupied get() = owner != null

    fun begin(reader: Any, stop: () -> Boolean): Boolean {
        if (!stopCurrent()) return false
        owner = reader
        halt = stop
        return true
    }

    fun stopCurrent() = halt?.invoke() ?: true

    fun finished(reader: Any) {
        if (!owns(reader)) return
        halt = null
        owner = null
    }
}
