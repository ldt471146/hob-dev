package com.hob.client

import android.content.Intent
import android.os.Bundle
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.widget.doAfterTextChanged
import androidx.lifecycle.lifecycleScope
import com.google.android.material.button.MaterialButton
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

    private var busy = false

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

        val saved = prefs.serverUrl
        if (!saved.isNullOrBlank()) {
            if (urlInput.text.isNullOrBlank()) urlInput.setText(saved)
            lastServer.text = getString(R.string.pairing_saved_server, saved)
            lastServer.visibility = View.VISIBLE
        }
        updateSchemeHint()

        urlInput.doAfterTextChanged { updateSchemeHint() }
        connectButton.setOnClickListener { connect() }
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
                    // 换了服务器就把上一个站点的 cookie 清掉，别串台
                    if (prefs.serverUrl != result.baseUrl) WebCookies.clear()
                    // CookieManager 必须在主线程动。setCookie 本身是异步的，回读偶尔会慢一拍，
                    // 所以回读失败只提醒、不拦人（真没写进去时网页里还有它自己的登录页兜底）。
                    val stored = WebCookies.install(result.baseUrl, result.setCookie)
                    prefs.saveSession(result.baseUrl, result.setCookie)
                    setBusy(false)
                    if (!stored) {
                        Toast.makeText(this@PairingActivity, R.string.err_cookie_store, Toast.LENGTH_LONG).show()
                    }
                    startActivity(Intent(this@PairingActivity, MainActivity::class.java))
                    finish()
                    return@launch
                }
                if (result is LoginResult.WrongPassword) break
            }
            setBusy(false)
            showError(messageFor(last))
        }
    }

    private fun messageFor(result: LoginResult?): String = when (result) {
        null -> getString(R.string.err_url_invalid)
        is LoginResult.WrongPassword -> getString(R.string.err_bad_password)
        is LoginResult.Unreachable -> getString(R.string.err_unreachable, result.baseUrl, result.reason)
        is LoginResult.NotHob -> getString(R.string.err_not_hob, result.baseUrl, result.reason)
        is LoginResult.Failed -> if (result.reason == "no-cookie") {
            getString(R.string.err_no_cookie)
        } else {
            getString(R.string.err_login_failed, result.reason.filter { it.isDigit() }.toIntOrNull() ?: 0)
        }
        is LoginResult.Success -> ""
    }

    private fun setBusy(value: Boolean) {
        busy = value
        connectButton.isEnabled = !value
        connectButton.text = if (value) getString(R.string.pairing_connecting) else getString(R.string.pairing_connect)
        progress.visibility = if (value) View.VISIBLE else View.GONE
        if (value) status.visibility = View.GONE
    }

    private fun showError(message: String) {
        status.text = message
        status.visibility = View.VISIBLE
    }
}
