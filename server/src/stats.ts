// 使用统计的落盘：知识库条目命中 / 读取、技能加载。
//
// 存在 HOB_HOME/system/knowledge-stats.json 和 skill-stats.json，都是「聚合对象 + 环形缓冲」：
// 条目按 id 计数（删条目时清掉、启动时按现有条目收一遍），最近 500 次检索 / 300 次技能加载留在
// recent 里，超过就从头上丢——文件不会随检索次数涨。
//
// 写盘是原子的（临时文件 + rename），并且批量：攒 20 次或 5 秒写一次，进程退出时 flush。
// 埋点一律吞掉错误：统计坏了只记日志，检索和读文件照常。
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { renameSyncWithRetry } from "./fs-retry.ts";
import { join } from "node:path";
import type { Group } from "../../shared/types.ts";
import type { SkillScope } from "../../shared/skills.ts";
import {
  emptyKnowledgeStats,
  emptySkillStats,
  KNOWLEDGE_RECENT_LIMIT,
  normalizeKnowledgeStats,
  normalizeSkillStats,
  SKILL_RECENT_LIMIT,
  type KnowledgeStatsFile,
  type SkillStatsFile,
  type StatsResetTarget,
} from "../../shared/stats.ts";
import { systemDir } from "./config.ts";
import type { HobRuntime } from "./runtime.ts";
import { skillOwner, visibleSkills } from "./skills.ts";

const FLUSH_DELAY_MS = 5000;
const BATCH_LIMIT = 20;
/** 检索词只留前 200 字：查询很长时别让缓冲变胖。 */
const QUERY_LIMIT = 200;

export interface StatsStoreOptions {
  /** 攒多久写一次盘（毫秒）。 */
  flushDelayMs?: number;
  /** 攒多少条写一次盘。 */
  batchLimit?: number;
}

/** 进程退出时统一 flush：每个进程只有一个 exit 钩子。 */
const live = new Set<StatsStore>();
let hooked = false;
function hookExit(): void {
  if (hooked) return;
  hooked = true;
  process.on("exit", () => {
    for (const store of live) {
      try { store.flush(); } catch (error) { console.error("统计退出时写入失败：", error); }
    }
  });
}

