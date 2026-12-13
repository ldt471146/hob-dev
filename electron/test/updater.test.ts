import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePortableIcons } from "../scripts/make-icns.mjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeShellCompat, runtimeBundleName } from "../scripts/runtime-compat.mjs";
import type { DesktopUpdateState } from "../../web/src/desktop-bridge.ts";
import { getDesktopPrefs, normalizeDesktopPrefs, setDesktopPrefs } from "../src/prefs.ts";
import { readBundledShellCompat, resolveActiveRuntime } from "../src/runtime-override.ts";
import { backendArgs } from "../src/server-runner.ts";
import { canInstallInPlace, DesktopUpdater, isAllowedDownloadUrl, isNewerSemver, isSafeZipEntry, parseSemver,
  parseSha256Sums, pickDesktopRelease, resolveAppBundlePath, selectMacAsset } from "../src/updater.ts";

const { app, shell, net, proxySession } = vi.hoisted(() => ({
  app: { isPackaged: false, getPath: vi.fn(), getLoginItemSettings: vi.fn(), setLoginItemSettings: vi.fn() },
  shell: { openPath: vi.fn() },
  net: { request: vi.fn() }, proxySession: { setProxy: vi.fn() },
}));
vi.mock("electron", () => ({ app, shell, net, session: { fromPartition: () => proxySession } }));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

let dir: string;
beforeEach(() => {
  // Darwin's default tmpdir is under /var/folders, an intentionally ineligible install location.
  dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "hob-update-test-"));
  app.getPath.mockReturnValue(dir);
  app.isPackaged = false;
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
  vi.clearAllMocks();
});

const repo = "Usernames686/hob";
const latest = `https://api.github.com/repos/${repo}/releases/latest`;
const releaseRoot = `https://github.com/${repo}/releases/download/v1.21.0/`;
const asset = (name: string) => ({ name, browser_download_url: releaseRoot + name });
const zip = asset("Hob-1.21.0-arm64-mac.zip"), dmg = asset("Hob-1.21.0-arm64.dmg");
const installer = asset("Hob-1.21.0-win-x64-setup.exe");
const compat = "a1b2c3d4e5f6";
const macHot = asset(`Hob-1.21.0-runtime-${compat}.zip`);
const winHot = asset(`Hob-1.21.0-win-x64-runtime-${compat}.zip`);
const sums = asset("SHA256SUMS.txt");
const payload = Buffer.from("Hob update fixture");
const sha = createHash("sha256").update(payload).digest("hex");
const release = { tag_name: "v1.21.0", body: "Release notes", published_at: "2026-11-30T00:00:00Z", assets: [zip, dmg, installer, sums] };

