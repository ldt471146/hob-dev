// 安装账本：system/community-installs.json（设计 §2.2）。
// 「从市场装了什么」的唯一事实来源：版本、包哈希、逐项基线哈希、本地目标、技能启用状态、快照列表。
// 读写全部集中在这里，其它模块只能通过本文件的函数改；原子写 + 文件锁，单文件上限 1 MiB / 200 条。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  COMMUNITY_ERROR_CODES,
  communitySkillHashInput,
  type CommunityInstallSkillState,
  type CommunityInstallSkillView,
  type CommunityInstallTargetState,
  type CommunityInstallView,
  type CommunityImportLocalResult,
  type CommunityKind,
  type CommunityLocalInstallRecordV1,
} from "../../shared/community.ts";
import { archiveGroupsDir, communityInstallsFile, communityInstallsLockFile } from "./config.ts";
import { CommunityError } from "./community-errors.ts";
import { validateMemoryText } from "./community-memory.ts";
import { mergeImportedLongTermMemory } from "./local-memory.ts";
import type { HobRuntime } from "./runtime.ts";

/** 单文件上限：正常用户远远用不到，超了说明账本被塞了别的东西。 */
export const COMMUNITY_INSTALLS_MAX_BYTES = 1024 * 1024;
/** 一个账本最多记多少条安装。 */
export const COMMUNITY_INSTALLS_MAX = 200;
/** 写锁最多等多久（设计 §2.2）。 */
const LOCK_WAIT_MS = 5_000;
/** 锁文件超过这个时间没被释放就当是上次进程崩了留下的。 */
const LOCK_STALE_MS = 30_000;

export interface CommunityInstallSkillFile {
  path: string;
  size: number;
  sha256: string;
}

export interface CommunityInstallSkillRecord {
  /** 包内归属：`assistant:a1` 或 `group`。 */
  owner: string;
  /** 包里的技能名。 */
  name: string;
  /** 落地后属于哪个本地助手 / 群（群包是群 id）。 */
  localOwnerId?: string;
  /** 启用后本地用的名字（同名冲突时用户改名）；没启用时等于 name。 */
  localName?: string;
  state: CommunityInstallSkillState;
  /** 隔离区目录（HOB_HOME 相对路径）；删技能时删的就是它。 */
  quarantinePath: string;
  enabled: boolean;
  enabledAt: string | null;
  /** 安装时的内容哈希（升级判定用，口径见 communitySkillHashInput）。 */
  baselineSha256: string;
  updatedAt: string;
  files: CommunityInstallSkillFile[];
  /** 包内脚本：启用时每个都要给 retainDisabled / skip 决定。 */
  scripts: { path: string; sha256: string; size: number }[];
}

export interface CommunityInstallBaseline {
  /** 1 = 当前口径；"unknown" = 从 localStorage 迁移来的老记录（第一次升级全部按冲突处理，R17）。 */
  hashVersion: 1 | "unknown";
  persona?: { sha256: string; chars: number };
  duty?: { sha256: string };
  dutyLong?: { sha256: string };
  workingNotes?: { sha256: string };
  /** 布尔量直接比对，不算哈希。 */
  abilities?: { exec: boolean; write: boolean; image: boolean };
  /** 规则：包内 ref（单个助手）或 `owner/ref`（群包多成员）→ 文本哈希。 */
  rules?: Record<string, string>;
  /** `owner/name` → 技能内容哈希。 */
  skills?: Record<string, string>;
  /** 记忆条目 id（本地生成）→ 文本哈希。 */
  memory?: Record<string, string>;
  /** 规则键（包内 ref 或 owner/ref）→ 本地规则 id（升级时定位「我的那份」用）。 */
  ruleIds?: Record<string, string>;
  /** 包内知识库条目 id → 内容哈希。 */
  knowledge?: Record<string, string>;
}

export interface CommunityInstallSnapshotRecord {
  id: string;
  at: string;
  version: string;
  reason: "install" | "upgrade" | "rollback" | "manual";
  dir: string;
  bytes: number;
  truncated: boolean;
  items: { assistants: number; skills: number; memory: number; knowledge: number };
}

