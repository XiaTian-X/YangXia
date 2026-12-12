package com.yangxia.app

import android.app.Activity
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResult
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.journeyapps.barcodescanner.ScanOptions
import java.util.UUID

/** 每个宿主实例注册一次。重建时沿用同一个键，在连接页重新显示前也能把结果交给 ViewModel。 */
internal class PairScanLauncher(private val activity: ComponentActivity, result: (String?) -> Unit) {
    private lateinit var launcher: ActivityResultLauncher<Intent>

    init {
        activity.lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onCreate(owner: LifecycleOwner) {
                launcher = activity.activityResultRegistry.register(
                    "yangxia.pair.scan", ActivityResultContracts.StartActivityForResult(),
                ) { result(PairScanTransfer.take(it)) }
            }

            override fun onDestroy(owner: LifecycleOwner) {
                launcher.unregister()
                if (activity.isFinishing) PairScanTransfer.clear()
            }
        })
    }

    fun launch() {
        try {
            launcher.launch(PairScanTransfer.begin().createScanIntent(activity))
        } catch (e: RuntimeException) {
            PairScanTransfer.clear()
            throw e
        }
    }
}

/**
 * 两个 Activity 同进程、主线程、一次仅一项。ZXing 默认结果携带码和原始字节，
 * 可能被 ActivityResultRegistry 保存。这里只传编号，原文取一次即清掉。
 */
internal object PairScanTransfer {
    private const val ID = "com.yangxia.app.PAIR_SCAN_ID"
    private const val HANDOFF_MS = 30_000L
    private val main = Handler(Looper.getMainLooper())
    private val expire = Runnable { clear() }
    private var id: String? = null
    private var text: String? = null
    private var deadline = 0L

    fun begin(): ScanOptions {
        clear()
        val key = UUID.randomUUID().toString()
        id = key
        return ScanOptions()
            .setCaptureActivity(PortraitCaptureActivity::class.java)
            .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            .setPrompt("请对准网页端 5 分钟配对二维码")
            .setOrientationLocked(false)
            .addExtra(ID, key)
    }

    fun accepts(request: Intent) = id != null && request.getStringExtra(ID) == id && text == null

    fun receipt(request: Intent): Intent = Intent().putExtra(ID, request.getStringExtra(ID))

    fun complete(request: Intent, raw: String): Intent {
        if (accepts(request)) {
            text = raw
            // 只限制解码后交接原文的时间。二维码本身是否仍有效由服务端判断。
            deadline = SystemClock.elapsedRealtime() + HANDOFF_MS
            main.postDelayed(expire, HANDOFF_MS)
        }
        return receipt(request)
    }

    /** null 表示取消，空串表示过期、进程丢失或结果与请求不匹配。 */
    fun take(reply: ActivityResult): String? {
        val value = when {
            id == null -> ""
            reply.resultCode == Activity.RESULT_CANCELED -> null
            reply.resultCode == Activity.RESULT_OK && reply.data?.getStringExtra(ID) == id &&
                SystemClock.elapsedRealtime() < deadline -> text.orEmpty()
            else -> ""
        }
        clear()
        return value
    }

    fun clear() {
        main.removeCallbacks(expire)
        id = null
        text = null
        deadline = 0
    }
}
