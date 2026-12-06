# Hob Android 客户端（薄壳）

一个**只负责连接和显示**的 Android 客户端：原生 Kotlin + WebView 壳，界面完全由你自己的 Hob
服务器提供（React SPA），本仓库不重写任何界面逻辑，也**不内置任何服务器地址**。

- 包名：`com.hob.client`（debug 包是 `com.hob.client.debug`，两者可同时安装）
- 版本：`1.0.4`（versionCode 5）
- minSdk 26 / targetSdk 34 / compileSdk 34
- 产物：`dist/HobClient-1.0.4-release.apk`（约 5.6 MB）、`dist/HobClient-1.0.4-debug.apk`（约 7 MB）
- 带 App 内自动更新：服务端 `/api/client/latest` + `/api/client/apk`，下载后校验 SHA-256 再交给系统安装器

## 目录结构

```
hob-android/
├── app/
│   ├── build.gradle                      # 模块配置、签名、版本号、依赖
│   └── src/
│       ├── main/
│       │   ├── AndroidManifest.xml       # 启动页 + ACTION_SEND 分享接收
│       │   ├── java/com/hob/client/
│       │   │   ├── HobApp.kt             # Application，debug 包开 WebView 远程调试
│       │   │   ├── PairingActivity.kt    # 配对页：地址 + 密码 → 原生登录
│       │   │   ├── MainActivity.kt       # WebView 壳：导航、文件选择、权限、分享、下载
│       │   │   ├── HobApi.kt             # OkHttp：/api/me 探测、/api/login 登录、/api/logout
│       │   │   ├── WebCookies.kt         # 把 Set-Cookie 写进 WebView 的 CookieManager
│       │   │   ├── Prefs.kt              # EncryptedSharedPreferences（Keystore 加密）
│       │   │   └── ShareReceiver.kt      # 解析 ACTION_SEND，排队等页面加载完再送进去
│       │   └── res/
│       │       ├── layout/               # activity_pairing / activity_main / dialog_settings / dialog_update_progress
│       │       ├── menu/main.xml         # 刷新 / 系统浏览器打开 / 设置
│       │       ├── values/ + values-en/  # 中文（默认）、英文
│       │       └── xml/                    # network_security_config / file_paths / backup 规则
│       └── test/java/com/hob/client/HobApiTest.kt   # 11 个 JVM 单测（MockWebServer）
├── keystore/                             # 签名材料，权限 600，绝不入库
│   ├── hob-release.jks
│   ├── keystore.properties               # 给 Gradle 读
│   └── keystore.txt                      # 人看的备份说明（含口令）
├── scripts/build.sh                      # 一条命令出包并拷到 dist/（顺带发布到分发目录）
├── scripts/publish-client.sh             # 把 release APK + version.json 发到服务端分发目录
├── local.properties                      # sdk.dir=/opt/android-sdk
├── gradle/wrapper/                       # Gradle 8.7 wrapper
└── build.gradle / settings.gradle / gradle.properties
```

## 环境（本机已装好）

| 组件 | 版本 | 路径 |
| --- | --- | --- |
| JDK | OpenJDK 17.0.21（`openjdk-17-jdk-headless`） | `/usr/lib/jvm/java-17-openjdk-amd64` |
| Android SDK | cmdline-tools 24.0 | `/opt/android-sdk` |
| ├ platform-tools | 37.0.3 | `/opt/android-sdk/platform-tools`（含 `adb`） |
| ├ build-tools | 34.0.0 | `/opt/android-sdk/build-tools/34.0.0`（`aapt`/`apksigner`/`d8`） |
| ├ platforms | android-34 | `/opt/android-sdk/platforms/android-34` |
| └ licenses | 已全部接受 | `/opt/android-sdk/licenses` |
| Gradle | 8.7 | `/opt/gradle/gradle-8.7`（项目用自带 wrapper） |
| AGP / Kotlin | 8.5.2 / 1.9.24 | `build.gradle` |

从零装一遍（换机器时）：

