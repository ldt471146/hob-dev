// 本地数据备份与一键恢复。
//
// 备份放在 HOB_HOME/backups/<id>/（manifest.json + data/），只包含重要数据：
// assistants / groups / knowledge / skills / system 配置等；cache、logs、client、
// worktrees（任务用的 git 工作树，可重建）和临时文件排除。
// 恢复前自动留一份当前状态的安全备份（kind: safety）；恢复成功后写「待重启」标记，
// 由 systemd / Docker / Electron 拉起，检测不到重启方式时保持待重启、拒绝写入直到手动重启。
import { createHash, randomBytes } from "node:crypto";
import { Cron } from "croner";
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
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
const ID = /^hob-backup-\d{8}T\d{6}Z-[a-f0-9]{8}$/;
const locks = new Set<string>();
const activeWriters = new Map<string, number>();

interface ManifestFile { path: string; size: number; sha256: string }
interface Manifest { version: 1; id: string; kind: BackupKind; createdAt: string; fileCount: number; sizeBytes: number; files: ManifestFile[] }
interface DiskSettings { retentionCount?: number; dailyTime?: string }
interface ScannedFile { path: string; size: number }

export class BackupError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export function backupDir(home: string): string { return join(home, DIR); }
export function restoreStatePath(home: string): string { return join(home, RESTORE_STATE); }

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

function settings(home: string): BackupSettings {
  const path = join(home, "system", SETTINGS);
  let saved: DiskSettings = {};
  try { saved = JSON.parse(readFileSync(path, "utf8")) as DiskSettings; } catch { /* defaults */ }
  let timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  try {
    const userSettings = JSON.parse(readFileSync(join(home, "system", "settings.json"), "utf8")) as { settings?: { general?: { timezone?: unknown } } };
    if (typeof userSettings.settings?.general?.timezone === "string" && userSettings.settings.general.timezone) timezone = userSettings.settings.general.timezone;
  } catch { /* use host local timezone */ }
  return {
    retentionCount: Number.isInteger(saved.retentionCount) && saved.retentionCount! >= 1 && saved.retentionCount! <= 365 ? saved.retentionCount! : DEFAULT_RETENTION,
    dailyTime: typeof saved.dailyTime === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(saved.dailyTime) ? saved.dailyTime : DEFAULT_DAILY_TIME,
    timezone,
  };
}

function saveSettings(home: string, next: BackupSettings): void {
  const dir = join(home, "system");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, SETTINGS);
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ retentionCount: next.retentionCount, dailyTime: next.dailyTime }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

function sha256File(path: string): string {
  const fd = openSync(path, "r");
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytes: number;
    while ((bytes = readSync(fd, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, bytes));
    return hash.digest("hex");
  } finally { closeSync(fd); }
}

/** 备份时跳过的内部文件：原子写临时文件、本功能自己的临时目录、系统垃圾文件。 */
function skipInBackup(rel: string, name: string): boolean {
  if (EXCLUDED_FILES.has(name) || name.endsWith(".tmp") || name.startsWith(".hob-backup-")) return true;
  return [...EXCLUDED_PATHS].some((path) => rel === path || rel.startsWith(`${path}/`));
}

/** 递归收集文件并算哈希；遇到符号链接直接拒绝（备份和校验都不跟软链走）。 */
function walkFiles(root: string, current: string, out: ManifestFile[], skip?: (rel: string, name: string) => boolean): void {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const source = join(current, entry.name);
    const rel = relative(root, source).split(sep).join("/");
    if (skip?.(rel, entry.name)) continue;
    const stat = lstatSync(source);
    if (stat.isSymbolicLink()) throw new BackupError(400, "BACKUP_SYMLINK", t("备份数据包含符号链接，已拒绝：{path}", { path: rel }));
    if (stat.isDirectory()) walkFiles(root, source, out, skip);
    else if (stat.isFile()) out.push({ path: rel, size: stat.size, sha256: sha256File(source) });
  }
}

