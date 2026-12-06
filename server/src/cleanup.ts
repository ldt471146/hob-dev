// 数据目录清理：扫 cache/ 和 assistants/<id>/jobs/，按策略删旧的，支持 dry-run。
//
// 边界（写死，不提供开关）：只碰 cache/ 和 assistants/*/jobs/*；knowledge/、archive/、system/、
// assistants/*/profile.json、技能目录一律不动。还在跑的任务目录（queued/running/waiting）也不动。
//
// 策略存 HOB_HOME/system/cleanup.json（可手改，改完下次读就生效）。
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_CLEANUP_POLICY,
  normalizeCleanupPolicy,
  selectJobsToDelete,
  selectStaleCacheEntries,
  type CacheEntryInfo,
  type CleanupPolicy,
  type CleanupReport,
  type CleanupState,
  type CleanupTarget,
  type JobDirInfo,
} from "../../shared/cleanup.ts";
import { assistantJobsDir, assistantsDir, cacheDir, systemDir } from "./config.ts";

const DAY_MS = 86_400_000;
const POLICY_FILE = "cleanup.json";

export function cleanupPolicyPath(home: string): string {
  return join(systemDir(home), POLICY_FILE);
}

export function readCleanupState(home: string): CleanupState {
  const path = cleanupPolicyPath(home);
  if (!existsSync(path)) return { policy: { ...DEFAULT_CLEANUP_POLICY } };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as { policy?: unknown; lastRun?: CleanupState["lastRun"] };
    const state: CleanupState = { policy: normalizeCleanupPolicy(raw?.policy) };
    if (raw?.lastRun && typeof raw.lastRun.at === "string") state.lastRun = raw.lastRun;
    return state;
  } catch {
    // 配置坏了就当默认值，不能因为一个坏文件让服务起不来
    return { policy: { ...DEFAULT_CLEANUP_POLICY } };
  }
}

