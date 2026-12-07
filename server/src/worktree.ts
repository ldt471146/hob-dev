import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { JobWorktree } from "../../shared/types.ts";
import { isInside } from "./workspace.ts";

const exec = promisify(execFile);
const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
/** 单次 Git 子进程的默认时限。 */
export const GIT_TIMEOUT_MS = 30_000;

/** Git 子进程超时（调用方按场景给更短的时限，如读 diff 的 10 秒）。 */
export class GitTimeoutError extends Error {
  constructor(message = "Git 操作超时，请稍后重试。") { super(message); this.name = "GitTimeoutError"; }
}

export interface GitOptions {
  /** 额外配置项（如关掉 filter driver），和 `-c key=value` 等价。 */
  config?: Record<string, string>;
  /** 额外环境变量（如把 GIT_INDEX_FILE 指到临时索引）。 */
  env?: Record<string, string>;
  timeoutMs?: number;
}

function gitEnv(config: Record<string, string>, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  // A server started by a Git hook may inherit another checkout, index or injected config.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  const entries = Object.entries(config);
  for (const [i, [key, value]] of entries.entries()) {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  }
  return { ...env, GIT_CONFIG_COUNT: String(entries.length), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: nullDevice,
    GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", ...extra };
}

function gitArgv(args: string[]): string[] {
  return ["-c", `core.hooksPath=${nullDevice}`, "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false",
    "-c", "gc.auto=0", ...args];
}

async function git(cwd: string, args: string[], config: Record<string, string> = {}, options: GitOptions = {}): Promise<string> {
  const signal = AbortSignal.timeout(options.timeoutMs ?? GIT_TIMEOUT_MS);
  try {
    const { stdout } = await exec("git", gitArgv(args), {
      cwd, encoding: "utf8", signal, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024,
      env: gitEnv(config, options.env),
    });
    return stdout;
  } catch (error) {
    if (signal.aborted) throw new GitTimeoutError("Git 操作超时，请稍后重试。");
    throw error;
  }
}

/** 读一段 Git 输出（参数按数组传，不拼 shell）。 */
export function gitText(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
  return git(cwd, args, options.config ?? {}, options);
}

/**
 * 读 Git 输出，但最多收 maxBytes 字节：收满了就杀掉子进程，返回已收到的部分并标记截断。
 * 给 patch 这种可能几十 MB 的输出用，避免整份进内存、也避免整份塞进响应。
 */
export async function gitCapped(cwd: string, args: string[], options: GitOptions & { maxBytes: number }): Promise<{ text: string; truncated: boolean }> {
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const child = spawn("git", gitArgv(args), { cwd, env: gitEnv(options.config ?? {}, options.env), stdio: ["ignore", "pipe", "pipe"] });
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  let timedOut = false;
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { if (stderr.length < 4000) stderr += chunk.toString("utf8"); });
  return await new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (truncated) return;
      const room = options.maxBytes - size;
      if (chunk.length > room) {
        if (room > 0) { chunks.push(chunk.subarray(0, room)); size += room; }
        truncated = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) { reject(new GitTimeoutError()); return; }
      if (truncated) { resolvePromise({ text: Buffer.concat(chunks).toString("utf8"), truncated: true }); return; }
      if (code !== 0) { reject(new Error(stderr.trim() || `git 退出码 ${code}`)); return; }
      resolvePromise({ text: Buffer.concat(chunks).toString("utf8"), truncated: false });
    });
  });
}

// Filter driver names are arbitrary, including those defined by conditional includes.
// Read names only, in the actual checkout whose attributes Git is about to evaluate.
export async function filterOverrides(cwd: string): Promise<Record<string, string>> {
  const keys = await git(cwd, ["config", "--includes", "--null", "--name-only", "--list"]);
  const overrides: Record<string, string> = {};
  for (const key of new Set(keys.split("\0"))) {
    if (/^filter\..+\.(?:clean|smudge|process|required)$/s.test(key)) {
      overrides[key] = key.endsWith(".required") ? "false" : "";
    }
  }
  return overrides;
}

