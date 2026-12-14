// 桌面端启动时清理升级残留：
// 1. userData/runtime-updates 下旧版本的热更新 runtime 解压目录（只留当前正在用的那份）；
// 2. userData/updates 下过期的下载缓存（.part、旧安装包/轻量包、macOS 升级 staging 目录）；
// 3. 安装目录 resources/runtime 里上一版留下、这一版已经不需要的文件（按打包时生成的 runtime-manifest.json 比对）；
// 4. Windows 安装目录 locales/ 下多余的 Chromium 语言包（只留 en-US、zh-CN、zh-TW）。
// 只动上面这些明确的位置，不碰 HOB_HOME（%USERPROFILE%\.hob）里的业务数据，也不碰 userData 里的窗口状态、偏好、日志。
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

export const DEFAULT_KEEP_LOCALES = ["en-US", "zh-CN", "zh-TW"] as const;

const INSTALLER_FILE = /^Hob-.*\.(?:exe|dmg|zip|blockmap)$/i;
const KNOWN_TEMP_FILES = ["active-runtime.json.tmp", "window-state.json.tmp", "desktop-prefs.json.tmp"];

export interface UpgradeCleanupOptions {
  /** 当前正在用的热更新 runtime 目录；其余 runtime-updates 下的目录都删掉 */
  keepRuntimeRoot?: string;
  /** 安装包里的 resources/runtime 与打包时生成的运行时文件清单 */
  bundledRuntime?: { root: string; manifestPath: string };
  /** 安装目录（Windows 上是 Hob.exe 所在目录），用来清理多余语言包 */
  installDir?: string;
  platform?: NodeJS.Platform;
  keepLocales?: readonly string[];
  log?: (line: string) => void;
}

export interface UpgradeCleanupResult {
  removed: string[];
  freedBytes: number;
  errors: string[];
}

interface Removed { removed: string[]; bytes: number; }

function pathSize(path: string): number {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return 0;
    if (!stat.isDirectory()) return stat.size;
    let total = 0;
    for (const name of readdirSync(path)) total += pathSize(join(path, name));
    return total;
  } catch {
    return 0;
  }
}

function removePath(path: string): number {
  const bytes = pathSize(path);
  try {
    // Windows 上刚退出的进程/杀毒软件可能还占着文件，rmSync 自带退避重试
    rmSync(path, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
  } catch (error) {
    try {
      if (lstatSync(path).isSymbolicLink()) unlinkSync(path);
      else throw error;
    } catch {
      throw error;
    }
  }
  return bytes;
}

function comparable(path: string, platform: NodeJS.Platform): string {
  const full = resolve(path);
  return platform === "win32" ? full.toLowerCase() : full;
}

function cleanupRuntimeUpdates(userData: string, keepRoot: string | undefined, platform: NodeJS.Platform): Removed {
  const root = join(userData, "runtime-updates");
  const result: Removed = { removed: [], bytes: 0 };
  if (!existsSync(root)) return result;
  const keep = keepRoot ? comparable(keepRoot, platform) : undefined;
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    if (keep && comparable(path, platform) === keep) continue;
    result.bytes += removePath(path);
    result.removed.push(path);
  }
  return result;
}

function cleanupUpdatesCache(userData: string): Removed {
  const root = join(userData, "updates");
  const result: Removed = { removed: [], bytes: 0 };
  if (!existsSync(root)) return result;
  for (const name of readdirSync(root)) {
    const obsolete = name.endsWith(".part") || name.startsWith("staging-") || INSTALLER_FILE.test(name);
    if (!obsolete) continue;
    const path = join(root, name);
    result.bytes += removePath(path);
    result.removed.push(path);
  }
  return result;
}

function cleanupTempFiles(userData: string): Removed {
  const result: Removed = { removed: [], bytes: 0 };
  for (const name of KNOWN_TEMP_FILES) {
    const path = join(userData, name);
    if (!existsSync(path)) continue;
    result.bytes += removePath(path);
    result.removed.push(path);
  }
  return result;
}

/** 按清单删掉 resources/runtime 里不在当前版本清单中的旧文件，并清掉变空的目录。 */
function pruneBundledRuntime(root: string, manifestPath: string): Removed {
  const result: Removed = { removed: [], bytes: 0 };
  if (!existsSync(root)) return result;
  const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as { files?: unknown };
  const files = Array.isArray(raw?.files) && raw.files.every((file) => typeof file === "string") ? raw.files as string[] : null;
  // 旧布局清单包含 package.json；1.24.4 起 resources/runtime 只有 runtime.tar.zst + shell-compat.json。
  const valid = files && (files.includes("package.json") || (files.includes("runtime.tar.zst") && files.includes("shell-compat.json")));
  if (!valid) {
    throw new Error(`运行时清单无效：${manifestPath}`);
  }
  const keep = new Set(files);
  const walk = (dir: string): boolean => {
    let hasEntries = false;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      const rel = relative(root, path).split(sep).join("/");
      if (stat.isDirectory()) {
        const has = walk(path);
        if (!has) rmSync(path, { recursive: true, force: true });
        else hasEntries = true;
      } else if (!keep.has(rel)) {
        result.bytes += removePath(path);
        result.removed.push(path);
      } else {
        hasEntries = true;
      }
    }
    return hasEntries;
  };
  walk(root);
  return result;
}

/** Windows 安装目录 locales/ 下只保留配置过的语言包。 */
function pruneStaleLocales(installDir: string, keepLocales: readonly string[]): Removed {
  const dir = join(installDir, "locales");
  const result: Removed = { removed: [], bytes: 0 };
  if (!existsSync(dir)) return result;
  const allowed = new Set(keepLocales);
  for (const name of readdirSync(dir)) {
    if (!/\.pak$/i.test(name)) continue;
    if (allowed.has(name.replace(/\.pak$/i, ""))) continue;
    const path = join(dir, name);
    result.bytes += removePath(path);
    result.removed.push(path);
  }
  return result;
}

/**
 * 清理桌面端升级残留。每一步单独 try/catch：某一项失败（比如文件正被占用）不能影响其他项和启动。
 */
export function cleanupUpgradeLeftovers(userData: string, options: UpgradeCleanupOptions = {}): UpgradeCleanupResult {
  const platform = options.platform ?? process.platform;
  const result: UpgradeCleanupResult = { removed: [], freedBytes: 0, errors: [] };
  const run = (label: string, task: () => Removed) => {
    try {
      const done = task();
      result.removed.push(...done.removed);
      result.freedBytes += done.bytes;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.errors.push(`${label}: ${message}`);
      options.log?.(`清理升级残留失败（${label}）：${message}`);
    }
  };
  run("runtime-updates", () => cleanupRuntimeUpdates(userData, options.keepRuntimeRoot, platform));
  run("updates", () => cleanupUpdatesCache(userData));
  run("temp", () => cleanupTempFiles(userData));
  if (options.bundledRuntime) {
    const bundled = options.bundledRuntime;
    run("bundled-runtime", () => pruneBundledRuntime(bundled.root, bundled.manifestPath));
  }
  if (platform === "win32" && options.installDir) {
    const installDir = options.installDir;
    const keepLocales = options.keepLocales ?? DEFAULT_KEEP_LOCALES;
    run("locales", () => pruneStaleLocales(installDir, keepLocales));
  }
  return result;
}