export function writeCleanupPolicy(home: string, policy: CleanupPolicy, lastRun?: CleanupState["lastRun"]): CleanupState {
  const state: CleanupState = { policy: normalizeCleanupPolicy(policy), ...(lastRun ? { lastRun } : {}) };
  writeFileSync(cleanupPolicyPath(home), `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

/**
 * 条目里最新的改动时间（看文件，不看目录自己的 mtime——目录 mtime 只反映增删条目，
 * 空目录才退回用目录的）。最多往下走 depth 层，避免在大缓存目录里扫太久。
 */
function newestMtimeMs(path: string, depth = 4): number {
  let newest = 0;
  let sawFile = false;
  try {
    if (!statSync(path).isDirectory()) return statSync(path).mtimeMs;
    if (depth <= 0) return statSync(path).mtimeMs;
    for (const item of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, item.name);
      if (item.isDirectory()) {
        const nested = newestMtimeMs(child, depth - 1);
        if (nested > 0) { newest = Math.max(newest, nested); sawFile = true; }
      } else {
        newest = Math.max(newest, statSync(child).mtimeMs);
        sawFile = true;
      }
    }
    if (!sawFile) newest = statSync(path).mtimeMs;
  } catch {
    return newest;
  }
  return newest;
}

function sizeOf(path: string): number {
  let total = 0;
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return 0; // 不顺着软链算，也不删软链指向的东西
    if (!stat.isDirectory()) return stat.size;
    for (const item of readdirSync(path, { withFileTypes: true })) total += sizeOf(join(path, item.name));
  } catch {
    return total;
  }
  return total;
}

/** cache/ 下的条目（只到第二层：cache/github/xxx 这种按仓库分的目录单独算）。 */
function cacheEntries(home: string): CacheEntryInfo[] {
  const root = cacheDir(home);
  if (!existsSync(root)) return [];
  const entries: CacheEntryInfo[] = [];
  for (const item of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, item.name);
    if (item.isDirectory()) {
      const children = readdirSync(path, { withFileTypes: true });
      // 顶层目录里还有子目录（比如 cache/github/<owner>）时，按子目录分别过期，粒度更细
      const nested = children.filter((child) => child.isDirectory());
      if (nested.length) {
        for (const child of nested) {
          const childPath = join(path, child.name);
          entries.push({ path: `${item.name}/${child.name}`, mtimeMs: newestMtimeMs(childPath), bytes: sizeOf(childPath) });
        }
        continue;
      }
    }
    entries.push({ path: item.name, mtimeMs: newestMtimeMs(path), bytes: sizeOf(path) });
  }
  return entries;
}

function jobDirs(home: string, assistantId: string): JobDirInfo[] {
  const dir = assistantJobsDir(home, assistantId);
  if (!existsSync(dir)) return [];
  const jobs: JobDirInfo[] = [];
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (!item.isDirectory()) continue;
    const path = join(dir, item.name);
    let status: string | undefined;
    try {
      const manifest = JSON.parse(readFileSync(join(path, "job.json"), "utf8")) as { status?: unknown };
      if (typeof manifest.status === "string") status = manifest.status;
    } catch {
      status = undefined;
    }
    jobs.push({ name: item.name, mtimeMs: newestMtimeMs(path, 2), bytes: sizeOf(path), status });
  }
  return jobs;
}

function assistantIds(home: string): string[] {
  const root = assistantsDir(home);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name);
}

/** 只扫不删：dry-run 和真删共用同一份挑选逻辑，保证「看到的」就是「要删的」。 */
export function scanCleanup(home: string, policy: CleanupPolicy, nowMs = Date.now()): CleanupReport {
  const startedAt = new Date(nowMs).toISOString();
  const targets: CleanupTarget[] = [];
  targets.push(...selectStaleCacheEntries(cacheEntries(home), policy, nowMs));
  let skippedActiveJobs = 0;
  for (const id of assistantIds(home)) {
    const jobs = jobDirs(home, id);
    skippedActiveJobs += jobs.filter((job) => job.status === "queued" || job.status === "running" || job.status === "waiting").length;
    targets.push(...selectJobsToDelete(jobs, policy, id));
  }
  return {
    dryRun: true,
    startedAt,
    finishedAt: new Date().toISOString(),
    targets,
    freedBytes: targets.reduce((sum, target) => sum + target.bytes, 0),
    errors: [],
    skippedActiveJobs,
  };
}

/** 真删（dryRun=true 时只返回报告）。删之前按相对路径再核一遍边界，绝不删 cache/ 和 jobs/ 之外的东西。 */
export function runCleanup(home: string, policy: CleanupPolicy, options: { dryRun?: boolean; nowMs?: number } = {}): CleanupReport {
  const nowMs = options.nowMs ?? Date.now();
  const report = scanCleanup(home, policy, nowMs);
  if (options.dryRun !== false) return { ...report, dryRun: true };
  for (const target of report.targets) {
    if (!target.path.startsWith("cache/") && !/^assistants\/[^/]+\/jobs\//.test(target.path)) {
      report.errors.push({ path: target.path, error: "不在清理范围内，跳过" });
      continue;
    }
    const path = join(home, target.path);
    try {
      if (!existsSync(path)) continue;
      rmSync(path, { recursive: true, force: true });
    } catch (error) {
      report.errors.push({ path: target.path, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { ...report, dryRun: false, finishedAt: new Date().toISOString() };
}

/**
 * 定时清理：启动后延迟 3 分钟跑一次，之后每 24 小时一次。
 * 关掉（policy.enabled=false）就什么也不做；返回的函数用来停掉计时器。
 */
export function startCleanupSchedule(home: string, log: (line: string) => void, options: { delayMs?: number; intervalMs?: number } = {}): () => void {
  const delay = options.delayMs ?? 3 * 60_000;
  const interval = options.intervalMs ?? DAY_MS;
  let timer: NodeJS.Timeout | undefined;
  let intervalTimer: NodeJS.Timeout | undefined;
  const tick = () => {
    try {
      const state = readCleanupState(home);
      if (!state.policy.enabled) return;
      const report = runCleanup(home, state.policy, { dryRun: false });
      writeCleanupPolicy(home, state.policy, { at: report.finishedAt, freedBytes: report.freedBytes, deleted: report.targets.length });
      log(`数据清理：删了 ${report.targets.length} 项，释放 ${(report.freedBytes / 1048576).toFixed(1)} MiB${report.errors.length ? `，${report.errors.length} 项失败` : ""}`);
    } catch (error) {
      log(`数据清理失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };
  timer = setTimeout(() => {
    tick();
    intervalTimer = setInterval(tick, interval);
    intervalTimer.unref?.();
  }, delay);
  timer.unref?.();
  return () => {
    if (timer) clearTimeout(timer);
    if (intervalTimer) clearInterval(intervalTimer);
  };
}