export async function gitRepoRoot(cwd: string): Promise<string> {
  try {
    return resolve((await git(cwd, ["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, ""));
  } catch (error) {
    if ((error as { code?: number }).code !== 128) throw error;
    throw new Error(`工作目录不在 Git 仓库中：${cwd}`);
  }
}

export async function isGitRepo(cwd: string): Promise<boolean> {
  try { await gitRepoRoot(cwd); return true; }
  catch { return false; }
}

export async function createJobWorktree(repoRoot: string, jobId: string, targetPath: string): Promise<JobWorktree> {
  const branch = `hob/${jobId}`;
  const path = resolve(targetPath);
  let base: string;
  try {
    if (existsSync(path) && readdirSync(path).length) throw new Error(`目标目录非空：${path}`);
    await git(repoRoot, ["worktree", "add", "--no-checkout", "-b", branch, "--", path, "HEAD"]);
    try {
      await git(path, ["--work-tree", path, "reset", "--hard", "HEAD"], await filterOverrides(path));
    } catch (error) {
      await cleanupJobWorktree(repoRoot, path, branch, true);
      throw error;
    }
    // 记下分叉点：以后仓库 HEAD 往前走、甚至这个分支被合回去，改动视图的基线也不变
    base = (await git(path, ["rev-parse", "HEAD"])).trim();
  } catch (error) {
    throw new Error(`无法创建 Git 工作树：${(error as Error).message}`);
  }
  return { repoRoot, branch, path, base };
}

function status(path: string, config: Record<string, string>, includeIgnored = false): Promise<string> {
  return git(path, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=dirty",
    ...(includeIgnored ? ["--ignored=matching"] : [])], config);
}

export async function inspectJobWorktree(worktreePath: string): Promise<{ changedFiles: number; diffStat?: string }> {
  const marker = join(worktreePath, ".git");
  if (!existsSync(marker)) return { changedFiles: 0 };
  try {
    const config = await filterOverrides(worktreePath);
    const changedFiles = (await status(worktreePath, config)).split("\n").filter(Boolean).length;
    const diffStat = (await git(worktreePath, ["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "--stat", "HEAD", "--"], config)).trimEnd();
    return diffStat ? { changedFiles, diffStat } : { changedFiles };
  } catch (error) {
    if (!existsSync(marker)) return { changedFiles: 0 };
    throw error;
  }
}

export class DirtyWorktreeError extends Error {
  constructor() { super("工作树有未提交的改动或本地文件（含 Git 忽略的文件）。强制清理会删除这些内容，并保留未合并的分支。"); }
}

async function registeredWorktree(repoRoot: string, path: string, branch?: string): Promise<boolean> {
  const list = await git(repoRoot, ["worktree", "list", "--porcelain", "-z"]);
  return list.split("\0\0").some(entry => {
    const [location, ...fields] = entry.split("\0");
    return location.startsWith("worktree ") && relative(path, location.slice(9)) === "" &&
      (!branch || fields.includes("branch refs/heads/" + branch));
  });
}

export async function cleanupJobWorktree(repoRoot: string, worktreePath: string, branch: string, force = false, beforeRemove?: () => void): Promise<void> {
  const path = resolve(worktreePath);
  try {
    const config = existsSync(join(path, ".git")) ? await filterOverrides(path) : {};
    if (force !== true && existsSync(join(path, ".git")) && await status(path, config, true)) throw new DirtyWorktreeError();
    // A retry may find the checkout already removed but its branch still present.
    const physicalPath = existsSync(dirname(path)) ? join(realpathSync(dirname(path)), basename(path)) : path;
    const registered = await registeredWorktree(repoRoot, physicalPath);
    beforeRemove?.();
    if (existsSync(path) || registered) {
      await git(repoRoot, ["worktree", "remove", ...(force === true ? ["--force"] : []), "--", physicalPath], config);
    }
    const merged = await git(repoRoot, ["branch", "--list", "--merged", "HEAD", "--", branch]);
    if (merged.trim()) await git(repoRoot, ["branch", "-d", "--", branch]);
  } catch (error) {
    if (error instanceof DirtyWorktreeError) throw error;
    throw new Error(`无法清理 Git 工作树：${(error as Error).message}`);
  }
}

export async function moveJobWorktree(tree: JobWorktree, target: string): Promise<void> {
  // A process may exit between Git's move and the job.json update. Adopt only this checkout.
  if (!existsSync(tree.path) && existsSync(join(target, ".git")) &&
      await registeredWorktree(tree.repoRoot, realpathSync(target), tree.branch)) return;
  await git(tree.repoRoot, ["worktree", "move", "--", tree.path, target]);
}

/** Either end of Git's bidirectional link may have moved with the assistant directory. */
export async function repairArchivedWorktree(tree: JobWorktree, archive: string): Promise<void> {
  if (tree.cleanedUp || (!isInside(archive, tree.path) && !isInside(archive, tree.repoRoot))) return;
  if (existsSync(join(tree.path, ".git"))) await git(tree.repoRoot, ["worktree", "repair", "--", tree.path]);
}
