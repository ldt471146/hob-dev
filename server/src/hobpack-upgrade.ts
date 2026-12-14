// 原地升级（设计 §2.4 / §3.2 / §4.2）与回滚（§3.3 / §4.4）：
// 三方合并（base=账本 baseline，mine=本地当前，theirs=新包）→ 逐项决策 → 动手前必拍快照 → 应用 → 失败自动恢复。
// 人格只有 keepMine / 用户显式 takeTheirs；removedByAuthor 永不删本地；目标有运行中任务就挡；归档不自动恢复。
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  COMMUNITY_ERROR_CODES,
  type CommunityKind,
  type CommunityRollbackRequest,
  type CommunityRollbackResult,
  type CommunityUpgradeDecision,
  type CommunityUpgradeItem,
  type CommunityUpgradePlan,
  type CommunityUpgradeRequest,
  type CommunityUpgradeResult,
} from "../../shared/community.ts";
import { HOBPACK_ERROR_CODES, type HobpackProfile, type HobpackRule, type HobpackTopicFile } from "../../shared/hobpack.ts";
import { assistantSlugBase, clampDuty } from "../../shared/assistant-create.ts";
import { personaChange, personaOf, WORKING_NOTES_MAX_CHARS } from "../../shared/persona.ts";
import { distinctPetSprite, parsePetDirect } from "../../shared/pet.ts";
import { newerPluginVersion } from "../../shared/plugin-version.ts";
import type { Assistant, Group, Rule } from "../../shared/types.ts";
import { assistantSkillsDir, groupSkillsDir, isSkillName, saveAssistantSkillsIndex, skillHead, skillIndex } from "./assistant-skills.ts";
import { assistantDir, groupDir, hobpackQuarantineDir, memoryDir } from "./config.ts";
import { CommunityError } from "./community-errors.ts";
import {
  assistantTargetState,
  communityInstallSkillHash,
  communityInstallTextHash,
  findInstall,
  groupTargetState,
  installRecord,
  persistInstalls,
  quarantineDirOf,
  quarantinePathFor,
  readQuarantineMeta,
  withInstallsLock,
  type CommunityInstallBaseline,
  type CommunityInstallRecord,
  type CommunityInstallSkillRecord,
  type CommunityInstallSkillFile,
  type CommunityInstallsFile,
} from "./community-installs.ts";
import { createSnapshot, estimateSnapshot, pruneSnapshotsInFile, recordSnapshotCreated, restoreSnapshot, snapshotAbsDir, verifySnapshot, type SnapshotCreatedByUpgrade, type SnapshotManifest } from "./community-snapshots.ts";
import { parseMemoryText, validateMemoryText } from "./community-memory.ts";
import { hasBlockingIssue } from "./hobpack-scan.ts";
import { stageImport, stagedImport, type StagedImport, type StagedSkill } from "./hobpack-import.ts";
import { newId } from "./ids.ts";
import type { HobRuntime } from "./runtime.ts";

const PLAN_TTL_MS = 10 * 60 * 1000;
const UPGRADING_TTL_MS = 5 * 60 * 1000;

type StagedKnowledgeEntry = NonNullable<StagedImport["knowledge"]>["entries"][number];

type RuleOwner = { type: "assistant" | "group" | "topic"; id: string };

type ItemMeta =
  | { kind: "profile"; field: "persona" | "duty" | "dutyLong" | "workingNotes"; theirs: string; baseHash?: string; localHash?: string; localText: string }
  | { kind: "rule"; key: string; owner?: RuleOwner; ref: string; localRuleId?: string; theirsText?: string; theirsHash?: string; baseHash?: string; baseExists: boolean; theirsExists: boolean; localExists: boolean }
  | { kind: "skill"; key: string; owner: string; name: string; stagedSkill: StagedSkill; theirsHash: string; baseHash?: string; baseExists: boolean; localHash?: string; localExists: boolean; localName: string; ledgerSkill?: CommunityInstallSkillRecord }
  | { kind: "memory"; ownerRef: string; entryId: string; raw: string; text: string; hash: string; baseOldId?: string; baseExists: boolean; removed?: boolean }
  | { kind: "knowledge"; packId: string; stagedEntry: StagedKnowledgeEntry; content: Uint8Array; theirsHash: string; baseHash?: string; baseExists: boolean; localEntryId?: string; localHash?: string; localExists: boolean; removed?: boolean }
  | { kind: "member"; ref: string; profile: HobpackProfile; rules: HobpackRule[]; name: string; removed?: boolean }
  | { kind: "topic"; ref: string; topic: HobpackTopicFile; removed?: boolean };

interface StoredPlan {
  communityId: string;
  from: string;
  to: string;
  kind: CommunityKind;
  packageSha256: string;
  planRevision: number;
  createdAt: number;
  expiresAt: number;
  importId: string;
  items: CommunityUpgradeItem[];
  metas: Map<string, ItemMeta>;
  snapshot: { estimatedBytes: number; willTruncateKnowledge: boolean };
  warnings: string[];
  blocked?: CommunityUpgradePlan["blocked"];
}

const plans = new Map<string, StoredPlan>();
let planSeq = 0;

