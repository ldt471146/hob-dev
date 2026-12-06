// 分享包测试夹具：按附录 B 的形状造最小包，以及改 ZIP 字节（软链、撒谎的大小）用的小工具。
import { createHash } from "node:crypto";
import { HOBPACK_SCHEMA_VERSION, type HobpackManifest } from "../../shared/hobpack.ts";
import { writeZip, type ZipEntry } from "../src/hobpack-zip.ts";

export const encoder = new TextEncoder();

export function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(typeof data === "string" ? encoder.encode(data) : data).digest("hex");
}

export interface PackOptions {
  kind?: "assistant" | "group";
  name?: string;
  minHobVersion?: string;
  schemaVersion?: number;
  /** 直接覆盖 manifest 字段（用来造非法清单）。 */
  manifest?: Record<string, unknown>;
  /** 只写进 ZIP、不写进 manifest.files 的条目。 */
  extra?: ZipEntry[];
  /** 不写进 manifest.files（但仍然写进 ZIP）的路径。 */
  omitFromManifest?: string[];
  /** 故意写错某个文件的 size / sha256。 */
  wrongHashFor?: string;
}

/** 造一个包：files 里的每一项都进 manifest.files（除 manifest.json）。 */
export function makePack(files: Record<string, string | Uint8Array>, options: PackOptions = {}): Uint8Array {
  const entries: ZipEntry[] = Object.entries(files).map(([path, data]) => ({
    path,
    data: typeof data === "string" ? encoder.encode(data) : data,
  }));
  const manifestFiles: Record<string, { size: number; sha256: string }> = {};
  for (const entry of entries) {
    if (options.omitFromManifest?.includes(entry.path)) continue;
    manifestFiles[entry.path] = {
      size: entry.data.byteLength,
      sha256: options.wrongHashFor === entry.path ? "0".repeat(64) : sha256(entry.data),
    };
  }
  const manifest: Record<string, unknown> = {
    schemaVersion: options.schemaVersion ?? HOBPACK_SCHEMA_VERSION,
    kind: options.kind ?? "assistant",
    name: options.name ?? "周报助手",
    description: "",
    author: { name: "示例作者" },
    version: "1.0.0",
    createdAt: "2026-12-06T10:00:00Z",
    minHobVersion: options.minHobVersion ?? "1.0.0",
    models: [],
    ...(options.kind === "group" ? {} : { assistantRef: "a1" }),
    files: manifestFiles,
    ...options.manifest,
  };
  const manifestEntry: ZipEntry = { path: "manifest.json", data: encoder.encode(JSON.stringify(manifest, null, 2)) };
  return writeZip([manifestEntry, ...entries, ...(options.extra ?? [])]);
}

/** 附录 B 的最小助手包（profile.json 的字节、大小和哈希与文档一致）。 */
export const APPENDIX_B_PROFILE = '{"name":"周报助手","duty":"整理周报"}';
export const APPENDIX_B_PROFILE_SHA256 = "2a2dc7a254f5331a9a9a3ff12cfc3eaf8069ce23f4999f0ece6cb0b78ca478c1";

export function appendixBPack(manifest: Record<string, unknown> = {}): Uint8Array {
  // 文档附录 B 的清单写的是 minHobVersion 1.30.0
  return makePack({ "assistants/a1/profile.json": APPENDIX_B_PROFILE }, { minHobVersion: "1.30.0", manifest });
}

/** 找到中央目录里某个条目的位置，返回 [centralHeaderAt, localHeaderAt]。 */
export function findEntry(bytes: Uint8Array, path: string): { central: number; local: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const name = encoder.encode(path);
  for (let at = 0; at + 46 <= bytes.byteLength; at += 1) {
    if (view.getUint32(at, true) !== 0x02014b50) continue;
    const nameLength = view.getUint16(at + 28, true);
    const candidate = bytes.subarray(at + 46, at + 46 + nameLength);
    if (candidate.length === name.length && candidate.every((byte, index) => byte === name[index])) {
      return { central: at, local: view.getUint32(at + 42, true) };
    }
  }
  throw new Error(`找不到条目：${path}`);
}

/** 把某个条目的外部属性改成给定 unix 模式（造软链/目录条目）。 */
export function setExternalMode(bytes: Uint8Array, path: string, mode: number): Uint8Array {
  const copy = new Uint8Array(bytes);
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  const { central } = findEntry(copy, path);
  view.setUint32(central + 38, (mode << 16) >>> 0, true);
  return copy;
}

/** 把某个条目的「解压后大小」改小（本地头和中央目录都改），模拟声明大小撒谎。 */
export function lieAboutSize(bytes: Uint8Array, path: string, size: number): Uint8Array {
  const copy = new Uint8Array(bytes);
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  const { central, local } = findEntry(copy, path);
  view.setUint32(central + 24, size, true);
  view.setUint32(local + 22, size, true);
  return copy;
}

/** 翻转某个条目的第一个数据字节，制造 CRC 错误。 */
export function corruptPayload(bytes: Uint8Array, path: string): Uint8Array {
  const copy = new Uint8Array(bytes);
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  const { local } = findEntry(copy, path);
  const nameLength = view.getUint16(local + 26, true);
  const extraLength = view.getUint16(local + 28, true);
  const dataAt = local + 30 + nameLength + extraLength;
  copy[dataAt] = copy[dataAt] ^ 0xff;
  return copy;
}
