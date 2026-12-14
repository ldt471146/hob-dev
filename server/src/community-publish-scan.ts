// 发布前预览用的只读扫描与「别人会看到什么」文本节选。
// 扫描全部包内文本（清单、档案、规则、记忆、知识库、技能与脚本），返回带掩码的命中；
// 掩码片段和正文节选都只在本机预览响应里返回，不进索引、不落盘。
import type {
  CommunityInspection,
  CommunityPublishTextSection,
  CommunityScanHit,
} from "../../shared/community.ts";
import {
  HOBPACK_MAX_ENTRIES,
  HOBPACK_MAX_UNPACKED_BYTES,
} from "../../shared/hobpack.ts";
import { scanJson, scanText } from "./hobpack-scan.ts";
import { decodeUtf8Text } from "./hobpack-skills.ts";
import { readZip } from "./hobpack-zip.ts";

/** 预览最多列出的命中条数。 */
export const PUBLISH_SCAN_MAX_HITS = 200;
/** 「别人会看到什么」文本节选的总字节上限。 */
export const PUBLISH_PREVIEW_MAX_TEXT_BYTES = 64 * 1024;
/** 单个文本节的字节上限。 */
export const PUBLISH_PREVIEW_MAX_SECTION_BYTES = 8 * 1024;
/** 最多列出的文本节数。 */
export const PUBLISH_PREVIEW_MAX_SECTIONS = 40;

const SKILL_PATH = /^(assistants\/[a-z][a-z0-9-]{0,47}|group)\/skills\/([a-z0-9][a-z0-9-]{1,47})\//;
const KNOWLEDGE_BLOB = /^knowledge\/blobs\/([0-9a-f]{64})\.[A-Za-z0-9]+$/;

function readEntries(bytes: Uint8Array): Map<string, Uint8Array> {
  const entries = readZip(bytes, {
    maxEntries: HOBPACK_MAX_ENTRIES,
    maxUnpackedBytes: HOBPACK_MAX_UNPACKED_BYTES,
    maxEntryBytes: HOBPACK_MAX_UNPACKED_BYTES,
  });
  return new Map(entries.map((entry) => [entry.path, entry.data]));
}

function isKnownJson(path: string): boolean {
  return path === "manifest.json"
    || path === "group/group.json"
    || path === "group/rules.json"
    || path === "group/topics.json"
    || path === "knowledge/entries.json"
    || path === "knowledge/collections.json"
    || /^assistants\/[^/]+\/(?:profile|rules)\.json$/.test(path);
}

function toHit(issue: ReturnType<typeof scanText>[number], fallbackPath: string): CommunityScanHit {
  return {
    code: issue.code,
    severity: issue.severity === "block" ? "block" : "warn",
    title: issue.message,
    path: issue.path ?? fallbackPath,
    ...(issue.field ? { field: issue.field } : {}),
    ...(issue.line !== undefined ? { line: issue.line } : {}),
    ...(issue.masked ? { masked: issue.masked } : {}),
    scope: issue.scope ?? "pack",
  };
}

/**
 * 扫将要发布的包字节：返回命中清单与计数（不含原串，掩码片段按前 4 后 2）。
 * 所有文本文件都扫：JSON 按字段定位，其余按行定位；二进制跳过。
 */
export function scanPackForPublish(bytes: Uint8Array, options: { foreignNames?: string[]; maxHits?: number } = {}): {
  hits: CommunityScanHit[];
  counts: { block: number; warn: number };
} {
  const maxHits = options.maxHits ?? PUBLISH_SCAN_MAX_HITS;
  const byPath = readEntries(bytes);
  const hits: CommunityScanHit[] = [];
  const seen = new Set<string>();
  const counts = { block: 0, warn: 0 };
  const scanOptions = {
    ...(options.foreignNames?.length ? { foreignNames: options.foreignNames } : {}),
    withMasked: true,
    all: true,
  };

  const push = (issue: ReturnType<typeof scanText>[number], path: string): boolean => {
    if (issue.severity === "info") return true;
    const hit = toHit(issue, path);
    const key = `${hit.code}|${hit.path}|${hit.field ?? ""}|${hit.line ?? 0}|${hit.masked ?? ""}`;
    if (seen.has(key)) return true;
    seen.add(key);
    if (hits.length >= maxHits) return false;
    if (hit.severity === "block") counts.block += 1;
    else counts.warn += 1;
    hits.push(hit);
    return true;
  };

  const paths = [...byPath.keys()].sort();
  let full = false;
  for (const path of paths) {
    if (full) break;
    const data = byPath.get(path)!;
    const text = decodeUtf8Text(data, path);
    if (text === null) continue;
    if (isKnownJson(path)) {
      try {
        const parsed = JSON.parse(text) as unknown;
        for (const issue of scanJson(parsed, path, "", 0, scanOptions)) {
          if (!push(issue, path)) { full = true; break; }
        }
        continue;
      } catch {
        /* 非法 JSON 按纯文本扫 */
      }
    }
    for (const issue of scanText({ ...scanOptions, path, text })) {
      if (!push(issue, path)) { full = true; break; }
    }
  }
  return { hits, counts };
}

