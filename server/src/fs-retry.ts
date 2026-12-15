// Windows 上文件被杀毒软件、OneDrive 或另一个进程短暂占用时，rename/link 会偶发 EPERM/EACCES/EBUSY。
// 这里统一包一层退避重试：先尝试，失败后按 RENAME_RETRY_DELAYS 退避（总窗口约 3 秒）再试，
// 重试都失败才把最后一次错误抛出去；每次重试和最终失败都会写 console.warn 方便诊断。
//
// 服务端启动早期调用 installRenameRetry()，把 fs.renameSync 和 fs.promises.rename 换掉（并用
// syncBuiltinESMExports() 让已经 import 过 node:fs 的模块也看到新函数）；仓库自己的原子写则直接调用
// renameSyncWithRetry / linkSyncWithRetry，即使没走启动入口也有重试。
//
// 对「写配置文件」这种可以降级的场景用 writeFileAtomicWithRetry：先写唯一临时文件再 rename，
// 重试都失败时保留旧内容并直接覆盖写目标文件，避免整页因为文件被锁而挂掉。
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

/** 每次失败后的等待时间（毫秒）。数组长度就是最多重试次数；总窗口 3.05 秒。 */
export const RENAME_RETRY_DELAYS: readonly number[] = [50, 100, 200, 400, 800, 1500];

const RETRYABLE_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

/** 文件被占用类错误的排查提示，写进重试/降级/最终失败的日志和错误信息。 */
export const LOCK_HINT = "可能是杀毒软件/同步盘锁住文件，或同时开了两个 Hob";

export function isRetryableFileOpError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" && RETRYABLE_CODES.has(code);
}

export function errorCodeOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" ? code : "UNKNOWN";
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface RetryInfo {
  /** 第几次重试（从 1 开始）。 */
  attempt: number;
  /** 最多重试几次。 */
  total: number;
  /** 这次失败后等待多久再试。 */
  delay: number;
  error: unknown;
  from: string;
  to: string;
}

export interface RetryFailureInfo {
  /** 已经重试了几次（不可重试错误为 0）。 */
  attempts: number;
  total: number;
  error: unknown;
  from: string;
  to: string;
}

export interface SyncRetryOptions {
  delays?: readonly number[];
  rename?: (from: string, to: string) => void;
  sleepSync?: (ms: number) => void;
  /** 每次失败、等待重试前调用；默认写 console.warn。 */
  onRetry?: (info: RetryInfo) => void;
  /** 重试耗尽或遇到不可重试错误时调用；默认写 console.warn。 */
  onFailure?: (info: RetryFailureInfo) => void;
  /** 设为 false 关闭默认 console.warn 日志（测试用）。 */
  log?: boolean;
}

export interface AsyncRetryOptions {
  delays?: readonly number[];
  rename?: (from: string, to: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: RetryInfo) => void;
  onFailure?: (info: RetryFailureInfo) => void;
  log?: boolean;
}

function logRetry(from: string, to: string, error: unknown, attempt: number, total: number, delay: number): void {
  console.warn(
    `[fs-retry] rename 第 ${attempt}/${total} 次重试（${errorCodeOf(error)}，pid=${process.pid}，等待 ${delay}ms）：${from} -> ${to}；${LOCK_HINT}`,
  );
}

function logFailure(from: string, to: string, error: unknown, attempts: number, total: number): void {
  console.warn(
    `[fs-retry] rename 失败（${errorCodeOf(error)}，pid=${process.pid}，已重试 ${attempts}/${total} 次）：${from} -> ${to}：${errorMessageOf(error)}；${LOCK_HINT}`,
  );
}

/** 同步等待：Node 主线程也能用的短阻塞，和 Atomics.wait 同款。 */
export function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

let installed = false;
let originalRenameSync: typeof fs.renameSync | undefined;
let originalRenameAsync: typeof fs.promises.rename | undefined;
let patchedRenameSync: typeof fs.renameSync | undefined;
let patchedRenameAsync: typeof fs.promises.rename | undefined;

