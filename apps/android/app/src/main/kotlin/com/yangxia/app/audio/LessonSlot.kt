package com.yangxia.app.audio

/** 主线程一次只允许一份课前朗读。即使离开界面，也要等原实例停稳才能开练。 */
internal class LessonSlot {
    private var owner: Any? = null
    private var halt: (() -> Boolean)? = null

    fun owns(reader: Any) = reader === owner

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
