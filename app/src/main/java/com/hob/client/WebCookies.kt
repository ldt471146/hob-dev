package com.hob.client

import android.webkit.CookieManager

/**
 * 把 OkHttp 拿到的 `Set-Cookie` 塞进系统 WebView 的 CookieManager。
 *
 * 要点：
 * - 必须按「目标服务器的地址」setCookie，CookieManager 会自己算出 host/path 归属；
 *   cookie 本身没有 Domain 属性，就是 host-only cookie，所以不能拿别的域名去 set。
 * - 服务端下发的 Max-Age 是 30 天，这里显式再给一次（30 天），避免某些实现丢掉 Max-Age 变成会话 cookie。
 * - 所有调用都必须在有 Looper 的线程（主线程）上做。
 */
object WebCookies {
    private const val NAME = "hob="
    private const val MAX_AGE = 30L * 24 * 3600

    /** 从 Set-Cookie 里取 `hob=...` 这一段，取不到返回 null。 */
    fun valueOf(setCookieHeader: String): String? {
        val pair = setCookieHeader.substringBefore(';').trim()
        return if (pair.startsWith(NAME) && pair.length > NAME.length) pair else null
    }

    /** 主线程调用。返回 false 表示系统 WebView 没接受这个 cookie。 */
    fun install(baseUrl: String, setCookieHeader: String): Boolean {
        val pair = valueOf(setCookieHeader) ?: return false
        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setCookie("$baseUrl/", "$pair; path=/; max-age=$MAX_AGE")
        cm.flush()
        return hasSession(baseUrl)
    }

    fun hasSession(baseUrl: String): Boolean =
        CookieManager.getInstance().getCookie("$baseUrl/")?.contains(NAME) == true

    /** 主线程调用。给下载之类的原生请求带上登录态。 */
    fun header(baseUrl: String): String? = CookieManager.getInstance().getCookie("$baseUrl/")

    fun clear() {
        val cm = CookieManager.getInstance()
        cm.removeAllCookies(null)
        cm.flush()
    }
}