```bash
# 1. JDK
apt-get install -y openjdk-17-jdk-headless

# 2. Android SDK 命令行工具（解压用 python3 的 zipfile，本机没有 unzip）
mkdir -p /opt/android-sdk/cmdline-tools && cd /tmp
curl -sSLO https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip
python3 -c "import zipfile;zipfile.ZipFile('/tmp/commandlinetools-linux-11076708_latest.zip').extractall('/tmp/cmdtools')"
mv /tmp/cmdtools/cmdline-tools /opt/android-sdk/cmdline-tools/latest
chmod +x /opt/android-sdk/cmdline-tools/latest/bin/*

# 3. 装包 + 接受 license
export ANDROID_HOME=/opt/android-sdk
yes | $ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager --licenses
$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager \
  --install "platform-tools" "platforms;android-34" "build-tools;34.0.0"
```

> 注意：cmdline-tools 24 里的 `sdkmanager` 已标记废弃，会提示改用 `android sdk`。
> 上面的命令目前仍然可用；将来失效就换成 `$ANDROID_HOME/cmdline-tools/latest/bin/android sdk install ...`。

`local.properties` 里的 `sdk.dir` 指向 `/opt/android-sdk`；换机器改这一行，或者删掉它、
改用 `ANDROID_HOME` 环境变量。

## 构建

```bash
cd /root/hob-android
export JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64
export ANDROID_HOME=/opt/android-sdk

./gradlew assembleDebug      # app/build/outputs/apk/debug/app-debug.apk
./gradlew assembleRelease    # app/build/outputs/apk/release/app-release.apk
./gradlew lintDebug          # 报告：app/build/reports/lint-results-debug.html
./gradlew testDebugUnitTest  # 11 个 JVM 单测

./scripts/build.sh all       # 上面两个都编，并拷到 dist/
```

首次构建会下载 Gradle 发行包和依赖（约 200 MB），之后可离线增量构建。
`./gradlew clean` 会清掉 `build/`，不影响源码和签名材料。

**单元测试里有一个可选的真机接口验证**：设了环境变量就会去打一台真的 Hob，用错密码
确认返回 401（证明请求格式被真实服务端接受）：

```bash
HOB_TEST_SERVER=http://127.0.0.1:30148 ./gradlew testDebugUnitTest --rerun-tasks
```

## 签名

- keystore：`keystore/hob-release.jks`（PKCS12，别名 `hob`，RSA 4096，有效期 30 年）
- 口令：`keystore/keystore.txt`（人看的备份）和 `keystore/keystore.properties`（Gradle 读），
  两个文件权限都是 `600`
- 证书 SHA-256：`4F:5B:52:39:C9:7C:CE:29:04:44:00:ED:A1:46:53:C7:0D:47:0B:31:9F:60:81:A7:AF:70:FC:DA:5E:F9:7A:F2`
- 签名方案：v2 + v3（minSdk 26，不需要 v1/JAR 签名）

`app/build.gradle` 从 `keystore/keystore.properties` 读四个值：

```properties
storeFile=keystore/hob-release.jks
storePassword=******
keyAlias=hob
keyPassword=******
```

文件不存在时 release 会退回用 debug 签名，方便别人 clone 下来先跑通——**但那样出的包不能
覆盖安装正式包**（签名不同）。要分发给别人就一定要带上真正的 keystore。

自己核对签名：

```bash
$ANDROID_HOME/build-tools/34.0.0/apksigner verify --verbose --print-certs \
  dist/HobClient-1.0.0-release.apk
$ANDROID_HOME/build-tools/34.0.0/aapt dump badging dist/HobClient-1.0.0-release.apk | head -3
```

**keystore 丢了就没法给已装的 APK 出升级包**（Android 要求同签名才能覆盖安装）。
备份 `hob-release.jks` + 口令，别提交到公开仓库。

## 改版本号

`app/build.gradle` → `defaultConfig`：

```groovy
versionCode 2          // 每次发版必须 +1，否则装不上去
versionName "1.0.1"
```

## 配对 → WebView 的流程

