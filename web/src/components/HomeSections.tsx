// 首页各组：等你处理、助手、任务、定时任务。
// 手机首页（Mobile）和桌面左栏（Sidebar）共用这一份，筛选规则在 ../home.ts，
// 两边的头部（我的 / 搜索框 / 新建）各自保留。
import { memo, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { t } from "../../../shared/i18n.ts";
import type { CategoryKind } from "../../../shared/categories.ts";
import type { AssistantSummary, AssistantTopicSummary, GroupSummary, Job } from "../../../shared/types.ts";
import { plainText } from "../../../shared/plain-text.ts";
import { contextWatchIds, fullContextIds, groupedByCategory, homeGroups, lastEndedMark, type AssistantRowData, type CategoryGroup, type ConversationEntry, type FoldableSection, type HomeOrder } from "../home.ts";
import { peekContextUsage } from "../context-usage.ts";
import { assistantStatus } from "../sidebar-data.ts";
import { Icon } from "../icons.tsx";
import { AssistantAvatar, type AvatarMark } from "../sprites.tsx";
import { rowId, useRows } from "../motion.ts";
import { assistantSessionKey, closePanelPages, getState, openAssistant, openAssistantTopic, openAssistants, openJob, openJobs, openRoutine, select, selectGroup, setHomeFilter, setHomeFolded, setHomeOrder, shallow, useAppSelect, type State } from "../store.ts";
import { cronText, fmtElapsed, fmtList } from "../util.ts";
import { useAssistantMenu } from "./AssistantMenu.tsx";
import { useRowToPin, type PinDragTarget } from "./PinDrag.ts";
import { useRowPicked } from "./row-picked.ts";
import { JOB_STATUS, StatusTag, jobStatusMeta } from "./status-meta.tsx";
import { Empty } from "./Empty.tsx";
import { activityParts } from "../activity-parts.ts";
import { GroupRow } from "./Groups.tsx";
import { NewGroupDialog } from "./GroupCreate.tsx";
import { ContextBadge, useContextUsageWatch } from "./ContextBadge.tsx";
import { CategoryAreaMenu, NewCategoryDialog, categoryKindLabel } from "./Categories.tsx";

/** 行里的状态只看这几份数据：切页、打开别的对话都不牵动首页这些行。 */
type StatusSource = Pick<State, "jobs" | "approvals" | "delegations"> & Partial<Pick<State, "assistantTopics">>;
const pickStatus = (s: State): StatusSource => ({
  assistantTopics: s.assistantTopics,
  jobs: s.jobs,
  approvals: s.approvals,
  delegations: s.delegations,
});
const pickJobs = (s: State) => ({ jobs: s.jobs });

/** 首页那一份：分组要的数据。桌面上才关心当前选中谁（高亮用），手机上不带，切页就不重画。 */
type HomeSlice = Pick<State, "assistants" | "assistantTopics" | "groups" | "groupPrefs" | "categories" | "jobs" | "approvals" | "delegations" | "routines" | "query" | "tick" | "homeFilter" | "homeOrder" | "homeFolded" | "sel" | "gsel" | "locale">;
const homeSlice = (s: State, marks: boolean): HomeSlice => ({
  assistants: s.assistants,
  assistantTopics: s.assistantTopics,
  groups: s.groups,
  groupPrefs: s.groupPrefs,
  categories: s.categories,
  jobs: s.jobs,
  approvals: s.approvals,
  delegations: s.delegations,
  routines: s.routines,
  query: s.query,
  tick: s.tick,
  locale: s.locale,
  homeFilter: s.homeFilter,
  homeOrder: s.homeOrder,
  homeFolded: s.homeFolded,
  sel: marks ? s.sel : null,
  gsel: marks ? s.gsel : null,
});
const pickHome = (s: State) => homeSlice(s, false);
const pickHomeMarked = (s: State) => homeSlice(s, true);

/** A row gets its busy state and badge from the same status snapshot. */
function useRowStatus(a: AssistantSummary): { busy: boolean; mark?: AvatarMark } {
  const s = useAppSelect(pickStatus, shallow);
  return useMemo(() => {
    const jobs = Object.values(s.jobs);
    const approvals = Object.values(s.approvals);
    const delegations = Object.values(s.delegations);
    const topicBusy = a.topics && s.assistantTopics?.some((topic) => topic.assistantId === a.id && topic.busy);
    const status = assistantStatus(topicBusy ? { ...a, busy: true } : a, jobs, approvals, delegations);
    const busy = status !== "空闲";
    if (status === "等你确认") return { busy, mark: "ask" };
    const last = a.unread ? lastEndedMark(a, jobs, delegations) : undefined;
    return { busy, mark: last === "stuck" ? "stuck" : busy ? "busy" : last };
  }, [s, a]);
}

export function Pin({
  a,
  sel,
  size = 52,
  drag,
}: {
  a: AssistantSummary;
  sel?: boolean;
  size?: number;
  /** 置顶头像可以按住拖着换位置：指针事件挂这里，拖完跟的那次点击不打开对话 */
  drag?: Pick<PinDragTarget, "handlers" | "takeMoved">;
}) {
  const menu = useAssistantMenu(a);
  const { busy, mark } = useRowStatus(a);
  // 长按弹出的底部面板开着时，这一格是选中的：描一圈、略微缩一点
  const picked = useRowPicked(a.id);
  // 长按弹菜单和拖动换位置都要 pointerdown：两个都调，别用一个把另一个盖掉
  return (
    <button
      className={`pin${sel ? " sel" : ""}${picked ? " picked" : ""}`}
      onPointerDown={(e) => {
        menu.handlers.onPointerDown(e);
        drag?.handlers.onPointerDown(e);
      }}
      onContextMenu={menu.handlers.onContextMenu}
      onPointerMove={menu.handlers.onPointerMove}
      onPointerUp={menu.handlers.onPointerUp}
      onPointerCancel={menu.handlers.onPointerCancel}
      onClick={() => {
        if (drag?.takeMoved() || menu.takeHeld()) return;
        void openAssistant(a.id);
      }}
    >
      {drag ? <Icon name="grip" size={14} className="grip" /> : null}
      <AssistantAvatar
        assistant={a}
        size={size}
        live
        interactive
        draggable={false}
        follow
        motion={busy && !sel ? "think" : undefined}
        mark={mark}
      />
      <div className="nm">{a.name}</div>
      <div className="sub">{a.duty}</div>
    </button>
  );
}

/** 置顶只有一两个时放大、整体居中；三个起每行三个，最后一行不满也居中。 */
export function pinLayout(count: number): { cls: string; size: number } {
  if (count === 1) return { cls: " n1", size: 72 };
  if (count === 2) return { cls: " n2", size: 62 };
  return { cls: "", size: 52 };
}

const ROW_DEFAULT_LOOK = [11, -7] as const;

/** 桌面左栏「最近」只放这么多位；全部助手在总览页里。 */
export const SIDEBAR_RECENT = 5;

export function AssistantRow({
  a,
  sel,
  size = 42,
  onClick,
  reorder = false,
  allowPin = true,
  flash = false,
}: {
  a: AssistantRowData;
  sel?: boolean;
  size?: number;
  onClick?: () => void;
  reorder?: boolean;
  allowPin?: boolean;
  /** 刚点了「上下文快满了」的汇总提示：这一行闪一下 */
  flash?: boolean;
}) {
  const rowRef = useRef<HTMLButtonElement>(null);
  const menu = useAssistantMenu(a);
  const { busy, mark } = useRowStatus(a);
  // 长按弹出的底部面板开着时，这一行是选中的：整行提亮、描边、轻微缩进
  const picked = useRowPicked(a.id);
  // 没置顶的才能往上拖进置顶区（收起的助手也算日常这一组）
  const toPin = useRowToPin(a, reorder);
  return (
    <button
      ref={rowRef}
      className={`list-row home-row${sel ? " sel" : ""}${picked ? " picked" : ""}${flash ? " ctx-flash" : ""}${allowPin && !a.pinned ? " can-pin" : ""}${reorder && allowPin && !a.pinned ? " reorderable" : ""}`}
      data-row={allowPin && !a.pinned && !a.hidden ? a.id : undefined}
      {...menu.handlers}
      onPointerDown={(e) => {
        menu.handlers.onPointerDown(e);
        if (allowPin && !a.pinned) toPin.onPointerDown(e);
      }}
      onClick={() => {
        if ((allowPin && toPin.takeMoved()) || menu.takeHeld()) return;
        if (onClick) onClick();
        else void openAssistant(a.id);
      }}
    >
      <AssistantAvatar
        assistant={a}
        size={size}
        live
        interactive={false}
        draggable={false}
        follow
        followZone={rowRef}
        defaultLook={ROW_DEFAULT_LOOK}
        motion={busy && !sel ? "think" : undefined}
        mark={mark}
      />
      <div className="main">
        <div className="l1">
          <span className="nm">{a.name}</span>
          <ContextBadge assistantId={a.id} />
          <span className="tm">{fmtList(a.last?.at)}</span>
        </div>
        <div className="pv">{a.last ? plainText(a.last.text) : a.duty}</div>
      </div>
      {allowPin && !a.pinned ? <Icon name="grip" size={14} className="grip" /> : null}
      {toPin.ghost ? createPortal(
        <div className={`pin-ghost${toPin.ghost.over ? " over" : ""}`} style={{ left: toPin.ghost.x, top: toPin.ghost.y }}>
          <AssistantAvatar assistant={a} size={40} />
          <span>{toPin.ghost.over ? t("松手置顶") : a.name}</span>
        </div>,
        document.body,
      ) : null}
    </button>
  );
}

/** 群里派的任务在哪：「群名」，话题里的是「群名 · 话题名」；群已经不在了就不写。 */
function placeOf(groups: GroupSummary[], gid: string | undefined): string {
  const place = gid ? groups.find((g) => g.id === gid) : undefined;
  if (!place) return "";
  const parent = place.parentId ? groups.find((g) => g.id === place.parentId) : undefined;
  return parent ? `${parent.name} · ${place.name}` : place.name;
}

/** 进行中的任务：哪个助手的、在哪个群（话题），正在做哪一步（最近一行活动）。 */
function liveText(job: Job, owner: AssistantSummary | undefined, groups: GroupSummary[]): string {
  const last = job.activity.at(-1);
  return [owner?.name, placeOf(groups, job.groupId), last ? activityParts(last).join(" ") : ""].filter(Boolean).join(" · ");
}

/**
 * 点首页的任务行：先进这个任务所在的地方——群里派的进那个群（话题），助手话题进那个话题，否则进助手的对话，
 * 手机上就是对话页；再展开任务详情。都不在了就只开详情。
 */
function openJobRow(job: Job, owner: AssistantSummary | undefined, groups: GroupSummary[], assistantTopics: AssistantTopicSummary[]) {
  const before = getState();
  const currentKey = before.gsel ?? (before.sel ? assistantSessionKey(before.sel, before.tsel) : null);
  const targetKey = job.groupId ?? assistantSessionKey(job.assistantId, job.topicId);
  const switching = targetKey !== currentKey;
  closePanelPages();
  if (job.groupId && groups.some((g) => g.id === job.groupId)) void selectGroup(job.groupId, true, false, true);
  else if (job.topicId && assistantTopics.some((topic) => topic.id === job.topicId && topic.assistantId === job.assistantId)) void openAssistantTopic(job.assistantId, job.topicId, true);
  else if (owner) void select(job.assistantId);
  const approval = Object.values(before.approvals).find((item) => item.status === "pending" && item.jobId === job.id);
  openJob(job.id, undefined, switching, approval?.id);
}

/**
 * 任务行：右边一列是时间和状态，分别和左边标题、摘要的基线对齐（见 styles.css 的 .row.job）；
 * 左边第二行只放一行摘要，占满宽度。
 */
function JobRow({
  job,
  owner,
  time,
  text,
  size,
  onClick,
  moving,
}: {
  job: Job;
  owner: AssistantSummary | undefined;
  moving?: boolean;
  time: string;
  text: string;
  size: number;
  onClick: () => void;
}) {
  const s = useAppSelect(pickJobs, shallow);
  return (
    <button className="list-row home-row job" onClick={onClick}>
      <Face owner={owner} size={size} moving={moving} />
      <span className="nm">{job.routineId ? <Icon name="clock" size={14} /> : null}{job.title}</span>
      <span className="tm">{time}</span>
      <span className="pv">{plainText(text)}</span>
      <StatusTag meta={jobStatusMeta(job, s.jobs)} />
    </button>
  );
}

function HomeFilters({ filter }: { filter: State["homeFilter"] }) {
  const options: { value: State["homeFilter"]; label: string }[] = [
    { value: "all", label: t("全部") },
    { value: "assistants", label: t("助手") },
    { value: "groups", label: t("群聊") },
    { value: "jobs", label: t("任务") },
    { value: "routines", label: t("定时任务") },
  ];
  return (
    <div className="home-filters" role="tablist" aria-label={t("首页筛选")}>
      {options.map((option) => (
        <button
          key={option.value}
          className={`home-filter${filter === option.value ? " on" : ""}`}
          role="tab"
          aria-selected={filter === option.value}
          onClick={() => setHomeFilter(option.value)}
        >
          {filter === option.value ? <span className="home-filter-bg" aria-hidden="true" /> : null}
          <span className="home-filter-label">{option.label}</span>
        </button>
      ))}
    </div>
  );
}

function ConversationRows({ rows, size, assistantId, groupId, reorder, allowPin, flash }: { rows: ConversationEntry[]; size: number; assistantId?: string; groupId?: string; reorder: boolean; allowPin: boolean; flash?: readonly string[] }) {
  const animated = useRows(rows, rowId);
  return <>{animated.map(({ item: row, key, state }) => <div key={key} className={`home-row-wrap ${state}`}>
    {row.kind === "assistant"
      ? <AssistantRow a={row.a} size={size} sel={row.id === assistantId} reorder={reorder} allowPin={allowPin} flash={Boolean(flash?.includes(row.id))} />
      : <GroupRow g={row.g} size={size} sel={row.id === groupId} reorder={reorder} allowPin={allowPin} />}
  </div>)}</>;
}

/** 一节可以点标题收起：折叠时标题右边显示条数，收起/展开用 .expand 的高度过渡。 */
function Section({ title, more, fold, onContextMenu, children }: { title: string; more?: ReactNode; fold?: { open: boolean; count: number; onToggle: () => void }; onContextMenu?: (event: ReactMouseEvent) => void; children: ReactNode }) {
  return (
    <>
      <div className="gt">
        {fold ? (
          <button
            className="gt-fold"
            aria-expanded={fold.open}
            title={fold.open ? t("收起这一节") : t("展开这一节")}
            onClick={fold.onToggle}
          >
            <span>{title}</span>
            {fold.open ? null : <span className="gt-count">{fold.count}</span>}
            <Icon name="down" size={13} className={`gt-arrow${fold.open ? "" : " folded"}`} />
          </button>
        ) : <span>{title}</span>}
        {more}
      </div>
      {fold ? (
        <div className={`expand${fold.open ? " open" : ""}`} inert={!fold.open}>
          <div onContextMenu={onContextMenu}>{children}</div>
        </div>
      ) : onContextMenu ? <div onContextMenu={onContextMenu}>{children}</div> : children}
    </>
  );
}

/**
 * 分类小组的标题：和「助手」「任务」两节同一套折叠交互（.gt-fold），
 * 名字后面一直带数量（组里有几个）。
 */
function CategoryHeading({ group, open, onToggle }: { group: CategoryGroup; open: boolean; onToggle: () => void }) {
  return (
    <div className="gt cat">
      <button className="gt-fold" aria-expanded={open} title={open ? t("收起这一节") : t("展开这一节")} onClick={onToggle}>
        <span>{group.name}</span>
        <span className="gt-count">{group.rows.length}</span>
        <Icon name="down" size={13} className={`gt-arrow${open ? "" : " folded"}`} />
      </button>
    </div>
  );
}

function Face({ owner, size, moving }: { owner: AssistantSummary | undefined; size: number; moving?: boolean }) {
  if (!owner) return <span style={{ width: size, flex: "none" }} />;
  return <AssistantAvatar assistant={owner} size={size} petState={moving ? "thinking" : undefined} />;
}

/** 空的那一组显示提示（可以带一个入口按钮）。 */
function Slot({ title, text, action }: { title: string; text: string; action?: { label: string; onClick: () => void } }) {
  return (
    <Section title={title}>
      <Empty action={action}>{text}</Empty>
    </Section>
  );
}

/**
 * 「最近活跃 / 固定顺序」和编辑把手：助手、群聊两节共用同一份顺序，
 * 只出现在当前能看见的第一节标题右边，避免两个标题各挂一个。
 */
function OrderBar({ order, editing, onEdit }: { order: HomeOrder; editing: boolean; onEdit: (editing: boolean) => void }) {
  return (
    <span className="home-order-bar">
      {order === "custom" ? (
        <button className={`more home-edit${editing ? " on" : ""}`} onClick={() => onEdit(!editing)}>{editing ? t("完成") : t("编辑")}</button>
      ) : null}
      <button className="more home-order" onClick={() => { onEdit(false); setHomeOrder(order === "recent" ? "custom" : "recent"); }}>
        <Icon name="updown" size={12} />{order === "recent" ? t("最近活跃") : t("固定顺序")}
      </button>
    </span>
  );
}

/**
 * 置顶下面那一串（等你处理、助手、群聊、任务、定时任务；收起的助手默认折起来，和手机一样）。
 * 行高（size）按各边的列表来：手机 36，桌面左栏 42。
 * markSel 只在桌面用：高亮当前打开的助手或群。
 */
export const HomeSections = memo(function HomeSections({ size = 42, markSel = false, recentOnly = false, allEntry = false }: { size?: number; markSel?: boolean; recentOnly?: boolean; allEntry?: boolean }) {
  const s = useAppSelect(markSel ? pickHomeMarked : pickHome, shallow);
  const [folded, setFolded] = useState(true);
  // 分类小组各自收起/展开（key 是「类型:id」）；只记在这次打开里，和两节的折叠同一套交互
  const [catFolded, setCatFolded] = useState<Record<string, boolean>>({});
  // 列表空白处右键弹的「新建分类」菜单：记下是哪一节的类型和弹在哪
  const [areaMenu, setAreaMenu] = useState<{ kind: CategoryKind; x: number; y: number } | null>(null);
  // 节标题右边「＋分类」直接开的对话框：记下建的是哪一节的分类
  const [newCat, setNewCat] = useState<CategoryKind | null>(null);
  // 固定顺序下点「编辑」才出拖动把手：平时手指在列表上是滚动
  const [editing, setEditing] = useState(false);
  // 群聊空态里的「建群」：用的是左上角「+」菜单里的同一个对话框
  const [creating, setCreating] = useState(false);
  const g = useMemo(() => homeGroups(s), [s]);
  const filter = g.searching ? "all" : s.homeFilter ?? "all";
  const order = s.homeOrder ?? "recent";
  const owner = (id: string) => s.assistants.find((a) => a.id === id);
  // 分类小组：搜索时全展开（不然命中的行看不见），其余时候点标题切
  const catKey = (kind: CategoryKind, id: string | null) => `${kind}:${id ?? ""}`;
  const catOpen = (kind: CategoryKind, id: string | null) => g.searching || !catFolded[catKey(kind, id)];
  const toggleCat = (kind: CategoryKind, id: string | null) => setCatFolded((v) => ({ ...v, [catKey(kind, id)]: !v[catKey(kind, id)] }));
  // 列表空白处右键：按这一节的类型建分类；点在行、按钮、小标题上不算空白
  const blankMenu = (kind: CategoryKind) => (event: ReactMouseEvent) => {
    if ((event.target as HTMLElement).closest("button, a, input, textarea, select, .home-row, .gt, .fold")) return;
    event.preventDefault();
    setAreaMenu({ kind, x: event.clientX, y: event.clientY });
  };
  // 节标题右边的「＋分类」：手机上长按空白处不可靠，给一个看得见的入口，建的是这一节的分类。
  // 它不在折叠按钮里面：这一下只开对话框，再 stopPropagation 一次，免得连带收/展开整节
  const newCatButton = (kind: CategoryKind) => {
    const label = t("新建{kind}", { kind: categoryKindLabel(kind) });
    return (
      <button
        type="button"
        className="more gt-newcat"
        aria-label={label}
        title={label}
        onClick={(event) => {
          event.stopPropagation();
          setNewCat(kind);
        }}
      >
        <Icon name="plus" size={12} />
        <span className="gt-newcat-text">{t("分类")}</span>
      </button>
    );
  };
  // 标题行右边一组：先「＋分类」，再原来的排序条（有的话）
  const headMore = (kind: CategoryKind, bar?: ReactNode) => (
    <span className="gt-actions">
      {newCatButton(kind)}
      {bar}
    </span>
  );
  const renderRows = (rows: ConversationEntry[]) => (
    <ConversationRows rows={rows} size={size} assistantId={markSel ? s.sel ?? undefined : undefined} groupId={markSel ? s.gsel ?? undefined : undefined} reorder={order === "custom" && editing} allowPin flash={flash} />
  );
  // 有分类就分小组：每组一个可折叠标题（名字 + 数量），「未分类」永远在最后；
  // 所有行都没分类时照旧平铺，不显示「未分类」标题
  const renderCategorized = (kind: CategoryKind, groups: CategoryGroup[], flat: ConversationEntry[]) =>
    groupedByCategory(groups)
      ? groups.map((group) => {
          const open = catOpen(kind, group.id);
          return (
            <div className="home-cat" key={catKey(kind, group.id)}>
              <CategoryHeading group={group} open={open} onToggle={() => toggleCat(kind, group.id)} />
              <div className={`expand${open ? " open" : ""}`} inert={!open}>
                <div>{renderRows(group.rows)}</div>
              </div>
            </div>
          );
        })
      : renderRows(flat);
  const showHidden = !folded || g.searching;
  // 顺序控件只挂在能看见的第一节：有助手就先挂在助手，没有助手就挂到群聊
  const assistantsShown = (filter === "all" || filter === "assistants") && Boolean(g.rows.length || g.hidden.length);
  const orderBar = <OrderBar order={order} editing={editing} onEdit={setEditing} />;
  // 折叠只认本机记下的那份（筛选到这一档时 store 已经把它展开了）；搜索时展开，不然命中的行看不见
  const remembered = s.homeFolded ?? {};
  const foldOf = (section: FoldableSection, count: number) => g.searching ? undefined : {
    open: !remembered[section],
    count,
    onToggle: () => setHomeFolded(section, !remembered[section]),
  };
  // 助手一节收起时不再挂「最近活跃 / 编辑」：行都不在，那几个控件没东西可作用
  const assistantsFolded = !g.searching && Boolean(remembered.assistants);
  // 桌面左栏只放最近用的几个（全部在「助手总览」里）；搜索时照旧列出所有命中的
  const recentRows = recentOnly && !g.searching ? g.rows.slice(0, SIDEBAR_RECENT) : g.rows;
  const showHiddenRows = !recentOnly && Boolean(g.hidden.length) && !g.searching;
  const allAssistantsEntry = (recentOnly || allEntry) && !g.searching ? (
    <button type="button" className="side-all" onClick={openAssistants}>
      <Icon name="table" size={15} />
      <span>{t("全部助手")}</span>
      <span className="cnt">{s.assistants.filter((a) => !a.hidden).length}</span>
    </button>
  ) : null;

  // 上下文占用：只盯看得见的助手行（最近活跃的前几个，见 home.ts 的 contextWatchIds），
  // 群里没有这个说法；取数在 ContextBadge 那边统一排队（60 秒内不重复取）
  const visibleAssistants = useMemo(() => [...g.attention, ...g.rows], [g]);
  const watchIds = useMemo(() => contextWatchIds(visibleAssistants), [visibleAssistants]);
  useContextUsageWatch(watchIds);
  // 85% 以上的：顶上给一行汇总，点它滚到那几行闪一下
  const fullIds = fullContextIds(visibleAssistants, (id) => peekContextUsage(id)?.percent);
  const [flash, setFlash] = useState<readonly string[]>([]);
  useEffect(() => {
    if (!flash.length) return;
    document.querySelector<HTMLElement>(".home-row.ctx-flash")?.scrollIntoView({ behavior: "smooth", block: "center" });
    const timer = window.setTimeout(() => setFlash([]), 1600);
    return () => window.clearTimeout(timer);
  }, [flash]);
  const jumpToFull = () => {
    if (assistantsFolded) setHomeFolded("assistants", false);
    setFlash(fullIds);
  };

  return (
    <>
      {!g.searching ? <HomeFilters filter={filter} /> : null}

      {/* 上下文快满了：平时不占位置，有一个 85% 以上的才出现；点一下滚到那几行并闪一下 */}
      {(filter === "all" || filter === "assistants") && fullIds.length ? (
        <button className="home-ctx-alert" onClick={jumpToFull}>
          <Icon name="alert" size={14} />
          <span>{t("{n} 个助手上下文快满了", { n: fullIds.length })}</span>
        </button>
      ) : null}

      {(filter === "all" || filter === "assistants" || filter === "groups") && g.attention.length ? (
        <Section title={t("等你处理")}>
          <ConversationRows rows={g.attention} size={size} assistantId={markSel ? s.sel ?? undefined : undefined} groupId={markSel ? s.gsel ?? undefined : undefined} reorder={false} allowPin={false} flash={flash} />
        </Section>
      ) : null}

      {(filter === "all" || filter === "assistants") && (g.rows.length || g.hidden.length) ? (
        <Section
          title={recentOnly ? t("最近") : t("助手")}
          more={headMore("assistant", assistantsFolded || recentOnly ? undefined : orderBar)}
          fold={foldOf("assistants", recentRows.length + (showHiddenRows ? g.hidden.length : 0))}
          onContextMenu={blankMenu("assistant")}
        >
          {recentOnly && !g.searching ? renderRows(recentRows) : renderCategorized("assistant", g.assistantGroups, g.rows)}
          {showHiddenRows ? (
            <button className="fold" onClick={() => setFolded((v) => !v)}>
              <span>{t("收起的助手")}</span>
              <span>
                {g.hidden.length}
                <Icon name={folded ? "chev" : "down"} size={13} />
              </span>
            </button>
          ) : null}
          <div className={`expand${showHidden ? " open" : ""}`} inert={!showHidden}>
            <div>
              {showHiddenRows ? g.hidden.map((a) => <AssistantRow key={a.id} a={a} size={size} sel={markSel && a.id === s.sel} reorder={order === "custom" && editing} />) : null}
            </div>
          </div>
        </Section>
      ) : null}
      {/* 「全部助手」入口不跟着这一节折叠：收起了最近，也还能进总览 */}
      {(filter === "all" || filter === "assistants") && (g.rows.length || g.hidden.length) ? allAssistantsEntry : null}

      {/* 群聊单独一节：头像、成员数、最后活动时间、未读/待处理标记都和置顶那排一致，行高和助手行一样 */}
      {(filter === "all" || filter === "groups") && g.groupRows.length ? (
        <Section title={t("群聊")} more={headMore("group", assistantsShown ? undefined : orderBar)} onContextMenu={blankMenu("group")}>
          {renderCategorized("group", g.groupSections, g.groupRows)}
        </Section>
      ) : null}

      {(filter === "all" || filter === "jobs") && g.tasks.length ? (
        <Section
          title={t("任务")}
          more={<button className="more" onClick={() => openJobs()}>{t("全部")}</button>}
          fold={foldOf("jobs", g.tasks.length)}
        >
          {g.tasks.map((job) => {
            const live = job.status === "running" || job.status === "queued" || job.status === "waiting";
            return (
              <JobRow
                key={job.id}
                job={job}
                owner={owner(job.assistantId)}
                moving={false}
                time={fmtList(live ? job.startedAt ?? job.createdAt : job.endedAt ?? job.createdAt)}
                text={live ? liveText(job, owner(job.assistantId), s.groups) : job.summary || job.statusReason || ""}
                size={size}
                onClick={() => openJobRow(job, owner(job.assistantId), s.groups, s.assistantTopics ?? [])}
              />
            );
          })}
        </Section>
      ) : null}

      {(filter === "all" || filter === "routines") && g.routines.length ? (
        <Section title={t("定时任务")}>
          {g.routines.map((r) => {
            const run = r.runs[0];
            return (
              <button
                className="list-row home-row"
                key={r.id}
                onClick={() => {
                  closePanelPages();
                  if (r.groupId && s.groups.some((group) => group.id === r.groupId)) void selectGroup(r.groupId, true, false, true);
                  else if (r.topicId && (s.assistantTopics ?? []).some((topic) => topic.id === r.topicId && topic.assistantId === r.assistantId)) void openAssistantTopic(r.assistantId, r.topicId, true);
                  else void select(r.assistantId);
                  openRoutine(r.id);
                }}
              >
                <Face owner={owner(r.assistantId)} size={size} />
                <div className="main">
                  <div className="l1">
                    <span className="nm">{r.name}</span>
                    <span className="tm">{cronText(r.schedules[0] ?? "")}</span>
                  </div>
                  <div className="pv">
                    {run ? <>{t("上次运行")} {fmtList(run.at)} · {run.status === "handed" ? t("交给群主") : <StatusTag meta={JOB_STATUS[run.status]} />}</> : t("尚未运行")}
                  </div>
                </div>
              </button>
            );
          })}
        </Section>
      ) : null}

      {g.empty ? (
        filter === "assistants" ? <Slot title={t("助手")} text={t("助手会显示在这里")} />
          : filter === "groups" ? <Slot title={t("群聊")} text={t("还没有群聊")} action={{ label: t("建群"), onClick: () => setCreating(true) }} />
          : filter === "jobs" ? <Slot title={t("任务")} text={t("分派的任务会显示在这里")} />
            : filter === "routines" ? <Slot title={t("定时任务")} text={t("定时任务会显示在这里")} />
              : <>
                <Slot title={t("任务")} text={t("分派的任务会显示在这里")} />
                <Slot title={t("定时任务")} text={t("定时任务会显示在这里")} />
              </>
      ) : null}

      {creating ? <NewGroupDialog onClose={() => setCreating(false)} /> : null}
      {newCat ? <NewCategoryDialog kind={newCat} onClose={() => setNewCat(null)} /> : null}
      {areaMenu ? <CategoryAreaMenu kind={areaMenu.kind} x={areaMenu.x} y={areaMenu.y} onClose={() => setAreaMenu(null)} /> : null}
    </>
  );
});
