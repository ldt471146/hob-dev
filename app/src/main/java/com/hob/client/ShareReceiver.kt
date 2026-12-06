package com.hob.client

import android.content.Context
import android.content.Intent
import android.net.Uri

data class SharePayload(
    val text: String?,
    val subject: String?,
    val uris: List<Uri>,
)

/**
 * 别的 App 分享过来的内容。这里只负责「收下 + 记住」，等主界面的页面加载完再交给它。
 *
 * 之所以要一个队列：应用没配对时分享会先打到 MainActivity，MainActivity 会把用户送去配对页，
 * 配完回来还要能把刚才分享的东西送进去。
 */
object ShareQueue {
    private var payload: SharePayload? = null

    @Synchronized
    fun offer(value: SharePayload?) {
        if (value != null) payload = value
    }

    @Synchronized
    fun take(): SharePayload? {
        val current = payload
        payload = null
        return current
    }
}

object ShareReceiver {
    const val MAX_SHARE_BYTES = 16L * 1024 * 1024

    fun parse(intent: Intent?, context: Context): SharePayload? {
        if (intent == null) return null
        val action = intent.action ?: return null
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return null

        val text = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim()?.takeIf { it.isNotEmpty() }
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim()?.takeIf { it.isNotEmpty() }

        val uris = ArrayList<Uri>()
        if (action == Intent.ACTION_SEND_MULTIPLE) {
            @Suppress("DEPRECATION")
            intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)?.let { uris.addAll(it) }
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)?.let { uris.add(it) }
        }
        intent.clipData?.let { clip ->
            for (index in 0 until clip.itemCount) {
                clip.getItemAt(index)?.uri?.let { uris.add(it) }
            }
        }

        // 只留能直接读的：content:// 来自分享方给的一次性授权，file:// 是本机文件
        val readable = uris.filter { it.scheme == "content" || it.scheme == "file" }
            .distinct()
            .filter { canRead(context, it) }

        if (text == null && subject == null && readable.isEmpty()) return null
        return SharePayload(text, subject, readable)
    }

    private fun canRead(context: Context, uri: Uri): Boolean = try {
        context.contentResolver.openInputStream(uri)?.use { true } ?: false
    } catch (_: Exception) {
        false
    }
}
