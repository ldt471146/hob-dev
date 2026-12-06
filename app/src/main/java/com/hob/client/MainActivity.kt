package com.hob.client

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.InsetDrawable
import android.graphics.drawable.RippleDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import android.view.MenuItem
import android.view.View
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.SslErrorHandler
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.ImageButton
import android.widget.PopupMenu
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.lifecycleScope
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import org.json.JSONTokener
import java.io.File
import java.util.Locale
import java.util.UUID

private const val JS_CHUNK = 200_000

/**
 * 分享内容送进网页的胶水。思路是复用 Hob 前端自己的 PWA share_target：
 * 页面里的 service worker 收到 `POST /share-target`（multipart）后会把它存进 Cache Storage，
 * 再跳到 `/?share=<id>`，前端据此弹出「收到分享」对话框。所以这里只要在页面里组一个同样的
 * multipart 请求打过去就行，不需要碰任何界面逻辑。
 */
/**
 * 顶栏取色：网页自己维护 <meta name="theme-color">（换主题时会改），读它一次再盯着变化，
 * 报给原生侧给状态栏/顶栏上色。失败一律忽略，用系统主题色兜底。
 */
private const val CHROME_COLOR_JS = """
(function(){
  function report(){
    try{
      var m=document.querySelector('meta[name="theme-color"]');
      var c=m&&m.content?String(m.content).trim():'';
      if(c&&window.HobAndroid&&window.HobAndroid.chromeColor)window.HobAndroid.chromeColor(c);
    }catch(e){}
  }
  report();
  try{
    var m=document.querySelector('meta[name="theme-color"]');
    if(m&&window.MutationObserver){new MutationObserver(report).observe(m,{attributes:true,attributeFilter:['content']});}
  }catch(e){}
  function title(){
    try{if(window.HobAndroid&&window.HobAndroid.pageTitle)window.HobAndroid.pageTitle(document.title||'');}catch(e){}
  }
  title();
  try{
    var t=document.querySelector('title');
    if(t&&window.MutationObserver){new MutationObserver(title).observe(t,{childList:true,characterData:true,subtree:true});}
  }catch(e){}
})();
"""

private const val SHARE_JS = """
window.__hobShareAdd=function(i,c){(window.__hobShare.parts[i]=window.__hobShare.parts[i]||[]).push(c);};
window.__hobShareFinish=function(){
  var S=window.__hobShare,fd=new FormData(),ok=true;
  function report(r){try{if(window.HobAndroid)window.HobAndroid.shareResult(r);}catch(e){}}
  if(S.title)fd.append('title',S.title);
  if(S.text)fd.append('text',S.text);
  S.meta.forEach(function(m,i){
    try{
      var bin=atob((S.parts[i]||[]).join('')),arr=new Uint8Array(bin.length);
      for(var k=0;k<bin.length;k++)arr[k]=bin.charCodeAt(k);
      fd.append('files',new File([arr],m.name,{type:m.type||'application/octet-stream'}),m.name);
    }catch(e){ok=false;}
  });
  if(!ok){report('error');return;}
  fetch('/share-target',{method:'POST',body:fd,credentials:'same-origin'}).then(function(r){
    var u=(r&&r.url)||'';
    if(u.indexOf('share=')<0){report('nosw');if(S.text){location.href='/?text='+encodeURIComponent(S.text);}}
    else{report('ok');location.replace(u);}
  }).catch(function(){report('error');});
};
"""

class MainActivity : AppCompatActivity() {

    private lateinit var prefs: Prefs
    private lateinit var webView: WebView
    private lateinit var topBar: View
    private lateinit var menuButton: ImageButton
    private lateinit var pageTitle: TextView
    private lateinit var progress: ProgressBar
    private lateinit var errorView: View
    private lateinit var errorBody: TextView

    private var serverUrl = ""
    private var pageLoaded = false
    private var shareHandled = false
    private var loadFailed = false
    private var chromeColor = 0

    // 自动更新
    private var updateChecking = false
    private var updateDownloading = false
    private var updateCancelled = false
    private var settingsStatus: TextView? = null
    private var progressDialog: AlertDialog? = null
    private var progressText: TextView? = null
    private var progressBar: ProgressBar? = null

    private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingPermissionRequest: PermissionRequest? = null
    private var pendingPermissionWanted: Array<String> = emptyArray()
    private var pendingDownload: DownloadSpec? = null

