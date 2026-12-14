# 桌面版发版与应用内更新

## 应用内更新读什么

| 位置 | 作用 |
| --- | --- |
| `electron/package.json` 的 `hobReleaseRepo` | 应用查 `https://api.github.com/repos/<owner>/<repo>/releases/latest`（编译进主进程，可用环境变量 `HOB_RELEASE_REPO` 临时覆盖） |
| `electron/electron-builder.yml` 的 `publish` | 打包时写进 `resources/app-update.yml`，electron-updater 风格的元数据；**必须和 `hobReleaseRepo` 一致**，`publish-release.mjs` 会校验 |
| release 里的 `SHA256SUMS.txt` | 下载完的包按它校验 sha256，缺了会直接报「此版本缺少 SHA256SUMS.txt」 |
| `Hob-<版本>-win-x64-setup.exe` | Windows 完整包，`installMode: installer`（下载 → 退出 → 运行安装器） |
| `Hob-<版本>-win-x64-runtime-<shellCompat>.zip` | 轻量运行时包，应用内 `shellCompat` 对得上才走，否则回退完整包 |

`shellCompat` 由 `scripts/runtime-compat.mjs` 算：根 `package.json` 依赖 + 生产依赖锁定版本 + Electron 版本 +
`electron/dist/main.cjs`、`preload.cjs` 的内容。**改主进程代码或依赖就会变**，改业务代码/版本号不变。

同一个仓库里还发布别的产物（例如安卓客户端的 `client-vX.Y.Z`）时，`/releases/latest` 可能指向它们；
`src/updater.ts` 发现 tag 不是 `vX.Y.Z` 会退回 `/releases?per_page=20`，只认桌面版的稳定 tag。

## 打包

Windows 本机（CI 的 `release-win` job 也是这条）：

```bash
npm run build && npm --prefix electron run build:win   # 产物在 electron/out
```

Linux 交叉打 Windows 包（没有 wine 也能出包）：

```bash
env -u NODE_OPTIONS npm run build
cd electron
npm ci
npm run icons && npm run compile
npm run patch:nsis                        # 给 electron-builder 加 HOB_NSIS_USE_READER 分支，npm ci 后要重跑
# 官方 Windows 版 Electron（electronDist 默认指向本机的 Linux 版，交叉打包必须覆盖）
VERSION=$(node -p "require('./package.json').devDependencies.electron")
curl -L -o /tmp/electron-win32-x64.zip "https://github.com/electron/electron/releases/download/v${VERSION}/electron-v${VERSION}-win32-x64.zip"
unzip -q /tmp/electron-win32-x64.zip -d /tmp/electron-win32-x64
env -u NODE_OPTIONS HOB_NSIS_USE_READER=1 npm_config_os=win32 npm_config_cpu=x64 \
  npx electron-builder --win nsis --x64 --publish never --config.electronDist=/tmp/electron-win32-x64
node scripts/checksums.mjs --platform win   # 打 runtime zip + SHA256SUMS.txt（纯 node，不再依赖 powershell）
```

`npm_config_os=win32 npm_config_cpu=x64` 不能省：`scripts/stage-runtime.mjs` 会在 `resources/runtime` 里跑
`npm ci --omit=dev`，不指定平台会装成 Linux 的原生模块（sharp / esbuild）。平台判断用的是
`packager.platform.nodeName`（目标平台），不是构建机。

`stage-runtime.mjs` 最后会把整个 `resources/runtime` 打成 `runtime.tar.zst`（zstd -19，Node 自带 zlib 的
zstd，不需要新依赖），目录里只留 `runtime.tar.zst` 和带归档摘要的 `shell-compat.json`。安装阶段只落这两个文件，
首次启动时主进程解压到 `userData/runtime/<shellCompat>/<archiveSha256 前 16 位>/`（已解过就跳过，升级自动换新并清旧目录）；
`bin/node(.cmd)` 通过 `HOB_DESKTOP_EXE` 找回 Hob 可执行文件。CI 验证打包产物用
`node node_modules/tsx/dist/cli.mjs electron/scripts/extract-runtime.mts <resources/runtime> <临时 userData>` 解压后再跑 `bin/node.cmd`。

## 发布

```bash
cd electron
node scripts/publish-release.mjs --dry-run     # 先看要传什么
node scripts/publish-release.mjs               # tag = v<package.json 版本>
```

- 幂等：release 已存在就复用，同名 asset 先删再传。
- 会按实际文件补齐/校正 `SHA256SUMS.txt`（只动要发的这几行）。
- 凭据：`GITHUB_TOKEN` / `GH_TOKEN`，否则读 `$HOB_HOME/plugin-data/github/auth.json`（GitHub 插件登录后就有）；
  access token 过期会用 refresh token 换新的并写回（refresh token 一次性，不写回下次就登不上）。**不打印令牌。**
- `--mac` 连 macOS 的 dmg / zip 一起发；`--notes-file` 用文件里的内容当 release 说明。

发布后核对：

```bash
curl -sS https://api.github.com/repos/<owner>/<repo>/releases/latest | jq '.tag_name, .assets[] | {name, size}'
curl -sSL https://github.com/<owner>/<repo>/releases/download/v<版本>/SHA256SUMS.txt
```

## 已知限制

- 安装包未签名：SmartScreen 会拦一次，杀软可能误报。
- 安装器体积以实际构建为准（1.24.4 约 118 MB）；依赖没变时优先走约 3 MiB 的 runtime 包。
- 首次启动要把 `runtime.tar.zst` 解压到 `userData`（1.24.4 约 9,255 个文件 / 5–8 秒，期间显示进度页）；之后启动直接复用。
- tag 指向默认分支的提交；如果打包用的提交还没推送，release 的 tag 和实际构建源码会对不上，说明里要写清楚。
