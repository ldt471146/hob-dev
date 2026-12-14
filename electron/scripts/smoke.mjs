// Exercise the actual app (or a mounted DMG) without touching the user's Hob or Chromium profile.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { _electron } from "playwright-core";

const bundle = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL("../out/mac-arm64/Hob.app", import.meta.url));
const executablePath = join(bundle, "Contents/MacOS/Hob");
const runtimeResources = join(bundle, "Contents/Resources/runtime");
const scratch = await realpath(await mkdtemp(join(tmpdir(), "hob desktop smoke ")));
const profile = join(scratch, "profile");
const home = join(scratch, "home");
const env = { HOME: home, CFFIXED_USER_HOME: home, TMPDIR: scratch, SHELL: "/bin/sh", PATH: "/usr/bin:/bin",
  HOB_HOME: join(scratch, "data"), HOB_HOST: "127.0.0.1", HOB_PORT: "0" };
const args = [`--user-data-dir=${profile}`, "--use-mock-keychain"];
let app;
let external;

async function launch() {
  app = await _electron.launch({ executablePath, args, cwd: scratch, env, timeout: 45_000 });
  const page = await app.firstWindow({ timeout: 50_000 });
  await page.locator("html.macos-app .app").waitFor({ timeout: 30_000 });
  const url = new URL(page.url()).origin;
  assert.equal((await fetch(url + "/api/me")).status, 401);
  assert.equal(await page.evaluate(async () => (await (await fetch("/api/me")).json()).ok), true);
  assert.match(await (await fetch(url)).text(), /<title>Hob<\/title>/i);
  const [cookie] = await app.context().cookies(url);
  assert.ok(cookie?.name === "hob" && cookie.httpOnly && cookie.sameSite === "Lax");
  return { page, url };
}