1. **配对页**（`PairingActivity`，非 exported，只能从应用内进）
   - 输入地址。没写协议时先试 `https://`，失败再试 `http://`；自动去掉结尾斜杠和
     `?query#hash`；保留路径（支持反代到子路径的部署，如 `https://host/hob`）。
   - 输入 http 地址时页面上常驻一条红色提示：明文传输不安全。
   - 点「连接」后：
     1. `GET {base}/api/me` 探测。`401 + application/json` 或 `200 + application/json`
        → 是 Hob；`404` 或返回 HTML → 「看起来不是 Hob」；连不上 → 报 DNS/拒绝/超时/TLS 具体原因。
     2. `POST {base}/api/login`，body `{"password":"..."}`，`Content-Type: application/json`。
        `200` → 从响应头 `Set-Cookie` 里取 `hob=<token>.<hmac>`；`401` → 「密码不正确」。
     3. 主线程调用 `CookieManager.setCookie("{base}/", "hob=...; path=/; max-age=2592000")`
        + `flush()`，然后用 `getCookie("{base}/")` 回读确认真的写进去了。
     4. 把地址和 `Set-Cookie` 原串存进 `EncryptedSharedPreferences`（Keystore AES256-GCM 主密钥），
        然后 `startActivity(MainActivity)`。

   > 为什么用原生登录而不是让网页自己登：网页登录要靠 WebView 里跑 SPA 的 fetch，登录态和
   > 错误提示都只能靠猜。原生 OkHttp 能拿到明确的 HTTP 状态码和 `Set-Cookie`，错误能区分
   > 「连不上 / 不是 Hob / 密码错」，也方便把 cookie 精确地按目标域名写进 CookieManager。

2. **WebView**（`MainActivity`）
   - 加载 `{base}/`。Cookie 在 `loadUrl` **之前**注入，所以首页直接就带着登录态。
   - 顶部只有一条 40dp 的极简条：**不显示服务器地址**（地址在「设置」里看），无阴影、和状态栏同色。
     左边是页面标题（WebView 的 `document.title`，SPA 没设标题时就是 Hob，超长省略号），
     右边一个 ⋮ 按钮（32dp 圆形浅底 + 水波纹；菜单：刷新 / 用系统浏览器打开 / 设置）。
     **不做浮动按钮**：Hob 网页手机版头部右上角有自己的一组按钮（`.chead-right`），浮上去会打架。
   - 设置弹窗里**最上面就是「换服务器 / 重新登录」和红色「退出登录」**，不用滚也找得到。
   - 顶栏颜色跟着页面走：页面自己维护 `<meta name="theme-color">`，注入一小段 JS 把它读回来
     （并盯住变化），状态栏、导航栏、顶栏一起上色，深色背景下自动切成浅色状态栏图标。
   - `shouldOverrideUrlLoading`：同 host + 同端口 → 留在 WebView；其他 http/https →
     系统浏览器；`mailto:`/`tel:`/`intent:` 等 → 交给系统；`blob:`/`data:`/`content:` → 放行。
   - 返回键：`canGoBack()` 就 `goBack()`，否则退出应用（`OnBackPressedCallback`）。
   - `onReceivedSslError` 一律 `cancel()`，坏证书绝不放行。

## 扫码配对

服务端接口（另一个任务在实现）：

| 接口 | 说明 |
| --- | --- |
| `POST {base}/api/pair/new` | 需登录，返回 `{ code: "123456", expiresAt: <ms> }` |
| `POST {base}/api/pair/claim` | **不需要登录**，body `{ code }`；成功 `Set-Cookie: hob=...` + `{ ok: true }`，失败 400/410 + `{ error }` |

二维码内容是一个 URI：`hob://connect?url=<URL 编码后的服务器地址>&code=<6 位数字>`

客户端（`PairingActivity` + `PairUri`）：

- **扫码连接**：`zxing-android-embedded`（纯离线解码，不联网、不依赖 Google Play 服务）。首次点会申请相机权限，拒绝就提示「可以用下面的密码登录」，不卡死。扫到码后只认 `hob://connect?...`，别的二维码报「不是 Hob 的配对码」。
- **输入配对码**：地址用页面上那个输入框，弹窗填 6 位数字。
- 两条路都是：先 `GET {url}/api/me` 确认是 Hob → `POST {url}/api/pair/claim {code}` → 拿到 `hob=...` cookie 后**和密码登录走同一条路**（`enterMain()`：存地址 + 注入 CookieManager + 进主界面）。
- 失败提示按情况给：码不对（400）/ 过期或已用过（410，优先显示服务端返回的 `error`）/ 连不上 / 不是 Hob / 二维码不是配对码。

