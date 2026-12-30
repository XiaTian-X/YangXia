package com.yangxia.app.data

import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.network.MotionBatchClipDto
import com.yangxia.app.network.MotionsBatchResponse
import java.io.EOFException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.SerializationException
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.DeliveryEnvelopeDto
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedMotionEntity
import okio.ByteString.Companion.encodeUtf8

/** 同名图可能来自另一批课程。核对当前信封、图包声明和收到的原始图数据，缺一项只退回文字。 */
internal fun CachedMotionEntity.matchesMotion(expected: String?): Boolean =
    hash.length == 64 && hash == expected && jsonContent.encodeUtf8().sha256().hex() == hash

internal fun MotionBatchClipDto.verifiedMotion(
    id: String, requested: Map<String, Set<String>>, now: Long,
): CachedMotionEntity? {
    val wanted = requested[id] ?: return null
    val body = clip.toString()
    val actual = body.encodeUtf8().sha256().hex()
    if (actual !in wanted || (hash.isNotBlank() && hash != actual)) return null
    return CachedMotionEntity(id, actual, body, now)
}

/** 手机响应的身份与快照在外层，早期信封不重复写它们。若同时有内外两份，值必须一致。 */
internal fun CachedCourseEntity.matchesPresentation(
    profile: String, record: String, snapshot: String, course: CourseDto, envelope: DeliveryEnvelopeDto,
): Boolean = courseRecordId == record && profileId == profile && snapshot.isNotBlank() && snapshotHash == snapshot &&
    (envelope.profileId.isEmpty() || envelope.profileId == profile) &&
    (envelope.snapshotHash.isEmpty() || envelope.snapshotHash == snapshot) && envelope.course == course

/** 只有可选图包的暂时中断、普通网关故障和解码失败可退文字。鉴权、授权、升级或取消照原路径处理。 */
internal suspend fun optionalMotions(fetch: suspend () -> MotionsBatchResponse): MotionsBatchResponse? = try {
    fetch()
} catch (e: Exception) {
    currentCoroutineContext().ensureActive()
    when (e) {
        is ApiHttpException -> if (e.status in 500..599 && e.code in setOf("HTTP_${e.status}", "INTERNAL_ERROR"))
            null else throw e
        is SocketTimeoutException, is UnknownHostException, is SocketException, is EOFException,
        is SerializationException -> null
        else -> throw e
    }
}
