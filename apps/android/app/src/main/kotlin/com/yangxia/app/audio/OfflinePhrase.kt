package com.yangxia.app.audio

/** 先核齐整句。混音器允许空片段，语音不允许省略数字或呼吸词。 */
internal class OfflinePhrase(val pcm: ShortArray, val rate: Int, val gain: Float) {
    companion object {
        fun prepare(
            clips: Map<String, ShortArray>, tokens: List<String>, sampleRate: Int, bpm: Int, volumePct: Int,
        ): OfflinePhrase? {
            if (volumePct <= 0 || tokens.isEmpty() || sampleRate <= 0) return null
            val segments = tokens.map { token ->
                val segment = clips["tok:$token"] ?: return null
                if (segment.all { it == 0.toShort() }) return null
                segment
            }
            return OfflinePhrase(
                OfflineAudioMixer.crossfadeConcat(segments, sampleRate),
                OfflineAudioMixer.playbackSampleRateForBpm(sampleRate, bpm),
                volumePct.coerceAtMost(100) / 100f,
            )
        }
    }
}
