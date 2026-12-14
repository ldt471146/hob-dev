import { net, session, shell } from "electron";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { accessSync, constants, createReadStream, createWriteStream, lstatSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
import { promisify } from "node:util";
import type { DesktopUpdateState } from "../../web/src/desktop-bridge.ts";
import { activateRuntimeBundle, clearActiveRuntime, isSafeZipEntry, pruneRuntimeUpdates } from "./runtime-override.ts";
import { renameSyncWithRetry } from "../../server/src/fs-retry.ts";
export { isSafeZipEntry };

type Available = Extract<DesktopUpdateState, { status: "available" }>;
type InstallMode = Available["installMode"];
interface Asset { name: string; browser_download_url: string; size?: number }
interface ReleaseAsset { asset: Asset; installMode: InstallMode; sums: Asset }
interface Release {
  tag_name: string; prerelease?: boolean; draft?: boolean; body?: string;
  published_at?: string; assets: Asset[];
}
type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;
const MAX_REDIRECTS = 8;
const DOWNLOAD_IDLE_MS = 60_000;
interface UpdaterOptions {
  currentVersion: string; repo: string; userData: string; home: string;
  appBundlePath: string | null; isPackaged: boolean;
  platform?: NodeJS.Platform;
  shellCompat?: string | null;
  bundledRuntimePath?: string;
  canHotUpdate?: () => boolean;
  onHotUpdate?: (newRoot: string, version: string) => Promise<void>;
  fetchImpl?: FetchImpl;
  onState?: (state: DesktopUpdateState) => void;
  onBeforeRestart: () => void;
}

export function parseSemver(raw: string): [number, number, number] | null {
  const match = typeof raw === "string" && /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(raw.trim());
  if (!match) return null;
  const parts: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return parts.every(Number.isSafeInteger) ? parts : null;
}

export function isNewerSemver(remote: string, current: string): boolean {
  const a = parseSemver(remote), b = parseSemver(current);
  if (!a || !b) return false;
  for (const i of [0, 1, 2]) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([\da-f]{64})[ \t]+\*?(.+)$/i.exec(line);
    if (match) {
      const [, hash, name] = match;
      if (sums.has(name)) throw new Error("SHA256SUMS.txt 包含重复的文件名");
      sums.set(name, hash.toLowerCase());
    }
  }
  return sums;
}

export function isAllowedDownloadUrl(raw: string): boolean {
  const url = typeof raw === "string" && URL.parse(raw);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password) return false;
  return ["github.com", "api.github.com", "codeload.github.com"].includes(url.hostname)
    || url.hostname.endsWith(".githubusercontent.com");
}

export function selectReleaseAsset(assets: Asset[], installMode: Exclude<InstallMode, "hot">, shellCompat?: string | null, platform = process.platform): ReleaseAsset | null {
  const safe = assets.filter(a => typeof a?.name === "string" && /^[^./\\:\x00-\x1f\x7f][^/\\:\x00-\x1f\x7f]*$/.test(a.name));
  const find = (preferred: RegExp, fallback: RegExp) => safe.find(a => preferred.test(a.name)) ?? safe.find(a => fallback.test(a.name));
  const windows = platform === "win32";
  const hotPattern = shellCompat && /^[0-9a-f]{12}$/.test(shellCompat)
    ? new RegExp(`^Hob-\\d+\\.\\d+\\.\\d+${windows ? "-win-x64" : ""}-runtime-${shellCompat}\\.zip$`, "i") : null;
  const hot = hotPattern && safe.find(a => hotPattern.test(a.name));
  const zip = !windows && installMode === "inplace" && find(/^Hob-.+-arm64-mac\.zip$/i, /arm64.*\.zip$/i);
  const full = windows
    ? safe.find(a => /^Hob-\d+\.\d+\.\d+-win-x64-setup\.exe$/i.test(a.name))
    : zip || find(/^Hob-.+-arm64\.dmg$/i, /arm64.*\.dmg$/i);
  const asset = hot || full;
  if (!asset) return null;
  const sums = safe.find(a => a.name === "SHA256SUMS.txt");
  if (!sums) throw new Error("此版本缺少 SHA256SUMS.txt，无法校验更新包");
  return { asset, installMode: hot ? "hot" : windows ? "installer" : zip ? "inplace" : "dmg", sums };
}

