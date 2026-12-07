// 使用统计：知识库条目命中 / 读取、技能加载，以及统计接口和重置。
// 重点看三件事：同一次检索里同一条目只 +1、统计坏了不影响检索和读文件、文件不会随次数无限涨。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  KNOWLEDGE_RECENT_LIMIT,
  SKILL_RECENT_LIMIT,
  normalizeKnowledgeStats,
  normalizeSkillStats,
  knowledgeStatsView,
  skillStatsView,
} from "../../shared/stats.ts";
import { createApp } from "../src/http.ts";
import { groupSkillsDir, saveAssistantSkill, saveSkill } from "../src/assistant-skills.ts";
import { searchKnowledgeTool } from "../src/knowledge-tools.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { generalSkillsDir, visibleSkills } from "../src/skills.ts";
import { StatsStore } from "../src/stats.ts";
import { makeHob, type TestHob } from "./helpers.ts";

const homes: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "hob-stats-"));
  homes.push(home);
  mkdirSync(join(home, "system"), { recursive: true });
  return home;
}

/** 建一个能检索到的库：一条资料，索引等它建完。 */
async function seeded(hob: TestHob, name = "资料"): Promise<{ collectionId: string; entryId: string }> {
  const collection = await hob.runtime.knowledge.createCollection(name);
  const path = join(hob.home, "doc.txt");
  writeFileSync(path, ("知识库支持中文搜索，用户可以搜索文件。\n\n").repeat(180));
  const entry = (await hob.runtime.knowledge.collect({ origin: "chat", path, assistantId: "hob" }))!;
  await hob.runtime.knowledge.updateEntry(entry.id, { collections: [collection.id] });
  await hob.runtime.knowledge.whenIndexed();
  return { collectionId: collection.id, entryId: entry.id };
}

async function signedIn(runtime: TestHob["runtime"], home: string) {
  const app = createApp(runtime, { home });
  const response = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  expect(response.status).toBe(200);
  return { app, cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "" };
}

