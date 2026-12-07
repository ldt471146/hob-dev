// 首页各组的数据筛选：手机首页（Mobile）和桌面左栏（Sidebar）共用一份规则，渲染在
// components/HomeSections.tsx。这里只算数据，不碰界面，好单测。
import { t } from "../../shared/i18n.ts";
import type { CategoryList, CategoryWithCount } from "../../shared/categories.ts";
import { compareCategories } from "../../shared/categories.ts";
import { categoriesOf } from "./categories.ts";
import { contextLevel } from "./context-usage.ts";
import type { Approval, AssistantSummary, AssistantTopicSummary, Delegation, GroupSummary, Job, Routine } from "../../shared/types.ts";
import type { GroupPrefs } from "./store.ts";
import { topicsOf } from "./topics.ts";
import { assistantStatus } from "./sidebar-data.ts";
import { parseCron } from "./util.ts";

/** 最近任务最多列几条，其余去任务记录看。 */
export const RECENT = 5;
/**
 * 首页上下文标记最多盯几个助手：接口是按单个助手取的（没有批量），服务端每取一个都要读整份会话，
 * 所以只盯最近活跃的这几个，其余的打开对话详情看（那里有完整用量）。
 */
export const CONTEXT_WATCH_LIMIT = 6;
/** 和 bootstrap 给的任务范围一致（最近 24 小时结束的）：更早的任务不混进来。 */
export const RECENT_MS = 24 * 3600 * 1000;

/**
 * 「对话」里的一行：助手或群。两种东西混在一起按最近消息排，
 * 位置（order）和置顶用同一套规则，群的位置记在本地（见 store 的 GroupPrefs）。
 */
export type HomeFilter = "all" | "assistants" | "groups" | "jobs" | "routines";
export type HomeOrder = "recent" | "custom";

/** 首页可以点标题收起的两节（见 components/HomeSections.tsx 的 Section）。 */
export const FOLDABLE_SECTIONS = ["assistants", "jobs"] as const;
export type FoldableSection = (typeof FOLDABLE_SECTIONS)[number];
/** 记住的折叠状态：true 是收起的；没记过的默认展开（手机也一样）。 */
export type HomeFolded = Partial<Record<FoldableSection, boolean>>;

/**
 * 筛选停在「助手」「任务」档时，那一节必须看得见：这两档一进来就是展开的，
 * 不沿用记忆的折叠状态。存的是用户自己按的那一下，这里只算这一刻该用哪份。
 */
export function foldedForFilter(folded: HomeFolded, filter: HomeFilter): HomeFolded {
  if (filter === "assistants" || filter === "jobs") {
    if (folded[filter]) return { ...folded, [filter]: false };
  }
  return folded;
}

/** 首页的一行：助手或群。 */
export type ConversationEntry =
  | { kind: "assistant"; id: string; a: AssistantRowData; pinned: boolean; hidden: boolean; order?: number; listOrder?: number; at?: string; since: string }
  | { kind: "group"; id: string; g: GroupRowData; pinned: boolean; hidden: false; order?: number; listOrder?: number; at?: string; since: string };

/** 首页那行多话题助手：主对话和各话题合起来——未读相加、最近一条出自哪个话题。 */
export type AssistantRowData = AssistantSummary & { lastTopic?: string };

/** 首页那行群：综合和各话题合起来——最近一条出自哪个话题、有没有话题在等你回答。 */
export type GroupRowData = GroupSummary & { lastTopic?: string; waiting?: boolean };

/**
 * 助手和群归一成一种行：置顶、位置、最近消息都取出来。
 * 话题不进首页（进群或助手二级页看），但群和多话题助手的未读、忙和最近一条要把各话题的算进来。
 */
