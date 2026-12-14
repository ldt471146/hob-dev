// 导入：分两步——stage（校验 ZIP/清单/哈希/内容/脱敏，落到暂存目录）与 commit（按用户的选择建实体）。
// 原则：先校验后写入；不调现有的 HTTP 创建流程；技能只进隔离区、不写技能索引；一切名字/ID 在目标侧重新分配。
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { renameSyncWithRetry } from "./fs-retry.ts";
import { join } from "node:path";
import {
  HOBPACK_ERROR_CODES,
  HOBPACK_MAX_BYTES,
  HOBPACK_MAX_ENTRIES,
  HOBPACK_MAX_JSON_BYTES,
  HOBPACK_MAX_UNPACKED_BYTES,
  HOBPACK_STAGE_TTL_MS,
  packPathAllowed,
  scriptExtensionAllowed,
  type HobpackChoices,
  type HobpackConfigDecisions,
  type HobpackGroupFile,
  type HobpackImportPreview,
  type HobpackImportRequest,
  type HobpackImportResult,
  type HobpackInspectResult,
  type HobpackIssue,
  type HobpackManifest,
  type HobpackMemberPlan,
  type HobpackModelUse,
  type HobpackPlanResult,
  type HobpackProfile,
  type HobpackRule,
  type HobpackScriptDecision,
  type HobpackSkillPlan,
  type HobpackTopicFile,
} from "../../shared/hobpack.ts";
import { assistantSlugBase, clampDuty } from "../../shared/assistant-create.ts";
import { distinctPetSprite } from "../../shared/pet.ts";
import type { Assistant, Group, ModelPick, Rule, TopicOverrides } from "../../shared/types.ts";
import { normalizeAvatar, publishAvatar } from "./assistant-avatars.ts";
import { assistantSkillsDir, listSkills } from "./assistant-skills.ts";
import { generalSkillsDir } from "./skills.ts";
import { assistantDir, groupDir, hobpackImportsFile, hobpackQuarantineDir, hobpackStagingDir } from "./config.ts";
import { newId } from "./ids.ts";
import { HobpackError, issue, parseStrictJson, validateGroupFile, validateKnowledgeFiles, validateManifest, validateMemoryFile, validateProfile, validateRules, validateTopicsFile } from "./hobpack-schema.ts";
import { hasBlockingIssue, scanJson, scanText } from "./hobpack-scan.ts";
import { decodeUtf8Text, parseSkillHead, type SkillHead } from "./hobpack-skills.ts";
import { readZip, sha256Hex } from "./hobpack-zip.ts";
import type { HobRuntime } from "./runtime.ts";
import { readCurrentVersion } from "./update-check.ts";
import { validateMemoryText } from "./community-memory.ts";
import { mergeImportedLongTermMemory } from "./local-memory.ts";
import { communityIdValid } from "../../shared/community.ts";
import {
  communityInstallSkillHash,
  communityInstallTextHash,
  quarantinePathFor,
  upsertInstall,
  type CommunityInstallBaseline,
  type CommunityInstallRecord,
  type CommunityInstallSkillRecord,
} from "./community-installs.ts";
import type { HobpackKnowledgeImport } from "./knowledge.ts";

export interface StagedSkill {
  /** "assistant:a1" 或 "group"。 */
  owner: string;
  name: string;
  head: SkillHead;
  dir: string;
  files: { path: string; size: number; sha256: string; kind: "skill" | "script" | "reference" }[];
  scripts: { path: string; size: number; sha256: string }[];
}

export interface StagedImport {
  id: string;
  dir: string;
  packageSha256: string;
  revision: number;
  expiresAt: number;
  manifest: HobpackManifest;
  files: Map<string, { size: number; sha256: string }>;
  /** 助手包：入口档案；群包：每个成员的档案。 */
  assistants: { ref: string; profile: HobpackProfile; rules: HobpackRule[] }[];
  group?: { file: HobpackGroupFile; rules: HobpackRule[]; topics: HobpackTopicFile[] };
  skills: StagedSkill[];
  memory: Map<string, string>;
  knowledge?: { entries: { id: string; name: string; description?: string; kind: string; collection: string; tags?: string[]; sourceRef?: string; hash: string; size: number }[]; collections: { id: string; name: string; description?: string; domain?: string }[]; blobs: Map<string, Uint8Array> };
  issues: HobpackIssue[];
  choices: HobpackChoices;
}

const staged = new Map<string, StagedImport>();
const committed = new Map<string, HobpackImportResult>();

const decoder = new TextDecoder();

function sweepStaging(home: string): void {
  const now = Date.now();
  for (const [id, record] of staged) if (record.expiresAt <= now) { staged.delete(id); rmSync(record.dir, { recursive: true, force: true }); }
  const root = hobpackStagingDir(home);
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root)) {
    if (staged.has(entry)) continue;
    const path = join(root, entry);
    try {
      // 进程重启后内存里没有记录了：超过 TTL 的目录直接清掉
      if (now - statSync(path).mtimeMs > HOBPACK_STAGE_TTL_MS) rmSync(path, { recursive: true, force: true });
    } catch { /* 别的进程正在用，忽略 */ }
  }
}

function writeStagedFile(dir: string, path: string, data: Uint8Array): void {
  const target = join(dir, ...path.split("/"));
  mkdirSync(join(target, ".."), { recursive: true, mode: 0o700 });
  // 独占创建：暂存目录里出现同名文件说明有问题
  writeFileSync(target, data, { flag: "wx", mode: 0o600 });
}

function readStaged(dir: string, path: string): Uint8Array | null {
  try { return readFileSync(join(dir, ...path.split("/"))); } catch { return null; }
}