    private data class DownloadSpec(
        val url: String,
        val userAgent: String?,
        val contentDisposition: String?,
        val mime: String?,
    )

    private data class ShareFile(val name: String, val mime: String, val bytes: ByteArray)

    private val filePicker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val callback = pendingFileCallback
        pendingFileCallback = null
        if (callback == null) return@registerForActivityResult
        if (result.resultCode != RESULT_OK) {
            callback.onReceiveValue(null)
            return@registerForActivityResult
        }
        val data = result.data
        val uris = ArrayList<Uri>()
        data?.clipData?.let { clip ->
            for (index in 0 until clip.itemCount) clip.getItemAt(index)?.uri?.let { uris.add(it) }
        }
        if (uris.isEmpty()) data?.data?.let { uris.add(it) }
        callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    private val permissionLauncher = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { granted ->
        val request = pendingPermissionRequest
        val wanted = pendingPermissionWanted
        pendingPermissionRequest = null
        pendingPermissionWanted = emptyArray()
        if (request == null) return@registerForActivityResult
        val ok = androidPermsFor(wanted).all {
            granted[it] == true || ContextCompat.checkSelfPermission(this, it) == PackageManager.PERMISSION_GRANTED
        }
        if (ok) {
            request.grant(wanted)
        } else {
            request.deny()
            toast(R.string.permission_denied)
        }
    }

    private val storagePermissionLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val spec = pendingDownload
        pendingDownload = null
        if (granted && spec != null) startDownload(spec) else toast(R.string.download_failed)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs.get(this)

        // 分享进来但还没配对时，先记住，等配对完再送进网页
        ShareQueue.offer(ShareReceiver.parse(intent, this))

        val savedUrl = prefs.serverUrl
        val savedCookie = prefs.cookie
        if (savedUrl.isNullOrBlank() || savedCookie.isNullOrBlank()) {
            goPairing()
            return
        }
        serverUrl = savedUrl

        setContentView(R.layout.activity_main)
        topBar = findViewById(R.id.topBar)
        menuButton = findViewById(R.id.menuButton)
        pageTitle = findViewById(R.id.pageTitle)
        progress = findViewById(R.id.progress)
        errorView = findViewById(R.id.errorView)
        errorBody = findViewById(R.id.errorBody)
        findViewById<View>(R.id.retryButton).setOnClickListener { loadHome() }
        menuButton.setOnClickListener { anchor -> showMenu(anchor) }

        // 顶部这一条先按系统深浅色上色；页面加载完再用网页自己的 theme-color 精确覆盖
        applyChromeColor(ContextCompat.getColor(this, R.color.chrome_bg))

        // 必须在 loadUrl 之前把登录 Cookie 塞进 WebView
        if (!WebCookies.install(serverUrl, savedCookie)) {
            // 塞不进去也继续加载：网页里有它自己的登录页，用户可以在里面再登一次
            Toast.makeText(this, R.string.err_cookie_store, Toast.LENGTH_LONG).show()
        }

