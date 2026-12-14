// 打包后的运行时是一个 .tar.zst 单文件：安装阶段只落 1 个大文件 + 1 个元数据，
// 首次启动（或升级后首次启动）在 main 进程里解压到 userData/runtime/<shellCompat>/<归档指纹>，
// 之后每次启动只读标记文件，直接复用；升级时旧目录会被清理。
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, statfs, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Transform, pipeline as streamPipeline } from "node:stream";
import { createZstdDecompress } from "node:zlib";
import { hasRequiredRuntimeFiles } from "./runtime-override.ts";

export const RUNTIME_MARKER = ".hob-runtime.json";
export const RUNTIME_ARCHIVE_NAME = "runtime.tar.zst";

export interface RuntimeArchiveInfo {
  shellCompat: string;
  version: string;
  archive: string;
  archiveFormat: "tar.zst";
  archiveSha256: string;
  archiveSize: number;
  archiveFiles: number;
  archiveBytes: number;
  archiveLevel?: number;
}

export interface RuntimeProgress {
  phase: "extract" | "verify";
  percent: number;
  filesDone: number;
  filesTotal: number;
  bytesDone: number;
  bytesTotal: number;
}

export interface PreparedRuntime {
  root: string;
  info: RuntimeArchiveInfo;
  extracted: boolean;
}

export interface EnsureRuntimeOptions {
  resourcesRuntimeDir: string;
  userData: string;
  onProgress?: (progress: RuntimeProgress) => void;
  signal?: AbortSignal;
}

interface RuntimeMarker {
  shellCompat: string;
  archiveSha256: string;
  version: string;
  files: number;
  bytes: number;
}

class RuntimeArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeArchiveError";
  }
}

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function readRuntimeArchiveInfo(resourcesRuntimeDir: string): RuntimeArchiveInfo | null {
  try {
    const raw = JSON.parse(readFileSync(join(resourcesRuntimeDir, "shell-compat.json"), "utf8"));
    if (typeof raw?.shellCompat !== "string" || !/^[0-9a-f]{12}$/.test(raw.shellCompat)) return null;
    if (raw.archive === undefined) return null;
    if (typeof raw.archive !== "string" || !/^[A-Za-z0-9._-]+\.tar\.zst$/.test(raw.archive)) return null;
    if (typeof raw.archiveSha256 !== "string" || !/^[0-9a-f]{64}$/.test(raw.archiveSha256)) return null;
    if (typeof raw.version !== "string" || !raw.version) return null;
    if (!isNonNegativeInt(raw.archiveSize) || !isNonNegativeInt(raw.archiveFiles) || !isNonNegativeInt(raw.archiveBytes)) return null;
    if (raw.archiveFormat !== undefined && raw.archiveFormat !== "tar.zst") return null;
    return {
      shellCompat: raw.shellCompat,
      version: raw.version,
      archive: raw.archive,
      archiveFormat: "tar.zst",
      archiveSha256: raw.archiveSha256,
      archiveSize: raw.archiveSize,
      archiveFiles: raw.archiveFiles,
      archiveBytes: raw.archiveBytes,
      ...(isNonNegativeInt(raw.archiveLevel) ? { archiveLevel: raw.archiveLevel } : {}),
    };
  } catch {
    return null;
  }
}

export function runtimeTargetDir(userData: string, info: RuntimeArchiveInfo): string {
  return join(userData, "runtime", info.shellCompat, info.archiveSha256.slice(0, 16));
}

function readMarker(dir: string): RuntimeMarker | null {
  try {
    const raw = JSON.parse(readFileSync(join(dir, RUNTIME_MARKER), "utf8"));
    if (typeof raw?.shellCompat !== "string" || typeof raw?.archiveSha256 !== "string" || typeof raw?.version !== "string") return null;
    return raw as RuntimeMarker;
  } catch {
    return null;
  }
}

export async function isRuntimeReady(targetDir: string, info: RuntimeArchiveInfo): Promise<boolean> {
  const marker = readMarker(targetDir);
  if (!marker || marker.shellCompat !== info.shellCompat || marker.archiveSha256 !== info.archiveSha256 || marker.version !== info.version) {
    return false;
  }
  return hasRequiredRuntimeFiles(targetDir);
}