export class StatsStore {
  private knowledge?: KnowledgeStatsFile;
  private skills?: SkillStatsFile;
  private dirty = new Set<"knowledge" | "skills">();
  private pending = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private home: string, private options: StatsStoreOptions = {}) {
    live.add(this);
    hookExit();
  }

  /** 文件名按任务书定死：knowledge-stats.json、skill-stats.json（技能是单数）。 */
  private file(kind: "knowledge" | "skills"): string {
    return join(systemDir(this.home), kind === "knowledge" ? "knowledge-stats.json" : "skill-stats.json");
  }

  private readJson(path: string): unknown {
    if (!existsSync(path)) return undefined;
    try { return JSON.parse(readFileSync(path, "utf8")); }
    catch (error) { console.error("统计文件读不出来，按空统计继续：", path, error); return undefined; }
  }

  /** 现在内存里的知识库统计（第一次用时读盘；没文件就是空的，不报错）。 */
  knowledgeStats(): KnowledgeStatsFile {
    this.knowledge ??= normalizeKnowledgeStats(this.readJson(this.file("knowledge")));
    return this.knowledge;
  }

  skillStats(): SkillStatsFile {
    this.skills ??= normalizeSkillStats(this.readJson(this.file("skills")));
    return this.skills;
  }

  private writeFile(path: string, data: unknown): void {
    mkdirSync(systemDir(this.home), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    // 不缩进：条目多了以后文件小一半，反正不用手改
    writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600 });
    renameSyncWithRetry(tmp, path);
  }

  /** 攒着写：到量立刻写，否则等一会儿；计时器不拖住进程退出。 */
  private touch(kind: "knowledge" | "skills"): void {
    this.dirty.add(kind);
    this.pending += 1;
    if (this.pending >= (this.options.batchLimit ?? BATCH_LIMIT)) { this.flush(); return; }
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.flush(); }, this.options.flushDelayMs ?? FLUSH_DELAY_MS);
    this.timer.unref?.();
  }

  /** 把攒着的写下去。写失败只记日志，下次还写（调用方不会因此报错）。 */
  flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.pending = 0;
    for (const kind of [...this.dirty]) {
      try {
        this.writeFile(this.file(kind), kind === "knowledge" ? this.knowledgeStats() : this.skillStats());
        this.dirty.delete(kind);
      } catch (error) { console.error("统计写入失败（下次再写）：", error); }
    }
  }

  /** 一次检索命中了哪些条目：同一条目在同一次结果里出现几次都只 +1。 */
  noteSearch(input: { query: string; collectionId?: string; entryIds: string[] }): void {
    try {
      const stats = this.knowledgeStats();
      const at = new Date().toISOString();
      const ids = [...new Set(input.entryIds.filter((id) => Boolean(id)))];
      for (const id of ids) {
        const stat = stats.entries[id] ?? { hits: 0, reads: 0 };
        stat.hits += 1;
        stat.lastHitAt = at;
        stats.entries[id] = stat;
      }
      stats.recent.push({
        at,
        query: [...input.query].slice(0, QUERY_LIMIT).join(""),
        ...(input.collectionId ? { collectionId: input.collectionId } : {}),
        hitEntryIds: ids,
      });
      if (stats.recent.length > KNOWLEDGE_RECENT_LIMIT) stats.recent = stats.recent.slice(-KNOWLEDGE_RECENT_LIMIT);
      this.touch("knowledge");
    } catch (error) { console.error("记录知识库检索统计失败：", error); }
  }

  /** 一个条目被完整读出来一次。 */
  noteEntryRead(entryId: string): void {
    try {
      if (!entryId) return;
      const stats = this.knowledgeStats();
      const stat = stats.entries[entryId] ?? { hits: 0, reads: 0 };
      stat.reads += 1;
      stat.lastReadAt = new Date().toISOString();
      stats.entries[entryId] = stat;
      this.touch("knowledge");
    } catch (error) { console.error("记录知识库读取统计失败：", error); }
  }

  /** 条目删掉了：把它的计数清掉，别让文件跟着历史条目涨。 */
  forgetEntry(entryId: string): void {
    try {
      const stats = this.knowledgeStats();
      if (!stats.entries[entryId]) return;
      delete stats.entries[entryId];
      // 最近检索里也把这条去掉，避免点进去是个空条目
      for (const event of stats.recent) event.hitEntryIds = event.hitEntryIds.filter((id) => id !== entryId);
      this.touch("knowledge");
    } catch (error) { console.error("清理知识库统计失败：", error); }
  }

  /** 启动时按现有条目收一遍：手删文件、换数据目录留下的死 id 在这里清掉。 */
  pruneKnowledge(validIds: Iterable<string>): void {
    try {
      const stats = this.knowledgeStats();
      const valid = new Set(validIds);
      let changed = false;
      for (const id of Object.keys(stats.entries)) {
        if (valid.has(id)) continue;
        delete stats.entries[id];
        changed = true;
      }
      for (const event of stats.recent) {
        const kept = event.hitEntryIds.filter((id) => valid.has(id));
        if (kept.length !== event.hitEntryIds.length) { event.hitEntryIds = kept; changed = true; }
      }
      if (changed) this.touch("knowledge");
    } catch (error) { console.error("收敛知识库统计失败：", error); }
  }

  /** 一个技能被加载一次（读了它的 SKILL.md）。 */
  noteSkillLoad(input: { name: string; scope?: SkillScope; owner?: string; assistantId: string }): void {
    try {
      const stats = this.skillStats();
      const at = new Date().toISOString();
      const stat = stats.skills[input.name] ?? { loads: 0 };
      stat.loads += 1;
      stat.lastLoadedAt = at;
      if (input.scope) stat.scope = input.scope;
      if (input.owner !== undefined) stat.owner = input.owner;
      stats.skills[input.name] = stat;
      const own = (stats.assistants[input.assistantId] ??= {});
      const mine = (own[input.name] ??= { loads: 0 });
      mine.loads += 1;
      mine.lastLoadedAt = at;
      stats.recent.push({ at, assistantId: input.assistantId, skill: input.name });
      if (stats.recent.length > SKILL_RECENT_LIMIT) stats.recent = stats.recent.slice(-SKILL_RECENT_LIMIT);
      this.touch("skills");
    } catch (error) { console.error("记录技能加载统计失败：", error); }
  }

  /**
   * 清零重新统计：内存和文件一起清，马上写盘（写不进去会抛错，让接口回 500）。
   * 只清统计，不动条目、技能本身。
   */
  reset(target: StatsResetTarget): void {
    if (target === "knowledge" || target === "all") {
      this.knowledge = emptyKnowledgeStats();
      this.dirty.delete("knowledge");
      this.writeFile(this.file("knowledge"), this.knowledge);
    }
    if (target === "skills" || target === "all") {
      this.skills = emptySkillStats();
      this.dirty.delete("skills");
      this.writeFile(this.file("skills"), this.skills);
    }
  }

  /** 关机：写完最后一批，不再跟着这个进程。 */
  dispose(): void {
    this.flush();
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    live.delete(this);
  }
}

/** 软链、相对路径都按真实路径比：技能目录可能是链接过来的。 */
function resolved(path: string): string | undefined {
  try { return realpathSync(path); }
  catch { return undefined; }
}

/**
 * 读文件这个动作落到哪份技能上：是 SKILL.md 且在这个助手看得见的技能里，记一次加载。
 * 先看文件名，普通文件读多少次都不扫技能目录。
 */
export function noteSkillRead(runtime: HobRuntime, assistantId: string, group: Group | undefined, path: string): void {
  try {
    if (!/(^|[\\/])SKILL\.md$/.test(path)) return;
    const file = resolved(path) ?? path;
    const skill = visibleSkills(runtime, assistantId, group).find((item) => (resolved(item.path) ?? item.path) === file);
    if (!skill) return;
    runtime.stats.noteSkillLoad({ name: skill.name, scope: skill.scope, owner: skillOwner(runtime.home, skill), assistantId });
  } catch (error) { console.error("记录技能加载统计失败：", error); }
}