describe("知识库统计的埋点", () => {
  it("同一次检索里同一条目只算一次命中，最近检索留一条记录", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { collectionId, entryId } = await seeded(hob);
      // 同一条目一次检索最多给 3 段：结果里确实有多段，但命中只记 1 次
      expect((await hob.runtime.knowledge.search("中文", [collectionId])).length).toBe(3);
      const tool = searchKnowledgeTool(hob.runtime, "hob");
      const result = await tool.execute("x", { query: "中文" });
      expect(result.content[0]!.text).toContain("doc.txt");
      const stats = hob.runtime.stats.knowledgeStats();
      expect(stats.entries[entryId]).toMatchObject({ hits: 1, reads: 0 });
      expect(stats.recent).toHaveLength(1);
      expect(stats.recent[0]).toMatchObject({ query: "中文", hitEntryIds: [entryId] });
      expect(stats.recent[0]!.at).toBeTruthy();
      await tool.execute("x", { query: "中文" });
      expect(hob.runtime.stats.knowledgeStats().entries[entryId]!.hits).toBe(2);
      // 没命中的检索也记一条：以后能看出「搜了但没找到」
      await tool.execute("x", { query: "完全无关的天气" });
      expect(hob.runtime.stats.knowledgeStats().recent.at(-1)).toMatchObject({ query: "完全无关的天气", hitEntryIds: [] });
    } finally { hob.close(); }
  });

  it("读原文件算一次完整读取；只看某一段不算", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { entryId } = await seeded(hob);
      const read = buildRouterTools(hob.runtime, "hob").find((tool) => tool.name === "read")!;
      const view = (await hob.runtime.knowledge.entry(entryId))!;
      expect((await read.execute("x", { path: view.entry.path })).content[0]!.text).toContain("中文搜索");
      expect(hob.runtime.stats.knowledgeStats().entries[entryId]).toMatchObject({ hits: 0, reads: 1 });
      // 界面打开整个条目（不带 chunk）也算一次
      const { app, cookie } = await signedIn(hob.runtime, hob.home);
      expect((await app.request(`/api/knowledge/entries/${entryId}`, { headers: { cookie } })).status).toBe(200);
      expect(hob.runtime.stats.knowledgeStats().entries[entryId]!.reads).toBe(2);
      // 只看第 0 段：不算完整读取
      expect((await app.request(`/api/knowledge/entries/${entryId}?chunk=0`, { headers: { cookie } })).status).toBe(200);
      expect(hob.runtime.stats.knowledgeStats().entries[entryId]!.reads).toBe(2);
    } finally { hob.close(); }
  });

  it("条目删掉后统计里也清掉，写回文件里不残留", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { entryId } = await seeded(hob);
      hob.runtime.stats.noteSearch({ query: "中文", entryIds: [entryId, "k-早就没了"] });
      expect(hob.runtime.stats.knowledgeStats().entries[entryId]).toMatchObject({ hits: 1 });
      await hob.runtime.knowledge.deleteEntry(entryId);
      expect(hob.runtime.stats.knowledgeStats().entries[entryId]).toBeUndefined();
      // 最近检索里也把它摘掉（只摘真删掉的那个，别的 id 等启动时按现有条目收）
      expect(hob.runtime.stats.knowledgeStats().recent[0]!.hitEntryIds).toEqual(["k-早就没了"]);
      hob.runtime.stats.flush();
      const file = JSON.parse(readFileSync(join(hob.home, "system", "knowledge-stats.json"), "utf8")) as { entries: Record<string, unknown> };
      expect(file.entries[entryId]).toBeUndefined();
    } finally { hob.close(); }
  });

  it("统计出错时检索照常返回，不把错误抛给模型", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      await seeded(hob);
      const spy = vi.spyOn(hob.runtime.stats, "noteSearch").mockImplementation(() => { throw new Error("统计坏了"); });
      const tool = searchKnowledgeTool(hob.runtime, "hob");
      const result = await tool.execute("x", { query: "中文" });
      expect(spy).toHaveBeenCalled();
      expect((result as { isError?: boolean }).isError).toBeUndefined();
      expect(result.content[0]!.text).toContain("doc.txt");
    } finally { hob.close(); }
  });

  it("统计文件坏掉时按空统计继续，照样能重新记", () => {
    const home = tempHome();
    writeFileSync(join(home, "system", "knowledge-stats.json"), "{ 不是 json");
    const stats = new StatsStore(home, { batchLimit: 100 });
    try {
      expect(stats.knowledgeStats().entries).toEqual({});
      stats.noteSearch({ query: "坏的", entryIds: ["k-1"] });
      stats.flush();
      const file = JSON.parse(readFileSync(join(home, "system", "knowledge-stats.json"), "utf8")) as { entries: Record<string, { hits: number }> };
      expect(file.entries["k-1"]!.hits).toBe(1);
    } finally { stats.dispose(); }
  });
});

describe("技能统计的埋点", () => {
  it("读到 SKILL.md 记一次加载，普通文件不记；本群 / 助手 / 通用各记自己的归属", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      saveAssistantSkill(hob.home, "hob", { name: "weekly-report", title: "每周周报", description: "每周五写周报", content: "按项目分组写" });
      saveSkill(generalSkillsDir(hob.home), { name: "shared", title: "通用的", description: "大家都能用", content: "通用步骤" });
      const read = buildRouterTools(hob.runtime, "hob").find((tool) => tool.name === "read")!;
      const own = visibleSkills(hob.runtime, "hob").find((skill) => skill.name === "weekly-report")!;
      expect((await read.execute("x", { path: own.path })).content[0]!.text).toContain("按项目分组写");
      const stats = hob.runtime.stats.skillStats();
      expect(stats.skills["weekly-report"]).toMatchObject({ loads: 1, scope: "assistant", owner: "hob" });
      expect(stats.assistants.hob?.["weekly-report"]).toMatchObject({ loads: 1 });
      expect(stats.recent.at(-1)).toMatchObject({ assistantId: "hob", skill: "weekly-report" });
      // 通用技能：owner 是空字符串
      const shared = visibleSkills(hob.runtime, "hob").find((skill) => skill.name === "shared")!;
      await read.execute("x", { path: shared.path });
      expect(hob.runtime.stats.skillStats().skills["shared"]).toMatchObject({ loads: 1, scope: "general", owner: "" });
      // 普通文件读几次都不进统计
      const plain = join(hob.home, "note.txt");
      writeFileSync(plain, "随便一份文件");
      await read.execute("x", { path: plain });
      await read.execute("x", { path: plain });
      expect(Object.keys(hob.runtime.stats.skillStats().skills).sort()).toEqual(["shared", "weekly-report"]);
      expect(hob.runtime.stats.skillStats().skills["weekly-report"]!.loads).toBe(1);
    } finally { hob.close(); }
  });
});

