package com.hob.client

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import android.text.InputType
import androidx.appcompat.app.AppCompatActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.widget.doAfterTextChanged
import androidx.lifecycle.lifecycleScope
import com.google.android.material.button.MaterialButton
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.textfield.TextInputLayout
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import com.google.android.material.textfield.TextInputEditText
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * 配对页：填地址 + 密码 → 原生 OkHttp 登录 → Cookie 写进 WebView → 进主界面。
 * 地址不写死，也不提供任何默认服务器。
 */
class PairingActivity : AppCompatActivity() {

    private lateinit var prefs: Prefs
    private lateinit var urlInput: TextInputEditText
    private lateinit var passwordInput: TextInputEditText
    private lateinit var connectButton: MaterialButton
    private lateinit var progress: ProgressBar
    private lateinit var status: TextView
    private lateinit var httpWarning: TextView
    private lateinit var lastServer: TextView
    private lateinit var scanButton: MaterialButton
    private lateinit var codeButton: MaterialButton

    private var busy = false
    private var pendingScan = false

    private val scanner = registerForActivityResult(ScanContract()) { result ->
        val contents = result.contents
        if (contents.isNullOrBlank()) return@registerForActivityResult
        handleScanned(contents)
    }

    private val cameraPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            launchScanner()
        } else {
            pendingScan = false
            showError(getString(R.string.scan_need_camera))
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_pairing)
        prefs = Prefs.get(this)

        urlInput = findViewById(R.id.urlInput)
        passwordInput = findViewById(R.id.passwordInput)
        connectButton = findViewById(R.id.connectButton)
        progress = findViewById(R.id.progress)
        status = findViewById(R.id.status)
        httpWarning = findViewById(R.id.httpWarning)
        lastServer = findViewById(R.id.lastServer)
        scanButton = findViewById(R.id.scanButton)
        codeButton = findViewById(R.id.codeButton)

        val saved = prefs.serverUrl
        if (!saved.isNullOrBlank()) {
            if (urlInput.text.isNullOrBlank()) urlInput.setText(saved)
            lastServer.text = getString(R.string.pairing_saved_server, saved)
            lastServer.visibility = View.VISIBLE
        }
        updateSchemeHint()

        urlInput.doAfterTextChanged { updateSchemeHint() }
        connectButton.setOnClickListener { connect() }
        scanButton.setOnClickListener { startScan() }
        codeButton.setOnClickListener { askPairCode() }
        passwordInput.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                connect()
                true
            } else {
                false
            }
        }

        if (!prefs.encrypted) {
            Toast.makeText(this, R.string.err_storage_plain, Toast.LENGTH_LONG).show()
        }
    }

    private fun updateSchemeHint() {
        val text = urlInput.text?.toString()?.trim().orEmpty()
        httpWarning.visibility = if (text.startsWith("http://", ignoreCase = true)) View.VISIBLE else View.GONE
    }

    private fun connect() {
        if (busy) return
        val raw = urlInput.text?.toString()?.trim().orEmpty()
        val password = passwordInput.text?.toString().orEmpty()

        if (raw.isEmpty()) return showError(getString(R.string.err_url_empty))
        if (password.isEmpty()) return showError(getString(R.string.err_password_empty))
        val candidates = HobApi.candidates(raw)
        if (candidates.isEmpty()) return showError(getString(R.string.err_url_invalid))

        setBusy(true)
        lifecycleScope.launch {
            var last: LoginResult? = null
            for (candidate in candidates) {
                val probe = withContext(Dispatchers.IO) { HobApi.probe(candidate) }
                if (probe != null) {
                    last = probe
                    continue
                }
                val result = withContext(Dispatchers.IO) { HobApi.login(candidate, password) }
                last = result
                if (result is LoginResult.Success) {
                    enterMain(result)
                    return@launch
                }
                if (result is LoginResult.WrongPassword) break
            }
            setBusy(false)
            showError(messageFor(last))
        }
    }

    /** 登录和配对码换 cookie 成功后走同一条路：存地址 + 注入 cookie + 进主界面。 */
    private fun enterMain(result: LoginResult.Success) {
        // 换了服务器就把上一个站点的 cookie 清掉，别串台
        if (prefs.serverUrl != result.baseUrl) WebCookies.clear()
        // CookieManager 必须在主线程动。setCookie 本身是异步的，回读偶尔会慢一拍，
        // 所以回读失败只提醒、不拦人（真没写进去时网页里还有它自己的登录页兜底）。
        val stored = WebCookies.install(result.baseUrl, result.setCookie)
        prefs.saveSession(result.baseUrl, result.setCookie)
        setBusy(false)
        if (!stored) {
            Toast.makeText(this, R.string.err_cookie_store, Toast.LENGTH_LONG).show()
        }
        startActivity(Intent(this, MainActivity::class.java))
        finish()
    }

    // ---- 扫码配对 -------------------------------------------------------

    private fun startScan() {
        if (busy) return
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        if (granted) {
            launchScanner()
        } else {
            pendingScan = true
            cameraPermission.launch(Manifest.permission.CAMERA)
        }
    }

    private fun launchScanner() {
        pendingScan = false
        try {
            scanner.launch(
                ScanOptions()
                    .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                    .setPrompt(getString(R.string.scan_prompt))
                    .setBeepEnabled(false)
                    .setOrientationLocked(false)
                    .setBarcodeImageEnabled(false),
            )
        } catch (e: Exception) {
            showError(e.message ?: getString(R.string.scan_not_pair_code))
        }
    }

    private fun handleScanned(raw: String) {
        when (val parsed = PairUri.parse(raw)) {
            is PairUri.Result.Ok -> {
                urlInput.setText(parsed.value.serverUrl)
                updateSchemeHint()
                claim(parsed.value.serverUrl, parsed.value.code)
            }
            PairUri.Result.NotPairCode -> showError(getString(R.string.scan_not_pair_code))
            PairUri.Result.BadCode -> showError(getString(R.string.scan_bad_code))
            PairUri.Result.BadUrl -> showError(getString(R.string.err_url_invalid))
        }
    }

    /** 手动输入：地址用上面那个输入框，这里只问 6 位配对码。 */
    private fun askPairCode() {
        if (busy) return
        val raw = urlInput.text?.toString()?.trim().orEmpty()
        if (raw.isEmpty()) return showError(getString(R.string.err_url_empty))
        val candidates = HobApi.candidates(raw)
        if (candidates.isEmpty()) return showError(getString(R.string.err_url_invalid))

        val input = TextInputEditText(this).apply {
            inputType = InputType.TYPE_CLASS_NUMBER
            hint = getString(R.string.pair_code_hint)
            filters = arrayOf(android.text.InputFilter.LengthFilter(6))
        }
        val wrapper = TextInputLayout(this).apply {
            hint = getString(R.string.pair_code_title)
            setPadding(48, 24, 48, 0)
            addView(input)
        }
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.pair_code_title)
            .setView(wrapper)
            .setPositiveButton(R.string.pair_code_ok) { _, _ ->
                val code = input.text?.toString()?.trim().orEmpty()
                if (!PairUri.isPairCode(code)) {
                    showError(getString(R.string.pair_code_empty))
                } else {
                    claim(candidates.first(), code)
                }
            }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }

    private fun claim(baseUrl: String, code: String) {
        if (busy) return
        setBusy(true, R.string.pair_checking)
        lifecycleScope.launch {
            val probe = withContext(Dispatchers.IO) { HobApi.probe(baseUrl) }
            if (probe != null) {
                setBusy(false)
                showError(messageFor(probe))
                return@launch
            }
            val result = withContext(Dispatchers.IO) { HobApi.claimPair(baseUrl, code) }
            if (result is LoginResult.Success) {
                enterMain(result)
            } else {
                setBusy(false)
                showError(messageFor(result))
            }
        }
    }

    private fun messageFor(result: LoginResult?): String = when (result) {
        null -> getString(R.string.err_url_invalid)
        is LoginResult.WrongPassword -> getString(R.string.err_bad_password)
        is LoginResult.PairFailed -> when {
            result.message.isNotBlank() -> result.message
            result.status == 410 -> getString(R.string.err_pair_expired)
            else -> getString(R.string.err_pair_invalid)
        }
        is LoginResult.Unreachable -> getString(R.string.err_unreachable, result.baseUrl, result.reason)
        is LoginResult.NotHob -> getString(R.string.err_not_hob, result.baseUrl, result.reason)
        is LoginResult.Failed -> if (result.reason == "no-cookie") {
            getString(R.string.err_cookie_store)
        } else {
            getString(R.string.err_login_failed, result.reason.filter { it.isDigit() }.toIntOrNull() ?: 0)
        }
        is LoginResult.Success -> ""
    }

    private fun setBusy(value: Boolean, label: Int = R.string.pairing_connecting) {
        busy = value
        connectButton.isEnabled = !value
        scanButton.isEnabled = !value
        codeButton.isEnabled = !value
        connectButton.text = if (value) getString(label) else getString(R.string.pairing_connect)
        progress.visibility = if (value) View.VISIBLE else View.GONE
        if (value) status.visibility = View.GONE
    }

    private fun showError(message: String) {
        status.text = message
        status.visibility = View.VISIBLE
    }
}
