// 多会话的存储层：每个上下文位置（助手单聊 / 群里的某个成员）有一份原子 JSON 索引 + 每段对话一个 JSONL。
// 迁移靠「原地当默认会话」：老的 router.jsonl / members/<aid>.jsonl 不复制、不搬走、不改写，
// 只是被索引标成 default；新会话才写新文件。索引不在时按磁盘上的文件懒建（重启、掉索引都能自愈），
// 索引坏了就报错（fail closed），绝不覆盖旧的对话文件。
//
// 这里的方法都是同步的：进程内只有一个线程，同步读写天然互斥（和 Store 其他部分一致）；
// 写入走临时文件 + rename，跨进程最多是后写的那份赢，不会写出半截 JSON。
import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
  DEFAULT_SESSION_ID,
  SESSION_ERROR_CODES,
  cleanSessionTitle,
  fallbackSessionTitle,
  isValidSessionId,
  type SessionMeta,
  type SessionRegistry,
  type SessionScope,
} from "../../shared/sessions.ts";
import type { Store } from "./store.ts";
import { newId } from "./ids.ts";

export class SessionError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SessionError";
  }
}

/** 新会话 id：`s-` + 20 位小写字母数字（约 103 位熵），不编码助手名或路径。 */
function newSessionId(existing: Set<string>): string {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const id = newId("s-", 20);
    if (!existing.has(id)) return id;
  }
  throw new SessionError(500, SESSION_ERROR_CODES.failed, "生成会话 id 失败，请重试。");
}

function isoOf(date: Date): string {
  return date.toISOString();
}

function mtimeIso(file: string): string {
  try {
    return statSync(file).mtime.toISOString();
  } catch {
    return new Date().toISOString();
  }
}

function isMeta(value: unknown): value is SessionMeta {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const meta = value as Record<string, unknown>;
  return (
    isValidSessionId(meta.id)
    && typeof meta.title === "string"
    && typeof meta.createdAt === "string"
    && typeof meta.updatedAt === "string"
    && typeof meta.messageCount === "number"
    && typeof meta.isDefault === "boolean"
    && (meta.archivedAt === undefined || typeof meta.archivedAt === "string")
  );
}

/** 索引格式校验：坏了就是坏了，不猜、不覆盖。 */
function readRegistry(raw: unknown, file: string): SessionRegistry {
  const bad = (why: string) => new SessionError(500, SESSION_ERROR_CODES.failed, `会话索引格式无效（${file}）：${why}`);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw bad("不是一个对象");
  const registry = raw as Record<string, unknown>;
  if (registry.version !== 1) throw bad("version 不是 1");
  if (!isValidSessionId(registry.defaultSessionId)) throw bad("defaultSessionId 不合法");
  if (!Array.isArray(registry.sessions)) throw bad("sessions 不是数组");
  const seen = new Set<string>();
  for (const entry of registry.sessions) {
    if (!isMeta(entry)) throw bad("会话条目字段不完整");
    if (seen.has(entry.id)) throw bad(`会话 id 重复：${entry.id}`);
    seen.add(entry.id);
  }
  if (!seen.has(registry.defaultSessionId)) throw bad("defaultSessionId 不在会话列表里");
  return registry as unknown as SessionRegistry;
}

export interface SessionService {
  scopeOf(assistantId: string, groupId?: string): SessionScope;
  registry(scope: SessionScope): SessionRegistry;
  list(scope: SessionScope, options?: { includeArchived?: boolean }): SessionMeta[];
  get(scope: SessionScope, sid: string): SessionMeta | undefined;
  /** 没带 sid（或带了 default）落到默认会话；未知 / 非法 id 抛 404，不静默回落。 */
  resolve(scope: SessionScope, sid?: string | null): SessionMeta;
  /** 和 resolve 一样，但默认拒绝已归档的会话（读历史时传 allowArchived）。 */
  require(scope: SessionScope, sid?: string | null, options?: { allowArchived?: boolean }): SessionMeta;
  create(scope: SessionScope, title?: string): SessionMeta;
  rename(scope: SessionScope, sid: string, title: string): SessionMeta;
  archive(scope: SessionScope, sid: string): SessionMeta;
  /** 首条用户消息自动取标题；默认会话、手动改过名的、已经取过的不动。 */
  autoTitle(scope: SessionScope, sid: string, text: string): SessionMeta | undefined;
  /** 按真实消息把 messageCount / updatedAt 校准回索引（只在有变化时写盘）。 */
  recount(scope: SessionScope, counts: { id: string; messageCount: number; updatedAt: string }[]): void;
  file(scope: SessionScope, sid: string): string;
  legacyFile(scope: SessionScope): string;
}

