package com.yangxia.app

import android.app.Activity
import android.app.Instrumentation
import android.content.ComponentName
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.drawable.AdaptiveIconDrawable
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResult
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** 用合成回报核对扫码交接，不打开相机、申请权限或发起配对。 */
@RunWith(AndroidJUnit4::class)
class PairScanLauncherDeviceTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val sample = "a".repeat(32)

    @Before fun requireIsolatedApp() {
        assumeTrue("只在独立测试包运行", instrumentation.targetContext.packageName != "com.yangxia.app")
    }

    @Test fun installedResourcesKeepBothAdaptiveIconsAndAllowScannerRotation() {
        val app = instrumentation.targetContext
        val camera = app.packageManager.getActivityInfo(ComponentName(app, PortraitCaptureActivity::class.java), 0)
        assertFalse(camera.exported)
        assertEquals(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED, camera.screenOrientation)
        for (resource in listOf(R.mipmap.ic_launcher, R.mipmap.ic_launcher_round)) {
            val icon = app.getDrawable(resource) as AdaptiveIconDrawable
            assertTrue(icon.background != null && icon.foreground != null)
            if (android.os.Build.VERSION.SDK_INT >= 33) assertTrue(icon.monochrome != null)
        }
    }

    @Test fun scannerReturnsThroughRegistryAndCanCancelAfterRecreation() {
        val replies = LinkedBlockingQueue<String>()
        val monitor = object : Instrumentation.ActivityMonitor() {
            var launches = 0
            override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                if (intent.component?.className != PortraitCaptureActivity::class.java.name) return null
                assertFalse(intent.getBooleanExtra("SCAN_ORIENTATION_LOCKED", true))
                assertEquals("QR_CODE", intent.getStringExtra("SCAN_FORMATS"))
                assertTrue(PairScanTransfer.accepts(intent))
                if (++launches == 2) return Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null)
                val reply = PairScanTransfer.complete(intent, sample)
                assertEquals(1, reply.extras?.size())
                assertFalse(reply.hasExtra("SCAN_RESULT"))
                assertFalse(reply.hasExtra("SCAN_RESULT_BYTES"))
                return Instrumentation.ActivityResult(Activity.RESULT_OK, reply)
            }
        }
        ActivityScenario.launch(ComponentActivity::class.java).use { host ->
            instrumentation.addMonitor(monitor)
            try {
                fun launch() = host.onActivity { activity ->
                    PairScanLauncher(activity) { replies.offer(it ?: "取消") }.launch()
                }
                launch()
                assertTrue(replies.poll(5, TimeUnit.SECONDS) == sample)
                host.recreate()
                launch()
                assertEquals("取消", replies.poll(5, TimeUnit.SECONDS))
                instrumentation.waitForIdleSync()
                assertEquals(2, monitor.launches)
                assertTrue(replies.isEmpty())
            } finally {
                instrumentation.removeMonitor(monitor)
            }
        }
    }

    @Test fun handoffSurvivesRecreationButNotReplayOrLossOfProcessState() {
        ActivityScenario.launch(ComponentActivity::class.java).use { host ->
            lateinit var request: Intent
            host.onActivity {
                PairScanLauncher(it) { error("没有启动相机") }
                request = PairScanTransfer.begin().createScanIntent(it)
            }
            host.recreate()
            host.onActivity {
                assertTrue(PairScanTransfer.accepts(request))
                val reply = ActivityResult(Activity.RESULT_OK, PairScanTransfer.complete(request, sample))
                assertFalse(PairScanTransfer.accepts(request))
                assertTrue(PairScanTransfer.take(reply) == sample)
                assertEquals("", PairScanTransfer.take(reply))

                val next = PairScanTransfer.begin().createScanIntent(it)
                assertFalse(PairScanTransfer.accepts(request))
                val lost = ActivityResult(Activity.RESULT_OK, PairScanTransfer.complete(next, sample))
                PairScanTransfer.clear()
                assertEquals("", PairScanTransfer.take(lost))
            }
        }
    }
}