export function conversations(
  assistants: AssistantSummary[],
  groups: GroupSummary[],
  prefs: Record<string, GroupPrefs>,
  approvals: Record<string, Approval> = {},
  assistantTopics: AssistantTopicSummary[] = [],
): ConversationEntry[] {
  const rows: ConversationEntry[] = assistants.map((a) => {
    if (!a.topics) {
      return {
        kind: "assistant",
        id: a.id,
        a,
        pinned: a.pinned,
        hidden: a.hidden,
        since: a.createdAt,
        ...(a.pinOrder !== undefined ? { order: a.pinOrder } : {}),
        ...(a.listOrder !== undefined ? { listOrder: a.listOrder } : {}),
        ...(a.last?.at ? { at: a.last.at } : {}),
      };
    }
    const topics = assistantTopics.filter((topic) => topic.assistantId === a.id);
    const candidates: { last: { text: string; at: string }; topicName?: string }[] = [];
    if (a.last) candidates.push({ last: a.last });
    for (const topic of topics) if (topic.last) candidates.push({ last: topic.last, topicName: topic.name });
    const latest = candidates.sort((x, y) => y.last.at.localeCompare(x.last.at))[0];
    const row: AssistantRowData = {
      ...a,
      ...(latest ? { last: latest.last } : {}),
      ...(latest?.topicName ? { lastTopic: latest.topicName } : {}),
      unread: a.unread + topics.reduce((sum, topic) => sum + topic.unread, 0),
      busy: a.busy || topics.some((topic) => topic.busy),
    };
    return {
      kind: "assistant",
      id: a.id,
      a: row,
      pinned: a.pinned,
      hidden: a.hidden,
      since: a.createdAt,
      ...(a.pinOrder !== undefined ? { order: a.pinOrder } : {}),
      ...(a.listOrder !== undefined ? { listOrder: a.listOrder } : {}),
      ...(latest?.last.at ? { at: latest.last.at } : {}),
    };
  });
  for (const g of groups) {
    if (g.parentId) continue;
    const topics = topicsOf(groups, g.id);
    const pref = prefs[g.id];
    // 最近一条：综合和各话题里最新的那条，出自话题就记下话题名
    const latest = [g, ...topics].filter((x) => x.last).sort((x, y) => y.last!.at.localeCompare(x.last!.at))[0];
    rows.push({
      kind: "group",
      id: g.id,
      g: {
        ...g,
        ...(latest?.last ? { last: latest.last } : {}),
        ...(latest && latest.id !== g.id ? { lastTopic: latest.name } : {}),
        unread: g.unread + topics.reduce((sum, t) => sum + t.unread, 0),
        busy: [...new Set([...g.busy, ...topics.flatMap((t) => t.busy)])],
        waiting: Object.values(approvals).some((a) => a.status === "pending" && a.source !== "job" && (a.groupId === g.id || topics.some((t) => t.id === a.groupId))),
      },
      pinned: Boolean(pref?.pinned),
      hidden: false,
      since: g.createdAt,
      ...(pref?.pinOrder !== undefined ? { order: pref.pinOrder } : {}),
      ...(g.listOrder !== undefined ? { listOrder: g.listOrder } : {}),
      ...(latest?.last?.at ? { at: latest.last.at } : {}),
    });
  }
  return rows;
}

/** 助手能不能被搜索词命中：名字、职责、最后一句。 */
export function matchesAssistant(a: AssistantSummary, query: string): boolean {
  const q = query.trim();
  if (!q) return true;
  return a.name.includes(q) || a.duty.includes(q) || (a.last?.text ?? "").includes(q);
}

/** 一行能不能被搜索词命中：助手看名字、职责和最后一句；群看名字、负责什么和最后一句。 */
export function matches(row: ConversationEntry, query: string): boolean {
  if (row.kind === "assistant") return matchesAssistant(row.a, query);
  const q = query.trim();
  if (!q) return true;
  return row.g.name.includes(q) || row.g.purpose.includes(q) || (row.g.last?.text ?? "").includes(q);
}

/** 最近消息新的在前。 */
export function byLast<T extends { at?: string }>(a: T, b: T): number {
  return (b.at ?? "").localeCompare(a.at ?? "");
}

/**
 * 置顶头像的先后：排过的按位置数字从小到大，没排过的排在后面；都没排过就看创建时间（老的在前）。
 * 拖动换位置时把新先后写成 0、1、2…，群和助手共用这条数轴。
 */
export function byPinOrder<T extends { order?: number; since?: string; id: string }>(a: T, b: T): number {
  const at = (x: T) => x.order ?? Number.MAX_SAFE_INTEGER;
  return at(a) - at(b) || (a.since ?? "").localeCompare(b.since ?? "") || a.id.localeCompare(b.id);
}

/**
 * 首页要盯上下文用量的助手：只算看得见的助手行（群不算），最近活跃的在前，最多 limit 个。
 * 收起的助手不在这里（没展开就看不见标记，也就不必取）。
 */