describe("统计接口", () => {
  it("知识库统计：概览、按库、前 20、最近检索；未登录 401", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { collectionId, entryId } = await seeded(hob);
      // 第二条从没被命中过
      const other = join(hob.home, "other.txt");
      writeFileSync(other, "另一份没人查的资料");
      const otherEntry = (await hob.runtime.knowledge.collect({ origin: "chat", path: other, assistantId: "hob" }))!;
      await hob.runtime.knowledge.updateEntry(otherEntry.id, { collections: [collectionId] });
      await hob.runtime.knowledge.whenIndexed();
      hob.runtime.stats.noteSearch({ query: "中文", entryIds: [entryId] });
      hob.runtime.stats.noteEntryRead(entryId);

      const { app, cookie } = await signedIn(hob.runtime, hob.home);
      expect((await app.request("/api/knowledge/stats")).status).toBe(401);
      const body = (await (await app.request("/api/knowledge/stats", { headers: { cookie } })).json()) as any;
      expect(body.totals).toEqual({ entries: 2, collections: 1, hits: 1, reads: 1, zeroHitEntries: 1 });
      expect(body.collections).toHaveLength(1);
      expect(body.collections[0]).toMatchObject({ id: collectionId, name: "资料", entries: 2, hits: 1, zeroHitEntries: 1 });
      expect(body.collections[0].lastHitAt).toBeTruthy();
      expect(body.top).toHaveLength(1);
      expect(body.top[0]).toMatchObject({ entryId, name: "doc.txt", collectionId, hits: 1, reads: 1 });
      expect(body.recent).toHaveLength(1);
      expect(body.recent[0]).toMatchObject({ query: "中文", hits: 1 });
      // 没统计文件时就是 0，不报错
      const fresh = makeHob({}, { memory: "off" });
      try {
        const session = await signedIn(fresh.runtime, fresh.home);
        const empty = (await (await session.app.request("/api/knowledge/stats", { headers: { cookie: session.cookie } })).json()) as any;
        expect(empty.totals).toEqual({ entries: 0, collections: 0, hits: 0, reads: 0, zeroHitEntries: 0 });
        expect(empty.top).toEqual([]);
        expect(empty.recent).toEqual([]);
      } finally { fresh.close(); }
    } finally { hob.close(); }
  });

  it("技能统计：总数、从没加载过的、每个助手用过哪些", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      saveAssistantSkill(hob.home, "hob", { name: "weekly-report", title: "每周周报", description: "每周五写周报", content: "按项目分组写" });
      saveAssistantSkill(hob.home, "hob", { name: "never-used", title: "没用过", description: "从没读过", content: "步骤" });
      hob.runtime.stats.noteSkillLoad({ name: "weekly-report", scope: "assistant", owner: "hob", assistantId: "hob" });
      const { app, cookie } = await signedIn(hob.runtime, hob.home);
      const body = (await (await app.request("/api/skills/stats", { headers: { cookie } })).json()) as any;
      expect(body.totals).toEqual({ skills: 2, loads: 1, neverLoaded: 1 });
      expect(body.skills.map((skill: { name: string }) => skill.name)).toEqual(["weekly-report", "never-used"]);
      expect(body.skills[0]).toMatchObject({ name: "weekly-report", scope: "assistant", owner: "hob", loads: 1 });
      expect(body.skills[1]).toMatchObject({ name: "never-used", loads: 0 });
      expect(body.recent[0]).toMatchObject({ assistantId: "hob", skill: "weekly-report" });
      expect(body.assistants).toEqual([{ assistantId: "hob", skills: [expect.objectContaining({ name: "weekly-report", loads: 1 })] }]);
    } finally { hob.close(); }
  });

  it("群技能也算进技能总数，归属是本群", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const group = hob.runtime.groups.create({ name: "群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      saveSkill(groupSkillsDir(hob.home, group.id), { name: "group-skill", title: "本群的", description: "群里用", content: "群步骤" });
      const { app, cookie } = await signedIn(hob.runtime, hob.home);
      const body = (await (await app.request("/api/skills/stats", { headers: { cookie } })).json()) as any;
      expect(body.totals).toEqual({ skills: 1, loads: 0, neverLoaded: 1 });
      expect(body.skills).toEqual([{ name: "group-skill", scope: "group", owner: group.id, loads: 0 }]);
    } finally { hob.close(); }
  });

  it("重置：要写守卫头和确认词，重置后归零", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { entryId } = await seeded(hob);
      saveAssistantSkill(hob.home, "hob", { name: "weekly-report", title: "每周周报", description: "每周五写周报", content: "按项目分组写" });
      hob.runtime.stats.noteSearch({ query: "中文", entryIds: [entryId] });
      hob.runtime.stats.noteEntryRead(entryId);
      hob.runtime.stats.noteSkillLoad({ name: "weekly-report", scope: "assistant", owner: "hob", assistantId: "hob" });
      const { app, cookie } = await signedIn(hob.runtime, hob.home);
      const reset = (body: unknown, headers: Record<string, string> = {}) =>
        app.request("/api/stats/reset", { method: "POST", headers: { cookie, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
      // 少了标记头、少了确认词、目标不对都不行
      expect((await reset({ confirm: "reset", target: "all" })).status).toBe(403);
      expect((await reset({ target: "all" }, { "x-hob-stats-request": "1" })).status).toBe(400);
      expect((await reset({ confirm: "reset", target: "别的" }, { "x-hob-stats-request": "1" })).status).toBe(400);
      const ok = await reset({ confirm: "reset", target: "all" }, { "x-hob-stats-request": "1" });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true, target: "all" });
      const knowledge = (await (await app.request("/api/knowledge/stats", { headers: { cookie } })).json()) as any;
      expect(knowledge.totals).toMatchObject({ hits: 0, reads: 0, zeroHitEntries: 1 });
      expect(knowledge.recent).toEqual([]);
      const skills = (await (await app.request("/api/skills/stats", { headers: { cookie } })).json()) as any;
      expect(skills.totals).toEqual({ skills: 1, loads: 0, neverLoaded: 1 });
      expect(skills.recent).toEqual([]);
      // 只清知识库时技能统计还在
      hob.runtime.stats.noteSkillLoad({ name: "weekly-report", scope: "assistant", owner: "hob", assistantId: "hob" });
      expect((await reset({ confirm: "reset", target: "knowledge" }, { "x-hob-stats-request": "1" })).status).toBe(200);
      expect(hob.runtime.stats.skillStats().skills["weekly-report"]!.loads).toBe(1);
      // 文件也真的清了
      const file = JSON.parse(readFileSync(join(hob.home, "system", "knowledge-stats.json"), "utf8")) as { entries: Record<string, unknown> };
      expect(file.entries).toEqual({});
    } finally { hob.close(); }
  });
});