/** 校验并暂存一个上传的包；返回 inspect 的结果（含默认选择的 dry-run 预览）。 */
export function stageImport(runtime: HobRuntime, bytes: Uint8Array): HobpackInspectResult {
  if (bytes.byteLength > HOBPACK_MAX_BYTES) {
    throw new HobpackError(413, HOBPACK_ERROR_CODES.tooLarge, "包超过 10 MiB");
  }
  sweepStaging(runtime.home);
  const entries = readZip(bytes, { maxEntries: HOBPACK_MAX_ENTRIES, maxUnpackedBytes: HOBPACK_MAX_UNPACKED_BYTES, maxEntryBytes: HOBPACK_MAX_UNPACKED_BYTES });
  const byPath = new Map(entries.map((entry) => [entry.path, entry.data]));
  const manifestBytes = byPath.get("manifest.json");
  if (!manifestBytes) throw new HobpackError(415, HOBPACK_ERROR_CODES.notZip, "包里没有 manifest.json");
  if (manifestBytes.byteLength > HOBPACK_MAX_JSON_BYTES) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "manifest.json 太大");
  const manifestRaw = parseStrictJson(decode(manifestBytes, "manifest.json"), { path: "manifest.json" });
  const { manifest } = validateManifest(manifestRaw, { currentVersion: readCurrentVersion() });

  // 条目和清单必须一一对应：不多、不少、哈希和大小都对
  const declared = new Set(Object.keys(manifest.files));
  for (const path of byPath.keys()) {
    if (path === "manifest.json") continue;
    if (!declared.has(path)) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, `归档里有清单没列的文件：${path.slice(0, 120)}`);
  }
  for (const [path, meta] of Object.entries(manifest.files)) {
    const data = byPath.get(path);
    if (!data) throw new HobpackError(422, HOBPACK_ERROR_CODES.hashMismatch, `清单里列的文件不在归档里：${path.slice(0, 120)}`);
    if (data.byteLength !== meta.size) throw new HobpackError(422, HOBPACK_ERROR_CODES.hashMismatch, `文件大小和清单不一致：${path.slice(0, 120)}`);
    if (sha256Hex(data) !== meta.sha256) throw new HobpackError(422, HOBPACK_ERROR_CODES.hashMismatch, `文件哈希和清单不一致：${path.slice(0, 120)}`);
  }

  const issues: HobpackIssue[] = [];
  const json = (path: string): unknown => {
    const data = byPath.get(path);
    if (!data) throw new HobpackError(422, HOBPACK_ERROR_CODES.manifest, `缺少 ${path}`);
    return parseStrictJson(decode(data, path), { path });
  };
  const assistants: { ref: string; profile: HobpackProfile; rules: HobpackRule[] }[] = [];
  let group: StagedImport["group"];
  const skills: StagedSkill[] = [];
  const memory = new Map<string, string>();
  let knowledge: StagedImport["knowledge"];

  // 头像：文件名就是内容哈希，且必须是静态 WebP
  const checkAsset = (path: string): void => {
    const data = byPath.get(path);
    if (!data) throw new HobpackError(422, HOBPACK_ERROR_CODES.manifest, `引用的图片不在包里：${path}`);
    const hash = /^assets\/([0-9a-f]{64})\.webp$/.exec(path)?.[1];
    if (!hash || sha256Hex(data) !== hash) throw new HobpackError(422, HOBPACK_ERROR_CODES.hashMismatch, "图片文件名和内容哈希不一致");
    if (!(data.length >= 12 && decoder.decode(data.subarray(0, 4)) === "RIFF" && decoder.decode(data.subarray(8, 12)) === "WEBP")) {
      throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, `图片不是 WebP：${path}`, [issue("block", "pack.image.format", "图片必须是静态 WebP", { path, action: "blocked" })]);
    }
  };

  const collectSkillFiles = (ownerPath: string, ownerKey: string): void => {
    const prefix = `${ownerPath}/skills/`;
    const names = new Set<string>();
    for (const path of byPath.keys()) {
      if (!path.startsWith(prefix)) continue;
      names.add(path.slice(prefix.length).split("/")[0]!);
    }
    for (const name of names) {
      const base = `${prefix}${name}`;
      const mdData = byPath.get(`${base}/SKILL.md`);
      if (!mdData) throw new HobpackError(422, HOBPACK_ERROR_CODES.manifest, `技能缺少 SKILL.md：${base}`);
      const text = decodeUtf8Text(mdData, `${base}/SKILL.md`);
      if (text === null) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "SKILL.md 不是合法的 UTF-8 文本", [issue("block", "pack.skill.encoding", "SKILL.md 必须是 UTF-8 文本", { path: `${base}/SKILL.md`, action: "blocked" })]);
      const head = parseSkillHead(text);
      if (!head) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "SKILL.md 的 frontmatter 不合规", [issue("block", "pack.skill.frontmatter", "SKILL.md 只允许 name / description / metadata.title", { path: `${base}/SKILL.md`, action: "blocked" })]);
      if (head.name !== name) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, `技能目录名和 SKILL.md 里的名字不一致：${name}`, [issue("block", "pack.skill.name", "技能目录名要和 SKILL.md 里的 name 一致", { path: `${base}/SKILL.md`, action: "blocked" })]);
      if ([...head.description].length > 120) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "技能说明超过 120 字", [issue("block", "pack.skill.description", "技能说明最多 120 字", { path: `${base}/SKILL.md`, action: "blocked" })]);
      if ([...head.title].length > 80) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "技能标题超过 80 字", [issue("block", "pack.skill.title", "技能标题最多 80 字", { path: `${base}/SKILL.md`, action: "blocked" })]);
      if ([...head.body].length > 20_000) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "技能正文超过 20000 字", [issue("block", "pack.skill.body", "技能正文最多 20000 字", { path: `${base}/SKILL.md`, action: "blocked" })]);
      const files: StagedSkill["files"] = [];
      for (const [path, data] of byPath) {
        if (!path.startsWith(`${base}/`) || path === `${base}/SKILL.md`) continue;
        const relative = path.slice(base.length + 1);
        const kind = relative.startsWith("scripts/") ? "script" : relative.startsWith("references/") ? "reference" : null;
        if (!kind) throw new HobpackError(422, HOBPACK_ERROR_CODES.pathRejected, `技能里不允许的路径：${relative.slice(0, 120)}`, [issue("block", "pack.skill.path", "技能只允许 SKILL.md、scripts/ 和 references/", { path, action: "blocked" })]);
        if (kind === "script" && !scriptExtensionAllowed(relative)) {
          throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, `脚本类型不在允许范围：${relative.slice(0, 80)}`, [issue("block", "pack.skill.script-type", "脚本只允许 .sh/.bash/.py/.js/.mjs/.cjs/.ts/.ps1/.rb", { path, action: "blocked" })]);
        }
        if (decodeUtf8Text(data, path) === null) {
          throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "技能附件不是合法的 UTF-8 文本", [issue("block", "pack.skill.binary", "技能附件必须是 UTF-8 文本", { path, action: "blocked" })]);
        }
        files.push({ path: relative, size: data.byteLength, sha256: sha256Hex(data), kind });
      }
      if (files.length > 20) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "技能附件超过 20 个", [issue("block", "pack.skill.files", "单个技能的附件最多 20 个", { path: base, action: "blocked" })]);
      skills.push({
        owner: ownerKey,
        name,
        head,
        dir: join(hobpackStagingDir(runtime.home), "pending", ownerKey.replace(":", "-"), name),
        files: [{ path: "SKILL.md", size: mdData.byteLength, sha256: sha256Hex(mdData), kind: "skill" }, ...files],
        scripts: files.filter((file) => file.kind === "script").map((file) => ({ path: file.path, size: file.size, sha256: file.sha256 })),
      });
    }
  };

  if (manifest.kind === "assistant") {
    const ref = manifest.assistantRef!;
    const profilePath = `assistants/${ref}/profile.json`;
    const { profile, issues: profileIssues } = validateProfile(json(profilePath), profilePath);
    issues.push(...profileIssues);
    const rulesPath = `assistants/${ref}/rules.json`;
    const rules = byPath.has(rulesPath) ? validateRules(json(rulesPath), rulesPath) : [];
    assistants.push({ ref, profile, rules });
    if (profile.avatarImage) checkAsset(profile.avatarImage.path);
    collectSkillFiles(`assistants/${ref}`, `assistant:${ref}`);
    const memoryPath = `assistants/${ref}/memory.md`;
    if (manifest.schemaVersion === 1 && profile.persona !== undefined) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "v1 档案不能包含 v2 persona 字段");
    if (byPath.has(memoryPath)) {
      const memoryText = decode(byPath.get(memoryPath)!, memoryPath);
      validateMemoryFile(memoryText, memoryPath);
      validateMemoryText(memoryText);
      memory.set(ref, memoryText);
    }
  } else {
    const { file, rules, topics } = (() => {
      const groupFile = validateGroupFile(json("group/group.json"), "group/group.json");
      const groupRules = byPath.has("group/rules.json") ? validateRules(json("group/rules.json"), "group/rules.json") : [];
      const topicFile = byPath.has("group/topics.json")
        ? validateTopicsFile(json("group/topics.json"), "group/topics.json", groupFile.members, groupRules.map((rule) => rule.ref))
        : [];
      return { file: groupFile, rules: groupRules, topics: topicFile };
    })();
    for (const memberRef of file.members) {
      const profilePath = `assistants/${memberRef}/profile.json`;
      if (!byPath.has(profilePath)) throw new HobpackError(422, HOBPACK_ERROR_CODES.manifest, "群成员缺少档案", [issue("block", "pack.group.member", "每个群成员都要有自己的 profile.json", { path: profilePath, action: "blocked" })]);
      const { profile, issues: profileIssues } = validateProfile(json(profilePath), profilePath);
      if (manifest.schemaVersion === 1 && profile.persona !== undefined) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "v1 档案不能包含 v2 persona 字段");
      issues.push(...profileIssues);
      const rulesPath = `assistants/${memberRef}/rules.json`;
      const memberRules = byPath.has(rulesPath) ? validateRules(json(rulesPath), rulesPath) : [];
      assistants.push({ ref: memberRef, profile, rules: memberRules });
      if (profile.avatarImage) checkAsset(profile.avatarImage.path);
      collectSkillFiles(`assistants/${memberRef}`, `assistant:${memberRef}`);
      const memoryPath = `assistants/${memberRef}/memory.md`;
      if (byPath.has(memoryPath)) {
        const memoryText = decode(byPath.get(memoryPath)!, memoryPath);
        validateMemoryFile(memoryText, memoryPath);
        validateMemoryText(memoryText);
        memory.set(memberRef, memoryText);
      }
    }
    if (manifest.icon) checkAsset(manifest.icon.path);
    collectSkillFiles("group", "group");
    group = { file, rules, topics };
  }

  // 每个文件都要被某个对象引用到：清单里多出来的路径直接拒绝
  const referenced = new Set<string>(["manifest.json"]);
  for (const assistant of assistants) {
    referenced.add(`assistants/${assistant.ref}/profile.json`);
    if (assistant.rules.length) referenced.add(`assistants/${assistant.ref}/rules.json`);
    if (assistant.profile.avatarImage) referenced.add(assistant.profile.avatarImage.path);
  }
  if (group) {
    referenced.add("group/group.json");
    if (group.rules.length) referenced.add("group/rules.json");
    if (group.topics.length) referenced.add("group/topics.json");
  }
  if (manifest.icon) referenced.add(manifest.icon.path);
  for (const ref of memory.keys()) referenced.add(`assistants/${ref}/memory.md`);
  if (manifest.schemaVersion === 2 && (byPath.has("knowledge/entries.json") || byPath.has("knowledge/collections.json"))) {
    if (!byPath.has("knowledge/entries.json") || !byPath.has("knowledge/collections.json")) throw new HobpackError(422, HOBPACK_ERROR_CODES.manifest, "v2 知识库必须同时包含 entries.json 与 collections.json");
    const knowledgeEntries = parseStrictJson(decode(byPath.get("knowledge/entries.json")!, "knowledge/entries.json"), { path: "knowledge/entries.json" });
    const knowledgeCollections = parseStrictJson(decode(byPath.get("knowledge/collections.json")!, "knowledge/collections.json"), { path: "knowledge/collections.json" });
    const parsed = validateKnowledgeFiles(knowledgeEntries, knowledgeCollections, manifest.files);
    const blobs = new Map<string, Uint8Array>();
    for (const path of parsed.blobPaths) {
      const data = byPath.get(path);
      if (!data) throw new HobpackError(422, HOBPACK_ERROR_CODES.hashMismatch, `知识正文缺失：${path}`);
      blobs.set(path, data);
      referenced.add(path);
    }
    referenced.add("knowledge/entries.json");
    referenced.add("knowledge/collections.json");
    knowledge = { entries: parsed.entries, collections: parsed.collections, blobs };
  }
  for (const skill of skills) {
    const ownerPath = skill.owner === "group" ? "group" : `assistants/${skill.owner.slice("assistant:".length)}`;
    for (const file of skill.files) referenced.add(`${ownerPath}/skills/${skill.name}/${file.path}`);
  }
  for (const path of byPath.keys()) {
    if (!referenced.has(path)) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, `归档里有没被引用的文件：${path.slice(0, 120)}`, [issue("block", "pack.unreferenced", "包里有多余的文件", { path, action: "blocked" })]);
  }

  // 脱敏扫描：清单、JSON 字段、技能正文和脚本
  issues.push(...scanJson(manifest, "manifest.json"));
  for (const path of byPath.keys()) {
    if (path === "manifest.json" || path.endsWith("/SKILL.md") || path.startsWith("assets/")) continue;
    if (path.endsWith(".json")) {
      const parsed = parseStrictJson(decode(byPath.get(path)!, path), { path });
      issues.push(...scanJson(parsed, path));
      continue;
    }
    const text = decodeUtf8Text(byPath.get(path)!, path);
    if (text !== null) issues.push(...scanText({ path, text }));
  }
  for (const skill of skills) {
    const ownerPath = skill.owner === "group" ? "group" : `assistants/${skill.owner.slice("assistant:".length)}`;
    for (const file of skill.files) {
      const path = `${ownerPath}/skills/${skill.name}/${file.path}`;
      const text = decodeUtf8Text(byPath.get(path)!, path);
      if (text !== null) issues.push(...scanText({ path, text }));
    }
  }

  // 落到暂存目录（system/ 下，页面和工具都读不到）
  const importId = `im-${randomBytes(9).toString("hex")}`;
  const dir = join(hobpackStagingDir(runtime.home), importId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    for (const [path, data] of byPath) {
      if (!packPathAllowed(path)) throw new HobpackError(422, HOBPACK_ERROR_CODES.pathRejected, `不在白名单里的路径：${path.slice(0, 120)}`);
      writeStagedFile(dir, path, data);
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  const record: StagedImport = {
    id: importId,
    dir,
    packageSha256: sha256Hex(bytes),
    revision: 1,
    expiresAt: Date.now() + HOBPACK_STAGE_TTL_MS,
    manifest,
    files: new Map(Object.entries(manifest.files)),
    assistants,
    group,
    skills,
    memory,
    knowledge,
    issues,
    choices: {},
  };
  staged.set(importId, record);
  const preview = buildPreview(runtime, record, {});
  return {
    importId,
    packageSha256: record.packageSha256,
    planRevision: record.revision,
    expiresAt: new Date(record.expiresAt).toISOString(),
    preview: preview.preview,
    issues: preview.issues,
    choices: {},
  };
}

function decode(bytes: Uint8Array, path: string): string {
  const text = decodeUtf8Text(bytes, path);
  if (text === null) throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, `${path} 不是合法的 UTF-8 文本`, [issue("block", "pack.encoding", "文件必须是 UTF-8 文本", { path, action: "blocked" })]);
  return text;
}