describe("stable versions and release files", () => {
  it("compares integer components and accepts an optional v", () => {
    expect(parseSemver("v0.10.2")).toEqual([0, 10, 2]);
    expect(isNewerSemver("v1.10.0", "1.9.99")).toBe(true);
    expect(isNewerSemver("2.0.0", "1.99.99")).toBe(true);
    expect(isNewerSemver("1.2.11", "v1.2.10")).toBe(true);
    expect(isNewerSemver("1.2.3", "v1.2.3")).toBe(false);
    expect(isNewerSemver("1.2.9", "1.2.11")).toBe(false);
  });
  it.each(["", "1.2", "01.2.3", "1.2.3.4", "v1.2.3-beta.1", "1.2.3+build", "v9007199254740992.0.0"])("rejects %j", raw => {
    expect(parseSemver(raw)).toBeNull();
    expect(isNewerSemver(raw, "0.0.0")).toBe(false);
    expect(isNewerSemver("9.9.9", raw)).toBe(false);
  });
  it("reads shasum and binary marker lines, CRLF and spaces in filenames", () => {
    expect(parseSha256Sums(`${sha.toUpperCase()}  Hob Desktop.zip\r\n${sha} *${dmg.name}\nwrong  bad\n`))
      .toEqual(new Map([["Hob Desktop.zip", sha], [dmg.name, sha]]));
    expect(() => parseSha256Sums(`${sha}  Hob.zip\n${sha}  Hob.zip`)).toThrow(/重复/);
  });
  it.each(["github.com", "api.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com",
    "codeload.github.com", "other.githubusercontent.com"])("allows HTTPS on %s", host => {
    expect(isAllowedDownloadUrl(`https://${host}/file?a=1`)).toBe(true);
  });
  it.each(["http://github.com/a", "file:///tmp/a", "not a URL", "https://github.com.example.org/a", "https://githubusercontent.com/a",
    "https://evilgithubusercontent.com/a", "https://github.com@evil.org/a", "https://evil.org@github.com/a",
    "https://github.com:123/a", "https://localhost/a"])("rejects %s", url => {
    expect(isAllowedDownloadUrl(url)).toBe(false);
  });
  it("selects native assets by mode, preferring Hob's names", () => {
    const select = (assets: typeof zip[], mode: "inplace" | "dmg") => selectMacAsset(assets, mode, null, "darwin");
    const otherZip = asset("mac-arm64.zip"), otherDmg = asset("mac-arm64.dmg");
    const assets = [otherDmg, otherZip, dmg, sums, zip];
    expect(select(assets, "inplace")).toEqual({ asset: zip, installMode: "inplace", sums });
    expect(select(assets, "dmg")).toEqual({ asset: dmg, installMode: "dmg", sums });
    expect(select([otherDmg, sums], "inplace")).toMatchObject({ asset: otherDmg, installMode: "dmg" });
    expect(select([otherZip, sums], "inplace")?.asset).toBe(otherZip);
    expect(select([zip], "dmg")).toBeNull();
    expect(select([asset("Hob-x64.dmg"), asset("../Hob-arm64.dmg"), asset("Hob-arm64.dmg.blockmap")], "dmg")).toBeNull();
  });
  it("selects only the current platform's runtime or full package from a combined release", () => {
    const assets = [winHot, macHot, zip, dmg, installer, sums];
    expect(selectMacAsset(assets, "inplace", compat, "darwin")).toEqual({ asset: macHot, installMode: "hot", sums });
    expect(selectMacAsset(assets, "dmg", compat, "darwin")).toEqual({ asset: macHot, installMode: "hot", sums });
    expect(selectMacAsset(assets, "inplace", compat, "win32")).toEqual({ asset: winHot, installMode: "hot", sums });
    for (const stale of [null, "ffffffffffff"]) {
      expect(selectMacAsset(assets, "inplace", stale, "win32")).toEqual({ asset: installer, installMode: "installer", sums });
      expect(selectMacAsset(assets, "inplace", stale, "darwin")).toEqual({ asset: zip, installMode: "inplace", sums });
      expect(selectMacAsset(assets, "dmg", stale, "darwin")).toEqual({ asset: dmg, installMode: "dmg", sums });
    }
    expect(selectMacAsset([macHot, zip, dmg, sums], "dmg", compat, "win32")).toBeNull();
    expect(selectMacAsset([winHot, installer, sums], "inplace", compat, "darwin")).toBeNull();
  });
  it("picks the newest stable desktop tag and ignores other products in the same repository", () => {
    const at = (tag_name: string, extra: Record<string, unknown> = {}) => ({ tag_name, assets: [], ...extra });
    const mixed = [at("client-v1.0.5"), at("v1.21.0"), at("v1.22.0", { prerelease: true }), at("v1.20.0"), at("v1.23.0", { draft: true })];
    expect(pickDesktopRelease(mixed)?.tag_name).toBe("v1.21.0");
    expect(pickDesktopRelease([at("client-v1.0.5"), at("nightly"), at("v2"), at("1.24.1")])?.tag_name).toBe("1.24.1");
    expect(pickDesktopRelease([at("client-v1.0.5"), at("nightly")])).toBeNull();
    expect(pickDesktopRelease({ tag_name: "v1.21.0" })).toBeNull();
    expect(pickDesktopRelease(null)).toBeNull();
  });
  it("generates a single-image 256px PNG-backed ICO and a regular tray PNG", () => {
    writePortableIcons(dir);
    const ico = readFileSync(join(dir, "icon.ico"));
    expect([...ico.subarray(0, 14)]).toEqual([0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 32, 0]);
    expect(ico.readUInt32LE(14)).toBe(ico.length - 22);
    expect(ico.readUInt32LE(18)).toBe(22);
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    expect(ico.subarray(22, 30)).toEqual(png);
    expect([ico.readUInt32BE(38), ico.readUInt32BE(42)]).toEqual([256, 256]);
    expect(readFileSync(join(dir, "tray.png")).subarray(0, 8)).toEqual(png);
  });
  it("keeps Windows bundles out of the macOS 1.22.0 runtime filename match", () => {
    mkdirSync(join(dir, "electron/dist"), { recursive: true });
    for (const json of ["package.json", "package-lock.json", "electron/package.json"]) writeFileSync(join(dir, json), "{}");
    for (const file of ["main.cjs", "preload.cjs"]) writeFileSync(join(dir, "electron/dist", file), "same shell");
    const mac = computeShellCompat(dir, "darwin");
    const win = computeShellCompat(dir, "win32");
    const legacyMatch = new RegExp(`^Hob-.+-runtime-${mac}\\.zip$`, "i");
    expect(runtimeBundleName("1.23.0", mac, "darwin")).toMatch(legacyMatch);
    expect(runtimeBundleName("1.23.0", win, "win32")).not.toMatch(legacyMatch);
  });
});

