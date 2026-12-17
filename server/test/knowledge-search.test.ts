import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Bus } from "../src/bus.ts";
import { KnowledgeStore } from "../src/knowledge.ts";
import { Store } from "../src/store.ts";
import { writeSecret } from "../src/secrets.ts";
import type { EmbeddingSettings } from "../../shared/types.ts";
import { createApp } from "../src/http.ts";
import { makeHob } from "./helpers.ts";

afterEach(() => vi.unstubAllGlobals());
describe("索引生命周期和检索", () => {
  it("加入、重建、检索、失败重试与移除", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-index-"));
    const store = new Store(home); store.init();
    let config: EmbeddingSettings = { source: "off" };
    const knowledge = new KnowledgeStore(home, new Bus(), store, undefined, () => config);
    try {
      const path = join(home, "doc.txt"); writeFileSync(path, ("知识库支持中文搜索，用户可以搜索文件。\n\n").repeat(180));
      const col = await knowledge.createCollection("文档");
      const entry = (await knowledge.collect({ origin: "chat", path, assistantId: "hob" }))!;
      await knowledge.updateEntry(entry.id, { collections: [col.id] });
      await knowledge.whenIndexed();
      expect((await knowledge.entry(entry.id))?.entry.index?.state).toBe("ready");
      await knowledge.updateEntry(entry.id, { name: "新名称.txt" });
      expect((await knowledge.entry(entry.id, 0))?.chunk?.heading).toBe("新名称.txt");
      const result = await knowledge.search("中文", [col.id]);
      expect(result).toHaveLength(3);
      expect(result[0]?.chunk.text).toContain("中文");
      expect((await knowledge.search("文", [col.id])).length).toBeGreaterThan(0);
      expect(await knowledge.search("无关天气", [col.id], { gate: true })).toHaveLength(0);
      // 只有关键词时自动检索一律不附，相关问题也一样
      expect(await knowledge.search("中文搜索", [col.id], { gate: true })).toHaveLength(0);
      config = { source: "openai", baseUrl: "http://example.invalid", model: "fake" };
      writeSecret(home, "embedding", "fake-key");
      vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
        const { input } = JSON.parse(String(init.body)) as { input: string[] };
        return Response.json({ data: input.map((text, index) => { const hash = createHash("sha256").update(text).digest(); return { index, embedding: [hash[0]! + 1, hash[1]! + 1] }; }) });
      });
      await knowledge.refreshIndexes(true); await knowledge.whenIndexed();
      expect((await knowledge.entry(entry.id))?.entry.index?.state).toBe("ready");
      expect(existsSync(join(home, "knowledge", "index", `${entry.hash}.vec`))).toBe(true);
      vi.stubGlobal("fetch", async () => new Response("故障", { status: 400 }));
      expect((await knowledge.search("中文", [col.id])).length).toBeGreaterThan(0);
      await knowledge.refreshIndexes(true); await knowledge.whenIndexed();
      expect((await knowledge.entry(entry.id))?.entry.index).toMatchObject({ state: "failed", error: expect.stringContaining("故障") });
      vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
        const { input } = JSON.parse(String(init.body)) as { input: string[] };
        return Response.json({ data: input.map((_, index) => ({ index, embedding: [1, 2] })) });
      });
      await knowledge.reindex(col.id); await knowledge.whenIndexed();
      expect((await knowledge.entry(entry.id, 0))?.chunk?.index).toBe(0);
      expect((await knowledge.search("中文", [col.id], { gate: true })).length).toBeGreaterThan(0);
      writeFileSync(path, "新版本中文内容");
      await knowledge.collect({ origin: "chat", path, assistantId: "hob" }); await knowledge.whenIndexed();
      const updated = (await knowledge.entry(entry.id))!.entry;
      expect(updated.hash).not.toBe(entry.hash);
      expect(updated.index?.state).toBe("ready");
      const emptyPath = join(home, "empty.html"); writeFileSync(emptyPath, "<script>secret()</script><style>body {}</style>");
      const empty = (await knowledge.upload({ path: emptyPath, name: "empty.html" }, col.id))!;
      await knowledge.whenIndexed();
      expect((await knowledge.entry(empty.id))?.entry.index).toMatchObject({ state: "unsupported", error: "文件没有可索引的文字" });
      expect((await knowledge.list()).collections.find((c) => c.id === col.id)).toMatchObject({ count: 2, indexed: 1, failed: 0, unsupported: 1 });
      await knowledge.updateEntry(entry.id, { collections: [] }); await knowledge.whenIndexed();
      expect(existsSync(join(home, "knowledge", "index", `${updated.hash}.json`))).toBe(false);
      expect((await knowledge.entry(entry.id))?.entry.index).toBeUndefined();
    } finally { await knowledge.whenIndexed(); rmSync(home, { recursive: true, force: true }); }
  });
  it("索引重建会刷新缓存，条目更新和删除不返回旧结果", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-index-cache-"));
    const store = new Store(home); store.init();
    const knowledge = new KnowledgeStore(home, new Bus(), store);
    try {
      await knowledge.whenIndexed();
      const col = await knowledge.createCollection("缓存失效");
      const path = join(home, "cache.txt");
      writeFileSync(path, "# 标题\n旧版苹果香蕉词条和正文。");
      const entry = (await knowledge.collect({ origin: "chat", path, assistantId: "hob" }))!;
      await knowledge.updateEntry(entry.id, { collections: [col.id] });
      await knowledge.whenIndexed();
      expect(await knowledge.search("苹果香蕉", [col.id])).not.toHaveLength(0);

      // 模拟内容文件被外部修正但哈希/路径暂未更新；强制重建必须淘汰同 hash 的内存索引。
      writeFileSync(entry.path, "# 标题\n重建后的电脑键盘词条和正文。");
      await knowledge.refreshIndexes(true);
      await knowledge.whenIndexed();
      expect(await knowledge.search("电脑键盘", [col.id])).not.toHaveLength(0);
      expect(await knowledge.search("苹果香蕉", [col.id])).toHaveLength(0);

      writeFileSync(path, "# 标题\n更新后的另一套内容。");
      await knowledge.collect({ origin: "chat", path, assistantId: "hob" });
      await knowledge.whenIndexed();
      expect(await knowledge.search("电脑键盘", [col.id])).toHaveLength(0);
      expect(await knowledge.search("另一套内容", [col.id])).not.toHaveLength(0);

      await knowledge.deleteEntry(entry.id);
      expect(await knowledge.search("另一套内容", [col.id])).toHaveLength(0);
    } finally { await knowledge.whenIndexed(); rmSync(home, { recursive: true, force: true }); }
  });
  it("批量索引状态写入会合并，正文写入仍各自立即落盘", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-index-write-"));
    const store = new Store(home); store.init();
    const knowledge = new KnowledgeStore(home, new Bus(), store);
    try {
      await knowledge.whenIndexed();
      const col = await knowledge.createCollection("合并写入");
      let writes = 0;
      const originalWrite = (knowledge as unknown as { write: (name: string, data: unknown) => void }).write.bind(knowledge);
      (knowledge as unknown as { write: (name: string, data: unknown) => void }).write = (name, data) => {
        if (name === "entries.json") writes += 1;
        originalWrite(name, data);
      };
      const count = 5;
      for (let i = 0; i < count; i += 1) {
        const path = join(home, `doc-${i}.txt`);
        writeFileSync(path, `# 文档 ${i}\n批量写入测试文本 ${i}。`);
        await knowledge.upload({ path, name: `doc-${i}.txt` }, col.id);
      }
      await knowledge.whenIndexed();
      expect(writes).toBeLessThanOrEqual(count + 2);
      expect((await knowledge.list({ collection: col.id })).entries).toHaveLength(count);
      // whenIndexed 会把合并后的索引状态补刷到磁盘
      const persisted = JSON.parse(readFileSync(join(home, "knowledge", "entries.json"), "utf8")) as { index?: { state?: string } }[];
      expect(persisted.every((item) => item.index?.state === "ready")).toBe(true);
    } finally { await knowledge.whenIndexed(); rmSync(home, { recursive: true, force: true }); }
  });
  it("向量模型切换后索引缓存失效，同一问题复用查询向量", async () => {
    const home = mkdtempSync(join(tmpdir(), "hob-index-model-"));
    const store = new Store(home); store.init();
    let config: EmbeddingSettings = { source: "openai", baseUrl: "http://example.invalid", model: "model-a" };
    let calls = 0;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      calls += 1;
      const { input } = JSON.parse(String(init.body)) as { input: string[] };
      return Response.json({ data: input.map((text, index) => { const hash = createHash("sha256").update(text).digest(); return { index, embedding: [hash[0]! + 1, hash[1]! + 1] }; }) });
    });
    writeSecret(home, "embedding", "fake-key");
    const knowledge = new KnowledgeStore(home, new Bus(), store, undefined, () => config);
    try {
      await knowledge.whenIndexed();
      const col = await knowledge.createCollection("模型切换");
      const path = join(home, "model.txt"); writeFileSync(path, "# 标题\n模型切换缓存测试正文。");
      const entry = (await knowledge.upload({ path, name: "model.txt" }, col.id))!;
      await knowledge.whenIndexed();
      expect((await knowledge.entry(entry.id))?.entry.index?.state).toBe("ready");
      const before = calls;
      expect(await knowledge.search("模型切换", [col.id])).not.toHaveLength(0);
      expect(calls).toBe(before + 1);
      await knowledge.search("模型切换", [col.id]);
      expect(calls).toBe(before + 1);
      config = { source: "openai", baseUrl: "http://example.invalid", model: "model-b" };
      await knowledge.refreshIndexes();
      await knowledge.whenIndexed();
      const index = JSON.parse(readFileSync(join(home, "knowledge", "index", `${entry.hash}.json`), "utf8")) as { model: string };
      expect(index.model).toContain("model-b");
      const after = calls;
      expect(await knowledge.search("模型切换", [col.id])).not.toHaveLength(0);
      expect(calls).toBe(after + 1);
    } finally { await knowledge.whenIndexed(); rmSync(home, { recursive: true, force: true }); }
  });
  it("接口检验绑定并在删除知识库时清理", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const json = (method: string, body: unknown) => ({ method, headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
      const col = await hob.runtime.knowledge.createCollection("文档");
      expect((await app.request("/api/assistants/hob", json("PATCH", { knowledgeExclude: ["missing"] }))).status).toBe(400);
      expect((await app.request("/api/assistants/hob", json("PATCH", { knowledgeExclude: [col.id] }))).status).toBe(200);
      expect((await app.request(`/api/knowledge/collections/${col.id}/reindex`, json("POST", {}))).status).toBe(200);
      const path = join(hob.home, "interface.txt"); writeFileSync(path, "测试接口中的知识库原文");
      const entry = (await hob.runtime.knowledge.upload({ path, name: "interface.txt" }, col.id))!;
      await hob.runtime.knowledge.whenIndexed();
      const view = await app.request(`/api/knowledge/entries/${entry.id}?chunk=0`, { headers: { cookie } });
      expect(await view.json()).toMatchObject({ entry: { id: entry.id }, chunk: { index: 0, text: "测试接口中的知识库原文" } });
      expect((await app.request("/api/knowledge/entries/missing", { headers: { cookie } })).status).toBe(404);
      expect((await app.request(`/api/knowledge/collections/${col.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(200);
      // 库删了：排除列表里的死 id 一起清掉
      expect(hob.runtime.store.assistant("hob")?.knowledgeExclude).toEqual([]);
    } finally { await hob.runtime.knowledge.whenIndexed(); hob.close(); }
  });
});
