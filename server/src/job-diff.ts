// 任务变更视图：把任务工作树相对「基线提交」的改动算出来——文件清单、单文件 patch、整份 patch。
// 只读：不 stage、不 commit、不动真实索引（新文件靠临时索引标成待添加），参数一律按数组传给 git。
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { t } from "../../shared/i18n.ts";
import type { JobWorktree } from "../../shared/types.ts";
import { filterOverrides, gitCapped, gitText, GitTimeoutError } from "./worktree.ts";
import { isInside } from "./workspace.ts";

/** 单文件 patch 的字节上限。 */
export const DIFF_FILE_LIMIT = 256 * 1024;
/** 整份 patch 的字节上限（单次响应）。 */
export const DIFF_TOTAL_LIMIT = 1024 * 1024;
/** 单次 Git 调用的时限：仓库大、磁盘慢时 10 秒还没算完就报错，不干等。 */
export const DIFF_TIMEOUT_MS = 10_000;
/** 文件清单最多列这么多个，再多就截断（stat.files 仍报真实条数）。 */
export const DIFF_MAX_FILES = 3000;

// 不给外部 diff 工具、不做二进制文本转换、不因 submodule 脏了而报改动；-M 开重命名识别
export const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "-M"];

export type JobDiffCode = "JOB_NO_WORKTREE" | "JOB_DIFF_BAD_PATH" | "JOB_DIFF_NO_FILE" | "JOB_DIFF_TIMEOUT" | "JOB_DIFF_FAILED";

export class JobDiffError extends Error {
  constructor(readonly code: JobDiffCode, message: string) {
    super(message);
    this.name = "JobDiffError";
  }
}

export type JobDiffStatus = "A" | "M" | "D" | "R";

export interface JobDiffFile {
  path: string;
  status: JobDiffStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  /** 重命名 / 复制前的路径（status 为 R 时才有） */
  oldPath?: string;
}

export interface JobDiffSummary {
  jobId: string;
  /** 基线提交的短 sha */
  base: string;
  stat: { files: number; additions: number; deletions: number };
  files: JobDiffFile[];
  /** 文件太多，files 只给了前 DIFF_MAX_FILES 个（stat.files 是真实条数） */
  truncated?: true;
}

/** 任务得有一个还在地上、没被清理的工作树，否则改动无从算起。 */
export function diffWorktree(job: { id: string; worktree?: JobWorktree }): JobWorktree {
  const tree = job.worktree;
  if (!tree || tree.cleanedUp || !existsSync(join(tree.path, ".git"))) {
    throw new JobDiffError("JOB_NO_WORKTREE", t("这个任务没有可用的工作树（只读任务，或者工作树已经清理了），看不到改动。"));
  }
  return tree;
}

/** 基线：优先用建工作树时记下的提交；老任务按分支和仓库 HEAD 的分叉点算。 */
export async function diffBase(tree: JobWorktree): Promise<string> {
  if (tree.base) return tree.base;
  try {
    const mergeBase = (await gitText(tree.repoRoot, ["merge-base", tree.branch, "HEAD"], { timeoutMs: DIFF_TIMEOUT_MS })).trim();
    if (mergeBase) return mergeBase;
  } catch { /* 仓库 HEAD 被改写过、或者分支已经被删：退回分支自己的 HEAD */ }
  return (await gitText(tree.path, ["rev-parse", "HEAD"], { timeoutMs: DIFF_TIMEOUT_MS })).trim();
}

function badPath(why: string): JobDiffError {
  return new JobDiffError("JOB_DIFF_BAD_PATH", t("改动视图的 path 只能是任务工作树里的相对路径（{why}）。", { why }));
}

/**
 * 把请求里的 path 收成一个工作树内的相对路径：不许绝对路径、不许 `..`、
 * 目录符号链接指到外面也不行。不合法就抛 JOB_DIFF_BAD_PATH。
 */
