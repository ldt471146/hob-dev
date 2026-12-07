// 撤销任务改动：把任务工作树恢复到任务开始时的基线提交。
// 先把当前改动（含新文件、二进制内容）存成一份 patch 落在任务目录，再 reset --hard + clean -fd。
// 所有 git 命令的 cwd 固定为工作树路径，并沿用 filterOverrides() 净化环境；执行前再核对一次
// 「这个路径确实是自己的 worktree」，绝不碰主仓库。
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { t } from "../../shared/i18n.ts";
import type { Job, JobWorktree } from "../../shared/types.ts";
import { diffBase, DIFF_FLAGS, DIFF_TIMEOUT_MS, diffWorktree, JobDiffError, parseNameStatus, withDiffIndex, type JobDiffStatus, type NameStatusEntry } from "./job-diff.ts";
import { gitCapped, gitText, GitTimeoutError, inspectJobWorktree } from "./worktree.ts";

/** 备份 patch 的字节上限：超过就拒绝撤销（宁可不撤，也不留半份备份）。 */
export const REVERT_BACKUP_LIMIT = 64 * 1024 * 1024;
/** 预览时量 patch 大小的上限（只要一个数字，不把整份读进内存）。 */
export const REVERT_PREVIEW_LIMIT = 8 * 1024 * 1024;
/** 预览清单最多列这么多个文件（removedFiles 仍是真实条数）。 */
export const REVERT_PREVIEW_MAX_FILES = 3000;
/** reset --hard / clean 的时限：大仓库慢盘也要能跑完。 */
const REVERT_TIMEOUT_MS = 60_000;
/** 这些状态下工作树还在被用，不能边跑边撤。 */
const RUNNING: Job["status"][] = ["queued", "running", "waiting"];

export type JobRevertCode =
  | "JOB_NOT_FOUND"
  | "JOB_NO_WORKTREE"
  | "JOB_RUNNING"
  | "JOB_REVERT_CONFIRM_REQUIRED"
  | "JOB_REVERT_FORBIDDEN"
  | "JOB_REVERT_FAILED";

export class JobRevertError extends Error {
  constructor(readonly code: JobRevertCode, message: string) {
    super(message);
    this.name = "JobRevertError";
  }
}

export interface JobRevertFile {
  path: string;
  status: JobDiffStatus;
}

export interface JobRevertPreview {
  jobId: string;
  /** 基线提交的短 sha */
  base: string;
  files: JobRevertFile[];
  /** 任务新建、撤销时会被删掉的文件数（新增的文件 + 重命名后的新路径） */
  removedFiles: number;
  patchBytes: number;
  /** 量大小到了上限，patchBytes 只是下限（真实改动更大） */
  patchTruncated?: true;
  /** 任务还在跑：能预览，但不能撤销 */
  running: boolean;
}

export interface JobRevertResult {
  ok: true;
  restored: { files: number; removedFiles: number };
  /** 备份 patch 的绝对路径；没有改动可撤时为 null */
  backupPath: string | null;
}

/** 任务得有一个还在地上、没被清理的工作树。 */
export function revertWorktree(job: Job): JobWorktree {
  try {
    return diffWorktree(job);
  } catch (error) {
    if (error instanceof JobDiffError && error.code === "JOB_NO_WORKTREE") {
      throw new JobRevertError("JOB_NO_WORKTREE", t("这个任务没有可用的工作树（只读任务，或者工作树已经清理了），没有可以撤销的改动。"));
    }
    throw error;
  }
}

/** 任务正在跑（或还有一轮在用它）时不能撤。 */
export function assertRevertIdle(job: Job, busy: boolean): void {
  if (RUNNING.includes(job.status) || busy) {
    throw new JobRevertError("JOB_RUNNING", t("任务还在运行，不能撤销。等这一轮结束再撤。"));
  }
}

/**
 * 确认 cwd 就是这块工作树的根，而且是「链在工作树」而不是主仓库本身：
 * ① `rev-parse --show-toplevel` 必须解析到同一个真实路径；
 * ② `--absolute-git-dir` 和 `--git-common-dir` 必须不同（相同就说明这是主仓库的工作树）。
 * 万一 job.json 里的 path 被改成了主仓库，这里会拦住，不会 reset 掉别人的代码。
 */
async function assertIsolatedWorktree(tree: JobWorktree): Promise<void> {
  let top = "", gitDir = "", commonDir = "";
  try {
    const [topOut, gitDirOut, commonOut] = await Promise.all([
      gitText(tree.path, ["rev-parse", "--show-toplevel"], { timeoutMs: DIFF_TIMEOUT_MS }),
      gitText(tree.path, ["rev-parse", "--absolute-git-dir"], { timeoutMs: DIFF_TIMEOUT_MS }),
      gitText(tree.path, ["rev-parse", "--git-common-dir"], { timeoutMs: DIFF_TIMEOUT_MS }),
    ]);
    top = topOut.trim();
    gitDir = gitDirOut.trim();
    commonDir = resolve(tree.path, commonOut.trim());
  } catch (error) {
    throw new JobRevertError("JOB_NO_WORKTREE", t("这个任务的工作树已经不在磁盘上了，没法撤销。"));
  }
  const real = (path: string): string => (path && existsSync(path) ? resolve(realpathSync(path)) : "");
  const sameRoot = real(top) && real(tree.path) && real(top) === real(tree.path);
  // 主仓库本身：git-dir 和 common-dir 是同一个目录
  const linked = real(gitDir) && real(commonDir) && real(gitDir) !== real(commonDir);
  if (!sameRoot || !linked) {
    throw new JobRevertError("JOB_NO_WORKTREE", t("任务工作树的路径和 Git 仓库对不上，为了不碰主仓库，撤销被拒绝。"));
  }
}

