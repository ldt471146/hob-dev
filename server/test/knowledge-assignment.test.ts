import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { accessibleCollections, knowledgeLabels, normalizeCollection, parseCollectionPatch } from "../../shared/knowledge.ts";
import { createApp } from "../src/http.ts";
import { KnowledgeStore } from "../src/knowledge.ts";
import { boundKnowledge } from "../src/knowledge-tools.ts";
import type { HobRuntime } from "../src/runtime.ts";
import { call, makeHob, text } from "./helpers.ts";

async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function appWithCookie(runtime: HobRuntime, home: string) {
  const app = createApp(runtime, { home });
  return { app, cookie: await signIn(app) };
}

const legacy = (id: string, name: string) => ({ id, name, createdAt: "2026-01-01T00:00:00.000Z" });

describe("可查库的计算", () => {
  it("global 所有人可查，group 只给群成员，restricted 只给白名单，exclude 一律去掉", () => {
    const collections = [
      { id: "kc-global", scope: "global" as const },
      { id: "kc-group", scope: "group" as const, groups: ["g-a"] },
      { id: "kc-group-other", scope: "group" as const, groups: ["g-b"] },
      { id: "kc-mine", scope: "restricted" as const, assistants: ["hob"] },
      { id: "kc-other", scope: "restricted" as const, assistants: ["ops"] },
      { id: "kc-legacy" }, // 老库没有 scope：当 global
    ];
    const ids = (found: { id: string }[]) => found.map((item) => item.id);
    expect(ids(accessibleCollections(collections, { assistantId: "hob", groups: ["g-a"] }))).toEqual(["kc-global", "kc-group", "kc-mine", "kc-legacy"]);
    // 不在群里：group 库看不见
    expect(ids(accessibleCollections(collections, { assistantId: "hob" }))).toEqual(["kc-global", "kc-mine", "kc-legacy"]);
    // 排除优先于任何范围，连 global 也能排除
    expect(ids(accessibleCollections(collections, { assistantId: "hob", groups: ["g-a"], exclude: ["kc-global", "kc-mine"] }))).toEqual(["kc-group", "kc-legacy"]);
    expect(ids(accessibleCollections(collections, { assistantId: "ops", groups: ["g-b"] }))).toEqual(["kc-global", "kc-group-other", "kc-other", "kc-legacy"]);
    // 全排除 = 一个都没有（这时候 search_knowledge 会被摘掉）
    expect(accessibleCollections(collections, { assistantId: "hob", exclude: collections.map((item) => item.id) })).toEqual([]);
  });

  it("提示词里带说明，超过 30 字截断", () => {
    expect(knowledgeLabels([{ name: "Hob 项目手册", description: "Hob 架构、部署、开发约定" }, { name: "素材库" }])).toEqual(["Hob 项目手册（Hob 架构、部署、开发约定）", "素材库"]);
    const long = knowledgeLabels([{ name: "长库", description: "一".repeat(40) }])[0]!;
    expect(long).toBe(`长库（${"一".repeat(30)}…）`);
    // 换行和多余空格压成一行
    expect(knowledgeLabels([{ name: "库", description: "第一行\n  第二行" }])).toEqual(["库（第一行 第二行）"]);
  });
});

describe("库的迁移", () => {
  it("老库补上 domain=material、scope=global，再跑一次不改动", () => {
    const first = normalizeCollection(legacy("kc-1", "老库"));
    expect(first.changed).toBe(true);
    expect(first.value).toMatchObject({ id: "kc-1", name: "老库", domain: "material", scope: "global" });
    const again = normalizeCollection(first.value as unknown as Record<string, unknown>);
    expect(again.changed).toBe(false);
    // 值不合法的拉回默认值
    const broken = normalizeCollection({ ...legacy("kc-2", "坏库"), domain: "随便", scope: "谁都能看" });
    expect(broken.value).toMatchObject({ domain: "material", scope: "global" });
  });

  it("启动时迁移 collections.json 和助手的旧 knowledge 绑定，重复启动不重复迁移", async () => {
    const hob = makeHob();
    try {
      const dir = join(hob.home, "knowledge");
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "collections.json");
      writeFileSync(path, JSON.stringify([legacy("kc-old1", "老库一"), legacy("kc-old2", "老库二")]));
      hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, knowledge: ["kc-old1"] });
      // 启动路径：KnowledgeStore 构造函数里就迁移
      const store = new KnowledgeStore(hob.home, hob.runtime.bus, hob.runtime.store);
      await store.whenIndexed();
      expect(JSON.parse(readFileSync(path, "utf8")).map((item: { id: string; scope: string; domain: string }) => [item.id, item.scope, item.domain])).toEqual([
        ["kc-old1", "global", "material"],
        ["kc-old2", "global", "material"],
      ]);
      // 原来只勾了老库一：现在变成排除老库二，可见范围和以前一样
      const migrated = hob.runtime.store.assistant("hob")!;
      expect(migrated.knowledge).toBeUndefined();
      expect(migrated.knowledgeExclude).toEqual(["kc-old2"]);
      // 幂等：再启动一次文件一个字节都不变
      const before = readFileSync(path, "utf8");
      const again = new KnowledgeStore(hob.home, hob.runtime.bus, hob.runtime.store);
      await again.whenIndexed();
      expect(readFileSync(path, "utf8")).toBe(before);
      expect(hob.runtime.store.assistant("hob")!.knowledgeExclude).toEqual(["kc-old2"]);
      // 迁移后的库按新规则算：老库一可查、老库二被排除
      expect(boundKnowledge(hob.runtime, "hob").map((item) => item.id)).toEqual(["kc-old1"]);
    } finally { hob.close(); }
  });
});

