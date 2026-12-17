// 本地数据备份与一键恢复。
//
// 备份放在 HOB_HOME/backups/<id>/（manifest.json + data/），只包含重要数据：
// assistants / groups / knowledge / skills / system 配置等；cache、logs、client、
// worktrees（任务用的 git 工作树，可重建）、助手/任务的临时工作目录和临时文件排除。
// 备份、校验、恢复都用异步流式 I/O，避免生产量级（GB）数据长时间阻塞事件循环。
// 恢复前自动留一份当前状态的安全备份（kind: safety）；恢复成功后写「待重启」标记，
// 由 systemd / Docker / Electron 拉起，检测不到重启方式时保持待重启、拒绝写入直到手动重启。
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, type Dirent } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { Cron } from "croner";
import type { BackupKind, BackupListResult, BackupSettings, BackupView } from "../../shared/backups.ts";
import { t } from "../../shared/i18n.ts";
import type { HobRuntime } from "./runtime.ts";

const DIR = "backups";
const VERSION = 1;
const DEFAULT_RETENTION = 7;
const DEFAULT_DAILY_TIME = "03:30";
const SETTINGS = "backup-settings.json";
const RESTORE_STATE = ".hob-restore-state.json";
const STAGE_PREFIX = ".hob-backup-restore-stage-";
const ROLLBACK_PREFIX = ".hob-backup-rollback-";
const EXCLUDED_ROOTS = new Set([DIR, "cache", "logs", "client", "worktrees", ".git", RESTORE_STATE]);
const EXCLUDED_FILES = new Set([".DS_Store", "Thumbs.db"]);
const EXCLUDED_PATHS = new Set(["system/hobpack-staging", "system/hobpack-quarantine"]);
/** 可重建的临时工作目录：不进入备份，manifest 里也记下来。 */
export const BACKUP_EXCLUDED_PATTERNS = ["assistants/*/work", "assistants/*/jobs/*/work"] as const;
const MAX_SAFETY_BACKUPS = 1;
const COPY_CHUNK_BYTES = 1024 * 1024;
const YIELD_EVERY_CHUNKS = 16;
const YIELD_EVERY_FILES = 32;
const ID = /^hob-backup-\d{8}T\d{6}Z-[a-f0-9]{8}$/;
const locks = new Set<string>();
const activeWriters = new Map<string, number>();

interface ManifestFile { path: string; size: number; sha256: string }
interface Manifest {
  version: 1;
  id: string;
  kind: BackupKind;
  createdAt: string;
  fileCount: number;
  sizeBytes: number;
  files: ManifestFile[];
  skippedSymlinks?: number;
  excluded?: string[];
}
interface DiskSettings { retentionCount?: number; dailyTime?: string }
interface ScannedFile { path: string; size: number }
interface ScanResult { files: ScannedFile[]; skippedSymlinks: number }
interface WalkOptions {
  skip?: (rel: string, name: string) => boolean;
  symlinks: "skip" | "reject";
  hash: boolean;
  skippedSymlinks?: { count: number };
}

export class BackupError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export function backupDir(home: string): string { return join(home, DIR); }
export function restoreStatePath(home: string): string { return join(home, RESTORE_STATE); }

/** 备份排除规则：assistants/<id>/work 与 assistants/<id>/jobs/<jobId>/work 整棵目录。 */
export function isExcludedBackupPath(rel: string): boolean {
  const parts = rel.split("/");
  if (parts[0] !== "assistants") return false;
  if (parts.length >= 3 && parts[2] === "work") return true;
  if (parts.length >= 5 && parts[2] === "jobs" && parts[4] === "work") return true;
  return false;
}

/** 当前能否自动重启：Electron（IPC）、systemd、pm2、Docker（compose 默认 restart）或显式打开开关。 */
export function canAutoRestart(): boolean {
  return typeof process.send === "function"
    || Boolean(process.env.INVOCATION_ID)
    || process.env.pm_id !== undefined
    || existsSync("/.dockerenv")
    || process.env.HOB_RESTART_ON_EXIT === "1";
}

export function isRestoreLocked(home: string): boolean {
  if (locks.has(resolve(home))) return true;
  const state = readRestoreState(home);
  return state?.state === "restoring" || state?.state === "pending-restart";
}

