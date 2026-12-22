package app.panda.mobile

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Dialog
import android.graphics.Color
import android.net.Uri
import android.view.Gravity
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import app.panda.tv.model.Json
import app.panda.tv.tvbox.CloudDriveProvider
import app.panda.tv.tvbox.CloudDriveScopes

/** The official login page stays native; only the saved account status reaches the renderer. */
@SuppressLint("SetJavaScriptEnabled")
internal class CloudDriveLoginDialog(
    private val activity: Activity,
    private val provider: CloudDriveProvider,
    private val save: (String) -> Unit,
) : Dialog(activity) {
    private val loginUrl = when (provider) {
        CloudDriveProvider.QUARK -> "https://pan.quark.cn/"
        CloudDriveProvider.UC -> "https://drive.uc.cn/"
        CloudDriveProvider.ALIPAN -> "https://www.alipan.com/drive/"
        CloudDriveProvider.BAIDU -> "https://pan.baidu.com/"
        CloudDriveProvider.PAN115 -> "https://passport.115.com/?ac=browser_login&ct=login&style=2"
        else -> error("此网盘请使用凭证登录")
    }
    private val domains = when (provider) {
        CloudDriveProvider.QUARK -> listOf("quark.cn")
        CloudDriveProvider.UC -> listOf("uc.cn")
        CloudDriveProvider.ALIPAN -> listOf("alipan.com", "aliyundrive.com", "aliyun.com", "taobao.com")
        CloudDriveProvider.BAIDU -> listOf("baidu.com")
        CloudDriveProvider.PAN115 -> listOf("115.com")
        else -> emptyList()
    }
    private val status = TextView(activity).apply {
        text = "请在网盘官网登录"
        setTextColor(Color.DKGRAY)
        setPadding(20, 8, 20, 8)
    }
    private val done = Button(activity).apply { text = "完成登录" }
    private var saving = false
    private val browser = WebView(activity).apply {
        setBackgroundColor(Color.WHITE)
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        // Drive sites use their desktop pages for browser login, rather than app downloads.
        settings.userAgentString = if (provider != CloudDriveProvider.BAIDU)
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36"
        else "Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Mobile Safari/537.36"
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.builtInZoomControls = true
        settings.displayZoomControls = false
        CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
        webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean =
                request?.isForMainFrame == true && !allowed(request.url)
            @Deprecated("Deprecated in Java")
            override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean = url == null || !allowed(Uri.parse(url))
        }
    }

    init {
        val column = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(Color.WHITE) }
        val header = LinearLayout(activity).apply { gravity = Gravity.CENTER_VERTICAL }
        header.addView(Button(activity).apply { text = "取消"; setOnClickListener { if (!saving) dismiss() } })
        header.addView(TextView(activity).apply { text = provider.displayName; setTextColor(Color.BLACK); textSize = 18f },
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        header.addView(done)
        column.addView(header)
        column.addView(status)
        column.addView(browser, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        setContentView(column)
        setOnDismissListener { browser.stopLoading(); browser.destroy() }
        done.setOnClickListener { finishLogin() }
    }

    override fun show() {
        super.show()
        window?.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        browser.loadUrl(loginUrl)
    }

    private fun allowed(uri: Uri): Boolean {
        val host = uri.host?.lowercase() ?: return false
        return uri.scheme == "https" && domains.any { host == it || host.endsWith(".$it") }
    }

    private fun finishLogin() {
        if (saving) return
        if (provider == CloudDriveProvider.ALIPAN) {
            val url = browser.url?.let(Uri::parse)
            if (url == null || !allowed(url) || url.host?.endsWith("alipan.com") != true && url.host?.endsWith("aliyundrive.com") != true) {
                status.text = "登录后请打开阿里云盘文件页"; return
            }
            browser.evaluateJavascript("(function(){try{var raw=localStorage.getItem('token');var token=raw?JSON.parse(raw):{};return token.refresh_token||'';}catch(e){return '';}})()") { value ->
                val token = runCatching { Json.parse(value) as? String }.getOrNull().orEmpty()
                saveCredential(token)
            }
        } else {
            val urls = (listOfNotNull(browser.url?.takeIf { allowed(Uri.parse(it)) }) + loginUrl +
                if (provider == CloudDriveProvider.PAN115) listOf("https://115.com/") else emptyList()).distinct()
            val cookies = CookieManager.getInstance()
            saveCredential(urls.asSequence().map { cookies.getCookie(it).orEmpty() }
                .firstOrNull { CloudDriveScopes.validCredential(provider, it) }.orEmpty())
        }
    }

    private fun saveCredential(credential: String) {
        if (!CloudDriveScopes.validCredential(provider, credential)) {
            status.text = "请先完成登录"; return
        }
        saving = true; done.isEnabled = false; setCancelable(false)
        status.text = "正在验证登录信息"
        Thread({
            val result = runCatching { save(credential) }
            activity.runOnUiThread {
                if (!isShowing || activity.isFinishing || activity.isDestroyed) return@runOnUiThread
                saving = false; done.isEnabled = true; setCancelable(true)
                result.fold(onSuccess = { dismiss() }, onFailure = { status.text = "登录失败" })
            }
        }, "panda-cloud-login").apply { isDaemon = true; start() }
    }
}