describe("installation location", () => {
  it("accepts bundle-relative ZIP entries and rejects absolute and parent paths", () => {
    expect(isSafeZipEntry("Hob.app/Contents/Frameworks/Electron Framework.framework/Versions/A")).toBe(true);
    for (const path of ["/folder", "C:/folder", "C:folder", "\\\\server\\share", "../folder", "folder/../file", "folder\\..\\file"]) expect(isSafeZipEntry(path)).toBe(false);
  });
  it("resolves an absolute path inside an app bundle", () => {
    expect(resolveAppBundlePath(join(dir, "Hob.app/Contents/MacOS/Hob"))).toBe(join(dir, "Hob.app"));
    expect(resolveAppBundlePath("/usr/local/bin/Hob")).toBeNull();
    expect(resolveAppBundlePath("/Applications/Hob.app-copy/Hob")).toBeNull();
    expect(resolveAppBundlePath("Hob.app/Contents/MacOS/Hob")).toBeNull();
  });
  it("requires a packaged, writable app and parent outside mounted and translocated locations", () => {
    const path = join(dir, "Hob.app");
    mkdirSync(path);
    expect(canInstallInPlace(path, true)).toBe(true);
    expect(canInstallInPlace(path, false)).toBe(false);
    for (const bad of [null, dir, join(dir, "missing.app"), "/Volumes/Hob/Hob.app", "/private/var/folders/a/AppTranslocation/Hob.app", "/var/folders/a/Hob.app"]) {
      expect(canInstallInPlace(bad, true)).toBe(false);
    }
    symlinkSync(path, join(dir, "Alias.app"), process.platform === "win32" ? "junction" : "dir");
    expect(canInstallInPlace(join(dir, "Alias.app"), true)).toBe(false);
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      for (const location of [path, dir]) {
        chmodSync(location, 0o555);
        try { expect(canInstallInPlace(path, true)).toBe(false); }
        finally { chmodSync(location, 0o700); }
      }
    }
  });
});

describe("desktop preferences", () => {
  const defaults = { onboardingDone: false, openAtLogin: false, closeToTray: true, globalShortcut: "Alt+Space" };
  it("runs every desktop suite through the package test command", () => {
    const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(scripts.test.trim()).toMatch(/(?:^|\s)electron\/test\/?$/);
  });
  it("accepts only known own boolean fields", () => {
    expect(normalizeDesktopPrefs(undefined)).toEqual(defaults);
    expect(normalizeDesktopPrefs(null)).toEqual(defaults);
    expect(normalizeDesktopPrefs(Object.create({ openAtLogin: true }))).toEqual(defaults);
    expect(normalizeDesktopPrefs({ onboardingDone: true, openAtLogin: 1, closeToTray: false, unknown: true }))
      .toEqual({ ...defaults, onboardingDone: true, closeToTray: false });
  });
  it("persists partial patches atomically and ignores invalid values", () => {
    expect(getDesktopPrefs()).toEqual(defaults);
    writeFileSync(join(dir, "desktop-prefs.json.tmp"), "stale");
    setDesktopPrefs({ openAtLogin: true, closeToTray: false, globalShortcut: "  Shift+Space  " });
    const result = setDesktopPrefs({ onboardingDone: true, closeToTray: "true", globalShortcut: false, extra: true });
    expect(result).toEqual({ openAtLogin: true, closeToTray: false, onboardingDone: true, globalShortcut: "Shift+Space" });
    expect(getDesktopPrefs()).toEqual(result);
    expect(JSON.parse(readFileSync(join(dir, "desktop-prefs.json"), "utf8"))).toEqual(result);
    expect(readdirSync(dir)).toEqual(["desktop-prefs.json"]);
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
  });
  it.runIf(["darwin", "win32"].includes(process.platform))("uses the current packaged app's login item setting", () => {
    app.isPackaged = true;
    app.getLoginItemSettings.mockReturnValue({ openAtLogin: true });
    expect(getDesktopPrefs().openAtLogin).toBe(true);
    app.setLoginItemSettings.mockImplementation(({ openAtLogin }) => app.getLoginItemSettings.mockReturnValue({ openAtLogin }));
    expect(setDesktopPrefs({ openAtLogin: false }).openAtLogin).toBe(false);
    expect(app.setLoginItemSettings).toHaveBeenCalledWith(process.platform === "win32"
      ? { openAtLogin: false, args: ["--hidden"] } : { openAtLogin: false });
  });
});