export class SessionServiceImpl implements SessionService {
  constructor(private readonly store: Store) {}

  scopeOf(assistantId: string, groupId?: string): SessionScope {
    if (!this.store.assistant(assistantId)) throw new SessionError(404, SESSION_ERROR_CODES.notFound, "助手不存在");
    if (groupId === undefined) return { assistantId };
    const group = this.store.group(groupId);
    if (!group) throw new SessionError(404, SESSION_ERROR_CODES.notFound, "群不存在");
    if (!group.members.includes(assistantId)) throw new SessionError(400, SESSION_ERROR_CODES.forbidden, "这个助手不在群里。");
    return { assistantId, groupId };
  }

  file(scope: SessionScope, sid: string): string {
    return this.store.sessionFile(scope, sid);
  }

  legacyFile(scope: SessionScope): string {
    return this.store.legacySessionFile(scope);
  }

  /** 索引：有就读并校验，没有就按磁盘现状懒建（旧文件 = default，sessions/ 下已有的文件 = 各自的会话）。 */
  registry(scope: SessionScope): SessionRegistry {
    const file = this.store.sessionsFile(scope);
    const existing = this.store.sessions(scope);
    if (existing !== undefined) return readRegistry(existing, file);
    const registry = this.rebuild(scope);
    this.store.saveSessions(scope, registry);
    return registry;
  }

