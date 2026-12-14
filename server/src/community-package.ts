// 社区包的只读摘要：从包字节里读清单、技能清单、装前内容清单和脱敏扫描结果，供详情页展示。
// 只读，不落盘、不建导入暂存；真正安装仍然走 hobpack-import 的 stageImport。
import {
  COMMUNITY_PACKAGE_MAX_BYTES,
  type CommunityInspection,
  type CommunityInspectionContentFile,
  type CommunityInspectionIssue,
  type CommunityInspectionKnowledge,
  type CommunityInspectionMemory,
  type CommunityInspectionMemoryEntry,
  type CommunityInspectionMember,
  type CommunityInspectionRule,
  type CommunityKind,
  type CommunitySkillSummary,
} from "../../shared/community.ts";
import {
  HOBPACK_MAX_ENTRIES,
  HOBPACK_MAX_JSON_BYTES,
  HOBPACK_MAX_UNPACKED_BYTES,
  type HobpackGroupFile,
  type HobpackProfile,
  type HobpackRule,
  type HobpackTopicFile,
} from "../../shared/hobpack.ts";
import { parseMemoryText, validateMemoryText } from "./community-memory.ts";
import { scanJson, scanText } from "./hobpack-scan.ts";
import {
  parseStrictJson,
  validateGroupFile,
  validateKnowledgeFiles,
  validateManifest,
  validateMemoryFile,
  validateProfile,
  validateRules,
  validateTopicsFile,
} from "./hobpack-schema.ts";
import { decodeUtf8Text, parseSkillHead } from "./hobpack-skills.ts";
import { readZip } from "./hobpack-zip.ts";
import { readCurrentVersion } from "./update-check.ts";

const SKILL_PATH = /^(assistants\/[a-z][a-z0-9-]{0,47}|group)\/skills\/([a-z0-9][a-z0-9-]{1,47})\/SKILL\.md$/;
const MEMORY_TITLE_MAX = 40;
const RULE_HEADLINE_MAX = 60;
const LIST_LIMIT = 50;
const RULE_LIST_LIMIT = 100;
const HIDDEN_TITLE = "（含敏感内容，已隐藏）";

function ownerOf(path: string): string {
  return path.startsWith("group/") ? "group" : `assistant:${path.split("/")[1]}`;
}

function charCount(text: string): number {
  return [...text].length;
}

function clip(text: string, max: number): string {
  return [...text].slice(0, max).join("");
}

