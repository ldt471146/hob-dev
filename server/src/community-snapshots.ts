// 升级前快照与回滚（设计 §2.3 / §4.4）：拍快照、校验、恢复、保留策略与清理。
// 目录：system/community-snapshots/<communityId>/<snapshotId>/（snapshot.json + 原样副本）。
// 快照只碰这次安装自己的东西：目标助手/群的 profile、rules、state=active 的技能、导入记忆、安装创建/更新的知识库条目。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { COMMUNITY_ERROR_CODES } from "../../shared/community.ts";
import { personaOf, personaChange } from "../../shared/persona.ts";
import type { Assistant, Rule } from "../../shared/types.ts";
import { assistantSkillsDir, groupSkillsDir, saveAssistantSkillsIndex, skillHead, skillIndex } from "./assistant-skills.ts";
import { communitySnapshotsDir, communitySettingsFile, groupDir } from "./config.ts";
import { CommunityError } from "./community-errors.ts";
import {
  findInstall,
  mutateInstalls,
  quarantineDirOf,
  type CommunityInstallBaseline,
  type CommunityInstallRecord,
  type CommunityInstallSkillRecord,
  type CommunityInstallSnapshotRecord,
  type CommunityInstallsFile,
} from "./community-installs.ts";
import { parseMemoryText } from "./community-memory.ts";
import type { HobRuntime } from "./runtime.ts";
import { validateMemoryText } from "./community-memory.ts";

export interface SnapshotPolicy {
  snapshotKeep: number;
  snapshotMaxBytes: number;
  snapshotTotalMax: number;
}

export const DEFAULT_SNAPSHOT_POLICY: SnapshotPolicy = {
  snapshotKeep: 3,
  snapshotMaxBytes: 20 * 1024 * 1024,
  snapshotTotalMax: 200 * 1024 * 1024,
};

export interface SnapshotLedgerState {
  installedVersion: string;
  installedSha256: string;
  name?: string;
  sourceName?: string;
  target?: CommunityInstallRecord["target"];
  baseline: CommunityInstallBaseline;
  skills: CommunityInstallSkillRecord[];
  memory: CommunityInstallRecord["memory"];
  knowledge: CommunityInstallRecord["knowledge"];
}

/**
 * 这次升级自己新增的东西：回滚 / 失败自动恢复时要删掉，不能当成「用户本地新增」保留。
 * 只记升级创建出来的项（改写的旧项靠快照文件恢复）。
 */
export interface SnapshotCreatedByUpgrade {
  rules?: { owner: "assistant" | "group" | "topic"; ownerId: string; ruleId: string }[];
  memoryBlocks?: { file: string; sha256: string }[];
  knowledgeEntryIds?: string[];
}

export interface SnapshotManifest {
  schemaVersion: 1;
  id: string;
  communityId: string;
  version: string;
  at: string;
  reason: CommunityInstallSnapshotRecord["reason"];
  assistants: { id: string; profileSha256?: string; rulesSha256?: string; skills: string[] }[];
  group?: { id: string; groupSha256?: string; rulesSha256?: string; skills?: string[] };
  memory?: { file: string; sha256: string };
  memories?: { file: string; sha256: string; path: string }[];
  knowledge: { entryId: string; sha256: string; blob: string }[];
  bytes: number;
  truncated: boolean;
  files?: Record<string, { size: number; sha256: string }>;
  state?: SnapshotLedgerState;
  /** 升级过程中新建的项（快照拍完后由升级流程补写进 snapshot.json）。 */
  createdByUpgrade?: SnapshotCreatedByUpgrade;
}

export interface SnapshotResult {
  record: CommunityInstallSnapshotRecord;
  manifest: SnapshotManifest;
  /** HOB_HOME 相对路径。 */
  dir: string;
  absDir: string;
}

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes).digest("hex");
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function listFiles(root: string, prefix = ""): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(join(root, entry.name), path));
    else if (entry.isFile()) out.push(path);
  }
  return out.sort();
}

/** 快照保留策略：读 system/community.json 里可选的 snapshotKeep / snapshotMaxBytes / snapshotTotalMax。 */
export function readSnapshotPolicy(home: string): SnapshotPolicy {
  const policy = { ...DEFAULT_SNAPSHOT_POLICY };
  try {
    const parsed = JSON.parse(readFileSync(communitySettingsFile(home), "utf8")) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (typeof parsed.snapshotKeep === "number" && Number.isFinite(parsed.snapshotKeep)) policy.snapshotKeep = Math.max(1, Math.min(50, Math.floor(parsed.snapshotKeep)));
      if (typeof parsed.snapshotMaxBytes === "number" && Number.isFinite(parsed.snapshotMaxBytes)) policy.snapshotMaxBytes = Math.max(1, Math.floor(parsed.snapshotMaxBytes));
      if (typeof parsed.snapshotTotalMax === "number" && Number.isFinite(parsed.snapshotTotalMax)) policy.snapshotTotalMax = Math.max(1, Math.floor(parsed.snapshotTotalMax));
    }
  } catch { /* 没配 / 坏了就用默认值 */ }
  return policy;
}

export function snapshotAbsDir(home: string, dir: string): string {
  return join(home, ...dir.split("/"));
}

function safePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "snapshot";
}

