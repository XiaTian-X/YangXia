package com.yangxia.app.audio

private const val FALLBACK_WINDOW_MS = 150L

/** 只在原短句还没有开始时允许回退一次。播放服务主线程检查，系统语音监听可能来自别的线程。 */
internal class ShortSpeechGate {
    enum class Failure { FALLBACK, UNAVAILABLE, IGNORE }
    private var pending: String? = null
    private var since = 0L

    @Synchronized fun begin(id: String, now: Long) {
        pending = id
        since = now
    }

    @Synchronized fun clear() { pending = null }

    @Synchronized fun consumed(id: String?) {
        if (id == pending) pending = null
    }

    @Synchronized fun takeFailure(id: String, now: Long, synchronous: Boolean): Failure {
        if (id != pending) return Failure.IGNORE
        pending = null
        // 同步调用若已阻塞过久，也不能在新拍重放旧人声。只把未能入队交回原调用方复核。
        return when {
            now - since in 0L..FALLBACK_WINDOW_MS -> Failure.FALLBACK
            synchronous -> Failure.UNAVAILABLE
            else -> Failure.IGNORE
        }
    }
}

/** 由引擎在同一把锁内核对。不重用时间戳充当请求标识，同一毫秒可以切换试听。 */
internal class ShortPcmGate {
    class Request(val generation: Long, val since: Long) {
        fun verifyWrite(written: Int, total: Int, initialized: Boolean) {
            check(total > 0 && written == total && initialized)
        }
    }

    private var pending: Request? = null

    fun issue(generation: Long, since: Long) = Request(generation, since).also { pending = it }

    fun clear() { pending = null }

    fun isCurrent(request: Request, generation: Long) =
        request === pending && generation == request.generation

    fun takeFailure(request: Request, generation: Long, now: Long): Boolean {
        if (!isCurrent(request, generation)) return false
        clear()
        return now - request.since in 0L..FALLBACK_WINDOW_MS
    }
}