export function diffPath(root: string, requested: string): string {
  if (typeof requested !== "string" || !requested.trim()) throw badPath(t("空路径"));
  if (requested.includes("\0")) throw badPath(t("含空字符"));
  if (isAbsolute(requested) || /^[A-Za-z]:[\\/]/.test(requested) || requested.startsWith("\\")) throw badPath(t("不能是绝对路径"));
  if (requested.split(/[\\/]+/).some((part) => part === "..")) throw badPath(t("不能含 .."));
  const inside = resolve(root, requested);
  if (!isInside(root, inside)) throw badPath(t("解析后不在工作树内"));
  // 路径本身可能是穿过符号链接目录进来的：拿最近的已存在目录解析真实路径再比一次
  let dir = dirname(inside);
  while (!existsSync(dir) && dir !== root && dir.length > root.length) dir = dirname(dir);
  const real = existsSync(dir) ? realpathSync(dir) : root;
  if (!isInside(root, real)) throw badPath(t("指向了工作树外"));
  const path = relative(root, inside).split(sep).join("/");
  if (!path) throw badPath(t("空路径"));
  return path;
}

export interface NameStatusEntry { status: JobDiffStatus; path: string; oldPath?: string }
interface NumstatEntry { additions: number; deletions: number; binary: boolean }

/** `git diff --name-status -z`：`M\0path\0`、`R100\0old\0new\0`、`A\0path\0`、`D\0path\0`。 */
export function parseNameStatus(output: string): NameStatusEntry[] {
  const tokens = output.split("\0");
  const entries: NameStatusEntry[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const code = tokens[i];
    if (!code) continue;
    const letter = code[0];
    if (letter === "R" || letter === "C") {
      const oldPath = tokens[i + 1] ?? "";
      const path = tokens[i + 2] ?? "";
      i += 2;
      if (path) entries.push({ status: letter === "R" ? "R" : "A", path, ...(oldPath ? { oldPath } : {}) });
      continue;
    }
    const path = tokens[i + 1] ?? "";
    i += 1;
    if (!path) continue;
    const status: JobDiffStatus = letter === "A" ? "A" : letter === "D" ? "D" : "M";
    entries.push({ status, path });
  }
  return entries;
}

/** `git diff --numstat -z`：`1\t2\tpath\0`、`-\t-\tpath\0`（二进制）、`0\t0\t\0old\0new\0`（重命名）。 */
function parseNumstat(output: string): Map<string, NumstatEntry> {
  const tokens = output.split("\0");
  const entries = new Map<string, NumstatEntry>();
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const parts = token.split("\t");
    if (parts.length < 3) continue;
    const [additions, deletions] = parts;
    // 文件名里可能带制表符：从第三个字段起全部拼回去
    let path = parts.slice(2).join("\t");
    if (!path) {
      // 重命名：路径在后面的两个字段里（旧路径、新路径）
      i += 2;
      path = tokens[i] ?? "";
    }
    if (!path) continue;
    entries.set(path, {
      additions: additions === "-" ? 0 : Number(additions) || 0,
      deletions: deletions === "-" ? 0 : Number(deletions) || 0,
      binary: additions === "-" || deletions === "-",
    });
  }
  return entries;
}

/**
 * 在临时索引里做 diff：read-tree 到基线，再把没 git add 的新文件标成「待添加」。
 * 这样新文件也进 diff，而任务工作树的真实索引一个字节都不动；用完删掉临时索引。
 */
export async function withDiffIndex<T>(tree: JobWorktree, base: string, run: (config: Record<string, string>, env: Record<string, string>) => Promise<T>): Promise<T> {
  const config = await filterOverrides(tree.path);
  const dir = mkdtempSync(join(tmpdir(), "hob-diff-"));
  const env = { GIT_INDEX_FILE: join(dir, "index") };
  try {
    await gitText(tree.path, ["read-tree", base], { config, env, timeoutMs: DIFF_TIMEOUT_MS });
    const untracked = (await gitText(tree.path, ["ls-files", "--others", "--exclude-standard", "-z"], { config, env, timeoutMs: DIFF_TIMEOUT_MS }))
      .split("\0").filter((path) => path && !path.endsWith("/"));
    // 一次标几百个，参数太长或某个路径奇怪时退一步：只报已跟踪的改动，别把整个视图弄挂
    for (let i = 0; i < untracked.length; i += 500) {
      try {
        await gitText(tree.path, ["add", "--intent-to-add", "--", ...untracked.slice(i, i + 500)], { config, env, timeoutMs: DIFF_TIMEOUT_MS });
      } catch (error) {
        console.error("标记新文件失败，改动视图里不含它们：", error);
        break;
      }
    }
    return await run(config, env);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof JobDiffError) throw error;
    if (error instanceof GitTimeoutError) {
      throw new JobDiffError("JOB_DIFF_TIMEOUT", t("读改动超时（{seconds} 秒），仓库太大或磁盘太慢。", { seconds: DIFF_TIMEOUT_MS / 1000 }));
    }
    throw new JobDiffError("JOB_DIFF_FAILED", t("读改动失败：{error}", { error: error instanceof Error ? error.message : String(error) }));
  }
}