function collectFiles(root: string, skip?: (rel: string, name: string) => boolean): ManifestFile[] {
  const out: ManifestFile[] = [];
  walkFiles(root, root, out, skip);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** 扫描 HOB_HOME 里要备份的文件（只列路径和大小，哈希在复制完后按备份里的文件算）。 */
function scan(home: string): ScannedFile[] {
  const out: ScannedFile[] = [];
  for (const entry of readdirSync(home, { withFileTypes: true })) {
    if (EXCLUDED_ROOTS.has(entry.name) || entry.name.startsWith("backup-v1-") || entry.name.startsWith(".hob-backup-") || entry.name.endsWith(".tmp") || EXCLUDED_FILES.has(entry.name)) continue;
    const source = join(home, entry.name);
    const stat = lstatSync(source);
    if (stat.isSymbolicLink()) throw new BackupError(400, "BACKUP_SYMLINK", t("备份数据包含符号链接，已拒绝：{path}", { path: entry.name }));
    if (stat.isDirectory()) {
      const files: ManifestFile[] = [];
      walkFiles(home, source, files, skipInBackup);
      for (const file of files) out.push({ path: file.path, size: file.size });
    } else if (stat.isFile()) out.push({ path: entry.name, size: stat.size });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function dateId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `hob-backup-${stamp}-${randomBytes(4).toString("hex")}`;
}

function parseManifest(path: string, expectedId?: string): Manifest | undefined {
  try {
    if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile()) return;
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Manifest>;
    if (raw.version !== VERSION || typeof raw.id !== "string" || !ID.test(raw.id) || (expectedId && raw.id !== expectedId)) return;
    if (!(raw.kind === "manual" || raw.kind === "automatic" || raw.kind === "safety")) return;
    if (typeof raw.createdAt !== "string" || !Number.isInteger(raw.fileCount) || !Number.isInteger(raw.sizeBytes) || !Array.isArray(raw.files)) return;
    if (raw.files.some((file) => !file || typeof file.path !== "string" || !file.path || file.path.startsWith("/") || file.path.includes("\\") || file.path.includes("\0") || file.path.split("/").some((part) => !part || part === "." || part === "..") || !Number.isSafeInteger(file.size) || file.size < 0 || typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(file.sha256))) return;
    return raw as Manifest;
  } catch { return; }
}

function backupView(manifest: Manifest): BackupView { return { id: manifest.id, kind: manifest.kind, state: "ready", createdAt: manifest.createdAt, fileCount: manifest.fileCount, sizeBytes: manifest.sizeBytes }; }

function readRestoreState(home: string): BackupListResult["restoreState"] {
  try {
    const raw = JSON.parse(readFileSync(restoreStatePath(home), "utf8")) as { state?: unknown; updatedAt?: unknown; backupId?: unknown };
    if ((raw.state === "restoring" || raw.state === "pending-restart" || raw.state === "error") && typeof raw.updatedAt === "string") {
      return { state: raw.state, updatedAt: raw.updatedAt, ...(typeof raw.backupId === "string" ? { backupId: raw.backupId } : {}) };
    }
  } catch { /* no state */ }
  return undefined;
}

function writeRestoreState(home: string, state: NonNullable<BackupListResult["restoreState"]>): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const path = restoreStatePath(home);
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function listBackups(home: string): BackupListResult {
  const root = backupDir(home);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const backups: BackupView[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !ID.test(entry.name)) continue;
    const dir = join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    const manifest = parseManifest(join(dir, "manifest.json"), entry.name);
    if (manifest) backups.push(backupView(manifest));
  }
  backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const restoreState = readRestoreState(home);
  return { backups, settings: settings(home), ...(restoreState ? { restoreState } : {}) };
}