type Reply = (url: string, init: RequestInit) => Response | Promise<Response>;
function releaseFiles(bytes: Buffer): Reply {
  const digest = createHash("sha256").update(bytes).digest("hex");
  return url => {
    if (url === latest) return Response.json(release);
    if (url === sums.browser_download_url) return new Response(`${digest}  ${zip.name}\n${digest}  ${dmg.name}\n${digest}  ${installer.name}\n`);
    return new Response(bytes);
  };
}

function setup(reply?: Reply, packaged = true, platform: NodeJS.Platform = "darwin") {
  const appBundlePath = join(dir, "Hob.app");
  mkdirSync(appBundlePath);
  const states: DesktopUpdateState[] = [];
  const fetchImpl = vi.fn(reply);
  const onBeforeRestart = vi.fn();
  const updater = new DesktopUpdater({
    currentVersion: "1.20.0", repo, home: dir, userData: dir, isPackaged: packaged, appBundlePath, platform,
    onState: state => states.push(state), onBeforeRestart, fetchImpl: reply && fetchImpl,
  });
  return { updater, states, fetchImpl, onBeforeRestart };
}

describe("DesktopUpdater", () => {
  it.each(["v1.20.0", "v1.19.9", "v2.0.0-beta.1"])("checks %s without offering an update", async tag_name => {
    const { updater, states, fetchImpl } = setup(() => Response.json({ ...release, tag_name }));
    expect(updater.getUpdateState()).toEqual({ status: "idle", currentVersion: "1.20.0", repo });
    expect(await updater.checkForUpdates()).toMatchObject({ status: "up-to-date", checkedAt: expect.any(String) });
    expect(states.map(s => s.status)).toEqual(["checking", "up-to-date"]);
    expect(fetchImpl).toHaveBeenCalledWith(latest, expect.objectContaining({ headers: { Accept: "application/vnd.github+json", "User-Agent": "Hob-Desktop/1.20.0" } }));
  });
  it("falls back to the release list when /latest points at another product", async () => {
    const client = { tag_name: "client-v1.0.5", body: "android", assets: [asset("HobClient-1.0.5-release.apk")] };
    const desktop = { ...release, assets: [installer, sums] };
    const list = [client, { tag_name: "v1.22.0-beta.1", prerelease: true, assets: [] }, desktop, { tag_name: "v1.19.0", assets: [installer, sums] }];
    const { updater } = setup(url => url === latest ? Response.json(client) : Response.json(list), true, "win32");
    expect(await updater.checkForUpdates()).toMatchObject({ status: "available", latestVersion: "1.21.0",
      releaseUrl: `https://github.com/${repo}/releases/tag/v1.21.0`, assetName: installer.name, installMode: "installer" });
  });
  it("stays up to date when the repository only publishes other products", async () => {
    const client = { tag_name: "client-v1.0.5", assets: [asset("HobClient-1.0.5-release.apk")] };
    const { updater } = setup(url => url === latest ? Response.json(client) : Response.json([client]), true, "win32");
    expect(await updater.checkForUpdates()).toMatchObject({ status: "up-to-date", latestVersion: "1.20.0" });
  });
  it("treats an unreadable release list as no desktop release instead of an error", async () => {
    const client = { tag_name: "client-v1.0.5", assets: [] };
    const { updater } = setup(url => url === latest ? Response.json(client) : new Response("boom", { status: 500 }), true, "win32");
    expect(await updater.checkForUpdates()).toMatchObject({ status: "up-to-date", latestVersion: "1.20.0" });
  });
  it("streams a redirected ZIP, emits byte progress and verifies the selected checksum", async () => {
    const cdn = "https://release-assets.githubusercontent.com/file";
    const { updater, states } = setup(url => {
      if (url === latest) return Response.json({ ...release, assets: [{ ...zip, size: payload.length }, sums] });
      if (url === zip.browser_download_url) return Response.redirect(cdn);
      if (url === cdn) return new Response(payload);
      if (url === sums.browser_download_url) return new Response(`${"0".repeat(64)}  ${dmg.name}\n${sha.toUpperCase()}  ${zip.name}\n`);
      throw Error(url);
    });
    const available = await updater.checkForUpdates();
    expect(available).toMatchObject({ status: "available", latestVersion: "1.21.0", installMode: "inplace", assetName: zip.name,
      assetSize: payload.length, releaseNotes: release.body, publishedAt: release.published_at, releaseUrl: `https://github.com/${repo}/releases/tag/v1.21.0` });
    const download = updater.downloadUpdate();
    expect(updater.downloadUpdate()).toBe(download);
    const path = join(dir, "updates", zip.name);
    expect(await download).toMatchObject({ status: "ready", downloadedPath: path, installMode: "inplace" });
    expect([...new Set(states.map(s => s.status))]).toEqual(["checking", "available", "downloading", "verifying", "ready"]);
    expect(states).toContainEqual(expect.objectContaining({ status: "downloading", receivedBytes: payload.length, totalBytes: payload.length, percent: 100, bytesPerSecond: expect.any(Number) }));
    expect(readFileSync(path)).toEqual(payload);
    expect(readdirSync(join(dir, "updates"))).toEqual([zip.name]);
  });
  it.each(["wrong digest", "missing entry", "malformed digest"])("removes unverified files on %s", async failure => {
    const { updater } = setup(url => {
      if (url === latest) return Response.json(release);
      if (url === zip.browser_download_url) return new Response(payload);
      return new Response(failure === "wrong digest" ? `${"0".repeat(64)}  ${zip.name}` : failure === "missing entry" ? `${sha}  ${dmg.name}` : `bad  ${zip.name}`);
    });
    await updater.checkForUpdates();
    expect(await updater.downloadUpdate()).toMatchObject({ status: "error", error: expect.stringContaining("SHA-256 校验失败") });
    expect(readdirSync(join(dir, "updates"))).toEqual([]);
    expect((await updater.installUpdate()).ok).toBe(false);
  });
  it("cancels a live response, removes the part, then retries successfully", async () => {
    let retried = false;
    const cancelBody = vi.fn();
    const { updater } = setup(url => {
      if (url === latest) return Response.json(release);
      if (url === sums.browser_download_url) return new Response(`${sha}  ${zip.name}`);
      if (retried) return new Response(payload);
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(payload); }, cancel: cancelBody }));
    });
    const available = await updater.checkForUpdates();
    const active = updater.downloadUpdate();
    const partial = join(dir, "updates", zip.name + ".part");
    await vi.waitFor(() => expect(existsSync(partial) && readFileSync(partial).length).toBe(payload.length));
    expect(await updater.checkForUpdates()).toMatchObject({ status: "downloading" });
    expect(await updater.cancelUpdateDownload()).toEqual(available);
    expect(await active).toEqual(available);
    expect(cancelBody).toHaveBeenCalledOnce();
    expect(readdirSync(join(dir, "updates"))).toEqual([]);
    retried = true;
    expect(await updater.downloadUpdate()).toMatchObject({ status: "ready" });
  });
  it("rejects a release with no checksum manifest before downloading", async () => {
    const { updater, fetchImpl } = setup(() => Response.json({ ...release, assets: [zip] }));
    await updater.checkForUpdates();
    expect(await updater.downloadUpdate()).toMatchObject({ status: "error", error: expect.stringContaining("SHA256SUMS.txt") });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await updater.installUpdate()).ok).toBe(false);
  });
  it.each([["darwin", true], ["darwin", false], ["win32", true]] as const)("rechecks the cached package before installation (%s, packaged: %s)", async (platform, packaged) => {
    const { updater, onBeforeRestart } = setup(releaseFiles(payload), packaged, platform);
    await updater.checkForUpdates();
    const ready = await updater.downloadUpdate();
    if (ready.status !== "ready") throw Error(ready.status);
    writeFileSync(ready.downloadedPath, "changed since download");
    expect(await updater.installUpdate()).toEqual({ ok: false, error: expect.stringContaining("SHA-256") });
    expect(updater.getUpdateState().status).toBe("error");
    expect(shell.openPath).not.toHaveBeenCalled();
    expect(onBeforeRestart).not.toHaveBeenCalled();
  });
  it("times out a stalled transfer and removes its partial file", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const started = Promise.withResolvers<void>();
    const { updater } = setup(url => {
      if (url === latest) return Response.json(release);
      started.resolve();
      return new Response(new ReadableStream());
    });
    await updater.checkForUpdates();
    const pending = updater.downloadUpdate();
    await started.promise;
    await vi.advanceTimersByTimeAsync(60_001);
    expect(await pending).toMatchObject({ status: "error", error: expect.stringContaining("无进展") });
    expect(readdirSync(join(dir, "updates"))).toEqual([]);
  });
  it("applies the proxy bypass list and limits native redirect events", async () => {
    mkdirSync(join(dir, "system"));
    writeFileSync(join(dir, "system/settings.json"), JSON.stringify({ settings: { general: {
      proxy: "http://localhost:3128", noProxy: "localhost, api.github.com",
    } } }));
    const hop = () => request.emit("redirect", 302, "GET", "https://github.com/redirect");
    const request = Object.assign(new EventEmitter(), { setHeader: vi.fn(), abort: vi.fn(), end: hop, followRedirect: vi.fn(hop) });
    net.request.mockReturnValueOnce(request);
    const { updater } = setup();
    expect(await updater.checkForUpdates()).toMatchObject({ status: "error", error: expect.stringContaining("重定向") });
    expect(proxySession.setProxy).toHaveBeenCalledWith({ mode: "fixed_servers", proxyRules: "http://localhost:3128", proxyBypassRules: "localhost;api.github.com" });
    expect(request.followRedirect).toHaveBeenCalledTimes(8);
    expect(request.abort).toHaveBeenCalledOnce();
  });
  it("blocks an untrusted redirect before making another request", async () => {
    const { updater, fetchImpl } = setup(url => url === latest ? Response.json(release) : Response.redirect("https://bad.example/file"));
    await updater.checkForUpdates();
    expect(await updater.downloadUpdate()).toMatchObject({ status: "error", error: expect.stringContaining("GitHub HTTPS") });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(readdirSync(join(dir, "updates"))).toEqual([]);
  });
  it("reports failed release checks and allows another check", async () => {
    let attempt = 0;
    const { updater } = setup(() => ++attempt === 1 ? new Response(null, { status: 403 }) : Response.json(release));
    expect(await updater.checkForUpdates()).toMatchObject({ status: "error", error: expect.stringContaining("403") });
    expect(await updater.checkForUpdates()).toMatchObject({ status: "available" });
  });
  it("opens a downloaded DMG, reports Finder errors and leaves Hob running", async () => {
    const { updater, onBeforeRestart } = setup(releaseFiles(payload), false);
    expect(await updater.checkForUpdates()).toMatchObject({ status: "available", installMode: "dmg" });
    await updater.downloadUpdate();
    shell.openPath.mockResolvedValueOnce("打开失败").mockResolvedValueOnce("");
    expect(await updater.installUpdate()).toEqual({ ok: false, error: "打开失败" });
    expect(await updater.installUpdate()).toEqual({ ok: true });
    expect(shell.openPath).toHaveBeenCalledWith(join(dir, "updates", dmg.name));
    expect(onBeforeRestart).not.toHaveBeenCalled();
  });
  it("hands the verified Windows installer to the shell and quits only after launch succeeds", async () => {
    const { updater, onBeforeRestart } = setup(releaseFiles(payload), true, "win32");
    expect(await updater.checkForUpdates()).toMatchObject({ installMode: "installer", assetName: installer.name });
    expect(await updater.downloadUpdate()).toMatchObject({ status: "ready", sha256: sha });
    shell.openPath.mockResolvedValueOnce("launch failed").mockResolvedValueOnce("");
    expect(await updater.installUpdate()).toEqual({ ok: false, error: "launch failed" });
    expect(onBeforeRestart).not.toHaveBeenCalled();
    expect(await updater.installUpdate()).toEqual({ ok: true });
    expect(shell.openPath).toHaveBeenCalledWith(join(dir, "updates", installer.name));
    expect(onBeforeRestart).toHaveBeenCalledOnce();
    expect((await updater.installUpdate()).ok).toBe(false);
  });
});