export function contextWatchIds(rows: readonly ConversationEntry[], limit = CONTEXT_WATCH_LIMIT): string[] {
  return rows
    .filter((row): row is Extract<ConversationEntry, { kind: "assistant" }> => row.kind === "assistant")
    .sort(byLast)
    .slice(0, limit)
    .map((row) => row.id);
}

/**
 * 首页那几行里上下文已经告警（85% 以上）的助手 id：顶上「N 个助手上下文快满了」数的是这些。
 * 没取到用量的（只盯最近活跃的前几个）不算，群也没有这个说法。
 */
export function fullContextIds(rows: readonly ConversationEntry[], percentOf: (assistantId: string) => number | null | undefined): string[] {
  return rows.flatMap((row) => row.kind === "assistant" && contextLevel(percentOf(row.id)) === "bad" ? [row.id] : []);
}

/** 顶部那排置顶头像：去掉收起的、按搜索词过一遍，再按排好的先后。左栏和手机首页共用这一份。 */
export function pinList(rows: ConversationEntry[], query: string): ConversationEntry[] {
  return rows.filter((row) => row.pinned && !row.hidden && matches(row, query)).sort(byPinOrder);
}

/** 还在跑的（含排队、等确认）。 */
export const isLive = (j: Job) => j.status === "running" || j.status === "queued" || j.status === "waiting";

export function byStarted(a: Job, b: Job): number {
  return (b.startedAt ?? b.createdAt).localeCompare(a.startedAt ?? a.createdAt);
}

export function byEnded(a: Job, b: Job): number {
  return (b.endedAt ?? b.createdAt).localeCompare(a.endedAt ?? a.createdAt);
}

/** 固定顺序：排过的按用户保存的位置，没排过的按最近活跃。 */
export function byListOrder<T extends { listOrder?: number; at?: string; since?: string; createdAt?: string; id: string }>(a: T, b: T): number {
  const order = (x: T) => x.listOrder ?? Number.MAX_SAFE_INTEGER;
  return order(a) - order(b) || byLast(a, b) || (a.since ?? a.createdAt ?? "").localeCompare(b.since ?? b.createdAt ?? "") || a.id.localeCompare(b.id);
}

/** 定时任务按第一个时间的钟点排。ponytail: 不算真正的下次运行时间，每周/每月的混在每天的中间；要精确再按 cron 推。 */
export function minuteOfDay(r: Routine): number {
  const s = parseCron(r.schedules[0] ?? "");
  return s.kind === "raw" ? 24 * 60 : s.hour * 60 + s.minute;
}

export function lastEndedMark(a: AssistantSummary, jobs: Job[], delegations: Delegation[]): "done" | "stuck" | undefined {
  const ended: { at: string; mark: "done" | "stuck" }[] = [];
  for (const job of jobs) {
    if (job.assistantId !== a.id || !job.endedAt) continue;
    const mark = job.status === "done" ? "done" : job.status === "stuck" || job.status === "failed" ? "stuck" : undefined;
    if (mark) ended.push({ at: job.endedAt, mark });
  }
  for (const delegation of delegations) {
    if (delegation.from !== a.id || !delegation.endedAt) continue;
    const mark = delegation.status === "done" ? "done" : delegation.status === "stuck" || delegation.status === "returned" || delegation.status === "interrupted" ? "stuck" : undefined;
    if (mark) ended.push({ at: delegation.endedAt, mark });
  }
  const last = ended.filter((item) => !a.readAt || item.at > a.readAt).sort((a, b) => b.at.localeCompare(a.at))[0];
  return last?.mark;
}

/** 首页第一节：头像上的 ask / stuck / done。 */
function needsAttention(a: AssistantSummary, status: ReturnType<typeof assistantStatus>, jobs: Job[], delegations: Delegation[]): boolean {
  if (status === "等你确认") return true;
  if (!a.unread) return false;
  const ended = lastEndedMark(a, jobs, delegations);
  return ended === "stuck" || (status === "空闲" && ended === "done");
}
/** 分组要看的那几份数据（State 里都有）。 */
export interface HomeSource {
  assistants: AssistantSummary[];
  assistantTopics?: AssistantTopicSummary[];
  groups: GroupSummary[];
  groupPrefs?: Record<string, GroupPrefs>;
  jobs: Record<string, Job>;
  approvals: Record<string, Approval>;
  routines: Routine[];
  query: string;
  homeFilter?: HomeFilter;
  homeOrder?: HomeOrder;
  /** 首页分类（文件夹）：助手和群各一套；没有就全按未分类平铺。 */
  categories?: CategoryList;
  delegations?: Record<string, import("../../shared/types.ts").Delegation>;
}

