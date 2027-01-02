package com.yangxia.app.network

import kotlinx.serialization.Serializable

internal const val VOICE_WAV_BYTES = 4_410_062

@Serializable
internal data class VoiceManifest(
    val serverNow: Long,
    val voices: List<VoiceBinding>,
    val allowedPermissions: List<String>,
    val supportsPlan: Boolean = false,
    val allowedPairings: List<String> = emptyList(),
)

@Serializable
internal data class VoicePlanRequest(val choices: List<VoicePlanChoice>)

@Serializable
internal data class VoicePlanChoice(
    val courseRecordId: String,
    val snapshotHash: String,
    val timbre: String?,
    val shortRevision: String?,
)

@Serializable
internal data class VoiceBinding(
    val courseRecordId: String,
    val batchId: String,
    val snapshotHash: String,
    val itemIndex: Int,
    val phaseGroup: String,
    val narrationHash: String,
    val revision: String,
    val digest: String,
    val permission: String,
    val until: Long,
    val scriptId: String = "T022-r1",
    val timbre: String = "default",
    val wavBytes: Int = VOICE_WAV_BYTES,
    val requestedTimbre: String? = null,
    val shortRevision: String? = null,
    val pairingId: String? = null,
    val shortContentId: String? = null,
    val shortCompatId: String? = null,
)