/** 测试用：清掉内存里的升级计划。 */
export function clearUpgradePlans(): void {
  plans.clear();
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

function hashDirFiles(dir: string | undefined, exclude: string[] = []): string | undefined {
  if (!dir || !existsSync(dir)) return undefined;
  const files = listFiles(dir).filter((path) => !exclude.includes(path)).map((path) => ({ path, sha256: sha256(readFileSync(join(dir, ...path.split("/")))) }));
  if (!files.length) return undefined;
  return communityInstallSkillHash(files);
}

function firstLine(text: string, max = 40): string {
  return [...(text.split("\n")[0] ?? "")].slice(0, max).join("");
}

function charCount(text: string): number {
  return [...text].length;
}

// ---------- 目标与阻塞检查 ----------

function targetAssistants(record: CommunityInstallRecord): CommunityInstallRecord["target"]["assistants"] {
  return record.target.assistants;
}

function assistantRefOfSkill(record: CommunityInstallRecord, skill: CommunityInstallSkillRecord): string | undefined {
  if (skill.owner.startsWith("assistant:")) return skill.owner.slice("assistant:".length);
  return record.target.assistants.find((assistant) => assistant.id === skill.localOwnerId)?.ref;
}

function localAssistantIdForRef(record: CommunityInstallRecord, ref: string): string | undefined {
  return record.target.assistants.find((assistant) => assistant.ref === ref)?.id;
}

function activeDirForOwner(runtime: HobRuntime, record: CommunityInstallRecord, owner: string, localName: string, ledgerSkill?: CommunityInstallSkillRecord): string | undefined {
  if (owner === "group") {
    const gid = ledgerSkill?.localOwnerId ?? record.target.group?.id;
    return gid ? join(groupSkillsDir(runtime.home, gid), localName) : undefined;
  }
  const ref = owner.startsWith("assistant:") ? owner.slice("assistant:".length) : "";
  const id = ledgerSkill?.localOwnerId ?? (ref ? localAssistantIdForRef(record, ref) : record.target.assistants[0]?.id);
  return id ? join(assistantSkillsDir(runtime.home, id), localName) : undefined;
}

function skillLocalState(runtime: HobRuntime, record: CommunityInstallRecord, owner: string, name: string): {
  ledgerSkill?: CommunityInstallSkillRecord;
  localExists: boolean;
  localHash?: string;
  localName: string;
  dir?: string;
} {
  const ledgerSkill = record.skills.find((skill) => skill.owner === owner && skill.name === name);
  const localName = ledgerSkill?.localName ?? name;
  if (ledgerSkill) {
    if (ledgerSkill.state === "active") {
      const dir = activeDirForOwner(runtime, record, owner, localName, ledgerSkill);
      const localHash = hashDirFiles(dir);
      return { ledgerSkill, localExists: Boolean(localHash), localHash, localName, dir };
    }
    if (ledgerSkill.state === "quarantined") {
      const dir = ledgerSkill.quarantinePath ? quarantineDirOf(runtime.home, ledgerSkill.quarantinePath) : undefined;
      const localHash = hashDirFiles(dir, ["pack-meta.json"]);
      return { ledgerSkill, localExists: Boolean(localHash), localHash, localName, dir };
    }
    return { ledgerSkill, localExists: false, localName };
  }
  const dir = activeDirForOwner(runtime, record, owner, localName);
  const localHash = hashDirFiles(dir);
  return { localExists: Boolean(localHash), localHash, localName, dir };
}

function blockedFor(runtime: HobRuntime, record: CommunityInstallRecord, kind: CommunityKind): NonNullable<CommunityUpgradePlan["blocked"]> {
  const out: NonNullable<CommunityUpgradePlan["blocked"]> = [];
  if (record.kind !== kind) {
    out.push({
      code: COMMUNITY_ERROR_CODES.kindChanged,
      message: "作者把这个包的类型改了（助手 ↔ 群），同一个 id 不能换类型；请重新安装一份。",
      action: "start-over",
    });
  }
  for (const assistant of targetAssistants(record)) {
    const state = assistantTargetState(runtime, assistant.id, assistant.name);
    if (state.state === "missing") {
      out.push({ code: COMMUNITY_ERROR_CODES.targetMissing, message: `本地已经找不到助手「${assistant.name}」了，请重新安装一份。`, action: "start-over" });
    } else if (state.state === "archived") {
      out.push({
        code: COMMUNITY_ERROR_CODES.targetArchived,
        message: `助手「${state.name}」已经归档，不会自动恢复；请先从归档恢复它，或者重新安装一份。`,
        action: "restore-target",
      });
    }
    const jobs = runtime.jobs.jobsFor(assistant.id);
    const busy = jobs.find((job) => ["queued", "running", "waiting"].includes(job.status) || Boolean(job.worktree && runtime.jobs.worktreeBusy(job.id)));
    if (busy) {
      out.push({
        code: COMMUNITY_ERROR_CODES.upgradeBlocked,
        message: `「${state.name}」还有任务在跑（${busy.id}），等任务结束再升级。`,
        action: "retry",
      });
    }
    if (runtime.jobs.archiving.has(assistant.id)) {
      out.push({ code: COMMUNITY_ERROR_CODES.upgradeBlocked, message: `「${state.name}」正在归档，等它结束再升级。`, action: "retry" });
    }
  }
  if (record.target.group) {
    const state = groupTargetState(runtime, record.target.group.id, record.target.group.name);
    if (state.state === "missing") {
      out.push({ code: COMMUNITY_ERROR_CODES.targetMissing, message: `本地已经找不到群「${record.target.group.name}」了，请重新安装一份。`, action: "start-over" });
    } else if (state.state === "archived") {
      out.push({
        code: COMMUNITY_ERROR_CODES.targetArchived,
        message: `群「${state.name}」已经归档，不会自动恢复；请先从归档恢复它，或者重新安装一份。`,
        action: "restore-target",
      });
    }
  }
  // 同一个 code + message 只留一条
  return out.filter((item, index) => out.findIndex((other) => other.code === item.code && other.message === item.message) === index);
}

function blockedError(blocked: NonNullable<CommunityUpgradePlan["blocked"]>): CommunityError {
  const first = blocked[0]!;
  const status = first.code === COMMUNITY_ERROR_CODES.kindChanged ? 409 : first.code === COMMUNITY_ERROR_CODES.upgradeBlocked ? 409 : first.code === COMMUNITY_ERROR_CODES.targetArchived ? 409 : 404;
  return new CommunityError(status, first.code, blocked.map((item) => item.message).join(" "), { blocked });
}

// ---------- 规则定位 ----------

function ruleOwnerFor(key: string, record: CommunityInstallRecord, staged: StagedImport): { owner?: RuleOwner; ref: string } {
  if (key.startsWith("group/")) {
    const gid = record.target.group?.id;
    return { ...(gid ? { owner: { type: "group" as const, id: gid } } : {}), ref: key.slice("group/".length) };
  }
  if (key.startsWith("assistant:")) {
    const rest = key.slice("assistant:".length);
    const at = rest.indexOf("/");
    const ref = at > 0 ? rest.slice(0, at) : rest;
    const ruleRef = at > 0 ? rest.slice(at + 1) : "";
    let id = localAssistantIdForRef(record, ref);
    if (!id && staged.assistants.length === 1) id = record.target.assistants[0]?.id;
    return { ...(id ? { owner: { type: "assistant" as const, id } } : {}), ref: ruleRef };
  }
  if (key.startsWith("topic:")) {
    const rest = key.slice("topic:".length);
    const at = rest.indexOf("/");
    const ref = at > 0 ? rest.slice(0, at) : rest;
    const ruleRef = at > 0 ? rest.slice(at + 1) : "";
    const id = record.target.topics?.find((topic) => topic.ref === ref)?.id;
    return { ...(id ? { owner: { type: "topic" as const, id } } : {}), ref: ruleRef };
  }
  let id = record.target.assistants[0]?.id;
  if (record.kind === "group" && staged.assistants.length === 1) {
    id = localAssistantIdForRef(record, staged.assistants[0]!.ref) ?? id;
  }
  return { ...(id ? { owner: { type: "assistant" as const, id } } : {}), ref: key };
}

function ownerRules(runtime: HobRuntime, owner: RuleOwner): Rule[] {
  try {
    if (owner.type === "assistant") return runtime.store.rules(owner.id);
    if (owner.type === "group") return runtime.store.groupParentRules(owner.id);
    return runtime.store.groupRuleOverrides(owner.id).own;
  } catch {
    return [];
  }
}

function saveOwnerRules(runtime: HobRuntime, owner: RuleOwner, rules: Rule[]): void {
  if (owner.type === "assistant") { runtime.store.saveRules(owner.id, rules); return; }
  if (owner.type === "group") { runtime.store.saveGroupRules(owner.id, rules); return; }
  const overrides = runtime.store.groupRuleOverrides(owner.id);
  runtime.store.saveGroupRuleOverrides(owner.id, { ...overrides, own: rules });
}

// ---------- 升级计划 ----------

function stagedProfileOf(staged: StagedImport): { profile: HobpackProfile; assistantRef?: string } {
  if (staged.group) {
    const owner = staged.assistants.find((assistant) => assistant.ref === staged.group!.file.ownerRef) ?? staged.assistants[0];
    return { profile: owner?.profile ?? { name: staged.manifest.name }, assistantRef: owner?.ref };
  }
  return { profile: staged.assistants[0]?.profile ?? { name: staged.manifest.name }, assistantRef: staged.assistants[0]?.ref };
}

function localProfileAssistant(runtime: HobRuntime, record: CommunityInstallRecord, staged: StagedImport): { assistant?: Assistant; ref?: string; id?: string } {
  if (record.kind === "assistant") {
    const target = record.target.assistants[0];
    return { assistant: target ? runtime.store.assistant(target.id) : undefined, ref: target?.ref, id: target?.id };
  }
  const group = record.target.group ? runtime.store.group(record.target.group.id) : undefined;
  const ownerRef = staged.group?.file.ownerRef;
  const target = record.target.assistants.find((assistant) => assistant.ref === ownerRef)
    ?? record.target.assistants.find((assistant) => assistant.id === group?.ownerId)
    ?? record.target.assistants[0];
  return { assistant: target ? runtime.store.assistant(target.id) : undefined, ref: target?.ref, id: target?.id };
}

function stagedRuleMap(staged: StagedImport): Map<string, { text: string; ownerKey?: string; ref: string }> {
  const map = new Map<string, { text: string; ownerKey?: string; ref: string }>();
  for (const assistant of staged.assistants) {
    for (const rule of assistant.rules) {
      const key = staged.assistants.length === 1 ? rule.ref : `assistant:${assistant.ref}/${rule.ref}`;
      map.set(key, { text: rule.text, ownerKey: `assistant:${assistant.ref}`, ref: rule.ref });
    }
  }
  if (staged.group) {
    for (const rule of staged.group.rules) map.set(`group/${rule.ref}`, { text: rule.text, ownerKey: "group", ref: rule.ref });
    for (const topic of staged.group.topics) {
      for (const rule of topic.ruleOverrides?.own ?? []) map.set(`topic:${topic.ref}/${rule.ref}`, { text: rule.text, ownerKey: `topic:${topic.ref}`, ref: rule.ref });
    }
  }
  return map;
}

interface StagedMemoryEntry {
  ownerRef: string;
  index: number;
  id: string;
  raw: string;
  text: string;
  hash: string;
}

function stagedMemoryEntries(staged: StagedImport): StagedMemoryEntry[] {
  const out: StagedMemoryEntry[] = [];
  for (const [ref, text] of staged.memory.entries()) {
    const parsed = parseMemoryText(text);
    parsed.forEach((block, index) => {
      const hash = sha256(block.raw);
      out.push({
        ownerRef: ref,
        index,
        id: `assistant:${ref}:${index}:${hash.slice(0, 12)}`,
        raw: block.raw,
        text: block.text,
        hash,
      });
    });
  }
  return out;
}

function stagedKnowledgeEntries(staged: StagedImport): { entry: StagedKnowledgeEntry; content: Uint8Array }[] {
  if (!staged.knowledge) return [];
  return staged.knowledge.entries.flatMap((entry) => {
    const blobPath = [...staged.knowledge!.blobs.keys()].find((path) => path.startsWith(`knowledge/blobs/${entry.hash}.`));
    const content = blobPath ? staged.knowledge!.blobs.get(blobPath) : undefined;
    return content ? [{ entry, content }] : [];
  });
}

function memoryLocalState(home: string, record: CommunityInstallRecord, baseId: string, baseHash: string | undefined, cache: Map<string, ReturnType<typeof parseMemoryText>>): { exists: boolean; modified: boolean; file?: string; index?: number; raw?: string } {
  const mapping = record.memory.entries?.find((entry) => entry.id === baseId);
  if (!mapping) return { exists: false, modified: true };
  const load = (file: string) => {
    if (!cache.has(file)) {
      try { cache.set(file, parseMemoryText(readFileSync(join(home, ...file.split("/")), "utf8"))); }
      catch { cache.set(file, []); }
    }
    return cache.get(file)!;
  };
  const blocks = load(mapping.file);
  const direct = blocks[mapping.index];
  if (direct) {
    const hash = sha256(direct.raw);
    if (!baseHash || hash === baseHash) return { exists: true, modified: false, file: mapping.file, index: mapping.index, raw: direct.raw };
    return { exists: true, modified: true, file: mapping.file, index: mapping.index, raw: direct.raw };
  }
  // 位置可能因为用户增删条目挪了：按正文哈希找一遍
  const found = blocks.findIndex((block) => baseHash && sha256(block.raw) === baseHash);
  if (found >= 0) return { exists: true, modified: false, file: mapping.file, index: found, raw: blocks[found]!.raw };
  return { exists: false, modified: true };
}

function profileItemId(field: "persona" | "duty" | "dutyLong" | "workingNotes"): string {
  return field;
}

function makeProfileItem(
  field: "persona" | "duty" | "dutyLong" | "workingNotes",
  label: string,
  localText: string,
  theirsText: string,
  baseHash: string | undefined,
  baseKnown: boolean,
  metas: Map<string, ItemMeta>,
  items: CommunityUpgradeItem[],
  summary: CommunityUpgradePlan["summary"],
): void {
  const localHash = sha256(localText);
  const theirsHash = sha256(theirsText);
  const baseExists = Boolean(baseHash);
  const theirsExists = theirsText.length > 0;
  const localExists = localText.length > 0;
  let change: CommunityUpgradeItem["change"] | undefined;
  if (!baseKnown) {
    if (theirsExists) change = localExists ? "conflict" : "added";
  } else if (!baseExists) {
    if (theirsExists) {
      if (!localExists || localHash === theirsHash) change = "added";
      else change = "conflict";
    }
  } else if (!theirsExists) {
    change = "removedByAuthor";
  } else {
    const localModified = localHash !== baseHash;
    const theirsChanged = theirsHash !== baseHash;
    if (!theirsChanged) {
      if (!localModified) { summary.untouched += 1; return; }
      summary.untouched += 1;
      return;
    }
    change = localModified ? "conflict" : "updated";
  }
  if (!change) return;

  let decisions: CommunityUpgradeDecision[];
  let defaultDecision: CommunityUpgradeDecision;
  if (change === "removedByAuthor") {
    decisions = ["keepMine"];
    defaultDecision = "keepMine";
  } else if (field === "persona") {
    decisions = ["keepMine", "takeTheirs"];
    defaultDecision = "keepMine";
  } else if (field === "workingNotes") {
    if (change === "added") { decisions = ["addBoth", "keepMine", "takeTheirs"]; defaultDecision = "addBoth"; }
    else { decisions = ["keepMine", "takeTheirs", "addBoth"]; defaultDecision = "keepMine"; }
  } else {
    if (change === "added" || change === "updated") { decisions = ["takeTheirs", "keepMine"]; defaultDecision = "takeTheirs"; }
    else { decisions = ["keepMine", "takeTheirs"]; defaultDecision = "keepMine"; }
  }
  const id = profileItemId(field);
  const item: CommunityUpgradeItem = {
    id,
    area: field === "persona" ? "persona" : "profile",
    label,
    change,
    decisions,
    defaultDecision,
    preview: { title: firstLine(theirsText), chars: charCount(theirsText), hash: theirsHash, ...(baseHash ? { oldHash: baseHash } : {}) },
  };
  items.push(item);
  metas.set(id, { kind: "profile", field, theirs: theirsText, ...(baseHash ? { baseHash } : {}), localHash, localText });
  if (change === "conflict") summary.conflicts += 1;
  else if (change === "added") summary.added += 1;
  else if (change === "updated") summary.updated += 1;
  else summary.removed += 1;
}

function pushItem(item: CommunityUpgradeItem, meta: ItemMeta, metas: Map<string, ItemMeta>, items: CommunityUpgradeItem[], summary: CommunityUpgradePlan["summary"]): void {
  items.push(item);
  metas.set(item.id, meta);
  if (item.change === "conflict") summary.conflicts += 1;
  else if (item.change === "added") summary.added += 1;
  else if (item.change === "updated") summary.updated += 1;
  else summary.removed += 1;
}

function classifyThreeWay(options: {
  baseKnown: boolean;
  baseExists: boolean;
  theirsExists: boolean;
  localExists: boolean;
  localHash?: string;
  baseHash?: string;
  theirsHash?: string;
}): "added" | "updated" | "conflict" | "removedByAuthor" | "unchanged" | "hiddenKeepMine" {
  const { baseKnown, baseExists, theirsExists, localExists, localHash, baseHash, theirsHash } = options;
  if (!baseKnown) {
    if (!theirsExists) return "unchanged";
    return localExists ? "conflict" : "added";
  }
  if (!baseExists) {
    if (!theirsExists) return "unchanged";
    if (!localExists) return "added";
    return localHash === theirsHash ? "unchanged" : "conflict";
  }
  if (!theirsExists) return "removedByAuthor";
  const localModified = !localExists || localHash !== baseHash;
  const theirsChanged = theirsHash !== baseHash;
  if (!theirsChanged) return localModified ? "hiddenKeepMine" : "unchanged";
  return localModified ? "conflict" : "updated";
}

export async function planUpgrade(runtime: HobRuntime, communityId: string, options: { version?: string } = {}): Promise<CommunityUpgradePlan> {
  const record = installRecord(runtime.home, communityId);
  if (!record) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, "没有这条安装记录。");
  if (record.upgrading && Date.parse(record.upgrading.expiresAt) > Date.now()) {
    throw new CommunityError(409, COMMUNITY_ERROR_CODES.busy, "这个包正在升级，等它完成再试。");
  }
  const { entry } = await runtime.community.resolve(communityId, options.version);
  if (entry.kind !== record.kind) {
    // 类型变了：先给硬阻塞，不下载、不暂存
    const plan: CommunityUpgradePlan = {
      communityId,
      from: record.installedVersion,
      to: entry.version,
      kind: record.kind,
      packageSha256: entry.sha256,
      planRevision: ++planSeq,
      expiresAt: new Date(Date.now() + PLAN_TTL_MS).toISOString(),
      items: [],
      summary: { added: 0, updated: 0, conflicts: 0, removed: 0, untouched: 0 },
      blocked: blockedFor(runtime, record, entry.kind),
      snapshot: { willCreate: true, ...(await estimateSnapshot(runtime, record)) },
      warnings: [],
    };
    plans.set(communityId, {
      communityId, from: plan.from, to: plan.to, kind: plan.kind, packageSha256: entry.sha256,
      planRevision: plan.planRevision, createdAt: Date.now(), expiresAt: Date.now() + PLAN_TTL_MS,
      importId: "", items: [], metas: new Map(), snapshot: plan.snapshot, warnings: [], blocked: plan.blocked,
    });
    return plan;
  }

  const bytes = await runtime.community.download(entry);
  const inspect = stageImport(runtime, bytes);
  if (inspect.packageSha256 !== entry.sha256) {
    throw new CommunityError(422, COMMUNITY_ERROR_CODES.hashMismatch, "下载的包哈希和索引记录不一致，已拒绝。");
  }
  const staged = stagedImport(inspect.importId);
  if (!staged) throw new CommunityError(500, COMMUNITY_ERROR_CODES.failed, "升级暂存记录不见了，请重试。");
  if (hasBlockingIssue(staged.issues)) {
    throw new CommunityError(422, HOBPACK_ERROR_CODES.contentRejected, "新包里有不能导入的内容，请先处理检查结果。", { issues: staged.issues.filter((item) => item.severity === "block") });
  }

  const warnings: string[] = [];
  if (!newerPluginVersion(entry.version, record.installedVersion)) {
    warnings.push(`装的是同版本或更旧版本（v${entry.version}，当前 v${record.installedVersion}），用于作者修包。`);
  }
  if (entry.version !== staged.manifest.version) warnings.push("索引写的版本号和包清单不一致。");
  warnings.push("能力设置和模型选择保持你现在的。");

  const baselineKnown = record.baseline.hashVersion === 1;
  const baseline = record.baseline;
  const items: CommunityUpgradeItem[] = [];
  const metas = new Map<string, ItemMeta>();
  const summary: CommunityUpgradePlan["summary"] = { added: 0, updated: 0, conflicts: 0, removed: 0, untouched: 0 };

  // 1) 档案字段：人格 / 职责 / 详细职责 / 工作笔记
  const { profile: theirsProfile } = stagedProfileOf(staged);
  const localProfile = localProfileAssistant(runtime, record, staged);
  const localAssistant = localProfile.assistant;
  const localPersona = personaOf(localAssistant);
  const localDuty = localAssistant?.duty ?? "";
  const localDutyLong = localAssistant?.dutyLong ?? "";
  const localWorkingNotes = localAssistant?.workingNotes ?? "";
  const theirsPersona = (theirsProfile.persona ?? theirsProfile.instructions ?? "").trim();
  const theirsDuty = clampDuty(theirsProfile.duty ?? "") || "专属助手";
  const theirsDutyLong = (theirsProfile.dutyLong ?? "").trim();
  const theirsWorkingNotes = (theirsProfile.workingNotes ?? "").trim();
  makeProfileItem("persona", "人格", localPersona, theirsPersona, baselineKnown ? baseline.persona?.sha256 : undefined, baselineKnown, metas, items, summary);
  makeProfileItem("duty", "职责", localDuty, theirsDuty, baselineKnown ? baseline.duty?.sha256 : undefined, baselineKnown, metas, items, summary);
  makeProfileItem("dutyLong", "详细职责", localDutyLong, theirsDutyLong, baselineKnown ? baseline.dutyLong?.sha256 : undefined, baselineKnown, metas, items, summary);
  makeProfileItem("workingNotes", "工作笔记", localWorkingNotes, theirsWorkingNotes, baselineKnown ? baseline.workingNotes?.sha256 : undefined, baselineKnown, metas, items, summary);

  // 2) 规则（新成员的规则跟着成员创建走，不在这里单列）
  const newMemberRefs = new Set<string>();
  if (record.kind === "group" && staged.group) {
    const targetRefs = new Set(record.target.assistants.map((assistant) => assistant.ref));
    for (const ref of staged.group.file.members) if (!targetRefs.has(ref)) newMemberRefs.add(ref);
  }
  const theirsRules = stagedRuleMap(staged);
  const baseRules = baselineKnown ? baseline.rules ?? {} : {};
  const baseRuleIds = baselineKnown ? baseline.ruleIds ?? {} : {};
  const allRuleKeys = [...new Set([...Object.keys(baseRules), ...theirsRules.keys()])];
  const ruleCache = new Map<RuleOwner, Rule[]>();
  const getOwnerRules = (owner: RuleOwner): Rule[] => {
    if (!ruleCache.has(owner)) ruleCache.set(owner, ownerRules(runtime, owner));
    return ruleCache.get(owner)!;
  };
  for (const key of allRuleKeys) {
    const theirs = theirsRules.get(key);
    if (theirs?.ownerKey?.startsWith("assistant:")) {
      const ref = theirs.ownerKey.slice("assistant:".length);
      if (newMemberRefs.has(ref)) continue;
    }
    if (theirs?.ownerKey && staged.assistants.length === 1 && newMemberRefs.has(staged.assistants[0]!.ref) && !key.startsWith("group/") && !key.startsWith("topic:")) continue;
    const { owner, ref } = ruleOwnerFor(key, record, staged);
    const baseHash = baseRules[key];
    const baseExists = Boolean(baseHash);
    const theirsText = theirs?.text;
    const theirsExists = Boolean(theirs);
    const theirsHash = theirs ? sha256(theirs.text) : undefined;
    let localRule: Rule | undefined;
    let localExists = false;
    let localHash: string | undefined;
    if (owner) {
      const rules = getOwnerRules(owner);
      const mappedId = baseRuleIds[key];
      localRule = mappedId ? rules.find((rule) => rule.id === mappedId) : undefined;
      if (!localRule && baseHash) localRule = rules.find((rule) => sha256(rule.text) === baseHash);
      if (localRule) {
        localExists = true;
        localHash = sha256(localRule.text);
      }
    }
    const change = classifyThreeWay({ baseKnown: baselineKnown, baseExists, theirsExists, localExists, localHash, baseHash, theirsHash });
    if (change === "unchanged" || change === "hiddenKeepMine") { summary.untouched += 1; continue; }
    const id = `rule:${key === ref ? ref : key}`;
    const decisions: CommunityUpgradeDecision[] = change === "removedByAuthor"
      ? ["keepMine"]
      : change === "conflict"
        ? ["keepMine", "takeTheirs"]
        : ["takeTheirs", "keepMine"];
    const defaultDecision: CommunityUpgradeDecision = change === "conflict" || change === "removedByAuthor" ? "keepMine" : "takeTheirs";
    const display = theirsText ?? (localRule?.text ?? "");
    pushItem({
      id,
      area: "rules",
      label: change === "removedByAuthor" ? `规则「${firstLine(display, 24)}」（作者已移除）` : `规则「${firstLine(display, 24)}」`,
      change,
      decisions,
      defaultDecision,
      preview: { title: firstLine(display), chars: charCount(display), ...(theirsHash ? { hash: theirsHash } : {}), ...(baseHash ? { oldHash: baseHash } : {}) },
    }, {
      kind: "rule",
      key,
      ...(owner ? { owner } : {}),
      ref,
      ...(localRule ? { localRuleId: localRule.id } : {}),
      ...(theirsText !== undefined ? { theirsText } : {}),
      ...(theirsHash ? { theirsHash } : {}),
      ...(baseHash ? { baseHash } : {}),
      baseExists,
      theirsExists,
      localExists,
    }, metas, items, summary);
  }

  // 3) 技能
  const stagedSkills = new Map<string, StagedSkill>();
  for (const skill of staged.skills) stagedSkills.set(`${skill.owner}/${skill.name}`, skill);
  const baseSkills = baselineKnown ? baseline.skills ?? {} : {};
  const allSkillKeys = [...new Set([...Object.keys(baseSkills), ...stagedSkills.keys()])];
  const skillNameCounts = new Map<string, number>();
  for (const key of allSkillKeys) {
    const name = key.slice(key.indexOf("/") + 1);
    skillNameCounts.set(name, (skillNameCounts.get(name) ?? 0) + 1);
  }
  for (const key of allSkillKeys) {
    const slash = key.indexOf("/");
    const owner = slash > 0 ? key.slice(0, slash) : "assistant:a1";
    const name = slash > 0 ? key.slice(slash + 1) : key;
    const stagedSkill = stagedSkills.get(key);
    const baseHash = baseSkills[key];
    const baseExists = Boolean(baseHash);
    const theirsHash = stagedSkill ? communityInstallSkillHash(stagedSkill.files) : undefined;
    const local = skillLocalState(runtime, record, owner, name);
    const change = classifyThreeWay({
      baseKnown: baselineKnown,
      baseExists,
      theirsExists: Boolean(stagedSkill),
      localExists: local.localExists,
      ...(local.localHash ? { localHash: local.localHash } : {}),
      ...(baseHash ? { baseHash } : {}),
      ...(theirsHash ? { theirsHash } : {}),
    });
    if (change === "unchanged" || change === "hiddenKeepMine") { summary.untouched += 1; continue; }
    const id = skillNameCounts.get(name) === 1 ? `skill:${name}` : `skill:${key}`;
    const decisions: CommunityUpgradeDecision[] = change === "removedByAuthor"
      ? ["keepMine"]
      : change === "added"
        ? ["takeTheirs", "skip"]
        : change === "conflict"
          ? ["keepMine", "takeTheirs"]
          : ["takeTheirs", "keepMine"];
    const defaultDecision: CommunityUpgradeDecision = change === "conflict" || change === "removedByAuthor" ? "keepMine" : "takeTheirs";
    const title = stagedSkill?.head.title?.trim() || name;
    pushItem({
      id,
      area: "skills",
      label: change === "removedByAuthor" ? `技能「${title}」（作者已移除，保留本地）` : change === "added" ? `新技能「${title}」（先放进隔离区停用）` : `技能「${title}」`,
      change,
      decisions,
      defaultDecision,
      preview: { title, ...(theirsHash ? { hash: theirsHash } : {}), ...(baseHash ? { oldHash: baseHash } : {}) },
    }, {
      kind: "skill",
      key,
      owner,
      name,
      ...(stagedSkill ? { stagedSkill } : {}),
      theirsHash: theirsHash ?? "",
      ...(baseHash ? { baseHash } : {}),
      baseExists,
      ...(local.localHash ? { localHash: local.localHash } : {}),
      localExists: local.localExists,
      localName: local.localName,
      ...(local.ledgerSkill ? { ledgerSkill: local.ledgerSkill } : {}),
    } as ItemMeta, metas, items, summary);
  }

  // 4) 记忆
  const stagedMemory = stagedMemoryEntries(staged);
  const baseMemory = baselineKnown ? baseline.memory ?? {} : {};
  const memoryCache = new Map<string, ReturnType<typeof parseMemoryText>>();
  const matchedBaseIds = new Set<string>();
  const matchedTheirs = new Set<string>();
  const baseByRefIndex = new Map<string, { id: string; hash: string }>();
  for (const [id, hash] of Object.entries(baseMemory)) {
    const match = /^assistant:(.+):(\d+):[0-9a-f]{12}$/.exec(id);
    if (match) baseByRefIndex.set(`${match[1]}:${match[2]}`, { id, hash });
  }
  for (const entry of stagedMemory) {
    const baseIdSame = Object.prototype.hasOwnProperty.call(baseMemory, entry.id);
    if (baseIdSame) {
      matchedBaseIds.add(entry.id);
      matchedTheirs.add(entry.id);
      const local = memoryLocalState(runtime.home, record, entry.id, baseMemory[entry.id], memoryCache);
      const change = classifyThreeWay({
        baseKnown: baselineKnown,
        baseExists: true,
        theirsExists: true,
        localExists: local.exists,
        ...(local.raw ? { localHash: sha256(local.raw) } : {}),
        baseHash: baseMemory[entry.id],
        theirsHash: entry.hash,
      });
      if (change === "unchanged" || change === "hiddenKeepMine") { summary.untouched += 1; continue; }
      // 同一个 id 而正文变了（极罕见）：按 updated 追加新条目
      pushItem({
        id: `memory:${entry.id}`,
        area: "memory",
        label: `记忆：${firstLine(entry.text, 28)}`,
        change: "updated",
        decisions: ["addBoth", "skip"],
        defaultDecision: "addBoth",
        preview: { title: firstLine(entry.text), chars: charCount(entry.text), hash: entry.hash, ...(baseMemory[entry.id] ? { oldHash: baseMemory[entry.id] } : {}) },
      }, {
        kind: "memory", ownerRef: entry.ownerRef, entryId: entry.id, raw: entry.raw, text: entry.text, hash: entry.hash,
        baseOldId: entry.id, baseExists: true,
      }, metas, items, summary);
      continue;
    }
    const sameSlot = baseByRefIndex.get(`${entry.ownerRef}:${entry.index}`);
    if (sameSlot) {
      matchedBaseIds.add(sameSlot.id);
      matchedTheirs.add(sameSlot.id);
      const local = memoryLocalState(runtime.home, record, sameSlot.id, sameSlot.hash, memoryCache);
      pushItem({
        id: `memory:${entry.id}`,
        area: "memory",
        label: `记忆：${firstLine(entry.text, 28)}`,
        change: "updated",
        decisions: ["addBoth", "skip"],
        defaultDecision: "addBoth",
        preview: { title: firstLine(entry.text), chars: charCount(entry.text), hash: entry.hash, oldHash: sameSlot.hash },
      }, {
        kind: "memory", ownerRef: entry.ownerRef, entryId: entry.id, raw: entry.raw, text: entry.text, hash: entry.hash,
        baseOldId: sameSlot.id, baseExists: true,
      }, metas, items, summary);
      void local;
      continue;
    }
    pushItem({
      id: `memory:${entry.id}`,
      area: "memory",
      label: `记忆：${firstLine(entry.text, 28)}`,
      change: "added",
      decisions: ["addBoth", "skip"],
      defaultDecision: "addBoth",
      preview: { title: firstLine(entry.text), chars: charCount(entry.text), hash: entry.hash },
    }, {
      kind: "memory", ownerRef: entry.ownerRef, entryId: entry.id, raw: entry.raw, text: entry.text, hash: entry.hash, baseExists: false,
    }, metas, items, summary);
  }
  for (const [baseId, baseHash] of Object.entries(baseMemory)) {
    if (matchedBaseIds.has(baseId)) continue;
    pushItem({
      id: `memory:${baseId}`,
      area: "memory",
      label: `记忆（作者已移除，保留本地）`,
      change: "removedByAuthor",
      decisions: ["keepMine"],
      defaultDecision: "keepMine",
      preview: { hash: baseHash },
    }, {
      kind: "memory", ownerRef: "", entryId: baseId, raw: "", text: "", hash: baseHash, baseOldId: baseId, baseExists: true, removed: true,
    }, metas, items, summary);
  }

  // 5) 知识库
  const stagedKnowledge = stagedKnowledgeEntries(staged);
  const baseKnowledge = baselineKnown ? baseline.knowledge ?? {} : {};
  const localKnowledgeIds = record.knowledge.entries.map((entry) => entry.entryId).filter((id): id is string => Boolean(id));
  const localKnowledge = await runtime.knowledge.exportEntriesByIds(localKnowledgeIds);
  const localKnowledgeById = new Map(localKnowledge.map((item) => [item.entry.id, item]));
  const matchedKnowledge = new Set<string>();
  const stagedPackIds = new Set<string>();
  for (const { entry, content } of stagedKnowledge) {
    stagedPackIds.add(entry.id);
    const mapping = record.knowledge.entries.find((item) => item.packId === entry.id);
    const localEntryId = mapping?.entryId;
    const localItem = localEntryId ? localKnowledgeById.get(localEntryId) : undefined;
    const localHash = localItem ? sha256(localItem.content) : undefined;
    const baseHash = baseKnowledge[entry.id];
    const baseExists = Boolean(baseHash);
    const theirsHash = entry.hash || sha256(content);
    const change = classifyThreeWay({
      baseKnown: baselineKnown,
      baseExists,
      theirsExists: true,
      localExists: Boolean(localItem),
      ...(localHash ? { localHash } : {}),
      ...(baseHash ? { baseHash } : {}),
      theirsHash,
    });
    if (change === "unchanged" || change === "hiddenKeepMine") { summary.untouched += 1; continue; }
    matchedKnowledge.add(entry.id);
    const decisions: CommunityUpgradeDecision[] = change === "conflict"
      ? ["keepMine", "takeTheirs"]
      : change === "added"
        ? ["takeTheirs", "skip"]
        : ["takeTheirs", "keepMine"];
    const defaultDecision: CommunityUpgradeDecision = change === "conflict" ? "keepMine" : "takeTheirs";
    pushItem({
      id: `knowledge:${entry.id}`,
      area: "knowledge",
      label: `知识文档「${entry.name}」`,
      change,
      decisions,
      defaultDecision,
      preview: { title: entry.name, chars: charCount(new TextDecoder().decode(content)), hash: theirsHash, ...(baseHash ? { oldHash: baseHash } : {}) },
    }, {
      kind: "knowledge", packId: entry.id, stagedEntry: entry, content, theirsHash,
      ...(baseHash ? { baseHash } : {}), baseExists,
      ...(localEntryId ? { localEntryId } : {}), ...(localHash ? { localHash } : {}), localExists: Boolean(localItem),
    }, metas, items, summary);
  }
  for (const mapping of record.knowledge.entries) {
    if (stagedPackIds.has(mapping.packId)) continue;
    const baseHash = baseKnowledge[mapping.packId];
    if (!baseHash) continue;
    pushItem({
      id: `knowledge:${mapping.packId}`,
      area: "knowledge",
      label: "知识文档（作者已移除，保留本地）",
      change: "removedByAuthor",
      decisions: ["keepMine"],
      defaultDecision: "keepMine",
      preview: { hash: baseHash },
    }, {
      kind: "knowledge", packId: mapping.packId, stagedEntry: { id: mapping.packId, name: mapping.packId, kind: "text", collection: "", hash: baseHash, size: 0 } as StagedKnowledgeEntry,
      content: new Uint8Array(), theirsHash: baseHash, baseHash, baseExists: true,
      ...(mapping.entryId ? { localEntryId: mapping.entryId } : {}), localExists: Boolean(mapping.entryId), removed: true,
    }, metas, items, summary);
  }

  // 6) 群成员与话题（只有群包有）
  if (record.kind === "group" && staged.group) {
    const targetRefs = new Set(record.target.assistants.map((assistant) => assistant.ref));
    for (const ref of staged.group.file.members) {
      if (targetRefs.has(ref)) continue;
      const source = staged.assistants.find((assistant) => assistant.ref === ref);
      if (!source) continue;
      pushItem({
        id: `member:${ref}`,
        area: "group",
        label: `新成员「${source.profile.name}」（新建助手、能力全关，加入群）`,
        change: "added",
        decisions: ["takeTheirs", "keepMine"],
        defaultDecision: "takeTheirs",
        preview: { title: source.profile.name },
      }, { kind: "member", ref, profile: source.profile, rules: source.rules, name: source.profile.name }, metas, items, summary);
    }
    const stagedRefs = new Set(staged.group.file.members);
    for (const assistant of record.target.assistants) {
      if (stagedRefs.has(assistant.ref)) continue;
      pushItem({
        id: `member:${assistant.ref}`,
        area: "group",
        label: `成员「${assistant.name}」（作者已移除，保留在群里）`,
        change: "removedByAuthor",
        decisions: ["keepMine"],
        defaultDecision: "keepMine",
      }, { kind: "member", ref: assistant.ref, profile: { name: assistant.name }, rules: [], name: assistant.name }, metas, items, summary);
    }
    const targetTopics = record.target.topics ?? [];
    const targetTopicRefs = new Set(targetTopics.map((topic) => topic.ref));
    for (const topic of staged.group.topics) {
      if (targetTopicRefs.has(topic.ref)) continue;
      pushItem({
        id: `topic:${topic.ref}`,
        area: "topics",
        label: `新话题「${topic.name}」（建空话题）`,
        change: "added",
        decisions: ["takeTheirs", "keepMine"],
        defaultDecision: "takeTheirs",
        preview: { title: topic.name },
      }, { kind: "topic", ref: topic.ref, topic }, metas, items, summary);
    }
    const stagedTopicRefs = new Set(staged.group.topics.map((topic) => topic.ref));
    for (const topic of targetTopics) {
      if (stagedTopicRefs.has(topic.ref)) continue;
      pushItem({
        id: `topic:${topic.ref}`,
        area: "topics",
        label: `话题「${topic.name}」（作者已移除，保留）`,
        change: "removedByAuthor",
        decisions: ["keepMine"],
        defaultDecision: "keepMine",
      }, { kind: "topic", ref: topic.ref, topic: { ref: topic.ref, name: topic.name } as HobpackTopicFile }, metas, items, summary);
    }
  }

  const snapshotEstimate = await estimateSnapshot(runtime, record);
  const planRevision = ++planSeq;
  const expiresAt = Date.now() + PLAN_TTL_MS;
  const blocked = blockedFor(runtime, record, entry.kind);
  const stored: StoredPlan = {
    communityId,
    from: record.installedVersion,
    to: entry.version,
    kind: record.kind,
    packageSha256: entry.sha256,
    planRevision,
    createdAt: Date.now(),
    expiresAt,
    importId: inspect.importId,
    items,
    metas,
    snapshot: snapshotEstimate,
    warnings,
    ...(blocked.length ? { blocked } : {}),
  };
  plans.set(communityId, stored);
  return {
    communityId,
    from: stored.from,
    to: stored.to,
    kind: stored.kind,
    packageSha256: stored.packageSha256,
    planRevision,
    expiresAt: new Date(expiresAt).toISOString(),
    items,
    summary,
    ...(blocked.length ? { blocked } : {}),
    snapshot: { willCreate: true, ...snapshotEstimate },
    warnings,
  };
}

