package com.hob.client

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException

sealed class LoginResult {
    data class Success(val baseUrl: String, val setCookie: String) : LoginResult()
    data class WrongPassword(val baseUrl: String) : LoginResult()
    data class Unreachable(val baseUrl: String, val reason: String) : LoginResult()
    data class NotHob(val baseUrl: String, val reason: String) : LoginResult()
    data class Failed(val baseUrl: String, val reason: String) : LoginResult()
    /** 配对码换 cookie 失败：400 码不对 / 410 过期或已用过 */
    data class PairFailed(val baseUrl: String, val status: Int, val message: String) : LoginResult()
}

/**
 * 直接用 OkHttp 打 Hob 的 HTTP 接口：`POST /api/login {password}` → Set-Cookie `hob=...`，
 * `GET /api/me` 用来判断「地址对不对 / 是不是 Hob / 还登着没」。不经过 WebView，也就拿不到
 * 页面里的任何状态，纯粹为了把 Cookie 拿到手再塞进 WebView。
 */
object HobApi {
    private const val COOKIE_NAME = "hob="

    private val client = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .callTimeout(30, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .followRedirects(true)
        .build()

    private val JSON = "application/json; charset=utf-8".toMediaType()

    /**
     * 规整用户输入的地址：补协议、去掉结尾斜杠和 query/fragment。
     * 只接受 http/https；其余（含带用户名的 URL）一律当无效。
     */
    fun normalize(raw: String): String? {
        var text = raw.trim()
        if (text.isEmpty()) return null
        if (text.contains(' ') || text.contains('\n')) return null
        if (!text.contains("://")) text = "https://$text"
        val url = text.toHttpUrlOrNull() ?: return null
        if (url.scheme != "http" && url.scheme != "https") return null
        if (url.username.isNotEmpty() || url.password.isNotEmpty()) return null
        val clean = url.newBuilder().query(null).fragment(null).build()
        return clean.toString().trimEnd('/')
    }

    /**
     * 没写协议时按 https 再 http 各试一次（自建实例经常是 http://ip:端口）。
     */
    fun candidates(raw: String): List<String> {
        val text = raw.trim()
        if (text.isEmpty()) return emptyList()
        if (text.contains("://")) return listOfNotNull(normalize(text))
        return listOfNotNull(normalize("https://$text"), normalize("http://$text"))
    }

    /** 能连上、并且确实是 Hob 就返回 null；否则返回失败信息。 */
    fun probe(baseUrl: String): LoginResult? {
        return try {
            val request = Request.Builder().url("$baseUrl/api/me").get().build()
            client.newCall(request).execute().use { response ->
                val json = response.header("content-type")?.contains("json", true) == true
                when {
                    // 401 = 是 Hob，只是还没登录
                    response.code == 401 && json -> null
                    response.code == 200 && json -> null
                    response.code == 404 -> LoginResult.NotHob(baseUrl, "HTTP 404")
                    response.code in 500..599 -> LoginResult.Failed(baseUrl, "HTTP ${response.code}")
                    !json -> LoginResult.NotHob(baseUrl, "HTTP ${response.code}")
                    else -> LoginResult.Failed(baseUrl, "HTTP ${response.code}")
                }
            }
        } catch (e: Exception) {
            LoginResult.Unreachable(baseUrl, describe(e))
        }
    }

    fun login(baseUrl: String, password: String): LoginResult {
        val payload = JSONObject().put("password", password).toString()
        val request = Request.Builder()
            .url("$baseUrl/api/login")
            .post(payload.toRequestBody(JSON))
            .header("Accept", "application/json")
            .build()
        return try {
            client.newCall(request).execute().use { response ->
                when (response.code) {
                    200 -> {
                        val cookie = response.headers("Set-Cookie")
                            .firstOrNull { it.trimStart().startsWith(COOKIE_NAME) }
                        if (cookie == null) {
                            LoginResult.Failed(baseUrl, "no-cookie")
                        } else {
                            LoginResult.Success(baseUrl, cookie)
                        }
                    }
                    401 -> LoginResult.WrongPassword(baseUrl)
                    404 -> LoginResult.NotHob(baseUrl, "HTTP 404")
                    else -> LoginResult.Failed(baseUrl, "HTTP ${response.code}")
                }
            }
        } catch (e: Exception) {
            LoginResult.Unreachable(baseUrl, describe(e))
        }
    }

    /**
     * 用配对码换登录 cookie：`POST /api/pair/claim {code}`（不需要登录）。
     * 成功就是 Set-Cookie `hob=...`，和密码登录完全一样，后面走同一条注入路径。
     */
    fun claimPair(baseUrl: String, code: String): LoginResult {
        val payload = JSONObject().put("code", code).toString()
        val request = Request.Builder()
            .url("$baseUrl/api/pair/claim")
            .post(payload.toRequestBody(JSON))
            .header("Accept", "application/json")
            .build()
        return try {
            client.newCall(request).execute().use { response ->
                when (response.code) {
                    200 -> {
                        val cookie = response.headers("Set-Cookie")
                            .firstOrNull { it.trimStart().startsWith(COOKIE_NAME) }
                        if (cookie == null) LoginResult.Failed(baseUrl, "no-cookie")
                        else LoginResult.Success(baseUrl, cookie)
                    }
                    400, 410 -> {
                        val message = response.body?.string()
                            ?.let { body -> runCatching { JSONObject(body).optString("error") }.getOrNull() }
                            .orEmpty()
                        LoginResult.PairFailed(baseUrl, response.code, message)
                    }
                    404 -> LoginResult.NotHob(baseUrl, "HTTP 404")
                    else -> LoginResult.Failed(baseUrl, "HTTP ${response.code}")
                }
            }
        } catch (e: Exception) {
            LoginResult.Unreachable(baseUrl, describe(e))
        }
    }

    /** 通知服务器作废会话（服务器只清 Cookie，HMAC 本身无状态）。失败无所谓。 */
    fun logout(baseUrl: String, cookieHeader: String?) {
        try {
            val builder = Request.Builder().url("$baseUrl/api/logout").post(ByteArray(0).toRequestBody(null))
            if (!cookieHeader.isNullOrBlank()) builder.header("Cookie", cookieHeader)
            client.newCall(builder.build()).execute().use { }
        } catch (_: Exception) {
            // 本地清干净就够了
        }
    }

    private fun describe(e: Exception): String = when (e) {
        is UnknownHostException -> "DNS 解析失败"
        is ConnectException -> "连接被拒绝"
        is SocketTimeoutException -> "连接超时"
        is SSLHandshakeException -> "TLS 握手失败（证书不受信任？）"
        is SSLException -> "TLS 错误：${e.message ?: e.javaClass.simpleName}"
        is IOException -> e.message ?: "网络错误"
        else -> e.message ?: e.javaClass.simpleName
    }
}
