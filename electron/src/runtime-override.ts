// 管理轻量业务热更新包（~2.5MB）：解压到 userData、软链复用内置 node_modules/bin、校验版本与失败自动回滚。
import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { renameSyncWithRetry } from "../../server/src/fs-retry.ts";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { join, resolve, sep, win32 } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

export interface ActiveRuntimeRecord {
  version: string;
  root: string;
  shellCompat: string;
}

const activeFile = (userData: string) => join(userData, "active-runtime.json");
const updatesRoot = (userData: string) => join(userData, "runtime-updates");

export function readBundledShellCompat(bundledRuntime: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(join(bundledRuntime, "shell-compat.json"), "utf8"));
    return typeof raw?.shellCompat === "string" && /^[0-9a-f]{12}$/.test(raw.shellCompat) ? raw.shellCompat : null;
  } catch {
    return null;
  }
}

function hasRequiredRuntimeFiles(dir: string): boolean {
  return existsSync(join(dir, "package.json"))
    && existsSync(join(dir, "electron/dist/backend.mjs"))
    && existsSync(join(dir, "dist/web/index.html"))
    && (existsSync(join(dir, "electron/dist/server-main.mjs"))
      ? ["electron/dist/lore-entry.mjs", "server/src/script-tools-preload.mjs", "server/src/provider-host.mjs", "server/src/hacker-instructions.md"]
        .every(path => existsSync(join(dir, path)))
      : existsSync(join(dir, "server/src/main.ts")))
    && existsSync(join(dir, "node_modules"));
}

function parseVersion(raw: string): [number, number, number] | null {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(raw.trim());
  if (!m) return null;
  const parts: [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return parts.every(Number.isSafeInteger) ? parts : null;
}

function isNewer(candidate: string, base: string): boolean {
  const a = parseVersion(candidate), b = parseVersion(base);
  if (!a || !b) return false;
  for (const i of [0, 1, 2]) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export function resolveActiveRuntime(
  userData: string,
  bundledRuntime: string,
  bundledVersion: string,
  shellCompat: string | null,
): { root: string; version: string; isOverride: boolean } {
  const fallback = { root: bundledRuntime, version: bundledVersion, isOverride: false };
  if (!shellCompat) return fallback;
  const file = activeFile(userData);
  if (!existsSync(file)) return fallback;
  try {
    const record = JSON.parse(readFileSync(file, "utf8")) as Partial<ActiveRuntimeRecord>;
    const baseDir = resolve(updatesRoot(userData));
    const targetDir = typeof record.root === "string" ? resolve(record.root) : "";
    if (
      typeof record.version === "string"
      && record.shellCompat === shellCompat
      && isNewer(record.version, bundledVersion)
      && targetDir.startsWith(baseDir + sep)
      && hasRequiredRuntimeFiles(targetDir)
    ) {
      return { root: targetDir, version: record.version, isOverride: true };
    }
  } catch { /* fall through and clean stale record */ }
  rmSync(file, { force: true });
  return fallback;
}

export function clearActiveRuntime(userData: string): void {
  rmSync(activeFile(userData), { force: true });
}

export function isSafeZipEntry(name: string) {
  return !win32.parse(name).root && !name.split(/[/\\]/).includes("..");
}

export async function activateRuntimeBundle(
  zipPath: string,
  expectedVersion: string,
  shellCompat: string,
  userData: string,
  bundledRuntime: string,
): Promise<{ root: string; version: string }> {
  const windows = process.platform === "win32";
  const entries = windows
    ? await execute("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      "Add-Type -AssemblyName System.IO.Compression.FileSystem; $z=[System.IO.Compression.ZipFile]::OpenRead($env:HOB_ZIP_SRC); try { $z.Entries | ForEach-Object { $_.FullName } } finally { $z.Dispose() }",
    ], { maxBuffer: 8 * 1024 * 1024, env: { ...process.env, HOB_ZIP_SRC: zipPath } })
    : await execute("/usr/bin/unzip", ["-Z1", zipPath], { maxBuffer: 8 * 1024 * 1024 });
  if (!entries.stdout.split(/\r?\n/).every(isSafeZipEntry)) {
    throw new Error("ZIP 包含不安全的文件路径");
  }
  const baseDir = updatesRoot(userData);
  await mkdir(baseDir, { recursive: true, mode: 0o700 });
  const targetDir = await mkdtemp(join(baseDir, `v${expectedVersion}-`));
  try {
    if (windows) {
      await execute("powershell.exe", [
        "-NoProfile", "-NonInteractive", "-Command",
        "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:HOB_ZIP_SRC, $env:HOB_ZIP_DST)",
      ], { env: { ...process.env, HOB_ZIP_SRC: zipPath, HOB_ZIP_DST: targetDir } });
    } else {
      await execute("/usr/bin/ditto", ["-xk", zipPath, targetDir]);
    }
    const pkg = JSON.parse(await readFile(join(targetDir, "package.json"), "utf8"));
    if (pkg?.version !== expectedVersion) throw new Error("更新包的应用版本与 Release 不一致");
    // 确保复用内置 node_modules 和 bin（不信任压缩包自带的同名条目）。
    await rm(join(targetDir, "node_modules"), { recursive: true, force: true });
    await rm(join(targetDir, "bin"), { recursive: true, force: true });
    const linkType = windows ? "junction" : "dir";
    await symlink(join(bundledRuntime, "node_modules"), join(targetDir, "node_modules"), linkType);
    if (existsSync(join(bundledRuntime, "bin"))) {
      await symlink(join(bundledRuntime, "bin"), join(targetDir, "bin"), linkType);
    }
    if (!hasRequiredRuntimeFiles(targetDir)) throw new Error("轻量更新包缺少必要运行文件");

    const file = activeFile(userData);
    const tmp = `${file}.tmp`;
    const record: ActiveRuntimeRecord = { version: expectedVersion, root: targetDir, shellCompat };
    writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n", { mode: 0o600 });
    renameSyncWithRetry(tmp, file);
    return { root: targetDir, version: expectedVersion };
  } catch (error) {
    await rm(targetDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function pruneRuntimeUpdates(userData: string, keepRoot: string): Promise<void> {
  const baseDir = updatesRoot(userData);
  if (!existsSync(baseDir)) return;
  const keep = resolve(keepRoot);
  for (const item of await readdir(baseDir)) {
    const full = resolve(join(baseDir, item));
    if (full !== keep) await rm(full, { recursive: true, force: true }).catch(() => {});
  }
}