/** 首页一节里的一个分类小组：id 为 null 的是「未分类」，永远排在最后。 */
export interface CategoryGroup {
  id: string | null;
  name: string;
  rows: ConversationEntry[];
}

/** 行上记着的分类 id；指向不存在的分类（删掉了、旧档案）按未分类算。 */
function categoryOfRow(row: ConversationEntry, known: Map<string, CategoryWithCount>): string | null {
  const raw = row.kind === "assistant" ? row.a.category : row.g.category;
  return raw && known.has(raw) ? raw : null;
}

/**
 * 按分类把一行行分小组：分类按服务端的顺序，空分类不出现，「未分类」永远排最后；
 * 组里的行保持传进来的顺序（最近活跃 / 固定顺序已经在外面排好了）。
 * 一行分类都没有时只返回一个 id 为 null 的小组，调用方据此保持平铺（不显示「未分类」标题）。
 */
export function categoryGroups(rows: ConversationEntry[], categories: CategoryWithCount[]): CategoryGroup[] {
  if (!rows.length) return [];
  const known = new Map(categories.map((category) => [category.id, category]));
  const buckets = new Map<string | null, ConversationEntry[]>();
  for (const row of rows) {
    const id = categoryOfRow(row, known);
    const bucket = buckets.get(id);
    if (bucket) bucket.push(row);
    else buckets.set(id, [row]);
  }
  const groups: CategoryGroup[] = categories
    .filter((category) => buckets.has(category.id))
    .sort(compareCategories)
    .map((category) => ({ id: category.id, name: category.name, rows: buckets.get(category.id)! }));
  const uncategorized = buckets.get(null);
  if (uncategorized?.length) groups.push({ id: null, name: t("未分类"), rows: uncategorized });
  return groups;
}

/** 要不要分小组显示：只有一个「未分类」小组（或者没有行）时照旧平铺，不加标题。 */
export function groupedByCategory(groups: CategoryGroup[]): boolean {
  return groups.some((group) => group.id !== null);
}

export interface HomeGroups {
  searching: boolean;
  pins: ConversationEntry[];
  /** 等你处理节按最近活跃提上来的助手和群。 */
  attention: ConversationEntry[];
  /** 助手一节剩下的助手（群不混在这里，见 groupRows）。 */
  rows: ConversationEntry[];
  /** 群聊一节：没置顶、也不在等你处理里的群，排序规则和助手一样。 */
  groupRows: ConversationEntry[];
  /** 助手一节：按分类分好的小组（只有一个「未分类」小组时调用方平铺）。 */
  assistantGroups: CategoryGroup[];
  /** 群聊一节：按群分类分好的小组。 */
  groupSections: CategoryGroup[];
  hidden: AssistantSummary[];
  asks: Approval[];
  live: Job[];
  recent: Job[];
  routines: Routine[];
  /** 任务一节：进行中的在前，最近结束的接在后。 */
  tasks: Job[];
  /** 一组内容都没有：用虚线框占位。 */
  empty: boolean;
}

/**
 * 首页：置顶下面依次是等你处理、助手、群聊、任务、定时任务。
 * 助手和群分成两节（各自排序），群不会混在助手列表里。
 * 搜索时只列匹配的助手和群，其它组全隐藏。
 */
