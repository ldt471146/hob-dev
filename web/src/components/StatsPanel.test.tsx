import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { KnowledgeStatsView, SkillStatsView } from "../../../shared/stats.ts";
import { setLocale } from "../../../shared/i18n.ts";

vi.mock("../store.ts", () => ({
  loadKnowledgeStats: vi.fn(),
  loadSkillStats: vi.fn(),
  resetStats: vi.fn(),
  useApp: () => ({ groups: [], assistants: [] }),
}));
vi.mock("./Markdown.tsx", () => ({ openKnowledgeCitation: vi.fn() }));

import {
  CollectionStatsTable, RecentLoads, RecentSearches, SkillStatsTable, StatCards,
  knowledgeCards, knowledgeStatsEmpty, recentLoads, skillCards, skillScopeText, skillStatsEmpty,
  sortedCollections, statWhen,
} from "./StatsPanel.tsx";
import { skillStatsView, type SkillRef, type SkillStatsFile } from "../../../shared/stats.ts";

beforeAll(() => {
  vi.stubGlobal("location", { search: "", hash: "" });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
  vi.stubGlobal("navigator", { languages: ["zh-CN"], language: "zh-CN" });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener() {} }), innerWidth: 1440 });
  setLocale("zh-CN");
});

const collection = (patch: Partial<KnowledgeStatsView["collections"][number]>) => ({
  id: "kc-1", name: "资料", entries: 3, hits: 0, zeroHitEntries: 3, ...patch,
});

const knowledgeView = (patch: Partial<KnowledgeStatsView> = {}): KnowledgeStatsView => ({
  totals: { entries: 4, collections: 2, hits: 6, reads: 2, zeroHitEntries: 2 },
  collections: [collection({ id: "kc-1", name: "项目手册", hits: 0, zeroHitEntries: 2 }), collection({ id: "kc-2", name: "运维记录", hits: 6, zeroHitEntries: 0 })],
  top: [],
  recent: [],
  ...patch,
});

const skillView = (patch: Partial<SkillStatsView> = {}): SkillStatsView => ({
  totals: { skills: 2, loads: 3, neverLoaded: 1 },
  skills: [
    { name: "weekly-report", scope: "general", owner: "", loads: 3, lastLoadedAt: "2026-01-02T10:00:00.000Z" },
    { name: "pdf", scope: "general", owner: "", loads: 0 },
  ],
  recent: [{ at: "2026-01-02T10:00:00.000Z", assistantId: "hob", skill: "weekly-report" }],
  assistants: [],
  ...patch,
});

describe("知识库使用统计", () => {
  it("四个数字按条目总数、累计命中、零命中条目、累计读取排，零命中用警告色", () => {
    const cards = knowledgeCards(knowledgeView());
    expect(cards.map((card) => [card.label, card.value])).toEqual([["条目总数", "4"], ["累计命中", "6"], ["零命中条目", "2"], ["累计读取", "2"]]);
    expect(cards[2]!.warn).toBe(true);
    expect(cards[0]!.warn).toBeFalsy();
    expect(cards[0]!.hint).toBe("2 个知识库");
    // 一条都没零命中时不用警告色
    expect(knowledgeCards(knowledgeView({ totals: { entries: 4, collections: 2, hits: 6, reads: 2, zeroHitEntries: 0 } }))[2]!.warn).toBe(false);
  });

  it("没有条目也没有检索记录时走空态，不当成一片 0", () => {
    expect(knowledgeStatsEmpty(knowledgeView())).toBe(false);
    expect(knowledgeStatsEmpty(knowledgeView({ totals: { entries: 0, collections: 2, hits: 0, reads: 0, zeroHitEntries: 0 } }))).toBe(true);
    // 条目没了但检索过：命中 / 最近检索仍然值得看
    expect(knowledgeStatsEmpty(knowledgeView({ totals: { entries: 0, collections: 0, hits: 0, reads: 0, zeroHitEntries: 0 }, recent: [{ at: "2026-01-02T10:00:00.000Z", query: "发布流程", hits: 0 }] }))).toBe(false);
  });

  it("按库：命中多的在前，零命中的排最后并标灰", () => {
    const rows = sortedCollections([
      collection({ id: "kc-1", name: "项目手册", hits: 0, zeroHitEntries: 2 }),
      collection({ id: "kc-2", name: "运维记录", hits: 6, zeroHitEntries: 0 }),
      collection({ id: "kc-3", name: "报销标准", hits: 2, zeroHitEntries: 1 }),
    ]);
    expect(rows.map((row) => row.name)).toEqual(["运维记录", "报销标准", "项目手册"]);
    const html = renderToStaticMarkup(<CollectionStatsTable rows={rows} />);
    expect(html).toContain("运维记录");
    expect(html).toContain("零命中");
    expect(html).toContain("最近命中");
    expect(html).toContain("还没有");
    // 只有零命中的那一行是 dim
    expect(html.match(/class="dim"/g)).toHaveLength(1);
  });

  it("最近检索写清命中了几个，没命中的单独标出来", () => {
    const html = renderToStaticMarkup(<RecentSearches rows={[
      { at: "2026-01-02T10:00:00.000Z", query: "发布流程", hits: 2 },
      { at: "2026-01-02T09:00:00.000Z", query: "会议纪要模板", hits: 0 },
    ]} />);
    expect(html).toContain("发布流程");
    expect(html).toContain("命中 2 条");
    expect(html).toContain("没有命中");
    expect(html).toContain("miss");
  });

  it("统计里的时间今年按「今天 / 几月几日」，跨年带上年份", () => {
    const now = new Date("2026-06-01T12:00:00.000Z");
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 5).toISOString();
    expect(statWhen(today, now)).toBe("今天 09:05");
    expect(statWhen("2024-05-06T02:00:00.000Z", now)).toBe("2024年5月6日");
  });
});

