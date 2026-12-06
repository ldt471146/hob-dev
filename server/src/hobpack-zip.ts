// .hobpack 用的最小 ZIP 读写：只支持 Store/Deflate、普通文件、无加密无多卷，
// 逐条读中央目录再按本地头核对，解压时用 maxOutputLength 硬限，超了立刻停。
// 自己实现（不引第三方）是为了把条目数、单条/累计解压上限、路径和类型检查都放在一个地方，
// 并且写出来的字节可复现（固定时间戳、固定顺序）。
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";
import { HOBPACK_MAX_ENTRIES, HOBPACK_MAX_UNPACKED_BYTES, packPathError } from "../../shared/hobpack.ts";

export type ZipErrorCode = "HOBPACK_NOT_ZIP" | "HOBPACK_TOO_LARGE" | "HOBPACK_PATH_REJECTED" | "HOBPACK_CONTENT_REJECTED";

export class ZipError extends Error {
  code: ZipErrorCode;
  constructor(code: ZipErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * 错误码对应的 HTTP 状态，按语义分三档：
 * - 415：压根不是 ZIP，或者是本实现不支持的 ZIP 结构（加密/多卷/ZIP64/数据描述符/非 Store-Deflate/头部自相矛盾）；
 * - 422：确实是能解析的 ZIP，但内容不合法（路径穿越、软链、重复条目、CRC、解压失败、解压长度不符）；
 * - 413：体积/条目数超限。
 * 与 HOBPACK-API.md 的错误码表一一对应。
 */
export const ZIP_ERROR_STATUS: Record<ZipErrorCode, 413 | 415 | 422> = {
  HOBPACK_NOT_ZIP: 415,
  HOBPACK_TOO_LARGE: 413,
  HOBPACK_PATH_REJECTED: 422,
  HOBPACK_CONTENT_REJECTED: 422,
};

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
/** 固定时间戳：1980-01-01 00:00（DOS 最小），保证同样内容写出同样的字节。 */
const DOS_TIME = 0;
const DOS_DATE = (1 << 5) | 1;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
  path: string;
  data: Uint8Array;
}

function write16(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value, true);
}
function write32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value >>> 0, true);
}

/** 按给定顺序写一个 ZIP；目录条目一律省略。 */
export function writeZip(entries: ZipEntry[]): Uint8Array {
  if (entries.length > 0xffff) throw new ZipError("HOBPACK_TOO_LARGE", "条目太多");
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.path);
    const raw = entry.data;
    const deflated = deflateRawSync(raw, { level: 9 });
    const method = deflated.byteLength < raw.byteLength ? 8 : 0;
    const payload = method === 8 ? new Uint8Array(deflated) : raw;
    const crc = crc32(raw);

    const local = new Uint8Array(30 + name.byteLength);
    const localView = new DataView(local.buffer);
    write32(localView, 0, LOCAL_SIG);
    write16(localView, 4, 20);
    write16(localView, 6, 0);
    write16(localView, 8, method);
    write16(localView, 10, DOS_TIME);
    write16(localView, 12, DOS_DATE);
    write32(localView, 14, crc);
    write32(localView, 18, payload.byteLength);
    write32(localView, 22, raw.byteLength);
    write16(localView, 26, name.byteLength);
    write16(localView, 28, 0);
    local.set(name, 30);
    chunks.push(local, payload);

    const header = new Uint8Array(46 + name.byteLength);
    const headerView = new DataView(header.buffer);
    write32(headerView, 0, CENTRAL_SIG);
    write16(headerView, 4, 0x0314); // 3 = Unix
    write16(headerView, 6, 20);
    write16(headerView, 8, 0);
    write16(headerView, 10, method);
    write16(headerView, 12, DOS_TIME);
    write16(headerView, 14, DOS_DATE);
    write32(headerView, 16, crc);
    write32(headerView, 20, payload.byteLength);
    write32(headerView, 24, raw.byteLength);
    write16(headerView, 28, name.byteLength);
    write16(headerView, 30, 0);
    write16(headerView, 32, 0);
    write16(headerView, 34, 0);
    write16(headerView, 36, 0);
    write32(headerView, 38, (0o100644 << 16) >>> 0);
    write32(headerView, 42, offset);
    header.set(name, 46);
    central.push(header);

    offset += local.byteLength + payload.byteLength;
  }
  const centralSize = central.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  write32(eocdView, 0, EOCD_SIG);
  write16(eocdView, 4, 0);
  write16(eocdView, 6, 0);
  write16(eocdView, 8, entries.length);
  write16(eocdView, 10, entries.length);
  write32(eocdView, 12, centralSize);
  write32(eocdView, 16, offset);
  write16(eocdView, 20, 0);
  const total = offset + centralSize + eocd.byteLength;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of [...chunks, ...central, eocd]) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
}

