// 数据目录清理：策略、扫描结果的类型，以及纯函数（怎么挑、挑多少）。
// 服务端实现在 server/src/cleanup.ts；这里不碰文件系统，方便单测。

/** 清理策略。默认值见 DEFAULT_CLEANUP_POLICY。 */
export interface CleanupPolicy {
  /** 关掉以后定时任务不跑，接口仍可手动 dry-run。 */
  enabled: boolean;
  /** cache/ 下超过这么多天没被改动的条目删掉。 */
  cacheMaxAgeDays: number;
  /** 每个助手保留最近多少个任务目录（按 job.json 的创建时间/目录 mtime 排）。 */
  jobsKeepPerAssistant: number;
  /** 每个助手的任务目录总量上限（MiB），0 表示不按大小清。 */
  jobsMaxMiBPerAssistant: number;
}

export const DEFAULT_CLEANUP_POLICY: CleanupPolicy = {
  enabled: true,
  cacheMaxAgeDays: 30,
  jobsKeepPerAssistant: 50,
  jobsMaxMiBPerAssistant: 0,
};

/** 清理任务只碰这两类目录，别的一律不动（knowledge/、archive/、system/、profile.json、技能目录）。 */
export type CleanupKind = "cache" | "job";

export interface CleanupTarget {
  kind: CleanupKind;
  /** 相对 HOB_HOME 的路径，报告里给人看。 */
  path: string;
  bytes: number;
  /** 为什么删：过期 / 超数量 / 超体积。 */
  reason: "stale" | "count" | "size";
}

export interface CleanupReport {
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  /** 命中的条目（dry-run 时就是「会删什么」）。 */
  targets: CleanupTarget[];
  freedBytes: number;
  /** 真删失败的条目：路径 + 原因。 */
  errors: Array<{ path: string; error: string }>;
  /** 因为还在跑/待确认而跳过的任务目录数。 */
  skippedActiveJobs: number;
}

export interface CleanupState {
  policy: CleanupPolicy;
  /** 上次真删（非 dry-run）的时间与结果，没跑过就没有。 */
  lastRun?: { at: string; freedBytes: number; deleted: number };
}

const DAY_MS = 86_400_000;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

/** 把读到的 JSON 收敛成合法策略：缺字段用默认值，越界夹到范围内，坏值丢弃。 */
export function normalizeCleanupPolicy(raw: unknown): CleanupPolicy {
  const input = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof CleanupPolicy, unknown>>;
  return {
    enabled: typeof input.enabled === "boolean" ? input.enabled : DEFAULT_CLEANUP_POLICY.enabled,
    cacheMaxAgeDays: clampInt(input.cacheMaxAgeDays, DEFAULT_CLEANUP_POLICY.cacheMaxAgeDays, 0, 3650),
    jobsKeepPerAssistant: clampInt(input.jobsKeepPerAssistant, DEFAULT_CLEANUP_POLICY.jobsKeepPerAssistant, 0, 10_000),
    jobsMaxMiBPerAssistant: clampInt(input.jobsMaxMiBPerAssistant, DEFAULT_CLEANUP_POLICY.jobsMaxMiBPerAssistant, 0, 1_000_000),
  };
}

export interface CacheEntryInfo {
  /** 相对 cache/ 的路径。 */
  path: string;
  /** 这个条目里最新的改动时间（毫秒）。 */
  mtimeMs: number;
  bytes: number;
}

/** cache/ 下超过 N 天没动过的条目（N=0 表示全都算过期）。 */
export function selectStaleCacheEntries(entries: CacheEntryInfo[], policy: CleanupPolicy, nowMs: number): CleanupTarget[] {
  const cutoff = nowMs - policy.cacheMaxAgeDays * DAY_MS;
  return entries
    .filter((entry) => entry.mtimeMs <= cutoff)
    .map((entry) => ({ kind: "cache" as const, path: `cache/${entry.path}`, bytes: entry.bytes, reason: "stale" as const }));
}

export interface JobDirInfo {
  /** 任务目录名（t-xxxx）。 */
  name: string;
  mtimeMs: number;
  bytes: number;
  /** job.json 里的状态；读不出来就是 undefined。 */
  status?: string;
}

/** 还在跑的任务不能删（会删掉正在写的 work/ 和 steps/）。 */
export function isActiveJobStatus(status: string | undefined): boolean {
  return status === "queued" || status === "running" || status === "waiting";
}

/**
 * 每个助手挑出要删的任务目录：先按「保留最近 N 个」，再按体积上限从旧往新删。
 * 返回的任务目录名已经排好序（从旧到新）。
 */
export function selectJobsToDelete(jobs: JobDirInfo[], policy: CleanupPolicy, assistantId: string): CleanupTarget[] {
  const deletable = jobs.filter((job) => !isActiveJobStatus(job.status)).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const doomed: JobDirInfo[] = [];
  const keep = policy.jobsKeepPerAssistant;
  for (let i = 0; i < deletable.length; i += 1) {
    if (i >= keep) doomed.push(deletable[i]);
  }
  if (policy.jobsMaxMiBPerAssistant > 0) {
    const cap = policy.jobsMaxMiBPerAssistant * 1024 * 1024;
    let total = deletable.reduce((sum, job) => sum + job.bytes, 0);
    for (let i = deletable.length - 1; i >= 0 && total > cap; i -= 1) {
      if (doomed.includes(deletable[i])) continue;
      doomed.push(deletable[i]);
      total -= deletable[i].bytes;
    }
  }
  const kept = new Set(deletable.filter((job) => !doomed.includes(job)).map((job) => job.name));
  return doomed
    .sort((a, b) => a.mtimeMs - b.mtimeMs)
    .map((job) => ({
      kind: "job" as const,
      path: `assistants/${assistantId}/jobs/${job.name}`,
      bytes: job.bytes,
      reason: kept.size >= policy.jobsKeepPerAssistant ? ("count" as const) : ("size" as const),
    }));
}