export interface CommunityInstallRecord {
  communityId: string;
  kind: CommunityKind;
  name: string;
  sourceName?: string;
  installedVersion: string;
  installedSha256: string;
  installedAt: string;
  updatedAt: string;
  target: {
    assistants: { ref: string; id: string; name: string }[];
    group?: { id: string; name: string };
    topics?: { ref: string; id: string; name: string }[];
  };
  skills: CommunityInstallSkillRecord[];
  memory: {
    file?: string;
    entryCount: number;
    mergedCount: number;
    /** 每条导入记忆落在哪个文件的第几块（只存位置，不存内容）。 */
    entries?: { id: string; file: string; index: number }[];
    mergedIds?: string[];
  };
  knowledge: { createdCollections: string[]; entries: { packId: string; entryId?: string; baselineSha256: string }[] };
  baseline: CommunityInstallBaseline;
  snapshots: CommunityInstallSnapshotRecord[];
  /** 导入时那次暂存 / 导入记录 id（排查用）。 */
  importId?: string;
  /** 正在升级的标记（R8）：文件锁之外的第二道保险，进程崩了按 expiresAt 过期。 */
  upgrading?: { at: string; expiresAt: string; planRevision?: number };
}

export interface CommunityInstallsFile {
  version: 1;
  updatedAt: string;
  installs: CommunityInstallRecord[];
}

function emptyFile(): CommunityInstallsFile {
  return { version: 1, updatedAt: new Date().toISOString(), installs: [] };
}

const sha256Text = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** 技能内容哈希（口径在 shared/community.ts 的纯函数里）。 */
export function communityInstallSkillHash(files: { path: string; sha256: string }[]): string {
  return createHash("sha256").update(communitySkillHashInput(files), "utf8").digest("hex");
}

export function communityInstallTextHash(text: string): string {
  return sha256Text(text);
}