describe("技能使用统计", () => {
  it("最近 7 天加载次数按最近记录算，7 天前的不算", () => {
    const now = Date.parse("2026-01-10T00:00:00.000Z");
    const recent = [
      { at: "2026-01-09T23:00:00.000Z", assistantId: "hob", skill: "a" },
      { at: "2026-01-05T00:00:00.000Z", assistantId: "hob", skill: "b" },
      { at: "2025-12-01T00:00:00.000Z", assistantId: "hob", skill: "c" },
    ];
    expect(recentLoads(recent, now)).toEqual({ count: 2, capped: false });
    const cards = skillCards(skillView({ recent }), now);
    expect(cards.map((card) => card.label)).toEqual(["技能总数", "累计加载", "从没加载过", "最近 7 天加载"]);
    expect(cards[3]!.value).toBe("2");
    expect(cards[2]!.warn).toBe(true);
  });

  it("最近记录到了上限时说明只按这些记录算", () => {
    const recent = Array.from({ length: 50 }, (_, index) => ({ at: "2026-01-09T00:00:00.000Z", assistantId: "hob", skill: `s-${index}` }));
    const card = skillCards(skillView({ recent }), Date.parse("2026-01-10T00:00:00.000Z"))[3]!;
    expect(card.hint).toBe("按最近 50 条记录算");
  });

  it("从没加载过的技能排最后，标灰并加「从未使用」", () => {
    const refs: SkillRef[] = [
      { name: "pdf", scope: "general", owner: "" },
      { name: "weekly-report", scope: "general", owner: "" },
      { name: "server-checkup", scope: "group", owner: "g-home" },
    ];
    const stats: SkillStatsFile = {
      version: 1,
      skills: { "weekly-report": { loads: 4, lastLoadedAt: "2026-01-02T10:00:00.000Z", scope: "general", owner: "" } },
      assistants: {},
      recent: [],
    };
    const view = skillStatsView(stats, refs);
    expect(view.skills.map((item) => item.name)).toEqual(["weekly-report", "pdf", "server-checkup"]);
    expect(view.totals.neverLoaded).toBe(2);
    const html = renderToStaticMarkup(<SkillStatsTable rows={view.skills} groups={[{ id: "g-home", name: "家里" }]} assistants={[]} />);
    expect(html.match(/从未使用/g)).toHaveLength(2);
    expect(html.match(/class="dim"/g)).toHaveLength(2);
    expect(html).toContain("群 · 家里");
  });

  it("归属写清是通用、哪个群、哪个助手；群或助手删了退回 id", () => {
    expect(skillScopeText({ scope: "general", owner: "" }, [], [])).toBe("通用");
    expect(skillScopeText({ scope: "group", owner: "g-home" }, [{ id: "g-home", name: "家里" }], [])).toBe("群 · 家里");
    expect(skillScopeText({ scope: "assistant", owner: "hob" }, [], [{ id: "hob", name: "Hob" }])).toBe("助手 · Hob");
    expect(skillScopeText({ scope: "group", owner: "g-gone" }, [], [])).toBe("群 · g-gone");
  });

  it("没有技能时走空态", () => {
    expect(skillStatsEmpty(skillView())).toBe(false);
    expect(skillStatsEmpty(skillView({ totals: { skills: 0, loads: 0, neverLoaded: 0 }, skills: [] }))).toBe(true);
  });

  it("最近加载写清哪个助手用了哪个技能", () => {
    const html = renderToStaticMarkup(<RecentLoads rows={[{ at: "2026-01-02T10:00:00.000Z", assistantId: "hob", skill: "weekly-report" }]} assistants={[{ id: "hob", name: "Hob" }]} />);
    expect(html).toContain("Hob");
    expect(html).toContain("weekly-report");
  });
});

describe("四个大数字", () => {
  it("警告色只加在要处理的那个数上", () => {
    const html = renderToStaticMarkup(<StatCards cards={knowledgeCards(knowledgeView())} />);
    expect(html).toContain("stat-cards");
    expect(html.match(/class="v warn"/g)).toHaveLength(1);
    expect(html).toContain("条目总数");
  });
});