/** 按 UTF-8 字节截断文本，不切坏多字节字符。 */
function clipBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= maxBytes) return { text, truncated: false };
  let used = 0;
  let out = "";
  for (const char of text) {
    const size = encoder.encode(char).byteLength;
    if (used + size > maxBytes) break;
    out += char;
    used += size;
  }
  return { text: out, truncated: true };
}

function sectionTitle(path: string, knowledgeNames: Map<string, string>): string {
  if (path === "manifest.json") return "包清单";
  if (path === "group/group.json") return "群档案";
  if (path === "group/rules.json") return "群规则";
  if (path === "group/topics.json") return "话题模板";
  if (path === "knowledge/entries.json") return "知识库条目清单";
  if (path === "knowledge/collections.json") return "知识库分类";
  if (/^assistants\/[^/]+\/profile\.json$/.test(path)) return "助手档案（人格/职责）";
  if (/^assistants\/[^/]+\/rules\.json$/.test(path)) return "助手规则";
  if (/^assistants\/[^/]+\/memory\.md$/.test(path)) return "记忆正文";
  const blob = KNOWLEDGE_BLOB.exec(path);
  if (blob) return `知识库：${knowledgeNames.get(blob[1]!) ?? path}`;
  const skill = SKILL_PATH.exec(path);
  if (skill) {
    const rest = path.slice(skill[0].length);
    const owner = skill[1] === "group" ? "群" : "助手";
    if (rest === "SKILL.md") return `技能说明：${owner}/${skill[2]}`;
    return `技能文件：${owner}/${skill[2]}/${rest}`;
  }
  return `文件：${path}`;
}

/**
 * 「别人会看到什么」：把包里每个文本文件按可读标题节选出来。
 * 单节 ≤ 8 KiB、总量 ≤ 64 KiB、最多 40 节；超出截断并标 truncated。
 */
export function publicTextSections(bytes: Uint8Array, inspection?: CommunityInspection): {
  sections: CommunityPublishTextSection[];
  truncated: boolean;
} {
  const byPath = readEntries(bytes);
  const knowledgeNames = new Map<string, string>();
  for (const doc of inspection?.knowledge?.documents ?? []) {
    const match = doc.path ? /knowledge\/blobs\/([0-9a-f]{64})\./.exec(doc.path) : null;
    if (match) knowledgeNames.set(match[1]!, doc.name);
  }
  const sections: CommunityPublishTextSection[] = [];
  let usedBytes = 0;
  let truncated = false;
  const encoder = new TextEncoder();

  for (const path of [...byPath.keys()].sort()) {
    if (sections.length >= PUBLISH_PREVIEW_MAX_SECTIONS) { truncated = true; break; }
    const data = byPath.get(path)!;
    const raw = decodeUtf8Text(data, path);
    if (raw === null) continue;
    let text = raw;
    if (isKnownJson(path)) {
      try { text = JSON.stringify(JSON.parse(raw) as unknown, null, 2); } catch { /* keep raw */ }
    }
    if (!text) continue;
    const remaining = PUBLISH_PREVIEW_MAX_TEXT_BYTES - usedBytes;
    if (remaining <= 0) { truncated = true; break; }
    const limit = Math.min(PUBLISH_PREVIEW_MAX_SECTION_BYTES, remaining);
    const clipped = clipBytes(text, limit);
    if (clipped.truncated) truncated = true;
    const size = encoder.encode(clipped.text).byteLength;
    usedBytes += size;
    sections.push({
      path,
      title: sectionTitle(path, knowledgeNames),
      text: clipped.text,
      chars: [...text].length,
      truncated: clipped.truncated,
    });
  }
  return { sections, truncated };
}