// ---------- 计划（dry-run） ----------

interface ResolvedMember {
  ref: string;
  mode: "create" | "copy" | "reuse" | "skip";
  name: string;
  existingId?: string;
  isOwner: boolean;
}

interface ResolvedSkill {
  skill: StagedSkill;
  include: boolean;
}

interface Resolution {
  members: ResolvedMember[];
  skills: ResolvedSkill[];
  topics: HobpackTopicFile[];
  groupName: string;
  issues: HobpackIssue[];
}

function uniqueName(base: string, taken: Set<string>, style: "plain" | "copy"): string {
  const clip = (value: string, suffix: string): string => {
    const room = Math.max(1, 40 - [...suffix].length);
    const head = [...value].slice(0, room).join("").trim() || "助手";
    return `${head}${suffix}`;
  };
  const first = style === "copy" ? clip(base, "（副本）") : clip(base, "");
  if (!taken.has(first.toLowerCase())) return first;
  for (let index = 2; index < 200; index += 1) {
    const suffix = style === "copy" ? `（副本 ${index}）` : `（${index}）`;
    const candidate = clip(base, suffix);
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return clip(base, `（${randomBytes(2).toString("hex")}）`);
}

function resolve(runtime: HobRuntime, record: StagedImport, choices: HobpackChoices): Resolution {
  const issues: HobpackIssue[] = [];
  const existing = runtime.store.assistants();
  const taken = new Set(existing.map((assistant) => assistant.name.trim().toLowerCase()));
  const assistantChoices = new Map((choices.members ?? []).map((choice) => [choice.ref, choice]));
  for (const choice of choices.members ?? []) {
    if (!record.assistants.some((assistant) => assistant.ref === choice.ref)) {
      issues.push(issue("block", "plan.member.unknown", "选择里引用了包里不存在的成员", { action: "blocked" }));
    }
  }
  const reuseIds = new Set<string>();
  const members: ResolvedMember[] = record.assistants.map((assistant) => {
    const choice = assistantChoices.get(assistant.ref);
    const isOwner = record.group ? record.group.file.ownerRef === assistant.ref : true;
    const mode = choice?.mode ?? "create";
    if (!["create", "copy", "reuse", "skip"].includes(mode)) {
      issues.push(issue("block", "plan.member.mode", "成员的导入方式无效", { action: "blocked" }));
      return { ref: assistant.ref, mode: "skip", name: assistant.profile.name, isOwner };
    }
    if (record.manifest.kind === "assistant" && mode === "reuse") {
      issues.push(issue("block", "plan.member.reuse", "单个助手包不支持复用，只能新建或跳过", { action: "blocked" }));
    }
    if (isOwner && mode === "skip") issues.push(issue("block", "plan.member.owner-skip", "群主不能跳过", { action: "blocked" }));
    if (mode === "reuse") {
      const target = choice?.existingAssistantId ? runtime.store.assistant(choice.existingAssistantId) : undefined;
      if (!target) {
        issues.push(issue("block", "plan.member.reuse-missing", "要复用的助手不存在", { action: "blocked" }));
      } else if (target.primary) {
        issues.push(issue("block", "plan.member.reuse-primary", "不能复用主助手", { action: "blocked" }));
      } else if (reuseIds.has(target.id)) {
        issues.push(issue("block", "plan.member.reuse-duplicate", "同一个助手只能被复用一次", { action: "blocked" }));
      } else {
        reuseIds.add(target.id);
      }
      return { ref: assistant.ref, mode, name: target?.name ?? assistant.profile.name, existingId: target?.id, isOwner };
    }
    const requested = (choice?.name ?? assistant.profile.name).trim();
    const name = mode === "skip" ? requested : uniqueName(requested, taken, mode === "copy" ? "copy" : "plain");
    if (mode !== "skip") taken.add(name.toLowerCase());
    return { ref: assistant.ref, mode, name, isOwner };
  });

  const includeMap = new Map((choices.skillChoices ?? []).map((choice) => [`${choice.owner}/${choice.name}`, choice.include]));
  const skills: ResolvedSkill[] = record.skills.map((skill) => ({
    skill,
    include: includeMap.get(`${skill.owner}/${skill.name}`) ?? true,
  }));
  for (const choice of choices.skillChoices ?? []) {
    if (!record.skills.some((skill) => skill.owner === choice.owner && skill.name === choice.name)) {
      issues.push(issue("block", "plan.skill.unknown", "选择里引用了包里不存在的技能", { action: "blocked" }));
    }
  }
  const topics: HobpackTopicFile[] = [];
  if (record.group) {
    const wanted = choices.topicRefs ?? [];
    for (const ref of wanted) {
      const topic = record.group.topics.find((entry) => entry.ref === ref);
      if (!topic) {
        issues.push(issue("block", "plan.topic.unknown", "选择里引用了包里不存在的话题模板", { action: "blocked" }));
        continue;
      }
      topics.push(topic);
    }
  }
  const groupName = record.group ? (choices.groupName?.trim() || record.group.file.name) : "";
  if (groupName && [...groupName].length > 40) issues.push(issue("block", "plan.group.name", "群名最多 40 个字", { action: "blocked" }));
  return { members, skills, topics, groupName, issues };
}

function buildPreview(runtime: HobRuntime, record: StagedImport, choices: HobpackChoices): { preview: HobpackImportPreview; issues: HobpackIssue[]; resolution: Resolution } {
  const resolution = resolve(runtime, record, choices);
  const roster = new Set(runtime.settings.settings.models.roster.map((entry) => entry.ref));
  const issues = [...record.issues, ...resolution.issues];
  const reuseCandidates = runtime.store.assistants().filter((assistant) => !assistant.primary).map((assistant) => ({ id: assistant.id, name: assistant.name }));
  const members: HobpackMemberPlan[] = resolution.members.map((member) => {
    const source = record.assistants.find((assistant) => assistant.ref === member.ref)!;
    const conflict = member.mode === "reuse" ? false : runtime.store.assistants().some((assistant) => assistant.name.trim().toLowerCase() === source.profile.name.trim().toLowerCase());
    return {
      ref: member.ref,
      name: source.profile.name,
      duty: source.profile.duty ?? "",
      isOwner: member.isOwner,
      suggestedMode: member.mode,
      nameConflict: conflict,
      suggestedName: member.name,
      reuseCandidates,
    };
  });
  // 同名技能：通用 / 助手的 / 群自己的
  const generalNames = new Set<string>();
  for (const dir of [generalSkillsDir(runtime.home)]) {
    try { for (const skill of listSkills(dir)) generalNames.add(skill.name); } catch { /* 没有通用技能目录 */ }
  }
  const skillPlans: HobpackSkillPlan[] = resolution.skills.map(({ skill, include }) => {
    const assistantNames: string[] = [];
    let groupSame = false;
    if (skill.owner !== "group") {
      const ref = skill.owner.slice("assistant:".length);
      const member = resolution.members.find((entry) => entry.ref === ref);
      if (member?.existingId) {
        try { if (listSkills(assistantSkillsDir(runtime.home, member.existingId)).some((entry) => entry.name === skill.name)) assistantNames.push(member.existingId); } catch { /* ignore */ }
      }
    } else {
      // 群还没建，目标侧不可能已经有同名群技能
      groupSame = false;
    }
    return {
      owner: skill.owner,
      name: skill.name,
      title: skill.head.title,
      description: skill.head.description,
      sizeBytes: skill.files.reduce((sum, file) => sum + file.size, 0),
      files: skill.files,
      scripts: skill.scripts.map((script) => ({ ...script, kind: "script" as const })),
      enabled: false as const,
      includeByDefault: include,
      sameName: { general: generalNames.has(skill.name), assistants: assistantNames, group: groupSame },
    };
  });
  const modelUses = new Map<string, Set<HobpackModelUse>>();
  for (const entry of record.manifest.models) modelUses.set(entry.ref, new Set(entry.uses));
  const models = record.manifest.models.map((entry) => ({ ref: entry.ref, uses: entry.uses, available: roster.has(entry.ref) }));
  const includedSkills = skillPlans.filter((skill) => skill.includeByDefault);
  const rules: { owner: string; ref: string; text: string }[] = [];
  const instructions: { owner: string; text: string }[] = [];
  const memory = [...record.memory.entries()].flatMap(([ref, content]) => {
    const owner = `assistant:${ref}`;
    return validateMemoryText(content).entries.map((entry, index) => ({ owner, id: `${owner}:${index}:${createHash("sha256").update(entry.raw, "utf8").digest("hex").slice(0, 12)}`, text: entry.text, chars: [...entry.text].length, ...(entry.source ? { source: entry.source } : {}) }));
  });
  const knowledge = (record.knowledge?.entries ?? []).flatMap((entry) => {
    const blob = record.knowledge!.blobs;
    const path = [...blob.keys()].find((candidate) => candidate.startsWith(`knowledge/blobs/${entry.hash}.`));
    const content = path ? blob.get(path) : undefined;
    if (!content) return [];
    const collection = record.knowledge!.collections.find((item) => item.id === entry.collection)?.name ?? "";
    return [{ name: entry.name, collection, chars: [...new TextDecoder("utf-8").decode(content)].length }];
  });
  for (const assistant of record.assistants) {
    for (const rule of assistant.rules) rules.push({ owner: `assistant:${assistant.ref}`, ref: rule.ref, text: rule.text });
    const prompt = assistant.profile.persona ?? assistant.profile.instructions;
    if (prompt) instructions.push({ owner: `assistant:${assistant.ref}`, text: prompt });
  }
  if (record.group) {
    for (const rule of record.group.rules) rules.push({ owner: "group", ref: rule.ref, text: rule.text });
    for (const topic of record.group.topics) for (const rule of topic.ruleOverrides?.own ?? []) rules.push({ owner: `topic:${topic.ref}`, ref: rule.ref, text: rule.text });
  }
  for (const model of models) if (!model.available) issues.push(issue("warn", "plan.model.missing", "本机没有这个模型，导入时改为继承本地默认", { action: "replaced" }));
  const preview: HobpackImportPreview = {
    kind: record.manifest.kind,
    name: record.manifest.name,
    description: record.manifest.description,
    author: record.manifest.author.name,
    version: record.manifest.version,
    createdAt: record.manifest.createdAt,
    minHobVersion: record.manifest.minHobVersion,
    ...(record.manifest.sourceUrl ? { sourceUrl: record.manifest.sourceUrl } : {}),
    packageSha256: record.packageSha256,
    assistantCount: resolution.members.filter((member) => member.mode !== "reuse" && member.mode !== "skip").length,
    groupCount: record.group ? 1 : 0,
    topicCount: resolution.topics.length,
    ruleCount: rules.length,
    skillCount: includedSkills.length,
    scriptSkillCount: includedSkills.filter((skill) => skill.scripts.length > 0).length,
    scriptFileCount: includedSkills.reduce((sum, skill) => sum + skill.scripts.length, 0),
    hasAvatar: record.assistants.some((assistant) => Boolean(assistant.profile.avatarImage)),
    models,
    members,
    ...(record.group ? { groupName: resolution.groupName } : {}),
    topics: (record.group?.topics ?? []).map((topic) => ({ ref: topic.ref, name: topic.name })),
    skills: skillPlans,
    rules,
    instructions,
    memory,
    memoryCount: memory.length,
    knowledge,
    knowledgeCount: knowledge.length,
    writeCount: {
      assistants: resolution.members.filter((member) => member.mode === "create" || member.mode === "copy").length,
      groups: record.group ? 1 : 0,
      topics: resolution.topics.length,
      skills: includedSkills.length,
      scriptFiles: includedSkills.reduce((sum, skill) => sum + skill.scripts.length, 0),
    },
    issues,
    activationPending: true,
  };
  return { preview, issues, resolution };
}

/** 重新算一次计划（改选择后调用），计划版本加一。 */
export function planImport(runtime: HobRuntime, importId: string, expectedRevision: number, choices: HobpackChoices): HobpackPlanResult {
  const record = staged.get(importId);
  if (!record) throw new HobpackError(410, HOBPACK_ERROR_CODES.expired, "导入已过期，请重新上传");
  if (record.expiresAt <= Date.now()) {
    staged.delete(importId);
    rmSync(record.dir, { recursive: true, force: true });
    throw new HobpackError(410, HOBPACK_ERROR_CODES.expired, "导入已过期，请重新上传");
  }
  if (expectedRevision !== record.revision) throw new HobpackError(409, HOBPACK_ERROR_CODES.planStale, "计划已经变过了，请刷新后再试");
  record.choices = choices;
  record.revision += 1;
  const { preview, issues } = buildPreview(runtime, record, choices);
  return { importId, planRevision: record.revision, preview, issues, choices };
}

/** 读暂存包里的一行文本（前端逐页展示脚本和正文用）。 */
export function readStagedText(importId: string, path: string): { path: string; sha256: string; text: string } {
  const record = staged.get(importId);
  if (!record) throw new HobpackError(410, HOBPACK_ERROR_CODES.expired, "导入已过期，请重新上传");
  if (!record.files.has(path)) throw new HobpackError(404, HOBPACK_ERROR_CODES.notFound, "这个文件不在包里");
  const data = readStaged(record.dir, path);
  if (!data) throw new HobpackError(404, HOBPACK_ERROR_CODES.notFound, "文件已经不在暂存里了");
  const text = decodeUtf8Text(data, path);
  if (text === null) throw new HobpackError(415, HOBPACK_ERROR_CODES.contentRejected, "这个文件不是文本");
  return { path, sha256: sha256Hex(data), text };
}

// ---------- 提交 ----------

/**
 * 目标侧的新助手 ID：ASCII 名字用 slug；slug 太短、撞了保留名或被占用时加随机短串；
 * 纯非 ASCII 名字一律用 a- 开头的随机 ID（不能把「（2）」里的数字当成 ID）。
 */
function assistantIdFor(runtime: HobRuntime, name: string, taken: Set<string>): string {
  void runtime;
  const base = assistantSlugBase(name).replace(/^-+|-+$/g, "");
  const usable = (value: string): boolean => /^[a-z][a-z0-9-]{2,47}$/.test(value) && value !== "hob" && !taken.has(value);
  if (usable(base)) return base;
  if (base.length >= 3 && base !== "hob" && !taken.has(base)) return `${base}-${randomBytes(2).toString("hex")}`;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const id = newId("a-", 6);
    if (!taken.has(id)) return id;
  }
  throw new HobpackError(409, HOBPACK_ERROR_CODES.conflict, "生成助手 ID 失败，请重试");
}

