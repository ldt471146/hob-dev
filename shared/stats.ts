// 使用统计：知识库条目被检索命中 / 被完整读取，技能被加载。
// 这里只放类型、空值、收敛（读坏文件不炸）和算总账的纯函数；落盘和埋点在 server/src/stats.ts。
// 统计不进提示词、不参与检索和读文件：坏了只少一份数据，主流程照常。
import type { SkillScope } from "./skills.ts";

/** 重置统计要带的请求头：界面靠它告诉服务端这是本人发起的写操作（服务端在 server/src/router-stats.ts 校验）。 */
export const STATS_WRITE_HEADER = "X-Hob-Stats-Request";
export const STATS_WRITE_HEADER_VALUE = "1";

/** 环形缓冲长度：最近 500 次检索、300 次技能加载，够看「最近搜了什么、命中什么」。 */
export const KNOWLEDGE_RECENT_LIMIT = 500;
export const SKILL_RECENT_LIMIT = 300;

/** 接口默认返回多少条：最近的排前面，整条缓冲留在文件里给以后用。 */
export const KNOWLEDGE_RECENT_VIEW = 50;
export const SKILL_RECENT_VIEW = 50;
export const KNOWLEDGE_TOP_LIMIT = 20;

/** 一个条目被用了几次。按条目 id 聚合，条目删掉时清掉。 */
export interface KnowledgeEntryStat {
  /** 出现在 search_knowledge 结果里的次数（同一次检索里出现几段只算一次）。 */
  hits: number;
  /** 被完整读出来的次数（界面打开条目、read 读到那个文件）。 */
  reads: number;
  lastHitAt?: string;
  lastReadAt?: string;
}

export interface KnowledgeSearchEvent {
  at: string;
  query: string;
  /** 只在指定了一个库时才有。 */
  collectionId?: string;
  /** 这次检索命中的条目 id（去重）。空数组表示这次没命中。 */
  hitEntryIds: string[];
}

export interface KnowledgeStatsFile {
  version: 1;
  entries: Record<string, KnowledgeEntryStat>;
  recent: KnowledgeSearchEvent[];
}

/** 一个技能被加载（读 SKILL.md）了几次，以及它属于谁。 */
export interface SkillStat {
  loads: number;
  lastLoadedAt?: string;
  scope?: SkillScope;
  owner?: string;
}

export interface AssistantSkillStat {
  loads: number;
  lastLoadedAt?: string;
}

export interface SkillLoadEvent {
  at: string;
  assistantId: string;
  skill: string;
}

export interface SkillStatsFile {
  version: 1;
  /** 按技能名聚合（三档技能同名只留一份，和 visibleSkills 的去重口径一致）。 */
  skills: Record<string, SkillStat>;
  /** 每个助手用过哪些技能：assistantId → 技能名 → 次数。 */
  assistants: Record<string, Record<string, AssistantSkillStat>>;
  recent: SkillLoadEvent[];
}

export type StatsResetTarget = "knowledge" | "skills" | "all";

export function emptyKnowledgeStats(): KnowledgeStatsFile {
  return { version: 1, entries: {}, recent: [] };
}

