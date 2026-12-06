// 社区包的只读摘要：从包字节里读清单、技能清单和脱敏扫描结果，供详情页展示。
// 只读，不落盘、不建导入暂存；真正安装仍然走 hobpack-import 的 stageImport。
import {
  COMMUNITY_PACKAGE_MAX_BYTES,
  type CommunityInspection,
  type CommunityKind,
  type CommunitySkillSummary,
} from "../../shared/community.ts";
import { HOBPACK_MAX_ENTRIES, HOBPACK_MAX_JSON_BYTES, HOBPACK_MAX_UNPACKED_BYTES } from "../../shared/hobpack.ts";
import { scanJson, scanText } from "./hobpack-scan.ts";
import { parseStrictJson, validateManifest } from "./hobpack-schema.ts";
import { decodeUtf8Text, parseSkillHead } from "./hobpack-skills.ts";
import { readZip } from "./hobpack-zip.ts";
import { readCurrentVersion } from "./update-check.ts";

const SKILL_PATH = /^(assistants\/[a-z][a-z0-9-]{0,47}|group)\/skills\/([a-z0-9][a-z0-9-]{1,47})\/SKILL\.md$/;

function ownerOf(path: string): string {
  return path.startsWith("group/") ? "group" : `assistant:${path.split("/")[1]}`;
}

/**
 * 读一份 .hobpack 的摘要。包结构不合规时抛错（调用方决定是否降级成「读不出包内容」）。
 * 这里复用导入侧的 ZIP 读取、清单校验和技能头解析，避免两套规则跑偏。
 */
export function summarizePack(bytes: Uint8Array): CommunityInspection {
  if (bytes.byteLength > COMMUNITY_PACKAGE_MAX_BYTES) throw new Error("包超过 10 MiB");
  const entries = readZip(bytes, { maxEntries: HOBPACK_MAX_ENTRIES, maxUnpackedBytes: HOBPACK_MAX_UNPACKED_BYTES, maxEntryBytes: HOBPACK_MAX_UNPACKED_BYTES });
  const byPath = new Map(entries.map((entry) => [entry.path, entry.data]));
  const manifestBytes = byPath.get("manifest.json");
  if (!manifestBytes) throw new Error("包里没有 manifest.json");
  if (manifestBytes.byteLength > HOBPACK_MAX_JSON_BYTES) throw new Error("manifest.json 太大");
  const manifestText = decodeUtf8Text(manifestBytes, "manifest.json");
  if (manifestText === null) throw new Error("manifest.json 不是 UTF-8 文本");
  const manifestRaw = parseStrictJson(manifestText, { path: "manifest.json" });
  const { manifest } = validateManifest(manifestRaw, { currentVersion: readCurrentVersion() });

  const skills: CommunitySkillSummary[] = [];
  for (const [path, data] of byPath) {
    const match = SKILL_PATH.exec(path);
    if (!match) continue;
    const head = parseSkillHead(decodeUtf8Text(data, path) ?? "");
    if (!head) continue;
    const base = path.slice(0, -"/SKILL.md".length);
    let files = 1;
    let scripts = 0;
    let sizeBytes = data.byteLength;
    for (const [other, otherData] of byPath) {
      if (other === path || !other.startsWith(`${base}/`)) continue;
      files += 1;
      sizeBytes += otherData.byteLength;
      if (other.slice(base.length + 1).startsWith("scripts/")) scripts += 1;
    }
    skills.push({ owner: ownerOf(path), name: match[2]!, title: head.title || head.name, description: head.description, files, scripts, sizeBytes });
  }
  skills.sort((a, b) => a.owner.localeCompare(b.owner) || a.name.localeCompare(b.name));

  const issues: NonNullable<CommunityInspection["issues"]> = [];
  for (const item of scanJson(manifest, "manifest.json")) {
    if (item.severity === "info") continue;
    issues.push({ severity: item.severity, code: item.code, message: item.message, ...(item.path ? { path: item.path } : {}) });
    if (issues.length >= 20) break;
  }
  for (const [path, data] of byPath) {
    if (issues.length >= 20) break;
    if (!path.endsWith(".md")) continue;
    const text = decodeUtf8Text(data, path);
    if (text === null) continue;
    for (const item of scanText({ path, text })) {
      if (item.severity === "info") continue;
      issues.push({ severity: item.severity, code: item.code, message: item.message, ...(item.path ? { path: item.path } : {}) });
      if (issues.length >= 20) break;
    }
  }

  return {
    available: true,
    kind: manifest.kind as CommunityKind,
    name: manifest.name,
    description: manifest.description,
    author: manifest.author.name,
    version: manifest.version,
    createdAt: manifest.createdAt,
    minHobVersion: manifest.minHobVersion,
    schemaVersion: manifest.schemaVersion,
    sizeBytes: bytes.byteLength,
    entryCount: entries.length,
    skills,
    models: manifest.models.map((model) => ({ ref: model.ref, uses: [...model.uses] })),
    issues,
  };
}
