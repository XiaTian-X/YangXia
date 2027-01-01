package com.yangxia.app.audio

import kotlin.math.roundToInt

/** 先核齐整句。混音器允许空片段，语音不允许省略数字或呼吸词。 */
internal class OfflinePhrase(val pcm: ShortArray, val rate: Int, val gain: Float) {
    companion object {
        fun prepare(
            clips: Map<String, ShortArray>,
            tokens: List<String>,
            sampleRate: Int,
            bpm: Int,
            volumePct: Int,
            wholeText: String? = null,
        ): OfflinePhrase? {
            if (volumePct <= 0 || tokens.isEmpty() || sampleRate <= 0) return null
            val segments = tokens.map { token ->
                val segment = clips["tok:$token"] ?: return null
                if (segment.all { it == 0.toShort() }) return null
                segment
            }
            val spliced = OfflineAudioMixer.crossfadeConcat(segments, sampleRate)
            val whole = wholeText?.trim()?.takeIf { it.isNotEmpty() }?.let { clips["phrase:$it"] }
            val pcm = if (whole != null && whole.any { it != 0.toShort() } && whole.size <= spliced.size) {
                whole.copyOf()
            } else {
                spliced
            }
            return OfflinePhrase(
                pcm,
                OfflineAudioMixer.playbackSampleRateForBpm(sampleRate, bpm),
                volumePct.coerceAtMost(100) / 100f,
            )
        }

        /**
         * 两句按各自的音量放进同一条可停止的音轨。只在数字内部拼接词元，
         * 数字与组末提示之间保留真实静音，第二句从第一句起点算延迟。
         * 用实际采样率核时长，禁止变速后把第二句也跟着提前。
         */
        fun separated(
            clips: Map<String, ShortArray>, first: List<String>, second: List<String>,
            sampleRate: Int, bpm: Int, firstVolume: Int, secondVolume: Int,
            delay: Double, window: Double, firstText: String? = null,
        ): OfflinePhrase? {
            if (second.singleOrNull() != "本组完成" || delay !in 0.2..1.0 || window !in delay..2.01) return null
            val lead = prepare(clips, first, sampleRate, bpm, firstVolume, firstText) ?: return null
            val follow = prepare(clips, second, sampleRate, bpm, secondVolume) ?: return null
            val rate = lead.rate
            val offset = (rate * delay).roundToInt()
            val size = offset + follow.pcm.size
            // 核心库已核下一句间隔。组末“数字、完成”按原收尾窗口平分剩余间隔。
            if (offset <= lead.pcm.size || size >= (window * rate).roundToInt()) return null
            val pcm = ShortArray(size)
            val gain = maxOf(lead.gain, follow.gain)
            fun place(phrase: OfflinePhrase, at: Int) {
                val ratio = phrase.gain / gain
                for (index in phrase.pcm.indices) pcm[at + index] = (phrase.pcm[index] * ratio).roundToInt().toShort()
            }
            place(lead, 0)
            place(follow, offset)
            return OfflinePhrase(pcm, rate, gain)
        }
    }
}