function writeAssistant(runtime: HobRuntime, id: string, name: string, profile: HobpackProfile, rules: HobpackRule[], accepted: { instructions: boolean; rules: Set<string> }, issues: HobpackIssue[]): Assistant {
  const dir = assistantDir(runtime.home, id);
  if (existsSync(dir)) throw new HobpackError(409, HOBPACK_ERROR_CODES.conflict, `助手 ID 已被占用：${id}`);
  mkdirSync(join(runtime.home, "assistants"), { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: false });
  const now = new Date().toISOString();
  const taken = runtime.store.assistants().map((assistant) => assistant.sprite);
  const assistant: Assistant = {
    id,
    name,
    duty: clampDuty(profile.duty ?? "") || "专属助手",
    ...(profile.dutyLong ? { dutyLong: profile.dutyLong } : {}),
    ...(accepted.instructions && profile.persona ? { persona: profile.persona } : {}),
    ...(accepted.instructions && !profile.persona && profile.instructions ? { instructions: profile.instructions } : {}),
    ...(profile.workingNotes ? { workingNotes: profile.workingNotes } : {}),
    sprite: profile.sprite ?? distinctPetSprite(undefined, taken),
    primary: false,
    pinned: false,
    hidden: false,
    notify: true,
    ...(profile.topics ? { topics: { enabledAt: now } } : {}),
    abilities: { exec: false, write: false, image: false },
    createdAt: now,
  };
  writeFileSync(join(dir, "profile.json"), JSON.stringify(assistant, null, 2));
  const imported = rules.filter((rule) => accepted.rules.has(rule.ref));
  if (imported.length) {
    runtime.store.saveRules(id, imported.map((rule) => ({ id: newId("r-"), text: rule.text, changedAt: now })));
  }
  void issues;
  return assistant;
}