const occupied = createServer((_req, res) => res.writeHead(404).end());
try {
  await mkdir(home);
  occupied.listen(0, "127.0.0.1");
  await once(occupied, "listening");
  env.HOB_PORT = String(occupied.address().port);
  const { page, url } = await launch();
  assert.notEqual(new URL(url).port, env.HOB_PORT);
  assert.equal(await app.evaluate(({ app }) => app.isPackaged && process.arch === "arm64" && process.versions.node.startsWith("22.")), true);
  assert.equal(await app.evaluate(({ app }) => app.getPath("userData")), profile);
  assert.equal(await realpath(await app.evaluate(({ app }) => app.getPath("home"))), home);
  assert.equal(await page.evaluate(() => typeof window.require), "undefined");

  // First-launch desktop bridge, onboarding auto-open, persistence, and updater card in packaged app.
  const desktopEnv = await page.evaluate(() => window.hobDesktop.getEnvironment());
  assert.equal(desktopEnv.releaseRepo, "ldt471146/hob-dev");
  assert.equal(desktopEnv.homeDir, env.HOB_HOME);
  const initialPrefs = await page.evaluate(() => window.hobDesktop.getPrefs());
  assert.equal(initialPrefs.onboardingDone, false);
  const updateInit = await page.evaluate(() => window.hobDesktop.getUpdateState());
  assert.equal(updateInit.repo, "ldt471146/hob-dev");
  await page.locator(".ob-backdrop").waitFor({ timeout: 10_000 });
  await page.locator(".ob-step").last().click();
  await page.locator(".ob-style-card input").fill("Smoke test");
  await page.route("**/api/settings", route => route.request().method() === "PUT"
    ? route.fulfill({ status: 503, json: { error: "Test save failure" } }) : route.continue());
  await page.locator(".ob-foot .hob-btn-primary").click();
  await page.locator(".ob-foot [role=alert]").waitFor();
  assert.equal((await page.evaluate(() => window.hobDesktop.getPrefs())).onboardingDone, false);
  await page.unroute("**/api/settings");
  await page.locator(".ob-foot .hob-btn-primary").click();
  await page.locator(".ob-backdrop").waitFor({ state: "detached", timeout: 10_000 });
  assert.equal((await page.evaluate(() => window.hobDesktop.getPrefs())).onboardingDone, true);

  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items[0].submenu.items.find(i => i.accelerator === "CmdOrCtrl+,").click());
  await page.waitForURL("**/#/settings**");
  await page.evaluate(() => window.hobDesktop.setTheme("dark"));
  assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), "dark");
  await page.goto(`${url}/#/settings/about`);
  await page.locator(".du-card").waitFor({ timeout: 10_000 });

  // Cancel and select use the same IPC path as the real native chooser.
  await app.evaluate(({ dialog }) => { dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] }); });
  assert.equal(await page.evaluate(() => window.hobDesktop.pickDirectory()), null);
  await app.evaluate(({ dialog }, path) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] }); }, scratch);
  assert.equal(await page.evaluate(() => window.hobDesktop.pickDirectory()), scratch);
  await page.goto(url);
  await page.locator(".side-top button[aria-haspopup=menu]").click();
  await page.getByRole("menuitem").first().click();
  const form = page.locator(".assistant-create");
  await form.locator(".disclosure-row").click();
  await form.locator(".desktop-directory button").click();
  await page.waitForFunction(path => document.querySelector('.assistant-create input[name="cwd"]')?.value === path, scratch);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false);
  assert.equal((await fetch(url + "/api/me")).status, 401);
  await promisify(execFile)(executablePath, args, { cwd: scratch, env, timeout: 10_000 });
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), true);
  assert.equal(await form.locator('input[name="cwd"]').inputValue(), scratch);
  await app.close();
  app = undefined;
  const bounds = JSON.parse(await readFile(join(profile, "window-state.json"), "utf8"));
  assert.ok(bounds.width >= 960 && bounds.height >= 620);
  await assert.rejects(fetch(url + "/api/me"));
  console.log("PASS managed backend, authenticated renderer, settings, theme, picker, hide, second launch and graceful quit");

  // 运行时归档在首次启动时解到 userData，这里按归档指纹找到解压目录。
  const runtimeInfo = JSON.parse(await readFile(join(runtimeResources, "shell-compat.json"), "utf8"));
  const runtime = join(profile, "runtime", runtimeInfo.shellCompat, runtimeInfo.archiveSha256.slice(0, 16));
  // Run the bundled backend with only system tools and the packaged Node fallback.
  const configPath = join(env.HOB_HOME, "system/config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.port = Number(new URL(url).port);
  await writeFile(configPath, JSON.stringify(config));
  delete env.HOB_PORT;
  external = spawn(executablePath, ["--max-old-space-size=384", "electron/dist/backend.mjs"], {
    cwd: runtime, env: { ...env, ELECTRON_RUN_AS_NODE: "1", HOB_DESKTOP_EXE: executablePath, PATH: env.PATH + ":" + join(runtime, "bin") },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const signal = AbortSignal.timeout(45_000);
  const [ready] = await Promise.race([
    once(external, "message", { signal }),
    once(external, "exit", { signal }).then(([code]) => { throw new Error(`Backend exited with ${code}`); }),
  ]);
  assert.equal(ready.port, config.port);
  const attached = await launch();
  assert.equal(attached.url, `http://127.0.0.1:${ready.port}`);
  await app.close();
  app = undefined;
  assert.equal((await fetch(attached.url + "/api/me")).status, 401);
  console.log("PASS external backend attached, still responding after app quit");
} finally {
  occupied.close();
  if (app) await app.close();
  if (external?.pid && external.exitCode === null && external.signalCode === null) {
    const closed = once(external, "exit");
    const timer = setTimeout(() => external.kill("SIGKILL"), 5000);
    external.kill("SIGTERM");
    try { await closed; } finally { clearTimeout(timer); }
  }
  await rm(scratch, { recursive: true, force: true });
}