/** 任务相对基线的完整改动：文件清单 + 增删行数。 */
export function readJobDiff(tree: JobWorktree, jobId: string): Promise<JobDiffSummary> {
  return guarded(async () => {
    const base = await diffBase(tree);
    const { files } = await withDiffIndex(tree, base, async (config, env) => {
      const numstat = parseNumstat(await gitText(tree.path, ["diff", ...DIFF_FLAGS, "--numstat", "-z", base, "--"], { config, env, timeoutMs: DIFF_TIMEOUT_MS }));
      const status = parseNameStatus(await gitText(tree.path, ["diff", ...DIFF_FLAGS, "--name-status", "-z", base, "--"], { config, env, timeoutMs: DIFF_TIMEOUT_MS }));
      const files: JobDiffFile[] = status.map((entry) => {
        const numbers = numstat.get(entry.path);
        return {
          path: entry.path,
          status: entry.status,
          additions: numbers?.additions ?? 0,
          deletions: numbers?.deletions ?? 0,
          binary: numbers?.binary ?? false,
          ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
        };
      });
      files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return { files };
    });
    const additions = files.reduce((sum, file) => sum + file.additions, 0);
    const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
    return {
      jobId,
      base: base.slice(0, 7),
      stat: { files: files.length, additions, deletions },
      files: files.slice(0, DIFF_MAX_FILES),
      ...(files.length > DIFF_MAX_FILES ? { truncated: true as const } : {}),
    };
  });
}

/** 截断时收在完整行上，别把最后一行切成半截。 */
function clip(patch: { text: string; truncated: boolean }): { text: string; truncated: boolean } {
  if (!patch.truncated) return patch;
  const cut = patch.text.lastIndexOf("\n");
  const text = (cut >= 0 ? patch.text.slice(0, cut + 1) : patch.text).replace(/\uFFFD+$/u, "");
  return { text, truncated: true };
}

/** 单个文件的 unified patch（新文件、删掉的文件都算）。没有改动 → JOB_DIFF_NO_FILE。 */
export function readJobDiffFile(tree: JobWorktree, requested: string): Promise<{ path: string; text: string; truncated: boolean }> {
  return guarded(async () => {
    const root = realpathSync(tree.path);
    const path = diffPath(root, requested);
    const base = await diffBase(tree);
    const patch = await withDiffIndex(tree, base, (config, env) => gitCapped(
      tree.path,
      ["diff", ...DIFF_FLAGS, base, "--", `:(literal)${path}`],
      { config, env, timeoutMs: DIFF_TIMEOUT_MS, maxBytes: DIFF_FILE_LIMIT },
    ));
    if (!patch.text.trim()) throw new JobDiffError("JOB_DIFF_NO_FILE", t("这个文件没有改动：{path}", { path }));
    return { path, ...clip(patch) };
  });
}

/** 整份 patch（给「复制 / 下载 patch」用），超过 DIFF_TOTAL_LIMIT 就截断。 */
export function readJobDiffPatch(tree: JobWorktree): Promise<{ text: string; truncated: boolean }> {
  return guarded(async () => {
    const base = await diffBase(tree);
    const patch = await withDiffIndex(tree, base, (config, env) => gitCapped(
      tree.path,
      ["diff", ...DIFF_FLAGS, "--binary", base, "--"],
      { config, env, timeoutMs: DIFF_TIMEOUT_MS, maxBytes: DIFF_TOTAL_LIMIT },
    ));
    return clip(patch);
  });
}