function snapshotIdFor(record: CommunityInstallRecord, home: string, at: Date): string {
  const stamp = at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const base = `sn-${stamp}-${safePart(record.installedVersion || "unknown")}`;
  let id = base;
  for (let index = 2; index < 100; index += 1) {
    const dir = join(communitySnapshotsDir(home), safePart(record.communityId), id);
    if (!existsSync(dir)) return id;
    id = `${base}-${index}`;
  }
  return `${base}-${Date.now().toString(36)}`;
}

/** 目标助手的 ref ↔ 本地 id。 */
function targetAssistants(record: CommunityInstallRecord): { ref: string; id: string; name: string }[] {
  return record.target.assistants;
}

function assistantRefOfSkill(record: CommunityInstallRecord, skill: CommunityInstallSkillRecord): string | undefined {
  if (skill.owner.startsWith("assistant:")) return skill.owner.slice("assistant:".length);
  return record.target.assistants.find((assistant) => assistant.id === skill.localOwnerId)?.ref;
}

function skillLocalDir(runtime: HobRuntime, record: CommunityInstallRecord, skill: CommunityInstallSkillRecord): string | undefined {
  if (skill.state !== "active") return undefined;
  const localName = skill.localName ?? skill.name;
  if (skill.owner === "group") {
    const gid = skill.localOwnerId ?? record.target.group?.id;
    if (!gid) return undefined;
    return join(groupSkillsDir(runtime.home, gid), localName);
  }
  const id = skill.localOwnerId ?? record.target.assistants.find((assistant) => `assistant:${assistant.ref}` === skill.owner)?.id;
  if (!id) return undefined;
  return join(assistantSkillsDir(runtime.home, id), localName);
}

function memoryFilesOf(record: CommunityInstallRecord): string[] {
  const files = new Set<string>();
  if (record.memory.file) files.add(record.memory.file);
  for (const entry of record.memory.entries ?? []) if (entry.file) files.add(entry.file);
  return [...files].filter((file) => /^assistants\/[^/]+\/imported-memory\/[^/]+$/.test(file));
}

function ledgerStateOf(record: CommunityInstallRecord): SnapshotLedgerState {
  return clone({
    installedVersion: record.installedVersion,
    installedSha256: record.installedSha256,
    name: record.name,
    ...(record.sourceName ? { sourceName: record.sourceName } : {}),
    target: record.target,
    baseline: record.baseline,
    skills: record.skills,
    memory: record.memory,
    knowledge: record.knowledge,
  });
}

interface CollectedKnowledge {
  entries: { entry: Record<string, unknown>; content: Uint8Array; sha256: string }[];
  bytes: number;
}

async function collectKnowledge(runtime: HobRuntime, record: CommunityInstallRecord): Promise<CollectedKnowledge> {
  const ids = record.knowledge.entries.map((entry) => entry.entryId).filter((id): id is string => Boolean(id));
  if (!ids.length) return { entries: [], bytes: 0 };
  const exported = await runtime.knowledge.exportEntriesByIds(ids);
  const entries = exported.map(({ entry, content }) => ({ entry: entry as unknown as Record<string, unknown>, content, sha256: sha256(content) }));
  return { entries, bytes: entries.reduce((sum, item) => sum + item.content.byteLength, 0) };
}

function baseBytesOf(runtime: HobRuntime, record: CommunityInstallRecord): number {
  let total = 0;
  const add = (path: string) => { try { total += statSync(path).size; } catch { /* 不存在不算 */ } };
  for (const assistant of targetAssistants(record)) {
    add(join(runtime.home, "assistants", assistant.id, "profile.json"));
    add(join(runtime.home, "assistants", assistant.id, "rules.json"));
  }
  if (record.target.group) {
    add(join(groupDir(runtime.home, record.target.group.id), "group.json"));
    add(join(groupDir(runtime.home, record.target.group.id), "rules.json"));
  }
  for (const skill of record.skills) {
    const dir = skillLocalDir(runtime, record, skill);
    if (!dir) continue;
    for (const file of listFiles(dir)) add(join(dir, ...file.split("/")));
  }
  for (const file of memoryFilesOf(record)) add(join(runtime.home, ...file.split("/")));
  return total;
}

/** 计划里用：不写盘，估算这次快照多大、会不会截断知识库。 */
export async function estimateSnapshot(runtime: HobRuntime, record: CommunityInstallRecord): Promise<{ estimatedBytes: number; willTruncateKnowledge: boolean }> {
  const policy = readSnapshotPolicy(runtime.home);
  const base = baseBytesOf(runtime, record);
  const knowledge = await collectKnowledge(runtime, record);
  const truncated = knowledge.bytes > 0 && base + knowledge.bytes > policy.snapshotMaxBytes;
  return { estimatedBytes: truncated ? base : base + knowledge.bytes, willTruncateKnowledge: truncated };
}