// ---------- 应用升级 ----------

interface ApplyContext {
  runtime: HobRuntime;
  record: CommunityInstallRecord;
  plan: StoredPlan;
  staged: StagedImport;
  localIds: Map<string, string>;
  createdAssistantIds: string[];
  createdGroupIds: string[];
  createdQuarantineDirs: string[];
  createdKnowledgeEntryIds: string[];
  createdCollections: string[];
  createdRules: NonNullable<SnapshotCreatedByUpgrade["rules"]>;
  createdMemoryBlocks: NonNullable<SnapshotCreatedByUpgrade["memoryBlocks"]>;
  applied: CommunityUpgradeResult["applied"];
  newBaseline: CommunityInstallBaseline;
  newSkills: CommunityInstallSkillRecord[];
  newMemory: CommunityInstallRecord["memory"];
  newKnowledge: CommunityInstallRecord["knowledge"];
  newTarget: CommunityInstallRecord["target"];
}

function ensureAssistantInList(list: CommunityInstallSkillRecord[], skill: CommunityInstallSkillRecord): void {
  const at = list.findIndex((item) => item.owner === skill.owner && item.name === skill.name);
  if (at >= 0) list[at] = skill; else list.push(skill);
}

function uniqueAssistantName(runtime: HobRuntime, base: string): string {
  const taken = new Set(runtime.store.assistants().map((assistant) => assistant.name.trim().toLowerCase()));
  if (!taken.has(base.trim().toLowerCase())) return base.trim();
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${base}（${index}）`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${base}（${randomBytes(2).toString("hex")}）`;
}

