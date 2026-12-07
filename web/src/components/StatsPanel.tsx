// 使用统计：知识库条目被检索命中 / 被读取、技能被加载的情况。
// 数字来自 GET /api/knowledge/stats、GET /api/skills/stats；这里只做排序、空态和展示。
import { useEffect, useState } from "react";
import type {
  KnowledgeCollectionStats,
  KnowledgeRecentSearch,
  KnowledgeStatsView,
  KnowledgeTopEntry,
  SkillRecentLoad,
  SkillStatsItem,
  SkillStatsView,
} from "../../../shared/stats.ts";
import { SKILL_RECENT_VIEW } from "../../../shared/stats.ts";
import type { AssistantSummary, GroupSummary } from "../../../shared/types.ts";
import { currentLocale, t } from "../../../shared/i18n.ts";
import { DelayedText, Empty } from "./Empty.tsx";
import { Group } from "./SettingsParts.tsx";
import { Icon } from "../icons.tsx";
import { fmtWhen } from "../util.ts";
import { loadKnowledgeStats, loadSkillStats, resetStats, useApp } from "../store.ts";
import { openKnowledgeCitation } from "./Markdown.tsx";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 统计里的时间：今年的用「今天 12:05 / 10月30日 09:00」，跨年的带上年份。 */
export function statWhen(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  if (d.getFullYear() === now.getFullYear()) return fmtWhen(iso, now);
  return new Intl.DateTimeFormat(currentLocale() === "en" ? "en-US" : "zh-CN", { year: "numeric", month: "short", day: "numeric" }).format(d);
}

/** 四个大数字里的一格。 */
export interface StatCard {
  key: string;
  label: string;
  value: string;
  /** 数字下面那行小字。 */
  hint?: string;
  /** 要处理的数（零命中、从没加载过）用警告色。 */
  warn?: boolean;
}

/** 大数字带千位分隔：12345 写成 12,345。 */
function statCount(value: number): string {
  return value.toLocaleString("en-US");
}

/* ---------------- 纯逻辑：算卡片、排序、空态 ---------------- */

/** 知识库统计的四个大数字：条目总数 / 累计命中 / 零命中条目 / 累计读取。 */
export function knowledgeCards(view: KnowledgeStatsView): StatCard[] {
  return [
    { key: "entries", label: t("条目总数"), value: statCount(view.totals.entries), hint: t("{n} 个知识库", { n: view.totals.collections }) },
    { key: "hits", label: t("累计命中"), value: statCount(view.totals.hits), hint: t("检索时被找出来的次数") },
    {
      key: "zero",
      label: t("零命中条目"),
      value: statCount(view.totals.zeroHitEntries),
      hint: t("从没被检索到，补说明或删掉"),
      warn: view.totals.zeroHitEntries > 0,
    },
    { key: "reads", label: t("累计读取"), value: statCount(view.totals.reads), hint: t("被打开或读出的次数") },
  ];
}

/** 没有条目、也没有检索记录：这时四个 0 说明不了什么，改成空态文案。 */
export function knowledgeStatsEmpty(view: KnowledgeStatsView): boolean {
  return !view.totals.entries && !view.recent.length;
}

/** 按库：命中多的在前，零命中的排最后（命中数一样时按名字）。 */
export function sortedCollections(rows: KnowledgeCollectionStats[]): KnowledgeCollectionStats[] {
  return [...rows].sort((a, b) => b.hits - a.hits || a.name.localeCompare(b.name));
}

/** 最近 7 天加载了几次；接口只给最近 50 条，到了上限说明这个数只会偏少。 */
export function recentLoads(recent: SkillRecentLoad[], now = Date.now()): { count: number; capped: boolean } {
  const since = now - 7 * 86_400_000;
  return {
    count: recent.filter((event) => Date.parse(event.at) >= since).length,
    capped: recent.length >= SKILL_RECENT_VIEW,
  };
}

