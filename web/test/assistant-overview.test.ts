import { describe, expect, it } from "vitest";
import type { AssistantSummary, Job } from "../../shared/types.ts";
import type { CategoryList } from "../../shared/categories.ts";
import {
  filterOverviewRows, overviewActiveText, overviewKnowledgeState, overviewKnowledgeToggle, overviewModel,
  overviewSkillChoices, overviewStats, sortOverviewRows, type OverviewRow,
} from "../src/assistant-overview.ts";

const NOW = Date.UTC(2026, 10, 2, 12, 0, 0);
const minsAgo = (n: number) => new Date(NOW - n * 60000).toISOString();

function asst(id: string, extra: Partial<AssistantSummary> = {}): AssistantSummary {
  return {
    id,
    name: id,
    duty: "",
    sprite: "hob",
    primary: false,
    pinned: false,
    hidden: false,
    notify: false,
    createdAt: minsAgo(60 * 24 * 30),
    unread: 0,
    busy: false,
    ...extra,
  };
}

const categories: CategoryList = {
  assistants: [
    { id: "cat-work", name: "工程", kind: "assistant", createdAt: minsAgo(60), count: 2 },
    { id: "cat-study", name: "毕设", kind: "assistant", createdAt: minsAgo(60), count: 1 },
  ],
  groups: [],
};

function job(id: string, status: Job["status"], assistantId: string): Job {
  return {
    id,
    assistantId,
    title: id,
    instruction: "",
    status,
    createdAt: minsAgo(10),
    stats: { reads: 0, commands: 0, edits: 0 },
    activity: [],
  };
}

const hob = asst("hob", { name: "Hob", primary: true, duty: "主助手", last: { text: "hi", at: minsAgo(1) } });
const dev = asst("dev", { name: "开发", duty: "写后端与接口", category: "cat-work", last: { text: "x", at: minsAgo(30) } });
const thesis = asst("thesis", { name: "论文军师", duty: "选题、投稿策略", category: "cat-study", last: { text: "y", at: minsAgo(60 * 20) } });
const ops = asst("ops", { name: "部署", duty: "装服务、配反代" });

describe("助手总览的筛选与排序", () => {
  it("按名字、职责、技能搜索；不区分大小写", () => {
    const rows = filterOverviewRows([hob, dev, thesis, ops], categories, { query: "", category: null, hidden: false });
    expect(rows.map((row) => row.a.id)).toEqual(["hob", "dev", "thesis", "ops"]);

    expect(filterOverviewRows([hob, dev, thesis, ops], categories, { query: "后端", category: null, hidden: false }).map((row) => row.a.id)).toEqual(["dev"]);
    expect(filterOverviewRows([hob, dev, thesis, ops], categories, { query: "NAS", category: null, hidden: false }, () => [])).toEqual([]);
    // 技能标题也算命中：技能列表是异步读的，读到了就参与搜索
    expect(filterOverviewRows([hob, dev, thesis, ops], categories, { query: "周报", category: null, hidden: false }, (id) => (id === "dev" ? ["每周周报"] : [])).map((row) => row.a.id)).toEqual(["dev"]);
  });

  it("按分类筛，空串是未分类；收起的助手单独一档", () => {
    const hiddenOne = asst("gone", { name: "旧助手", hidden: true });
    const all = [hob, dev, thesis, ops, hiddenOne];
    expect(filterOverviewRows(all, categories, { query: "", category: "cat-work", hidden: false }).map((row) => row.a.id)).toEqual(["dev"]);
    expect(filterOverviewRows(all, categories, { query: "", category: "", hidden: false }).map((row) => row.a.id)).toEqual(["hob", "ops"]);
    expect(filterOverviewRows(all, categories, { query: "", category: null, hidden: true }).map((row) => row.a.id)).toEqual(["gone"]);
  });

  it("排序：主助手永远在最前，其余按最近活跃倒序；按名字、按分类", () => {
    const rows = filterOverviewRows([ops, dev, hob, thesis], categories, { query: "", category: null, hidden: false });
    expect(sortOverviewRows(rows, "recent", ["cat-work", "cat-study"]).map((row) => row.a.id)).toEqual(["hob", "dev", "thesis", "ops"]);
    const byName = sortOverviewRows(rows, "name", []);
    expect(byName[0]!.a.id).toBe("hob");
    expect(new Set(byName.slice(1).map((row) => row.a.id))).toEqual(new Set(["dev", "thesis", "ops"]));
    expect(byName.slice(1).map((row) => row.a.name)).toEqual([...byName.slice(1).map((row) => row.a.name)].sort((x, y) => x.localeCompare(y, "zh-CN")));
    const byCategory = sortOverviewRows(rows, "category", ["cat-study", "cat-work"]);
    expect(byCategory[0]!.a.id).toBe("hob");
    expect(byCategory.slice(1).map((row) => row.a.id)).toEqual(["thesis", "dev", "ops"]);
  });

  it("统计只数没收起的：总数、执行中、用到的分类", () => {
    const hiddenOne = asst("gone", { hidden: true });
    const stats = overviewStats([hob, dev, thesis, ops, hiddenOne], categories, [job("j1", "running", "dev")], [], []);
    expect(stats).toEqual({ total: 4, running: 1, categories: 2, hidden: 1 });
  });

  it("最近活跃：在跑的写「现在」，其余按今天/昨天/日期", () => {
    const now = new Date(NOW);
    expect(overviewActiveText(hob, true, now)).toBe("现在");
    expect(overviewActiveText(dev, false, now)).toMatch(/今天/);
    expect(overviewActiveText(asst("x", { last: { text: "", at: minsAgo(60 * 24 * 3) } }), false, now)).toMatch(/月/);
  });

  it("模型列：自己的对话模型优先，没有就跟随全局", () => {
    expect(overviewModel({ models: { conversation: { ref: "a/b", thinking: "off" } } }, "g/g")).toEqual({ ref: "a/b", follow: false });
    expect(overviewModel({}, "g/g")).toEqual({ ref: "g/g", follow: true });
    expect(overviewModel({ models: { work: { ref: "w/w", thinking: "off" } } }, "g/g")).toEqual({ ref: "g/g", follow: true });
  });
});