        setupWebView()
        setupBackNavigation()
        loadHome()
        // 进主界面后异步查一次更新；失败静默，不打扰用户
        runUpdateCheck(manual = false)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val payload = ShareReceiver.parse(intent, this) ?: return
        ShareQueue.offer(payload)
        shareHandled = false
        if (pageLoaded) deliverPendingShare()
    }

    override fun onDestroy() {
        if (this::webView.isInitialized) {
            webView.stopLoading()
            webView.removeJavascriptInterface("HobAndroid")
            webView.webChromeClient = null
            webView.destroy()
        }
        super.onDestroy()
    }

    // ---- 网页外壳 -------------------------------------------------------

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        webView = findViewById(R.id.webView)
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            javaScriptCanOpenWindowsAutomatically = true
            setSupportMultipleWindows(false)
            mediaPlaybackRequiresUserGesture = false
            useWideViewPort = true
            loadWithOverviewMode = false
            allowFileAccess = false
            allowContentAccess = true
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            cacheMode = WebSettings.LOAD_DEFAULT
            setGeolocationEnabled(false)
            userAgentString = "$userAgentString HobAndroid/${BuildConfig.VERSION_NAME}"
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)
        webView.webViewClient = HobWebViewClient()
        webView.webChromeClient = HobChromeClient()
        webView.addJavascriptInterface(ShareBridge(), "HobAndroid")
        webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            onDownloadRequested(url, userAgent, contentDisposition, mimeType)
        }
    }

    private fun loadHome() {
        errorView.visibility = View.GONE
        pageLoaded = false
        loadFailed = false
        webView.loadUrl("$serverUrl/")
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) webView.goBack() else finish()
            }
        })
    }

    /** 顶部只有一枚 ⋮，菜单从这里弹出（刷新 / 系统浏览器打开 / 设置）。 */
    private fun showMenu(anchor: View) {
        val popup = PopupMenu(this, anchor)
        popup.menuInflater.inflate(R.menu.main, popup.menu)
        popup.setOnMenuItemClickListener { item -> onMenuItem(item) }
        popup.show()
    }

    private fun onMenuItem(item: MenuItem): Boolean = when (item.itemId) {
        R.id.action_reload -> {
            loadHome()
            true
        }
        R.id.action_browser -> {
            openExternal(Uri.parse("$serverUrl/"))
            true
        }
        R.id.action_settings -> {
            showSettings()
            true
        }
        else -> false
    }

    /** 站内链接留在 WebView，站外链接交给系统浏览器；坏证书一律不放行。 */
    private fun handleNavigation(uri: Uri): Boolean {
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme == "http" || scheme == "https") {
            return if (isServerHost(uri)) false else { openExternal(uri); true }
        }
        if (scheme == "about" || scheme == "javascript" || scheme == "blob" || scheme == "data" || scheme == "content") {
            return false
        }
        openExternal(uri)
        return true
    }

    private fun isServerHost(uri: Uri): Boolean {
        val server = Uri.parse(serverUrl)
        return uri.host?.equals(server.host, ignoreCase = true) == true && uri.port == server.port
    }

    private fun openExternal(uri: Uri) {
        try {
            val intent = if (uri.scheme == "intent") {
                Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME)
            } else {
                Intent(Intent.ACTION_VIEW, uri)
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            startActivity(intent)
        } catch (e: Exception) {
            toast("打不开这个链接：$uri")
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        // manifest 里声明了 uiMode，系统深浅色切换时 Activity 不会重建，这里手动重新上色
        chromeColor = 0
        applyChromeColor(ContextCompat.getColor(this, R.color.chrome_bg))
        reportChromeColor()
    }

    /**
     * 顶部这一条（状态栏 + 工具栏）统一上色：两者同色才不会看起来像两条。
     * 深色背景自动切成浅色状态栏图标，反过来同理。
     */
    private fun applyChromeColor(color: Int) {
        if (color == chromeColor) return
        chromeColor = color
        topBar.setBackgroundColor(color)
        styleMenuButton(color)
        window.statusBarColor = color
        window.navigationBarColor = color
        if (this::webView.isInitialized) webView.setBackgroundColor(color)
        val lightBackground = Color.luminance(color) > 0.5f
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = lightBackground
            isAppearanceLightNavigationBars = lightBackground
        }
    }

    /**
     * ⋮ 要看得出是个按钮：32dp 圆形浅底 + 水波纹。底色按顶栏明暗自动取（深底加白、浅底加黑），
     * 这样页面换配色时也不会糊在一起。
     */
    private fun styleMenuButton(barColor: Int) {
        val dark = Color.luminance(barColor) < 0.5f
        val fill = if (dark) Color.argb(46, 255, 255, 255) else Color.argb(28, 0, 0, 0)
        val ripple = if (dark) Color.argb(70, 255, 255, 255) else Color.argb(56, 0, 0, 0)
        val inset = (4 * resources.displayMetrics.density).toInt()
        val circle = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(fill)
        }
        menuButton.background = RippleDrawable(
            ColorStateList.valueOf(ripple),
            InsetDrawable(circle, inset),
            null,
        )
    }

    /**
     * 顶栏左边的标题：取网页的 document.title（SPA 没设标题时就是 Hob）。
     * 空标题回落到应用名，别留一条空白。
     */
    private fun updateTitle(raw: String?) {
        val text = raw?.trim().orEmpty()
        pageTitle.text = if (text.isEmpty()) getString(R.string.app_name) else text
    }

    /** evaluateJavascript 回传的是 JSON 字面量，取出里面的字符串。 */
    private fun jsonString(raw: String?): String? = try {
        if (raw == null || raw == "null") null else JSONTokener(raw).nextValue() as? String
    } catch (e: Exception) {
        null
    }

    /** 问网页当前的主题色（它自己维护 meta[name=theme-color]），让顶栏和页面颜色一致。 */
    private fun reportChromeColor() {
        webView.evaluateJavascript(CHROME_COLOR_JS, null)
    }

    private fun parseCssColor(raw: String): Int? {
        val text = raw.trim()
        if (!text.startsWith("#")) return null
        return try {
            Color.parseColor(text)
        } catch (e: IllegalArgumentException) {
            null
        }
    }

    private fun showLoadError(reason: String) {
        progress.visibility = View.GONE
        errorBody.text = getString(R.string.load_failed_body, reason)
        errorView.visibility = View.VISIBLE
    }

    private inner class HobWebViewClient : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
            handleNavigation(request.url)

        @Deprecated("Deprecated in Java")
        override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean =
            handleNavigation(Uri.parse(url))

        override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
            progress.visibility = View.VISIBLE
        }

        override fun onPageFinished(view: WebView, url: String?) {
            progress.visibility = View.GONE
            pageLoaded = true
            // 出错时 onPageFinished 照样会来，别把错误页关掉
            if (!loadFailed) errorView.visibility = View.GONE
            reportChromeColor()
            webView.evaluateJavascript("document.title") { value -> updateTitle(jsonString(value)) }
            deliverPendingShare()
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (!request.isForMainFrame) return
            loadFailed = true
            showLoadError(error.description?.toString().orEmpty())
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: android.net.http.SslError) {
            // 坏证书一律不放行：宁可报错也不让用户以为连的是自己的服务器
            handler.cancel()
            loadFailed = true
            showLoadError("TLS ${error.primaryError}")
        }
    }

    private inner class HobChromeClient : WebChromeClient() {
        override fun onShowFileChooser(
            view: WebView?,
            callback: ValueCallback<Array<Uri>>?,
            params: FileChooserParams?,
        ): Boolean {
            // 上一次没回调的必须先结束，否则页面的 file input 会一直卡住
            pendingFileCallback?.onReceiveValue(null)
            pendingFileCallback = callback
            if (callback == null || params == null) {
                pendingFileCallback = null
                return false
            }
            return try {
                val accepts = params.acceptTypes.filter { it.contains('/') && it != "*/*" }
                val multiple = params.mode == FileChooserParams.MODE_OPEN_MULTIPLE
                val intent = Intent(if (multiple) Intent.ACTION_OPEN_DOCUMENT else Intent.ACTION_GET_CONTENT)
                intent.addCategory(Intent.CATEGORY_OPENABLE)
                when {
                    accepts.isEmpty() -> intent.type = "*/*"
                    accepts.size == 1 -> intent.type = accepts[0]
                    else -> {
                        intent.type = "*/*"
                        intent.putExtra(Intent.EXTRA_MIME_TYPES, accepts.toTypedArray())
                    }
                }
                if (multiple) intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                filePicker.launch(Intent.createChooser(intent, getString(R.string.chooser_pick_file)))
                true
            } catch (e: Exception) {
                pendingFileCallback = null
                callback.onReceiveValue(null)
                false
            }
        }

        override fun onPermissionRequest(request: PermissionRequest) {
            val wanted = request.resources.filter {
                it == PermissionRequest.RESOURCE_AUDIO_CAPTURE || it == PermissionRequest.RESOURCE_VIDEO_CAPTURE
            }.toTypedArray()
            if (wanted.isEmpty()) {
                request.deny()
                return
            }
            val missing = androidPermsFor(wanted).filter {
                ContextCompat.checkSelfPermission(this@MainActivity, it) != PackageManager.PERMISSION_GRANTED
            }
            if (missing.isEmpty()) {
                request.grant(wanted)
            } else {
                pendingPermissionRequest?.deny()
                pendingPermissionRequest = request
                pendingPermissionWanted = wanted
                permissionLauncher.launch(missing.toTypedArray())
            }
        }

        override fun onReceivedTitle(view: WebView?, title: String?) {
            updateTitle(title)
        }

        override fun onGeolocationPermissionsShowPrompt(origin: String?, callback: GeolocationPermissions.Callback?) {
            callback?.invoke(origin, false, false)
        }

        override fun onProgressChanged(view: WebView?, newProgress: Int) {
            progress.visibility = if (newProgress >= 100) View.GONE else View.VISIBLE
        }
    }

    private fun androidPermsFor(resources: Array<String>): List<String> {
        val perms = ArrayList<String>()
        if (resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) perms.add(Manifest.permission.RECORD_AUDIO)
        if (resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) perms.add(Manifest.permission.CAMERA)
        return perms
    }

    // ---- 设置 / 退出 -----------------------------------------------------

    private fun showSettings() {
        val view = layoutInflater.inflate(R.layout.dialog_settings, null)
        view.findViewById<TextView>(R.id.settingsServer).text = getString(R.string.settings_server, serverUrl)
        val status = view.findViewById<TextView>(R.id.updateStatus)
        status.text = getString(R.string.update_current, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE)
        settingsStatus = status

        val dialog = MaterialAlertDialogBuilder(this)
            .setTitle(R.string.settings_title)
            .setView(view)
            .setNegativeButton(R.string.settings_close, null)
            .create()
        view.findViewById<View>(R.id.checkUpdateRow).setOnClickListener { runUpdateCheck(manual = true) }
        view.findViewById<View>(R.id.changeServerRow).setOnClickListener {
            dialog.dismiss()
            goPairing()
        }
        view.findViewById<View>(R.id.logoutRow).setOnClickListener {
            dialog.dismiss()
            confirmLogout()
        }
        dialog.setOnDismissListener { settingsStatus = null }
        dialog.show()
    }

    // ---- 自动更新 -------------------------------------------------------

    private fun runUpdateCheck(manual: Boolean) {
        if (updateChecking) return
        updateChecking = true
        if (manual) settingsStatus?.text = getString(R.string.update_checking)
        lifecycleScope.launch {
            val cookie = WebCookies.header(serverUrl)
            val result = withContext(Dispatchers.IO) { Updater.check(serverUrl, cookie) }
            updateChecking = false
            when (result) {
                is CheckResult.Newer -> {
                    settingsStatus?.text = getString(R.string.update_available, result.release.versionName)
                    promptUpdate(result.release)
                }
                is CheckResult.UpToDate -> {
                    settingsStatus?.text = getString(R.string.update_up_to_date)
                    if (manual) toast(R.string.update_up_to_date)
                }
                CheckResult.None -> {
                    settingsStatus?.text = getString(R.string.update_none)
                    if (manual) toast(R.string.update_none)
                }
                is CheckResult.Failed -> {
                    settingsStatus?.text = getString(R.string.update_failed, result.reason)
                    if (manual) toast(getString(R.string.update_failed, result.reason))
                }
            }
        }
    }

    private fun promptUpdate(release: ClientRelease) {
        if (isFinishing || isDestroyed) return
        val size = formatSize(release.size)
        val body = if (release.notes.isNullOrBlank()) {
            getString(R.string.update_dialog_body, size)
        } else {
            getString(R.string.update_dialog_body_notes, size, release.notes)
        }
        MaterialAlertDialogBuilder(this)
            .setTitle(getString(R.string.update_dialog_title, release.versionName))
            .setMessage(body)
            .setPositiveButton(R.string.update_now) { _, _ -> startUpdateDownload(release) }
            .setNegativeButton(R.string.update_later, null)
            .show()
    }

    private fun startUpdateDownload(release: ClientRelease) {
        if (updateDownloading) return
        updateDownloading = true
        updateCancelled = false

        val view = layoutInflater.inflate(R.layout.dialog_update_progress, null)
        progressText = view.findViewById(R.id.updateProgressText)
        progressBar = view.findViewById(R.id.updateProgressBar)
        progressText?.text = getString(R.string.update_downloading, 0)
        progressDialog = MaterialAlertDialogBuilder(this)
            .setTitle(R.string.update_downloading_title)
            .setView(view)
            .setNegativeButton(R.string.update_cancel) { _, _ -> updateCancelled = true }
            .setCancelable(false)
            .show()

        val dir = File(cacheDir, "update")
        lifecycleScope.launch {
            try {
                val cookie = WebCookies.header(serverUrl)
                val file = withContext(Dispatchers.IO) {
                    Updater.download(
                        baseUrl = serverUrl,
                        cookie = cookie,
                        release = release,
                        dir = dir,
                        onProgress = { written, total ->
                            runOnUiThread {
                                val percent = if (total > 0) ((written * 100) / total).toInt().coerceIn(0, 100) else 0
                                progressBar?.progress = percent
                                progressText?.text = getString(R.string.update_downloading, percent)
                            }
                        },
                        isCancelled = { updateCancelled },
                    )
                }
                dismissProgress()
                updateDownloading = false
                installApk(file)
            } catch (e: Exception) {
                dismissProgress()
                updateDownloading = false
                toast(getString(R.string.update_download_failed, e.message ?: e.javaClass.simpleName))
            }
        }
    }

    private fun dismissProgress() {
        progressDialog?.dismiss()
        progressDialog = null
        progressText = null
        progressBar = null
    }

    /** 交给系统安装器。签名必须和已装的包一致，否则系统会拒绝覆盖安装。 */
    private fun installApk(file: File) {
        // minSdk 26 就是 O，canRequestPackageInstalls() 一定能用
        if (!packageManager.canRequestPackageInstalls()) {
            MaterialAlertDialogBuilder(this)
                .setTitle(R.string.update_permission_title)
                .setMessage(R.string.update_permission_body)
                .setPositiveButton(R.string.update_permission_ok) { _, _ ->
                    try {
                        startActivity(
                            Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")),
                        )
                    } catch (e: Exception) {
                        toast(R.string.update_install_failed)
                    }
                }
                .setNegativeButton(R.string.cancel, null)
                .show()
            return
        }
        try {
            val uri = FileProvider.getUriForFile(this, "$packageName.updates", file)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(intent)
        } catch (e: Exception) {
            toast(R.string.update_install_failed)
        }
    }

    private fun formatSize(bytes: Long): String {
        if (bytes <= 0) return "—"
        val mb = bytes / (1024.0 * 1024.0)
        return if (mb >= 1) {
            String.format(Locale.US, "%.1f MB", mb)
        } else {
            String.format(Locale.US, "%.0f KB", bytes / 1024.0)
        }
    }

    private fun confirmLogout() {
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.logout_confirm_title)
            .setMessage(R.string.logout_confirm_body)
            .setPositiveButton(R.string.logout_confirm_ok) { _, _ -> logout() }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }

    private fun logout() {
        val base = serverUrl
        val cookie = WebCookies.header(base)
        WebCookies.clear()
        prefs.clearAll()
        lifecycleScope.launch {
            withContext(Dispatchers.IO) { HobApi.logout(base, cookie) }
            goPairing()
        }
    }

    private fun goPairing() {
        startActivity(Intent(this, PairingActivity::class.java))
        finish()
    }

    // ---- 分享进来 -------------------------------------------------------

    private fun deliverPendingShare() {
        if (shareHandled) return
        val payload = ShareQueue.take() ?: return
        shareHandled = true
        if (payload.uris.isEmpty()) {
            loadSharedText(payload)
        } else {
            deliverSharedFiles(payload)
        }
    }

    /** 纯文字：直接跳到 `/?text=...`，前端 loadBootstrap 时会读这几个参数并弹「收到分享」。 */
    private fun loadSharedText(payload: SharePayload) {
        val builder = Uri.parse("$serverUrl/").buildUpon()
        payload.subject?.let { builder.appendQueryParameter("title", it) }
        payload.text?.let { builder.appendQueryParameter("text", it) }
        webView.loadUrl(builder.build().toString())
    }

    private fun deliverSharedFiles(payload: SharePayload) {
        if (!serverUrl.startsWith("https://", ignoreCase = true)) {
            // 明文 http 不是安全上下文，浏览器不启用 service worker，文件没法自动带入
            toast(R.string.share_http_no_files)
            if (payload.text != null) loadSharedText(payload)
            return
        }
        lifecycleScope.launch {
            val files = withContext(Dispatchers.IO) { payload.uris.mapNotNull { readShareFile(it) } }
            if (files.isEmpty()) {
                toast(R.string.share_failed)
                return@launch
            }
            val total = files.sumOf { it.bytes.size.toLong() }
            if (total > ShareReceiver.MAX_SHARE_BYTES) {
                toast(R.string.share_too_big)
                return@launch
            }
            injectShare(payload, files)
        }
    }

    private fun readShareFile(uri: Uri): ShareFile? = try {
        val resolver = contentResolver
        val mime = resolver.getType(uri) ?: "application/octet-stream"
        val name = queryDisplayName(uri) ?: uri.lastPathSegment ?: "shared-${UUID.randomUUID()}"
        val bytes = resolver.openInputStream(uri)?.use { it.readBytes() }
        if (bytes == null || bytes.size.toLong() > ShareReceiver.MAX_SHARE_BYTES) {
            null
        } else {
            ShareFile(name, mime, bytes)
        }
    } catch (e: Exception) {
        null
    }

    private fun queryDisplayName(uri: Uri): String? = try {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getString(0) else null
        }
    } catch (e: Exception) {
        null
    }

    private fun injectShare(payload: SharePayload, files: List<ShareFile>) {
        val meta = files.joinToString(",") {
            "{\"name\":${JSONObject.quote(it.name)},\"type\":${JSONObject.quote(it.mime)}}"
        }
        val setup = "window.__hobShare={meta:[$meta],parts:{},text:${JSONObject.quote(payload.text ?: "")}," +
            "title:${JSONObject.quote(payload.subject ?: "")}};" + SHARE_JS
        webView.evaluateJavascript(setup, null)

        // 二进制用 base64 分片送进页面，避免一次 evaluateJavascript 传太大的字符串
        val chunks = ArrayList<Pair<Int, String>>()
        files.forEachIndexed { index, file ->
            val encoded = Base64.encodeToString(file.bytes, Base64.NO_WRAP)
            var offset = 0
            while (offset < encoded.length) {
                val end = minOf(offset + JS_CHUNK, encoded.length)
                chunks.add(index to encoded.substring(offset, end))
                offset = end
            }
        }
        pushChunk(chunks, 0)
    }

    private fun pushChunk(chunks: List<Pair<Int, String>>, position: Int) {
        if (position >= chunks.size) {
            webView.evaluateJavascript("window.__hobShareFinish()", null)
            return
        }
        val (index, chunk) = chunks[position]
        webView.evaluateJavascript("window.__hobShareAdd($index,${JSONObject.quote(chunk)})") {
            pushChunk(chunks, position + 1)
        }
    }

    private inner class ShareBridge {
        /** 网页上报当前主题色（#rrggbb），用来给状态栏和顶栏上色。 */
        @JavascriptInterface
        fun chromeColor(color: String) {
            val parsed = parseCssColor(color) ?: return
            runOnUiThread { applyChromeColor(parsed) }
        }

        /** 网页换了 document.title（SPA 内部跳转）时同步到顶栏。 */
        @JavascriptInterface
        fun pageTitle(title: String) {
            runOnUiThread { updateTitle(title) }
        }

        @JavascriptInterface
        fun shareResult(result: String) {
            runOnUiThread {
                when (result) {
                    "ok" -> toast(R.string.share_delivered)
                    "nosw" -> toast(R.string.share_http_no_files)
                    else -> toast(R.string.share_failed)
                }
            }
        }
    }

    // ---- 下载附件 -------------------------------------------------------

    private fun onDownloadRequested(url: String, userAgent: String?, contentDisposition: String?, mimeType: String?) {
        if (!url.startsWith("http://", true) && !url.startsWith("https://", true)) {
            toast(R.string.download_blob_unsupported)
            return
        }
        val spec = DownloadSpec(url, userAgent, contentDisposition, mimeType)
        val needsStorage = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED
        if (needsStorage) {
            pendingDownload = spec
            storagePermissionLauncher.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE)
            return
        }
        startDownload(spec)
    }

    private fun startDownload(spec: DownloadSpec) {
        try {
            val name = URLUtil.guessFileName(spec.url, spec.contentDisposition, spec.mime)
            val request = DownloadManager.Request(Uri.parse(spec.url))
                .setTitle(name)
                .setMimeType(spec.mime ?: "application/octet-stream")
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            spec.userAgent?.let { request.addRequestHeader("User-Agent", it) }
            // 附件接口要登录态，DownloadManager 不带 WebView 的 cookie，只能手动加
            WebCookies.header(serverUrl)?.let { request.addRequestHeader("Cookie", it) }
            val manager = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
            manager.enqueue(request)
            toast(getString(R.string.download_started, name))
        } catch (e: Exception) {
            toast(R.string.download_failed)
        }
    }

    // ---- 小工具 ---------------------------------------------------------

    private fun toast(res: Int) = Toast.makeText(this, res, Toast.LENGTH_SHORT).show()

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_SHORT).show()
}
