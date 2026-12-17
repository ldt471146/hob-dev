import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeTheme, Notification, powerMonitor, screen, session, shell } from "electron";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { renameSyncWithRetry } from "../../server/src/fs-retry.ts";
import { issueCookie } from "../../server/src/auth.ts";
import type { DesktopEnvironment, DesktopPrefs, NotificationTarget } from "../../web/src/desktop-bridge.ts";
import { hobReleaseRepo } from "../package.json";
import { contextMenuItems } from "./context-menu.ts";
import { cleanupUpgradeLeftovers } from "./cleanup.ts";
import { createShortcutBinding, getDesktopPrefs, setDesktopPrefs } from "./prefs.ts";
import { clearActiveRuntime, pruneRuntimeUpdates, readBundledShellCompat, repointRuntimeLinks, resolveActiveRuntime } from "./runtime-override.ts";
import { ensureBundledRuntime, isRuntimeReady, pruneBundledRuntimes, readRuntimeArchiveInfo, runtimeTargetDir, type RuntimeArchiveInfo, type RuntimeProgress } from "./runtime-archive.ts";
import { currentConfig, home, ServerRunner } from "./server-runner.ts";
import { createTray, dockBadgeText, sanitizeTrayStatus } from "./tray.ts";
import { canInstallInPlace, DesktopUpdater, resolveAppBundlePath } from "./updater.ts";
import { watchWindowResources } from "./window-resources.ts";

const resourcesRuntime = app.isPackaged ? join(process.resourcesPath, "runtime") : resolve(__dirname, "../..");
const assets = app.isPackaged ? process.resourcesPath : join(resourcesRuntime, "electron/build");
const mac = process.platform === "darwin";
const windows = process.platform === "win32";
if (windows) app.setAppUserModelId("com.hob.desktop");
// 打包后的内置 runtime 解压在 userData 里；这里先指向 resources 目录，启动时再换成解压目录。
let bundledRoot = resourcesRuntime;
const shellCompat = app.isPackaged ? readBundledShellCompat(resourcesRuntime) : null;
let activeVersion = app.getVersion();
const runner = new ServerRunner(bundledRoot, app.isPackaged, (restartAfterBackup) => {
  origin = "";
  if (restartAfterBackup) {
    // 恢复完成后后端子进程退出：稍等片刻再拉起并重新加载窗口
    setTimeout(() => { if (!isQuitting) void connect(false); }, 500);
  }
});
const lifetime = new AbortController();
let win: BrowserWindow | undefined;
let tray: ReturnType<typeof createTray> | undefined;
let origin = "";
let busy = false;
let isQuitting = false;
let stopped = false;
let scheduledCheck = false;
let startHidden = windows && process.argv.includes("--hidden");
const bundle = resolveAppBundlePath(process.execPath);
const releaseRepo = process.env.HOB_RELEASE_REPO?.trim() || hobReleaseRepo;
const updater = new DesktopUpdater({
  currentVersion: activeVersion, repo: releaseRepo, home, userData: app.getPath("userData"),
  appBundlePath: bundle, isPackaged: app.isPackaged,
  shellCompat, bundledRuntimePath: bundledRoot,
  canHotUpdate: () => runner.managed,
  onHotUpdate: async (newRoot, version) => {
    const prevRoot = runner.currentRoot;
    runner.setRoot(newRoot);
    try {
      await connect(true, { throwOnError: true });
      activeVersion = version;
    } catch (error) {
      clearActiveRuntime(app.getPath("userData"));
      runner.setRoot(prevRoot);
      await connect(true);
      throw error;
    }
  },
  onState: state => sendToRenderer("hob:update-state", state),
  onBeforeRestart: () => app.quit(),
});

function desktopEnvironment(): DesktopEnvironment {
  const packagedMac = mac && app.isPackaged;
  const inApplications = packagedMac && app.isInApplicationsFolder();
  return { platform: mac ? "darwin" : windows ? "win32" : "other", inApplications, canMoveToApplications: packagedMac && !inApplications,
    notificationsSupported: Notification.isSupported(), appVersion: activeVersion,
    releaseRepo, homeDir: home, canInstallInPlace: canInstallInPlace(bundle, packagedMac) };
}

function focus() {
  startHidden = false;
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  if (mac) app.focus({ steal: true });
  win.focus();
}

function trustedPage(raw: string) {
  const url = URL.parse(raw);
  return !!url && url.origin === origin && url.pathname === "/";
}

