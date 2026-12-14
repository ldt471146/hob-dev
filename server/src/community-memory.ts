// S1 记忆导出辅助：按会话文件首行建立 short session id → 助手 id 的缓存索引。
// 记忆仍然是 home 共享的；这里只把能明确归属到目标助手的条目复制进包，绝不改 MEMORY.md。
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  HOBPACK_MAX_MEMORY_BYTES,
  HOBPACK_MAX_MEMORY_ENTRIES,
  HOBPACK_MAX_MEMORY_ENTRY_CHARS,
  type HobpackIssue,
} from "../../shared/hobpack.ts";
import { memoryDir } from "./config.ts";

const META = /^<!-- (?:(?:last updated: )?\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}|HANDOFF \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) \[([^\]\r\n]+)\] -->$/;
const META_DATE = /^<!-- (?:last updated: |HANDOFF )?(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) \[([^\]\r\n]+)\] -->$/;
const DAILY = /^\d{4}-\d{2}-\d{2}\.md$/;
const CACHE_VERSION = 1;

type CacheFile = { mtimeMs: number; size: number; sessionIds: string[]; assistantId?: string };
type OwnerCache = { version: number; files: Record<string, CacheFile> };

export interface MemoryBlock {
  raw: string;
  text: string;
  source: string;
  updatedAt?: string;
}

export interface CollectedMemory {
  text: string;
  entries: MemoryBlock[];
  issues: HobpackIssue[];
}

function shortId(value: string): string {
  return value.slice(0, 8);
}

function readJsonlSessionId(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const bytes = Buffer.allocUnsafe(4096);
    const count = readSync(fd, bytes, 0, bytes.byteLength, 0);
    const first = bytes.toString("utf8", 0, count).split("\n", 1)[0];
    const parsed = JSON.parse(first) as { type?: unknown; id?: unknown };
    return parsed.type === "session" && typeof parsed.id === "string" ? shortId(parsed.id) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function assistantFromRelative(rel: string): string | undefined {
  const normalized = rel.replaceAll("\\", "/");
  const assistant = /^assistants\/([^/]+)\//.exec(normalized)?.[1];
  if (assistant) return assistant;
  return /^groups\/[^/]+\/members\/([^/]+)(?:\/|\.jsonl)/.exec(normalized)?.[1];
}

function listSessionFiles(home: string): string[] {
  const out: string[] = [];
  const assistants = join(home, "assistants");
  if (existsSync(assistants)) {
    const walk = (dir: string): void => {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, item.name);
        if (item.isDirectory()) walk(file);
        else if (item.isFile() && item.name.endsWith(".jsonl")) out.push(file);
      }
    };
    for (const item of readdirSync(assistants, { withFileTypes: true })) if (item.isDirectory()) walk(join(assistants, item.name));
  }
  const groups = join(home, "groups");
  if (existsSync(groups)) {
    const walk = (dir: string): void => {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, item.name);
        if (item.isDirectory()) walk(file);
        else if (item.isFile() && item.name.endsWith(".jsonl")) out.push(file);
      }
    };
    walk(groups);
  }
  return out.sort();
}

function readCache(home: string): OwnerCache {
  const path = join(home, "cache", "community", "memory-owners.json");
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as OwnerCache;
    if (parsed.version === CACHE_VERSION && parsed.files && typeof parsed.files === "object") return parsed;
  } catch { /* cache is disposable */ }
  return { version: CACHE_VERSION, files: {} };
}

/** 建立或增量更新 session short id 归属索引；缓存放 cache/，删掉后会自动重建。 */
export function memoryOwnerIndex(home: string): Map<string, string> {
  const previous = readCache(home);
  const files: Record<string, CacheFile> = {};
  for (const file of listSessionFiles(home)) {
    try {
      const stat = statSync(file);
      const key = relative(home, file);
      const old = previous.files[key];
      if (old && old.mtimeMs === stat.mtimeMs && old.size === stat.size) {
        files[key] = old;
        continue;
      }
      const sid = readJsonlSessionId(file);
      files[key] = {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        sessionIds: sid ? [sid] : [],
        ...(assistantFromRelative(key) ? { assistantId: assistantFromRelative(key) } : {}),
      };
    } catch { /* file disappeared during scan */ }
  }
  const changed = JSON.stringify(previous.files) !== JSON.stringify(files);
  if (changed) {
    const path = join(home, "cache", "community", "memory-owners.json");
    mkdirSync(join(home, "cache", "community"), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: CACHE_VERSION, files }, null, 2), { mode: 0o600 });
    // 这份缓存可重建，写失败不能影响导出。
    try { writeFileSync(path, readFileSync(tmp), { mode: 0o600 }); } finally { rmSync(tmp, { force: true }); }
  }
  const owners = new Map<string, string>();
  for (const file of Object.values(files)) {
    if (!file.assistantId) continue;
    for (const sid of file.sessionIds) if (!owners.has(sid)) owners.set(sid, file.assistantId);
  }
  return owners;
}