export function hasConcurrentBackupWrites(home: string, allowed = 0): boolean {
  return (activeWriters.get(resolve(home)) ?? 0) > allowed;
}

export function beginBackupAwareWrite(home: string): void {
  const key = resolve(home);
  activeWriters.set(key, (activeWriters.get(key) ?? 0) + 1);
}

export function endBackupAwareWrite(home: string): void {
  const key = resolve(home);
  const count = (activeWriters.get(key) ?? 1) - 1;
  if (count <= 0) activeWriters.delete(key);
  else activeWriters.set(key, count);
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

async function pathExists(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function settings(home: string): Promise<BackupSettings> {
  const path = join(home, "system", SETTINGS);
  let saved: DiskSettings = {};
  try { saved = JSON.parse(await readFile(path, "utf8")) as DiskSettings; } catch { /* defaults */ }
  let timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  try {
    const userSettings = JSON.parse(await readFile(join(home, "system", "settings.json"), "utf8")) as { settings?: { general?: { timezone?: unknown } } };
    if (typeof userSettings.settings?.general?.timezone === "string" && userSettings.settings.general.timezone) timezone = userSettings.settings.general.timezone;
  } catch { /* use host local timezone */ }
  return {
    retentionCount: Number.isInteger(saved.retentionCount) && saved.retentionCount! >= 1 && saved.retentionCount! <= 365 ? saved.retentionCount! : DEFAULT_RETENTION,
    dailyTime: typeof saved.dailyTime === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(saved.dailyTime) ? saved.dailyTime : DEFAULT_DAILY_TIME,
    timezone,
  };
}

async function saveSettings(home: string, next: BackupSettings): Promise<void> {
  const dir = join(home, "system");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, SETTINGS);
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ retentionCount: next.retentionCount, dailyTime: next.dailyTime }, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}

/** 流式拷贝单个文件（按 1 MiB 分块）；需要时边拷边算 sha256，长文件期间定期让出事件循环。 */
async function copyFileStreaming(from: string, to: string, hashOutput: boolean): Promise<{ size: number; sha256?: string }> {
  const info = await lstat(from);
  if (info.isSymbolicLink() || !info.isFile()) throw new BackupError(400, "BACKUP_SYMLINK", t("备份数据包含符号链接，已拒绝：{path}", { path: from }));
  const source = await open(from, "r");
  let dest: Awaited<ReturnType<typeof open>> | undefined;
  const hash = hashOutput ? createHash("sha256") : undefined;
  let size = 0;
  try {
    dest = await open(to, "wx", info.mode & 0o777);
    const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let chunks = 0;
    for (;;) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      hash?.update(chunk);
      let written = 0;
      while (written < bytesRead) {
        const { bytesWritten } = await dest.write(buffer, written, bytesRead - written, null);
        if (bytesWritten <= 0) throw new Error("写入备份文件失败");
        written += bytesWritten;
      }
      size += bytesRead;
      chunks += 1;
      if (chunks % YIELD_EVERY_CHUNKS === 0) await yieldToEventLoop();
    }
    await dest.utimes(info.atime, info.mtime);
    return { size, ...(hash ? { sha256: hash.digest("hex") } : {}) };
  } finally {
    await dest?.close().catch(() => undefined);
    await source.close().catch(() => undefined);
  }
}

/** 流式计算文件 sha256；大文件分块读并定期让出事件循环。 */
async function sha256File(path: string): Promise<string> {
  const handle = await open(path, "r");
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  let chunks = 0;
  try {
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      chunks += 1;
      if (chunks % YIELD_EVERY_CHUNKS === 0) await yieldToEventLoop();
    }
    return hash.digest("hex");
  } finally { await handle.close().catch(() => undefined); }
}

/** 备份时跳过的内部文件：可重建工作目录、原子写临时文件、本功能自己的临时目录、系统垃圾文件。 */
function skipInBackup(rel: string, name: string): boolean {
  if (isExcludedBackupPath(rel)) return true;
  if (EXCLUDED_FILES.has(name) || name.endsWith(".tmp") || name.startsWith(".hob-backup-")) return true;
  return [...EXCLUDED_PATHS].some((path) => rel === path || rel.startsWith(`${path}/`));
}

