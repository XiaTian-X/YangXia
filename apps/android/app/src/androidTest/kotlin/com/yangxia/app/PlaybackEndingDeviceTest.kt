package com.yangxia.app

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.player.*
import com.yangxia.app.service.PlayedSets
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.DevicePrefs
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** 只读合成样例，走与取课相同的 QuickJS / 预计算路径，不写入课程表或开练记录。 */
@RunWith(AndroidJUnit4::class)
class PlaybackEndingDeviceTest {
    @Test fun previousPlanKeepsTheSameLastNumberBreathAndBeatAsFreshPlayback() = runBlocking {
        val inst = InstrumentationRegistry.getInstrumentation()
        assumeTrue(inst.targetContext.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(inst.targetContext)
        try {
            fun course(file: String): CourseDto {
                val raw = inst.context.assets.open("courses/$file.json").bufferedReader().use { it.readText() }
                return repo.json.decodeFromString(CourseDto.serializer(), raw)
            }
            val home = course("ok-a18-home-w1-a")
            val squat = home.allItems().first().copy(sets = 1)
            val sample = home.copy(blocks = listOf(CourseBlockDto(items = listOf(squat))))
            val examples = listOf(
                Triple(sample, "15", listOf("10_short", "5")),
                Triple(course("alternating"), "24", listOf("2", "10_short", "4")),
                Triple(course("ok-a18-home-w1-d-circuit"), null, emptyList()),
            )
            for ((lesson, count, tokens) in examples) for (whenToCount in listOf("on-rep", "on-up")) {
                val envelope = DeliveryEnvelopeDto(profileId = "ending", snapshotHash = "snapshot", course = lesson)
                val row = CachedCourseEntity("row", "ending", lesson.id, lesson.name, 1, 1, "A", false, "snapshot",
                    repo.json.encodeToString(envelope), null, "active", null, "t")
                val settings = """{"countTiming":"$whenToCount"}"""
                val plan = repo.buildPlanForCachedCourse(row, DevicePrefs(), settings).third
                val ending = plan.timeline.events.last()
                val n = count?.takeIf { whenToCount == "on-rep" }
                assertEquals(n, ending.voice)
                assertEquals(if (n == null) null else tokens, ending.voiceTokens)
                assertFalse(ending.label.contains("完成"))
                if (lesson == sample) {
                    val start = plan.timeline.events.first { it.state == "action" }.time
                    assertEquals(44.0, ending.time - start, 1e-6)
                    // 开场含非整数秒。沿用实际末拍边界，避免两种累加顺序差一个浮点单位。
                    val end = ending.time + ending.beatDur
                    assertEquals(45.0, end - start, 1e-6)
                    assertTrue(PlayedSets().finish(plan.timeline.events, start + 44.5).isEmpty())
                    assertTrue(PlayedSets().finish(plan.timeline.events, Math.nextDown(end)).isEmpty())
                    assertEquals(setOf(plan.timeline.events.lastIndex), PlayedSets().finish(plan.timeline.events, end))
                }
                val legacy = ending.copy(
                    voice = if (n == null) "全部完成" else "$n，全部完成",
                    voiceTokens = ending.voiceTokens.orEmpty() + "全部完成",
                    label = "全部完成",
                )
                // 用不同的设备音量标明实取了旧预计算，避免本机回退掩盖兼容问题。
                val old = plan.copy(effectiveSettings = plan.effectiveSettings.copy(voiceVolume = 41),
                    timeline = plan.timeline.copy(events = plan.timeline.events.dropLast(1) + legacy))
                val cached = row.copy(precomputedPlanJson = repo.json.encodeToString(old))
                val restored = repo.buildPlanForCachedCourse(cached, DevicePrefs(useServerPrecomputed = true), settings).third
                assertEquals(41, restored.effectiveSettings.voiceVolume)
                assertEquals(plan.timeline, restored.timeline)
                assertEquals(legacy.voice, old.timeline.events.last().voice)
            }
        } finally {
            repo.quickJsProvider.close()
        }
    }
}
