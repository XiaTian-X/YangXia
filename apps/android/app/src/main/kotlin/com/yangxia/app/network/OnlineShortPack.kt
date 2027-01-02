package com.yangxia.app.network

import com.yangxia.app.data.voiceHash
import com.yangxia.app.security.validId
import java.nio.ByteBuffer
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

internal const val ONLINE_SHORT_MAX_BYTES = 16 * 1024 * 1024
private val shortDigest = Regex("[a-f0-9]{64}")

@Serializable
internal data class OnlineShortManifest(
    val serverNow: Long,
    val allowedPermissions: List<String>,
    val packs: List<OnlineShortBinding>,
    val blockedContentIds: List<String>? = null,
    val contentControl: Int? = null,
) {
    // 旧站点不提供能力和字段。已声明支持的新站必须明确给出数组，漏传不能当成无停用记录。
    init {
        require(contentControl != 1 || blockedContentIds != null)
    }
    val completeStops: Boolean get() = contentControl == 1 && blockedContentIds != null
}

@Serializable
internal data class OnlineShortBinding(
    val courseRecordId: String,
    val batchId: String,
    val snapshotHash: String,
    val permission: String,
    val until: Long,
    val seriesId: String,
    val revision: String,
    val releaseSeq: Long,
    val timbre: String,
    val contentId: String,
    val compatId: String,
    val manifestSha256: String,
    val gzipSha256: String,
    val pcmSha256: String,
    val manifestBytes: Int,
    val gzipBytes: Int,
    val sourceKind: String,
    val supersedes: String? = null,
    val default: Boolean = false,
) {
    val fileBytes: Int get() = 4 + manifestBytes + gzipBytes

    fun valid(): Boolean =
        listOf(courseRecordId, batchId, snapshotHash, permission, seriesId, revision).all(::validId) &&
            releaseSeq in 1..9_007_199_254_740_991L && until > 0 &&
            timbre in setOf("female", "male") && sourceKind in setOf("synthetic", "recorded") &&
            listOfNotNull(contentId, compatId, manifestSha256, gzipSha256, pcmSha256, supersedes).all(shortDigest::matches) &&
            manifestBytes in 1..1_048_576 && gzipBytes in 1..(ONLINE_SHORT_MAX_BYTES - 4 - manifestBytes)
}

/** 先限制整个响应和索引大小，核对线上的两段原件。实际解码及逐条内容身份另由音频层核定。 */
internal fun OnlineShortBinding.unpack(bytes: ByteArray): Pair<ByteArray, ByteArray> {
    require(valid() && bytes.size == fileBytes && ByteBuffer.wrap(bytes).int == manifestBytes)
    val index = bytes.copyOfRange(4, 4 + manifestBytes)
    val gzip = bytes.copyOfRange(4 + manifestBytes, bytes.size)
    require(voiceHash(index) == manifestSha256 && voiceHash(gzip) == gzipSha256)
    val digest = Json.parseToJsonElement(index.decodeToString(throwOnInvalidSequence = true))
        .jsonObject["pcmSha256"]?.jsonPrimitive
    require(digest?.isString == true && digest.content == pcmSha256)
    return index to gzip
}