/** 取当前生效的同步 rename：没装全局补丁时尊重调用方/测试对 fs.renameSync 的替换。 */
function activeRenameSync(): typeof fs.renameSync {
  const current = fs.renameSync;
  if (installed && current === patchedRenameSync && originalRenameSync) return originalRenameSync;
  return current;
}

function activeRenameAsync(): typeof fs.promises.rename {
  const current = fs.promises.rename;
  if (installed && current === patchedRenameAsync && originalRenameAsync) return originalRenameAsync;
  return current;
}

/**
 * 同步 rename，遇到 EPERM/EACCES/EBUSY 按 RENAME_RETRY_DELAYS 退避重试（约 3 秒窗口）。
 * 第一次尝试 + 最多 delays.length 次重试；一直失败时抛最后一次的原始错误。
 */
export function renameSyncWithRetry(from: string, to: string, options: SyncRetryOptions = {}): void {
  const delays = options.delays ?? RENAME_RETRY_DELAYS;
  const sleep = options.sleepSync ?? sleepSync;
  const rename = options.rename ?? ((a: string, b: string) => activeRenameSync()(a, b));
  for (let attempt = 0; ; attempt += 1) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      if (!isRetryableFileOpError(error) || attempt >= delays.length) {
        if (options.log !== false) {
          if (options.onFailure) options.onFailure({ attempts: attempt, total: delays.length, error, from, to });
          else logFailure(from, to, error, attempt, delays.length);
        }
        throw error;
      }
      const delay = delays[attempt]!;
      if (options.log !== false) {
        if (options.onRetry) options.onRetry({ attempt: attempt + 1, total: delays.length, delay, error, from, to });
        else logRetry(from, to, error, attempt + 1, delays.length, delay);
      }
      sleep(delay);
    }
  }
}

/** 异步 rename，同样对 EPERM/EACCES/EBUSY 退避重试。 */
export async function renameWithRetry(from: string, to: string, options: AsyncRetryOptions = {}): Promise<void> {
  const delays = options.delays ?? RENAME_RETRY_DELAYS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const rename = options.rename ?? ((a: string, b: string) => activeRenameAsync()(a, b));
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!isRetryableFileOpError(error) || attempt >= delays.length) {
        if (options.log !== false) {
          if (options.onFailure) options.onFailure({ attempts: attempt, total: delays.length, error, from, to });
          else logFailure(from, to, error, attempt, delays.length);
        }
        throw error;
      }
      const delay = delays[attempt]!;
      if (options.log !== false) {
        if (options.onRetry) options.onRetry({ attempt: attempt + 1, total: delays.length, delay, error, from, to });
        else logRetry(from, to, error, attempt + 1, delays.length, delay);
      }
      await sleep(delay);
    }
  }
}

/** 同步 link（头像用独占发布），同样对短暂占用重试。 */
export function linkSyncWithRetry(existingPath: string, newPath: string, options: Omit<SyncRetryOptions, "rename"> & { link?: (existingPath: string, newPath: string) => void } = {}): void {
  const delays = options.delays ?? RENAME_RETRY_DELAYS;
  const sleep = options.sleepSync ?? sleepSync;
  const link = options.link ?? ((a: string, b: string) => fs.linkSync(a, b));
  for (let attempt = 0; ; attempt += 1) {
    try {
      link(existingPath, newPath);
      return;
    } catch (error) {
      if (!isRetryableFileOpError(error) || attempt >= delays.length) {
        if (options.log !== false) {
          if (options.onFailure) options.onFailure({ attempts: attempt, total: delays.length, error, from: existingPath, to: newPath });
          else logFailure(existingPath, newPath, error, attempt, delays.length);
        }
        throw error;
      }
      const delay = delays[attempt]!;
      if (options.log !== false) {
        if (options.onRetry) options.onRetry({ attempt: attempt + 1, total: delays.length, delay, error, from: existingPath, to: newPath });
        else logRetry(existingPath, newPath, error, attempt + 1, delays.length, delay);
      }
      sleep(delay);
    }
  }
}