  /** 掉索引 / 首次启动时的自愈：只读磁盘，不碰任何对话文件。 */
  private rebuild(scope: SessionScope): SessionRegistry {
    const legacy = this.store.legacySessionFile(scope);
    const at = mtimeIso(legacy);
    const sessions: SessionMeta[] = [{
      id: DEFAULT_SESSION_ID,
      title: fallbackSessionTitle(new Date(at)),
      createdAt: at,
      updatedAt: at,
      messageCount: 0,
      isDefault: true,
    }];
    const dir = this.store.sessionsDir(scope);
    for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
      if (!name.endsWith(".jsonl")) continue;
      const id = name.slice(0, -".jsonl".length);
      if (!isValidSessionId(id) || id === DEFAULT_SESSION_ID) continue;
      const created = mtimeIso(this.store.sessionFile(scope, id));
      sessions.push({
        id,
        title: fallbackSessionTitle(new Date(created)),
        createdAt: created,
        updatedAt: created,
        messageCount: 0,
        isDefault: false,
      });
    }
    return { version: 1, defaultSessionId: DEFAULT_SESSION_ID, sessions };
  }

  private save(scope: SessionScope, registry: SessionRegistry): void {
    this.store.saveSessions(scope, { ...registry, sessions: [...registry.sessions] });
  }

  list(scope: SessionScope, options: { includeArchived?: boolean } = {}): SessionMeta[] {
    const includeArchived = options.includeArchived !== false;
    return this.registry(scope).sessions
      .filter((meta) => includeArchived || !meta.archivedAt)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  }

  get(scope: SessionScope, sid: string): SessionMeta | undefined {
    return this.registry(scope).sessions.find((meta) => meta.id === sid);
  }

  resolve(scope: SessionScope, sid?: string | null): SessionMeta {
    const registry = this.registry(scope);
    if (sid === undefined || sid === null || sid === "") {
      const fallback = registry.sessions.find((meta) => meta.id === registry.defaultSessionId);
      if (!fallback) throw new SessionError(500, SESSION_ERROR_CODES.failed, "会话索引里没有默认会话。");
      return fallback;
    }
    if (!isValidSessionId(sid)) throw new SessionError(404, SESSION_ERROR_CODES.invalid, "会话 id 不合法。");
    const meta = registry.sessions.find((entry) => entry.id === sid);
    if (!meta) throw new SessionError(404, SESSION_ERROR_CODES.notFound, "会话不存在。");
    return meta;
  }

  require(scope: SessionScope, sid?: string | null, options: { allowArchived?: boolean } = {}): SessionMeta {
    const meta = this.resolve(scope, sid);
    if (meta.archivedAt && options.allowArchived !== true) {
      throw new SessionError(409, SESSION_ERROR_CODES.archived, "这个会话已归档，只能翻看，不能再发消息。");
    }
    return meta;
  }

  create(scope: SessionScope, title?: string): SessionMeta {
    const registry = this.registry(scope);
    const now = new Date();
    const cleaned = typeof title === "string" ? cleanSessionTitle(title) : "";
    if (typeof title === "string" && title.trim() && !cleaned) throw new SessionError(400, SESSION_ERROR_CODES.badTitle, "会话标题不合法。");
    const id = newSessionId(new Set(registry.sessions.map((meta) => meta.id)));
    const meta: SessionMeta = {
      id,
      title: cleaned || fallbackSessionTitle(now),
      createdAt: isoOf(now),
      updatedAt: isoOf(now),
      messageCount: 0,
      isDefault: false,
      ...(cleaned ? { titleLocked: true } : {}),
    };
    // 先建空文件再写索引：索引里出现的会话一定有文件，反过来（有文件没索引）由 rebuild 收编。
    const file = this.store.sessionFile(scope, id);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, "");
    this.save(scope, { ...registry, sessions: [...registry.sessions, meta] });
    return meta;
  }

  rename(scope: SessionScope, sid: string, title: string): SessionMeta {
    const meta = this.require(scope, sid, { allowArchived: true });
    const cleaned = cleanSessionTitle(title ?? "");
    if (!cleaned) throw new SessionError(400, SESSION_ERROR_CODES.badTitle, "会话标题不能为空。");
    const next: SessionMeta = { ...meta, title: cleaned, titleLocked: true };
    this.replace(scope, next);
    return next;
  }

  archive(scope: SessionScope, sid: string): SessionMeta {
    const meta = this.require(scope, sid, { allowArchived: true });
    if (meta.archivedAt) return meta;
    const registry = this.registry(scope);
    let defaultSessionId = registry.defaultSessionId;
    const sessions = registry.sessions.map((entry) => ({ ...entry }));
    const target = sessions.find((entry) => entry.id === meta.id)!;
    target.archivedAt = isoOf(new Date());
    if (meta.id === registry.defaultSessionId) {
      // 默认会话能归档，但索引里必须还有另一段能用的对话接着当默认：不能悄悄让一个空白会话顶替旧上下文，
      // 用户得先自己新建一个会话。新默认取最近更新的那段（文件各自独立，上下文不会串）。
      const replacement = sessions
        .filter((entry) => entry.id !== meta.id && !entry.archivedAt)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      if (!replacement) {
        throw new SessionError(409, SESSION_ERROR_CODES.defaultProtected, "这是唯一的默认会话：先新建一个会话，再归档它。");
      }
      target.isDefault = false;
      replacement.isDefault = true;
      defaultSessionId = replacement.id;
    }
    this.save(scope, { ...registry, defaultSessionId, sessions });
    return target;
  }

  autoTitle(scope: SessionScope, sid: string, text: string): SessionMeta | undefined {
    const registry = this.registry(scope);
    const meta = registry.sessions.find((entry) => entry.id === sid);
    if (!meta || meta.isDefault || meta.archivedAt || meta.titleLocked || meta.autoTitled) return undefined;
    const title = cleanSessionTitle(text);
    if (!title) return undefined;
    const next: SessionMeta = { ...meta, title, autoTitled: true };
    this.replace(scope, next);
    return next;
  }

  recount(scope: SessionScope, counts: { id: string; messageCount: number; updatedAt: string }[]): void {
    const registry = this.registry(scope);
    const byId = new Map(counts.map((entry) => [entry.id, entry]));
    let changed = false;
    const sessions = registry.sessions.map((meta) => {
      const count = byId.get(meta.id);
      if (!count) return meta;
      if (meta.messageCount === count.messageCount && meta.updatedAt === count.updatedAt) return meta;
      changed = true;
      return { ...meta, messageCount: count.messageCount, updatedAt: count.updatedAt };
    });
    if (changed) this.save(scope, { ...registry, sessions });
  }

  private replace(scope: SessionScope, meta: SessionMeta): void {
    const registry = this.registry(scope);
    this.save(scope, { ...registry, sessions: registry.sessions.map((entry) => (entry.id === meta.id ? meta : entry)) });
  }
}