/** 递归收集文件；备份扫描遇到软链跳过并记数，校验备份时遇到软链直接拒绝。 */
async function walkFiles(root: string, current: string, out: ManifestFile[], options: WalkOptions): Promise<void> {
  const entries = await readdir(current, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const source = join(current, entry.name);
    const rel = relative(root, source).split(sep).join("/");
    if (options.skip?.(rel, entry.name)) continue;
    const stat = await lstat(source);
    if (stat.isSymbolicLink()) {
      if (options.symlinks === "reject") throw new BackupError(400, "BACKUP_SYMLINK", t("备份数据包含符号链接，已拒绝：{path}", { path: rel }));
      if (options.skippedSymlinks) options.skippedSymlinks.count += 1;
      continue;
    }
    if (stat.isDirectory()) await walkFiles(root, source, out, options);
    else if (stat.isFile()) out.push({ path: rel, size: stat.size, ...(options.hash ? { sha256: await sha256File(source) } : { sha256: "" }) });
  }
}

async function collectFiles(root: string, options: WalkOptions): Promise<ManifestFile[]> {
  const out: ManifestFile[] = [];
  await walkFiles(root, root, out, options);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** 扫描 HOB_HOME 里要备份的文件（只列路径和大小；软链跳过并记数）。 */
async function scan(home: string): Promise<ScanResult> {
  const out: ScannedFile[] = [];
  let skippedSymlinks = 0;
  const entries = await readdir(home, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (EXCLUDED_ROOTS.has(entry.name) || entry.name.startsWith("backup-v1-") || entry.name.startsWith(".hob-backup-") || entry.name.endsWith(".tmp") || EXCLUDED_FILES.has(entry.name)) continue;
    const source = join(home, entry.name);
    const stat = await lstat(source);
    if (stat.isSymbolicLink()) { skippedSymlinks += 1; continue; }
    if (stat.isDirectory()) {
      const files: ManifestFile[] = [];
      const skipped = { count: 0 };
      await walkFiles(home, source, files, { skip: skipInBackup, symlinks: "skip", hash: false, skippedSymlinks: skipped });
      skippedSymlinks += skipped.count;
      for (const file of files) out.push({ path: file.path, size: file.size });
    } else if (stat.isFile()) out.push({ path: entry.name, size: stat.size });
  }
  return { files: out.sort((a, b) => a.path.localeCompare(b.path)), skippedSymlinks };
}

function dateId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `hob-backup-${stamp}-${randomBytes(4).toString("hex")}`;
}

async function parseManifest(path: string, expectedId?: string): Promise<Manifest | undefined> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) return;
    const raw = JSON.parse(await readFile(path, "utf8")) as Partial<Manifest>;
    if (raw.version !== VERSION || typeof raw.id !== "string" || !ID.test(raw.id) || (expectedId && raw.id !== expectedId)) return;
    if (!(raw.kind === "manual" || raw.kind === "automatic" || raw.kind === "safety")) return;
    if (typeof raw.createdAt !== "string" || !Number.isInteger(raw.fileCount) || !Number.isInteger(raw.sizeBytes) || !Array.isArray(raw.files)) return;
    if (raw.files.some((file) => !file || typeof file.path !== "string" || !file.path || file.path.startsWith("/") || file.path.includes("\\") || file.path.includes("\0") || file.path.split("/").some((part) => !part || part === "." || part === "..") || !Number.isSafeInteger(file.size) || file.size < 0 || typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256))) return;
    if (raw.skippedSymlinks !== undefined && (!Number.isSafeInteger(raw.skippedSymlinks) || raw.skippedSymlinks < 0)) return;
    if (raw.excluded !== undefined && (!Array.isArray(raw.excluded) || raw.excluded.some((item) => typeof item !== "string"))) return;
    return raw as Manifest;
  } catch { return; }
}

function backupView(manifest: Manifest): BackupView { return { id: manifest.id, kind: manifest.kind, state: "ready", createdAt: manifest.createdAt, fileCount: manifest.fileCount, sizeBytes: manifest.sizeBytes }; }