/** 读账本；文件不存在当空账本，内容坏了直接报错（不静默覆盖用户数据）。 */
export function readInstalls(home: string): CommunityInstallsFile {
  const path = communityInstallsFile(home);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyFile();
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new CommunityError(500, COMMUNITY_ERROR_CODES.failed, `安装账本读不出来（${path}）：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CommunityError(500, COMMUNITY_ERROR_CODES.failed, `安装账本格式不对（${path}）`);
  }
  const root = parsed as Partial<CommunityInstallsFile>;
  const installs = Array.isArray(root.installs) ? root.installs.filter((item): item is CommunityInstallRecord => Boolean(item) && typeof item === "object" && typeof (item as CommunityInstallRecord).communityId === "string") : [];
  return { version: 1, updatedAt: typeof root.updatedAt === "string" ? root.updatedAt : new Date().toISOString(), installs };
}

/** 原子写：临时文件 + rename；超过上限或条数就拒绝（设计 §2.2 约束）。 */
export function writeFile(home: string, file: CommunityInstallsFile): void {
  if (file.installs.length > COMMUNITY_INSTALLS_MAX) {
    throw new CommunityError(409, COMMUNITY_ERROR_CODES.tooLarge, `安装记录超过 ${COMMUNITY_INSTALLS_MAX} 条，先清理一些再装。`);
  }
  const next: CommunityInstallsFile = { version: 1, updatedAt: new Date().toISOString(), installs: file.installs };
  const body = `${JSON.stringify(next, null, 2)}\n`;
  if (Buffer.byteLength(body, "utf8") > COMMUNITY_INSTALLS_MAX_BYTES) {
    throw new CommunityError(409, COMMUNITY_ERROR_CODES.tooLarge, "安装账本超过 1 MiB，先清理一些记录再装。");
  }
  const path = communityInstallsFile(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temp, body, { mode: 0o600 });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** 在已持锁的事务里立刻落盘（升级要在写 upgrading 标记 / 快照后中途落盘）。 */
export function persistInstalls(home: string, file: CommunityInstallsFile): void {
  writeFile(home, file);
}

/** 进程内正在写账本的标记：同一个进程里先串行，跨进程再靠锁文件。 */
const held = new Set<string>();

function tryLock(home: string): boolean {
  const path = communityInstallsLockFile(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    closeSync(openSync(path, "wx", 0o600));
    writeFileSync(path, `${process.pid} ${new Date().toISOString()}\n`, { mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // 上次进程崩了留下的锁：超时就当过期
    try {
      if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) {
        rmSync(path, { force: true });
        closeSync(openSync(path, "wx", 0o600));
        writeFileSync(path, `${process.pid} ${new Date().toISOString()}\n`, { mode: 0o600 });
        return true;
      }
    } catch { /* 别人刚删掉 / 刚建好：下一轮再看 */ }
    return false;
  }
}

function unlock(home: string): void {
  rmSync(communityInstallsLockFile(home), { force: true });
}

function busy(): CommunityError {
  return new CommunityError(409, COMMUNITY_ERROR_CODES.busy, "另一个安装操作正在进行，等几秒再试。");
}

/**
 * 同步读改写：导入事务里用（commitImport 是同步段，不能在里面 await）。
 * 拿不到锁立刻报 COMMUNITY_BUSY，不在这里等。
 */
export function mutateInstalls<T>(home: string, mutate: (file: CommunityInstallsFile) => T): T {
  const key = communityInstallsFile(home);
  if (held.has(key) || !tryLock(home)) throw busy();
  held.add(key);
  try {
    const file = readInstalls(home);
    const result = mutate(file);
    writeFile(home, file);
    return result;
  } finally {
    held.delete(key);
    unlock(home);
  }
}

/** 异步读改写：路由里用（可以在里面 await 归档等动作）；最多等 5 秒。 */
export async function withInstallsLock<T>(home: string, work: (file: CommunityInstallsFile) => Promise<T> | T): Promise<T> {
  const key = communityInstallsFile(home);
  const started = Date.now();
  while (held.has(key)) {
    if (Date.now() - started > LOCK_WAIT_MS) throw busy();
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  while (!tryLock(home)) {
    if (Date.now() - started > LOCK_WAIT_MS) throw busy();
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  held.add(key);
  try {
    const file = readInstalls(home);
    const result = await work(file);
    writeFile(home, file);
    return result;
  } finally {
    held.delete(key);
    unlock(home);
  }
}

export function findInstall(file: CommunityInstallsFile, communityId: string): CommunityInstallRecord | undefined {
  return file.installs.find((item) => item.communityId === communityId);
}

export function installRecord(home: string, communityId: string): CommunityInstallRecord | undefined {
  return findInstall(readInstalls(home), communityId);
}

/** 首次写入（安装）：同一个 id 只留一条，新的覆盖旧的（同 id 不能两种类型并存）。 */
export function upsertInstall(home: string, record: CommunityInstallRecord): void {
  mutateInstalls(home, (file) => {
    const existing = findInstall(file, record.communityId);
    if (existing && existing.kind !== record.kind) {
      throw new CommunityError(409, COMMUNITY_ERROR_CODES.kindChanged, "这个包的类型变了（助手 ↔ 群），同一个 id 不能并存两种记录。");
    }
    file.installs = [...file.installs.filter((item) => item.communityId !== record.communityId), record];
  });
}

/** 改一条记录：找不到就报 COMMUNITY_NOT_FOUND。 */
export function updateInstall<T>(home: string, communityId: string, mutate: (record: CommunityInstallRecord) => T): T {
  return mutateInstalls(home, (file) => {
    const record = findInstall(file, communityId);
    if (!record) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, "没有这条安装记录。");
    const result = mutate(record);
    record.updatedAt = new Date().toISOString();
    return result;
  });
}

/** 只删记录，不动本地对象（设计 §3.1 DELETE）。 */
export function removeInstall(home: string, communityId: string): void {
  mutateInstalls(home, (file) => {
    const before = file.installs.length;
    file.installs = file.installs.filter((item) => item.communityId !== communityId);
    if (file.installs.length === before) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, "没有这条安装记录。");
  });
}

/**
 * localStorage 旧记录迁移（R17）：只写目标 id 和版本，baseline 标 unknown。
 * 账本里已经有的 id 一律跳过（账本是事实来源，迁移不能覆盖它）。
 */
export function importLocalInstalls(home: string, records: CommunityLocalInstallRecordV1[]): CommunityImportLocalResult {
  return mutateInstalls(home, (file) => {
    let imported = 0;
    let skipped = 0;
    const now = new Date().toISOString();
    for (const raw of records.slice(0, COMMUNITY_INSTALLS_MAX)) {
      const id = typeof raw?.id === "string" ? raw.id.trim() : "";
      if (!id) { skipped += 1; continue; }
      if (findInstall(file, id)) { skipped += 1; continue; }
      const assistants = Array.isArray(raw.assistants)
        ? raw.assistants.flatMap((item) => (item && typeof item.id === "string" ? [{ ref: typeof item.ref === "string" ? item.ref : item.id, id: item.id, name: typeof item.name === "string" ? item.name : item.id }] : []))
        : [];
      const group = raw.group && typeof raw.group.id === "string" ? { id: raw.group.id, name: typeof raw.group.name === "string" ? raw.group.name : raw.group.id } : undefined;
      if (!assistants.length && !group) { skipped += 1; continue; }
      const skills: CommunityInstallSkillRecord[] = Array.isArray(raw.skills)
        ? raw.skills.flatMap((item) => (item && typeof item.owner === "string" && typeof item.name === "string"
          ? [{
              owner: item.owner,
              name: item.name,
              state: "quarantined" as const,
              quarantinePath: "",
              enabled: false,
              enabledAt: null,
              baselineSha256: "",
              updatedAt: now,
              files: [],
              scripts: [],
            }]
          : []))
        : [];
      file.installs.push({
        communityId: id,
        kind: raw.kind === "group" ? "group" : "assistant",
        name: typeof raw.name === "string" && raw.name ? raw.name : id,
        ...(typeof raw.sourceName === "string" && raw.sourceName ? { sourceName: raw.sourceName } : {}),
        installedVersion: typeof raw.version === "string" ? raw.version : "",
        installedSha256: "",
        installedAt: typeof raw.importedAt === "string" ? raw.importedAt : now,
        updatedAt: now,
        target: { assistants, ...(group ? { group } : {}) },
        skills,
        memory: { entryCount: 0, mergedCount: 0 },
        knowledge: { createdCollections: [], entries: [] },
        baseline: { hashVersion: "unknown" },
        snapshots: [],
      });
      imported += 1;
    }
    return { imported, skipped };
  });
}

/** 归档目录里找群的名字（群的归档目录叫 <gid>-<时间>，id 在 group.json 里）。 */
export function archivedGroupName(home: string, id: string): string | undefined {
  const root = archiveGroupsDir(home);
  if (!existsSync(root)) return undefined;
  for (const folder of readdirSync(root)) {
    try {
      const data = JSON.parse(readFileSync(join(root, folder, "group.json"), "utf8")) as { id?: unknown; name?: unknown };
      if (data.id === id && typeof data.name === "string" && data.name.trim()) return data.name;
    } catch { /* 坏目录跳过，不影响别的 */ }
  }
  return undefined;
}

/** 本地助手现在的状态：在就区分改没改名，不在就看归档目录，再不在就是没了。 */
export function assistantTargetState(runtime: HobRuntime, id: string, recordedName: string): { name: string; state: CommunityInstallTargetState } {
  const current = runtime.store.assistant(id);
  if (current) return { name: current.name, state: current.name === recordedName ? "ok" : "renamed" };
  const archived = runtime.store.archivedAssistantName(id);
  if (archived) return { name: archived, state: "archived" };
  return { name: recordedName, state: "missing" };
}

export function groupTargetState(runtime: HobRuntime, id: string, recordedName: string): { name: string; state: CommunityInstallTargetState } {
  const current = runtime.store.group(id);
  if (current) return { name: current.name, state: current.name === recordedName ? "ok" : "renamed" };
  const archived = archivedGroupName(runtime.home, id);
  if (archived) return { name: archived, state: "archived" };
  return { name: recordedName, state: "missing" };
}

/** 隔离区里那份技能的 pack-meta.json（导入时写的：文件哈希、脚本、归属）。 */
export interface QuarantinePackMeta {
  owner?: string;
  ownerId?: string;
  name?: string;
  title?: string;
  description?: string;
  files?: { path: string; size: number; sha256: string }[];
  scripts?: { path: string; size: number; sha256: string }[];
  enabled?: boolean;
  importId?: string;
  packageSha256?: string;
  importedAt?: string;
}

export function quarantineDirOf(home: string, quarantinePath: string): string {
  return join(home, ...quarantinePath.split("/"));
}

export function readQuarantineMeta(home: string, quarantinePath: string): QuarantinePackMeta | null {
  if (!quarantinePath) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(quarantineDirOf(home, quarantinePath), "pack-meta.json"), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as QuarantinePackMeta) : null;
  } catch {
    return null;
  }
}

function skillView(record: CommunityInstallSkillRecord): CommunityInstallSkillView {
  return {
    owner: record.owner,
    name: record.name,
    state: record.state,
    ...(record.localName && record.localName !== record.name ? { localName: record.localName } : {}),
    enabled: record.enabled,
    ...(record.enabledAt ? { enabledAt: record.enabledAt } : {}),
    scripts: record.scripts.map((script) => ({ path: script.path, sha256: script.sha256, size: script.size })),
  };
}

/**
 * GET /api/community/installs 的视图：本地对象状态按磁盘实际查（§3.1 的 ok/renamed/archived/missing）。
 * 最新版本不在这里查（N 次网络请求会把列表拖慢），前端按详情页查，和现在一样。
 */
export function installsView(runtime: HobRuntime): CommunityInstallView[] {
  const file = readInstalls(runtime.home);
  return file.installs.map((record) => ({
    communityId: record.communityId,
    kind: record.kind,
    name: record.name,
    installedVersion: record.installedVersion,
    installedSha256: record.installedSha256,
    installedAt: record.installedAt,
    updatedAt: record.updatedAt,
    ...(record.sourceName ? { sourceName: record.sourceName } : {}),
    target: {
      assistants: record.target.assistants.map((assistant) => {
        const state = assistantTargetState(runtime, assistant.id, assistant.name);
        return { ref: assistant.ref, id: assistant.id, name: state.name, state: state.state };
      }),
      ...(record.target.group ? (() => {
        const state = groupTargetState(runtime, record.target.group!.id, record.target.group!.name);
        return { group: { id: record.target.group!.id, name: state.name, state: state.state } };
      })() : {}),
    },
    skills: record.skills.map(skillView),
    memory: {
      count: record.memory.entryCount,
      merged: record.memory.mergedCount,
      ...(record.memory.entries?.length ? { entries: memoryEntriesView(runtime, record) } : {}),
    },
    knowledge: { entries: record.knowledge.entries.length, collections: record.knowledge.createdCollections.length },
    snapshots: record.snapshots.map((snapshot) => ({ id: snapshot.id, at: snapshot.at, version: snapshot.version, bytes: snapshot.bytes, truncated: snapshot.truncated, reason: snapshot.reason })),
    ...(record.baseline.hashVersion === "unknown" ? { baselineUnknown: true } : {}),
  }));
}

/**
 * 把一条导入记忆并进全局记忆（§3.1 POST /api/community/installs/:id/memory/:entryId/merge）。
 * 用户逐条选，不自动并（§0.3-4：不让陌生人往全局 MEMORY.md 里写内容）。
 */
export function mergeInstallMemory(runtime: HobRuntime, communityId: string, entryId: string): { merged: boolean } {
  const record = installRecord(runtime.home, communityId);
  if (!record) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, "没有这条安装记录。");
  const entry = record.memory.entries?.find((item) => item.id === entryId);
  if (!entry) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, "这次安装里没有这条记忆。");
  if (record.memory.mergedIds?.includes(entryId)) return { merged: true };
  let text: string | undefined;
  try {
    const raw = readFileSync(join(runtime.home, ...entry.file.split("/")), "utf8");
    text = validateMemoryText(raw).entries[entry.index]?.text;
  } catch { /* 文件没了 / 读不出来 → 下面报 404 */ }
  if (!text) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, "导入记忆文件里找不到这一条。");
  mergeImportedLongTermMemory(runtime.home, text, entryId);
  updateInstall(runtime.home, communityId, (current) => {
    const ids = new Set(current.memory.mergedIds ?? []);
    ids.add(entryId);
    current.memory.mergedIds = [...ids];
    current.memory.mergedCount = ids.size;
  });
  return { merged: true };
}

/** 视图里的导入记忆条目：从导入时写下的文件里按位置读出来（文件没了就不列）。 */
function memoryEntriesView(runtime: HobRuntime, record: CommunityInstallRecord): { id: string; text: string; merged: boolean }[] {
  const merged = new Set(record.memory.mergedIds ?? []);
  const cache = new Map<string, { text: string }[]>();
  const out: { id: string; text: string; merged: boolean }[] = [];
  for (const entry of record.memory.entries ?? []) {
    let blocks = cache.get(entry.file);
    if (!blocks) {
      blocks = [];
      try {
        const raw = readFileSync(join(runtime.home, ...entry.file.split("/")), "utf8");
        blocks = validateMemoryText(raw).entries.map((block) => ({ text: block.text }));
      } catch { /* 文件不在 / 读不出来：这条不列 */ }
      cache.set(entry.file, blocks);
    }
    const block = blocks[entry.index];
    if (!block) continue;
    out.push({ id: entry.id, text: block.text, merged: merged.has(entry.id) });
  }
  return out;
}

/**
 * 技能启用状态变了（PATCH /api/assistants/:id/skills/:name 或群的那条）→ 账本同步。
 * 找不到对应记录就当没这回事（不是市场装来的技能）。
 */
export function syncSkillEnabled(runtime: HobRuntime, owner: { assistantId?: string; groupId?: string }, name: string, enabled: boolean): void {
  const file = readInstalls(runtime.home);
  const matches = file.installs.filter((record) => record.skills.some((skill) => skill.state !== "deleted" && skillMatches(skill, owner, name)));
  if (!matches.length) return;
  const at = new Date().toISOString();
  try {
    mutateInstalls(runtime.home, (current) => {
      for (const record of current.installs) {
        for (const skill of record.skills) {
          if (skill.state === "deleted" || !skillMatches(skill, owner, name)) continue;
          skill.enabled = enabled;
          skill.enabledAt = enabled ? at : null;
          skill.updatedAt = at;
        }
        record.updatedAt = at;
      }
    });
  } catch (error) {
    // 账本同步失败不能把技能页的操作回滚掉：记日志，状态下次启用/停用时再对齐
    console.error("同步技能启用状态到安装账本失败：", error);
  }
}

function skillMatches(skill: CommunityInstallSkillRecord, owner: { assistantId?: string; groupId?: string }, name: string): boolean {
  if (skill.name !== name && skill.localName !== name) return false;
  if (owner.groupId) return skill.owner === "group" && skill.localOwnerId === owner.groupId;
  if (owner.assistantId) return skill.owner.startsWith("assistant:") && skill.localOwnerId === owner.assistantId;
  return false;
}

/** 技能的隔离区目录（HOB_HOME 相对路径），导入时就是这么拼的。 */
export function quarantinePathFor(importId: string, owner: string, name: string): string {
  return ["system", "hobpack-quarantine", importId, owner.replace(/[:]/g, "-"), name].join("/");
}