// 首次启动解压运行环境时先显示这个本地页面，避免窗口白屏；解压完再 loadURL 到后端页面。
function loadingPageUrl(zh: boolean): string {
  const message = zh ? "正在准备运行环境…" : "Preparing runtime…";
  const hint = zh ? "首次启动需要解压运行环境，只需一次。" : "The runtime is extracted once on first launch.";
  const html = '<!doctype html><html><head><meta charset="utf-8"><title>Hob</title><style>' +
    ':root{color-scheme:light dark}html,body{height:100%;margin:0}' +
    'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;background:#f6f6f4;color:#1b1b1d;display:flex;align-items:center;justify-content:center}' +
    '@media (prefers-color-scheme:dark){body{background:#1b1b1d;color:#f2f2f0}}' +
    '.box{width:min(420px,80vw);text-align:center}h1{font-size:28px;margin:0 0 8px;font-weight:600;letter-spacing:-.02em}' +
    'p{margin:0;opacity:.65;font-size:14px;line-height:1.5}.bar{height:6px;border-radius:999px;background:rgba(127,127,127,.22);margin:24px 0 10px;overflow:hidden}' +
    '.fill{height:100%;width:0;border-radius:inherit;background:#3b82f6;transition:width .15s linear}' +
    '.meta{font-size:12px;opacity:.55;font-variant-numeric:tabular-nums}' +
    '</style></head><body><div class="box"><h1>Hob</h1><p>' + message + '</p><div class="bar"><div class="fill" id="fill"></div></div><div class="meta" id="meta">' + hint + '</div></div><script>' +
    'window.__hobRuntimeProgress=function(p){var pct=Math.max(0,Math.min(100,Number(p&&p.percent)||0));' +
    'document.getElementById("fill").style.width=pct.toFixed(1)+"%";' +
    'var meta=document.getElementById("meta");' +
    'meta.textContent=p&&p.filesTotal?(pct.toFixed(0)+"% · "+p.filesDone+" / "+p.filesTotal+(navigator.language.indexOf("zh")===0?" 个文件":" files")):(pct.toFixed(0)+"%");' +
    '};</script></body></html>';
  return "data:text/html;charset=utf-8," + encodeURIComponent(html);
}

let showingLoading = false;
let loadingReady = false;
let loadingProgress: RuntimeProgress | undefined;
let lastLoadingUpdate = 0;

function applyLoadingProgress(progress: RuntimeProgress) {
  if (!win || win.isDestroyed() || !showingLoading || !loadingReady) return;
  const payload = {
    percent: Math.max(0, Math.min(100, progress.percent)),
    filesDone: progress.filesDone,
    filesTotal: progress.filesTotal,
  };
  void win.webContents.executeJavaScript(`window.__hobRuntimeProgress && window.__hobRuntimeProgress(${JSON.stringify(payload)})`).catch(() => {});
}

function reportRuntimeProgress(progress: RuntimeProgress) {
  loadingProgress = progress;
  const now = Date.now();
  if (progress.percent >= 100 || now - lastLoadingUpdate >= 100) {
    lastLoadingUpdate = now;
    applyLoadingProgress(progress);
  }
}

function showLoadingPage() {
  if (!win || win.isDestroyed()) createWindow();
  const window = win!;
  showingLoading = true;
  loadingReady = false;
  window.webContents.once("did-finish-load", () => {
    if (!showingLoading) return;
    loadingReady = true;
    if (loadingProgress) applyLoadingProgress(loadingProgress);
  });
  void window.loadURL(loadingPageUrl(app.getLocale().startsWith("zh"))).catch(() => {});
  if (!startHidden) {
    window.show();
    window.focus();
  }
}

function sendToRenderer(channel: string, ...args: unknown[]) {
  if (!win || win.isDestroyed()) return;
  const contents = win.webContents;
  if (!contents.isDestroyed() && trustedPage(contents.getURL())) contents.send(channel, ...args);
}

function openTarget(target: NotificationTarget) {
  focus();
  sendToRenderer("hob:notification-click", target);
}

const shortcut = createShortcutBinding(globalShortcut, () => {
  focus();
  sendToRenderer("hob:quick-focus");
});

function onSystemResume() {
  sendToRenderer("hob:system-resume");
}

function prefsChanged(prefs: DesktopPrefs) {
  const result = shortcut.status(prefs);
  sendToRenderer("hob:prefs-changed", result);
  return result;
}

async function openExternal(raw: string) {
  const url = typeof raw === "string" && URL.parse(raw);
  if (url && ["https:", "http:"].includes(url.protocol)) await shell.openExternal(url.href);
}

