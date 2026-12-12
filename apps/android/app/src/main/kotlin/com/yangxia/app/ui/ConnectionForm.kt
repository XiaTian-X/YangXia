package com.yangxia.app.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.yangxia.app.network.serverBase
import com.yangxia.app.ui.screens.parsePairScan

/** 一次页面访问内的输入。随 ViewModel 跨旋转，不放进保存状态或日志。 */
internal class ConnectionForm {
    var address by mutableStateOf("")
        private set
    var pairing by mutableStateOf(true)
        private set
    var code by mutableStateOf("")
        private set
    var problem by mutableStateOf("")
        private set

    // 扫码页只能有一个在途。离开页面后仍等旧回报，但不得把它交给下一次访问。
    var scanning by mutableStateOf(false)
        private set
    private var acceptResult = false
    // 空地址时可以先扫纯码或粘贴，再逐字输入地址。经核对或已带目标的码不能换址。
    private var codeNeedsAddress = false

    fun reset(initial: String = "") {
        acceptResult = false
        address = serverBase(initial).orEmpty()
        pairing = true
        codeNeedsAddress = false
        code = ""
        problem = ""
    }

    fun editAddress(value: String) {
        if (value == address) return
        address = value
        acceptResult = false
        problem = ""
        if (!codeNeedsAddress) code = ""
    }

    fun editCode(value: String) {
        acceptResult = false
        code = value
        codeNeedsAddress = value.isNotEmpty() && serverBase(address) == null
        problem = ""
    }

    fun bindCodeToAddress() { codeNeedsAddress = false }

    fun selectMode(pair: Boolean) {
        if (pairing == pair) return
        pairing = pair
        editCode("")
    }

    fun interrupted() {
        editCode("")
        problem = "扫码已中断，请重新扫描。"
    }

    fun begin(): Boolean {
        if (!pairing || scanning) return false
        editCode("")
        scanning = true
        acceptResult = true
        return true
    }

    /** 仅带合法地址的完整二维码可以请求自动绑定；纯码仍须本人核对地址。 */
    fun finish(raw: String?, active: Boolean): String? {
        val valid = scanning && acceptResult && active && pairing
        scanning = false
        acceptResult = false
        if (!valid || raw == null) return null
        val scan = parsePairScan(raw)
        val base = scan?.first?.let(::serverBase)
        if (scan == null || (scan.first != null && base == null)) {
            problem = "二维码无效或扫码已中断，请重新扫描或粘贴配对码。"
            return null
        }
        if (base != null) address = base
        editCode(scan.second)
        return base
    }
}

/** base 为空只表示清除已记住的明文许可。对象身份用于拒绝上一次弹窗的迟到操作。 */
internal class HttpReview(val base: String?, val screen: AppScreen, val visit: Long) {
    var saving by mutableStateOf(false)
    var failed by mutableStateOf(false)
}
