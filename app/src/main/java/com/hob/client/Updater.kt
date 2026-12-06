package com.hob.client

import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/** 服务端 `/api/client/latest` 返回的客户端版本描述。 */
data class ClientRelease(
    val versionCode: Int,
    val versionName: String,
    val size: Long,
    val sha256: String,
    val url: String?,
    val notes: String?,
)

sealed class CheckResult {
    data class Newer(val release: ClientRelease) : CheckResult()
    data class UpToDate(val latestVersionName: String) : CheckResult()

    /** 404：服务端还没放客户端版本 */
    object None : CheckResult()
    data class Failed(val reason: String) : CheckResult()
}

/**
 * App 内自动更新。服务端接口（另一个任务在实现）：
 *   GET {base}/api/client/latest  -> {versionCode, versionName, size, sha256, url, notes?}，404 表示没有版本
 *   GET {base}/api/client/apk     -> APK 字节，支持 Range，带 ETag
 *
 * 只做「下载 + 校验 + 交给系统安装器」，不做静默安装（那需要系统签名/特殊权限）。
 */
object Updater {
    private const val TAG = "HobUpdater"

    private val client = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .callTimeout(5, TimeUnit.MINUTES)
        .retryOnConnectionFailure(true)
        .build()

    fun check(baseUrl: String, cookie: String?): CheckResult {
        return try {
            val builder = Request.Builder()
                .url("$baseUrl/api/client/latest")
                .get()
                .header("Accept", "application/json")
            cookie?.let { builder.header("Cookie", it) }
            client.newCall(builder.build()).execute().use { response ->
                if (response.code == 404) return CheckResult.None
                if (!response.isSuccessful) return CheckResult.Failed("HTTP ${response.code}")
                val json = JSONObject(response.body?.string().orEmpty())
                val release = ClientRelease(
                    versionCode = json.optInt("versionCode", 0),
                    versionName = json.optString("versionName", ""),
                    size = json.optLong("size", 0L),
                    sha256 = json.optString("sha256", ""),
                    url = json.optString("url", "").takeIf { it.isNotBlank() },
                    notes = json.optString("notes", "").takeIf { it.isNotBlank() },
                )
                when {
                    release.versionCode <= 0 -> CheckResult.Failed("versionCode 无效")
                    release.versionCode > BuildConfig.VERSION_CODE -> CheckResult.Newer(release)
                    else -> CheckResult.UpToDate(release.versionName.ifBlank { release.versionCode.toString() })
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "check failed", e)
            CheckResult.Failed(e.message ?: e.javaClass.simpleName)
        }
    }

    /**
     * 下载到 [dir]，支持从上次的 .part 续传（服务端支持 Range 时）。
     * 下完校验 size 和 sha256，任一不符就删掉重来（抛异常）。
     */
    fun download(
        baseUrl: String,
        cookie: String?,
        release: ClientRelease,
        dir: File,
        onProgress: (written: Long, total: Long) -> Unit,
        isCancelled: () -> Boolean,
    ): File {
        dir.mkdirs()
        val target = File(dir, "hob-client-${release.versionCode}.apk")
        val part = File(dir, "hob-client-${release.versionCode}.apk.part")

        // 已经下好且校验过，直接复用
        if (target.isFile && release.size > 0 && target.length() == release.size &&
            release.sha256.isNotBlank() && sha256(target).equals(release.sha256, ignoreCase = true)
        ) {
            return target
        }

        var start = if (part.isFile) part.length() else 0L
        if (release.size > 0 && start >= release.size) start = 0L

        val builder = Request.Builder().url(resolveUrl(baseUrl, release.url)).get()
        cookie?.let { builder.header("Cookie", it) }
        if (start > 0) builder.header("Range", "bytes=$start-")

        client.newCall(builder.build()).execute().use { response ->
            if (!response.isSuccessful) throw IOException("HTTP ${response.code}")
            val body = response.body ?: throw IOException("响应没有内容")
            val append = start > 0 && response.code == 206
            val length = body.contentLength()
            val total = when {
                append && release.size > 0 -> release.size
                append -> start + length
                else -> length
            }
            var written = if (append) start else 0L
            FileOutputStream(part, append).use { output ->
                body.byteStream().use { input ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        if (isCancelled()) throw IOException("已取消")
                        val read = input.read(buffer)
                        if (read <= 0) break
                        output.write(buffer, 0, read)
                        written += read
                        onProgress(written, if (total > 0) total else release.size)
                    }
                }
            }
        }

        if (release.size > 0 && part.length() != release.size) {
            part.delete()
            throw IOException("文件大小不符（${part.length()} ≠ ${release.size}）")
        }
        if (release.sha256.isNotBlank() && !sha256(part).equals(release.sha256, ignoreCase = true)) {
            part.delete()
            throw IOException("SHA-256 校验失败")
        }
        if (target.exists()) target.delete()
        if (!part.renameTo(target)) throw IOException("无法保存安装包")
        return target
    }

    private fun resolveUrl(baseUrl: String, url: String?): String {
        val raw = url?.trim().orEmpty()
        return when {
            raw.isEmpty() -> "$baseUrl/api/client/apk"
            raw.startsWith("http://") || raw.startsWith("https://") -> raw
            raw.startsWith("/") -> baseUrl + raw
            else -> "$baseUrl/$raw"
        }
    }

    fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val read = input.read(buffer)
                if (read <= 0) break
                digest.update(buffer, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }
}
