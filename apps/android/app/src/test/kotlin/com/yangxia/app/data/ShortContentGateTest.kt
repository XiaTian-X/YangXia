package com.yangxia.app.data

import java.io.File
import java.io.IOException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import com.yangxia.app.network.OnlineShortManifest
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ShortContentGateTest {
    @get:Rule val temp = TemporaryFolder()
    private val key = VoiceScope("p", "a".repeat(64), "b".repeat(64))
    private val other = VoiceScope("q", "e".repeat(64), "f".repeat(64))
    private val sample = "1".repeat(64)
    private val clean = "2".repeat(64)
    private fun store() = ShortStopStore(temp.root)

    @Test fun coldStartOfflineAndReLoginKeepStopsButNotThePreviousVisit() {
        val gate = store()
        assertFalse(gate.allowed(sample))
        gate.activate(key)
        assertTrue(gate.allowed(sample))
        val original = gate.scopeKey()
        gate.record(key, setOf(sample), setOf("male"), true)
        assertFalse(gate.allowed(sample))
        assertTrue(gate.allowed(clean))
        gate.activate(key)
        assertEquals(original, gate.scopeKey())
        gate.lock()
        assertNull(gate.scopeKey())
        assertFalse(gate.allowed(clean))
        gate.activate(key)
        assertNotEquals(original, gate.scopeKey())
        val cold = store()
        val login = key.copy(key = "c".repeat(64))
        cold.activate(login)
        cold.record(login, emptySet(), complete = true)
        assertFalse(cold.allowed(sample))
        assertTrue(cold.allowed(clean))
        assertEquals(setOf("male"), cold.state(login).tones)
    }

    @Test fun aLateReplyForAnotherAccountCannotStopThisOneOrReopenTheOtherOne() {
        val gate = store()
        gate.activate(key)
        val original = gate.scopeKey()
        gate.record(other, setOf(sample))
        assertTrue(gate.allowed(sample))
        gate.activate(other)
        assertFalse(gate.allowed(sample))
        assertTrue(gate.allowed(clean))
        gate.record(key, setOf(clean))
        assertTrue(gate.allowed(clean))
        gate.activate(key)
        assertNotEquals(original, gate.scopeKey())
        assertFalse(gate.allowed(clean))
        assertTrue(gate.allowed(sample))
        gate.activate(null)
        assertTrue(gate.allowed(clean))
    }

    @Test fun oldServerAndInvalidRecordsCannotRestoreUnverifiedMedia() {
        store().record(key, setOf(sample))
        temp.root.listFiles()!!.single().writeText("incomplete")
        val gate = store()
        gate.activate(key)
        assertNull(gate.scopeKey())
        assertFalse(gate.allowed(clean))
        gate.record(key, emptySet())
        assertFalse(gate.allowed(clean))
        gate.record(key, setOf("wrong"), complete = true)
        assertFalse(gate.allowed(clean))
        gate.record(key, setOf(sample), complete = true)
        assertTrue(gate.allowed(clean))
        assertFalse(gate.allowed(sample))
        assertFalse(store().state(key).allows(sample))
    }

    @Test fun onlyExplicitArraysFromANewServerMayRepairAColdUnverifiedRecord() {
        store().record(key, setOf(sample))
        temp.root.listFiles()!!.single().writeText("broken")
        val cold = store()
        cold.activate(key)
        val fields = """"serverNow":1,"allowedPermissions":[],"packs":[]"""
        fun parse(extra: String) = Json.decodeFromString(OnlineShortManifest.serializer(), "{$fields$extra}")
        for (extra in listOf(""","contentControl":1""", ""","contentControl":1,"blockedContentIds":null""")) {
            assertTrue(runCatching { parse(extra) }.isFailure)
        }
        for (extra in listOf("", ""","blockedContentIds":[]""")) {
            val older = parse(extra)
            cold.record(key, older.blockedContentIds.orEmpty().toSet(), complete = older.completeStops)
            assertFalse(cold.allowed(clean))
        }
        val full = parse(""","contentControl":1,"blockedContentIds":["$sample"]""")
        cold.record(key, full.blockedContentIds.orEmpty().toSet(), complete = full.completeStops)
        assertTrue(cold.allowed(clean))
        assertFalse(cold.allowed(sample))
        assertTrue(parse(""","contentControl":1,"blockedContentIds":[]""").completeStops)
    }

    @Test fun noRequestWithoutDurableGuardAndNetworkFailureKeepsOfflineUse() = runBlocking {
        val gate = store()
        gate.activate(key)
        val obstacle = temp.root.resolve(voiceHash(key.preference.toByteArray()) + ".json.checking")
        assertTrue(obstacle.mkdir())
        var requested = false
        assertTrue(runCatching { gate.checking(key) { requested = true } }.exceptionOrNull() is IOException)
        assertFalse(requested)
        assertTrue(obstacle.delete())
        assertTrue(runCatching { gate.checking(key) { throw IOException("断网") } }.isFailure)
        assertTrue(store().state(key).allows(clean))
    }

    @Test fun crashOrFailureBeforeStagingRequiresACompleteResponseEvenOnFirstStop() = runBlocking {
        for (existing in listOf(false, true)) {
            val folder = temp.newFolder()
            val gate = ShortStopStore(folder)
            gate.activate(key)
            if (existing) gate.record(key, setOf(sample), complete = true)
            gate.checking(key) {
                // 预先固定的标记必须覆盖进程中断和并发刷新。
                gate.checking(key) { assertTrue(ShortStopStore(folder).state(key).unknown) }
                assertTrue(ShortStopStore(folder).state(key).unknown)
                val stage = folder.resolve(voiceHash(key.preference.toByteArray()) + ".json.pending")
                assertTrue(stage.mkdir())
                assertTrue(gate.record(key, setOf(clean), complete = true).unknown)
                assertTrue(stage.delete())
            }
            val reboot = ShortStopStore(folder)
            reboot.activate(key)
            assertFalse(reboot.allowed(clean))
            assertNull(reboot.scopeKey())
            reboot.checking(key) { reboot.record(key, emptySet()) }
            assertTrue(ShortStopStore(folder).state(key).unknown)
            reboot.checking(key) { reboot.record(key, setOf(clean), complete = true) }
            val restored = ShortStopStore(folder).state(key)
            assertFalse(restored.unknown)
            assertFalse(restored.allows(clean))
            assertEquals(!existing, restored.allows(sample))
        }
    }

    @Test fun interruptedWriteAndUnwritableStopStoreDoNotGrantAccess() {
        store().record(key, setOf(sample))
        val index = temp.root.listFiles()!!.single()
        File(index.path + ".pending").writeText("unconfirmed")
        val boot = store()
        boot.activate(key)
        assertNull(boot.scopeKey())
        assertFalse(boot.allowed(sample))
        boot.record(key, setOf(sample, clean), complete = true)
        assertFalse(store().state(key).allows(clean))
        val broken = ShortStopStore(index)
        broken.activate(other)
        val stopped = broken.record(other, setOf(sample))
        assertTrue(stopped.unknown)
        assertFalse(broken.allowed(clean))
    }
}