/** 拍一张快照（必须在账本锁里调用；不自己改账本，调用方负责把 record 加进账本）。 */
export async function createSnapshot(
  runtime: HobRuntime,
  record: CommunityInstallRecord,
  options: { reason: CommunityInstallSnapshotRecord["reason"]; version?: string; at?: Date },
): Promise<SnapshotResult> {
  const home = runtime.home;
  const at = options.at ?? new Date();
  const policy = readSnapshotPolicy(home);
  const id = snapshotIdFor(record, home, at);
  const dir = ["system", "community-snapshots", safePart(record.communityId), id].join("/");
  const absDir = snapshotAbsDir(home, dir);
  const tmpDir = join(communitySnapshotsDir(home), safePart(record.communityId), `.${id}.${process.pid}.tmp`);
  mkdirSync(dirname(absDir), { recursive: true, mode: 0o700 });
  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  const files: Record<string, { size: number; sha256: string }> = {};
  const write = (relative: string, data: Uint8Array | string): { size: number; sha256: string } => {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    const target = join(tmpDir, ...relative.split("/"));
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, bytes, { mode: 0o600 });
    const meta = { size: bytes.byteLength, sha256: sha256(bytes) };
    files[relative] = meta;
    return meta;
  };

  const manifest: SnapshotManifest = {
    schemaVersion: 1,
    id,
    communityId: record.communityId,
    version: options.version ?? record.installedVersion,
    at: at.toISOString(),
    reason: options.reason,
    assistants: [],
    knowledge: [],
    bytes: 0,
    truncated: false,
    state: ledgerStateOf(record),
  };
  let items = { assistants: 0, skills: 0, memory: record.memory.entryCount, knowledge: 0 };
  try {
    for (const assistant of targetAssistants(record)) {
      const local = runtime.store.assistant(assistant.id);
      if (!local) continue;
      const profilePath = join(home, "assistants", assistant.id, "profile.json");
      if (!existsSync(profilePath)) continue;
      const profileMeta = write(`assistants/${assistant.id}/profile.json`, readFileSync(profilePath));
      const rulesPath = join(home, "assistants", assistant.id, "rules.json");
      let rulesMeta: { size: number; sha256: string } | undefined;
      if (existsSync(rulesPath)) rulesMeta = write(`assistants/${assistant.id}/rules.json`, readFileSync(rulesPath));
      const skills: string[] = [];
      for (const skill of record.skills) {
        if (skill.state !== "active") continue;
        if (skill.owner !== "group" && assistantRefOfSkill(record, skill) !== assistant.ref) continue;
        if (skill.owner === "group") continue;
        const skillDir = skillLocalDir(runtime, record, skill);
        if (!skillDir || !existsSync(skillDir)) continue;
        const localName = skill.localName ?? skill.name;
        for (const file of listFiles(skillDir)) {
          write(`assistants/${assistant.id}/skills/${localName}/${file}`, readFileSync(join(skillDir, ...file.split("/"))));
        }
        skills.push(localName);
        items.skills += 1;
      }
      manifest.assistants.push({
        id: assistant.id,
        ...(profileMeta ? { profileSha256: profileMeta.sha256 } : {}),
        ...(rulesMeta ? { rulesSha256: rulesMeta.sha256 } : {}),
        skills,
      });
      items.assistants += 1;
    }

    if (record.target.group) {
      const gid = record.target.group.id;
      const group = runtime.store.group(gid);
      if (group) {
        const groupPath = join(groupDir(home, gid), "group.json");
        const groupMeta = existsSync(groupPath) ? write(`group/${gid}/group.json`, readFileSync(groupPath)) : undefined;
        const rulesPath = join(groupDir(home, gid), "rules.json");
        const rulesMeta = existsSync(rulesPath) ? write(`group/${gid}/rules.json`, readFileSync(rulesPath)) : undefined;
        const skills: string[] = [];
        for (const skill of record.skills) {
          if (skill.owner !== "group" || skill.state !== "active") continue;
          const skillDir = skillLocalDir(runtime, record, skill);
          if (!skillDir || !existsSync(skillDir)) continue;
          const localName = skill.localName ?? skill.name;
          for (const file of listFiles(skillDir)) {
            write(`group/${gid}/skills/${localName}/${file}`, readFileSync(join(skillDir, ...file.split("/"))));
          }
          skills.push(localName);
          items.skills += 1;
        }
        manifest.group = {
          id: gid,
          ...(groupMeta ? { groupSha256: groupMeta.sha256 } : {}),
          ...(rulesMeta ? { rulesSha256: rulesMeta.sha256 } : {}),
          ...(skills.length ? { skills } : {}),
        };
      }
    }

    // 导入记忆：每份原文件拷一份；设计布局是 assistants/<localId>/imported-memory/<communityId>.md
    const memories: { file: string; sha256: string; path: string }[] = [];
    let memoryIndex = 0;
    for (const file of memoryFilesOf(record)) {
      const source = join(home, ...file.split("/"));
      if (!existsSync(source)) continue;
      const bytes = readFileSync(source);
      const assistantId = /^assistants\/([^/]+)\//.exec(file)?.[1] ?? targetAssistants(record)[0]?.id ?? "unknown";
      const name = memoryIndex === 0 ? `${safePart(record.communityId)}.md` : `${safePart(record.communityId)}-${memoryIndex + 1}.md`;
      const snapshotPath = `assistants/${assistantId}/imported-memory/${name}`;
      const meta = write(snapshotPath, bytes);
      memories.push({ file, sha256: meta.sha256, path: snapshotPath });
      memoryIndex += 1;
    }
    if (memories.length) {
      manifest.memory = { file: memories[0]!.file, sha256: memories[0]!.sha256 };
      manifest.memories = memories;
    }

    // 知识库：超出快照预算就整体丢知识库 blob，并标 truncated
    const knowledge = await collectKnowledge(runtime, record);
    const filesBytes = Object.values(files).reduce((sum, meta) => sum + meta.size, 0);
    const truncate = knowledge.bytes > 0 && filesBytes + knowledge.bytes > policy.snapshotMaxBytes;
    if (truncate) {
      manifest.truncated = true;
    } else if (knowledge.entries.length) {
      const savedEntries: Record<string, unknown>[] = [];
      for (const item of knowledge.entries) {
        const entryId = typeof item.entry.id === "string" ? item.entry.id : "";
        if (!entryId) continue;
        const blob = `blobs/${item.sha256}`;
        write(`knowledge/${blob}`, item.content);
        savedEntries.push(item.entry);
        manifest.knowledge.push({ entryId, sha256: item.sha256, blob });
        items.knowledge += 1;
      }
      write("knowledge/entries.json", `${JSON.stringify(savedEntries, null, 2)}\n`);
    }

    manifest.files = files;
    const snapshotBody = `${JSON.stringify({ ...manifest, bytes: 0 }, null, 2)}\n`;
    const snapshotBytes = Buffer.byteLength(snapshotBody, "utf8");
    const totalBytes = Object.values(files).reduce((sum, meta) => sum + meta.size, 0) + snapshotBytes;
    manifest.bytes = totalBytes;
    writeFileSync(join(tmpDir, "snapshot.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });

    renameSync(tmpDir, absDir);
    const recordMeta: CommunityInstallSnapshotRecord = {
      id,
      at: manifest.at,
      version: manifest.version,
      reason: manifest.reason,
      dir,
      bytes: totalBytes,
      truncated: manifest.truncated,
      items,
    };
    return { record: recordMeta, manifest, dir, absDir };
  } catch (error) {
    rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
}

/** 读并校验快照：snapshot.json 里登记的每个文件都要存在、大小和 sha256 对得上，否则拒绝（不猜）。 */
export function verifySnapshot(home: string, dir: string): SnapshotManifest {
  const abs = snapshotAbsDir(home, dir);
  let manifest: SnapshotManifest;
  try {
    manifest = JSON.parse(readFileSync(join(abs, "snapshot.json"), "utf8")) as SnapshotManifest;
  } catch {
    throw new CommunityError(409, COMMUNITY_ERROR_CODES.snapshotUnavailable, "找不到这张快照，或者 snapshot.json 读不出来。");
  }
  if (!manifest || manifest.schemaVersion !== 1 || typeof manifest.id !== "string") {
    throw new CommunityError(409, COMMUNITY_ERROR_CODES.snapshotUnavailable, "快照格式不对，拒绝恢复。");
  }
  for (const [relative, meta] of Object.entries(manifest.files ?? {})) {
    const file = join(abs, ...relative.split("/"));
    let bytes: Buffer;
    try { bytes = readFileSync(file); } catch {
      throw new CommunityError(409, COMMUNITY_ERROR_CODES.snapshotUnavailable, `快照缺少文件：${relative}`, { snapshotDir: dir });
    }
    if (bytes.byteLength !== meta.size || sha256(bytes) !== meta.sha256) {
      throw new CommunityError(409, COMMUNITY_ERROR_CODES.snapshotUnavailable, `快照文件校验失败：${relative}`, { snapshotDir: dir });
    }
  }
  return manifest;
}

function readSnapshotFile(absDir: string, relative: string): Buffer | undefined {
  try { return readFileSync(join(absDir, ...relative.split("/"))); } catch { return undefined; }
}

function restoreSkillDir(home: string, absDir: string, manifest: SnapshotManifest, prefix: string, destination: string, skillName: string, titleFromSnapshot?: string): string[] {
  const restoredFiles: string[] = [];
  const snapshotPrefix = `${prefix}/`;
  const entries = Object.keys(manifest.files ?? {}).filter((path) => path.startsWith(snapshotPrefix));
  rmSync(destination, { recursive: true, force: true });
  for (const path of entries) {
    const relative = path.slice(snapshotPrefix.length);
    const bytes = readSnapshotFile(absDir, path);
    if (!bytes) continue;
    const target = join(destination, ...relative.split("/"));
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, bytes, { mode: 0o600 });
    restoredFiles.push(relative);
  }
  // 技能索引恢复成启用状态（快照里只存启用中的技能）
  const skillsRoot = dirname(destination);
  if (existsSync(destination)) {
    const index = skillIndex(skillsRoot);
    const head = (() => { try { return skillHead(readFileSync(join(destination, "SKILL.md"), "utf8")); } catch { return {}; } })();
    const now = new Date().toISOString();
    const previous = index[skillName];
    index[skillName] = {
      title: head.title ?? titleFromSnapshot ?? previous?.title ?? skillName,
      version: previous?.version ?? 1,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      uses: previous?.uses ?? 0,
      enabled: true,
    };
    mkdirSync(skillsRoot, { recursive: true, mode: 0o700 });
    saveAssistantSkillsIndex(skillsRoot, index);
  }
  return restoredFiles;
}

export interface RestoreOutcome {
  restored: { item: string; ok: boolean; note?: string }[];
  skipped: { item: string; reason: string }[];
  /** 升级时新增、回滚时删掉的项。 */
  removed: { item: string; reason: string }[];
}

/** 把「升级新增了哪些项」补写进 snapshot.json（不改 manifest.files，校验口径不受影响）。 */
export function recordSnapshotCreated(home: string, dir: string, created: SnapshotCreatedByUpgrade): void {
  const path = join(snapshotAbsDir(home, dir), "snapshot.json");
  let manifest: SnapshotManifest;
  try {
    manifest = JSON.parse(readFileSync(path, "utf8")) as SnapshotManifest;
  } catch {
    return;
  }
  if (!manifest || typeof manifest !== "object") return;
  const previous = manifest.createdByUpgrade ?? {};
  const mergeRules = (a?: SnapshotCreatedByUpgrade["rules"], b?: SnapshotCreatedByUpgrade["rules"]) => {
    const seen = new Map<string, { owner: "assistant" | "group" | "topic"; ownerId: string; ruleId: string }>();
    for (const item of [...(a ?? []), ...(b ?? [])]) seen.set(`${item.owner}:${item.ownerId}:${item.ruleId}`, item);
    return [...seen.values()];
  };
  const mergeMemory = (a?: SnapshotCreatedByUpgrade["memoryBlocks"], b?: SnapshotCreatedByUpgrade["memoryBlocks"]) => {
    const seen = new Map<string, { file: string; sha256: string }>();
    for (const item of [...(a ?? []), ...(b ?? [])]) seen.set(`${item.file}\u0000${item.sha256}`, item);
    return [...seen.values()];
  };
  const next: SnapshotCreatedByUpgrade = {
    rules: mergeRules(previous.rules, created.rules),
    memoryBlocks: mergeMemory(previous.memoryBlocks, created.memoryBlocks),
    knowledgeEntryIds: [...new Set([...(previous.knowledgeEntryIds ?? []), ...(created.knowledgeEntryIds ?? [])])],
  };
  if (!next.rules?.length) delete next.rules;
  if (!next.memoryBlocks?.length) delete next.memoryBlocks;
  if (!next.knowledgeEntryIds?.length) delete next.knowledgeEntryIds;
  manifest.createdByUpgrade = next;
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
}

/** 按快照恢复本地文件与账本字段（调用方负责先 verifySnapshot，且必须在账本锁里）。 */
export async function restoreSnapshot(runtime: HobRuntime, record: CommunityInstallRecord, dir: string, manifest: SnapshotManifest): Promise<RestoreOutcome> {
  const home = runtime.home;
  const absDir = snapshotAbsDir(home, dir);
  const restored: { item: string; ok: boolean; note?: string }[] = [];
  const skipped: { item: string; reason: string }[] = [];
  const removed: { item: string; reason: string }[] = [];
  const oldKnowledgeEntries = clone(record.knowledge.entries);
  const createdByUpgrade = manifest.createdByUpgrade ?? {};
  const createdRuleIds = (owner: "assistant" | "group" | "topic", ownerId: string): Set<string> =>
    new Set((createdByUpgrade.rules ?? []).filter((item) => item.owner === owner && item.ownerId === ownerId).map((item) => item.ruleId));

  // 1) 助手：profile 字段级、rules、active 技能目录
  for (const item of manifest.assistants) {
    const assistant = runtime.store.assistant(item.id);
    if (!assistant) {
      skipped.push({ item: `profile:${item.id}`, reason: "本地助手已不存在" });
      continue;
    }
    const profileBytes = readSnapshotFile(absDir, `assistants/${item.id}/profile.json`);
    if (profileBytes) {
      try {
        const snap = JSON.parse(profileBytes.toString("utf8")) as Partial<Assistant>;
        const persona = personaOf(snap as Assistant);
        const next: Assistant = {
          ...assistant,
          ...personaChange(persona),
          duty: typeof snap.duty === "string" ? snap.duty : assistant.duty,
        };
        if (typeof snap.dutyLong === "string") next.dutyLong = snap.dutyLong; else delete next.dutyLong;
        if (typeof snap.workingNotes === "string") next.workingNotes = snap.workingNotes; else delete next.workingNotes;
        runtime.store.saveAssistant(next);
        restored.push({ item: `profile:${item.id}`, ok: true });
      } catch (error) {
        throw new CommunityError(500, COMMUNITY_ERROR_CODES.failed, `恢复助手档案失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const rulesBytes = readSnapshotFile(absDir, `assistants/${item.id}/rules.json`);
    const createdIds = createdRuleIds("assistant", item.id);
    const allRules = runtime.store.rules(item.id);
    const keptRules = allRules.filter((rule) => !createdIds.has(rule.id));
    const droppedRules = allRules.filter((rule) => createdIds.has(rule.id));
    if (rulesBytes) {
      try {
        const snapRules = JSON.parse(rulesBytes.toString("utf8")) as Rule[];
        if (Array.isArray(snapRules)) {
          const snapIds = new Set(snapRules.map((rule) => rule.id));
          const merged = snapRules.map((rule) => ({ id: rule.id, text: rule.text, changedAt: rule.changedAt ?? new Date().toISOString() }));
          for (const rule of keptRules) if (!snapIds.has(rule.id)) merged.push(rule);
          runtime.store.saveRules(item.id, merged);
          restored.push({ item: `rules:${item.id}`, ok: true, note: `${snapRules.length} 条` });
          for (const rule of droppedRules) removed.push({ item: `rule:${rule.id}`, reason: "升级时新增，回滚删除" });
          for (const rule of keptRules) if (!snapIds.has(rule.id)) skipped.push({ item: `rule:${rule.id}`, reason: "快照里没有，保留" });
        }
      } catch (error) {
        throw new CommunityError(500, COMMUNITY_ERROR_CODES.failed, `恢复助手规则失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (droppedRules.length) {
      runtime.store.saveRules(item.id, keptRules);
      for (const rule of droppedRules) removed.push({ item: `rule:${rule.id}`, reason: "升级时新增，回滚删除" });
    }
    for (const skillName of item.skills ?? []) {
      const prefix = `assistants/${item.id}/skills/${skillName}`;
      if (!Object.keys(manifest.files ?? {}).some((path) => path.startsWith(`${prefix}/`))) {
        skipped.push({ item: `skill:${skillName}`, reason: "快照里没有这个技能的文件" });
        continue;
      }
      const dest = join(assistantSkillsDir(home, item.id), skillName);
      restoreSkillDir(home, absDir, manifest, prefix, dest, skillName);
      restored.push({ item: `skill:${skillName}`, ok: true });
    }
    // 当前账本里启用中、但快照里没有的技能：不动，只报告
    const snapSkills = new Set(item.skills ?? []);
    for (const skill of record.skills) {
      if (skill.state !== "active" || skill.owner === "group") continue;
      const itemRef = record.target.assistants.find((entry) => entry.id === item.id)?.ref;
      if (skill.localOwnerId !== item.id && assistantRefOfSkill(record, skill) !== itemRef) continue;
      const localName = skill.localName ?? skill.name;
      if (!snapSkills.has(localName)) skipped.push({ item: `skill:${localName}`, reason: "快照里没有，保留" });
    }
  }

  // 2) 群：group.json（保留快照外新增的成员）、rules、群技能
  if (manifest.group) {
    const gid = manifest.group.id;
    const group = runtime.store.group(gid);
    if (!group) {
      skipped.push({ item: `group:${gid}`, reason: "本地群已不存在" });
    } else {
      const groupBytes = readSnapshotFile(absDir, `group/${gid}/group.json`);
      if (groupBytes) {
        try {
          const snapGroup = JSON.parse(groupBytes.toString("utf8")) as Partial<typeof group>;
          const mergedMembers = [...new Set([...(snapGroup.members ?? []), ...group.members])];
          runtime.store.saveGroup({
            ...group,
            ...snapGroup,
            id: group.id,
            members: mergedMembers,
            ownerId: snapGroup.ownerId && mergedMembers.includes(snapGroup.ownerId) ? snapGroup.ownerId : group.ownerId,
          });
          restored.push({ item: `group:${gid}`, ok: true });
          for (const memberId of group.members) if (!(snapGroup.members ?? []).includes(memberId)) skipped.push({ item: `member:${memberId}`, reason: "快照里没有，保留在群里" });
        } catch (error) {
          throw new CommunityError(500, COMMUNITY_ERROR_CODES.failed, `恢复群文件失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const rulesBytes = readSnapshotFile(absDir, `group/${gid}/rules.json`);
      const createdGroupRuleIds = createdRuleIds("group", gid);
      const allGroupRules = runtime.store.groupParentRules(gid);
      const keptGroupRules = allGroupRules.filter((rule) => !createdGroupRuleIds.has(rule.id));
      const droppedGroupRules = allGroupRules.filter((rule) => createdGroupRuleIds.has(rule.id));
      if (rulesBytes) {
        try {
          const snapRules = JSON.parse(rulesBytes.toString("utf8")) as Rule[];
          if (Array.isArray(snapRules)) {
            const snapIds = new Set(snapRules.map((rule) => rule.id));
            const merged = snapRules.map((rule) => ({ id: rule.id, text: rule.text, changedAt: rule.changedAt ?? new Date().toISOString() }));
            for (const rule of keptGroupRules) if (!snapIds.has(rule.id)) merged.push(rule);
            runtime.store.saveGroupRules(gid, merged);
            restored.push({ item: `group-rules:${gid}`, ok: true, note: `${snapRules.length} 条` });
            for (const rule of droppedGroupRules) removed.push({ item: `rule:${rule.id}`, reason: "升级时新增，回滚删除" });
            for (const rule of keptGroupRules) if (!snapIds.has(rule.id)) skipped.push({ item: `rule:${rule.id}`, reason: "快照里没有，保留" });
          }
        } catch (error) {
          throw new CommunityError(500, COMMUNITY_ERROR_CODES.failed, `恢复群规则失败：${error instanceof Error ? error.message : String(error)}`);
        }
      } else if (droppedGroupRules.length) {
        runtime.store.saveGroupRules(gid, keptGroupRules);
        for (const rule of droppedGroupRules) removed.push({ item: `rule:${rule.id}`, reason: "升级时新增，回滚删除" });
      }
      for (const skillName of manifest.group.skills ?? []) {
        const prefix = `group/${gid}/skills/${skillName}`;
        if (!Object.keys(manifest.files ?? {}).some((path) => path.startsWith(`${prefix}/`))) {
          skipped.push({ item: `skill:${skillName}`, reason: "快照里没有这个技能的文件" });
          continue;
        }
        const dest = join(groupSkillsDir(home, gid), skillName);
        restoreSkillDir(home, absDir, manifest, prefix, dest, skillName);
        restored.push({ item: `skill:${skillName}`, ok: true });
      }
      const snapSkills = new Set(manifest.group.skills ?? []);
      for (const skill of record.skills) {
        if (skill.owner !== "group" || skill.state !== "active") continue;
        const localName = skill.localName ?? skill.name;
        if (!snapSkills.has(localName)) skipped.push({ item: `skill:${localName}`, reason: "快照里没有，保留" });
      }
    }
  }

  // 3) 导入记忆：恢复快照里的块；升级时新增的块删掉；其余本地新增的块保留在末尾并报告
  const createdMemoryByFile = new Map<string, Set<string>>();
  for (const item of createdByUpgrade.memoryBlocks ?? []) {
    const set = createdMemoryByFile.get(item.file) ?? new Set<string>();
    set.add(item.sha256);
    createdMemoryByFile.set(item.file, set);
  }
  const consumedMemoryFiles = new Set<string>();
  const memories = manifest.memories ?? (manifest.memory ? [{ file: manifest.memory.file, sha256: manifest.memory.sha256, path: `assistants/${manifest.assistants[0]?.id ?? "unknown"}/imported-memory/${safePart(record.communityId)}.md` }] : []);
  for (const memory of memories) {
    consumedMemoryFiles.add(memory.file);
    const bytes = readSnapshotFile(absDir, memory.path);
    if (!bytes) {
      skipped.push({ item: `memory:${memory.file}`, reason: "快照里没有这份记忆文件" });
      continue;
    }
    const snapshotText = bytes.toString("utf8");
    const snapshotBlocks = parseMemoryText(snapshotText);
    const target = join(home, ...memory.file.split("/"));
    let localBlocks: ReturnType<typeof parseMemoryText> = [];
    try { localBlocks = parseMemoryText(readFileSync(target, "utf8")); } catch { /* 本地文件不在了 */ }
    const createdHashes = createdMemoryByFile.get(memory.file);
    if (createdHashes?.size) {
      for (const block of localBlocks) {
        if (createdHashes.has(sha256(block.raw))) removed.push({ item: `memory:${sha256(block.raw).slice(0, 12)}`, reason: "升级时新增，回滚删除" });
      }
      localBlocks = localBlocks.filter((block) => !createdHashes.has(sha256(block.raw)));
    }
    const snapRaw = new Set(snapshotBlocks.map((block) => block.raw));
    const extras = localBlocks.filter((block) => !snapRaw.has(block.raw));
    const content = `${[...snapshotBlocks.map((block) => block.raw), ...extras.map((block) => block.raw)].join("\n\n")}${snapshotBlocks.length || extras.length ? "\n" : ""}`;
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, content, { mode: 0o600 });
    restored.push({ item: `memory:${memory.file}`, ok: true, note: `${snapshotBlocks.length} 条` });
    for (const extra of extras) skipped.push({ item: `memory:${sha256(extra.raw).slice(0, 12)}`, reason: "快照里没有，保留" });
  }
  // 快照里没有、但升级新增了记忆块的文件（升级前没有导入记忆）：把升级新增的块删掉
  for (const [file, hashes] of createdMemoryByFile) {
    if (consumedMemoryFiles.has(file)) continue;
    const target = join(home, ...file.split("/"));
    let blocks: ReturnType<typeof parseMemoryText> = [];
    try { blocks = parseMemoryText(readFileSync(target, "utf8")); } catch { continue; }
    const kept = blocks.filter((block) => !hashes.has(sha256(block.raw)));
    if (kept.length === blocks.length) continue;
    for (const block of blocks) {
      if (hashes.has(sha256(block.raw))) removed.push({ item: `memory:${sha256(block.raw).slice(0, 12)}`, reason: "升级时新增，回滚删除" });
    }
    const content = `${kept.map((block) => block.raw).join("\n\n")}${kept.length ? "\n" : ""}`;
    writeFileSync(target, content, { mode: 0o600 });
    restored.push({ item: `memory:${file}`, ok: true, note: `${kept.length} 条` });
  }

  // 升级时新建的规则（话题规则在快照里不单存，这里删掉升级新增的）
  for (const item of createdByUpgrade.rules ?? []) {
    if (item.owner !== "topic") continue;
    try {
      const overrides = runtime.store.groupRuleOverrides(item.ownerId);
      const own = overrides.own ?? [];
      if (!own.some((rule) => rule.id === item.ruleId)) continue;
      runtime.store.saveGroupRuleOverrides(item.ownerId, { ...overrides, own: own.filter((rule) => rule.id !== item.ruleId) });
      removed.push({ item: `rule:${item.ruleId}`, reason: "升级时新增，回滚删除" });
    } catch { /* 话题/规则已不在了，不算失败 */ }
  }

  // 4) 知识库：删掉升级时新建的条目；恢复快照里有的条目；本地新增的不动
  const createdKnowledgeIds = new Set(createdByUpgrade.knowledgeEntryIds ?? []);
  for (const entryId of createdKnowledgeIds) {
    try {
      const deleted = await runtime.knowledge.deleteEntry(entryId);
      if (deleted) removed.push({ item: `knowledge:${entryId}`, reason: "升级时新增，回滚删除" });
    } catch (error) {
      skipped.push({ item: `knowledge:${entryId}`, reason: `删除升级新增的条目失败：${error instanceof Error ? error.message : String(error)}` });
    }
  }
  const snapshotKnowledgeIds = new Set(manifest.knowledge.map((entry) => entry.entryId));
  if (manifest.truncated && !manifest.knowledge.length) {
    skipped.push({ item: "knowledge", reason: "快照截断了知识库，没有完整备份" });
  } else if (manifest.knowledge.length) {
    try {
      const entriesRaw = readSnapshotFile(absDir, "knowledge/entries.json");
      const savedEntries = entriesRaw ? JSON.parse(entriesRaw.toString("utf8")) as Record<string, unknown>[] : [];
      const byId = new Map(savedEntries.map((entry) => [String(entry.id), entry]));
      const toRestore: { entry: import("../../shared/knowledge.ts").KnowledgeEntry; content: Uint8Array }[] = [];
      for (const item of manifest.knowledge) {
        const entry = byId.get(item.entryId);
        const blob = readSnapshotFile(absDir, `knowledge/${item.blob}`);
        if (!entry || !blob) {
          skipped.push({ item: `knowledge:${item.entryId}`, reason: "快照里缺少条目或正文" });
          continue;
        }
        toRestore.push({ entry: entry as unknown as import("../../shared/knowledge.ts").KnowledgeEntry, content: new Uint8Array(blob) });
      }
      if (toRestore.length) {
        const ids = await runtime.knowledge.restoreEntries(toRestore);
        for (const id of ids) restored.push({ item: `knowledge:${id}`, ok: true });
      }
    } catch (error) {
      throw new CommunityError(500, COMMUNITY_ERROR_CODES.failed, `恢复知识库失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const entry of oldKnowledgeEntries) {
    if (entry.entryId && !snapshotKnowledgeIds.has(entry.entryId) && !createdKnowledgeIds.has(entry.entryId)) skipped.push({ item: `knowledge:${entry.entryId}`, reason: "快照里没有，保留" });
  }

  // 5) 账本字段回到快照那版
  if (manifest.state) {
    const state = manifest.state;
    record.installedVersion = state.installedVersion;
    record.installedSha256 = state.installedSha256;
    if (state.name) record.name = state.name;
    if (state.sourceName !== undefined) record.sourceName = state.sourceName; else delete record.sourceName;
    if (state.target) record.target = clone(state.target);
    record.baseline = clone(state.baseline);
    record.skills = clone(state.skills);
    record.memory = clone(state.memory);
    record.knowledge = clone(state.knowledge);
    restored.push({ item: "ledger", ok: true, note: `回退到 v${state.installedVersion}` });
  }
  return { restored, skipped, removed };
}

/** 按保留策略清理快照（在账本锁里改 file，不改磁盘以外的数据）。返回删掉了几张。 */
export function pruneSnapshotsInFile(home: string, file: CommunityInstallsFile, protectIds: string[] = []): number {
  const policy = readSnapshotPolicy(home);
  let removed = 0;
  const removeSnapshot = (record: CommunityInstallRecord, snapshot: CommunityInstallSnapshotRecord): void => {
    const abs = snapshotAbsDir(home, snapshot.dir);
    const root = communitySnapshotsDir(home);
    if (abs.startsWith(root) && existsSync(abs)) rmSync(abs, { recursive: true, force: true });
    record.snapshots = record.snapshots.filter((item) => item.id !== snapshot.id);
    removed += 1;
  };
  const protect = new Set(protectIds);
  // 1) 每包：份数上限；体积上限按最旧优先删（保留受保护的新快照）
  for (const record of file.installs) {
    const ordered = [...record.snapshots].sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
    let kept = ordered;
    if (kept.length > policy.snapshotKeep) {
      for (const snapshot of kept.slice(policy.snapshotKeep)) {
        if (protect.has(snapshot.id)) continue;
        removeSnapshot(record, snapshot);
      }
      kept = [...record.snapshots].sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
    }
    let bytes = kept.reduce((sum, snapshot) => sum + snapshot.bytes, 0);
    for (const snapshot of [...kept].reverse()) {
      if (bytes <= policy.snapshotMaxBytes) break;
      if (protect.has(snapshot.id)) continue;
      if (record.snapshots.length <= 1) break;
      removeSnapshot(record, snapshot);
      bytes -= snapshot.bytes;
    }
  }
  // 2) 全机上限：按最旧优先清理
  const all = file.installs.flatMap((record) => record.snapshots.map((snapshot) => ({ record, snapshot })));
  let total = all.reduce((sum, item) => sum + item.snapshot.bytes, 0);
  if (total > policy.snapshotTotalMax) {
    const oldestFirst = [...all].sort((a, b) => a.snapshot.at.localeCompare(b.snapshot.at) || a.snapshot.id.localeCompare(b.snapshot.id));
    for (const item of oldestFirst) {
      if (total <= policy.snapshotTotalMax) break;
      if (protect.has(item.snapshot.id)) continue;
      if (!item.record.snapshots.some((entry) => entry.id === item.snapshot.id)) continue;
      removeSnapshot(item.record, item.snapshot);
      total -= item.snapshot.bytes;
    }
  }
  // 清理空的社区目录（保留根目录）
  const root = communitySnapshotsDir(home);
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(root, entry.name);
      try { if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true }); } catch { /* 留着 */ }
    }
  }
  return removed;
}

/** 启动 / 定时清理用：按账本里的快照列表和保留策略清理。 */
export function pruneCommunitySnapshots(home: string): { removed: number; bytes: number } {
  try {
    const result = mutateInstalls(home, (file) => {
      const removed = pruneSnapshotsInFile(home, file);
      const bytes = file.installs.reduce((sum, record) => sum + record.snapshots.reduce((total, snapshot) => total + snapshot.bytes, 0), 0);
      return { removed, bytes };
    });
    if (result.bytes > 0) console.log(`社区快照占用 ${(result.bytes / 1048576).toFixed(2)} MiB（清理 ${result.removed} 张）`);
    return result;
  } catch (error) {
    console.error("清理社区快照失败：", error instanceof Error ? error.message : String(error));
    return { removed: 0, bytes: 0 };
  }
}

/** 测试 / 清理用：列出某条安装的快照目录名。 */
export function listSnapshotDirs(home: string, communityId: string): string[] {
  const dir = join(communitySnapshotsDir(home), safePart(communityId));
  try { return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort(); }
  catch { return []; }
}

export { quarantineDirOf };