## 文件上传 / 下载

- **上传**：`WebChromeClient.onShowFileChooser` → `ACTION_GET_CONTENT`（多选时用
  `ACTION_OPEN_DOCUMENT` + `EXTRA_ALLOW_MULTIPLE`），mime 类型来自页面 `accept`。
  结果按 `Uri[]` 回给 `onReceiveValue`，用户取消时回 `null`（不回会让页面的 file input 卡死）。
  头像、附件走的是同一个入口。
- **下载**：`setDownloadListener` → `DownloadManager` 存到系统「下载」目录。因为
  DownloadManager 不共享 WebView 的 cookie，请求头里手动补了 `Cookie`，否则附件接口会 401。
  `blob:` 下载不支持，会提示改用页面里长按另存。
- **权限**：页面请求麦克风/摄像头时 `onPermissionRequest` 检查运行时权限，缺就先弹系统授权
  再 `grant()`；地理定位一律拒绝（Hob 用不到）。

## App 内自动更新

服务端接口（另一个任务在实现）：

| 接口 | 说明 |
| --- | --- |
| `GET {base}/api/client/latest` | 带登录 cookie，返回 `{versionCode, versionName, size, sha256, url, notes?}`；`404` 表示服务端还没有客户端版本 |
| `GET {base}/api/client/apk` | APK 字节，支持 `Range`，带 `ETag` |

客户端行为（`Updater.kt` + `MainActivity`）：

1. 进主界面后**异步检查一次**，失败静默不打扰；「设置」里有一行「检查更新」，显示当前版本和结果
   （已是最新 / 发现新版本 / 服务端还没有版本 / 检查失败原因）。
2. `versionCode > BuildConfig.VERSION_CODE` 时弹对话框：版本号、安装包大小、更新说明、「更新」「稍后」。
3. 下载到 `cacheDir/update/hob-client-<versionCode>.apk`，带进度条，支持从 `.part` 断点续传
   （服务端返回 `206` 才续，否则从头下）；下完校验 **size 和 sha256**，不符就删掉重来。
4. 用 `FileProvider`（`authorities = "${applicationId}.updates"`，只暴露 `cacheDir/update/`）+
   `ACTION_VIEW` + `application/vnd.android.package-archive` + `FLAG_GRANT_READ_URI_PERMISSION`
   拉起系统安装器。**不静默安装**（那需要系统签名/特殊权限）。
5. 没有「安装未知应用」权限时先弹提示并跳 `ACTION_MANAGE_UNKNOWN_APP_SOURCES`。
6. 签名沿用 `keystore/hob-release.jks`——**换签名就装不上覆盖包**。

### 发布给服务端

```bash
./scripts/build.sh all          # 编译 + 拷到 dist/ + 自动调用 publish-client.sh
# 或单独发布（可带更新说明）：
./scripts/publish-client.sh /root/hob-dev-home/client "这次更新了什么"
```

产出：

- `/root/hob-dev-home/client/hob-client.apk`
- `/root/hob-dev-home/client/version.json`：`{versionCode, versionName, size, sha256, notes?}`

跳过自动发布：`HOB_SKIP_PUBLISH=1 ./scripts/build.sh all`。

## 分享接收（`ACTION_SEND`）

复用 Hob 前端**已有的** PWA share_target，不碰界面逻辑：

- **纯文字**：直接加载 `{base}/?text=<编码后>&title=<编码后>`。前端 `consumeIncomingShare()`
  会读这几个查询参数，弹出「收到分享」对话框，用户点一下「发给 Hob」。
- **带图片/文件**：在页面里注入 JS，用 `FormData` 组一个 multipart 请求打到 `/share-target`。
  页面的 service worker 收到后会存进 Cache Storage 并 303 到 `/?share=<id>`，前端再取出来——
  和系统分享给 PWA 时的路径完全一致。二进制用 base64 分片（每片 200 KB）送进页面，上限 16 MB。