export function emptySkillStats(): SkillStatsFile {
  return { version: 1, skills: {}, assistants: {}, recent: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function counter(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function stamp(value: unknown): string | undefined {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

/** 读出来的统计文件收敛成能用的形状：缺字段补空、坏条目丢掉，不抛错。 */
export function normalizeKnowledgeStats(raw: unknown): KnowledgeStatsFile {
  const stats = emptyKnowledgeStats();
  if (!isRecord(raw)) return stats;
  if (isRecord(raw.entries)) {
    for (const [id, value] of Object.entries(raw.entries)) {
      if (!id || !isRecord(value)) continue;
      const hits = counter(value.hits);
      const reads = counter(value.reads);
      if (!hits && !reads) continue;
      const lastHitAt = stamp(value.lastHitAt);
      const lastReadAt = stamp(value.lastReadAt);
      stats.entries[id] = { hits, reads, ...(lastHitAt ? { lastHitAt } : {}), ...(lastReadAt ? { lastReadAt } : {}) };
    }
  }
  if (Array.isArray(raw.recent)) {
    for (const item of raw.recent) {
      if (!isRecord(item) || typeof item.query !== "string") continue;
      const at = stamp(item.at);
      if (!at) continue;
      const ids = Array.isArray(item.hitEntryIds) ? item.hitEntryIds.filter((id): id is string => typeof id === "string" && Boolean(id)) : [];
      const collectionId = typeof item.collectionId === "string" && item.collectionId ? item.collectionId : undefined;
      stats.recent.push({ at, query: item.query, ...(collectionId ? { collectionId } : {}), hitEntryIds: [...new Set(ids)] });
    }
  }
  stats.recent = stats.recent.slice(-KNOWLEDGE_RECENT_LIMIT);
  return stats;
}

export function normalizeSkillStats(raw: unknown): SkillStatsFile {
  const stats = emptySkillStats();
  if (!isRecord(raw)) return stats;
  if (isRecord(raw.skills)) {
    for (const [name, value] of Object.entries(raw.skills)) {
      if (!name || !isRecord(value)) continue;
      const loads = counter(value.loads);
      if (!loads) continue;
      const lastLoadedAt = stamp(value.lastLoadedAt);
      const scope = value.scope === "group" || value.scope === "assistant" || value.scope === "general" ? value.scope : undefined;
      const owner = typeof value.owner === "string" ? value.owner : undefined;
      stats.skills[name] = { loads, ...(lastLoadedAt ? { lastLoadedAt } : {}), ...(scope ? { scope } : {}), ...(owner !== undefined ? { owner } : {}) };
    }
  }
  if (isRecord(raw.assistants)) {
    for (const [assistantId, map] of Object.entries(raw.assistants)) {
      if (!assistantId || !isRecord(map)) continue;
      const skills: Record<string, AssistantSkillStat> = {};
      for (const [name, value] of Object.entries(map)) {
        if (!name || !isRecord(value)) continue;
        const loads = counter(value.loads);
        if (!loads) continue;
        const lastLoadedAt = stamp(value.lastLoadedAt);
        skills[name] = { loads, ...(lastLoadedAt ? { lastLoadedAt } : {}) };
      }
      if (Object.keys(skills).length) stats.assistants[assistantId] = skills;
    }
  }
  if (Array.isArray(raw.recent)) {
    for (const item of raw.recent) {
      if (!isRecord(item) || typeof item.assistantId !== "string" || typeof item.skill !== "string") continue;
      const at = stamp(item.at);
      if (!at) continue;
      stats.recent.push({ at, assistantId: item.assistantId, skill: item.skill });
    }
  }
  stats.recent = stats.recent.slice(-SKILL_RECENT_LIMIT);
  return stats;
}

/** 现在还有哪些条目、属于哪个库——统计只看这些（删掉的条目不再算进总数）。 */
export interface KnowledgeEntryRef {
  id: string;
  name: string;
  collections: string[];
}

export interface KnowledgeCollectionRef {
  id: string;
  name: string;
}

export interface KnowledgeStatsTotals {
  entries: number;
  collections: number;
  hits: number;
  reads: number;
  /** 从没被检索命中过的条目数（要删、要补的关键指标）。 */
  zeroHitEntries: number;
}

export interface KnowledgeCollectionStats {
  id: string;
  name: string;
  entries: number;
  hits: number;
  zeroHitEntries: number;
  lastHitAt?: string;
}

export interface KnowledgeTopEntry {
  entryId: string;
  name: string;
  /** 条目所属的第一个库；没归库的没有。 */
  collectionId?: string;
  hits: number;
  reads: number;
  lastHitAt?: string;
}

export interface KnowledgeRecentSearch {
  at: string;
  query: string;
  /** 这次命中几个条目（0 就是没命中）。 */
  hits: number;
  collectionId?: string;
}

export interface KnowledgeStatsView {
  totals: KnowledgeStatsTotals;
  collections: KnowledgeCollectionStats[];
  /** 用过（命中或读过）的条目，按命中次数降序，前 20 条。 */
  top: KnowledgeTopEntry[];
  /** 最近 50 次检索，新的在前。 */
  recent: KnowledgeRecentSearch[];
}

/**
 * 算知识库统计的概览：只统计现在还在的条目（被删的条目即使文件里还有计数也不算），
 * 库的命中数是它名下条目命中数之和。
 */
export function knowledgeStatsView(
  stats: KnowledgeStatsFile,
  entries: KnowledgeEntryRef[],
  collections: KnowledgeCollectionRef[],
  options: { top?: number; recent?: number } = {},
): KnowledgeStatsView {
  const buckets = new Map<string, KnowledgeCollectionStats>(
    collections.map((collection) => [collection.id, { id: collection.id, name: collection.name, entries: 0, hits: 0, zeroHitEntries: 0 }]),
  );
  let hits = 0;
  let reads = 0;
  let zeroHitEntries = 0;
  const used: KnowledgeTopEntry[] = [];
  for (const entry of entries) {
    const stat = stats.entries[entry.id];
    const entryHits = stat?.hits ?? 0;
    const entryReads = stat?.reads ?? 0;
    hits += entryHits;
    reads += entryReads;
    if (!entryHits) zeroHitEntries++;
    for (const id of entry.collections) {
      const bucket = buckets.get(id);
      if (!bucket) continue;
      bucket.entries++;
      bucket.hits += entryHits;
      if (!entryHits) bucket.zeroHitEntries++;
      if (stat?.lastHitAt && (!bucket.lastHitAt || stat.lastHitAt > bucket.lastHitAt)) bucket.lastHitAt = stat.lastHitAt;
    }
    if (!entryHits && !entryReads) continue;
    used.push({
      entryId: entry.id,
      name: entry.name,
      ...(entry.collections[0] ? { collectionId: entry.collections[0] } : {}),
      hits: entryHits,
      reads: entryReads,
      ...(stat?.lastHitAt ? { lastHitAt: stat.lastHitAt } : {}),
    });
  }
  used.sort((a, b) => b.hits - a.hits || b.reads - a.reads || (b.lastHitAt ?? "").localeCompare(a.lastHitAt ?? ""));
  const recent = stats.recent
    .slice(-(options.recent ?? KNOWLEDGE_RECENT_VIEW))
    .reverse()
    .map((event) => ({ at: event.at, query: event.query, hits: event.hitEntryIds.length, ...(event.collectionId ? { collectionId: event.collectionId } : {}) }));
  return {
    totals: { entries: entries.length, collections: collections.length, hits, reads, zeroHitEntries },
    collections: [...buckets.values()],
    top: used.slice(0, options.top ?? KNOWLEDGE_TOP_LIMIT),
    recent,
  };
}

/** 现在能用的技能（同名一份）——「技能总数」「从没加载过」按这份算。 */
export interface SkillRef {
  name: string;
  scope: SkillScope;
  /** 本群 → 群 id；助手 → 助手 id；通用 → 空字符串。 */
  owner: string;
}

export interface SkillStatsTotals {
  skills: number;
  loads: number;
  /** 一次都没被加载过的技能数。 */
  neverLoaded: number;
}

export interface SkillStatsItem {
  name: string;
  scope: SkillScope;
  owner: string;
  loads: number;
  lastLoadedAt?: string;
}

export interface SkillRecentLoad {
  at: string;
  assistantId: string;
  skill: string;
}

export interface AssistantSkillUsage {
  assistantId: string;
  skills: { name: string; loads: number; lastLoadedAt?: string }[];
}

export interface SkillStatsView {
  totals: SkillStatsTotals;
  /** 按加载次数降序。 */
  skills: SkillStatsItem[];
  /** 最近 50 次加载，新的在前。 */
  recent: SkillRecentLoad[];
  /** 每个助手用过哪些技能（次数多的在前）。 */
  assistants: AssistantSkillUsage[];
}

export function skillStatsView(stats: SkillStatsFile, skills: SkillRef[], options: { recent?: number } = {}): SkillStatsView {
  const seen = new Set<string>();
  let loads = 0;
  let neverLoaded = 0;
  const items: SkillStatsItem[] = [];
  for (const skill of skills) {
    if (seen.has(skill.name)) continue;
    seen.add(skill.name);
    const stat = stats.skills[skill.name];
    const count = stat?.loads ?? 0;
    loads += count;
    if (!count) neverLoaded++;
    items.push({
      name: skill.name,
      scope: skill.scope,
      owner: skill.owner,
      loads: count,
      ...(stat?.lastLoadedAt ? { lastLoadedAt: stat.lastLoadedAt } : {}),
    });
  }
  items.sort((a, b) => b.loads - a.loads || a.name.localeCompare(b.name));
  const assistants: AssistantSkillUsage[] = Object.entries(stats.assistants)
    .map(([assistantId, map]) => ({
      assistantId,
      skills: Object.entries(map)
        .map(([name, value]) => ({ name, loads: value.loads, ...(value.lastLoadedAt ? { lastLoadedAt: value.lastLoadedAt } : {}) }))
        .sort((a, b) => b.loads - a.loads || a.name.localeCompare(b.name)),
    }))
    .filter((item) => item.skills.length)
    .sort((a, b) => a.assistantId.localeCompare(b.assistantId));
  const recent = stats.recent.slice(-(options.recent ?? SKILL_RECENT_VIEW)).reverse();
  return { totals: { skills: seen.size, loads, neverLoaded }, skills: items, recent, assistants };
}