export function requiredDiskBytes(info: RuntimeArchiveInfo): number {
  // 每个小文件至少占一个文件系统块（按 4 KiB 估算），避免只看内容字节导致解压到一半才 ENOSPC。
  return info.archiveBytes + info.archiveFiles * 4096;
}

export async function assertEnoughSpace(parentDir: string, info: RuntimeArchiveInfo): Promise<void> {
  try {
    const stats = await statfs(parentDir);
    const free = Number(stats.bavail) * Number(stats.bsize);
    const required = requiredDiskBytes(info);
    if (Number.isFinite(free) && free > 0 && free < required) {
      throw new RuntimeArchiveError(
        `磁盘空间不足，无法解压运行环境（需要约 ${Math.ceil(required / 1048576)} MB 可用空间，当前只剩 ${Math.floor(free / 1048576)} MB）。请清理磁盘空间后重试。`,
      );
    }
  } catch (error) {
    if (error instanceof RuntimeArchiveError) throw error;
    // statfs 在个别文件系统上不可用时不拦截，真正写满时还有 ENOSPC 错误兜底。
  }
}

export function formatRuntimeError(error: unknown, context: { archivePath: string; targetDir: string; info?: RuntimeArchiveInfo }): Error {
  if (error instanceof RuntimeArchiveError) return error;
  const code = (error as NodeJS.ErrnoException)?.code;
  const message = error instanceof Error ? error.message : String(error);
  const needMiB = context.info ? Math.ceil(requiredDiskBytes(context.info) / 1048576) : undefined;
  if (code === "ENOSPC" || code === "EDQUOT") {
    return new RuntimeArchiveError(`磁盘空间不足，无法解压运行环境${needMiB ? `（至少需要约 ${needMiB} MB 可用空间）` : ""}。请清理磁盘空间后重试。`);
  }
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
    return new RuntimeArchiveError(`没有权限写入运行环境目录 ${context.targetDir}（${code}）。请检查目录权限，或将 Hob 加入安全软件白名单后重试。`);
  }
  if (code === "ENOENT") {
    return new RuntimeArchiveError(`找不到运行时归档：${context.archivePath}。安装可能不完整，请重新安装 Hob。`);
  }
  return new RuntimeArchiveError(`解压运行环境失败：${message}。目标目录：${context.targetDir}。可关闭安全软件后重试；若仍失败，请重新安装 Hob。`);
}

export function isSafeRuntimePath(rel: string): boolean {
  if (!rel || rel.includes("\0") || rel.includes("\\")) return false;
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return false;
  return rel.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

function fieldString(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length);
  const end = slice.indexOf(0);
  return (end === -1 ? slice : slice.subarray(0, end)).toString("utf8");
}

function parseOctal(block: Buffer, start: number, length: number): number {
  const text = fieldString(block, start, length).trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new RuntimeArchiveError("运行时归档头损坏（八进制字段无效）");
  const value = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(value)) throw new RuntimeArchiveError("运行时归档头损坏（字段溢出）");
  return value;
}

interface TarHeader {
  path: string;
  size: number;
  mode: number;
  type: "file" | "dir";
}

function parseTarHeader(block: Buffer): TarHeader | null {
  if (block.every(byte => byte === 0)) return null;
  const name = fieldString(block, 0, 100);
  const prefix = fieldString(block, 345, 155);
  const rel = (prefix ? `${prefix}/${name}` : name).replace(/^(?:\.\/)+/, "");
  const mode = parseOctal(block, 100, 8);
  const size = parseOctal(block, 124, 12);
  const typeFlag = String.fromCharCode(block[156] || 0x30);
  const storedChecksum = parseOctal(block, 148, 8);
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += i >= 148 && i < 156 ? 0x20 : block[i];
  if (checksum !== storedChecksum) throw new RuntimeArchiveError("运行时归档头校验失败（文件可能损坏）");
  if (typeFlag === "5") {
    if (rel && !isSafeRuntimePath(rel.replace(/\/$/, ""))) throw new RuntimeArchiveError(`运行时归档包含不安全的路径：${rel}`);
    return { path: rel, size: 0, mode, type: "dir" };
  }
  if (typeFlag !== "0" && typeFlag !== "\0") throw new RuntimeArchiveError(`运行时归档包含不支持的条目类型：${typeFlag}`);
  if (!rel) throw new RuntimeArchiveError("运行时归档包含空路径");
  if (!isSafeRuntimePath(rel)) throw new RuntimeArchiveError(`运行时归档包含不安全的路径：${rel}`);
  return { path: rel, size, mode, type: "file" };
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(code ?? "")) throw error;
      await new Promise(resolveDelay => setTimeout(resolveDelay, 100 * (attempt + 1)));
    }
  }
}