describe.runIf(process.platform === "darwin")("native macOS installer", () => {
  function archivedApp(id: string, signed: boolean, version = "1.21.0", arch = "arm64") {
    const bundle = join(dir, "Publisher's files", "Hob Desktop.app");
    const contents = join(bundle, "Contents");
    mkdirSync(join(contents, "MacOS"), { recursive: true });
    execFileSync("/usr/bin/clang", ["-arch", arch, "-x", "c", "-", "-o", join(contents, "MacOS/Hob")], { input: "int main(void) { return 0; }" });
    writeFileSync(join(contents, "Info.plist"), `<?xml version="1.0"?><plist version="1.0"><dict>
      <key>CFBundleIdentifier</key><string>${id}</string>
      <key>CFBundleShortVersionString</key><string>${version}</string>
      <key>CFBundleExecutable</key><string>Hob</string>
      <key>CFBundlePackageType</key><string>APPL</string>
    </dict></plist>`);
    if (signed) execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", bundle], { stdio: "pipe" });
    const archive = join(dir, "update.zip");
    execFileSync("/usr/bin/ditto", ["-ck", "--keepParent", bundle, archive]);
    return readFileSync(archive);
  }

  it.each([
    ["com.example.other", true, "1.21.0", "arm64", "应用标识"], ["com.hob.desktop", false, "1.21.0", "arm64", "codesign"],
    ["com.hob.desktop", true, "1.20.0", "arm64", "版本"], ["com.hob.desktop", true, "1.21.0", "x86_64", "arm64"],
  ] as const)(
    "rejects an invalid bundle before restart (%s, signed %s, %s, %s)", async (id, signed, version, arch, error) => {
      const { updater, onBeforeRestart } = setup(releaseFiles(archivedApp(id, signed, version, arch)));
      await updater.checkForUpdates();
      await updater.downloadUpdate();
      expect(await updater.installUpdate()).toMatchObject({ ok: false, error: expect.stringContaining(error) });
      expect(readdirSync(join(dir, "updates"))).toEqual([zip.name]);
      expect(spawn).not.toHaveBeenCalled();
      expect(onBeforeRestart).not.toHaveBeenCalled();
    });

  it.each(["move", "launch"])("restores the original ad-hoc bundle on a failed %s", async failure => {
    const bytes = archivedApp("com.hob.desktop", true);
    const { updater, onBeforeRestart } = setup(releaseFiles(bytes));
    await updater.checkForUpdates();
    await updater.downloadUpdate();
    // Capture the handoff without quitting Vitest or opening an application.
    const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    vi.mocked(spawn).mockImplementationOnce(() => actual.spawn("/usr/bin/true"));
    expect(await updater.installUpdate()).toEqual({ ok: true });
    expect(onBeforeRestart).toHaveBeenCalledOnce();
    expect((await updater.installUpdate()).ok).toBe(false);
    expect(spawn).toHaveBeenCalledOnce();
    const [command, args, options] = vi.mocked(spawn).mock.calls[0];
    expect(command).toBe("/bin/sh");
    expect(options).toMatchObject({ detached: true, stdio: "ignore" });
    const [flag, script, name, parent, target, backup, extracted, staging, sibling] = args as readonly string[];
    expect(parent).toBe(String(process.pid));
    expect(target).toBe(join(dir, "Hob.app"));
    expect(existsSync(join(extracted, "Contents/Info.plist"))).toBe(true);
    writeFileSync(join(target, "original"), "old app");
    if (failure === "move") rmSync(extracted, { recursive: true });
    const exited = spawnSync("/usr/bin/true");
    // Simulate a LaunchServices refusal without opening a test application.
    const rollback = spawnSync(command, [flag, script.replace("/usr/bin/open", "/usr/bin/false"), name, String(exited.pid), target, backup, extracted, staging, sibling]);
    expect(rollback.status).toBe(1);
    expect(readFileSync(join(target, "original"), "utf8")).toBe("old app");
    expect(existsSync(backup)).toBe(false);
    expect(existsSync(staging)).toBe(false);
  });
});