interface RuleMap {
  byRef: Map<string, string>;
}

function importRules(rules: HobpackRule[], accepted: Set<string>, save: (rules: Rule[]) => void): { rules: Rule[]; map: RuleMap } {
  const now = new Date().toISOString();
  const byRef = new Map<string, string>();
  const out: Rule[] = [];
  for (const rule of rules) {
    if (!accepted.has(rule.ref)) continue;
    const id = newId("r-");
    byRef.set(rule.ref, id);
    out.push({ id, text: rule.text, changedAt: now });
  }
  if (out.length) save(out);
  return { rules: out, map: { byRef } };
}

function importRecordPath(home: string): Record<string, unknown>[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(hobpackImportsFile(home), "utf8"));
    return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [];
  } catch { return []; }
}

function appendImportRecord(home: string, record: Record<string, unknown>): void {
  const path = hobpackImportsFile(home);
  const list = importRecordPath(home);
  list.push(record);
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(list.slice(-200), null, 2), { mode: 0o600 });
    renameSyncWithRetry(temp, path);
  } catch (error) {
    // 换名失败（目标被占成目录等）不能把 .tmp 留在 system/ 里
    rmSync(temp, { force: true });
    throw error;
  }
}

/** commit 没带选择时沿用 plan 存下的选择：空对象也算没带（设计文档的 commit 请求体本来就没有 choices）。 */
function commitChoices(request: HobpackChoices | undefined, record: StagedImport): HobpackChoices {
  if (request && Object.keys(request).length) return request;
  return record.choices ?? {};
}

/** 失败清理：删掉这次事务在隔离区建出来的空目录（叶子删完后 <importId>/<owner> 只剩空壳）。 */
function pruneEmptyDirs(dir: string): void {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return; }
  for (const entry of entries) {
    const child = join(dir, entry);
    try { if (statSync(child).isDirectory()) pruneEmptyDirs(child); } catch { /* 并发删掉了就算了 */ }
  }
  try { if (readdirSync(dir).length === 0) rmdirSync(dir); } catch { /* 删不掉就留着，不影响结果 */ }
}

