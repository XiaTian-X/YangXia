package com.yangxia.app

import com.yangxia.app.data.optionalMotions
import com.yangxia.app.data.matchesMotion
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.network.HttpApprovalRequired
import com.yangxia.app.network.MotionsBatchResponse
import java.net.SocketTimeoutException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.SerializationException
import com.yangxia.app.data.matchesPresentation
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.DeliveryEnvelopeDto
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.data.verifiedMotion
import com.yangxia.app.network.MotionBatchClipDto
import java.io.File
import kotlinx.serialization.json.*
import okio.ByteString.Companion.encodeUtf8
import org.junit.Assert.*
import org.junit.Test

class MotionCacheTest {
    // 独立取自服务端对 JSON.stringify(clip) 的摘要。不可拿本地重新编码的结果反过来当预期值。
    private val squat = "d617a19fb07a65f37a0b0b738f45f01c32decaee22b7f567e2d7c697d31b4373"
    private val raw by lazy {
        Json.parseToJsonElement(File("../../../contracts/fixtures/data/motions.json").readText())
            .jsonObject.getValue("clips").jsonObject.getValue("squat")
    }

    @Test fun sameIdDifferentContentNeverSuppliesTheOtherLesson() {
        val other = buildJsonObject { put("frames", 5) }
        val old = other.toString().encodeUtf8().sha256().hex()
        val both = mapOf("squat" to setOf(old, squat))
        val active = checkNotNull(MotionBatchClipDto(squat, raw).verifiedMotion("squat", both, 1L))
        val legacy = checkNotNull(MotionBatchClipDto(old, other).verifiedMotion("squat", both, 2L))
        assertTrue(active.matchesMotion(squat))
        assertTrue(legacy.matchesMotion(old))
        assertFalse(active.matchesMotion(old))
        assertFalse(legacy.matchesMotion(squat))
        assertFalse(active.matchesMotion(null))
        assertFalse(active.copy(jsonContent = "{}").matchesMotion(squat))
        assertNull(MotionBatchClipDto(old, raw).verifiedMotion("squat", both, 3L))
        assertNull(MotionBatchClipDto(squat, raw).verifiedMotion("other", both, 4L))
        assertNull(MotionBatchClipDto(squat, raw).verifiedMotion("squat", mapOf("squat" to setOf(old)), 4L))
    }

    @Test fun anOldServerMayOmitTheReplyHashOnlyWhenOriginalBytesMatch() {
        val need = mapOf("squat" to setOf(squat))
        assertEquals(squat, MotionBatchClipDto("", raw).verifiedMotion("squat", need, 5L)?.hash)
        assertNull(MotionBatchClipDto("", JsonNull).verifiedMotion("squat", need, 5L))
    }

    @Test fun restoredPresentationChecksTheOuterReceiptAndDoesNotRequireDuplicateFields() {
        val course = CourseDto(id = "sample")
        val env = DeliveryEnvelopeDto(course = course)
        val row = CachedCourseEntity("record", "person", course.id, "sample", 1, 1, "A", false, "snapshot",
            "", null, "active", null, "")
        fun ok(e: DeliveryEnvelopeDto) = row.matchesPresentation("person", "record", "snapshot", course, e)
        assertTrue(ok(env))
        assertTrue(ok(env.copy(profileId = "person", snapshotHash = "snapshot")))
        assertFalse(ok(env.copy(profileId = "other")))
        assertFalse(ok(env.copy(snapshotHash = "old")))
        assertFalse(ok(env.copy(course = course.copy(name = "other"))))
        assertFalse(row.matchesPresentation("person", "record", "old", course, env))
        assertFalse(row.matchesPresentation("person", "other", "snapshot", course, env))
    }

    @Test fun optionalGraphicFailurePreservesTheReceiptButNeverBypassesARefusal() = runBlocking {
        val ok = MotionsBatchResponse()
        assertSame(ok, optionalMotions { ok })
        for (error in listOf(SocketTimeoutException(), SerializationException("damaged"),
            ApiHttpException(502, "HTTP_502", ""), ApiHttpException(500, "INTERNAL_ERROR", ""))) {
            assertNull(optionalMotions { throw error })
        }
        for (error in listOf(CancellationException(), HttpApprovalRequired(),
            ApiHttpException(401, "SESSION_EXPIRED", ""), ApiHttpException(426, "UPGRADE_REQUIRED", ""),
            ApiHttpException(403, "CONSENT_WITHDRAWN", ""), ApiHttpException(503, "READINESS_UNAVAILABLE", ""))) {
            assertSame(error, runCatching { optionalMotions { throw error } }.exceptionOrNull())
        }
    }
}