/** 技能统计的四个大数字：技能总数 / 累计加载 / 从没加载过 / 最近 7 天加载。 */
export function skillCards(view: SkillStatsView, now = Date.now()): StatCard[] {
  const week = recentLoads(view.recent, now);
  return [
    { key: "skills", label: t("技能总数"), value: statCount(view.totals.skills), hint: t("本群、助手和通用都算上") },
    { key: "loads", label: t("累计加载"), value: statCount(view.totals.loads), hint: t("助手读取技能说明的次数") },
    {
      key: "never",
      label: t("从没加载过"),
      value: statCount(view.totals.neverLoaded),
      hint: t("可以考虑合并或删掉"),
      warn: view.totals.neverLoaded > 0,
    },
    {
      key: "week",
      label: t("最近 7 天加载"),
      value: statCount(week.count),
      ...(week.capped ? { hint: t("按最近 {n} 条记录算", { n: view.recent.length }) } : {}),
    },
  ];
}

/** 没有技能时统计无从谈起，改成空态文案。 */
export function skillStatsEmpty(view: SkillStatsView): boolean {
  return !view.totals.skills;
}

/** 技能的归属：通用 / 某个群 / 某个助手；名字查不到（群或助手已删）就写 id。 */
export function skillScopeText(
  skill: Pick<SkillStatsItem, "scope" | "owner">,
  groups: Pick<GroupSummary, "id" | "name">[],
  assistants: Pick<AssistantSummary, "id" | "name">[],
): string {
  if (skill.scope === "group") return t("群 · {name}", { name: groups.find((group) => group.id === skill.owner)?.name ?? skill.owner });
  if (skill.scope === "assistant") return t("助手 · {name}", { name: assistants.find((assistant) => assistant.id === skill.owner)?.name ?? skill.owner });
  return t("通用");
}

/* ---------------- 展示：四个大数字、两张明细表、两种最近记录 ---------------- */

/** 一排大数字：桌面一行四个，手机两行各两个。 */
export function StatCards({ cards }: { cards: StatCard[] }) {
  return (
    <div className="group-card stat-cards">
      {cards.map((card) => (
        <div className="stat" key={card.key}>
          <span className="k">{card.label}</span>
          <span className={card.warn ? "v warn" : "v"}>{card.value}</span>
          {card.hint ? <span className="s">{card.hint}</span> : null}
        </div>
      ))}
    </div>
  );
}