function parseBlocks(content: string): MemoryBlock[] {
  const lines = content.replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "").split("\n");
  const result: MemoryBlock[] = [];
  let current: string[] = [];
  const flush = () => {
    const raw = current.join("\n").trim();
    current = [];
    if (!raw) return;
    const first = raw.split("\n", 1)[0]!;
    const meta = META_DATE.exec(first);
    if (!meta) return;
    const body = raw.slice(first.length).trim();
    if (!body) return;
    result.push({ raw: `${first}\n${body}`, text: body, source: meta[2]!, updatedAt: meta[1] });
  };
  for (const line of lines) {
    if (META.test(line)) { flush(); current = [line]; }
    else current.push(line);
  }
  flush();
  return result;
}

export function parseMemoryText(text: string): MemoryBlock[] {
  return parseBlocks(text);
}

function readMemoryFiles(home: string): string[] {
  const dir = memoryDir(home);
  const files: string[] = [];
  const longTerm = join(dir, "MEMORY.md");
  if (existsSync(longTerm)) files.push(longTerm);
  const daily = join(dir, "daily");
  if (existsSync(daily)) {
    for (const item of readdirSync(daily, { withFileTypes: true })) if (item.isFile() && DAILY.test(item.name)) files.push(join(daily, item.name));
  }
  return files.sort();
}

/** 收集一个助手自己的记忆；[user]、无归属、重复正文和超限条目都不进包。 */
export function collectAssistantMemory(home: string, assistantId: string, ref = "a1"): CollectedMemory {
  const owners = memoryOwnerIndex(home);
  const memoryPath = `assistants/${ref}/memory.md`;
  const entries: MemoryBlock[] = [];
  const seen = new Set<string>();
  const issues: HobpackIssue[] = [];
  for (const file of readMemoryFiles(home)) {
    let blocks: MemoryBlock[];
    try { blocks = parseBlocks(readFileSync(file, "utf8")); } catch { continue; }
    for (const block of blocks) {
      if (block.source === "user" || block.source === "[user]" || owners.get(shortId(block.source)) !== assistantId) continue;
      const chars = [...block.text].length;
      if (chars > HOBPACK_MAX_MEMORY_ENTRY_CHARS) {
        issues.push({ severity: "warn", code: "export.memory.entry-too-long", message: `记忆条目超过 ${HOBPACK_MAX_MEMORY_ENTRY_CHARS} 字，已跳过`, path: memoryPath, action: "skipped" });
        continue;
      }
      const key = createHash("sha256").update(block.text, "utf8").digest("hex");
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(block);
    }
  }
  entries.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  const kept: MemoryBlock[] = [];
  let bytes = 0;
  for (const entry of entries) {
    if (kept.length >= HOBPACK_MAX_MEMORY_ENTRIES) {
      issues.push({ severity: "warn", code: "export.memory.limit", message: `记忆超过 ${HOBPACK_MAX_MEMORY_ENTRIES} 条，后面的已跳过`, path: memoryPath, action: "skipped" });
      break;
    }
    const candidate = `${entry.raw}\n\n`;
    const size = Buffer.byteLength(candidate, "utf8");
    if (bytes + size > HOBPACK_MAX_MEMORY_BYTES) {
      issues.push({ severity: "warn", code: "export.memory.budget", message: "记忆超过 256 KiB，后面的已跳过", path: memoryPath, action: "skipped" });
      break;
    }
    bytes += size;
    kept.push(entry);
  }
  return { text: kept.length ? `${kept.map((entry) => entry.raw).join("\n\n")}\n` : "", entries: kept, issues };
}

/** 对导入包内 memory.md 做相同的条数/字节/单条校验。 */
export function validateMemoryText(text: string): { entries: MemoryBlock[]; chars: number } {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > HOBPACK_MAX_MEMORY_BYTES) throw new Error("memory.md 超过 256 KiB");
  const entries = parseBlocks(text);
  if (entries.length > HOBPACK_MAX_MEMORY_ENTRIES) throw new Error(`memory.md 超过 ${HOBPACK_MAX_MEMORY_ENTRIES} 条`);
  for (const entry of entries) {
    if (entry.source === "user" || entry.source === "[user]") throw new Error("memory.md 不能包含 user 记忆");
    if ([...entry.text].length > HOBPACK_MAX_MEMORY_ENTRY_CHARS) throw new Error("memory.md 单条记忆超过 20000 字");
  }
  return { entries, chars: entries.reduce((sum, entry) => sum + [...entry.text].length, 0) };
}