function uniqueAssistantId(runtime: HobRuntime, name: string): string {
  const taken = new Set(runtime.store.assistants().map((assistant) => assistant.id));
  const base = assistantSlugBase(name).replace(/^-+|-+$/g, "");
  if (/^[a-z][a-z0-9-]{2,47}$/.test(base) && base !== "hob" && !taken.has(base)) return base;
  if (base.length >= 3 && base !== "hob" && !taken.has(base)) return `${base}-${randomBytes(2).toString("hex")}`;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const id = newId("a-", 6);
    if (!taken.has(id)) return id;
  }
  return newId("a-", 8);
}

function createMemberAssistant(ctx: ApplyContext, meta: Extract<ItemMeta, { kind: "member" }>): string {
  const { runtime, record } = ctx;
  const profile = meta.profile;
  const name = uniqueAssistantName(runtime, profile.name || meta.name);
  const id = uniqueAssistantId(runtime, name);
  const dir = assistantDir(runtime.home, id);
  mkdirSync(join(runtime.home, "assistants"), { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: false, mode: 0o700 });
  const now = new Date().toISOString();
  const takenSprites = runtime.store.assistants().map((assistant) => assistant.sprite);
  const sprite = typeof profile.sprite === "string" && parsePetDirect(profile.sprite) ? profile.sprite : distinctPetSprite(undefined, takenSprites);
  const persona = (profile.persona ?? profile.instructions ?? "").trim();
  const assistant: Assistant = {
    id,
    name,
    duty: clampDuty(profile.duty ?? "") || "专属助手",
    ...(profile.dutyLong ? { dutyLong: profile.dutyLong } : {}),
    ...(persona ? { persona } : {}),
    ...(profile.workingNotes ? { workingNotes: profile.workingNotes.slice(0, WORKING_NOTES_MAX_CHARS) } : {}),
    sprite,
    primary: false,
    pinned: false,
    hidden: false,
    notify: true,
    ...(profile.topics ? { topics: { enabledAt: now } } : {}),
    abilities: { exec: false, write: false, image: false },
    createdAt: now,
  };
  writeFileSync(join(dir, "profile.json"), JSON.stringify(assistant, null, 2));
  if (meta.rules.length) {
    runtime.store.saveRules(id, meta.rules.map((rule) => ({ id: newId("r-"), text: rule.text, changedAt: now })));
  }
  ctx.createdAssistantIds.push(id);
  ctx.localIds.set(meta.ref, id);
  record.target.assistants.push({ ref: meta.ref, id, name });
  ctx.newTarget.assistants.push({ ref: meta.ref, id, name });
  const group = record.target.group ? runtime.store.group(record.target.group.id) : undefined;
  if (group && !group.members.includes(id)) {
    runtime.store.saveGroup({ ...group, members: [...group.members, id] });
  }
  // 新成员的规则进 baseline.rules / ruleIds
  const savedRules = runtime.store.rules(id);
  meta.rules.forEach((rule, index) => {
    const key = stagedRuleKeyForRef(ctx.staged, meta.ref, rule.ref);
    ctx.newBaseline.rules = { ...(ctx.newBaseline.rules ?? {}), [key]: sha256(rule.text) };
    if (savedRules[index]) ctx.newBaseline.ruleIds = { ...(ctx.newBaseline.ruleIds ?? {}), [key]: savedRules[index].id };
  });
  return id;
}

