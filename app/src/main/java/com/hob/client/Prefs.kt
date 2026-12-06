package com.hob.client

import android.annotation.SuppressLint
import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/**
 * 只存两样东西：服务器地址和登录 Cookie。都走 EncryptedSharedPreferences（Android Keystore 里的
 * AES256-GCM 主密钥），不落明文。
 *
 * 少数设备上 Keystore/加密存储会坏掉（恢复备份、企业策略、系统 WebView 被卸载等）。这时宁可只在
 * 内存里保留本次运行的登录状态，也不退回明文 SharedPreferences。
 */
class Prefs private constructor(
    private val sp: SharedPreferences?,
    val encrypted: Boolean,
) {
    private val memory = HashMap<String, String>()

    private fun read(key: String): String? = sp?.getString(key, null) ?: memory[key]

    private fun write(key: String, value: String?) {
        if (sp != null) {
            sp.edit().putString(key, value).apply()
        } else if (value == null) {
            memory.remove(key)
        } else {
            memory[key] = value
        }
    }

    val serverUrl: String? get() = read(KEY_SERVER)
    val cookie: String? get() = read(KEY_COOKIE)
    val hasSession: Boolean get() = !serverUrl.isNullOrBlank() && !cookie.isNullOrBlank()

    fun saveSession(serverUrl: String, setCookieHeader: String) {
        write(KEY_SERVER, serverUrl)
        write(KEY_COOKIE, setCookieHeader)
    }

    fun saveServer(serverUrl: String) = write(KEY_SERVER, serverUrl)

    fun clearSession() {
        write(KEY_COOKIE, null)
    }

    fun clearAll() {
        write(KEY_SERVER, null)
        write(KEY_COOKIE, null)
    }

    companion object {
        private const val FILE = "hob_client_secure"
        private const val KEY_SERVER = "server_url"
        private const val KEY_COOKIE = "hob_cookie"

        @Volatile
        private var instance: Prefs? = null

        fun get(context: Context): Prefs = instance ?: synchronized(this) {
            instance ?: build(context.applicationContext).also { instance = it }
        }

        // commit() 是故意的：要同步写一次才能立刻发现坏掉的 Keystore
        @SuppressLint("ApplySharedPref")
        private fun build(app: Context): Prefs {
            repeat(2) {
                try {
                    val masterKey = MasterKey.Builder(app)
                        .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                        .build()
                    val sp = EncryptedSharedPreferences.create(
                        app,
                        FILE,
                        masterKey,
                        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
                    )
                    // 真正写一次才能发现坏掉的 Keystore（读的时候才炸就晚了）
                    sp.edit().putString("__probe", "1").commit()
                    sp.edit().remove("__probe").commit()
                    return Prefs(sp, true)
                } catch (t: Throwable) {
                    runCatching { app.deleteSharedPreferences(FILE) }
                }
            }
            return Prefs(null, false)
        }
    }
}
