// 助手总览页的纯函数：筛选、排序、统计、一行显示什么。界面在 components/AssistantOverview.tsx，
// 这里只算数据，好单测（和 home.ts 的做法一致）。
import { t } from "../../shared/i18n.ts";
import type { CategoryList, CategoryWithCount } from "../../shared/categories.ts";
import type { AssistantSummary, Approval, Delegation, Job } from "../../shared/types.ts";
import { assistantStatus } from "./sidebar-data.ts";
import { categoriesOf } from "./categories.ts";
import { fmtWhen } from "./util.ts";

/** 列表按什么排：最近活跃（默认）/ 名字 / 分类。 */
export type OverviewSort = "recent" | "name" | "category";

/** 筛选：搜索词、分类（null = 全部，"" = 未分类）、是否只看收起的。 */
export interface OverviewFilter {
  query: string;
  category: string | null;
  hidden: boolean;
}

export const ALL_FILTER: OverviewFilter = { query: "", category: null, hidden: false };

/** 一行的数据：助手 + 它所在的分类（没分类是 null）。 */
export interface OverviewRow {
  a: AssistantSummary;
  category: CategoryWithCount | null;
}

export function overviewCategoryOf(categories: CategoryList, a: AssistantSummary): CategoryWithCount | null {
  if (!a.category) return null;
  return categoriesOf(categories, "assistant").find((category) => category.id === a.category) ?? null;
}

/** 搜索命中：名字、职责、详细职责，以及这个助手已经加载出来的技能标题/说明。 */
export function overviewMatches(a: AssistantSummary, query: string, skillTexts: readonly string[] = []): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const haystack = [a.name, a.duty, a.dutyLong ?? "", ...skillTexts].join("\n").toLowerCase();
  return haystack.includes(q);
}

export function filterOverviewRows(
  assistants: readonly AssistantSummary[],
  categories: CategoryList,
  filter: OverviewFilter,
  skillTextsOf: (id: string) => readonly string[] = () => [],
): OverviewRow[] {
  return assistants
    .filter((a) => (filter.hidden ? a.hidden : !a.hidden))
    .map((a) => ({ a, category: overviewCategoryOf(categories, a) }))
    .filter(({ a, category }) => {
      if (filter.category !== null && (category?.id ?? "") !== filter.category) return false;
      return overviewMatches(a, filter.query, skillTextsOf(a.id));
    });
}

/** 最近活跃：有最后一条消息就按它的时间，没有就按创建时间。 */
export function overviewActiveAt(a: AssistantSummary): string {
  return a.last?.at ?? a.createdAt;
}

/** 排序：主助手永远在最前；最近活跃按时间倒序；分类先按分类顺序、组内再按活跃。 */
export function sortOverviewRows(rows: OverviewRow[], sort: OverviewSort, categoryOrder: readonly string[]): OverviewRow[] {
  const byRecent = (x: OverviewRow, y: OverviewRow) => overviewActiveAt(y.a).localeCompare(overviewActiveAt(x.a));
  const rank = (row: OverviewRow) => (row.category ? categoryOrder.indexOf(row.category.id) : categoryOrder.length);
  return [...rows].sort((x, y) => {
    if (x.a.primary !== y.a.primary) return x.a.primary ? -1 : 1;
    if (sort === "name") return x.a.name.localeCompare(y.a.name, "zh-CN");
    if (sort === "category" && rank(x) !== rank(y)) return rank(x) - rank(y);
    return byRecent(x, y);
  });
}

export interface OverviewStats {
  total: number;
  running: number;
  categories: number;
  hidden: number;
}

/** 标题下那行小字：几位助手 · 几位执行中 · 几个分类。只数没收起的。 */
export function overviewStats(assistants: readonly AssistantSummary[], categories: CategoryList, jobs: Job[], approvals: Approval[], delegations: Delegation[]): OverviewStats {
  const live = assistants.filter((a) => !a.hidden);
  const running = live.filter((a) => assistantStatus(a, jobs, approvals, delegations) !== "空闲").length;
  const used = new Set(live.map((a) => a.category).filter((id): id is string => Boolean(id)));
  return { total: live.length, running, categories: categoriesOf(categories, "assistant").filter((category) => used.has(category.id)).length, hidden: assistants.length - live.length };
}

/** 最近活跃的显示：正在跑的写「现在」，其余按今天/昨天/日期。 */
export function overviewActiveText(a: AssistantSummary, busy: boolean, now = new Date()): string {
  if (busy) return t("现在");
  return fmtWhen(overviewActiveAt(a), now);
}

/** 模型列：助手自己的对话模型，没设就跟随全局。 */
export function overviewModel(a: Pick<AssistantSummary, "models">, globalConversationRef: string): { ref: string; follow: boolean } {
  const own = a.models?.conversation?.ref;
  return own ? { ref: own, follow: false } : { ref: globalConversationRef, follow: true };
}

/**
 * 批量改技能时能选的动作：对每个选中的助手，启用或停用同名的技能。
 * 只列出至少一个选中的助手身上有的技能（没有的技能没法批量开关）。
 */
export interface OverviewSkillChoice {
  name: string;
  title: string;
  assistants: number;
  enabled: number;
}

export function overviewSkillChoices(skillsByAssistant: Record<string, { name: string; title: string; enabled: boolean }[]>, selected: readonly string[]): OverviewSkillChoice[] {
  const map = new Map<string, OverviewSkillChoice>();
  for (const id of selected) {
    for (const skill of skillsByAssistant[id] ?? []) {
      const entry = map.get(skill.name) ?? { name: skill.name, title: skill.title, assistants: 0, enabled: 0 };
      entry.assistants += 1;
      if (skill.enabled) entry.enabled += 1;
      map.set(skill.name, entry);
    }
  }
  return [...map.values()].sort((x, y) => y.assistants - x.assistants || x.title.localeCompare(y.title, "zh-CN"));
}

/** 批量改知识库：一个库在选中的助手里是全部可查、全部不查，还是各一半。 */
export type KnowledgePickState = "all" | "none" | "some";

export function overviewKnowledgeState(assistants: readonly Pick<AssistantSummary, "id" | "knowledgeExclude">[], collectionId: string): KnowledgePickState {
  let on = 0;
  for (const a of assistants) if (!(a.knowledgeExclude ?? []).includes(collectionId)) on += 1;
  if (on === assistants.length) return "all";
  return on === 0 ? "none" : "some";
}

/** 点一下这个库：全开就全关，否则全开。返回每个助手新的排除列表。 */
export function overviewKnowledgeToggle(assistants: readonly Pick<AssistantSummary, "id" | "knowledgeExclude">[], collectionId: string): Map<string, string[]> {
  const turnOff = overviewKnowledgeState(assistants, collectionId) === "all";
  const next = new Map<string, string[]>();
  for (const a of assistants) {
    const exclude = a.knowledgeExclude ?? [];
    const without = exclude.filter((id) => id !== collectionId);
    next.set(a.id, turnOff ? [...without, collectionId] : without);
  }
  return next;
}
