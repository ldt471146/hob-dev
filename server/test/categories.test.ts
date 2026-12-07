// 助手与群分类（文件夹）：存储、接口、校验、删除后成员回未分类、写守卫、并发与坏数据。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CATEGORY_ERROR_CODES, CATEGORY_LIMIT_PER_KIND } from "../../shared/categories.ts";
import type { AssistantSummary, Group } from "../../shared/types.ts";
import { categoriesPath } from "../src/categories.ts";
import { createApp } from "../src/http.ts";
import { makeHob, type TestHob } from "./helpers.ts";

const hobbits: TestHob[] = [];
afterEach(() => { for (const hob of hobbits.splice(0)) hob.close(); });

const MARK = { "X-Hob-Category-Request": "1" };

type App = ReturnType<typeof createApp>;
type Json = (path: string, method: string, body?: unknown, extra?: Record<string, string>) => Promise<Response>;
type ListBody = { assistants: { id: string; name: string; kind: string; order: number; count: number }[]; groups: { id: string; name: string; kind: string; order: number; count: number }[] };

interface TestContext {
  hob: TestHob;
  app: App;
  cookie: string;
  json: Json;
  get: (path: string) => Promise<Response>;
}

async function setup(): Promise<TestContext> {
  const hob = makeHob({}, { memory: "off" });
  hobbits.push(hob);
  const app = createApp(hob.runtime, { home: hob.home });
  const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const json: Json = (path, method, body, extra = {}) =>
    app.request(path, {
      method,
      headers: { cookie, "content-type": "application/json", ...MARK, ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const get = (path: string) => app.request(path, { headers: { cookie } });
  return { hob, app, cookie, json, get };
}

async function list(ctx: TestContext): Promise<ListBody> {
  const response = await ctx.get("/api/categories");
  expect(response.status).toBe(200);
  return await response.json() as ListBody;
}

/** 建一个分类，返回它的 id。 */
async function makeCategory(ctx: TestContext, name: string, kind = "assistant"): Promise<string> {
  const response = await ctx.json("/api/categories", "POST", { name, kind });
  expect(response.status).toBe(201);
  return ((await response.json()) as { category: { id: string } }).category.id;
}

function addAssistant(hob: TestHob, id: string, name: string): void {
  const base = hob.runtime.store.assistant("hob")!;
  hob.runtime.store.saveAssistant({ ...base, id, name, duty: "干活", primary: false, pinned: false, sprite: "page" });
}

function addGroup(hob: TestHob, name: string): Group {
  return hob.runtime.groups.create({ name, purpose: "一起干活", ownerId: "hob", members: ["hob"] });
}

function readProfile(home: string, id: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(home, "assistants", id, "profile.json"), "utf8")) as Record<string, unknown>;
}

describe("分类的存储", () => {
  it("没有文件时按空列表处理，GET 不建文件、不报错", async () => {
    const ctx = await setup();
    expect(existsSync(categoriesPath(ctx.hob.home))).toBe(false);
    expect(await list(ctx)).toEqual({ assistants: [], groups: [] });
    expect(existsSync(categoriesPath(ctx.hob.home))).toBe(false);
  });

  it("写入 version:1 的 JSON，原子落盘（没有残留的 .tmp）", async () => {
    const ctx = await setup();
    const id = await makeCategory(ctx, "开发");
    const raw = JSON.parse(readFileSync(categoriesPath(ctx.hob.home), "utf8")) as { version: number; items: { id: string; name: string; kind: string; order: number; createdAt: string }[] };
    expect(raw.version).toBe(1);
    expect(raw.items).toEqual([{ id, name: "开发", kind: "assistant", order: 0, createdAt: expect.any(String) }]);
    expect(id).toMatch(/^cat-[a-z0-9]{6}$/);
    expect(raw.items[0]!.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(existsSync(`${categoriesPath(ctx.hob.home)}.${process.pid}.${Date.now()}.tmp`)).toBe(false);
  });

  it("文件读坏了按空列表处理，下次写入前把坏文件挪开留底", async () => {
    const ctx = await setup();
    writeFileSync(categoriesPath(ctx.hob.home), "{ 这不是 JSON");
    expect(await list(ctx)).toEqual({ assistants: [], groups: [] });
    await makeCategory(ctx, "开发");
    expect((JSON.parse(readFileSync(categoriesPath(ctx.hob.home), "utf8")) as { items: unknown[] }).items).toHaveLength(1);
    const leftovers = (await import("node:fs")).readdirSync(join(ctx.hob.home, "system")).filter((name) => name.startsWith("categories.json.corrupt-"));
    expect(leftovers).toHaveLength(1);
  });

  it("文件里某一条坏了只跳过那一条", async () => {
    const ctx = await setup();
    writeFileSync(categoriesPath(ctx.hob.home), JSON.stringify({ version: 1, items: [
      { id: "cat-ok0001", name: "好的", kind: "assistant", order: 0, createdAt: "2026-12-07T00:00:00.000Z" },
      { id: "cat-bad001", name: "", kind: "assistant", order: 1, createdAt: "2026-12-07T00:00:00.000Z" },
      { id: "cat-bad002", name: "类型不对", kind: "topic", order: 2, createdAt: "2026-12-07T00:00:00.000Z" },
    ] }));
    expect((await list(ctx)).assistants.map((item) => item.name)).toEqual(["好的"]);
  });
});

describe("GET /api/categories", () => {
  it("两类分开给，按 order 排，count 按现在的助手/群现算", async () => {
    const ctx = await setup();
    addAssistant(ctx.hob, "a1", "写周报");
    addAssistant(ctx.hob, "a2", "查资料");
    const group = addGroup(ctx.hob, "家里机器");
    const dev = await makeCategory(ctx, "开发");
    const write = await makeCategory(ctx, "写作");
    const home = await makeCategory(ctx, "家里", "group");
    // 话题不算群分类
    ctx.hob.runtime.groups.createTopic(group.id, "一件事", "user");

    expect((await ctx.json("/api/assistants/a1", "PATCH", { category: dev })).status).toBe(200);
    expect((await ctx.json("/api/assistants/a2", "PATCH", { category: dev })).status).toBe(200);
    expect((await ctx.json(`/api/groups/${group.id}`, "PATCH", { category: home })).status).toBe(200);

    const body = await list(ctx);
    expect(body.assistants).toEqual([
      expect.objectContaining({ id: dev, name: "开发", kind: "assistant", order: 0, count: 2 }),
      expect.objectContaining({ id: write, name: "写作", kind: "assistant", order: 1, count: 0 }),
    ]);
    expect(body.groups).toEqual([expect.objectContaining({ id: home, name: "家里", kind: "group", order: 0, count: 1 })]);

    // 移出一个，count 立刻跟着变（不从文件里读缓存）
    expect((await ctx.json("/api/assistants/a2", "PATCH", { category: null })).status).toBe(200);
    expect((await list(ctx)).assistants[0]!.count).toBe(1);
    // 删掉助手，count 也跟着变
    ctx.hob.runtime.store.deleteAssistant("a1");
    expect((await list(ctx)).assistants[0]!.count).toBe(0);
  });
});

describe("POST /api/categories", () => {
  it("建分类：名称去首尾空白，同类内大小写不敏感地不重名，不同类可以同名", async () => {
    const ctx = await setup();
    expect((await ctx.json("/api/categories", "POST", { name: "  开发  ", kind: "assistant" })).status).toBe(201);
    expect((await list(ctx)).assistants[0]!.name).toBe("开发");
    const dup = await ctx.json("/api/categories", "POST", { name: "开发", kind: "assistant" });
    expect(dup.status).toBe(409);
    expect((await dup.json()).code).toBe(CATEGORY_ERROR_CODES.duplicate);

    expect((await ctx.json("/api/categories", "POST", { name: "Work", kind: "assistant" })).status).toBe(201);
    expect((await ctx.json("/api/categories", "POST", { name: "wOrK", kind: "assistant" })).status).toBe(409);

    // 同名不同类不算冲突
    expect((await ctx.json("/api/categories", "POST", { name: "开发", kind: "group" })).status).toBe(201);
    // 去掉空白后也算重名
    expect((await ctx.json("/api/categories", "POST", { name: " 开发 ", kind: "assistant" })).status).toBe(409);
  });

  it("名称 1–24 字，按字符数算；空、超长、非文字 400", async () => {
    const ctx = await setup();
    expect((await ctx.json("/api/categories", "POST", { name: "   ", kind: "assistant" })).status).toBe(400);
    expect((await ctx.json("/api/categories", "POST", { name: 12, kind: "assistant" })).status).toBe(400);
    expect((await ctx.json("/api/categories", "POST", { name: "x".repeat(25), kind: "assistant" })).status).toBe(400);
    expect((await ctx.json("/api/categories", "POST", { name: "a".repeat(24), kind: "assistant" })).status).toBe(201);
    // 24 个 emoji 也算 24 字
    expect((await ctx.json("/api/categories", "POST", { name: "🐱".repeat(24), kind: "assistant" })).status).toBe(201);
    expect((await ctx.json("/api/categories", "POST", { name: "🐱".repeat(25), kind: "assistant" })).status).toBe(400);
    expect((await ctx.json("/api/categories", "POST", { name: "带\n换行", kind: "assistant" })).status).toBe(400);
  });

  it("kind 只能是 assistant / group，别的 400；请求体不是对象 400", async () => {
    const ctx = await setup();
    for (const kind of ["topic", "", null, 1, undefined]) {
      const response = await ctx.json("/api/categories", "POST", { name: "开发", kind });
      expect(response.status).toBe(400);
      expect((await response.json()).code).toBe(CATEGORY_ERROR_CODES.badRequest);
    }
    expect((await ctx.json("/api/categories", "POST", ["开发"])).status).toBe(400);
    expect((await ctx.json("/api/categories", "POST")).status).toBe(400);
  });

  it("每类最多 50 个，第 51 个 400；另一类不受影响", async () => {
    const ctx = await setup();
    for (let i = 0; i < CATEGORY_LIMIT_PER_KIND; i += 1) expect((await ctx.json("/api/categories", "POST", { name: `分类${i}`, kind: "assistant" })).status).toBe(201);
    const over = await ctx.json("/api/categories", "POST", { name: "第 51 个", kind: "assistant" });
    expect(over.status).toBe(400);
    expect((await over.json()).code).toBe(CATEGORY_ERROR_CODES.limit);
    expect((await ctx.json("/api/categories", "POST", { name: "群分类", kind: "group" })).status).toBe(201);
  });
});

describe("PATCH /api/categories/:id", () => {
  it("改名；重名 409；分类不存在 404；名称超长 400", async () => {
    const ctx = await setup();
    const dev = await makeCategory(ctx, "开发");
    await makeCategory(ctx, "写作");
    expect((await ctx.json(`/api/categories/${dev}`, "PATCH", { name: "写代码" })).status).toBe(200);
    expect((await list(ctx)).assistants.map((item) => item.name)).toEqual(["写代码", "写作"]);
    expect((await ctx.json(`/api/categories/${dev}`, "PATCH", { name: "写作" })).status).toBe(409);
    expect((await ctx.json(`/api/categories/${dev}`, "PATCH", { name: "" })).status).toBe(400);
    const missing = await ctx.json("/api/categories/cat-nope00", "PATCH", { name: "随便" });
    expect(missing.status).toBe(404);
    expect((await missing.json()).code).toBe(CATEGORY_ERROR_CODES.notFound);
  });

  it("改 order 是「挪到第几个」：同类整体重排成 0..n-1，别的类不动", async () => {
    const ctx = await setup();
    const a = await makeCategory(ctx, "甲");
    const b = await makeCategory(ctx, "乙");
    const c = await makeCategory(ctx, "丙");
    const g = await makeCategory(ctx, "群一", "group");
    expect((await list(ctx)).assistants.map((item) => item.name)).toEqual(["甲", "乙", "丙"]);

    expect((await ctx.json(`/api/categories/${c}`, "PATCH", { order: 0 })).status).toBe(200);
    let body = await list(ctx);
    expect(body.assistants.map((item) => item.name)).toEqual(["丙", "甲", "乙"]);
    expect(body.assistants.map((item) => item.order)).toEqual([0, 1, 2]);

    expect((await ctx.json(`/api/categories/${a}`, "PATCH", { order: 2 })).status).toBe(200);
    expect((await list(ctx)).assistants.map((item) => item.name)).toEqual(["丙", "乙", "甲"]);
    // 超出范围夹到两端
    expect((await ctx.json(`/api/categories/${a}`, "PATCH", { order: 99 })).status).toBe(200);
    expect((await list(ctx)).assistants.map((item) => item.name)).toEqual(["丙", "乙", "甲"]);
    expect((await ctx.json(`/api/categories/${a}`, "PATCH", { order: -5 })).status).toBe(200);
    expect((await list(ctx)).assistants.map((item) => item.name)).toEqual(["甲", "丙", "乙"]);
    // 顺序不是数字 400
    expect((await ctx.json(`/api/categories/${a}`, "PATCH", { order: "1" })).status).toBe(400);
    // 群分类没被带动
    expect((await list(ctx)).groups).toEqual([expect.objectContaining({ id: g, order: 0 })]);
    // 改名和挪位可以一起来
    expect((await ctx.json(`/api/categories/${b}`, "PATCH", { name: "乙乙", order: 0 })).status).toBe(200);
    body = await list(ctx);
    expect(body.assistants.map((item) => item.name)).toEqual(["乙乙", "甲", "丙"]);
  });
});

describe("DELETE /api/categories/:id", () => {
  it("删分类：成员回未分类、助手和群都还在，count 与列表都跟着变", async () => {
    const ctx = await setup();
    addAssistant(ctx.hob, "a1", "写周报");
    addAssistant(ctx.hob, "a2", "查资料");
    const group = addGroup(ctx.hob, "家里机器");
    const dev = await makeCategory(ctx, "开发");
    const keep = await makeCategory(ctx, "保留");
    const home = await makeCategory(ctx, "家里", "group");
    await ctx.json("/api/assistants/a1", "PATCH", { category: dev });
    await ctx.json("/api/assistants/a2", "PATCH", { category: keep });
    await ctx.json(`/api/groups/${group.id}`, "PATCH", { category: home });

    const response = await ctx.json(`/api/categories/${dev}`, "DELETE");
    expect(response.status).toBe(200);
    const body = await response.json() as ListBody & { ok: true; removed: { id: string }; cleared: { assistants: number; groups: number } };
    expect(body.removed.id).toBe(dev);
    expect(body.cleared).toEqual({ assistants: 1, groups: 0 });
    expect(body.assistants.map((item) => item.name)).toEqual(["保留"]);
    expect(body.assistants[0]!.order).toBe(0);

    // 助手还在，档案上已经没有 category 字段
    expect(ctx.hob.runtime.store.assistant("a1")).toMatchObject({ id: "a1", name: "写周报" });
    expect("category" in readProfile(ctx.hob.home, "a1")).toBe(false);
    // 没被牵连的那个还留着
    expect(ctx.hob.runtime.store.assistant("a2")!.category).toBe(keep);
    // 群不在这个分类里，没被牵连
    expect(ctx.hob.runtime.store.group(group.id)).toMatchObject({ id: group.id, name: "家里机器", category: home });

    // 列表和 count 都对
    expect((await list(ctx)).assistants).toEqual([expect.objectContaining({ id: keep, count: 1, order: 0 })]);
    expect((await list(ctx)).groups).toEqual([expect.objectContaining({ id: home, count: 1 })]);

    // 再删一次 404
    expect((await ctx.json(`/api/categories/${dev}`, "DELETE")).status).toBe(404);

    // 删群分类：群还在，回到未分类
    const groupDelete = await ctx.json(`/api/categories/${home}`, "DELETE");
    expect(groupDelete.status).toBe(200);
    expect(((await groupDelete.json()) as { cleared: { assistants: number; groups: number } }).cleared).toEqual({ assistants: 0, groups: 1 });
    expect(ctx.hob.runtime.store.group(group.id)).toMatchObject({ id: group.id, name: "家里机器" });
    expect(ctx.hob.runtime.store.group(group.id)!.category).toBeUndefined();
    expect((await list(ctx)).groups).toEqual([]);
  });

  it("删不存在的分类 404，不动任何东西", async () => {
    const ctx = await setup();
    addAssistant(ctx.hob, "a1", "写周报");
    expect((await ctx.json("/api/categories/cat-nope00", "DELETE")).status).toBe(404);
    expect(ctx.hob.runtime.store.assistant("a1")).toBeTruthy();
  });
});

describe("助手/群 PATCH 的 category 字段", () => {
  it("助手：设分类、移出分类、指向不存在的分类 404、类型不对 400", async () => {
    const ctx = await setup();
    addAssistant(ctx.hob, "a1", "写周报");
    const dev = await makeCategory(ctx, "开发");
    const groupCat = await makeCategory(ctx, "家里", "group");

    const ok = await ctx.json("/api/assistants/a1", "PATCH", { category: dev });
    expect(ok.status).toBe(200);
    expect((await ok.json() as { assistant: AssistantSummary }).assistant.category).toBe(dev);
    expect(ctx.hob.runtime.store.assistant("a1")!.category).toBe(dev);

    const missing = await ctx.json("/api/assistants/a1", "PATCH", { category: "cat-nope00" });
    expect(missing.status).toBe(404);
    expect((await missing.json()).code).toBe(CATEGORY_ERROR_CODES.notFound);
    expect(ctx.hob.runtime.store.assistant("a1")!.category).toBe(dev);

    expect((await ctx.json("/api/assistants/a1", "PATCH", { category: groupCat })).status).toBe(400);
    expect((await ctx.json("/api/assistants/a1", "PATCH", { category: 42 })).status).toBe(400);

    // null 和空串都是移出分类
    expect((await ctx.json("/api/assistants/a1", "PATCH", { category: null })).status).toBe(200);
    expect(ctx.hob.runtime.store.assistant("a1")!.category).toBeUndefined();
    expect("category" in readProfile(ctx.hob.home, "a1")).toBe(false);
    await ctx.json("/api/assistants/a1", "PATCH", { category: dev });
    expect((await ctx.json("/api/assistants/a1", "PATCH", { category: "" })).status).toBe(200);
    expect(ctx.hob.runtime.store.assistant("a1")!.category).toBeUndefined();
    // 没给 category 的 PATCH 不动它
    await ctx.json("/api/assistants/a1", "PATCH", { category: dev });
    await ctx.json("/api/assistants/a1", "PATCH", { notify: false });
    expect(ctx.hob.runtime.store.assistant("a1")!.category).toBe(dev);
    expect((await list(ctx)).assistants[0]!.count).toBe(1);
  });

  it("群：设分类、移出分类、话题不分类 400", async () => {
    const ctx = await setup();
    const group = addGroup(ctx.hob, "家里机器");
    const home = await makeCategory(ctx, "家里", "group");
    const topic = ctx.hob.runtime.groups.createTopic(group.id, "一件事", "user");

    const ok = await ctx.json(`/api/groups/${group.id}`, "PATCH", { category: home });
    expect(ok.status).toBe(200);
    expect((await ok.json() as Group).category).toBe(home);
    expect(ctx.hob.runtime.store.group(group.id)!.category).toBe(home);

    expect((await ctx.json(`/api/groups/${group.id}`, "PATCH", { category: "cat-nope00" })).status).toBe(404);
    expect((await ctx.json(`/api/groups/${group.id}`, "PATCH", { category: null })).status).toBe(200);
    expect(ctx.hob.runtime.store.group(group.id)!.category).toBeUndefined();
    expect((await ctx.json(`/api/groups/${topic.id}`, "PATCH", { category: home })).status).toBe(400);
  });

  it("新建助手/群时就能选分类；分类不存在就不建", async () => {
    const ctx = await setup();
    const dev = await makeCategory(ctx, "开发");
    const home = await makeCategory(ctx, "家里", "group");
    const created = await ctx.json("/api/assistants", "POST", { name: "周报助手", category: dev });
    expect(created.status).toBe(201);
    const assistant = (await created.json() as { assistant: AssistantSummary }).assistant;
    expect(assistant.category).toBe(dev);
    expect((await list(ctx)).assistants[0]!.count).toBe(1);

    const group = await ctx.json("/api/groups", "POST", { name: "新群", purpose: "干活", ownerId: "hob", members: ["hob"], category: home });
    expect(group.status).toBe(201);
    expect((await group.json() as Group).category).toBe(home);
    expect((await list(ctx)).groups[0]!.count).toBe(1);

    expect((await ctx.json("/api/assistants", "POST", { name: "另一个", category: "cat-nope00" })).status).toBe(404);
    expect(ctx.hob.runtime.store.assistant("另一个")).toBeUndefined();
  });
});

describe("指向不存在的分类", () => {
  it("返回时按未分类处理，但档案里的字段留着（不自动删）", async () => {
    const ctx = await setup();
    addAssistant(ctx.hob, "a1", "写周报");
    const dev = await makeCategory(ctx, "开发");
    await ctx.json("/api/assistants/a1", "PATCH", { category: dev });
    // 手改档案指到一个不存在的分类（等价于从旧备份恢复、分类文件丢了）
    const path = join(ctx.hob.home, "assistants", "a1", "profile.json");
    writeFileSync(path, JSON.stringify({ ...readProfile(ctx.hob.home, "a1"), category: "cat-gone00" }));

    const bootstrap = await ctx.get("/api/bootstrap");
    expect(bootstrap.status).toBe(200);
    const body = await bootstrap.json() as { assistants: AssistantSummary[] };
    expect(body.assistants.find((item) => item.id === "a1")!.category).toBeUndefined();
    // GET /api/categories 不会把它算进任何一个分类
    expect((await list(ctx)).assistants[0]!.count).toBe(0);

    // 改别的字段不会顺手把这一行抹掉
    expect((await ctx.json("/api/assistants/a1", "PATCH", { notify: false })).status).toBe(200);
    expect(readProfile(ctx.hob.home, "a1").category).toBe("cat-gone00");
    expect(ctx.hob.runtime.store.assistant("a1")!.category).toBe("cat-gone00");
  });

  it("群也一样", async () => {
    const ctx = await setup();
    const group = addGroup(ctx.hob, "家里机器");
    const path = join(ctx.hob.home, "groups", group.id, "group.json");
    writeFileSync(path, JSON.stringify({ ...group, category: "cat-gone00" }));
    const response = await ctx.get("/api/groups");
    const body = await response.json() as Group[];
    expect(body.find((item) => item.id === group.id)!.category).toBeUndefined();
    expect((JSON.parse(readFileSync(path, "utf8")) as { category?: string }).category).toBe("cat-gone00");
  });
});

describe("写守卫", () => {
  it("缺 X-Hob-Category-Request 或跨站 Origin 一律 403，数据不变；未登录 401", async () => {
    const ctx = await setup();
    const dev = await makeCategory(ctx, "开发");
    const post = (headers: Record<string, string>) => ctx.json("/api/categories", "POST", { name: "新分类", kind: "assistant" }, headers);
    const patch = (headers: Record<string, string>) => ctx.json(`/api/categories/${dev}`, "PATCH", { name: "改名" }, headers);
    const del = (headers: Record<string, string>) => ctx.json(`/api/categories/${dev}`, "DELETE", undefined, headers);

    for (const [name, call] of [["POST", post], ["PATCH", patch], ["DELETE", del]] as const) {
      // 用空字符串覆盖掉默认带的标记头
      const missing = await call({ "X-Hob-Category-Request": "" });
      expect(missing.status, `${name} 缺标记头`).toBe(403);
      expect((await missing.json()).code).toBe(CATEGORY_ERROR_CODES.forbidden);
      const cross = await call({ origin: "https://evil.test" });
      expect(cross.status, `${name} 跨站`).toBe(403);
      expect((await cross.json()).code).toBe(CATEGORY_ERROR_CODES.forbidden);
    }
    expect((await list(ctx)).assistants).toEqual([expect.objectContaining({ id: dev, name: "开发" })]);

    // 同源 Origin 放行
    const same = await ctx.json("/api/categories", "POST", { name: "同源", kind: "assistant" }, { origin: "http://localhost", host: "localhost" });
    expect(same.status).toBe(201);
    // sec-fetch-site 跨站也挡
    expect((await ctx.json("/api/categories", "POST", { name: "跨站", kind: "assistant" }, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    // 没登录 401
    expect((await ctx.app.request("/api/categories")).status).toBe(401);
  });
});

describe("并发", () => {
  it("两个请求同时建同名分类，只有一个成功", async () => {
    const ctx = await setup();
    const responses = await Promise.all([
      ctx.json("/api/categories", "POST", { name: "同时", kind: "assistant" }),
      ctx.json("/api/categories", "POST", { name: "同时", kind: "assistant" }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    expect((await list(ctx)).assistants).toHaveLength(1);
  });

  it("同时挪两个不同分类的 order，文件不坏、顺序仍然完整", async () => {
    const ctx = await setup();
    const a = await makeCategory(ctx, "甲");
    const b = await makeCategory(ctx, "乙");
    await makeCategory(ctx, "丙");
    await Promise.all([
      ctx.json(`/api/categories/${a}`, "PATCH", { order: 2 }),
      ctx.json(`/api/categories/${b}`, "PATCH", { order: 0 }),
    ]);
    const body = await list(ctx);
    expect(body.assistants.map((item) => item.order).sort()).toEqual([0, 1, 2]);
    expect(new Set(body.assistants.map((item) => item.id)).size).toBe(3);
  });
});

describe("分类事件", () => {
  it("增删改都推 categories 事件，前端据此重拉", async () => {
    const ctx = await setup();
    let count = 0;
    ctx.hob.runtime.bus.subscribe((event) => { if (event.type === "categories") count += 1; });
    const dev = await makeCategory(ctx, "开发");
    await ctx.json(`/api/categories/${dev}`, "PATCH", { name: "写代码" });
    await ctx.json(`/api/categories/${dev}`, "DELETE");
    expect(count).toBe(3);
  });
});
