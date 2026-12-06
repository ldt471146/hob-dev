package com.hob.client

import android.net.Uri

/**
 * 配对二维码里编码的是一个 URI：
 *   hob://connect?url=<URL 编码后的服务器地址>&code=<6 位数字>
 *
 * 只认这个格式；别的二维码一律当「不是 Hob 的码」，不要拿任意 URL 去连。
 */
object PairUri {
    private const val SCHEME = "hob"
    private const val HOST = "connect"

    data class Parsed(val serverUrl: String, val code: String)

    sealed class Result {
        data class Ok(val value: Parsed) : Result()
        object NotPairCode : Result()
        object BadCode : Result()
        object BadUrl : Result()
    }

    fun parse(raw: String): Result {
        val uri = runCatching { Uri.parse(raw.trim()) }.getOrNull() ?: return Result.NotPairCode
        if (!SCHEME.equals(uri.scheme, ignoreCase = true)) return Result.NotPairCode
        if (!HOST.equals(uri.host ?: uri.authority, ignoreCase = true)) return Result.NotPairCode

        val url = uri.getQueryParameter("url")?.trim().orEmpty()
        val code = uri.getQueryParameter("code")?.trim().orEmpty()
        if (url.isEmpty()) return Result.BadUrl
        if (!isPairCode(code)) return Result.BadCode
        val normalized = HobApi.normalize(url) ?: return Result.BadUrl
        return Result.Ok(Parsed(normalized, code))
    }

    fun isPairCode(code: String): Boolean = code.length == 6 && code.all { it in '0'..'9' }
}