export async function extractRuntimeArchive(
  archivePath: string,
  targetDir: string,
  info: RuntimeArchiveInfo,
  options: { onProgress?: (progress: RuntimeProgress) => void; signal?: AbortSignal } = {},
): Promise<void> {
  const parent = dirname(targetDir);
  let tempDir = "";
  try {
    await mkdir(parent, { recursive: true, mode: 0o700 });
    tempDir = await mkdtemp(join(parent, ".tmp-"));
  } catch (error) {
    throw formatRuntimeError(error, { archivePath, targetDir, info });
  }
  const filesTotal = info.archiveFiles;
  const bytesTotal = info.archiveBytes;
  let filesDone = 0;
  let bytesDone = 0;
  let lastEmit = 0;
  const emit = (force = false) => {
    const now = Date.now();
    if (!force && now - lastEmit < 80) return;
    lastEmit = now;
    const ratio = bytesTotal > 0 ? bytesDone / bytesTotal : filesTotal > 0 ? filesDone / filesTotal : 0;
    options.onProgress?.({
      phase: "extract",
      percent: Math.max(0, Math.min(100, ratio * 100)),
      filesDone, filesTotal, bytesDone, bytesTotal,
    });
  };
  try {
    emit(true);
    const source = createReadStream(archivePath);
    const hash = createHash("sha256");
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    const decompressor = createZstdDecompress();
    let pipelineError: Error | undefined;
    const abortPipeline = () => {
      const error = new Error("运行环境解压已取消");
      error.name = "AbortError";
      source.destroy(error);
      meter.destroy(error);
      decompressor.destroy(error);
    };
    options.signal?.addEventListener("abort", abortPipeline, { once: true });
    if (options.signal?.aborted) abortPipeline();
    const completion = new Promise<void>((resolveCompletion) => {
      streamPipeline(source, meter, decompressor, (error?: NodeJS.ErrnoException | null) => {
        if (error && !pipelineError) pipelineError = error;
        resolveCompletion();
      });
    });
    let pending = Buffer.alloc(0);
    let current: { path: string; size: number; remaining: number; mode: number; chunks: Buffer[] } | undefined;
    let padding = 0;
    let ended = false;

    const writeEntry = async (entry: { path: string; mode: number; chunks: Buffer[] }) => {
      const dest = join(tempDir, ...entry.path.split("/"));
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, Buffer.concat(entry.chunks), { mode: entry.mode & 0o777 });
      filesDone += 1;
      emit();
    };

    for await (const chunk of decompressor) {
      options.signal?.throwIfAborted();
      let buffer = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (buffer.length > 0) {
        if (padding > 0) {
          const skip = Math.min(padding, buffer.length);
          padding -= skip;
          buffer = buffer.subarray(skip);
          continue;
        }
        if (current) {
          const take = Math.min(current.remaining, buffer.length);
          if (take > 0) {
            current.chunks.push(Buffer.from(buffer.subarray(0, take)));
            current.remaining -= take;
            bytesDone += take;
            buffer = buffer.subarray(take);
            emit();
          }
          if (current.remaining === 0) {
            const entry = current;
            current = undefined;
            padding = (512 - (entry.size % 512)) % 512;
            await writeEntry(entry);
          }
          continue;
        }
        if (buffer.length < 512) break;
        const header = parseTarHeader(buffer.subarray(0, 512));
        buffer = buffer.subarray(512);
        if (header === null) {
          ended = true;
          buffer = Buffer.alloc(0);
          break;
        }
        if (header.type === "dir") continue;
        if (header.size === 0) {
          await writeEntry({ path: header.path, mode: header.mode, chunks: [] });
          continue;
        }
        current = { path: header.path, size: header.size, remaining: header.size, mode: header.mode, chunks: [] };
      }
      pending = buffer.length ? Buffer.from(buffer) : Buffer.alloc(0);
    }

    await completion;
    options.signal?.removeEventListener("abort", abortPipeline);
    if (pipelineError) throw pipelineError;
    if (options.signal?.aborted) options.signal.throwIfAborted();
    if (current) throw new RuntimeArchiveError("运行时归档不完整（最后一个文件被截断）");
    if (padding > 0) throw new RuntimeArchiveError("运行时归档不完整（文件填充缺失）");
    if (!ended) throw new RuntimeArchiveError("运行时归档不完整（缺少结束块）");
    const actual = hash.digest("hex");
    if (actual !== info.archiveSha256) {
      throw new RuntimeArchiveError("运行时归档校验失败（文件损坏或被修改），请重新安装 Hob。");
    }
    if (filesDone !== filesTotal || bytesDone !== bytesTotal) {
      throw new RuntimeArchiveError("运行时归档内容与安装包清单不一致，请重新安装 Hob。");
    }
    const marker: RuntimeMarker = {
      shellCompat: info.shellCompat,
      archiveSha256: info.archiveSha256,
      version: info.version,
      files: filesDone,
      bytes: bytesDone,
    };
    await writeFile(join(tempDir, RUNTIME_MARKER), JSON.stringify(marker, null, 2) + "\n");
    await rm(targetDir, { recursive: true, force: true });
    await renameWithRetry(tempDir, targetDir);
    options.onProgress?.({ phase: "extract", percent: 100, filesDone, filesTotal, bytesDone, bytesTotal });
  } catch (error) {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    if (options.signal?.aborted || (error as Error)?.name === "AbortError") throw error;
    throw formatRuntimeError(error, { archivePath, targetDir, info });
  }
}