export { selectReleaseAsset as selectMacAsset };

// 同一个仓库里可能还发布别的产物（例如安卓客户端的 client-v1.0.4）：/releases/latest 会指向它们，
// 而它们的 tag 不是 x.y.z。这时退回列表接口，只认桌面版的 vX.Y.Z tag。
export function pickDesktopRelease(releases: unknown): Release | null {
  if (!Array.isArray(releases)) return null;
  let best: Release | null = null;
  for (const item of releases as Release[]) {
    if (!item || typeof item.tag_name !== "string" || item.draft || item.prerelease || !Array.isArray(item.assets)) continue;
    if (!parseSemver(item.tag_name)) continue;
    if (!best || isNewerSemver(item.tag_name, best.tag_name)) best = item;
  }
  return best;
}


export function resolveAppBundlePath(execPath: string): string | null {
  if (!isAbsolute(execPath)) return null;
  let dir = dirname(resolve(execPath));
  while (dirname(dir) !== dir) {
    if (dir.toLowerCase().endsWith(".app")) return dir;
    dir = dirname(dir);
  }
  return null;
}

export function canInstallInPlace(appBundlePath: string | null, isPackaged: boolean): boolean {
  if (!isPackaged || !appBundlePath || !isAbsolute(appBundlePath) || !/\.app$/i.test(appBundlePath)) return false;
  const excluded = /^\/(?:Volumes|(?:private\/)?var\/folders)(?:\/|$)/;
  try {
    if (excluded.test(resolve(appBundlePath)) || excluded.test(realpathSync(appBundlePath)) || !lstatSync(appBundlePath).isDirectory()) return false;
    accessSync(dirname(appBundlePath), constants.W_OK);
    accessSync(appBundlePath, constants.W_OK);
    return true;
  } catch { return false; }
}

