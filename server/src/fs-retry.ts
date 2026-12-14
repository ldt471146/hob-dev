// Windows 上文件被杀毒软件、OneDrive 或另一个进程短暂占用时，rename/link 会偶发 EPERM/EACCES/EBUSY。
// 这里统一包一层退避重试：先尝试，失败后等 50/150/400ms 再试，3 次重试都失败才把最后一次错误抛出去。
//
// 服务端启动早期调用 installRenameRetry()，把 fs.renameSync 和 fs.promises.rename 换掉（并用
// syncBuiltinESMExports() 让已经 import 过 node:fs 的模块也看到新函数）；仓库自己的原子写则直接调用
// renameSyncWithRetry / linkSyncWithRetry，即使没走启动入口也有重试。
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

/** 每次失败后的等待时间（毫秒）。数组长度就是最多重试次数。 */
export const RENAME_RETRY_DELAYS: readonly number[] = [50, 150, 400];

const RETRYABLE_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

export function isRetryableFileOpError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" && RETRYABLE_CODES.has(code);
}

export interface SyncRetryOptions {
  delays?: readonly number[];
  rename?: (from: string, to: string) => void;
  sleepSync?: (ms: number) => void;
}

export interface AsyncRetryOptions {
  delays?: readonly number[];
  rename?: (from: string, to: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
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
 * 同步 rename，遇到 EPERM/EACCES/EBUSY 按 50/150/400ms 退避重试。
 * 第一次尝试 + 最多 3 次重试；一直失败时抛最后一次的原始错误。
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
      if (!isRetryableFileOpError(error) || attempt >= delays.length) throw error;
      sleep(delays[attempt]!);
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
      if (!isRetryableFileOpError(error) || attempt >= delays.length) throw error;
      await sleep(delays[attempt]!);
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
      if (!isRetryableFileOpError(error) || attempt >= delays.length) throw error;
      sleep(delays[attempt]!);
    }
  }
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