describe("批量改技能与知识库", () => {
  it("技能选项只列至少一个选中助手有的，按有几个助手排", () => {
    const choices = overviewSkillChoices({
      a: [{ name: "weekly", title: "周报", enabled: true }, { name: "review", title: "审稿", enabled: false }],
      b: [{ name: "weekly", title: "周报", enabled: false }],
    }, ["a", "b"]);
    expect(choices.map((choice) => [choice.name, choice.assistants, choice.enabled])).toEqual([["weekly", 2, 1], ["review", 1, 0]]);
    expect(overviewSkillChoices({ a: [] }, ["a"])).toEqual([]);
  });

  it("知识库三态：全开、全关、各一半；点一下全开就全关，否则全开", () => {
    const a = { id: "a", knowledgeExclude: [] };
    const b = { id: "b", knowledgeExclude: ["kc-1"] };
    const c = { id: "c", knowledgeExclude: [] };
    expect(overviewKnowledgeState([a, b], "kc-1")).toBe("some");
    expect(overviewKnowledgeState([a, c], "kc-1")).toBe("all");
    expect(overviewKnowledgeState([b], "kc-1")).toBe("none");

    const off = overviewKnowledgeToggle([a, c], "kc-1");
    expect(off.get("a")).toEqual(["kc-1"]);
    expect(off.get("c")).toEqual(["kc-1"]);
    const on = overviewKnowledgeToggle([a, b], "kc-1");
    expect(on.get("a")).toEqual([]);
    expect(on.get("b")).toEqual([]);
    // 别的排除项不动
    const mixed = overviewKnowledgeToggle([{ id: "d", knowledgeExclude: ["kc-1", "kc-2"] }], "kc-1");
    expect(mixed.get("d")).toEqual(["kc-2"]);
  });

  it("一行数据带着它的分类（指向不存在的分类算未分类）", () => {
    const rows: OverviewRow[] = filterOverviewRows([dev, asst("ghost", { category: "cat-gone" })], categories, { query: "", category: null, hidden: false });
    expect(rows.map((row) => row.category?.id ?? null)).toEqual(["cat-work", null]);
  });
});