export interface AtomicWriteOptions {
  /** rename 失败后的退避；默认 RENAME_RETRY_DELAYS。 */
  delays?: readonly number[];
  /** 临时文件路径；默认每次生成唯一名字（含 pid、时间戳、随机后缀）。 */
  tempPath?: string;
  /** 日志里显示的名字；默认目标路径。 */
  label?: string;
  /** 诊断日志出口；默认 console.warn（桌面版会进 %APPDATA%\\Hob\\logs\\backend.log）。 */
  logger?: (message: string) => void;
  // 以下供测试注入；默认直接用 node:fs。
  writeFile?: (path: string, content: string) => void;
  rename?: (from: string, to: string) => void;
  readFile?: (path: string) => string;
  unlink?: (path: string) => void;
  sleepSync?: (ms: number) => void;
}

/** 每次调用都不同的临时文件名：同 pid 并发/重入也不会写同一个 tmp。 */
function uniqueTempPath(targetPath: string): string {
  return `${targetPath}.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}.tmp`;
}

function readExistingFile(path: string, readFile: (path: string) => string): { exists: boolean; content?: string } {
  try {
    return { exists: true, content: readFile(path) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null | undefined)?.code === "ENOENT") return { exists: false };
    throw error;
  }
}

function atomicFailure(label: string, renameError: unknown, overwriteError: unknown, retries: number): Error {
  const error = new Error(
    `写入 ${label} 失败：rename 重试 ${retries} 次仍 ${errorCodeOf(renameError)}，降级覆盖写也失败（${errorCodeOf(overwriteError)}：${errorMessageOf(overwriteError)}）。${LOCK_HINT}。`,
    { cause: overwriteError },
  ) as NodeJS.ErrnoException;
  const code = (overwriteError as NodeJS.ErrnoException | null | undefined)?.code
    ?? (renameError as NodeJS.ErrnoException | null | undefined)?.code;
  if (typeof code === "string") error.code = code;
  return error;
}

/**
 * 配置文件的原子写：先写唯一临时文件，再 rename 到目标。
 * rename 遇到 EPERM/EACCES/EBUSY 会按 delays 重试；重试耗尽后不直接抛错，而是保留旧内容并降级为
 * 直接覆盖写目标文件（尽力删掉 tmp），覆盖写成功就继续；只有覆盖写也失败才恢复旧内容并抛错。
 */