function stagedRuleKeyForRef(staged: StagedImport, ref: string, ruleRef: string): string {
  return staged.assistants.length === 1 ? ruleRef : `assistant:${ref}/${ruleRef}`;
}

function memoryFileFor(ctx: ApplyContext, localAssistantId: string): string {
  const record = ctx.record;
  const existing = record.memory.entries?.find((entry) => entry.file.startsWith(`assistants/${localAssistantId}/imported-memory/`))?.file
    ?? (record.memory.file?.startsWith(`assistants/${localAssistantId}/imported-memory/`) ? record.memory.file : undefined);
  if (existing) return existing;
  const safe = ctx.plan.communityId.replace(/[^A-Za-z0-9._-]+/g, "_");
  return `assistants/${localAssistantId}/imported-memory/${safe}.md`;
}

function appendMemoryEntry(ctx: ApplyContext, ownerRef: string, entryId: string, raw: string, hash: string): { note?: string } {
  const { runtime, record } = ctx;
  const localId = ctx.localIds.get(ownerRef) ?? localAssistantIdForRef(record, ownerRef);
  if (!localId) return { note: "对应的成员没有创建，跳过" };
  const file = memoryFileFor(ctx, localId);
  const abs = join(runtime.home, ...file.split("/"));
  let existingBlocks = [] as ReturnType<typeof parseMemoryText>;
  if (existsSync(abs)) {
    try { existingBlocks = parseMemoryText(readFileSync(abs, "utf8")); } catch { existingBlocks = []; }
  }
  let index = existingBlocks.findIndex((block) => sha256(block.raw) === hash);
  if (index < 0) {
    index = existingBlocks.length;
    const current = existsSync(abs) ? readFileSync(abs, "utf8") : "";
    const next = `${current.trimEnd()}${current.trim() ? "\n\n" : ""}${raw}\n`;
    mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
    writeFileSync(abs, next, { mode: 0o600 });
    ctx.createdMemoryBlocks.push({ file, sha256: hash });
  }
  const entries = [...(record.memory.entries ?? [])];
  if (!entries.some((entry) => entry.id === entryId)) entries.push({ id: entryId, file, index });
  record.memory.entries = entries;
  record.memory.file = record.memory.file ?? file;
  record.memory.entryCount = entries.length;
  ctx.newMemory = clone(record.memory);
  return {};
}