- 结果通过 `HobAndroid.shareResult()` 回传，给出「已交给 Hob / 失败 / http 无法带文件」的提示。

**限制**：明文 `http://` 不是安全上下文，浏览器不启用 service worker，所以 http 部署下
**图片分享无法自动带入**（文字可以）。会在界面上明确提示，让用户去应用内用附件按钮。

## 没做 / 已知限制

- 推送通知、后台保活、二维码配对、上架 —— 这一版明确不做。
- 分享只接了 `text/plain` 和 `image/*`（`SEND` + `SEND_MULTIPLE`），其他类型没注册。
- 应用内没有「新消息」角标；页面切到后台后 SSE 是否保活取决于系统，不额外处理。
- `androidx.security:security-crypto` 在 1.1.0 里被 Google 标记为 deprecated（整库），
  但仍是官方推荐的 Keystore 封装，编译只有 deprecation 警告，功能正常。将来若移除，
  需要自己用 `KeyGenParameterSpec` + AES/GCM 包一层。
- 依赖版本是刻意钉住的（compileSdk 34 能用的最后一档），lint 里 `GradleDependency` 的
  「有新版本」提示属正常。
- 没有做任何真机/模拟器测试，见下节。

## 手动安装和验收步骤

由用户在真机上做（本仓库只保证能构建、代码级测试通过）：

1. 把 `dist/HobClient-1.0.0-release.apk` 传到手机（`adb install -r` 或直接拷文件点安装）。
   首次安装需要允许「安装未知来源应用」。
2. 打开 Hob。第一屏是配对页：
   - 填服务器地址，例如 `https://grokbot.diecast.cloud` 或 `http://192.168.1.10:30148`
     （不写协议也能试）。
   - 或者点「扫码连接」扫 Hob 里的配对二维码，或点「输入配对码」填 6 位码（都不用输密码）。
   - 也可以填密码，点「连接」。
   - 预期：连不上时给具体原因；密码错时显示「密码不正确」；成功后直接进 Hob 首页。
3. 首页应该是你平时在浏览器里看到的界面，登录态已在，不需要再登一次。
4. 逐项验收：
   - [ ] 换头像：点头像 → 选文件 → 从相册/文件里选图 → 上传成功
   - [ ] 发消息带附件：输入框附件按钮 → 选文件 → 上传成功
   - [ ] 语音：点语音按钮 → 系统弹麦克风授权 → 授权后能录音
   - [ ] 返回键：进入二级页面后按返回，回上一页而不是退出应用
   - [ ] 站外链接：点对话里的外部链接，应该用系统浏览器打开
   - [ ] 分享进来：在相册/浏览器里分享一段文字或一张图到 Hob，应该出现「收到分享」对话框
   - [ ] 顶部：只有一条细条 + 右上角 ⋮，**不显示 IP/地址**；切到系统深色模式，状态栏图标应该看得见
   - [ ] 设置菜单（右上角 ⋮）：刷新 / 用系统浏览器打开 / 设置（服务器地址、检查更新、换服务器、退出登录）
   - [ ] 自动更新：服务端放了更高 versionCode 后，进应用会弹更新框；点更新 → 进度 → 系统安装器
     → 覆盖安装成功（版本号变了）。第一次会要求「允许安装未知应用」
   - [ ] 杀掉应用重开：应该直接进首页（不用重新输密码）
   - [ ] 退出登录后再开：回到配对页
5. 有问题的部分记下机型 + Android 版本 + 具体步骤，回来改。

排查用 `adb logcat | grep -iE "hob|chromium"`；debug 包可以用 `chrome://inspect` 连 WebView 调试。

## 换一台服务器

设置 → 「换服务器 / 重新登录」→ 回到配对页，填新地址和密码即可。地址和上一台不同时，
登录成功后会先 `CookieManager.removeAllCookies()` 再写新 cookie，不会串台。
（配对页上直接按返回则不改动任何东西，重新打开应用还是原来那台。）