describe("建库 / 改库的参数", () => {
  it("只收认识的字段，值不合法整份拒绝", () => {
    expect(parseCollectionPatch({ name: "  库  ", description: " 说明 ", domain: "project", scope: "restricted", assistants: ["a", "a"] })).toEqual({
      patch: { name: "库", description: "说明", domain: "project", scope: "restricted", assistants: ["a"] },
    });
    expect(parseCollectionPatch({ name: " " })).toEqual({ error: "名称不能为空" });
    expect(parseCollectionPatch({ scope: "everyone" })).toEqual({ error: "范围要是 global / group / restricted 之一" });
    expect(parseCollectionPatch({ domain: "work" })).toEqual({ error: "领域要是 project / personal / material 之一" });
    expect(parseCollectionPatch({ assistants: "a-1" })).toEqual({ error: "助手白名单要是助手 id 的列表" });
    expect(parseCollectionPatch({ description: "说".repeat(301) })).toEqual({ error: "说明不能超过 300 字" });
    expect(parseCollectionPatch(null)).toEqual({ error: "知识库参数无效" });
  });

  it("接口：新建带说明 / 领域 / 范围，改库是局部更新，列表带回新字段和条目数", async () => {
    const hob = makeHob();
    try {
      const { app, cookie } = await appWithCookie(hob.runtime, hob.home);
      const headers = { cookie, "content-type": "application/json" };
      hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, id: "ops", name: "运维", primary: false });
      const created = await app.request("/api/knowledge/collections", {
        method: "POST",
        headers,
        body: JSON.stringify({ name: "Hob 项目手册", description: "Hob 架构、部署、开发约定", domain: "project", scope: "restricted", assistants: ["hob"] }),
      });
      expect(created.status).toBe(200);
      const collection = (await created.json() as { collection: { id: string; description: string; domain: string; scope: string; assistants: string[]; count: number } }).collection;
      expect(collection).toMatchObject({ name: "Hob 项目手册", description: "Hob 架构、部署、开发约定", domain: "project", scope: "restricted", assistants: ["hob"], count: 0 });

      // 局部更新：只改说明和范围，名字、领域不动；范围换成 group 时白名单被清掉
      const group = hob.runtime.groups.create({ name: "交付小组", purpose: "一起做软件", ownerId: "hob", members: ["hob"] });
      const patched = await app.request(`/api/knowledge/collections/${collection.id}`, { method: "PATCH", headers, body: JSON.stringify({ description: "改过的说明", scope: "group", groups: [group.id] }) });
      expect(patched.status).toBe(200);
      const updated = (await patched.json() as { collection: Record<string, unknown> }).collection;
      expect(updated).toMatchObject({ name: "Hob 项目手册", description: "改过的说明", domain: "project", scope: "group", groups: [group.id] });
      expect(updated).not.toHaveProperty("assistants");

      const list = await (await app.request("/api/knowledge", { headers })).json() as { collections: Record<string, unknown>[] };
      expect(list.collections).toHaveLength(1);
      expect(list.collections[0]).toMatchObject({ id: collection.id, scope: "group", domain: "project", count: 0 });

      // 写错的群 / 助手 / 枚举值都 400，且不改动已有的库
      const bad = async (body: unknown) => (await app.request(`/api/knowledge/collections/${collection.id}`, { method: "PATCH", headers, body: JSON.stringify(body) })).status;
      expect(await bad({ scope: "everyone" })).toBe(400);
      expect(await bad({ groups: ["g-没有这个群"] })).toBe(400);
      expect(await bad({ assistants: ["a-没有这个助手"] })).toBe(400);
      expect(await bad({ name: "  " })).toBe(400);
      expect(hob.runtime.knowledge.collectionList()[0]).toMatchObject({ name: "Hob 项目手册", scope: "group" });
      // 新建时缺名称也拒绝
      expect((await app.request("/api/knowledge/collections", { method: "POST", headers, body: JSON.stringify({ description: "只有说明" }) })).status).toBe(400);
    } finally { hob.close(); }
  });

  it("英文界面下新错误也翻过来", async () => {
    const hob = makeHob({}, { settings: { general: { locale: "en" } } });
    try {
      const { app, cookie } = await appWithCookie(hob.runtime, hob.home);
      const response = await app.request("/api/knowledge/collections", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ name: "库", scope: "everyone" }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Scope must be one of global / group / restricted." });
    } finally { hob.close(); }
  });

  it("接口：助手侧只收 knowledgeExclude，并算进资料里的可查库", async () => {
    const hob = makeHob();
    try {
      const { app, cookie } = await appWithCookie(hob.runtime, hob.home);
      const headers = { cookie, "content-type": "application/json" };
      const keep = await hob.runtime.knowledge.createCollection({ name: "留着" });
      const drop = await hob.runtime.knowledge.createCollection({ name: "排除掉" });
      const patch = (body: unknown) => app.request("/api/assistants/hob", { method: "PATCH", headers, body: JSON.stringify(body) });
      expect((await patch({ knowledgeExclude: [drop.id] })).status).toBe(200);
      expect(hob.runtime.store.assistant("hob")?.knowledgeExclude).toEqual([drop.id]);
      const profile = await (await app.request("/api/assistants/hob/profile", { headers })).json() as { knowledgeCollections: { id: string }[]; assistant: { knowledgeExclude: string[] } };
      expect(profile.assistant.knowledgeExclude).toEqual([drop.id]);
      expect(profile.knowledgeCollections.map((item) => item.id)).toEqual([keep.id]);
      // 非列表、不存在的库都拒绝
      expect((await patch({ knowledgeExclude: drop.id })).status).toBe(400);
      expect((await patch({ knowledgeExclude: ["kc-不存在"] })).status).toBe(400);
      expect(hob.runtime.store.assistant("hob")?.knowledgeExclude).toEqual([drop.id]);
    } finally { hob.close(); }
  });
});

