import { app } from "electron";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { renameSyncWithRetry } from "../../server/src/fs-retry.ts";
import { join } from "node:path";
import { SHORTCUT_UNAVAILABLE, type DesktopPrefs } from "../../web/src/desktop-bridge.ts";

const defaults: DesktopPrefs = { onboardingDone: false, openAtLogin: false, closeToTray: true, globalShortcut: "Alt+Space" };

export function normalizeGlobalShortcut(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const shortcut = raw.trim();
  return shortcut.length <= 64 ? shortcut : undefined;
}

function applyPatch(base: DesktopPrefs, raw: unknown): DesktopPrefs {
  const prefs = { ...base };
  if (!raw || typeof raw !== "object") return prefs;
  for (const key of Object.keys(defaults) as (keyof DesktopPrefs)[]) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = (raw as Record<string, unknown>)[key];
    if (key === "globalShortcut") prefs.globalShortcut = normalizeGlobalShortcut(value) ?? base.globalShortcut;
    else if (typeof value === "boolean") prefs[key] = value;
  }
  return prefs;
}

export function normalizeDesktopPrefs(raw: unknown): DesktopPrefs {
  return applyPatch(defaults, raw);
}

const prefsPath = () => join(app.getPath("userData"), "desktop-prefs.json");
const supportsLoginItems = () => (process.platform === "darwin" || process.platform === "win32") && app.isPackaged;
const loginOptions = process.platform === "win32" ? { args: ["--hidden"] } : {};

export function getDesktopPrefs(): DesktopPrefs {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(prefsPath(), "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const prefs = normalizeDesktopPrefs(raw);
  if (supportsLoginItems()) prefs.openAtLogin = app.getLoginItemSettings(loginOptions).openAtLogin;
  return prefs;
}

export function setDesktopPrefs(patch: unknown): DesktopPrefs {
  const previous = getDesktopPrefs();
  const prefs = applyPatch(previous, patch);
  if (supportsLoginItems() && previous.openAtLogin !== prefs.openAtLogin) {
    app.setLoginItemSettings({ ...loginOptions, openAtLogin: prefs.openAtLogin });
    prefs.openAtLogin = app.getLoginItemSettings(loginOptions).openAtLogin;
  }
  const path = prefsPath();
  mkdirSync(app.getPath("userData"), { recursive: true });
  rmSync(path + ".tmp", { force: true }); // A previous process may have exited before rename.
  try {
    writeFileSync(path + ".tmp", JSON.stringify(prefs), { mode: 0o600, flag: "wx" });
    renameSyncWithRetry(path + ".tmp", path);
  } finally {
    rmSync(path + ".tmp", { force: true });
  }
  return prefs;
}

/** Keep the previous binding live until both registration and the preference write succeed. */
export function createShortcutBinding(shortcuts: Pick<Electron.GlobalShortcut, "register" | "unregister">, focus: () => void) {
  let current = "";
  function change<T>(raw: unknown, save: () => T): T {
    const next = normalizeGlobalShortcut(raw);
    if (next === undefined) throw new Error(SHORTCUT_UNAVAILABLE);
    if (next === current) return save();
    if (next) {
      let registered = false;
      try { registered = shortcuts.register(next, focus); }
      catch { /* Electron throws for invalid accelerators. */ }
      if (!registered) throw new Error(SHORTCUT_UNAVAILABLE);
    }
    let result: T;
    try { result = save(); }
    catch (error) {
      if (next) shortcuts.unregister(next);
      throw error;
    }
    if (current) shortcuts.unregister(current);
    current = next;
    return result;
  }
  return { change, status(prefs: DesktopPrefs): DesktopPrefs {
    return prefs.globalShortcut === current ? prefs : { ...prefs, globalShortcutUnavailable: true };
  } };
}