function registerIpc() {
  function trusted(event: Electron.IpcMainInvokeEvent) {
    if (!win || event.sender !== win.webContents || !event.senderFrame ||
        event.senderFrame !== win.webContents.mainFrame || !trustedPage(event.senderFrame.url)) {
      throw new Error("该页面无法调用 Hob 桌面功能");
    }
    return win;
  }
  ipcMain.handle("hob:pick-directory", async (event) => {
    const result = await dialog.showOpenDialog(trusted(event), { properties: ["openDirectory", "createDirectory"] });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  ipcMain.handle("hob:open-external", (event, url) => { trusted(event); return openExternal(url); });
  ipcMain.handle("hob:reveal-path", (event, path) => {
    trusted(event);
    if (typeof path === "string" && isAbsolute(path)) shell.showItemInFolder(path);
  });
  ipcMain.handle("hob:set-theme", (event, theme) => {
    trusted(event);
    if (theme === "light" || theme === "dark" || theme === "system") nativeTheme.themeSource = theme;
    updateBackground();
  });
  ipcMain.handle("hob:notify", (event, title, body, target: NotificationTarget) => {
    const window = trusted(event);
    if (window.isFocused() || !Notification.isSupported() || typeof title !== "string" ||
        typeof body !== "string" || !target || typeof target.id !== "string" ||
        !["assistant", "group", "approval"].includes(target.kind)) return;
    const notification = new Notification({ title: title.slice(0, 160), body: body.slice(0, 320) });
    notification.on("click", () => openTarget(target));
    notification.show();
  });
  ipcMain.handle("hob:tray-status", (event, raw: unknown) => {
    trusted(event);
    const status = sanitizeTrayStatus(raw);
    tray?.setStatus(status);
    if (mac) app.dock?.setBadge(dockBadgeText(status));
  });
  ipcMain.handle("hob:get-environment", event => { trusted(event); return desktopEnvironment(); });
  ipcMain.handle("hob:get-prefs", event => { trusted(event); return shortcut.status(getDesktopPrefs()); });
  ipcMain.handle("hob:set-prefs", (event, patch: unknown) => {
    trusted(event);
    const save = () => setDesktopPrefs(patch);
    const prefs = patch && typeof patch === "object" && Object.hasOwn(patch, "globalShortcut")
      ? shortcut.change((patch as Partial<DesktopPrefs>).globalShortcut, save) : save();
    tray?.update(!busy && runner.managed);
    return prefsChanged(prefs);
  });
  ipcMain.handle("hob:move-to-applications", event => {
    const window = trusted(event);
    try {
      if (process.platform !== "darwin" || !app.isPackaged) return { ok: false, error: "仅已打包的 macOS 应用支持移动" };
      if (app.isInApplicationsFolder()) return { ok: true };
      const zh = app.getLocale().startsWith("zh");
      const moved = app.moveToApplicationsFolder({ conflictHandler: conflict => {
        const running = conflict === "existsAndRunning";
        return dialog.showMessageBoxSync(window, {
          type: "question", defaultId: 0, cancelId: 0,
          message: running ? (zh ? "切换到正在运行的 Hob？" : "Switch to the running copy of Hob?")
            : (zh ? "替换「应用程序」中的 Hob？" : "Replace the copy of Hob in Applications?"),
          buttons: [zh ? "取消" : "Cancel", zh ? "继续" : "Continue"],
        }) === 1;
      } });
      if (moved) return { ok: true };
      return { ok: false, error: "已取消移动应用" };
    } catch (error) { return { ok: false, error: String(error) }; }
  });
  ipcMain.handle("hob:open-system-privacy", (event, pane: unknown) => {
    trusted(event);
    if (mac && pane === "all-files") return shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles");
    if (mac && pane === "notifications") return shell.openExternal("x-apple.systempreferences:com.apple.preference.notifications");
    if (windows && pane === "notifications") return shell.openExternal("ms-settings:notifications");
    throw new Error("无效的系统设置面板");
  });
  ipcMain.handle("hob:send-test-notification", event => {
    trusted(event);
    try {
      if (!Notification.isSupported()) return { ok: false, error: "系统不支持通知" };
      new Notification({ title: "Hob 通知已就绪", body: "任务完成或需要审批时，Hob 会通过系统通知提醒你。" }).show();
      return { ok: true };
    } catch (error) { return { ok: false, error: String(error) }; }
  });
  ipcMain.handle("hob:get-update-state", event => { trusted(event); return updater.getUpdateState(); });
  ipcMain.handle("hob:check-for-updates", event => { trusted(event); return updater.checkForUpdates(); });
  ipcMain.handle("hob:download-update", event => { trusted(event); return updater.downloadUpdate(); });
  ipcMain.handle("hob:cancel-update-download", event => { trusted(event); return updater.cancelUpdateDownload(); });
  ipcMain.handle("hob:install-update", event => { trusted(event); return updater.installUpdate(); });
}

const stateFile = () => join(app.getPath("userData"), "window-state.json");
function initialBounds() {
  const fallback = { width: 1220, height: 800 };
  try {
    const { x, y, width, height } = JSON.parse(readFileSync(stateFile(), "utf8"));
    if (![x, y, width, height].every(Number.isSafeInteger) || width < 960 || height < 620) return fallback;
    const { workArea } = screen.getDisplayMatching({ x, y, width, height });
    const w = Math.max(960, Math.min(width, workArea.width));
    const h = Math.max(620, Math.min(height, workArea.height));
    return {
      width: w, height: h,
      x: Math.max(workArea.x, Math.min(x, workArea.x + workArea.width - w)),
      y: Math.max(workArea.y, Math.min(y, workArea.y + workArea.height - h)),
    };
  } catch { return fallback; }
}

function saveBounds(window: BrowserWindow) {
  try {
    const path = stateFile();
    writeFileSync(path + ".tmp", JSON.stringify(window.getNormalBounds()));
    renameSyncWithRetry(path + ".tmp", path);
  } catch (error) { console.error("保存窗口位置失败", error); }
}

const background = () => nativeTheme.shouldUseDarkColors ? "#1b1b1d" : "#f6f6f4";
function updateBackground() { win?.setBackgroundColor(background()); }

function createWindow() {
  const window = new BrowserWindow({
    ...initialBounds(), minWidth: 960, minHeight: 620, show: false, title: "Hob",
    ...(mac ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 14, y: 15 } } : { autoHideMenuBar: false, icon: join(assets, "tray.png") }),
    backgroundColor: background(),
    paintWhenInitiallyHidden: !startHidden,
    webPreferences: { preload: join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: true },
  });
  installContextMenu(window);
  window.webContents.setWindowOpenHandler(({ url }) => {
    void openExternal(url).catch(console.error);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (!trustedPage(url)) {
      event.preventDefault();
      void openExternal(url).catch(console.error);
    }
  });
  window.webContents.on("will-redirect", (event, url, _inPlace, mainFrame) => {
    if (mainFrame && !trustedPage(url)) event.preventDefault();
  });
  watchWindowResources(window, () => saveBounds(window), startHidden);
  window.on("close", (event) => {
    if (isQuitting) return;
    event.preventDefault();
    if (getDesktopPrefs().closeToTray) window.hide();
    else app.quit();
  });
  win = window;
  return window;
}

