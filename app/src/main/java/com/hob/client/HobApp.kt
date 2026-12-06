package com.hob.client

import android.app.Application
import android.webkit.WebView

class HobApp : Application() {
    override fun onCreate() {
        super.onCreate()
        // 只有 debug 包开 WebView 远程调试（chrome://inspect），release 不开。
        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true)
        }
    }
}