async function applyItem(ctx: ApplyContext, item: CommunityUpgradeItem, decision: CommunityUpgradeDecision, meta: ItemMeta): Promise<string | undefined> {
  const { runtime, record } = ctx;
  const now = new Date().toISOString();
  if (decision === "skip" && meta.kind === "skill" && !meta.ledgerSkill && meta.stagedSkill) {
    // 新增技能选了跳过：和首次导入一致，账本里记一条 skipped（隔离区没有文件）
    ensureAssistantInList(ctx.newSkills, {
      owner: meta.owner,
      name: meta.name,
      ...(ctx.localIds.get(meta.owner.replace(/^assistant:/, "")) ? { localOwnerId: ctx.localIds.get(meta.owner.replace(/^assistant:/, "")) } : {}),
      state: "skipped",
      quarantinePath: "",
      enabled: false,
      enabledAt: null,
      baselineSha256: meta.theirsHash,
      updatedAt: now,
      files: [],
      scripts: meta.stagedSkill.scripts.map((script) => ({ path: script.path, sha256: script.sha256, size: script.size })),
    });
    return undefined;
  }
  if (decision === "keepMine" || decision === "skip") return undefined;

  if (meta.kind === "profile") {
    const assistant = runtime.store.assistant(localProfileAssistant(runtime, record, ctx.staged).id ?? "");
    if (!assistant) throw new Error("本地助手不存在");
    const next: Assistant = { ...assistant };
    if (decision === "addBoth" && meta.field === "workingNotes") {
      const merged = `${meta.localText.trim()}${meta.localText.trim() && meta.theirs.trim() ? "\n\n" : ""}${meta.theirs.trim()}`;
      next.workingNotes = [...merged].slice(0, WORKING_NOTES_MAX_CHARS).join("");
    } else if (meta.field === "persona") {
      Object.assign(next, personaChange(meta.theirs));
    } else if (meta.field === "duty") {
      next.duty = clampDuty(meta.theirs) || "专属助手";
    } else if (meta.field === "dutyLong") {
      if (meta.theirs) next.dutyLong = meta.theirs; else delete next.dutyLong;
    } else if (meta.field === "workingNotes") {
      if (meta.theirs) next.workingNotes = meta.theirs.slice(0, WORKING_NOTES_MAX_CHARS); else delete next.workingNotes;
    }
    runtime.store.saveAssistant(next);
    return undefined;
  }

  if (meta.kind === "rule") {
    if (!meta.owner || !meta.theirsText) return "没有本地目标，跳过";
    const rules = ownerRules(runtime, meta.owner);
    const next = rules.map((rule) => ({ ...rule }));
    let target = meta.localRuleId ? next.find((rule) => rule.id === meta.localRuleId) : undefined;
    if (!target && meta.baseHash) target = next.find((rule) => sha256(rule.text) === meta.baseHash);
    if (target) {
      target.text = meta.theirsText;
      target.changedAt = now;
    } else {
      const ruleId = newId("r-");
      next.push({ id: ruleId, text: meta.theirsText, changedAt: now });
      ctx.createdRules.push({ owner: meta.owner.type, ownerId: meta.owner.id, ruleId });
    }
    saveOwnerRules(runtime, meta.owner, next);
    return undefined;
  }

  if (meta.kind === "skill") {
    if (!meta.stagedSkill) return "新包里没有这个技能，跳过";
    const ownerRef = meta.owner.startsWith("assistant:") ? meta.owner.slice("assistant:".length) : undefined;
    const localId = meta.owner === "group" ? record.target.group?.id : (ctx.localIds.get(ownerRef ?? "") ?? localAssistantIdForRef(record, ownerRef ?? ""));
    if (!localId) return "对应的助手/群不存在，跳过";
    const stagedSkill = meta.stagedSkill;
    const ownerPath = meta.owner === "group" ? "group" : `assistants/${ownerRef}`;
    const stagedFiles = stagedSkill.files.map((file) => ({
      ...file,
      data: readFileSync(join(ctx.staged.dir, ...`${ownerPath}/skills/${stagedSkill.name}/${file.path}`.split("/"))),
    }));
    const existing = meta.ledgerSkill;
    const isActive = existing?.state === "active";
    const wasEnabled = Boolean(existing?.enabled);
    const localName = existing?.localName ?? meta.name;
    const quarantineRel = existing?.quarantinePath || quarantinePathFor(ctx.staged.id, meta.owner, meta.name);
    const quarantineAbs = quarantineDirOf(runtime.home, quarantineRel);
    if (!existing?.quarantinePath) ctx.createdQuarantineDirs.push(quarantineAbs);
    // 更新隔离区那份（留着当证据 / 以后启用用）
    rmSync(quarantineAbs, { recursive: true, force: true });
    mkdirSync(quarantineAbs, { recursive: true, mode: 0o700 });
    for (const file of stagedFiles) {
      const dest = join(quarantineAbs, ...file.path.split("/"));
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, file.data, { mode: 0o600 });
    }
    const metaBody = {
      owner: meta.owner,
      ownerId: localId,
      name: meta.name,
      title: stagedSkill.head.title,
      description: stagedSkill.head.description,
      files: stagedSkill.files.map((file) => ({ path: file.path, size: file.size, sha256: file.sha256 })),
      scripts: stagedSkill.scripts,
      enabled: wasEnabled,
      activationPending: !isActive,
      importId: ctx.staged.id,
      packageSha256: ctx.plan.packageSha256,
      importedAt: now,
    };
    writeFileSync(join(quarantineAbs, "pack-meta.json"), JSON.stringify(metaBody, null, 2), { mode: 0o600 });

    if (isActive) {
      const activeDir = meta.owner === "group"
        ? join(groupSkillsDir(runtime.home, localId), localName)
        : join(assistantSkillsDir(runtime.home, localId), localName);
      // 覆盖内容、保留启用状态（旧内容已在升级前快照里）
      rmSync(activeDir, { recursive: true, force: true });
      mkdirSync(activeDir, { recursive: true, mode: 0o700 });
      for (const file of stagedFiles) {
        const dest = join(activeDir, ...file.path.split("/"));
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        writeFileSync(dest, file.data, { mode: 0o600 });
      }
      const skillsRoot = dirname(activeDir);
      const index = skillIndex(skillsRoot);
      const previous = index[localName];
      index[localName] = {
        title: stagedSkill.head.title ?? previous?.title ?? localName,
        version: previous?.version ?? 1,
        createdAt: previous?.createdAt ?? now,
        updatedAt: now,
        uses: previous?.uses ?? 0,
        enabled: true,
      };
      saveAssistantSkillsIndex(skillsRoot, index);
    }

    const state = isActive ? "active" : "quarantined";
    const recordSkill: CommunityInstallSkillRecord = {
      owner: meta.owner,
      name: meta.name,
      localOwnerId: localId,
      ...(existing?.localName ? { localName: existing.localName } : {}),
      state,
      quarantinePath: quarantineRel,
      enabled: isActive ? wasEnabled : false,
      enabledAt: isActive && wasEnabled ? (existing?.enabledAt ?? now) : null,
      baselineSha256: meta.theirsHash,
      updatedAt: now,
      files: stagedSkill.files.map((file) => ({ path: file.path, size: file.size, sha256: file.sha256 })),
      scripts: stagedSkill.scripts.map((script) => ({ path: script.path, sha256: script.sha256, size: script.size })),
    };
    ensureAssistantInList(ctx.newSkills, recordSkill);
    return undefined;
  }

  if (meta.kind === "memory") {
    if (meta.removed || !meta.raw) return undefined;
    return appendMemoryEntry(ctx, meta.ownerRef, meta.entryId, meta.raw, meta.hash).note;
  }

  if (meta.kind === "knowledge") {
    if (meta.removed) return undefined;
    const localAssistantId = ctx.localIds.get(ctx.staged.assistants[0]?.ref ?? "") ?? record.target.assistants[0]?.id;
    if (!localAssistantId) return "找不到本地助手，跳过";
    const entry = meta.stagedEntry;
    const result = await runtime.knowledge.applyPackEntries({
      assistantId: localAssistantId,
      collections: ctx.staged.knowledge?.collections ?? [],
      entries: [{
        id: entry.id,
        name: entry.name,
        ...(entry.description ? { description: entry.description } : {}),
        kind: entry.kind,
        collection: entry.collection,
        ...(entry.tags?.length ? { tags: entry.tags } : {}),
        ...(entry.sourceRef ? { sourceRef: entry.sourceRef } : {}),
        hash: entry.hash,
        size: entry.size,
        content: meta.content,
        ...(meta.localEntryId ? { localEntryId: meta.localEntryId } : {}),
        replace: Boolean(meta.localEntryId),
      }],
    });
    const localId = result.entryIds[entry.id];
    if (localId) {
      const entries = ctx.newKnowledge.entries.filter((item) => item.packId !== entry.id);
      entries.push({ packId: entry.id, entryId: localId, baselineSha256: meta.theirsHash });
      ctx.newKnowledge.entries = entries;
      for (const created of result.createdEntryIds) if (!ctx.createdKnowledgeEntryIds.includes(created)) ctx.createdKnowledgeEntryIds.push(created);
      for (const created of result.createdCollections) if (!ctx.createdCollections.includes(created)) ctx.createdCollections.push(created);
    }
    return undefined;
  }

  if (meta.kind === "member") {
    if (meta.removed) return undefined;
    createMemberAssistant(ctx, meta);
    return undefined;
  }

  if (meta.kind === "topic") {
    if (meta.removed) return undefined;
    const group = record.target.group ? runtime.store.group(record.target.group.id) : undefined;
    if (!group) return "群不存在，跳过";
    const topicId = newId("g-");
    const topic = meta.topic;
    const overrides: Group["overrides"] = {};
    if (topic.overrides?.replyMode) overrides.replyMode = topic.overrides.replyMode;
    const groupTopic: Group = {
      id: topicId,
      name: topic.name,
      purpose: group.purpose,
      ownerId: group.ownerId,
      members: group.members,
      ...(Object.keys(overrides).length ? { overrides } : {}),
      createdAt: now,
      parentId: group.id,
      createdBy: "user",
    };
    mkdirSync(groupDir(runtime.home, topicId), { recursive: false, mode: 0o700 });
    runtime.store.saveGroup(groupTopic);
    ctx.createdGroupIds.push(topicId);
    ctx.newTarget.topics = [...(ctx.newTarget.topics ?? []), { ref: topic.ref, id: topicId, name: topic.name }];
    return undefined;
  }
  return undefined;
}