// 网页里右键：选中文字可以复制，输入框里可以剪切/粘贴，链接可以打开或复制地址。
// 菜单为空时不弹，页面自己画的右键菜单（助手、话题、群、分类）照常显示。
function installContextMenu(window: BrowserWindow) {
  window.webContents.on("context-menu", (_event, params) => {
    const items = contextMenuItems(params, app.getLocale().startsWith("zh"));
    if (!items.length) return;
    Menu.buildFromTemplate(items.map((item) => {
      if (item.type === "separator") return { type: "separator" as const };
      switch (item.id) {
        case "copy": return { role: "copy" as const, label: item.label };
        case "cut": return { role: "cut" as const, label: item.label };
        case "paste": return { role: "paste" as const, label: item.label };
        case "selectAll": return { role: "selectAll" as const, label: item.label };
        case "openLink": return { label: item.label, click: () => void openExternal(params.linkURL) };
        case "copyLink": return { label: item.label, click: () => clipboard.writeText(params.linkURL) };
        default: return { label: item.label };
      }
    })).popup({ window });
  });
}

function installMenu() {
  const zh = app.getLocale().startsWith("zh");
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "Hob", submenu: [
      { role: "about" },
      { label: zh ? "检查更新…" : "Check for Updates…", click: () => {
        focus();
        sendToRenderer("hob:open-about");
        void updater.checkForUpdates();
      } },
      { type: "separator" },
      { label: zh ? "设置…" : "Settings…", accelerator: "CmdOrCtrl+,", click: () => { focus(); sendToRenderer("hob:open-settings"); } },
      { type: "separator" },
      ...(mac ? [{ role: "hide" }, { role: "hideOthers" }, { role: "unhide" }, { type: "separator" }] as const : []),
      { role: "quit" },
    ] },
    { label: zh ? "编辑" : "Edit", submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] },
    { label: zh ? "视图" : "View", submenu: [{ role: "reload" }, { role: "toggleDevTools" }, { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { role: "togglefullscreen" }] },
    ...(mac ? [{ role: "windowMenu" }] as const : []),
  ]));
}