export async function ensureBundledRuntime(options: EnsureRuntimeOptions): Promise<PreparedRuntime> {
  const { resourcesRuntimeDir, userData } = options;
  const info = readRuntimeArchiveInfo(resourcesRuntimeDir);
  if (!info) {
    throw new RuntimeArchiveError("安装包缺少运行时归档信息（resources/runtime/shell-compat.json），请重新安装 Hob。");
  }
  const targetDir = runtimeTargetDir(userData, info);
  if (await isRuntimeReady(targetDir, info)) {
    return { root: targetDir, info, extracted: false };
  }
  const archivePath = join(resourcesRuntimeDir, info.archive);
  if (!existsSync(archivePath)) {
    throw new RuntimeArchiveError(`找不到运行时归档：${archivePath}。安装可能不完整，请重新安装 Hob。`);
  }
  const parent = dirname(targetDir);
  try {
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await assertEnoughSpace(parent, info);
    // 上次被强制退出可能留下 .tmp-* 目录，先清掉再解压。
    for (const name of await readdir(parent)) {
      if (name.startsWith(".tmp-")) await rm(join(parent, name), { recursive: true, force: true }).catch(() => {});
    }
  } catch (error) {
    throw formatRuntimeError(error, { archivePath, targetDir, info });
  }
  await extractRuntimeArchive(archivePath, targetDir, info, options);
  return { root: targetDir, info, extracted: true };
}

export async function pruneBundledRuntimes(userData: string, keepRoot: string): Promise<void> {
  const runtimeRoot = resolve(userData, "runtime");
  const keep = resolve(keepRoot);
  if (!keep.startsWith(runtimeRoot + sep)) return;
  if (!existsSync(runtimeRoot)) return;
  const keepShell = dirname(keep);
  for (const entry of await readdir(runtimeRoot, { withFileTypes: true })) {
    const shellPath = join(runtimeRoot, entry.name);
    if (!entry.isDirectory() || resolve(shellPath) !== resolve(keepShell)) {
      await rm(shellPath, { recursive: true, force: true }).catch(() => {});
      continue;
    }
    for (const child of await readdir(shellPath)) {
      const childPath = join(shellPath, child);
      if (resolve(childPath) !== keep) await rm(childPath, { recursive: true, force: true }).catch(() => {});
    }
  }
}