async function readProxy(home: string) {
  let general;
  try {
    const config = JSON.parse(await readFile(join(home, "system/settings.json"), "utf8"));
    general = (config.settings ?? config).general;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const raw = general?.proxy;
  if (!raw) return null;
  const url = typeof raw === "string" && URL.parse(raw);
  if (!url || !["https:", "http:"].includes(url.protocol)) throw new Error("Hob 代理地址无效");
  const bypass = typeof general.noProxy === "string" ? general.noProxy.split(",").map((host: string) => host.trim()).filter(Boolean) : [];
  return { url, proxyBypassRules: bypass.join(";") };
}

// Electron 39 net.fetch rejects manual redirects. Release assets redirect to a CDN,
// so use the Chromium request's redirect event to validate each hop before following it.
async function githubFetch(home: string, url: string, init: RequestInit): Promise<Response> {
  const proxy = await readProxy(home);
  if (!proxy && new URL(url).hostname === "api.github.com") return net.fetch(url, { ...init, redirect: "error" });
  let ses = session.defaultSession;
  if (proxy) {
    ses = session.fromPartition("hob-updater");
    await ses.setProxy({ mode: "fixed_servers", proxyRules: proxy.url.origin, proxyBypassRules: proxy.proxyBypassRules });
  }
  const signal = init.signal;
  signal?.throwIfAborted();
  return new Promise((accept, reject) => {
    const req = net.request({ url, session: ses, redirect: "manual", credentials: proxy?.url.username ? undefined : "omit" });
    new Headers(init.headers).forEach((value, name) => req.setHeader(name, value));
    let redirects = 0;
    req.on("redirect", (_code, _method, next) => {
      if (++redirects > MAX_REDIRECTS) reject(new Error("GitHub 重定向次数过多"));
      else if (!isAllowedDownloadUrl(next)) reject(new Error("更新地址不是受信任的 GitHub HTTPS 地址"));
      else { req.followRedirect(); return; }
      req.abort();
    });
    if (proxy?.url.username) {
      const { hostname, port, protocol } = proxy.url;
      const user = decodeURIComponent(proxy.url.username), password = decodeURIComponent(proxy.url.password);
      req.once("login", (auth, reply) => {
        if (auth.isProxy && auth.host === hostname && auth.port === Number(port || (protocol === "https:" ? 443 : 80))) reply(user, password);
        else reply();
      });
    }
    const abort = () => { req.abort(); reject(signal?.reason); };
    signal?.addEventListener("abort", abort, { once: true });
    req.once("close", () => signal?.removeEventListener("abort", abort));
    req.on("error", reject);
    req.once("response", response => {
      if (response.statusCode !== 200) {
        accept(new Response(null, { status: response.statusCode, headers: {
          "x-ratelimit-remaining": String(response.headers["x-ratelimit-remaining"] ?? ""),
        } }));
        req.abort();
        return;
      }
      const headers = new Headers();
      const length = response.headers["content-length"];
      if (length) headers.set("content-length", String(length));
      // Electron's IncomingMessage is a Node Readable, although its declaration only lists events.
      const stream = Readable.toWeb(response as unknown as Readable) as ReadableStream<Uint8Array>;
      accept(new Response(stream, { status: response.statusCode, headers }));
    });
    req.end();
  });
}

const execute = promisify(execFile);
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

// All paths are positional arguments. Both moves at the target use same-volume renames.
const replaceBundle = `
target=$2
backup=$3
staging=$5
sibling=$6
cleanup() {
  /bin/rm -rf "$staging"
  if [ -n "$sibling" ]; then /bin/rm -rf "$sibling"; fi
}
trap cleanup EXIT
n=0
while kill -0 "$1" 2>/dev/null; do
  [ "$n" -lt 30 ] || exit 1
  /bin/sleep 1
  n=$((n+1))
done
[ ! -e "$backup" ] && [ ! -L "$backup" ] || exit 1
/bin/mv "$target" "$backup" || exit 1
if /bin/mv "$4" "$target"; then
  if /usr/bin/open -n "$target"; then
    /bin/rm -rf "$backup"
    exit 0
  fi
  /bin/mv "$target" "$4" || exit 1
fi
/bin/mv "$backup" "$target"
exit 1
`;

async function findBundle(dir: string): Promise<string> {
  const bundles: string[] = [];
  async function visit(parent: string) {
    for (const item of await readdir(parent, { withFileTypes: true })) {
      if (!item.isDirectory() || item.name === "__MACOSX") continue;
      const path = join(parent, item.name);
      if (/\.app$/i.test(item.name)) bundles.push(path);
      else await visit(path);
    }
  }
  await visit(dir);
  if (bundles.length !== 1) throw new Error("更新包必须包含一个应用程序");
  return bundles[0];
}

async function prepareReplacement(zip: string, target: string, updates: string, version: string) {
  const ts = Date.now();
  const staging = await mkdtemp(join(updates, `staging-${ts}-`));
  let sibling = "";
  try {
    const entries = await execute("/usr/bin/unzip", ["-Z1", zip], { maxBuffer: 32 * 1024 * 1024 });
    if (!entries.stdout.split("\n").every(isSafeZipEntry)) {
      throw new Error("ZIP 包含不安全的文件路径");
    }
    await execute("/usr/bin/ditto", ["-xk", zip, staging]);
    let bundle = await findBundle(staging);
    if ((await stat(bundle)).dev !== (await stat(dirname(target))).dev) {
      // Finish copying before the running app is touched, even on a separate writable volume.
      sibling = await mkdtemp(join(dirname(target), ".hob-update-"));
      const copy = join(sibling, basename(bundle));
      await execute("/usr/bin/ditto", [bundle, copy]);
      bundle = copy;
    }
    const plist = join(bundle, "Contents/Info.plist");
    const field = async (key: string) => (await execute("/usr/libexec/PlistBuddy", ["-c", "Print :" + key, plist])).stdout.trim();
    if (await field("CFBundleIdentifier") !== "com.hob.desktop") throw new Error("更新包的应用标识不是 com.hob.desktop");
    if (await field("CFBundleShortVersionString") !== version) throw new Error("更新包的应用版本与 Release 不一致");
    const executable = await field("CFBundleExecutable");
    if (!executable || basename(executable) !== executable) throw new Error("更新包的可执行文件名无效");
    const binary = await execute("/usr/bin/file", ["-b", join(bundle, "Contents/MacOS", executable)]);
    if (!/\bMach-O 64-bit executable arm64\b/.test(binary.stdout)) throw new Error("更新包需要 macOS arm64 可执行文件");
    await execute("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
    const child = spawn("/bin/sh", ["-c", replaceBundle, "hob-update", String(process.pid), target,
      `${target}.hob-backup-${ts}`, bundle, staging, sibling], { detached: true, stdio: "ignore", cwd: "/" });
    await once(child, "spawn");
    child.unref();
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (sibling) await rm(sibling, { recursive: true, force: true });
    throw error;
  }
}

export class DesktopUpdater {
  private readonly base: { currentVersion: string; repo: string };
  private readonly updates: string;
  private state: DesktopUpdateState;
  private selection?: ReleaseAsset;
  private checking?: Promise<DesktopUpdateState>;
  private download?: { controller: AbortController; done: Promise<DesktopUpdateState> };
  private installing = false;

  constructor(private options: UpdaterOptions) {
    this.base = { currentVersion: options.currentVersion, repo: options.repo };
    this.state = { ...this.base, status: "idle" };
    this.updates = join(options.userData, "updates");
  }

  getUpdateState() { return this.state; }

  setCurrentVersion(version: string) {
    this.base.currentVersion = version;
    if (this.state.status === "idle") this.publish({ ...this.base, status: "idle" });
  }

  setBundledRuntimePath(path: string) {
    this.options.bundledRuntimePath = path;
  }

  private publish(state: DesktopUpdateState) {
    this.state = state;
    this.options.onState?.(state);
    return state;
  }

  private async request(url: string, accept: string, signal: AbortSignal): Promise<Response> {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isAllowedDownloadUrl(url)) throw new Error("更新地址不是受信任的 GitHub HTTPS 地址");
      const init: RequestInit = { signal, redirect: "manual", credentials: "omit", headers: {
        Accept: accept, "User-Agent": `Hob-Desktop/${this.base.currentVersion}`,
      } };
      const response = this.options.fetchImpl
        ? await this.options.fetchImpl(url, init)
        : await githubFetch(this.options.home, url, init);
      if (response.status === 200) return response;
      await response.body?.cancel();
      const location = response.headers.get("location");
      if (!location || ![301, 302, 303, 307, 308].includes(response.status)) {
        if (response.status === 404 && url.endsWith("/releases/latest")) {
          throw new Error("当前仓库尚未发布任何 GitHub Release");
        }
        if (response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")) {
          throw new Error("GitHub API 请求频率受限，请稍后再试");
        }
        throw new Error(`GitHub HTTP ${response.status}`);
      }
      url = new URL(location, url).href;
    }
    throw new Error("GitHub 重定向次数过多");
  }

  checkForUpdates(): Promise<DesktopUpdateState> {
    if (this.checking) return this.checking;
    if (this.download || this.installing) return Promise.resolve(this.state);
    this.checking = this.checkRelease().finally(() => { this.checking = undefined; });
    return this.checking;
  }

  // /releases/latest 指向别的产物时，从列表里挑最新的桌面版；拿不到就按「已是最新」处理。
  private async latestDesktopRelease(): Promise<Release | null> {
    try {
      const response = await this.request(`https://api.github.com/repos/${this.base.repo}/releases?per_page=20`, "application/vnd.github+json", AbortSignal.timeout(30_000));
      return pickDesktopRelease(await response.json());
    } catch {
      return null;
    }
  }

  private async checkRelease() {
    this.selection = undefined;
    this.publish({ ...this.base, status: "checking" });
    let releaseUrl: string | undefined;
    try {
      const { currentVersion, repo } = this.base;
      if (!/^[\w-]+\/[\w.-]+$/.test(repo) || [".", ".."].includes(repo.split("/")[1])) throw new Error("GitHub 发布仓库名称无效");
      releaseUrl = `https://github.com/${repo}/releases`;
      const response = await this.request(`https://api.github.com/repos/${repo}/releases/latest`, "application/vnd.github+json", AbortSignal.timeout(30_000));
      let release: Release = await response.json();
      if (typeof release?.tag_name !== "string" || !Array.isArray(release.assets)) throw new Error("GitHub 发布信息格式无效");
      if (!parseSemver(release.tag_name)) release = (await this.latestDesktopRelease()) ?? release;
      const version = parseSemver(release.tag_name);
      const latestVersion = version && !release.draft && !release.prerelease ? version.join(".") : currentVersion;
      if (!isNewerSemver(latestVersion, currentVersion)) {
        return this.publish({ ...this.base, status: "up-to-date", latestVersion, checkedAt: new Date().toISOString() });
      }
      releaseUrl = `${releaseUrl}/tag/${encodeURIComponent(release.tag_name)}`;
      const platform = this.options.platform ?? process.platform;
      const mode = platform === "win32" ? "installer" : canInstallInPlace(this.options.appBundlePath, this.options.isPackaged) ? "inplace" : "dmg";
      const compat = this.options.shellCompat && (this.options.canHotUpdate?.() ?? true) ? this.options.shellCompat : null;
      const pick = selectReleaseAsset(release.assets, mode, compat, platform);
      if (!pick) throw new Error(platform === "win32" ? "此版本没有可安装的 Windows x64 更新包" : "此版本没有可安装的 macOS arm64 更新包");
      if (!isAllowedDownloadUrl(pick.asset.browser_download_url) || !isAllowedDownloadUrl(pick.sums.browser_download_url)) {
        throw new Error("更新地址不是受信任的 GitHub HTTPS 地址");
      }
      this.selection = pick;
      const size = pick.asset.size;
      return this.publish({ ...this.base, status: "available", latestVersion, releaseUrl,
        releaseNotes: typeof release.body === "string" ? release.body : "",
        publishedAt: typeof release.published_at === "string" ? release.published_at : undefined,
        assetName: pick.asset.name, assetSize: typeof size === "number" && size > 0 && Number.isSafeInteger(size) ? size : undefined,
        installMode: pick.installMode });
    } catch (error) {
      return this.publish({ ...this.base, status: "error", error: errorMessage(error), releaseUrl });
    }
  }

  downloadUpdate(): Promise<DesktopUpdateState> {
    if (this.download) return this.download.done;
    if (this.state.status !== "available" || !this.selection) return Promise.resolve(this.state);
    const available = this.state, selection = this.selection;
    const controller = new AbortController();
    const done = Promise.resolve().then(() => this.transfer(available, selection, controller.signal))
      .catch(error => this.publish(controller.signal.aborted ? available : {
        ...this.base, status: "error", releaseUrl: available.releaseUrl, error: errorMessage(error),
      }))
      .finally(() => { this.download = undefined; });
    this.download = { controller, done };
    return done;
  }

  async cancelUpdateDownload(): Promise<DesktopUpdateState> {
    this.download?.controller.abort();
    return this.download?.done ?? this.state;
  }

  private async transfer(available: Available, pick: ReleaseAsset, cancel: AbortSignal) {
    const { status: _status, assetSize, ...release } = available;
    let receivedBytes = 0, totalBytes = assetSize ?? 0, lastReport = 0;
    const started = performance.now();
    const progress = () => {
      lastReport = performance.now();
      this.publish({ ...release, status: "downloading", receivedBytes, totalBytes,
        percent: totalBytes ? Math.min(100, receivedBytes / totalBytes * 100) : 0,
        bytesPerSecond: Math.round(receivedBytes * 1000 / Math.max(1, lastReport - started)) });
    };
    progress();
    const final = join(this.updates, release.assetName);
    const part = final + ".part";
    await mkdir(this.updates, { recursive: true, mode: 0o700 });
    await rm(part, { force: true });
    const idle = new AbortController();
    const timer = setTimeout(() => idle.abort(new Error("更新下载长时间无进展，请重试")), DOWNLOAD_IDLE_MS);
    const signal = AbortSignal.any([cancel, idle.signal]);
    try {
      signal.throwIfAborted();
      const response = await this.request(pick.asset.browser_download_url, "application/octet-stream", signal);
      if (!response.body) throw new Error("更新包内容为空");
      totalBytes = assetSize || Number(response.headers.get("content-length")) || 0;
      const hash = createHash("sha256");
      const meter = new Transform({ transform(chunk: Buffer, _encoding, next) {
        timer.refresh();
        receivedBytes += chunk.length;
        hash.update(chunk);
        if (performance.now() - lastReport >= 150) progress();
        next(null, chunk);
      } });
      const source = Readable.fromWeb(response.body as NodeWebStream<Uint8Array>);
      await pipeline(source, meter, createWriteStream(part, { flags: "wx", mode: 0o600 }), { signal });
      if (!receivedBytes || (totalBytes && totalBytes !== receivedBytes)) throw new Error("更新包下载不完整");
      totalBytes ||= receivedBytes;
      progress();
      this.publish({ ...release, status: "verifying" });
      timer.refresh();
      const sums = await this.request(pick.sums.browser_download_url, "text/plain", signal);
      const expected = parseSha256Sums(await sums.text()).get(release.assetName);
      if (!expected || hash.digest("hex") !== expected) throw new Error("更新包 SHA-256 校验失败：文件摘要缺失或不匹配，已删除下载文件。");
      signal.throwIfAborted();
      renameSyncWithRetry(part, final);
      return this.publish({ ...release, status: "ready", downloadedPath: final, sha256: expected });
    } catch (error) {
      await rm(part, { force: true });
      idle.signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async installUpdate(): Promise<{ ok: boolean; error?: string }> {
    if (this.state.status !== "ready" || this.installing) return { ok: false, error: "更新包尚未就绪或正在安装" };
    this.installing = true;
    let handedOff = false;
    try {
      const { installMode, downloadedPath, sha256, latestVersion, releaseUrl } = this.state;
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(downloadedPath)) hash.update(chunk);
      if (hash.digest("hex") !== sha256) {
        const error = "缓存的更新包 SHA-256 校验失败，请重新下载";
        this.publish({ ...this.base, status: "error", error, releaseUrl });
        return { ok: false, error };
      }
      if (installMode === "hot") {
        const { shellCompat, bundledRuntimePath, onHotUpdate, userData } = this.options;
        if (!shellCompat || !bundledRuntimePath || !onHotUpdate) throw new Error("当前环境不支持轻量热更新");
        const activated = await activateRuntimeBundle(downloadedPath, latestVersion, shellCompat, userData, bundledRuntimePath);
        try {
          await onHotUpdate(activated.root, latestVersion);
        } catch (error) {
          clearActiveRuntime(userData);
          await rm(activated.root, { recursive: true, force: true }).catch(() => {});
          throw error;
        }
        await pruneRuntimeUpdates(userData, activated.root);
        await rm(downloadedPath, { force: true }).catch(() => {});
        this.base.currentVersion = latestVersion;
        this.selection = undefined;
        this.publish({ ...this.base, status: "up-to-date", latestVersion, checkedAt: new Date().toISOString() });
        return { ok: true };
      }
      if (installMode === "dmg" || installMode === "installer") {
        const error = await shell.openPath(downloadedPath);
        if (error) return { ok: false, error };
        if (installMode === "installer") {
          handedOff = true;
          this.options.onBeforeRestart();
        }
        return { ok: true };
      }
      const { appBundlePath, isPackaged } = this.options;
      if (!appBundlePath || !canInstallInPlace(appBundlePath, isPackaged)) throw new Error("当前应用位置无法就地更新");
      await prepareReplacement(downloadedPath, appBundlePath, this.updates, latestVersion);
      handedOff = true;
      this.options.onBeforeRestart();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    } finally {
      this.installing = handedOff;
    }
  }
}