/** 启动时清掉升级残留（旧热更新目录、过期下载缓存、安装目录旧文件）。清理失败不能挡住启动。 */
function cleanupUpgradeLeftoversOnStartup(initialRuntime: { isOverride: boolean; root: string }) {
  if (!app.isPackaged) return;
  try {
    const result = cleanupUpgradeLeftovers(app.getPath("userData"), {
      ...(initialRuntime.isOverride ? { keepRuntimeRoot: initialRuntime.root } : {}),
      // 按清单清理的是安装目录里的 resources/runtime（归档 + 元数据）；bundledRoot 此时已指向 userData 里解压出的运行环境。
      bundledRuntime: { root: resourcesRuntime, manifestPath: join(process.resourcesPath, "runtime-manifest.json") },
      installDir: dirname(process.execPath),
      platform: process.platform,
    });
    if (result.removed.length) console.log(`已清理升级残留：${result.removed.length} 项，释放 ${result.freedBytes} 字节`);
    for (const error of result.errors) console.warn(`清理升级残留失败：${error}`);
  } catch (error) {
    console.warn("清理升级残留失败", error);
  }
}

async function preparePackagedRuntime(): Promise<boolean> {
  const userData = app.getPath("userData");
  if (!app.isPackaged) return true;
  while (true) {
    let info: RuntimeArchiveInfo | null = null;
    try {
      info = readRuntimeArchiveInfo(resourcesRuntime);
      if (!info) throw new Error("安装包缺少运行时归档（resources/runtime/shell-compat.json），请重新安装 Hob。");
      if (!(await isRuntimeReady(runtimeTargetDir(userData, info), info))) showLoadingPage();
      const prepared = await ensureBundledRuntime({
        resourcesRuntimeDir: resourcesRuntime,
        userData,
        onProgress: reportRuntimeProgress,
        signal: lifetime.signal,
      });
      bundledRoot = prepared.root;
      if (prepared.extracted) {
        process.stderr.write(`[runtime] extracted ${prepared.info.archiveFiles} files → ${prepared.root}\n`);
      }
      // 轻量热更新目录里的 node_modules/bin 链接指向内置 runtime；完整升级换目录时先改链接再清旧目录。
      const initialRuntime = resolveActiveRuntime(userData, bundledRoot, app.getVersion(), shellCompat);
      if (initialRuntime.isOverride) {
        await repointRuntimeLinks(initialRuntime.root, bundledRoot);
        await pruneRuntimeUpdates(userData, initialRuntime.root);
      } else {
        await pruneRuntimeUpdates(userData, join(userData, "runtime-updates", ".none"));
      }
      await pruneBundledRuntimes(userData, bundledRoot);
      cleanupUpgradeLeftoversOnStartup(initialRuntime);
      runner.setRoot(initialRuntime.root);
      activeVersion = initialRuntime.version;
      updater.setCurrentVersion(activeVersion);
      updater.setBundledRuntimePath(bundledRoot);
      return true;
    } catch (error) {
      if (lifetime.signal.aborted) return false;
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[runtime] ${message}\n`);
      const zh = app.getLocale().startsWith("zh");
      const choice = win && !win.isDestroyed()
        ? await dialog.showMessageBox(win, {
          type: "error", title: zh ? "无法准备运行环境" : "Unable to prepare runtime",
          message: zh ? "无法准备运行环境" : "Unable to prepare runtime", detail: message,
          buttons: [zh ? "重试" : "Retry", zh ? "退出" : "Quit"], defaultId: 0, cancelId: 1, noLink: true,
        })
        : await dialog.showMessageBox({
          type: "error", title: zh ? "无法准备运行环境" : "Unable to prepare runtime",
          message: zh ? "无法准备运行环境" : "Unable to prepare runtime", detail: message,
          buttons: [zh ? "重试" : "Retry", zh ? "退出" : "Quit"], defaultId: 0, cancelId: 1, noLink: true,
        });
      if (choice.response !== 0) {
        app.quit();
        return false;
      }
      loadingProgress = undefined;
      lastLoadingUpdate = 0;
      reportRuntimeProgress({ phase: "extract", percent: 0, filesDone: 0, filesTotal: info?.archiveFiles ?? 0, bytesDone: 0, bytesTotal: info?.archiveBytes ?? 0 });
    }
  }
}

async function connect(restart = false, options?: { throwOnError?: boolean }) {
  if (busy || isQuitting || (restart && !runner.managed)) return;
  busy = true;
  tray?.update(false);
  try {
    if (restart) { origin = ""; await runner.stop(); }
    const url = await runner.start(lifetime.signal);
    const { cookieSecret } = await currentConfig();
    if (typeof cookieSecret !== "string" || !cookieSecret) throw new Error("找不到本地 Hob 服务的 cookieSecret，请检查 HOB_HOME 和服务端口。");
    const cookie = issueCookie({ cookieSecret });
    const response = await fetch(`${url}/api/me`, {
      headers: { Cookie: `hob=${cookie}` }, redirect: "error", signal: AbortSignal.timeout(3000),
    });
    if (!response.ok || (await response.json()).ok !== true) throw new Error("本地 Hob 服务与当前数据目录的登录凭据不匹配。");
    await session.defaultSession.cookies.set({ url, name: "hob", value: cookie, httpOnly: true, sameSite: "lax", path: "/" });
    lifetime.signal.throwIfAborted();
    if (runner.managedExited) throw new Error("内置服务已退出");
    origin = url;
    const window = win ?? createWindow();
    showingLoading = false;
    loadingReady = false;
    await window.loadURL(url);
    if (!startHidden) focus();
    startHidden = false;
    if (app.isPackaged && !scheduledCheck) {
      scheduledCheck = true;
      setTimeout(() => {
        if (!isQuitting && updater.getUpdateState().status === "idle") void updater.checkForUpdates();
      }, 8000).unref();
    }
  } catch (error) {
    if (options?.throwOnError) {
      origin = "";
      throw error;
    }
    if (!isQuitting && !restart && runner.currentRoot !== bundledRoot) {
      // 若已激活的轻包热更异常导致无法启动，自动回退回内置版本，确保应用永远可打开。
      clearActiveRuntime(app.getPath("userData"));
      runner.setRoot(bundledRoot);
      activeVersion = app.getVersion();
      updater.setCurrentVersion(activeVersion);
      busy = false;
      await connect(false);
      return;
    }
    if (!isQuitting) {
      origin = "";
      dialog.showErrorBox("无法打开 Hob", error instanceof Error ? error.message : String(error));
      if (!win) app.quit();
    }
  } finally {
    busy = false;
    if (!isQuitting) tray?.update(runner.managed);
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", focus);
  app.on("activate", focus);
  app.on("before-quit", (event) => {
    if (stopped) return;
    event.preventDefault();
    if (isQuitting) return;
    isQuitting = true;
    origin = "";
    lifetime.abort();
    void Promise.allSettled([runner.stop(), updater.cancelUpdateDownload()]).then(() => { stopped = true; tray?.destroy(); app.quit(); });
  });
  void app.whenReady().then(async () => {
    // Cookies are host-scoped. Keep this credential off other loopback ports, including WebSockets.
    session.defaultSession.webRequest.onBeforeSendHeaders((details, done) => {
      const url = new URL(details.url);
      if (url.hostname === "127.0.0.1" && url.origin.replace(/^ws/, "http") !== origin) {
        for (const name of Object.keys(details.requestHeaders)) {
          if (name.toLowerCase() !== "cookie") continue;
          const other = details.requestHeaders[name].split(/;\s*/).filter(item => !item.startsWith("hob="));
          if (other.length) details.requestHeaders[name] = other.join("; ");
          else delete details.requestHeaders[name];
        }
      }
      done({ requestHeaders: details.requestHeaders });
    });
    nativeTheme.on("updated", updateBackground);
    powerMonitor.on("resume", onSystemResume);
    app.once("will-quit", () => {
      powerMonitor.removeListener("resume", onSystemResume);
      globalShortcut.unregisterAll();
    });
    if (!(await preparePackagedRuntime())) return;
    registerIpc();
    installMenu();
    tray = createTray(assets, home, focus, () => { void connect(true); }, prefsChanged, openTarget);
    try { shortcut.change(getDesktopPrefs().globalShortcut, () => {}); }
    catch (error) { console.warn("Global shortcut unavailable", error); }
    return connect();
  });
}