function computeNewBaseline(ctx: ApplyContext, meta: Map<string, ItemMeta>): CommunityInstallBaseline {
  const { staged } = ctx;
  const baseline: CommunityInstallBaseline = { hashVersion: 1 };
  const { profile } = stagedProfileOf(staged);
  const persona = (profile.persona ?? profile.instructions ?? "").trim();
  if (persona) baseline.persona = { sha256: sha256(persona), chars: charCount(persona) };
  const duty = clampDuty(profile.duty ?? "") || "专属助手";
  baseline.duty = { sha256: sha256(duty) };
  const dutyLong = (profile.dutyLong ?? "").trim();
  if (dutyLong) baseline.dutyLong = { sha256: sha256(dutyLong) };
  const workingNotes = (profile.workingNotes ?? "").trim();
  if (workingNotes) baseline.workingNotes = { sha256: sha256(workingNotes) };
  baseline.abilities = clone(ctx.record.baseline.abilities ?? { exec: false, write: false, image: false });

  const rules: Record<string, string> = {};
  const ruleIds: Record<string, string> = {};
  for (const [key, value] of stagedRuleMap(staged)) {
    rules[key] = sha256(value.text);
    const saved = ctx.newBaseline.ruleIds?.[key];
    if (saved) ruleIds[key] = saved;
    // 没在 newBaseline.ruleIds 里的（没新建成员）稍后按本地规则反查
    if (!saved) {
      const { owner } = ruleOwnerFor(key, ctx.record, staged);
      if (owner) {
        const list = ownerRules(ctx.runtime, owner);
        const found = meta.get(`rule:${key}`) as Extract<ItemMeta, { kind: "rule" }> | undefined;
        const local = (found?.localRuleId ? list.find((rule) => rule.id === found.localRuleId) : undefined) ?? list.find((rule) => sha256(rule.text) === sha256(value.text));
        if (local) ruleIds[key] = local.id;
      }
    }
  }
  if (Object.keys(rules).length) baseline.rules = rules;
  if (Object.keys(ruleIds).length) baseline.ruleIds = ruleIds;

  const skills: Record<string, string> = {};
  for (const skill of staged.skills) {
    const key = `${skill.owner}/${skill.name}`;
    const skillMeta = [...meta.entries()].find(([, value]) => value.kind === "skill" && value.key === key);
    if (skillMeta) {
      const applied = ctx.applied.find((entry) => entry.itemId === skillMeta[0]);
      if (applied?.decision === "skip") continue;
    }
    skills[key] = communityInstallSkillHash(skill.files);
  }
  if (Object.keys(skills).length) baseline.skills = skills;

  const memory: Record<string, string> = {};
  for (const entry of stagedMemoryEntries(staged)) memory[entry.id] = entry.hash;
  if (Object.keys(memory).length) baseline.memory = memory;

  const knowledge: Record<string, string> = {};
  for (const { entry } of stagedKnowledgeEntries(staged)) knowledge[entry.id] = entry.hash;
  if (Object.keys(knowledge).length) baseline.knowledge = knowledge;
  return baseline;
}

function initialWorkState(record: CommunityInstallRecord): Pick<ApplyContext, "newSkills" | "newMemory" | "newKnowledge" | "newTarget" | "newBaseline"> {
  return {
    newSkills: clone(record.skills),
    newMemory: clone(record.memory),
    newKnowledge: clone(record.knowledge),
    newTarget: clone(record.target),
    newBaseline: { hashVersion: 1 },
  };
}

/** 失败恢复后清理这次升级新建的东西。每一步单独兜底，返回清理失败的原因（不抛错）。 */
async function removeCreated(ctx: ApplyContext): Promise<string[]> {
  const errors: string[] = [];
  const removePath = (dir: string) => {
    try { rmSync(dir, { recursive: true, force: true }); }
    catch (error) { errors.push(`${dir}：${error instanceof Error ? error.message : String(error)}`); }
  };
  for (const id of ctx.createdAssistantIds) removePath(assistantDir(ctx.runtime.home, id));
  for (const id of ctx.createdGroupIds) removePath(groupDir(ctx.runtime.home, id));
  for (const dir of ctx.createdQuarantineDirs) removePath(dir);
  for (const id of ctx.createdKnowledgeEntryIds) {
    try { await ctx.runtime.knowledge.deleteEntry(id); } catch (error) { errors.push(`知识条目 ${id}：${error instanceof Error ? error.message : String(error)}`); }
  }
  for (const id of ctx.createdCollections) {
    try { await ctx.runtime.knowledge.deleteCollection(id); } catch (error) { errors.push(`知识库 ${id}：${error instanceof Error ? error.message : String(error)}`); }
  }
  return errors;
}

/** 汇总这次升级新建的项，写进快照，回滚时据此删除。 */
function createdByUpgradeOf(ctx: ApplyContext): SnapshotCreatedByUpgrade {
  return {
    ...(ctx.createdRules.length ? { rules: ctx.createdRules } : {}),
    ...(ctx.createdMemoryBlocks.length ? { memoryBlocks: ctx.createdMemoryBlocks } : {}),
    ...(ctx.createdKnowledgeEntryIds.length ? { knowledgeEntryIds: [...ctx.createdKnowledgeEntryIds] } : {}),
  };
}