/** 按用户的选择落地：先建助手（新建/副本/复用），再建群和空话题，最后把技能放进隔离区。 */
export async function commitImport(runtime: HobRuntime, request: HobpackImportRequest): Promise<HobpackImportResult> {
  // 同一个 importId + 同样的包哈希：重试返回第一次的结果（提交成功后暂存已经删了）
  const previous = committed.get(`${request.importId}:${request.packageSha256}`);
  if (previous) return previous;
  const record = staged.get(request.importId);
  if (!record) throw new HobpackError(410, HOBPACK_ERROR_CODES.expired, "导入已过期，请重新上传");
  if (record.expiresAt <= Date.now()) {
    staged.delete(request.importId);
    rmSync(record.dir, { recursive: true, force: true });
    throw new HobpackError(410, HOBPACK_ERROR_CODES.expired, "导入已过期，请重新上传");
  }
  if (request.packageSha256 !== record.packageSha256) throw new HobpackError(422, HOBPACK_ERROR_CODES.hashMismatch, "包的哈希和预览时不一致");
  if (request.expectedRevision !== record.revision) throw new HobpackError(409, HOBPACK_ERROR_CODES.planStale, "计划已经变过了，请刷新后再试");

  const choices = commitChoices(request.choices, record);
  const { preview, issues, resolution } = buildPreview(runtime, record, choices);
  if (hasBlockingIssue(issues)) {
    throw new HobpackError(422, HOBPACK_ERROR_CODES.contentRejected, "包里有不能导入的内容，请先处理检查结果", issues.filter((entry) => entry.severity === "block"));
  }
  if (issues.some((entry) => entry.code === "plan.member.unknown" || entry.code === "plan.member.owner-skip" || entry.code === "plan.skill.unknown" || entry.code === "plan.topic.unknown")) {
    throw new HobpackError(422, HOBPACK_ERROR_CODES.badRequest, "选择不完整或引用了包里不存在的东西", issues.filter((entry) => entry.severity === "block"));
  }

  // 脚本逐条确认：选定技能的每个脚本都要有决定，哈希必须对得上
  const included = preview.skills.filter((skill) => skill.includeByDefault);
  const required = new Map<string, { sha256: string; owner: string; name: string }>();
  for (const skill of included) {
    const ownerPath = skill.owner === "group" ? "group" : `assistants/${skill.owner.slice("assistant:".length)}`;
    for (const script of skill.scripts) required.set(`${ownerPath}/skills/${skill.name}/${script.path}`, { sha256: script.sha256, owner: skill.owner, name: skill.name });
  }
  const decisions = new Map<string, HobpackScriptDecision>();
  for (const decision of request.scriptDecisions ?? []) {
    const expected = required.get(decision.path);
    if (!expected) {
      throw new HobpackError(422, HOBPACK_ERROR_CODES.approvalRequired, "脚本决定里有不在本次导入范围内的文件", [issue("block", "commit.script.unknown", "脚本决定引用了不在计划里的文件", { path: decision.path, action: "blocked" })]);
    }
    if (expected.sha256 !== decision.sha256) {
      throw new HobpackError(422, HOBPACK_ERROR_CODES.hashMismatch, "脚本内容变了，请重新审核", [issue("block", "commit.script.hash", "脚本哈希和计划里不一致", { path: decision.path, action: "blocked" })]);
    }
    if (decision.decision !== "retainDisabled" && decision.decision !== "skip") {
      throw new HobpackError(422, HOBPACK_ERROR_CODES.badRequest, "脚本决定只能是 retainDisabled 或 skip", [issue("block", "commit.script.decision", "脚本决定无效", { path: decision.path, action: "blocked" })]);
    }
    if (decisions.has(decision.path)) throw new HobpackError(422, HOBPACK_ERROR_CODES.badRequest, "同一个脚本不能有两个决定", [issue("block", "commit.script.duplicate", "脚本决定重复", { path: decision.path, action: "blocked" })]);
    decisions.set(decision.path, decision);
  }
  const missing = [...required.keys()].filter((path) => !decisions.has(path));
  if (missing.length) {
    throw new HobpackError(422, HOBPACK_ERROR_CODES.approvalRequired, "还有脚本没有逐条确认", missing.map((path) => issue("block", "commit.script.missing", "这个脚本还没有确认", { path, action: "review" })));
  }
  // 有脚本选「不导入」→ 整份技能剔除
  const droppedSkills = new Set<string>();
  for (const [path, decision] of decisions) {
    if (decision.decision !== "skip") continue;
    const meta = required.get(path)!;
    droppedSkills.add(`${meta.owner}/${meta.name}`);
  }

  const acceptedInstructions = new Map<string, boolean>();
  const discardedRules = new Set<string>();
  const configDecisions: HobpackConfigDecisions = request.configDecisions ?? {};
  for (const [owner, decision] of Object.entries(configDecisions.instructions ?? {})) {
    if (decision !== "accept" && decision !== "discard") throw new HobpackError(400, HOBPACK_ERROR_CODES.badRequest, "configDecisions.instructions 只能是 accept 或 discard");
    acceptedInstructions.set(owner, decision === "accept");
  }
  for (const [key, decision] of Object.entries(configDecisions.rules ?? {})) {
    if (decision !== "accept" && decision !== "discard") throw new HobpackError(400, HOBPACK_ERROR_CODES.badRequest, "configDecisions.rules 只能是 accept 或 discard");
    const at = key.lastIndexOf("/");
    if (at <= 0 || at === key.length - 1) throw new HobpackError(400, HOBPACK_ERROR_CODES.badRequest, "configDecisions.rules 的键要写成 owner/ref");
    if (decision === "discard") discardedRules.add(key);
  }
  const acceptsInstructions = (owner: string): boolean => acceptedInstructions.get(owner) ?? true;
  // 没写就是接受；只有明确 discard 的才丢
  const acceptsRule = (owner: string, ref: string): boolean => !discardedRules.has(`${owner}/${ref}`);

  // 市场安装来源（可选）：本地文件导入不传，行为完全不变
  const origin = request.origin;
  if (origin) {
    if (typeof origin.communityId !== "string" || !communityIdValid(origin.communityId)) throw new HobpackError(400, HOBPACK_ERROR_CODES.badRequest, "origin.communityId 无效");
    if (typeof origin.version !== "string" || !origin.version.trim() || origin.version.length > 40) throw new HobpackError(400, HOBPACK_ERROR_CODES.badRequest, "origin.version 无效");
    if (typeof origin.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(origin.sha256)) throw new HobpackError(400, HOBPACK_ERROR_CODES.badRequest, "origin.sha256 无效");
    if (origin.sha256 !== record.packageSha256) throw new HobpackError(422, HOBPACK_ERROR_CODES.hashMismatch, "origin.sha256 和包哈希不一致");
    if (origin.sourceName !== undefined && (typeof origin.sourceName !== "string" || origin.sourceName.length > 80)) throw new HobpackError(400, HOBPACK_ERROR_CODES.badRequest, "origin.sourceName 无效");
  }
  // 账本里要记的基线（§2.2）：从这次实际写进去的东西算，不再读一遍磁盘
  const baseline: CommunityInstallBaseline = { hashVersion: 1 };
  const baselineRules: Record<string, string> = {};
  const baselineRuleIds: Record<string, string> = {};
  const baselineMemory: Record<string, string> = {};
  const baselineSkills: Record<string, string> = {};
  const baselineKnowledge: Record<string, string> = {};
  const ledgerSkills: CommunityInstallSkillRecord[] = [];
  const memoryRecord: CommunityInstallRecord["memory"] = { entryCount: 0, mergedCount: 0 };
  let knowledgeRecord: CommunityInstallRecord["knowledge"] = { createdCollections: [], entries: [] };
  let profileBaselineTaken = false;

  const createdAssistantIds: string[] = [];
  const createdGroupIds: string[] = [];
  const quarantineDirs: string[] = [];
  try {
  const takenIds = new Set(runtime.store.assistants().map((assistant) => assistant.id));
  const createdAssistants: HobpackImportResult["assistants"] = [];
  const localIds = new Map<string, string>();
  const now = new Date().toISOString();
  for (const member of resolution.members) {
    if (member.mode === "skip") continue;
    if (member.mode === "reuse") {
      const existingId = choices.members?.find((choice) => choice.ref === member.ref)?.existingAssistantId;
      if (!existingId) throw new HobpackError(400, HOBPACK_ERROR_CODES.badRequest, "复用成员要指定 existingAssistantId");
      localIds.set(member.ref, existingId);
      createdAssistants.push({ ref: member.ref, id: existingId, name: runtime.store.assistant(existingId)?.name ?? member.name, mode: "reuse" });
      continue;
    }
    const source = record.assistants.find((assistant) => assistant.ref === member.ref)!;
    const id = assistantIdFor(runtime, member.name, takenIds);
    takenIds.add(id);
    const rules = new Set(source.rules.filter((rule) => acceptsRule(`assistant:${member.ref}`, rule.ref)).map((rule) => rule.ref));
    const assistant = writeAssistant(runtime, id, member.name, source.profile, source.rules, { instructions: acceptsInstructions(`assistant:${member.ref}`), rules }, issues);
    // 基线：人格 / 职责 / 能力 / 规则。群包有多个成员时取群主（或第一个成员）的档案字段
    if (!profileBaselineTaken && (!record.group || record.group.file.ownerRef === member.ref)) {
      profileBaselineTaken = true;
      if (assistant.persona) baseline.persona = { sha256: communityInstallTextHash(assistant.persona), chars: [...assistant.persona].length };
      baseline.duty = { sha256: communityInstallTextHash(assistant.duty ?? "") };
      if (assistant.dutyLong) baseline.dutyLong = { sha256: communityInstallTextHash(assistant.dutyLong) };
      if (assistant.workingNotes) baseline.workingNotes = { sha256: communityInstallTextHash(assistant.workingNotes) };
      baseline.abilities = { exec: Boolean(assistant.abilities?.exec), write: Boolean(assistant.abilities?.write), image: Boolean(assistant.abilities?.image) };
    }
    const savedRules = rules.size ? runtime.store.rules(id) : [];
    let savedRuleIndex = 0;
    for (const rule of source.rules) {
      if (!rules.has(rule.ref)) continue;
      const key = record.assistants.length === 1 ? rule.ref : `assistant:${member.ref}/${rule.ref}`;
      baselineRules[key] = communityInstallTextHash(rule.text);
      const saved = savedRules[savedRuleIndex++];
      if (saved) baselineRuleIds[key] = saved.id;
    }
    if (source.profile.avatarImage) {
      const data = readStaged(record.dir, source.profile.avatarImage.path);
      if (data) {
        try {
          const normalized = await normalizeAvatar(data);
          publishAvatar(runtime.home, id, normalized);
          const latest = runtime.store.assistant(id)!;
          runtime.store.saveAssistant({ ...latest, avatarImage: { id: normalized.id }, avatarRevision: 1 });
        } catch {
          issues.push(issue("warn", "import.avatar.invalid", "头像读不出来，已跳过", { action: "skipped" }));
        }
      }
    }
    localIds.set(member.ref, id);
    createdAssistantIds.push(id);
    createdAssistants.push({ ref: member.ref, id, name: assistant.name, mode: member.mode });
    const memoryEntries = preview.memory.filter((entry) => entry.owner === `assistant:${member.ref}`);
    if (memoryEntries.length) {
      const selectedMemory = record.memory.get(member.ref);
      if (selectedMemory) {
        const selectedIds = new Set(memoryEntries.map((entry) => entry.id));
        const blocks = validateMemoryText(selectedMemory).entries;
        // 条目 id 的口径和预览里的一致（assistant:<ref>:<index>:<raw 哈希前 12 位>）
        const importedBlocks = blocks.flatMap((block, index) => {
          const entryId = `assistant:${member.ref}:${index}:${createHash("sha256").update(block.raw, "utf8").digest("hex").slice(0, 12)}`;
          return selectedIds.has(entryId) ? [{ block, entryId }] : [];
        });
        if (importedBlocks.length) {
          const memoryDir = join(assistantDir(runtime.home, id), "imported-memory");
          mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
          const content = `${importedBlocks.map((item) => item.block.raw).join("\n\n")}\n`;
          const contentHash = createHash("sha256").update(content, "utf8").digest("hex");
          const safeOwner = createHash("sha256").update(member.ref, "utf8").digest("hex").slice(0, 12);
          const fileName = `${record.packageSha256}-${safeOwner}-${contentHash.slice(0, 12)}.md`;
          writeFileSync(join(memoryDir, fileName), content, { mode: 0o600, flag: "wx" });
          const relativeFile = `assistants/${id}/imported-memory/${fileName}`;
          memoryRecord.file = relativeFile;
          memoryRecord.entryCount += importedBlocks.length;
          memoryRecord.entries = [...(memoryRecord.entries ?? []), ...importedBlocks.map((item, index) => ({ id: item.entryId, file: relativeFile, index }))];
          for (const item of importedBlocks) baselineMemory[item.entryId] = communityInstallTextHash(item.block.raw);
        }
      }
    }
  }
  if (!createdAssistants.length) throw new HobpackError(400, HOBPACK_ERROR_CODES.badRequest, "没有要导入的助手");
  for (const entry of preview.memory) {
    if (choices.memory?.[entry.id] !== true) continue;
    // 成员被跳过时它的记忆也不该进全局记忆
    if (!localIds.has(entry.owner.slice("assistant:".length))) continue;
    mergeImportedLongTermMemory(runtime.home, entry.text, entry.id);
    memoryRecord.mergedIds = [...(memoryRecord.mergedIds ?? []), entry.id];
    memoryRecord.mergedCount = memoryRecord.mergedIds.length;
  }
  let createdGroup: { id: string; name: string } | undefined;
  const createdTopics: HobpackImportResult["topics"] = [];
  if (record.group) {
    const ownerRef = record.group.file.ownerRef;
    const ownerId = localIds.get(ownerRef);
    if (!ownerId) throw new HobpackError(400, HOBPACK_ERROR_CODES.badRequest, "群主没有对应的助手");
    const memberIds = record.group.file.members.flatMap((ref) => {
      const id = localIds.get(ref);
      return id ? [id] : [];
    });
    const groupId = newId("g-");
    const group: Group = {
      id: groupId,
      name: preview.groupName || record.group.file.name,
      purpose: record.group.file.purpose,
      ownerId,
      members: memberIds,
      ...(record.group.file.replyMode ? { replyMode: record.group.file.replyMode } : {}),
      ...(record.group.file.models ? { models: mapModels(record.group.file.models, preview.models, issues, choices.modelMappings ?? {}) } : {}),
      ...(record.group.file.memberModels
        ? {
            memberModels: Object.fromEntries(
              Object.entries(record.group.file.memberModels).flatMap(([ref, entry]) => {
                const id = localIds.get(ref);
                const work = mapPick(entry.work, preview.models, issues, choices.modelMappings ?? {});
                return id && work ? [[id, { work }]] : [];
              }),
            ),
          }
        : {}),
      createdAt: now,
    };
    if (!group.members.length) throw new HobpackError(400, HOBPACK_ERROR_CODES.badRequest, "群成员都被跳过了");
    mkdirSync(join(runtime.home, "groups"), { recursive: true, mode: 0o700 });
    mkdirSync(groupDir(runtime.home, groupId), { recursive: false });
    runtime.store.saveGroup(group);
    const acceptedGroupRules = new Set(record.group.rules.filter((rule) => acceptsRule("group", rule.ref)).map((rule) => rule.ref));
    for (const rule of record.group.rules) if (acceptedGroupRules.has(rule.ref)) baselineRules[`group/${rule.ref}`] = communityInstallTextHash(rule.text);
    const { map } = importRules(record.group.rules, acceptedGroupRules, (rules) => runtime.store.saveGroupRules(groupId, rules));
    for (const rule of record.group.rules) {
      if (!acceptedGroupRules.has(rule.ref)) continue;
      const id = map.byRef.get(rule.ref);
      if (id) baselineRuleIds[`group/${rule.ref}`] = id;
    }
    createdGroupIds.push(groupId);
    createdGroup = { id: groupId, name: group.name };
    for (const topic of resolution.topics) {
      const topicId = newId("g-");
      const overrides: TopicOverrides = {};
      if (topic.overrides?.models) overrides.models = mapModels(topic.overrides.models, preview.models, issues, choices.modelMappings ?? {});
      if (topic.overrides?.memberModels) {
        const map2: Record<string, { work?: ModelPick }> = {};
        for (const [ref, entry] of Object.entries(topic.overrides.memberModels)) {
          const id = localIds.get(ref);
          const work = mapPick(entry.work, preview.models, issues, choices.modelMappings ?? {});
          if (id && work) map2[id] = { work };
        }
        if (Object.keys(map2).length) overrides.memberModels = map2;
      }
      if (topic.overrides?.replyMode) overrides.replyMode = topic.overrides.replyMode;
      const groupTopic: Group = {
        id: topicId,
        name: topic.name,
        purpose: group.purpose,
        ownerId: group.ownerId,
        members: group.members,
        ...(Object.keys(overrides).length ? { overrides } : {}),
        createdAt: now,
        parentId: groupId,
        createdBy: "user",
      };
      mkdirSync(groupDir(runtime.home, topicId), { recursive: false });
      runtime.store.saveGroup(groupTopic);
      if (topic.ruleOverrides) {
        for (const rule of topic.ruleOverrides.own) {
          if (acceptsRule(`topic:${topic.ref}`, rule.ref)) baselineRules[`topic:${topic.ref}/${rule.ref}`] = communityInstallTextHash(rule.text);
        }
        const own = topic.ruleOverrides.own
          .filter((rule) => acceptsRule(`topic:${topic.ref}`, rule.ref))
          .map((rule) => {
            const id = newId("r-");
            baselineRuleIds[`topic:${topic.ref}/${rule.ref}`] = id;
            return { id, text: rule.text, changedAt: now };
          });
        const changed: Record<string, { text: string; changedAt: string }> = {};
        for (const [ref, text] of Object.entries(topic.ruleOverrides.changed)) {
          const id = map.byRef.get(ref);
          if (id) changed[id] = { text, changedAt: now };
        }
        const hidden: Record<string, string> = {};
        for (const ref of topic.ruleOverrides.hidden) {
          const id = map.byRef.get(ref);
          if (id) hidden[id] = now;
        }
        if (own.length || Object.keys(changed).length || Object.keys(hidden).length) {
          runtime.store.saveGroupRuleOverrides(topicId, { own, changed, hidden });
        }
      }
      createdGroupIds.push(topicId);
      createdTopics.push({ ref: topic.ref, id: topicId, name: topic.name });
    }
  }

  if (record.knowledge && createdAssistants.length) {
    const knowledgeEntries = record.knowledge.entries.flatMap((entry) => {
      const path = [...record.knowledge!.blobs.keys()].find((candidate) => candidate.startsWith(`knowledge/blobs/${entry.hash}.`));
      const content = path ? record.knowledge!.blobs.get(path) : undefined;
      return content ? [{ ...entry, content }] : [];
    });
    let knowledgeImport: HobpackKnowledgeImport | undefined;
    if (knowledgeEntries.length) {
      knowledgeImport = await runtime.knowledge.importHobpack({ assistantId: createdAssistants[0]!.id, collections: record.knowledge.collections, entries: knowledgeEntries });
    }
    for (const entry of record.knowledge.entries) baselineKnowledge[entry.id] = entry.hash;
    knowledgeRecord = {
      createdCollections: knowledgeImport?.createdCollections ?? [],
      entries: record.knowledge.entries.map((entry) => ({
        packId: entry.id,
        ...(knowledgeImport?.entryIds[entry.id] ? { entryId: knowledgeImport.entryIds[entry.id]! } : {}),
        baselineSha256: entry.hash,
      })),
    };
  }

  // 技能：只进隔离区，不写技能索引、默认停用
  const importId = record.id;
  const skills: HobpackImportResult["skills"] = [];
  for (const skill of included) {
    const ownerPath = skill.owner === "group" ? "group" : `assistants/${skill.owner.slice("assistant:".length)}`;
    const ownerId = skill.owner === "group" ? createdGroup?.id : localIds.get(skill.owner.slice("assistant:".length));
    if (droppedSkills.has(`${skill.owner}/${skill.name}`)) {
      skills.push({ owner: skill.owner, name: skill.name, status: "skipped", files: 0, scripts: skill.scripts.length });
      ledgerSkills.push({
        owner: skill.owner,
        name: skill.name,
        ...(ownerId ? { localOwnerId: ownerId } : {}),
        state: "skipped",
        quarantinePath: "",
        enabled: false,
        enabledAt: null,
        baselineSha256: communityInstallSkillHash(skill.files),
        updatedAt: now,
        files: [],
        scripts: skill.scripts.map((script) => ({ path: script.path, sha256: script.sha256, size: script.size })),
      });
      continue;
    }
    const target = join(hobpackQuarantineDir(runtime.home), importId, skill.owner.replace(/[:]/g, "-"), skill.name);
    if (existsSync(target)) continue;
    quarantineDirs.push(target);
    mkdirSync(target, { recursive: true, mode: 0o700 });
    let files = 0;
    for (const file of skill.files) {
      const data = readStaged(record.dir, `${ownerPath}/skills/${skill.name}/${file.path}`);
      if (!data) throw new HobpackError(500, HOBPACK_ERROR_CODES.writeFailed, "暂存里的技能文件不见了");
      const destination = join(target, ...file.path.split("/"));
      mkdirSync(join(destination, ".."), { recursive: true, mode: 0o700 });
      writeFileSync(destination, data, { mode: 0o600, flag: "wx" });
      files += 1;
    }
    writeFileSync(join(target, "pack-meta.json"), JSON.stringify({
      owner: skill.owner,
      ownerId,
      name: skill.name,
      title: skill.title,
      description: skill.description,
      files: skill.files.map((file) => ({ path: file.path, size: file.size, sha256: file.sha256 })),
      scripts: skill.scripts,
      enabled: false,
      activationPending: true,
      importId,
      packageSha256: record.packageSha256,
      importedAt: now,
    }, null, 2), { mode: 0o600, flag: "wx" });
    skills.push({ owner: skill.owner, name: skill.name, status: "quarantined", files, scripts: skill.scripts.length });
    const skillHash = communityInstallSkillHash(skill.files);
    baselineSkills[`${skill.owner}/${skill.name}`] = skillHash;
    ledgerSkills.push({
      owner: skill.owner,
      name: skill.name,
      ...(ownerId ? { localOwnerId: ownerId } : {}),
      state: "quarantined",
      quarantinePath: quarantinePathFor(importId, skill.owner, skill.name),
      enabled: false,
      enabledAt: null,
      baselineSha256: skillHash,
      updatedAt: now,
      files: skill.files.map((file) => ({ path: file.path, size: file.size, sha256: file.sha256 })),
      scripts: skill.scripts.map((script) => ({ path: script.path, sha256: script.sha256, size: script.size })),
    });
  }
  const recordId = `hi-${randomBytes(6).toString("hex")}`;
  appendImportRecord(runtime.home, {
    id: recordId,
    importId,
    packageSha256: record.packageSha256,
    kind: record.manifest.kind,
    name: record.manifest.name,
    version: record.manifest.version,
    author: record.manifest.author.name,
    importedAt: now,
    assistants: createdAssistants.map((assistant) => ({ ref: assistant.ref, id: assistant.id, name: assistant.name })),
    ...(createdGroup ? { groupId: createdGroup.id } : {}),
    topics: createdTopics.map((topic) => ({ ref: topic.ref, id: topic.id, name: topic.name })),
    skills: skills.map((skill) => ({ ...skill, enabled: false })),
    activationPending: true,
  });

  // 安装账本（§4.1）：和导入同生共死——写账本失败就进 catch 清掉这次建的东西
  if (origin) {
    if (Object.keys(baselineRules).length) baseline.rules = baselineRules;
    if (Object.keys(baselineRuleIds).length) baseline.ruleIds = baselineRuleIds;
    if (Object.keys(baselineSkills).length) baseline.skills = baselineSkills;
    if (Object.keys(baselineMemory).length) baseline.memory = baselineMemory;
    if (Object.keys(baselineKnowledge).length) baseline.knowledge = baselineKnowledge;
    const createdAt = new Date().toISOString();
    const install: CommunityInstallRecord = {
      communityId: origin.communityId,
      kind: record.manifest.kind,
      name: record.manifest.name,
      ...(origin.sourceName ? { sourceName: origin.sourceName } : {}),
      installedVersion: origin.version,
      installedSha256: record.packageSha256,
      installedAt: createdAt,
      updatedAt: createdAt,
      target: {
        // 复用来的助手不是这次导入建的，卸载时不该把它归档（和以前 localStorage 记的口径一致）
        assistants: createdAssistants.filter((assistant) => assistant.mode !== "reuse").map((assistant) => ({ ref: assistant.ref, id: assistant.id, name: assistant.name })),
        ...(createdGroup ? { group: { id: createdGroup.id, name: createdGroup.name } } : {}),
        ...(createdTopics.length ? { topics: createdTopics.map((topic) => ({ ref: topic.ref, id: topic.id, name: topic.name })) } : {}),
      },
      skills: ledgerSkills,
      memory: memoryRecord,
      knowledge: knowledgeRecord,
      baseline,
      snapshots: [],
      importId: importId,
    };
    upsertInstall(runtime.home, install);
  }

  const result: HobpackImportResult = {
    assistants: createdAssistants,
    ...(createdGroup ? { group: createdGroup } : {}),
    topics: createdTopics,
    skills,
    activationPending: true,
    importRecord: recordId,
  };
  // 事件：新建的助手和群推给前端（和现有创建流程一致）
  for (const assistant of createdAssistants) {
    if (assistant.mode === "reuse") continue;
    const profile = runtime.store.assistant(assistant.id);
    if (profile) runtime.bus.emit({ type: "assistant", assistant: runtime.router.summary(profile) });
  }
  if (createdGroup) {
    runtime.groups.publish(createdGroup.id);
    for (const topic of createdTopics) runtime.groups.publish(topic.id);
  }
  committed.set(`${importId}:${record.packageSha256}`, result);
  staged.delete(importId);
  rmSync(record.dir, { recursive: true, force: true });
  return result;
  } catch (error) {
    // 失败就只清掉这次事务自己建的目录：复用的助手和已有数据一律不动
    for (const id of createdAssistantIds) rmSync(assistantDir(runtime.home, id), { recursive: true, force: true });
    for (const id of createdGroupIds) rmSync(groupDir(runtime.home, id), { recursive: true, force: true });
    for (const dir of quarantineDirs) rmSync(dir, { recursive: true, force: true });
    // 只收空壳：复用的助手、之前就存在的隔离区目录不动
    pruneEmptyDirs(join(hobpackQuarantineDir(runtime.home), record.id));
    throw error;
  }
}