export function writeFileAtomicWithRetry(targetPath: string, content: string, options: AtomicWriteOptions = {}): void {
  const delays = options.delays ?? RENAME_RETRY_DELAYS;
  const pid = process.pid;
  const label = options.label ?? targetPath;
  const log = options.logger ?? ((message: string) => console.warn(message));
  const writeFile = options.writeFile ?? ((path: string, data: string) => fs.writeFileSync(path, data));
  const readFile = options.readFile ?? ((path: string) => fs.readFileSync(path, "utf8"));
  const unlink = options.unlink ?? ((path: string) => fs.rmSync(path, { force: true }));
  const tmp = options.tempPath ?? uniqueTempPath(targetPath);

  const cleanupTmp = (): void => {
    try {
      unlink(tmp);
    } catch (error) {
      log(`[fs-retry] 清理临时文件失败（${errorCodeOf(error)}，pid=${pid}）：${tmp}；${LOCK_HINT}`);
    }
  };

  try {
    writeFile(tmp, content);
  } catch (error) {
    log(`[fs-retry] 写临时文件失败（${errorCodeOf(error)}，pid=${pid}，重试 0/${delays.length} 次）：${tmp}：${errorMessageOf(error)}；${LOCK_HINT}`);
    cleanupTmp();
    throw error;
  }

  let renameError: unknown;
  try {
    renameSyncWithRetry(tmp, targetPath, {
      delays,
      ...(options.rename ? { rename: options.rename } : {}),
      ...(options.sleepSync ? { sleepSync: options.sleepSync } : {}),
      onRetry: ({ attempt, total, delay, error }) => {
        log(`[fs-retry] 写入 ${label}：rename 第 ${attempt}/${total} 次重试（${errorCodeOf(error)}，pid=${pid}，等待 ${delay}ms）：${tmp} -> ${targetPath}；${LOCK_HINT}`);
      },
      onFailure: ({ attempts, total, error }) => {
        log(`[fs-retry] 写入 ${label}：rename 失败（${errorCodeOf(error)}，pid=${pid}，已重试 ${attempts}/${total} 次）：${tmp} -> ${targetPath}：${errorMessageOf(error)}；${LOCK_HINT}`);
      },
    });
    return;
  } catch (error) {
    renameError = error;
  }

  if (!isRetryableFileOpError(renameError)) {
    cleanupTmp();
    throw renameError;
  }

  log(`[fs-retry] 写入 ${label} 的 rename 重试 ${delays.length} 次仍失败（${errorCodeOf(renameError)}，pid=${pid}），降级为直接覆盖写目标文件；${LOCK_HINT}`);

  let existing: { exists: boolean; content?: string };
  try {
    existing = readExistingFile(targetPath, readFile);
  } catch (error) {
    log(`[fs-retry] 读取 ${label} 旧内容失败（${errorCodeOf(error)}，pid=${pid}），无法安全降级覆盖，放弃写入；${LOCK_HINT}`);
    cleanupTmp();
    const failure = new Error(
      `写入 ${label} 失败：rename 重试 ${delays.length} 次仍 ${errorCodeOf(renameError)}，读取旧内容也失败（${errorCodeOf(error)}：${errorMessageOf(error)}）。${LOCK_HINT}。`,
      { cause: error },
    ) as NodeJS.ErrnoException;
    if (typeof (error as NodeJS.ErrnoException | null | undefined)?.code === "string") failure.code = (error as NodeJS.ErrnoException).code;
    throw failure;
  }

  try {
    writeFile(targetPath, content);
  } catch (overwriteError) {
    log(`[fs-retry] 写入 ${label} 降级覆盖写也失败（${errorCodeOf(overwriteError)}，pid=${pid}）：${errorMessageOf(overwriteError)}；${LOCK_HINT}`);
    if (existing.exists && existing.content !== undefined) {
      try {
        writeFile(targetPath, existing.content);
        log(`[fs-retry] 已恢复 ${label} 的旧内容（pid=${pid}）`);
      } catch (restoreError) {
        log(`[fs-retry] 恢复 ${label} 旧内容失败（${errorCodeOf(restoreError)}，pid=${pid}）：${errorMessageOf(restoreError)}；${LOCK_HINT}`);
      }
    } else if (!existing.exists) {
      try {
        unlink(targetPath);
      } catch (cleanupError) {
        log(`[fs-retry] 清理半写的 ${label} 失败（${errorCodeOf(cleanupError)}，pid=${pid}）：${errorMessageOf(cleanupError)}`);
      }
    }
    cleanupTmp();
    throw atomicFailure(label, renameError, overwriteError, delays.length);
  }

  cleanupTmp();
  log(`[fs-retry] ${label} 已降级覆盖写成功（pid=${pid}，rename 失败 ${errorCodeOf(renameError)}，重试 ${delays.length} 次）`);
}

/**
 * 把 fs.renameSync 和 fs.promises.rename 换成带重试的版本。幂等；必须在引擎加载之前调用。
 * 用 syncBuiltinESMExports() 同步已经 `import { renameSync } from "node:fs"` 的模块绑定。
 */
export function installRenameRetry(): void {
  if (installed) return;
  installed = true;
  originalRenameSync = fs.renameSync;
  originalRenameAsync = fs.promises.rename;
  patchedRenameSync = ((from: string, to: string) => renameSyncWithRetry(from, to, { rename: (a, b) => originalRenameSync!(a, b) })) as typeof fs.renameSync;
  patchedRenameAsync = ((from: string, to: string) => renameWithRetry(from, to, { rename: (a, b) => originalRenameAsync!(a, b) })) as typeof fs.promises.rename;
  fs.renameSync = patchedRenameSync;
  fs.promises.rename = patchedRenameAsync;
  syncBuiltinESMExports();
}