export interface ReadZipOptions {
  maxEntries?: number;
  maxUnpackedBytes?: number;
  maxEntryBytes?: number;
  /** 只要这些路径（在解压前就能跳过不认识的条目，省内存）。不填表示都要。 */
  accept?: (path: string) => boolean;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** 读 ZIP：严格校验中央目录、本地头、CRC、长度和路径；解压总量有硬上限。 */
export function readZip(bytes: Uint8Array, options: ReadZipOptions = {}): ZipEntry[] {
  const maxEntries = options.maxEntries ?? HOBPACK_MAX_ENTRIES;
  const maxUnpacked = options.maxUnpackedBytes ?? HOBPACK_MAX_UNPACKED_BYTES;
  const maxEntry = options.maxEntryBytes ?? maxUnpacked;
  if (bytes.byteLength < 22) throw new ZipError("HOBPACK_NOT_ZIP", "不是 ZIP 文件");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdAt = findEocd(view);
  if (eocdAt < 0) throw new ZipError("HOBPACK_NOT_ZIP", "不是 ZIP 文件（找不到中央目录结尾）");
  const diskNumber = view.getUint16(eocdAt + 4, true);
  const centralDisk = view.getUint16(eocdAt + 6, true);
  const onDisk = view.getUint16(eocdAt + 8, true);
  const total = view.getUint16(eocdAt + 10, true);
  const centralSize = view.getUint32(eocdAt + 12, true);
  const centralOffset = view.getUint32(eocdAt + 16, true);
  const commentLength = view.getUint16(eocdAt + 20, true);
  if (diskNumber !== 0 || centralDisk !== 0 || onDisk !== total) throw new ZipError("HOBPACK_NOT_ZIP", "不接受多卷 ZIP");
  if (eocdAt + 22 + commentLength !== bytes.byteLength) throw new ZipError("HOBPACK_NOT_ZIP", "ZIP 结尾长度不对");
  if (centralOffset === 0xffffffff || centralSize === 0xffffffff) throw new ZipError("HOBPACK_NOT_ZIP", "不支持 ZIP64");
  if (total > maxEntries) throw new ZipError("HOBPACK_TOO_LARGE", "条目太多");
  if (centralOffset + centralSize > eocdAt) throw new ZipError("HOBPACK_NOT_ZIP", "中央目录越界");

  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  const seenFolded = new Set<string>();
  let unpacked = 0;
  let cursor = centralOffset;
  for (let index = 0; index < total; index += 1) {
    if (cursor + 46 > centralOffset + centralSize) throw new ZipError("HOBPACK_NOT_ZIP", "中央目录条目截断");
    if (view.getUint32(cursor, true) !== CENTRAL_SIG) throw new ZipError("HOBPACK_NOT_ZIP", "中央目录条目签名不对");
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const crc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const declaredSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const externalAttributes = view.getUint32(cursor + 38, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const next = cursor + 46 + nameLength + extraLength + commentLen;
    if (next > centralOffset + centralSize) throw new ZipError("HOBPACK_NOT_ZIP", "中央目录条目越界");
    if (flags & 0x1) throw new ZipError("HOBPACK_NOT_ZIP", "不接受加密 ZIP");
    if (flags & 0x8) throw new ZipError("HOBPACK_NOT_ZIP", "不接受带数据描述符的 ZIP");
    if (method !== 0 && method !== 8) throw new ZipError("HOBPACK_NOT_ZIP", "只接受 Store/Deflate");
    if ([compressedSize, declaredSize, localOffset].includes(0xffffffff)) throw new ZipError("HOBPACK_NOT_ZIP", "不支持 ZIP64");
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    let path: string;
    try { path = utf8.decode(nameBytes); }
    catch { throw new ZipError("HOBPACK_PATH_REJECTED", "路径不是合法 UTF-8"); }
    // 外部属性只用来识别类型：软链、硬链、目录、设备文件一律不要
    const unixMode = (externalAttributes >>> 16) & 0xffff;
    const fileType = unixMode & 0o170000;
    if (fileType === 0o120000) throw new ZipError("HOBPACK_PATH_REJECTED", "不接受符号链接条目");
    if (fileType && fileType !== 0o100000 && fileType !== 0o040000) throw new ZipError("HOBPACK_PATH_REJECTED", "不接受特殊类型条目");
    const isDirectory = path.endsWith("/") || fileType === 0o040000;
    if (isDirectory) {
      if (declaredSize !== 0) throw new ZipError("HOBPACK_PATH_REJECTED", "目录条目不能带内容");
      cursor = next;
      continue;
    }
    const pathProblem = packPathError(path);
    if (pathProblem) throw new ZipError("HOBPACK_PATH_REJECTED", `路径不合规：${pathProblem}`);
    if (seen.has(path)) throw new ZipError("HOBPACK_CONTENT_REJECTED", "归档里有重复条目");
    if (seenFolded.has(path.toLowerCase())) throw new ZipError("HOBPACK_CONTENT_REJECTED", "归档里有大小写折叠后重复的条目");
    seen.add(path);
    seenFolded.add(path.toLowerCase());
    if (declaredSize > maxEntry) throw new ZipError("HOBPACK_TOO_LARGE", "单个文件太大");
    if (unpacked + declaredSize > maxUnpacked) throw new ZipError("HOBPACK_TOO_LARGE", "解压后总量太大");

    // 本地头和中央目录必须对得上（防止同一份 ZIP 里两处说法不一致）
    if (localOffset + 30 > bytes.byteLength) throw new ZipError("HOBPACK_NOT_ZIP", "本地头越界");
    if (view.getUint32(localOffset, true) !== LOCAL_SIG) throw new ZipError("HOBPACK_NOT_ZIP", "本地头签名不对");
    const localFlags = view.getUint16(localOffset + 6, true);
    const localMethod = view.getUint16(localOffset + 8, true);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    if (localMethod !== method) throw new ZipError("HOBPACK_NOT_ZIP", "本地头与中央目录的压缩方式不一致");
    if (localFlags !== flags) throw new ZipError("HOBPACK_NOT_ZIP", "本地头与中央目录的标志位不一致");
    if (localNameLength !== nameLength) throw new ZipError("HOBPACK_NOT_ZIP", "本地头与中央目录的文件名长度不一致");
    if (localOffset + 30 + localNameLength + localExtraLength + compressedSize > bytes.byteLength) {
      throw new ZipError("HOBPACK_NOT_ZIP", "条目数据越界");
    }
    if (options.accept && !options.accept(path)) { cursor = next; continue; }
    const payload = bytes.subarray(localOffset + 30 + localNameLength + localExtraLength, localOffset + 30 + localNameLength + localExtraLength + compressedSize);
    let data: Uint8Array;
    if (method === 0) {
      if (compressedSize !== declaredSize) throw new ZipError("HOBPACK_NOT_ZIP", "Store 条目的长度不一致");
      data = new Uint8Array(payload);
    } else {
      try {
        // maxOutputLength 是硬限：声明大小撒谎时解压到上限就抛错，不会把内存吃光
        const limit = Math.min(maxEntry, maxUnpacked - unpacked);
        const inflated = inflateRawSync(payload, { maxOutputLength: Math.max(1, limit) });
        data = new Uint8Array(inflated);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/maxOutputLength|buffer|larger than/i.test(message)) throw new ZipError("HOBPACK_TOO_LARGE", "解压后超出上限");
        // ZIP 结构没问题、只是这一段数据坏了：属于「内容被拒绝」，不是「不是 ZIP」
        throw new ZipError("HOBPACK_CONTENT_REJECTED", "解压失败");
      }
    }
    if (data.byteLength !== declaredSize) throw new ZipError("HOBPACK_CONTENT_REJECTED", "解压后的长度与清单不一致");
    if (crc32(data) !== crc) throw new ZipError("HOBPACK_CONTENT_REJECTED", "CRC 校验失败");
    unpacked += data.byteLength;
    entries.push({ path, data });
    cursor = next;
  }
  return entries;
}

function findEocd(view: DataView): number {
  const min = Math.max(0, view.byteLength - 22 - 0xffff);
  for (let at = view.byteLength - 22; at >= min; at -= 1) {
    if (view.getUint32(at, true) === EOCD_SIG) {
      const commentLength = view.getUint16(at + 20, true);
      if (at + 22 + commentLength === view.byteLength) return at;
    }
  }
  return -1;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