export function homeGroups(s: HomeSource, now = Date.now()): HomeGroups {
  const searching = s.query.trim().length > 0;
  const filter: HomeFilter = searching ? "all" : s.homeFilter ?? "all";
  const order: HomeOrder = s.homeOrder ?? "recent";
  const since = new Date(now - RECENT_MS).toISOString();
  const jobs = Object.values(s.jobs);
  const all = conversations(s.assistants ?? [], s.groups ?? [], s.groupPrefs ?? {}, s.approvals ?? {}, s.assistantTopics ?? []);
  const pins = pinList(all, s.query);
  const approvals = Object.values(s.approvals);
  const delegations = Object.values(s.delegations ?? {});
  const attention: ConversationEntry[] = [];
  const remaining: ConversationEntry[] = [];
  const running = new Set<ConversationEntry>();
  for (const row of all) {
    if (row.pinned || !matches(row, s.query)) continue;
    let needsUser: boolean;
    if (row.kind === "group") {
      if (row.g.busy.length) running.add(row);
      needsUser = Boolean(row.g.waiting || (!row.g.busy.length && row.g.unread > 0));
    } else {
      const status = assistantStatus(row.a, jobs, approvals, delegations);
      if (status === "执行中" || status === "排队中") running.add(row);
      needsUser = !searching && needsAttention(row.a, status, jobs, delegations);
    }
    if (!searching && needsUser) attention.push(row);
    else remaining.push(row);
  }
  attention.sort(byLast);
  const byRecent = (a: ConversationEntry, b: ConversationEntry) =>
    Number(running.has(b)) - Number(running.has(a)) || byLast(a, b) || a.since.localeCompare(b.since) || a.id.localeCompare(b.id);
  const sortRows = (items: ConversationEntry[]) => [...items].sort(order === "custom" && !searching ? byListOrder : byRecent);
  // 先按同一套规则排好，再拆成助手、群聊两节（「固定顺序」的位置两节共用一条数轴）
  const visible = sortRows(remaining.filter((row) => !row.hidden));
  const rows = visible.filter((row): row is Extract<ConversationEntry, { kind: "assistant" }> => row.kind === "assistant");
  const groupRows = visible.filter((row): row is Extract<ConversationEntry, { kind: "group" }> => row.kind === "group");
  const hidden = remaining.filter((row): row is Extract<ConversationEntry, { kind: "assistant" }> => row.kind === "assistant" && row.hidden).map((row) => row.a);
  // 分类只影响显示：分好组后组内仍是上面那套排序，未分类永远排最后
  const categories = s.categories ?? { assistants: [], groups: [] };
  const assistantGroups = categoryGroups(rows, categoriesOf(categories, "assistant"));
  const groupSections = categoryGroups(groupRows, categoriesOf(categories, "group"));
  const asks: Approval[] = searching
    ? []
    : approvals
        .filter((a) => a.status === "pending" && a.source !== "job")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const live = searching ? [] : jobs.filter(isLive).sort(byStarted);
  const recent = searching
    ? []
    : jobs
        .filter((j) => !isLive(j) && (j.endedAt ?? j.createdAt) > since)
        .sort(byEnded)
        .slice(0, RECENT);
  const routines = searching ? [] : s.routines.filter((r) => r.active).sort((a, b) => minuteOfDay(a) - minuteOfDay(b));
  const assistantsTab = filter === "all" || filter === "assistants";
  const groupsTab = filter === "all" || filter === "groups";
  // 等你处理：全部、助手两档照旧把助手和群都提上来，群聊这档只提群
  const filteredAttention = assistantsTab ? attention : filter === "groups" ? attention.filter((row) => row.kind === "group") : [];
  const filteredRows = assistantsTab ? rows : [];
  const filteredGroups = groupsTab ? groupRows : [];
  const filteredHidden = assistantsTab ? hidden : [];
  // 任务和定时任务只在「全部 / 任务 / 定时任务」三档里出现
  const noTasks = filter === "routines" || filter === "assistants" || filter === "groups";
  const filteredLive = noTasks ? [] : live;
  const filteredRecent = noTasks ? [] : recent;
  const tasks = noTasks ? [] : [...filteredLive, ...filteredRecent];
  const filteredRoutines = filter === "jobs" || filter === "assistants" || filter === "groups" ? [] : routines;
  const categoryHasContent = searching
    ? Boolean(filteredRows.length || filteredGroups.length || filteredHidden.length)
    : filter === "assistants"
      ? Boolean(filteredAttention.length || filteredRows.length || filteredHidden.length)
      : filter === "groups"
        ? Boolean(filteredAttention.length || filteredGroups.length)
        : filter === "jobs"
          ? tasks.length > 0
          : filter === "routines"
            ? filteredRoutines.length > 0
            : Boolean(filteredAttention.length || filteredRows.length || filteredGroups.length || filteredHidden.length || tasks.length || filteredRoutines.length);
  const empty = !categoryHasContent;
  return { searching, pins, attention: filteredAttention, rows: filteredRows, groupRows: filteredGroups, assistantGroups, groupSections, hidden: filteredHidden, asks, live: filteredLive, recent: filteredRecent, tasks, routines: filteredRoutines, empty };
}