/** 每个库一行：条目数、命中次数、零命中条目数、最近命中。 */
export function CollectionStatsTable({ rows }: { rows: KnowledgeCollectionStats[] }) {
  return (
    <table className="stat-table">
      <thead>
        <tr>
          <th>{t("知识库")}</th>
          <th>{t("条目")}</th>
          <th>{t("命中")}</th>
          <th>{t("零命中")}</th>
          <th>{t("最近命中")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id} className={row.hits ? undefined : "dim"}>
            <td>{row.name}</td>
            <td>{row.entries}</td>
            <td>{row.hits}</td>
            <td>{row.zeroHitEntries}</td>
            <td>{row.lastHitAt ? statWhen(row.lastHitAt) : t("还没有")}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** 命中排行：点条目名打开那份资料。 */
export function TopEntriesTable({ rows, onOpen }: { rows: KnowledgeTopEntry[]; onOpen: (entry: KnowledgeTopEntry) => void }) {
  return (
    <table className="stat-table">
      <thead>
        <tr>
          <th>{t("条目")}</th>
          <th>{t("命中")}</th>
          <th>{t("读取")}</th>
          <th>{t("最近命中")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.entryId}>
            <td>
              <button className="stat-open" title={t("打开这份资料")} onClick={() => onOpen(row)}>{row.name}</button>
            </td>
            <td>{row.hits}</td>
            <td>{row.reads}</td>
            <td>{row.lastHitAt ? statWhen(row.lastHitAt) : t("还没有")}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** 技能列表：名字、归属、加载次数、最近加载；从没加载过的整行标灰并加「从未使用」。 */
export function SkillStatsTable({
  rows,
  groups,
  assistants,
}: {
  rows: SkillStatsItem[];
  groups: Pick<GroupSummary, "id" | "name">[];
  assistants: Pick<AssistantSummary, "id" | "name">[];
}) {
  return (
    <table className="stat-table">
      <thead>
        <tr>
          <th>{t("技能")}</th>
          <th className="stat-left">{t("归属")}</th>
          <th>{t("加载")}</th>
          <th>{t("最近加载")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.name} className={row.loads ? undefined : "dim"}>
            <td>
              {row.name}
              {row.loads ? null : <span className="stat-tag">{t("从未使用")}</span>}
            </td>
            <td className="stat-left">{skillScopeText(row, groups, assistants)}</td>
            <td>{row.loads}</td>
            <td>{row.lastLoadedAt ? statWhen(row.lastLoadedAt) : t("还没有")}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** 最近检索：时间、搜的词、命中几条；没命中的那行标黄。 */
export function RecentSearches({ rows }: { rows: KnowledgeRecentSearch[] }) {
  return (
    <div className="group-card stat-list">
      {rows.map((row, index) => (
        <div className="stat-list-row" key={`${row.at}:${index}`}>
          <span className="stat-list-when">{statWhen(row.at)}</span>
          <span className="stat-list-main">{row.query}</span>
          <span className={row.hits ? "stat-list-side" : "stat-list-side miss"}>
            {row.hits ? t("命中 {n} 条", { n: row.hits }) : t("没有命中")}
          </span>
        </div>
      ))}
    </div>
  );
}

/** 最近加载：时间、哪个助手、哪个技能。 */
export function RecentLoads({ rows, assistants }: { rows: SkillRecentLoad[]; assistants: Pick<AssistantSummary, "id" | "name">[] }) {
  return (
    <div className="group-card stat-list">
      {rows.map((row, index) => (
        <div className="stat-list-row" key={`${row.at}:${index}`}>
          <span className="stat-list-when">{statWhen(row.at)}</span>
          <span className="stat-list-main">{assistants.find((assistant) => assistant.id === row.assistantId)?.name ?? row.assistantId}</span>
          <span className="stat-list-side">{row.skill}</span>
        </div>
      ))}
    </div>
  );
}

/* ---------------- 两个页面：知识库页的「使用统计」、设置 → 技能的「使用统计」 ---------------- */

/** 知识库页的「使用统计」：四个大数字 + 按库 + 命中排行前 20 + 最近检索。 */
export function KnowledgeStatsPanel() {
  const [view, setView] = useState<KnowledgeStatsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => {
    void loadKnowledgeStats().then((result) => {
      if (result.ok) {
        setView(result.view);
        setError(null);
      } else {
        setError(result.error);
      }
    });
  };
  useEffect(() => {
    load();
  }, []);
  const reset = () => {
    if (busy) return;
    if (!window.confirm(t("把知识库的使用统计清零？命中、读取和最近检索的记录都会清掉，不能恢复。"))) return;
    setBusy(true);
    void resetStats("knowledge").then((result) => {
      if (result.ok) {
        setNotice(t("已清零，之后的使用会重新记录。"));
        setError(null);
        load();
      } else {
        setError(result.error);
      }
    }).finally(() => setBusy(false));
  };
  const open = (entry: KnowledgeTopEntry) => {
    void openKnowledgeCitation(entry.entryId);
  };
  const rows = view ? sortedCollections(view.collections) : [];
  return (
    <div className="knowledge-board">
      <div className="knowledge-board-head">
        <div>
          <h2>{t("使用统计")}</h2>
          <p>{t("助手检索知识库、打开资料时记下的次数。零命中的条目是优化线索：补上说明、改个名字，或者删掉。")}</p>
        </div>
        <button className="hob-btn" disabled={busy} onClick={reset}>{t("重置统计")}</button>
      </div>
      {error ? <div className="badline" role="status">{error} <button onClick={load}>{t("重试")}</button></div> : null}
      {notice ? <div className="okline">{notice}</div> : null}
      {!view ? (
        <Empty><DelayedText text={t("正在读取统计…")} /></Empty>
      ) : knowledgeStatsEmpty(view) ? (
        <Empty large>{t("还没有统计数据，助手用过之后这里会有记录。")}</Empty>
      ) : (
        <>
          <StatCards cards={knowledgeCards(view)} />
          <section className="stat-section">
            <div className="stat-section-head">
              <span>{t("按知识库")}</span>
              <span className="stat-section-note">{t("命中多的在前，零命中的排在最后")}</span>
            </div>
            {rows.length ? (
              <div className="group-card stat-card-body"><CollectionStatsTable rows={rows} /></div>
            ) : <Empty>{t("还没有知识库。")}</Empty>}
          </section>
          <section className="stat-section">
            <div className="stat-section-head">
              <span>{t("命中排行前 20")}</span>
              <span className="stat-section-note">{t("点条目名可以打开这份资料")}</span>
            </div>
            {view.top.length ? (
              <div className="group-card stat-card-body"><TopEntriesTable rows={view.top} onOpen={open} /></div>
            ) : <Empty>{t("还没有条目被命中过。助手检索到资料之后，这里会排出命中排行。")}</Empty>}
          </section>
          <section className="stat-section">
            <div className="stat-section-head"><span>{t("最近检索")}</span></div>
            {view.recent.length ? <RecentSearches rows={view.recent} /> : <Empty>{t("还没有检索记录")}</Empty>}
          </section>
        </>
      )}
    </div>
  );
}

/** 设置 → 技能的「使用统计」：四个大数字 + 每个技能的加载次数 + 最近加载。 */
export function SkillStatsPanel() {
  const s = useApp();
  const [view, setView] = useState<SkillStatsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => {
    void loadSkillStats().then((result) => {
      if (result.ok) {
        setView(result.view);
        setError(null);
      } else {
        setError(result.error);
      }
    });
  };
  useEffect(() => {
    load();
  }, []);
  const reset = () => {
    if (busy) return;
    if (!window.confirm(t("把技能的使用统计清零？加载次数和最近加载的记录都会清掉，不能恢复。"))) return;
    setBusy(true);
    void resetStats("skills").then((result) => {
      if (result.ok) {
        setNotice(t("已清零，之后的使用会重新记录。"));
        setError(null);
        load();
      } else {
        setError(result.error);
      }
    }).finally(() => setBusy(false));
  };
  return (
    <Group>
      <div className="lbl">{t("使用统计")}<span className="lbl-aside">{t("助手读取技能说明时记一次")}</span></div>
      {error ? <div className="badline" role="alert">{error} <button onClick={load}>{t("重试")}</button></div> : null}
      {!view ? (
        <div className="group-card settings-card"><Empty><DelayedText text={t("正在读取统计…")} /></Empty></div>
      ) : skillStatsEmpty(view) ? (
        <div className="group-card settings-card"><Empty>{t("还没有技能，导入技能之后这里会统计它们被加载的次数。")}</Empty></div>
      ) : (
        <>
          <StatCards cards={skillCards(view)} />
          {view.totals.neverLoaded ? (
            <div className="knowledge-board-warn">
              <Icon name="alert" size={14} />
              {t("{n} 个技能从没被加载过，可以考虑合并或删掉。", { n: view.totals.neverLoaded })}
            </div>
          ) : null}
          <div className="group-card stat-card-body stat-scroll">
            <SkillStatsTable rows={view.skills} groups={s.groups} assistants={s.assistants} />
          </div>
          <div className="lbl">{t("最近加载")}</div>
          {view.recent.length ? (
            <div className="group-card stat-list stat-scroll"><RecentLoads rows={view.recent} assistants={s.assistants} /></div>
          ) : <div className="group-card settings-card"><Empty>{t("还没有加载记录，助手读过技能之后这里会有记录。")}</Empty></div>}
        </>
      )}
      <div className="stat-actions">
        <button className="hob-btn" disabled={busy} onClick={reset}>{t("重置统计")}</button>
        {notice ? <span className="okline">{notice}</span> : null}
      </div>
    </Group>
  );
}