describe("提示词和工具跟着可查库走", () => {
  it("列出带说明的库；排除之后提示词和 search_knowledge 一起消失", async () => {
    const hob = makeHob();
    try {
      const description = "Hob 的架构、部署方式和开发约定；问这个项目怎么跑、怎么改的时候查";
      const collection = await hob.runtime.knowledge.createCollection({ name: "Hob 项目手册", description });
      hob.faux.setResponses([text("好")]);
      await hob.runtime.router.send("hob", { text: "你好" });
      await hob.runtime.router.waitIdle("hob");
      const state = await hob.runtime.router.ensure("hob");
      const label = knowledgeLabels([{ name: "Hob 项目手册", description }])[0]!;
      expect(label.endsWith("…）")).toBe(true); // 超过 30 字截断
      expect(state.session!.systemPrompt).toContain(`能查的知识库：${label}。问到可能写在这些库里的内容`);
      expect(state.session!.getActiveToolNames()).toContain("search_knowledge");

      hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, knowledgeExclude: [collection.id] });
      hob.faux.setResponses([text("好")]);
      await hob.runtime.router.send("hob", { text: "继续" });
      await hob.runtime.router.waitIdle("hob");
      expect(state.session!.systemPrompt).not.toContain("能查的知识库");
      expect(state.session!.getActiveToolNames()).not.toContain("search_knowledge");
    } finally { hob.close(); }
  });

  it("任务提示词里也带说明", async () => {
    const hob = makeHob();
    try {
      await hob.runtime.knowledge.createCollection({ name: "素材库", description: "截图、文档、网页" });
      const opened: string[] = [];
      const open = hob.runtime.pi.open.bind(hob.runtime.pi);
      const spy = vi.spyOn(hob.runtime.pi, "open").mockImplementation(async (options) => {
        opened.push(options.systemPrompt());
        return open(options);
      });
      try {
        hob.faux.setResponses([call("report", { outcome: "done", result: "好" }), text("好")]);
        await hob.runtime.jobs.start("hob", { title: "查资料", instruction: "查资料" });
        await hob.runtime.jobs.waitIdle();
        expect(opened[0]).toContain("能查的知识库：素材库（截图、文档、网页）");
      } finally { spy.mockRestore(); }
    } finally { hob.close(); }
  });

  it("群库只给群成员，restricted 库只给白名单", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, id: "ops", name: "运维", primary: false });
      const group = hob.runtime.groups.create({ name: "交付小组", purpose: "一起做软件", ownerId: "hob", members: ["hob"] });
      const groupCollection = await hob.runtime.knowledge.createCollection({ name: "交付资料", scope: "group", groups: [group.id] });
      const onlyOps = await hob.runtime.knowledge.createCollection({ name: "运维手册", scope: "restricted", assistants: ["ops"] });
      expect(boundKnowledge(hob.runtime, "hob").map((item) => item.id)).toEqual([groupCollection.id]);
      expect(boundKnowledge(hob.runtime, "ops").map((item) => item.id)).toEqual([onlyOps.id]);
      // 助手进群之后就能查群库
      hob.runtime.groups.update(group.id, { members: ["hob", "ops"] });
      expect(boundKnowledge(hob.runtime, "ops").map((item) => item.id)).toEqual([groupCollection.id, onlyOps.id]);
    } finally { hob.close(); }
  });
});
