package com.yangxia.app

import android.app.Activity
import android.os.Bundle
import android.view.KeyEvent
import com.google.zxing.client.android.R as ScannerR
import com.journeyapps.barcodescanner.BarcodeResult
import com.journeyapps.barcodescanner.CaptureManager
import com.journeyapps.barcodescanner.DecoratedBarcodeView

/** 保留原类名和 ZXing 布局、权限与相机生命周期。回传时只携带本次请求的随机编号。 */
class PortraitCaptureActivity : Activity() {
    private var capture: CaptureManager? = null
    private var scanner: DecoratedBarcodeView? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!PairScanTransfer.accepts(intent)) {
            // 进程回收或已经交给上一实例处理，不能凭恢复的 Intent 重新请求相机。
            setResult(RESULT_OK, PairScanTransfer.receipt(intent))
            finish()
            return
        }
        setContentView(ScannerR.layout.zxing_capture)
        val view = findViewById<DecoratedBarcodeView>(ScannerR.id.zxing_barcode_scanner)
        scanner = view
        capture = object : CaptureManager(this, view) {
            override fun returnResult(result: BarcodeResult) {
                setResult(RESULT_OK, PairScanTransfer.complete(intent, result.text))
                closeAndFinish()
            }
        }.also {
            it.initializeFromIntent(intent, savedInstanceState)
            it.decode()
        }
    }

    override fun onResume() {
        super.onResume()
        capture?.onResume()
    }

    override fun onPause() {
        super.onPause()
        capture?.onPause()
    }

    override fun onDestroy() {
        super.onDestroy()
        capture?.onDestroy()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        capture?.onSaveInstanceState(outState)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        capture?.onRequestPermissionsResult(requestCode, permissions, grantResults)
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean =
        scanner?.onKeyDown(keyCode, event) == true || super.onKeyDown(keyCode, event)
}