describe("统计文件不会无限涨", () => {
  it("最近检索只留 500 条、技能加载只留 300 条", () => {
    const home = tempHome();
    const stats = new StatsStore(home, { batchLimit: 100_000 });
    try {
      for (let i = 0; i < KNOWLEDGE_RECENT_LIMIT + 5; i++) stats.noteSearch({ query: `q${i}`, entryIds: ["k-a"] });
      expect(stats.knowledgeStats().recent).toHaveLength(KNOWLEDGE_RECENT_LIMIT);
      expect(stats.knowledgeStats().recent.at(-1)!.query).toBe(`q${KNOWLEDGE_RECENT_LIMIT + 4}`);
      for (let i = 0; i < SKILL_RECENT_LIMIT + 5; i++) stats.noteSkillLoad({ name: "s", assistantId: "hob" });
      expect(stats.skillStats().recent).toHaveLength(SKILL_RECENT_LIMIT);
      expect(stats.skillStats().skills.s!.loads).toBe(SKILL_RECENT_LIMIT + 5);
    } finally { stats.dispose(); }
  });

  it("删掉的条目在启动时按现有条目收一遍", () => {
    const home = tempHome();
    const stats = new StatsStore(home, { batchLimit: 100 });
    try {
      stats.noteSearch({ query: "a", entryIds: ["k-live", "k-gone"] });
      stats.noteEntryRead("k-gone");
      expect(Object.keys(stats.knowledgeStats().entries).sort()).toEqual(["k-gone", "k-live"]);
      stats.pruneKnowledge(["k-live"]);
      expect(Object.keys(stats.knowledgeStats().entries)).toEqual(["k-live"]);
      expect(stats.knowledgeStats().recent[0]!.hitEntryIds).toEqual(["k-live"]);
    } finally { stats.dispose(); }
  });

  it("攒着写：没到量不写盘，flush 一次写完，不留临时文件", () => {
    const home = tempHome();
    const stats = new StatsStore(home);
    try {
      stats.noteSearch({ query: "a", entryIds: ["k-1"] });
      expect(existsSync(join(home, "system", "knowledge-stats.json"))).toBe(false);
      stats.flush();
      expect(existsSync(join(home, "system", "knowledge-stats.json"))).toBe(true);
      expect(readdirSync(join(home, "system")).filter((name) => name.includes(".tmp"))).toEqual([]);
      // 20 次就立刻写盘，不用等
      const otherHome = tempHome();
      const other = new StatsStore(otherHome, { batchLimit: 20 });
      try {
        for (let i = 0; i < 20; i++) other.noteEntryRead("k-1");
        expect(existsSync(join(otherHome, "system", "knowledge-stats.json"))).toBe(true);
      } finally { other.dispose(); }
    } finally { stats.dispose(); }
  });
});