/** 撤销时会被删掉的文件：任务新建的（A）和重命名后的新路径（R）。 */
function removedCount(entries: NameStatusEntry[]): number {
  return entries.filter((entry) => entry.status === "A" || entry.status === "R").length;
}

interface Inspected {
  entries: NameStatusEntry[];
  config: Record<string, string>;
  patch: { text: string; truncated: boolean };
}

/**
 * 在临时索引里看改动、并把整份改动导出成 patch（`--binary`，二进制文件的内容也进 patch）。
 * 真实索引一个字节都不动。
 */
function inspect(tree: JobWorktree, base: string, maxBytes: number): Promise<Inspected> {
  return withDiffIndex(tree, base, async (config, env) => {
    const entries = parseNameStatus(await gitText(
      tree.path,
      ["diff", ...DIFF_FLAGS, "--name-status", "-z", base, "--"],
      { config, env, timeoutMs: DIFF_TIMEOUT_MS },
    ));
    const patch = await gitCapped(
      tree.path,
      ["diff", "--binary", ...DIFF_FLAGS, base, "--"],
      { config, env, timeoutMs: DIFF_TIMEOUT_MS, maxBytes },
    );
    return { entries, config, patch };
  });
}

function guarded<T>(run: () => Promise<T>): Promise<T> {
  return run().catch((error: unknown) => {
    if (error instanceof JobRevertError) throw error;
    if (error instanceof JobDiffError) {
      throw new JobRevertError("JOB_REVERT_FAILED", error.message);
    }
    if (error instanceof GitTimeoutError) {
      throw new JobRevertError("JOB_REVERT_FAILED", t("撤销超时（{seconds} 秒），仓库太大或磁盘太慢。", { seconds: REVERT_TIMEOUT_MS / 1000 }));
    }
    throw new JobRevertError("JOB_REVERT_FAILED", t("撤销失败：{error}", { error: error instanceof Error ? error.message : String(error) }));
  });
}

function filesOf(entries: NameStatusEntry[]): JobRevertFile[] {
  return entries
    .map((entry) => ({ path: entry.path, status: entry.status }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** 预览：会撤掉哪些文件、会删掉几个、patch 多大；不动任何东西。 */
export function previewJobRevert(job: Job): Promise<JobRevertPreview> {
  return guarded(async () => {
    const tree = revertWorktree(job);
    await assertIsolatedWorktree(tree);
    const base = await diffBase(tree);
    const { entries, patch } = await inspect(tree, base, REVERT_PREVIEW_LIMIT);
    const files = filesOf(entries);
    return {
      jobId: job.id,
      base: base.slice(0, 7),
      files: files.slice(0, REVERT_PREVIEW_MAX_FILES),
      removedFiles: removedCount(entries),
      patchBytes: Buffer.byteLength(patch.text, "utf8"),
      ...(patch.truncated ? { patchTruncated: true as const } : {}),
      running: RUNNING.includes(job.status),
    };
  });
}

/** 备份文件名：revert-backup-<年月日-时分秒>.patch（服务器本地时间，和 ls -l 看到的一致），同一秒撞了就加 -1、-2。 */
export function revertBackupPath(workDir: string, at = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  const stamp = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  for (let i = 0; ; i += 1) {
    const path = join(workDir, `revert-backup-${stamp}${i ? `-${i}` : ""}.patch`);
    if (!existsSync(path)) return path;
  }
}

/**
 * 执行撤销：先备份改动，再 `git reset --hard <base>` + `git clean -fd`。
 * 返回撤销后的任务（worktree 的 changedFiles / diffStat 已刷新），由调用方落盘并广播事件。
 */
export function revertJobWorktree(job: Job, workDir: string): Promise<{ job: Job; result: JobRevertResult }> {
  return guarded(async () => {
    const tree = revertWorktree(job);
    await assertIsolatedWorktree(tree);
    const base = await diffBase(tree);
    const { entries, config, patch } = await inspect(tree, base, REVERT_BACKUP_LIMIT);
    const restored = { files: entries.length, removedFiles: removedCount(entries) };
    // 没有改动：不用备份，也不执行 reset（空跑一遍没意义）
    if (!patch.text.trim()) return { job, result: { ok: true as const, restored: { files: 0, removedFiles: 0 }, backupPath: null } };
    if (patch.truncated) {
      throw new JobRevertError("JOB_REVERT_FAILED", t("改动超过 {mb} MB，没法完整备份，撤销没有执行。", { mb: REVERT_BACKUP_LIMIT / 1024 / 1024 }));
    }
    const backupPath = revertBackupPath(workDir);
    writeFileSync(backupPath, patch.text, { encoding: "utf8", mode: 0o600 });
    try {
      // cwd 固定是工作树；环境由 filterOverrides 净化（filter driver / 外部 diff 都不生效）
      await gitText(tree.path, ["reset", "--hard", base], { config, timeoutMs: REVERT_TIMEOUT_MS });
      await gitText(tree.path, ["clean", "-fd"], { config, timeoutMs: REVERT_TIMEOUT_MS });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new JobRevertError("JOB_REVERT_FAILED", t("撤销失败：{error}。改动已经备份在 {path}，可以手动恢复。", { error: reason, path: backupPath }));
    }
    const status = await inspectJobWorktree(tree.path);
    return { job: { ...job, worktree: { ...tree, ...status } }, result: { ok: true as const, restored, backupPath } };
  });
}