/** 只裁本功能生成的备份（带合法 manifest、id 匹配格式的目录）；别的文件/目录不动。 */
function prune(home: string, retention: number): void {
  const root = backupDir(home);
  const all = listBackups(home).backups;
  const regular = all.filter((backup) => backup.kind !== "safety");
  for (const backup of regular.slice(retention)) rmSync(join(root, backup.id), { recursive: true, force: true });
  const safety = all.filter((backup) => backup.kind === "safety");
  for (const backup of safety.slice(2)) rmSync(join(root, backup.id), { recursive: true, force: true });
}

export function createBackup(home: string, kind: BackupKind = "manual"): BackupView {
  const root = backupDir(home);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const id = dateId(new Date());
  const temporary = join(root, `.hob-backup-stage-${process.pid}-${randomBytes(4).toString("hex")}`);
  mkdirSync(temporary, { mode: 0o700 });
  try {
    const scanned = scan(home);
    const data = join(temporary, "data");
    mkdirSync(data, { mode: 0o700 });
    const files: ManifestFile[] = [];
    for (const item of scanned) {
      const from = join(home, ...item.path.split("/"));
      const to = join(data, ...item.path.split("/"));
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      cpSync(from, to, { errorOnExist: true, force: false, preserveTimestamps: true });
      // 哈希按复制到备份里的那份算：扫描后源文件被改也不会让备份清单对不上
      const stat = lstatSync(to);
      files.push({ path: item.path, size: stat.size, sha256: sha256File(to) });
    }
    const manifest: Manifest = { version: VERSION, id, kind, createdAt: new Date().toISOString(), fileCount: files.length, sizeBytes: files.reduce((sum, file) => sum + file.size, 0), files };
    writeFileSync(join(temporary, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, join(root, id));
    prune(home, settings(home).retentionCount);
    return backupView(manifest);
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
}

function verifyBackup(home: string, id: string): { manifest: Manifest; data: string } {
  if (!id || id.includes("/") || id.includes("\\") || id.includes("..") || id.includes("\0")) throw new BackupError(400, "BACKUP_BAD_ID", t("备份编号无效。"));
  if (!ID.test(id) || basename(id) !== id) throw new BackupError(404, "BACKUP_NOT_FOUND", t("备份不存在或无效。"));
  const root = backupDir(home);
  const dir = join(root, id);
  let dirStat: ReturnType<typeof lstatSync> | undefined;
  try { dirStat = lstatSync(dir); } catch { dirStat = undefined; }
  if (!dirStat) throw new BackupError(404, "BACKUP_NOT_FOUND", t("备份不存在或无效。"));
  if (dirStat.isSymbolicLink()) throw new BackupError(400, "BACKUP_SYMLINK", t("备份目录是符号链接，已拒绝。"));
  if (!dirStat.isDirectory()) throw new BackupError(404, "BACKUP_NOT_FOUND", t("备份不存在或无效。"));
  const manifest = parseManifest(join(dir, "manifest.json"), id);
  if (!manifest) throw new BackupError(400, "BACKUP_CORRUPT", t("备份清单缺失或损坏。"));
  const data = join(dir, "data");
  let dataStat: ReturnType<typeof lstatSync> | undefined;
  try { dataStat = lstatSync(data); } catch { dataStat = undefined; }
  if (!dataStat || dataStat.isSymbolicLink() || !dataStat.isDirectory()) throw new BackupError(400, "BACKUP_CORRUPT", t("备份数据目录缺失或无效。"));
  let actual: ManifestFile[];
  try { actual = collectFiles(data); }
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

function preserveRuntimeDirectories(home: string, stage: string): void {
  for (const path of PRESERVED_PATHS) {
    const old = join(home, ...path.split("/"));
    if (!existsSync(old)) continue;
    const stat = lstatSync(old);
    if (stat.isSymbolicLink()) throw new BackupError(400, "BACKUP_SYMLINK", t("恢复目标是符号链接，拒绝覆盖：{path}", { path }));
    const target = join(stage, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    cpSync(old, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
  }
}

function applySnapshot(home: string, source: string, id: string): void {
  const stage = join(home, `${STAGE_PREFIX}${id}`);
  const rollback = join(backupDir(home), `${ROLLBACK_PREFIX}${id}`);
  mkdirSync(stage, { mode: 0o700 });
  mkdirSync(rollback, { mode: 0o700 });
  const replaced: string[] = [];
  try {
    const sourceEntries = readdirSync(source);
    for (const name of sourceEntries) {
      const from = join(source, name);
      const stat = lstatSync(from);
      if (stat.isSymbolicLink()) throw new BackupError(400, "BACKUP_CORRUPT", t("备份含有不安全的符号链接。"));
      cpSync(from, join(stage, name), { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
    }
    preserveRuntimeDirectories(home, stage);
    const names = new Set([...readdirSync(home).filter(isManagedRoot), ...sourceEntries]);
    for (const name of names) {
      const old = join(home, name);
      const fresh = join(stage, name);
      const oldStat = lstatSync(old, { throwIfNoEntry: false });
      if (oldStat?.isSymbolicLink()) throw new BackupError(400, "BACKUP_SYMLINK", t("恢复目标是符号链接，拒绝覆盖：{path}", { path: name }));
      if (oldStat) renameSync(old, join(rollback, name));
      replaced.push(name);
      if (existsSync(fresh)) renameSync(fresh, old);
    }
  } catch (error) {
    for (const name of replaced.reverse()) {
      rmSync(join(home, name), { recursive: true, force: true });
      const saved = join(rollback, name);
      if (existsSync(saved)) renameSync(saved, join(home, name));
    }
    throw error;
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(rollback, { recursive: true, force: true });
  }
}

export function backupRuntimeBusy(runtime: HobRuntime): boolean {
  return runtime.store.jobs().some((job) => job.status === "running" || job.status === "waiting" || job.status === "queued")
    || runtime.store.assistants().some((assistant) => runtime.router.isBusy(assistant.id))
    || runtime.store.groups().some((group) => runtime.router.busyMembers(group.id).length > 0);
}

export async function restoreBackup(runtime: HobRuntime, id: string, options: { onRestart: () => void; restartMode?: boolean }): Promise<{ restored: BackupView; safetyBackup: BackupView; restartScheduled: boolean; pendingRestart: boolean }> {
  const home = runtime.home;
  if (locks.has(resolve(home))) throw new BackupError(409, "BACKUP_RESTORE_BUSY", t("已有恢复正在进行。"));
  if (backupRuntimeBusy(runtime)) {
    const jobsBusy = runtime.store.jobs().some((job) => job.status === "running" || job.status === "waiting" || job.status === "queued");
    if (jobsBusy) throw new BackupError(409, "BACKUP_RUNTIME_BUSY", t("有任务正在运行、排队或等待回复，请全部结束后再恢复。"));
    if (runtime.store.assistants().some((assistant) => runtime.router.isBusy(assistant.id))) throw new BackupError(409, "BACKUP_RUNTIME_BUSY", t("有助手正在回复，请等这一轮结束后再恢复。"));
    throw new BackupError(409, "BACKUP_RUNTIME_BUSY", t("群里有助手正在回复，请等这一轮结束后再恢复。"));
  }
  const { manifest, data } = verifyBackup(home, id);
  const key = resolve(home);
  if ((activeWriters.get(key) ?? 0) > 1) throw new BackupError(409, "BACKUP_RUNTIME_BUSY", t("有写入操作正在完成，请稍后再恢复。"));
  locks.add(key);
  runtime.routines.stop();
  let safetyBackup: BackupView;
  let applied = false;
  try {
    safetyBackup = createBackup(home, "safety");
    writeRestoreState(home, { state: "restoring", updatedAt: new Date().toISOString(), backupId: safetyBackup.id });
    applySnapshot(home, data, safetyBackup.id);
    applied = true;
    writeRestoreState(home, { state: "pending-restart", updatedAt: new Date().toISOString(), backupId: id });
  } catch (error) {
    if (!applied) {
      rmSync(restoreStatePath(home), { force: true });
      locks.delete(key);
      runtime.routines.reload();
    } else {
      // 数据已经换完，只是状态文件没写成：尽量补写，避免下次启动把安全备份再套一遍
      try { writeRestoreState(home, { state: "pending-restart", updatedAt: new Date().toISOString(), backupId: id }); } catch { /* keep lock */ }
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
export function recoverInterruptedRestore(home: string): void {
  const state = readRestoreState(home);
  if (!state || state.state !== "restoring") return;
  try {
    if (!state.backupId) throw new BackupError(400, "BACKUP_CORRUPT", t("备份清单缺失或损坏。"));
    const { data } = verifyBackup(home, state.backupId);
    applySnapshot(home, data, `${state.backupId}-recovery`);
    rmSync(restoreStatePath(home), { force: true });
  } catch (error) {
    writeRestoreState(home, { state: "error", updatedAt: new Date().toISOString(), ...(state.backupId ? { backupId: state.backupId } : {}) });
    throw error;
  }
}

/** 启动时清掉「待重启」标记（重启已经完成）；error 状态留着给界面提示。 */
export function clearPendingRestore(home: string): void {
  const state = readRestoreState(home);
  if (state?.state !== "pending-restart") return;
  rmSync(restoreStatePath(home), { force: true });
}

/** 清掉恢复中断留下的暂存/回滚目录（只删本功能前缀的目录）。 */
export function cleanupRestoreLeftovers(home: string): void {
  for (const name of readdirSync(home)) {
    if (name.startsWith(STAGE_PREFIX)) rmSync(join(home, name), { recursive: true, force: true });
  }
  const root = backupDir(home);
  if (!existsSync(root)) return;
  for (const name of readdirSync(root)) {
    if (name.startsWith(ROLLBACK_PREFIX)) rmSync(join(root, name), { recursive: true, force: true });
  }
}

export function startBackupSchedule(home: string, runtime: HobRuntime, log: (line: string) => void = console.log): () => void {
  let cron: Cron | undefined;
  const install = () => {
    cron?.stop();
    const config = settings(home);
    const [hour, minute] = config.dailyTime.split(":").map(Number);
    cron = new Cron(`${minute} ${hour} * * *`, { timezone: config.timezone }, () => {
      if (isRestoreLocked(home) || backupRuntimeBusy(runtime)) { log("每日备份跳过：恢复正在进行或助手/任务仍在运行。"); return; }
      try { const backup = createBackup(home, "automatic"); log(`每日备份完成：${backup.id}（${backup.fileCount} 个文件，${backup.sizeBytes} 字节）`); }
      catch (error) { log(`每日备份失败：${error instanceof Error ? error.message : String(error)}`); }
    });
  };
  install();
  scheduleRefresh.set(home, install);
  return () => { cron?.stop(); scheduleRefresh.delete(home); };
}

const scheduleRefresh = new Map<string, () => void>();
export function updateBackupSettings(home: string, retentionCount: number, dailyTime: string): BackupSettings {
  if (!Number.isInteger(retentionCount) || retentionCount < 1 || retentionCount > 365) throw new BackupError(400, "BACKUP_BAD_RETENTION", t("保留份数必须是 1 到 365 的整数。"));
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(dailyTime)) throw new BackupError(400, "BACKUP_BAD_TIME", t("每日备份时间必须是 HH:mm 格式的本地时间。"));
  const next = { ...settings(home), retentionCount, dailyTime };
  saveSettings(home, next);
  prune(home, retentionCount);
  scheduleRefresh.get(home)?.();
  return next;
}