export async function applyUpgrade(runtime: HobRuntime, communityId: string, request: CommunityUpgradeRequest): Promise<CommunityUpgradeResult> {
  const body = request as Partial<CommunityUpgradeRequest> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, "请求体必须是 JSON 对象。");
  if (typeof body.packageSha256 !== "string" || !/^[0-9a-f]{64}$/.test(body.packageSha256)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, "packageSha256 无效。");
  if (typeof body.planRevision !== "number" || !Number.isInteger(body.planRevision)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, "planRevision 无效。");
  if (body.snapshotAck !== true) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, "需要确认升级前会拍快照（snapshotAck: true）。");
  const decisionsInput = body.decisions && typeof body.decisions === "object" && !Array.isArray(body.decisions) ? body.decisions as Record<string, unknown> : {};
  const record = installRecord(runtime.home, communityId);
  if (!record) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, "没有这条安装记录。");
  if (record.upgrading && Date.parse(record.upgrading.expiresAt) > Date.now()) {
    throw new CommunityError(409, COMMUNITY_ERROR_CODES.busy, "这个包正在升级，等它完成再试。");
  }
  const plan = plans.get(communityId);
  if (!plan) throw new CommunityError(409, HOBPACK_ERROR_CODES.expired, "升级计划已过期或不存在，请重新生成计划。");
  if (plan.expiresAt <= Date.now()) {
    plans.delete(communityId);
    throw new CommunityError(410, HOBPACK_ERROR_CODES.expired, "升级计划已过期，请重新生成计划。");
  }
  if (plan.packageSha256 !== body.packageSha256) throw new CommunityError(422, HOBPACK_ERROR_CODES.hashMismatch, "新包哈希和计划不一致，请重新生成计划。");
  if (plan.planRevision !== body.planRevision) throw new CommunityError(409, HOBPACK_ERROR_CODES.planStale, "升级计划已经变过了，请刷新后再试。");
  if (plan.blocked?.length) throw blockedError(plan.blocked);
  const staged = plan.importId ? stagedImport(plan.importId) : undefined;
  if (!staged) throw new CommunityError(410, HOBPACK_ERROR_CODES.expired, "升级暂存已过期，请重新生成计划。");
  const blocked = blockedFor(runtime, record, staged.manifest.kind);
  if (blocked.length) throw blockedError(blocked);

  // 决策校验：只能选该项允许的；人格只有 keepMine / 显式 takeTheirs；removedByAuthor 只保留本地
  const decisions = new Map<string, CommunityUpgradeDecision>();
  for (const item of plan.items) {
    const raw = Object.prototype.hasOwnProperty.call(decisionsInput, item.id) ? decisionsInput[item.id] : undefined;
    const decision = raw === undefined ? item.defaultDecision : raw;
    if (typeof decision !== "string" || !item.decisions.includes(decision as CommunityUpgradeDecision)) {
      throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, `「${item.label}」的决策无效：${String(raw)}`, { itemId: item.id, allowed: item.decisions });
    }
    if (item.area === "persona" && decision !== "keepMine" && decision !== "takeTheirs") {
      throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, "人格只能保留本地或显式采用作者的。");
    }
    if (item.change === "removedByAuthor" && decision !== "keepMine") {
      throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, "作者移除的项永不删除本地内容。");
    }
    decisions.set(item.id, decision as CommunityUpgradeDecision);
  }

  let result: CommunityUpgradeResult | undefined;
  let events: { assistants: string[]; groupId?: string } = { assistants: [] };
  try {
    result = await withInstallsLock(runtime.home, async (file) => {
      const current = findInstall(file, communityId);
      if (!current) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, "没有这条安装记录。");
      if (current.upgrading && Date.parse(current.upgrading.expiresAt) > Date.now()) {
        throw new CommunityError(409, COMMUNITY_ERROR_CODES.busy, "这个包正在升级，等它完成再试。");
      }
      const now = new Date();
      current.upgrading = { at: now.toISOString(), expiresAt: new Date(now.getTime() + UPGRADING_TTL_MS).toISOString(), planRevision: plan.planRevision };
      persistInstalls(runtime.home, file);

      let snapshotResult: Awaited<ReturnType<typeof createSnapshot>>;
      try {
        snapshotResult = await createSnapshot(runtime, current, { reason: "upgrade", version: current.installedVersion });
      } catch (error) {
        delete current.upgrading;
        persistInstalls(runtime.home, file);
        throw error;
      }
      current.snapshots.push(snapshotResult.record);
      persistInstalls(runtime.home, file);

      const work = initialWorkState(current);
      const ctx: ApplyContext = {
        runtime,
        record: current,
        plan,
        staged,
        localIds: new Map(current.target.assistants.map((assistant) => [assistant.ref, assistant.id])),
        createdAssistantIds: [],
        createdGroupIds: [],
        createdQuarantineDirs: [],
        createdKnowledgeEntryIds: [],
        createdCollections: [],
        createdRules: [],
        createdMemoryBlocks: [],
        applied: [],
        newSkills: work.newSkills,
        newMemory: work.newMemory,
        newKnowledge: work.newKnowledge,
        newTarget: work.newTarget,
        newBaseline: work.newBaseline,
      };

      let failure: unknown;
      let failedItem: CommunityUpgradeItem | undefined;
      try {
        // 先把 baseline 的 rules 填上新成员规则，再按项应用
        const areaOrder: Record<CommunityUpgradeItem["area"], number> = {
          persona: 0, profile: 0, rules: 0, group: 1, topics: 2, skills: 3, memory: 4, knowledge: 5,
        };
        const orderedItems = [...plan.items].sort((a, b) => areaOrder[a.area] - areaOrder[b.area]);
        for (const item of orderedItems) {
          const decision = decisions.get(item.id)!;
          const meta = plan.metas.get(item.id);
          if (!meta) continue;
          try {
            const note = await applyItem(ctx, item, decision, meta);
            ctx.applied.push({ itemId: item.id, decision, ok: true, ...(note ? { note } : {}) });
          } catch (error) {
            failedItem = item;
            ctx.applied.push({ itemId: item.id, decision, ok: false, note: error instanceof Error ? error.message : String(error) });
            throw error;
          }
        }
        // 把这次升级新建的项写进快照：回滚时据此删除，不当成「本地新增」保留
        recordSnapshotCreated(runtime.home, snapshotResult.dir, createdByUpgradeOf(ctx));
        // 新 baseline 从新包内容算（规则 / 技能 / 记忆 / 知识 + 档案字段）
        const baseline = computeNewBaseline(ctx, plan.metas);
        // 技能：把新包里没在 items 里的（比如本地已删且作者没改）保留原有账本状态；新包里有的更新 baselineSha256
        const skills = clone(ctx.newSkills);
        for (const stagedSkill of staged.skills) {
          const key = `${stagedSkill.owner}/${stagedSkill.name}`;
          const existing = skills.find((skill) => skill.owner === stagedSkill.owner && skill.name === stagedSkill.name);
          if (existing) existing.baselineSha256 = communityInstallSkillHash(stagedSkill.files);
          else if (!ctx.applied.some((entry) => entry.decision === "skip" && plan.metas.get(entry.itemId)?.kind === "skill")) {
            // 新技能但 item 可能被判定为 unchanged/隐藏：按 quarantine 记一条（没有本地文件时）
            // 只在 staged 技能未出现在任何 item 里时才会走到这里（本地已有相同内容），保持原状
            void key;
          }
        }
        // 账本落新版本
        current.installedVersion = plan.to;
        current.installedSha256 = plan.packageSha256;
        current.baseline = baseline;
        current.skills = skills;
        current.memory = clone(ctx.newMemory);
        current.knowledge = clone(ctx.newKnowledge);
        current.target = clone(ctx.newTarget);
        // 知识库里新包有的 packId：更新账本映射 baselineSha256；被作者移除的保留原映射
        for (const { entry } of stagedKnowledgeEntries(staged)) {
          const existing = current.knowledge.entries.find((item) => item.packId === entry.id);
          if (existing) existing.baselineSha256 = entry.hash;
        }
        delete current.upgrading;
        current.updatedAt = new Date().toISOString();
        pruneSnapshotsInFile(runtime.home, file, [snapshotResult.record.id]);
        persistInstalls(runtime.home, file);
        events = { assistants: current.target.assistants.map((assistant) => assistant.id), ...(current.target.group ? { groupId: current.target.group.id } : {}) };
        return {
          communityId,
          from: plan.from,
          to: plan.to,
          applied: ctx.applied,
          snapshotId: snapshotResult.record.id,
          ok: true,
          snapshotPath: snapshotResult.dir,
        };
      } catch (error) {
        failure = error;
        // 自动恢复快照前，先把这次升级新建的项记进快照（部分项可能已经应用成功）
        try { recordSnapshotCreated(runtime.home, snapshotResult.dir, createdByUpgradeOf(ctx)); } catch { /* 记不进去也要继续恢复 */ }
        // 自动恢复快照：恢复失败就不删快照并给出路径
        let restoreOk = false;
        let restoreError: unknown;
        try {
          const manifest = verifySnapshot(runtime.home, snapshotResult.dir);
          await restoreSnapshot(runtime, current, snapshotResult.dir, manifest);
          restoreOk = true;
        } catch (restoreFailure) {
          restoreError = restoreFailure;
        }
        // 清理失败不能把整个响应变成 500：收集清理错误，照常释放 upgrading 并返回 ok:false
        const cleanupErrors = restoreOk ? await removeCreated(ctx) : [];
        // 账本本身还没写新版本：清掉 upgrading 标记即可（快照列表保留）
        delete current.upgrading;
        current.updatedAt = new Date().toISOString();
        try { persistInstalls(runtime.home, file); } catch { /* 落盘失败也要把结果带回去 */ }
        const original = failure instanceof CommunityError ? failure : new Error(failure instanceof Error ? failure.message : String(failure));
        const code = failure instanceof CommunityError ? failure.code : COMMUNITY_ERROR_CODES.failed;
        if (restoreOk) {
          const cleanupNote = cleanupErrors.length ? `；但清理这次升级新建的内容时出错（${cleanupErrors.join("；")}），可能还有残留，请检查或按快照路径手工清理` : "";
          return {
            communityId,
            from: plan.from,
            to: plan.to,
            applied: ctx.applied,
            snapshotId: snapshotResult.record.id,
            ok: false,
            error: { code, message: `升级失败，已用升级前的快照自动恢复：${original.message}${cleanupNote}` },
            snapshotPath: snapshotResult.dir,
          };
        }
        const pathMessage = snapshotAbsDir(runtime.home, snapshotResult.dir);
        return {
          communityId,
          from: plan.from,
          to: plan.to,
          applied: ctx.applied,
          snapshotId: snapshotResult.record.id,
          ok: false,
          error: {
            code: COMMUNITY_ERROR_CODES.snapshotUnavailable,
            message: `升级失败，自动恢复也失败了（${restoreError instanceof Error ? restoreError.message : String(restoreError)}）；升级前快照保留在 ${pathMessage}（相对数据目录：${snapshotResult.dir}），请手工恢复。原错误：${original.message}`,
          },
          snapshotPath: snapshotResult.dir,
        };
      }
    });
  } finally {
    plans.delete(communityId);
  }
  if (result?.ok) {
    for (const assistantId of events.assistants) {
      runtime.bus.emit({ type: "profile", assistantId });
      runtime.bus.emit({ type: "skills", assistantId });
    }
    if (events.groupId) runtime.groups.publish(events.groupId);
  }
  return result!;
}

// ---------- 回滚 ----------

export async function rollbackInstall(runtime: HobRuntime, communityId: string, request: CommunityRollbackRequest): Promise<CommunityRollbackResult> {
  const snapshotId = typeof request?.snapshotId === "string" ? request.snapshotId.trim() : "";
  if (!snapshotId) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, "要指定 snapshotId。");
  const record = installRecord(runtime.home, communityId);
  if (!record) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, "没有这条安装记录。");
  if (record.upgrading && Date.parse(record.upgrading.expiresAt) > Date.now()) {
    throw new CommunityError(409, COMMUNITY_ERROR_CODES.busy, "这个包正在升级，等它完成再试。");
  }
  const result = await withInstallsLock(runtime.home, async (file) => {
    const current = findInstall(file, communityId);
    if (!current) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, "没有这条安装记录。");
    if (current.upgrading && Date.parse(current.upgrading.expiresAt) > Date.now()) {
      throw new CommunityError(409, COMMUNITY_ERROR_CODES.busy, "这个包正在升级，等它完成再试。");
    }
    const snapshot = current.snapshots.find((item) => item.id === snapshotId);
    if (!snapshot) throw new CommunityError(404, COMMUNITY_ERROR_CODES.snapshotUnavailable, "找不到这张快照。");
    const manifest = verifySnapshot(runtime.home, snapshot.dir);
    const now = new Date();
    current.upgrading = { at: now.toISOString(), expiresAt: new Date(now.getTime() + UPGRADING_TTL_MS).toISOString() };
    persistInstalls(runtime.home, file);
    let undo;
    try {
      undo = await createSnapshot(runtime, current, { reason: "rollback", version: current.installedVersion });
    } catch (error) {
      delete current.upgrading;
      persistInstalls(runtime.home, file);
      throw error;
    }
    current.snapshots.push(undo.record);
    persistInstalls(runtime.home, file);
    try {
      const outcome = await restoreSnapshot(runtime, current, snapshot.dir, manifest);
      delete current.upgrading;
      current.updatedAt = new Date().toISOString();
      pruneSnapshotsInFile(runtime.home, file, [undo.record.id, snapshot.id]);
      persistInstalls(runtime.home, file);
      return {
        communityId,
        restoredSnapshot: snapshot.id,
        undoSnapshot: undo.record.id,
        restored: outcome.restored,
        skipped: outcome.skipped,
        removed: outcome.removed,
      };
    } catch (error) {
      // 回滚中途失败：尽量用刚才拍的 undo 快照回到回滚前，保证不留半成品
      try {
        const undoManifest = verifySnapshot(runtime.home, undo.dir);
        await restoreSnapshot(runtime, current, undo.dir, undoManifest);
      } catch { /* 回不去了也只能报错，undo 快照还在 */ }
      delete current.upgrading;
      current.updatedAt = new Date().toISOString();
      try { persistInstalls(runtime.home, file); } catch { /* ignore */ }
      throw error;
    }
  });
  for (const assistant of record.target.assistants) {
    runtime.bus.emit({ type: "profile", assistantId: assistant.id });
    runtime.bus.emit({ type: "skills", assistantId: assistant.id });
  }
  if (record.target.group) runtime.groups.publish(record.target.group.id);
  return result;
}
