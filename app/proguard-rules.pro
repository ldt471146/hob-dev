# 本工程 release 不开混淆（minifyEnabled false），这里只是留个位置。
# 若以后开 minify，注意别混淆 WebView 的 @JavascriptInterface 方法。
-keepclassmembers class com.hob.client.** {
    @android.webkit.JavascriptInterface <methods>;
}