/** 同步读很小的恢复状态文件：写请求中间件每次都要同步判断是否处于恢复锁。 */
function readRestoreState(home: string): BackupListResult["restoreState"] {
  try {
    const raw = JSON.parse(readFileSync(restoreStatePath(home), "utf8")) as { state?: unknown; updatedAt?: unknown; backupId?: unknown };
    if ((raw.state === "restoring" || raw.state === "pending-restart" || raw.state === "error") && typeof raw.updatedAt === "string") {
      return { state: raw.state, updatedAt: raw.updatedAt, ...(typeof raw.backupId === "string" ? { backupId: raw.backupId } : {}) };
    }
  } catch { /* no state */ }
  return undefined;
}

async function writeRestoreState(home: string, state: NonNullable<BackupListResult["restoreState"]>): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const path = restoreStatePath(home);
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}

/** 列出备份；目录不存在时返回空列表，不创建目录（GET 请求无副作用）。 */
export async function listBackups(home: string): Promise<BackupListResult> {
  const root = backupDir(home);
  const backups: BackupView[] = [];
  let entries: Dirent[] = [];
  try { entries = await readdir(root, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !ID.test(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const dir = join(root, entry.name);
    const manifest = await parseManifest(join(dir, "manifest.json"), entry.name);
    if (manifest) backups.push(backupView(manifest));
  }
  backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const restoreState = readRestoreState(home);
  return { backups, settings: await settings(home), ...(restoreState ? { restoreState } : {}) };
}

/** 只裁本功能生成的备份（带合法 manifest、id 匹配格式的目录）；别的文件/目录不动。 */
async function prune(home: string, retention: number, preserveIds: string[] = []): Promise<void> {
  const root = backupDir(home);
  const all = (await listBackups(home)).backups;
  const removable = (backups: BackupView[], keep: number): BackupView[] => {
    const candidates = backups.slice(keep);
    if (!preserveIds.length) return candidates;
    // 同一毫秒创建时按 id 排序可能把刚生成的那份排到后面；恢复中的目标备份也不能被裁掉。
    return candidates.filter((backup) => !preserveIds.includes(backup.id));
  };
  const regular = all.filter((backup) => backup.kind !== "safety");
  for (const backup of removable(regular, retention)) await rm(join(root, backup.id), { recursive: true, force: true });
  const safety = all.filter((backup) => backup.kind === "safety");
  for (const backup of removable(safety, MAX_SAFETY_BACKUPS)) await rm(join(root, backup.id), { recursive: true, force: true });
}

export async function createBackup(home: string, kind: BackupKind = "manual", options: { preserveIds?: string[] } = {}): Promise<BackupView> {
  const root = backupDir(home);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const id = dateId(new Date());
  const temporary = join(root, `.hob-backup-stage-${process.pid}-${randomBytes(4).toString("hex")}`);
  await mkdir(temporary, { mode: 0o700 });
  try {
    const scanned = await scan(home);
    const data = join(temporary, "data");
    await mkdir(data, { mode: 0o700 });
    const files: ManifestFile[] = [];
    let index = 0;
    for (const item of scanned.files) {
      const from = join(home, ...item.path.split("/"));
      const to = join(data, ...item.path.split("/"));
      await mkdir(dirname(to), { recursive: true, mode: 0o700 });
      // 哈希按复制到备份里的那份算：扫描后源文件被改也不会让备份清单对不上
      const copied = await copyFileStreaming(from, to, true);
      files.push({ path: item.path, size: copied.size, sha256: copied.sha256! });
      index += 1;
      if (index % YIELD_EVERY_FILES === 0) await yieldToEventLoop();
    }
    const manifest: Manifest = {
      version: VERSION,
      id,
      kind,
      createdAt: new Date().toISOString(),
      fileCount: files.length,
      sizeBytes: files.reduce((sum, file) => sum + file.size, 0),
      files,
      skippedSymlinks: scanned.skippedSymlinks,
      excluded: [...BACKUP_EXCLUDED_PATTERNS],
    };
    await writeFile(join(temporary, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, join(root, id));
    await prune(home, (await settings(home)).retentionCount, [id, ...(options.preserveIds ?? [])]);
    return backupView(manifest);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}

async function verifyBackup(home: string, id: string): Promise<{ manifest: Manifest; data: string }> {
  if (!id || id.includes("/") || id.includes("\\") || id.includes("..") || id.includes("\0")) throw new BackupError(400, "BACKUP_BAD_ID", t("备份编号无效。"));
  if (!ID.test(id) || basename(id) !== id) throw new BackupError(404, "BACKUP_NOT_FOUND", t("备份不存在或无效。"));
  const root = backupDir(home);
  const dir = join(root, id);
  let dirStat: Awaited<ReturnType<typeof lstat>> | undefined;
  try { dirStat = await lstat(dir); } catch { dirStat = undefined; }
  if (!dirStat) throw new BackupError(404, "BACKUP_NOT_FOUND", t("备份不存在或无效。"));
  if (dirStat.isSymbolicLink()) throw new BackupError(400, "BACKUP_SYMLINK", t("备份目录是符号链接，已拒绝。"));
  if (!dirStat.isDirectory()) throw new BackupError(404, "BACKUP_NOT_FOUND", t("备份不存在或无效。"));
  const manifest = await parseManifest(join(dir, "manifest.json"), id);
  if (!manifest) throw new BackupError(400, "BACKUP_CORRUPT", t("备份清单缺失或损坏。"));
  const data = join(dir, "data");
  let dataStat: Awaited<ReturnType<typeof lstat>> | undefined;
  try { dataStat = await lstat(data); } catch { dataStat = undefined; }
  if (!dataStat || dataStat.isSymbolicLink() || !dataStat.isDirectory()) throw new BackupError(400, "BACKUP_CORRUPT", t("备份数据目录缺失或无效。"));
  let actual: ManifestFile[];
  try { actual = await collectFiles(data, { symlinks: "reject", hash: true }); }
  catch (error) {
    if (error instanceof BackupError) throw new BackupError(400, "BACKUP_CORRUPT", error.code === "BACKUP_SYMLINK" ? t("备份含有不安全的符号链接。") : error.message);
    throw error;
  }
  const expected = [...manifest.files].sort((a, b) => a.path.localeCompare(b.path));
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new BackupError(400, "BACKUP_CORRUPT", t("备份文件与清单不一致。"));
  return { manifest, data };
}

const RESTORE_EXCLUDED = new Set([...EXCLUDED_ROOTS, "backup-v1"]);
const PRESERVED_PATHS = ["system/hobpack-staging", "system/hobpack-quarantine"];

function isManagedRoot(name: string): boolean {
  return !RESTORE_EXCLUDED.has(name) && !name.startsWith("backup-v1-") && !name.startsWith(".hob-backup-");
}

/** 异步递归拷贝目录/文件（流式分块，不跟软链走）。 */
async function copyTree(from: string, to: string): Promise<void> {
  const info = await lstat(from);
  if (info.isSymbolicLink()) throw new BackupError(400, "BACKUP_CORRUPT", t("备份含有不安全的符号链接。"));
  if (info.isDirectory()) {
    await mkdir(to, { recursive: true, mode: 0o700 });
    const entries = await readdir(from);
    entries.sort((a, b) => a.localeCompare(b));
    for (const name of entries) {
      await copyTree(join(from, name), join(to, name));
      await yieldToEventLoop();
    }
  } else if (info.isFile()) {
    await mkdir(dirname(to), { recursive: true, mode: 0o700 });
    await copyFileStreaming(from, to, false);
  }
}

async function preserveRuntimeDirectories(home: string, stage: string): Promise<void> {
  for (const path of PRESERVED_PATHS) {
    const old = join(home, ...path.split("/"));
    if (!(await pathExists(old))) continue;
    const stat = await lstat(old);
    if (stat.isSymbolicLink()) throw new BackupError(400, "BACKUP_SYMLINK", t("恢复目标是符号链接，拒绝覆盖：{path}", { path }));
    const target = join(stage, ...path.split("/"));
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyTree(old, target);
  }
}

async function applySnapshot(home: string, source: string, id: string): Promise<void> {
  const stage = join(home, `${STAGE_PREFIX}${id}`);
  const rollback = join(backupDir(home), `${ROLLBACK_PREFIX}${id}`);
  await mkdir(stage, { mode: 0o700 });
  await mkdir(rollback, { mode: 0o700 });
  const replaced: string[] = [];
  try {
    const sourceEntries = await readdir(source);
    for (const name of sourceEntries) {
      const from = join(source, name);
      const stat = await lstat(from);
      if (stat.isSymbolicLink()) throw new BackupError(400, "BACKUP_CORRUPT", t("备份含有不安全的符号链接。"));
      await copyTree(from, join(stage, name));
    }
    await preserveRuntimeDirectories(home, stage);
    const homeNames = await readdir(home);
    const names = new Set([...homeNames.filter(isManagedRoot), ...sourceEntries]);
    for (const name of names) {
      const old = join(home, name);
      const fresh = join(stage, name);
      let oldStat: Awaited<ReturnType<typeof lstat>> | undefined;
      try { oldStat = await lstat(old); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (oldStat?.isSymbolicLink()) throw new BackupError(400, "BACKUP_SYMLINK", t("恢复目标是符号链接，拒绝覆盖：{path}", { path: name }));
      if (oldStat) await rename(old, join(rollback, name));
      replaced.push(name);
      if (await pathExists(fresh)) await rename(fresh, old);
      await yieldToEventLoop();
    }
  } catch (error) {
    for (const name of replaced.reverse()) {
      await rm(join(home, name), { recursive: true, force: true });
      const saved = join(rollback, name);
      if (await pathExists(saved)) await rename(saved, join(home, name));
    }
    throw error;
  } finally {
    await rm(stage, { recursive: true, force: true });
    await rm(rollback, { recursive: true, force: true });
  }
}

export function backupRuntimeBusy(runtime: HobRuntime): boolean {
  return runtime.store.jobs().some((job) => job.status === "running" || job.status === "waiting" || job.status === "queued")
    || runtime.store.assistants().some((assistant) => runtime.router.isBusy(assistant.id))
    || runtime.store.groups().some((group) => runtime.router.busyMembers(group.id).length > 0);
}

export async function restoreBackup(runtime: HobRuntime, id: string, options: { onRestart: () => void; restartMode?: boolean }): Promise<{ restored: BackupView; safetyBackup: BackupView; restartScheduled: boolean; pendingRestart: boolean }> {
  const home = runtime.home;
  const key = resolve(home);
  if (locks.has(key)) throw new BackupError(409, "BACKUP_RESTORE_BUSY", t("已有恢复正在进行。"));
  if (backupRuntimeBusy(runtime)) {
    const jobsBusy = runtime.store.jobs().some((job) => job.status === "running" || job.status === "waiting" || job.status === "queued");
    if (jobsBusy) throw new BackupError(409, "BACKUP_RUNTIME_BUSY", t("有任务正在运行、排队或等待回复，请全部结束后再恢复。"));
    if (runtime.store.assistants().some((assistant) => runtime.router.isBusy(assistant.id))) throw new BackupError(409, "BACKUP_RUNTIME_BUSY", t("有助手正在回复，请等这一轮结束后再恢复。"));
    throw new BackupError(409, "BACKUP_RUNTIME_BUSY", t("群里有助手正在回复，请等这一轮结束后再恢复。"));
  }
  if ((activeWriters.get(key) ?? 0) > 1) throw new BackupError(409, "BACKUP_RUNTIME_BUSY", t("有写入操作正在完成，请稍后再恢复。"));
  // 异步校验/复制期间也要挡住并发恢复，锁要在第一个 await 之前拿到
  locks.add(key);
  let routinesStopped = false;
  let applied = false;
  let manifest: Manifest;
  let safetyBackup: BackupView;
  try {
    const verified = await verifyBackup(home, id);
    manifest = verified.manifest;
    runtime.routines.stop();
    routinesStopped = true;
    safetyBackup = await createBackup(home, "safety", { preserveIds: [id] });
    await writeRestoreState(home, { state: "restoring", updatedAt: new Date().toISOString(), backupId: safetyBackup.id });
    await applySnapshot(home, verified.data, safetyBackup.id);
    applied = true;
    await writeRestoreState(home, { state: "pending-restart", updatedAt: new Date().toISOString(), backupId: id });
  } catch (error) {
    if (!applied) {
      await rm(restoreStatePath(home), { force: true }).catch(() => undefined);
      locks.delete(key);
      if (routinesStopped) runtime.routines.reload();
    } else {
      // 数据已经换完，只是状态文件没写成：尽量补写，避免下次启动把安全备份再套一遍
      try { await writeRestoreState(home, { state: "pending-restart", updatedAt: new Date().toISOString(), backupId: id }); } catch { /* keep lock */ }
    }
    throw error;
  }
  const restartSupported = options.restartMode ?? canAutoRestart();
  if (restartSupported) {
    // 1 秒后退出让 HTTP 响应先发完；进程内锁保留到退出，期间继续拒绝写入
    setTimeout(() => options.onRestart(), 1000).unref();
    return { restored: backupView(manifest), safetyBackup, restartScheduled: true, pendingRestart: false };
  }
  // 没有自动重启：靠磁盘上的 pending-restart 标记继续拒绝写入，直到用户手动重启
  locks.delete(key);
  return { restored: backupView(manifest), safetyBackup, restartScheduled: false, pendingRestart: true };
}

/** 启动时处理上次中断在 restoring 状态的恢复：把安全备份套回去，回滚到恢复前的数据。 */
export async function recoverInterruptedRestore(home: string): Promise<void> {
  const state = readRestoreState(home);
  if (!state || state.state !== "restoring") return;
  try {
    if (!state.backupId) throw new BackupError(400, "BACKUP_CORRUPT", t("备份清单缺失或损坏。"));
    const { data } = await verifyBackup(home, state.backupId);
    await applySnapshot(home, data, `${state.backupId}-recovery`);
    await rm(restoreStatePath(home), { force: true });
  } catch (error) {
    await writeRestoreState(home, { state: "error", updatedAt: new Date().toISOString(), ...(state.backupId ? { backupId: state.backupId } : {}) });
    throw error;
  }
}

/** 启动时清掉「待重启」标记（重启已经完成）；error 状态留着给界面提示。 */
export async function clearPendingRestore(home: string): Promise<void> {
  const state = readRestoreState(home);
  if (state?.state !== "pending-restart") return;
  await rm(restoreStatePath(home), { force: true });
}

/** 清掉恢复中断留下的暂存/回滚目录（只删本功能前缀的目录）。 */
export async function cleanupRestoreLeftovers(home: string): Promise<void> {
  let names: string[] = [];
  try { names = await readdir(home); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  for (const name of names) {
    if (name.startsWith(STAGE_PREFIX)) await rm(join(home, name), { recursive: true, force: true });
  }
  const root = backupDir(home);
  let backupNames: string[] = [];
  try { backupNames = await readdir(root); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  for (const name of backupNames) {
    if (name.startsWith(ROLLBACK_PREFIX)) await rm(join(root, name), { recursive: true, force: true });
  }
}

export function startBackupSchedule(home: string, runtime: HobRuntime, log: (line: string) => void = console.log): () => void {
  let cron: Cron | undefined;
  let stopped = false;
  let generation = 0;
  const install = async () => {
    const current = ++generation;
    try {
      const config = await settings(home);
      if (stopped || current !== generation) return;
      cron?.stop();
      const [hour, minute] = config.dailyTime.split(":").map(Number);
      cron = new Cron(`${minute} ${hour} * * *`, { timezone: config.timezone }, () => {
        if (isRestoreLocked(home) || backupRuntimeBusy(runtime)) { log("每日备份跳过：恢复正在进行或助手/任务仍在运行。"); return; }
        void createBackup(home, "automatic")
          .then((backup) => log(`每日备份完成：${backup.id}（${backup.fileCount} 个文件，${backup.sizeBytes} 字节）`))
          .catch((error) => log(`每日备份失败：${error instanceof Error ? error.message : String(error)}`));
      });
    } catch (error) {
      log(`每日备份调度失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };
  void install();
  scheduleRefresh.set(home, () => { void install(); });
  return () => { stopped = true; cron?.stop(); scheduleRefresh.delete(home); };
}

const scheduleRefresh = new Map<string, () => void>();
export async function updateBackupSettings(home: string, retentionCount: number, dailyTime: string): Promise<BackupSettings> {
  if (!Number.isInteger(retentionCount) || retentionCount < 1 || retentionCount > 365) throw new BackupError(400, "BACKUP_BAD_RETENTION", t("保留份数必须是 1 到 365 的整数。"));
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(dailyTime)) throw new BackupError(400, "BACKUP_BAD_TIME", t("每日备份时间必须是 HH:mm 格式的本地时间。"));
  const next = { ...(await settings(home)), retentionCount, dailyTime };
  await saveSettings(home, next);
  await prune(home, retentionCount);
  scheduleRefresh.get(home)?.();
  return next;
}