describe("统计视图的纯函数", () => {
  it("坏数据收敛成空，不抛错", () => {
    expect(normalizeKnowledgeStats("坏的").entries).toEqual({});
    expect(normalizeKnowledgeStats({ entries: { "k-1": { hits: "x", reads: -1 }, "k-2": { hits: 2, reads: 1, lastHitAt: "不是时间" } } }).entries).toEqual({ "k-2": { hits: 2, reads: 1 } });
    expect(normalizeSkillStats({ skills: { s: { loads: 0 } }, assistants: { hob: { s: { loads: 0 } } } }).skills).toEqual({});
  });

  it("只统计现在还存在的条目，前 20 按命中降序", () => {
    const stats = normalizeKnowledgeStats({
      entries: {
        "k-1": { hits: 3, reads: 1, lastHitAt: "2026-01-02T00:00:00.000Z" },
        "k-2": { hits: 9, reads: 0, lastHitAt: "2026-01-01T00:00:00.000Z" },
        "k-3": { hits: 1, reads: 5 },
        "k-gone": { hits: 100, reads: 0 },
      },
      recent: [{ at: "2026-01-03T00:00:00.000Z", query: "a", hitEntryIds: ["k-1", "k-2"] }],
    });
    const view = knowledgeStatsView(
      stats,
      [
        { id: "k-1", name: "一", collections: ["kc-a"] },
        { id: "k-2", name: "二", collections: ["kc-a"] },
        { id: "k-3", name: "三", collections: ["kc-a"] },
        { id: "k-4", name: "四", collections: ["kc-a"] },
      ],
      [{ id: "kc-a", name: "甲" }],
      { top: 2 },
    );
    expect(view.totals).toEqual({ entries: 4, collections: 1, hits: 13, reads: 6, zeroHitEntries: 1 });
    expect(view.collections[0]).toEqual({ id: "kc-a", name: "甲", entries: 4, hits: 13, zeroHitEntries: 1, lastHitAt: "2026-01-02T00:00:00.000Z" });
    expect(view.top.map((item) => item.name)).toEqual(["二", "一"]);
    expect(view.recent).toEqual([{ at: "2026-01-03T00:00:00.000Z", query: "a", hits: 2 }]);
  });

  it("技能视图按加载次数排，同名只算一份", () => {
    const stats = normalizeSkillStats({
      skills: { a: { loads: 2, lastLoadedAt: "2026-01-01T00:00:00.000Z", scope: "assistant", owner: "hob" } },
      assistants: { hob: { a: { loads: 2, lastLoadedAt: "2026-01-01T00:00:00.000Z" } } },
      recent: [{ at: "2026-01-01T00:00:00.000Z", assistantId: "hob", skill: "a" }],
    });
    const view = skillStatsView(stats, [
      { name: "a", scope: "assistant", owner: "hob" },
      { name: "a", scope: "general", owner: "" },
      { name: "b", scope: "general", owner: "" },
    ]);
    expect(view.totals).toEqual({ skills: 2, loads: 2, neverLoaded: 1 });
    expect(view.skills.map((skill) => `${skill.name}:${skill.loads}`)).toEqual(["a:2", "b:0"]);
    expect(view.recent).toHaveLength(1);
  });
});