describe.runIf(["darwin", "win32"].includes(process.platform))("lightweight runtime hot update", () => {
  const hotAsset = process.platform === "win32" ? winHot : macHot;

  function createRuntimeZip(version: string, compiled: boolean) {
    const src = join(dir, `rt-src-${version}`);
    mkdirSync(join(src, "electron/dist"), { recursive: true });
    mkdirSync(join(src, "dist/web"), { recursive: true });
    mkdirSync(join(src, "server/src"), { recursive: true });
    writeFileSync(join(src, "package.json"), JSON.stringify({ name: "hob-bot", version }));
    writeFileSync(join(src, "electron/dist/backend.mjs"), "export {};\n");
    writeFileSync(join(src, "dist/web/index.html"), "<!doctype html><title>Hob</title>");
    if (compiled) {
      for (const file of ["electron/dist/server-main.mjs", "electron/dist/lore-entry.mjs", "server/src/provider-host.mjs", "server/src/script-tools-preload.mjs", "server/src/hacker-instructions.md"]) {
        writeFileSync(join(src, file), "");
      }
    } else writeFileSync(join(src, "server/src/main.ts"), "export {};\n");
    const archive = join(dir, `rt-${version}.zip`);
    if (process.platform === "win32") execFileSync("tar.exe", ["-a", "-cf", archive, "-C", src, "."]);
    else execFileSync("/usr/bin/ditto", ["-c", "-k", "--norsrc", src, archive]);
    return readFileSync(archive);
  }

  function createBundledRuntime() {
    const bundled = join(dir, "bundled-runtime");
    mkdirSync(join(bundled, "node_modules/fake"), { recursive: true });
    mkdirSync(join(bundled, "bin"), { recursive: true });
    writeFileSync(join(bundled, "shell-compat.json"), JSON.stringify({ shellCompat: compat, version: "1.20.0" }));
    return bundled;
  }

  it.each([true, false])("activates, selects launch arguments and rolls back a hot runtime (compiled=%s)", async compiled => {
    const bundled = createBundledRuntime();
    expect(readBundledShellCompat(bundled)).toBe(compat);
    const bytes = createRuntimeZip("1.21.0", compiled);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const hotRelease = { ...release, assets: [zip, dmg, hotAsset, sums] };
    const fetchImpl = vi.fn(async (url: string) => {
      if (url === latest) return new Response(JSON.stringify(hotRelease), { status: 200 });
      if (url === hotAsset.browser_download_url) return new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } });
      if (url === sums.browser_download_url) return new Response(`${hash}  ${hotAsset.name}\n`, { status: 200 });
      return new Response(null, { status: 404 });
    });

    const onHotUpdate = vi.fn(async () => {});
    const updater = new DesktopUpdater({
      currentVersion: "1.20.0", repo, userData: dir, home: join(dir, "home"),
      appBundlePath: null, isPackaged: true, shellCompat: compat, bundledRuntimePath: bundled,
      onHotUpdate, fetchImpl, onBeforeRestart: vi.fn(),
    });
    expect(await updater.checkForUpdates()).toMatchObject({ status: "available", installMode: "hot", assetName: hotAsset.name });
    expect(await updater.downloadUpdate()).toMatchObject({ status: "ready", installMode: "hot" });
    expect(await updater.installUpdate()).toEqual({ ok: true });
    expect(onHotUpdate).toHaveBeenCalledOnce();
    const [activatedRoot, activatedVersion] = onHotUpdate.mock.calls[0] as unknown as [string, string];
    expect(activatedVersion).toBe("1.21.0");
    expect(existsSync(join(activatedRoot, "node_modules/fake"))).toBe(true);
    expect(existsSync(join(activatedRoot, "bin"))).toBe(true);
    const entry = join(activatedRoot, "electron", "dist", "backend.mjs");
    const args = compiled ? [entry] : ["--import", "tsx", entry];
    expect(backendArgs(activatedRoot)).toEqual(["--max-old-space-size=384", ...args]);
    for (const options of ["--no-warnings --max-old-space-size=768", '"--max_old_space_size=1024"', "--max-old-space-size 512"]) {
      expect(backendArgs(activatedRoot, options)).toEqual(args);
    }
    expect(updater.getUpdateState()).toMatchObject({ status: "up-to-date", currentVersion: "1.21.0", latestVersion: "1.21.0" });

    // 同一 shellCompat 且高于内置版本时应加载热更目录；升级内置版本或变更 shellCompat 时自动回退。
    expect(resolveActiveRuntime(dir, bundled, "1.20.0", compat)).toEqual({ root: activatedRoot, version: "1.21.0", isOverride: true });
    expect(resolveActiveRuntime(dir, bundled, "1.20.0", "000000000000")).toEqual({ root: bundled, version: "1.20.0", isOverride: false });

    // 热切换回调失败时应自动清理 active-runtime.json，不留下坏状态。
    const failing = new DesktopUpdater({
      currentVersion: "1.20.0", repo, userData: dir, home: join(dir, "home"),
      appBundlePath: null, isPackaged: true, shellCompat: compat, bundledRuntimePath: bundled,
      onHotUpdate: async () => { throw new Error("新后端启动失败"); }, fetchImpl, onBeforeRestart: vi.fn(),
    });
    await failing.checkForUpdates();
    await failing.downloadUpdate();
    expect(await failing.installUpdate()).toMatchObject({ ok: false, error: "新后端启动失败" });
    expect(resolveActiveRuntime(dir, bundled, "1.20.0", compat)).toEqual({ root: bundled, version: "1.20.0", isOverride: false });
  });
});