/** 包里的模型 ref → 本机 ref：用户给了映射就用映射，否则能对上就保留，对不上改为继承。 */
function mapPick(pick: ModelPick | undefined, models: HobpackImportPreview["models"], issues: HobpackIssue[], mappings: Record<string, string | null>): ModelPick | undefined {
  if (!pick) return undefined;
  const mapped = Object.prototype.hasOwnProperty.call(mappings, pick.ref) ? mappings[pick.ref] : undefined;
  const ref = mapped === undefined ? pick.ref : mapped;
  if (ref === null) return undefined;
  const known = models.find((model) => model.ref === ref);
  if (known?.available) return { ...pick, ref };
  issues.push(issue("warn", "import.model.inherit", "模型不在本机名单里，这条显式偏好改为继承本地默认", { action: "replaced" }));
  return undefined;
}

function mapModels(value: { conversation?: ModelPick; work?: ModelPick }, models: HobpackImportPreview["models"], issues: HobpackIssue[], mappings: Record<string, string | null>): { conversation?: ModelPick; work?: ModelPick } {
  const conversation = mapPick(value.conversation, models, issues, mappings);
  const work = mapPick(value.work, models, issues, mappings);
  return { ...(conversation ? { conversation } : {}), ...(work ? { work } : {}) };
}

/** 测试用：清掉内存里的暂存和已提交记录。 */
export function clearImportStaging(): void {
  for (const record of staged.values()) rmSync(record.dir, { recursive: true, force: true });
  staged.clear();
  committed.clear();
}

/** 测试用：直接拿暂存记录。 */
export function stagedImport(importId: string): StagedImport | undefined {
  return staged.get(importId);
}