function firstLine(text: string): string {
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

/** 标题/首句摘要：截断到 max 字；扫描命中（非 info）时一律隐藏，不把敏感串放进列表。 */
function safeHeadline(text: string, max: number, path: string): string {
  if (scanText({ path, text }).some((item) => item.severity !== "info")) return HIDDEN_TITLE;
  return clip(firstLine(text), max);
}

function toInspectionIssue(item: ReturnType<typeof scanJson>[number]): CommunityInspectionIssue {
  return {
    severity: item.severity,
    code: item.code,
    message: item.message,
    ...(item.path ? { path: item.path } : {}),
    ...(item.field ? { field: item.field } : {}),
    ...(item.line !== undefined ? { line: item.line } : {}),
    ...(item.items?.length ? { items: item.items } : {}),
  };
}

/**
 * 读一份 .hobpack 的摘要。包结构不合规时抛错（调用方决定是否降级成「读不出包内容」）。
 * 这里复用导入侧的 ZIP 读取、清单校验、档案/规则/记忆/知识库校验和技能头解析，避免两套规则跑偏。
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

  const issues: CommunityInspectionIssue[] = [];
  for (const item of scanJson(manifest, "manifest.json")) {
    if (item.severity === "info") continue;
    issues.push(toInspectionIssue(item));
    if (issues.length >= 20) break;
  }
  for (const [path, data] of byPath) {
    if (issues.length >= 20) break;
    if (!path.endsWith(".md")) continue;
    const text = decodeUtf8Text(data, path);
    if (text === null) continue;
    for (const item of scanText({ path, text })) {
      if (item.severity === "info") continue;
      issues.push(toInspectionIssue(item));
      if (issues.length >= 20) break;
    }
  }

  const base: CommunityInspection = {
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
  // 老格式包（v1）没有记忆与知识库；新字段一律不返回，前端按 schemaVersion 降级提示。
  if (manifest.schemaVersion < 2) return base;

  const jsonAt = (path: string): unknown => {
    const data = byPath.get(path);
    if (!data) throw new Error(`包里缺少 ${path}`);
    if (data.byteLength > HOBPACK_MAX_JSON_BYTES) throw new Error(`${path} 太大`);
    const text = decodeUtf8Text(data, path);
    if (text === null) throw new Error(`${path} 不是 UTF-8 文本`);
    return parseStrictJson(text, { path });
  };

  const profileOf = new Map<string, { profile: HobpackProfile; path: string; rules: HobpackRule[] }>();
  let groupFile: HobpackGroupFile | undefined;
  let groupRules: HobpackRule[] = [];
  let topics: HobpackTopicFile[] = [];
  const memberRefs: string[] = manifest.kind === "assistant" ? [manifest.assistantRef!] : [];

  if (manifest.kind === "assistant") {
    const ref = manifest.assistantRef!;
    const profilePath = `assistants/${ref}/profile.json`;
    const { profile, issues: profileIssues } = validateProfile(jsonAt(profilePath), profilePath);
    for (const item of profileIssues) {
      if (issues.length >= 20) break;
      issues.push(toInspectionIssue(item));
    }
    const rulesPath = `assistants/${ref}/rules.json`;
    const rules = byPath.has(rulesPath) ? validateRules(jsonAt(rulesPath), rulesPath) : [];
    profileOf.set(ref, { profile, path: profilePath, rules });
  } else {
    groupFile = validateGroupFile(jsonAt("group/group.json"), "group/group.json");
    groupRules = byPath.has("group/rules.json") ? validateRules(jsonAt("group/rules.json"), "group/rules.json") : [];
    topics = byPath.has("group/topics.json")
      ? validateTopicsFile(jsonAt("group/topics.json"), "group/topics.json", groupFile.members, groupRules.map((rule) => rule.ref))
      : [];
    memberRefs.push(...groupFile.members);
    for (const ref of groupFile.members) {
      const profilePath = `assistants/${ref}/profile.json`;
      if (!byPath.has(profilePath)) throw new Error(`群成员缺少档案：${ref}`);
      const { profile, issues: profileIssues } = validateProfile(jsonAt(profilePath), profilePath);
      for (const item of profileIssues) {
        if (issues.length >= 20) break;
        issues.push(toInspectionIssue(item));
      }
      const rulesPath = `assistants/${ref}/rules.json`;
      const rules = byPath.has(rulesPath) ? validateRules(jsonAt(rulesPath), rulesPath) : [];
      profileOf.set(ref, { profile, path: profilePath, rules });
    }
  }

  // 记忆：每个成员的 memory.md 只解析标题与字数；正文不放进摘要。
  const memoryEntries: CommunityInspectionMemoryEntry[] = [];
  const memoryCountByRef = new Map<string, number>();
  let memoryCount = 0;
  let memoryChars = 0;
  for (const ref of memberRefs) {
    const memoryPath = `assistants/${ref}/memory.md`;
    const data = byPath.get(memoryPath);
    if (!data) {
      memoryCountByRef.set(ref, 0);
      continue;
    }
    const text = decodeUtf8Text(data, memoryPath);
    if (text === null) throw new Error(`${memoryPath} 不是 UTF-8 文本`);
    validateMemoryFile(text, memoryPath);
    validateMemoryText(text);
    const parsed = parseMemoryText(text);
    memoryCountByRef.set(ref, parsed.length);
    memoryCount += parsed.length;
    for (const entry of parsed) {
      memoryChars += charCount(entry.text);
      if (memoryEntries.length >= LIST_LIMIT) continue;
      memoryEntries.push({
        title: safeHeadline(entry.text, MEMORY_TITLE_MAX, memoryPath),
        chars: charCount(entry.text),
        ...(entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
        path: memoryPath,
      });
    }
  }
  const memory: CommunityInspectionMemory = { count: memoryCount, chars: memoryChars, entries: memoryEntries, unattributed: 0 };

  // 知识库：只读 entries/collections 清单和大小；正文走按需接口。
  let knowledge: CommunityInspectionKnowledge | undefined;
  if (byPath.has("knowledge/entries.json") || byPath.has("knowledge/collections.json")) {
    if (!byPath.has("knowledge/entries.json") || !byPath.has("knowledge/collections.json")) {
      throw new Error("v2 知识库必须同时包含 entries.json 与 collections.json");
    }
    const parsed = validateKnowledgeFiles(
      jsonAt("knowledge/entries.json"),
      jsonAt("knowledge/collections.json"),
      manifest.files,
    );
    const collectionNames = new Map(parsed.collections.map((collection) => [collection.id, collection.name]));
    const counts = new Map<string, number>();
    for (const entry of parsed.entries) counts.set(entry.collection, (counts.get(entry.collection) ?? 0) + 1);
    const blobPathFor = (hash: string): string | undefined => parsed.blobPaths.find((candidate) => candidate.startsWith(`knowledge/blobs/${hash}.`));
    knowledge = {
      count: parsed.entries.length,
      bytes: parsed.entries.reduce((sum, entry) => sum + entry.size, 0),
      collections: parsed.collections.map((collection) => ({
        name: collection.name,
        ...(collection.description ? { description: collection.description } : {}),
        count: counts.get(collection.id) ?? 0,
      })),
      documents: parsed.entries.slice(0, LIST_LIMIT).map((entry) => ({
        name: entry.name,
        kind: entry.kind,
        size: entry.size,
        collection: collectionNames.get(entry.collection) ?? entry.collection,
        ...(entry.description ? { description: entry.description } : {}),
        ...(blobPathFor(entry.hash) ? { path: blobPathFor(entry.hash)! } : {}),
      })),
      // 包内不记录导出端跳过的非文本资料，这里只能报 0；导出预览的 issue 才带明细。
      skipped: 0,
    };
  }

  // 主档案：助手包是入口助手，群包是群主。
  const primaryRef = manifest.kind === "assistant" ? manifest.assistantRef! : groupFile!.ownerRef;
  const primary = profileOf.get(primaryRef);
  const primaryPersona = primary ? (primary.profile.persona ?? primary.profile.instructions ?? "") : "";
  const persona = primary && primaryPersona
    ? { chars: charCount(primaryPersona), headline: safeHeadline(primaryPersona, MEMORY_TITLE_MAX, primary.path), locked: true as const, path: primary.path }
    : undefined;
  const workingNotes = primary?.profile.workingNotes
    ? { chars: charCount(primary.profile.workingNotes), path: primary.path }
    : undefined;

  const members: CommunityInspectionMember[] = memberRefs.map((ref) => {
    const entry = profileOf.get(ref);
    const profile = entry?.profile;
    const text = profile ? (profile.persona ?? profile.instructions ?? "") : "";
    return {
      ref,
      name: profile?.name ?? ref,
      duty: profile?.duty ?? "",
      isOwner: ref === primaryRef,
      hasPersona: Boolean(text),
      personaChars: charCount(text),
      skills: skills.filter((skill) => skill.owner === `assistant:${ref}`).length,
      memoryCount: memoryCountByRef.get(ref) ?? 0,
      knowledgeCount: ref === primaryRef && knowledge ? knowledge.count : 0,
    };
  });

  const group = groupFile
    ? {
        name: groupFile.name,
        purpose: groupFile.purpose,
        ...(groupFile.replyMode ? { replyMode: groupFile.replyMode } : {}),
        memberCount: groupFile.members.length,
        topics: topics.map((topic) => ({ name: topic.name })),
      }
    : undefined;

  const ruleItems: CommunityInspectionRule[] = [];
  let ruleCount = 0;
  const pushRule = (owner: string, rule: HobpackRule, path: string): void => {
    ruleCount += 1;
    if (ruleItems.length >= RULE_LIST_LIMIT) return;
    ruleItems.push({ owner, headline: safeHeadline(rule.text, RULE_HEADLINE_MAX, path) });
  };
  for (const ref of memberRefs) {
    const entry = profileOf.get(ref);
    if (!entry) continue;
    for (const rule of entry.rules) pushRule(`assistant:${ref}`, rule, `assistants/${ref}/rules.json`);
  }
  if (groupFile) {
    for (const rule of groupRules) pushRule("group", rule, "group/rules.json");
    for (const topic of topics) {
      for (const rule of topic.ruleOverrides?.own ?? []) pushRule(`topic:${topic.ref}`, rule, "group/topics.json");
    }
  }

  const contentFiles: CommunityInspectionContentFile[] = [...byPath.entries()]
    .map(([path, data]) => ({
      path,
      size: data.byteLength,
      kind: (decodeUtf8Text(data, path) !== null ? "text" : "binary") as "text" | "binary",
    }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const abilities = primary?.profile.abilities ? { ...primary.profile.abilities } : undefined;

  return {
    ...base,
    hasMemory: memoryCount > 0,
    memory,
    ...(knowledge ? { knowledge } : {}),
    ...(persona ? { persona } : {}),
    ...(workingNotes ? { workingNotes } : {}),
    members,
    ...(group ? { group } : {}),
    ...(ruleCount > 0 ? { rules: { count: ruleCount, items: ruleItems } } : {}),
    ...(abilities ? { abilities } : {}),
    content: { files: contentFiles },
  };
}
