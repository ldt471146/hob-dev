import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bus } from "../src/bus.ts";
import { KnowledgeStore } from "../src/knowledge.ts";
import { knowledgeLink, parseKnowledgeLink } from "../../shared/knowledge.ts";
import { Store } from "../src/store.ts";
import { createApp } from "../src/http.ts";
import { call, makeHob, text } from "./helpers.ts";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });
function setup(maxBytes?: number) {
  const home = mkdtempSync(join(tmpdir(), "hob-knowledge-")); homes.push(home);
  const bus = new Bus(); const store = new Store(home); store.init();
  return { home, knowledge: new KnowledgeStore(home, bus, store, maxBytes) };
}
describe("知识库存储", () => {
  it("去重、版本、中文搜索与筛选", async () => {
    const { home, knowledge } = setup(); const path = join(home, "u-abcdef-笔记.txt");
    writeFileSync(path, "一些中文资料");
    const first = await knowledge.collect({ origin: "chat", path, assistantId: "hob", itemId: "i1" });
    expect(first?.name).toBe("笔记.txt");
    await knowledge.collect({ origin: "output", path, assistantId: "hob" });
    expect((await knowledge.list()).entries).toHaveLength(1);
    writeFileSync(path, "新版重要知识内容");
    await knowledge.collect({ origin: "chat", path, assistantId: "hob" });
    const result = await knowledge.list({ q: "知识", origin: "chat", kind: "document", assistantId: "hob" });
    expect(result.entries[0]?.snippet).toContain("重要知识");
    expect(result.entries[0]?.versions?.[0]?.hash).toBe(first?.hash);
    expect((await knowledge.list({ before: result.entries[0]!.updatedAt })).entries).toHaveLength(0);
  });
  it("HTML 搜索只收正文，不收样式和脚本", async () => {
    const { home, knowledge } = setup();
    const path = join(home, "page.html");
    writeFileSync(path, `<html><head>
      <STYLE type="text/css">\nbody { color: red; }\n</STYLE>
      <script defer>\nconst hiddenScript = "秘密";\n</script>
      </head><body><h1>真实正文</h1><p>中文资料</p></body></html>`);
    await knowledge.collect({ origin: "output", path, assistantId: "hob" });
    expect((await knowledge.list({ q: "color" })).entries).toHaveLength(0);
    expect((await knowledge.list({ q: "hiddenScript" })).entries).toHaveLength(0);
    expect((await knowledge.list({ q: "秘密" })).entries).toHaveLength(0);
    const result = await knowledge.list({ q: "中文" });
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]?.snippet).toContain("真实正文");
    expect(result.entries[0]?.snippet).toContain("中文资料");
  });
  it("删除库时保留其他库的文件，删除最后一个库时清理内容", async () => {
    const { home, knowledge } = setup(); const path = join(home, "a.txt"); writeFileSync(path, "内容");
    const a = await knowledge.createCollection("甲"); const b = await knowledge.createCollection("乙");
    const entry = (await knowledge.upload({ path, name: "a.txt" }, a.id))!;
    await knowledge.upload({ path, name: "a.txt" }, b.id);
    expect((await knowledge.list({ collection: b.id })).entries).toHaveLength(1);
    expect(await knowledge.deleteCollection(a.id)).toBe(0); expect(existsSync(entry.path)).toBe(true);
    expect(await knowledge.deleteCollection(b.id)).toBe(1); expect(existsSync(entry.path)).toBe(false);
  });
  it("并发写入保留全部条目，时间相同时也能逐页浏览", async () => {
    const { home, knowledge } = setup();
    const paths = ["a.txt", "b.txt", "c.txt"].map((name) => join(home, name));
    paths.forEach((path, index) => writeFileSync(path, `文件${index}`));
    await Promise.all(paths.map((path) => knowledge.collect({ origin: "output", path, assistantId: "hob" })));
    const seen: string[] = []; let before: string | undefined;
    for (let i = 0; i < 3; i++) {
      const page = await knowledge.list({ limit: 1, before });
      expect(page.entries).toHaveLength(1); seen.push(page.entries[0]!.id); before = page.entries[0]!.updatedAt;
      expect(page.hasMore).toBe(i < 2);
    }
    expect(new Set(seen).size).toBe(3);
    expect(await knowledge.list({ q: "文件", limit: 2 })).toMatchObject({ entries: [{ snippet: "文件2" }, { snippet: "文件1" }], hasMore: true });
    expect((await knowledge.list({ q: "文件", limit: 3 })).hasMore).toBe(false);
  });
  it("拒绝过大文件", async () => {
    const { home, knowledge } = setup(2); const path = join(home, "a.txt"); writeFileSync(path, "123");
    expect(await knowledge.collect({ origin: "chat", path, assistantId: "hob" })).toBeUndefined();
  });

  it("恢复历史版本会切换正文、更新缓存、重建索引并保留当前版本一次", async () => {
    const { home, knowledge } = setup();
    const collection = await knowledge.createCollection("资料");
    const path = join(home, "note.md");
    writeFileSync(path, "第一版正文");
    const first = (await knowledge.collect({ origin: "output", path, assistantId: "hob", description: "说明" }))!;
    await knowledge.updateEntry(first.id, { collections: [collection.id] });
    await knowledge.whenIndexed();
    writeFileSync(path, "第二版正文");
    const second = (await knowledge.collect({ origin: "output", path, assistantId: "hob" }))!;
    expect(second.hash).not.toBe(first.hash);
    expect(second.versions).toHaveLength(1);
    await knowledge.whenIndexed();
    expect(existsSync(join(home, "knowledge", "index", `${second.hash}.json`))).toBe(true);

    // 旧记录里的版本可能没有 kind：恢复时按路径和内容推断。
    const entriesFile = join(home, "knowledge", "entries.json");
    const stored = JSON.parse(readFileSync(entriesFile, "utf8")) as { id: string; versions?: { kind?: string }[] }[];
    delete stored.find((item) => item.id === second.id)!.versions![0]!.kind;
    writeFileSync(entriesFile, JSON.stringify(stored));

    const restored = await knowledge.restoreEntry(second.id, first.hash);
    expect(restored).toMatchObject({ id: second.id, hash: first.hash, path: first.path, size: Buffer.byteLength("第一版正文"), kind: "markdown", name: second.name, description: "说明", collections: [collection.id] });
    expect(Date.parse(restored!.updatedAt)).toBeGreaterThan(Date.parse(second.updatedAt));
    expect(restored?.versions).toHaveLength(1);
    expect(restored?.versions?.filter((version) => version.hash === second.hash)).toHaveLength(1);
    expect(restored?.versions?.filter((version) => version.hash === first.hash)).toHaveLength(0);
    expect(restored?.versions?.[0]?.kind).toBe("markdown");
    expect(readFileSync(join(home, "knowledge", "text", `${first.hash}.txt`), "utf8")).toBe("第一版正文");
    expect(existsSync(join(home, "knowledge", "index", `${second.hash}.json`))).toBe(false);
    expect(restored?.index?.state).toBe("queued");
    await knowledge.whenIndexed();
    expect((await knowledge.entry(second.id))?.entry.index?.state).toBe("ready");

    // 再恢复回第二版：当前版本只进 versions 一次，不重复。
    const again = await knowledge.restoreEntry(second.id, second.hash);
    expect(again?.hash).toBe(second.hash);
    expect(again?.versions?.map((version) => version.hash)).toEqual([first.hash]);
    expect((await knowledge.restoreEntry(second.id, second.hash))?.versions?.map((version) => version.hash)).toEqual([first.hash]);
    expect(readFileSync(join(home, "knowledge", "text", `${second.hash}.txt`), "utf8")).toBe("第二版正文");

    await expect(knowledge.restoreEntry(second.id, "bad-hash")).rejects.toThrow("历史版本不存在");
    await expect(knowledge.restoreEntry("k-missing", first.hash)).resolves.toBeUndefined();
  });

  it("restoreEntry 返回副本：改返回值不污染条目和 entries.json", async () => {
    const { home, knowledge } = setup();
    const collection = await knowledge.createCollection("资料");
    const path = join(home, "note.md");
    writeFileSync(path, "第一版");
    const first = (await knowledge.collect({ origin: "output", path, assistantId: "hob" }))!;
    await knowledge.updateEntry(first.id, { collections: [collection.id] });
    writeFileSync(path, "第二版");
    const second = (await knowledge.collect({ origin: "output", path, assistantId: "hob" }))!;
    const restored = (await knowledge.restoreEntry(second.id, first.hash))!;
    restored.name = "MUTATED";
    restored.hash = "0".repeat(64);
    restored.versions = [];
    expect((await knowledge.entry(second.id))?.entry).toMatchObject({ name: second.name, hash: first.hash });
    expect((await knowledge.list()).entries.find((entry) => entry.id === second.id)).toMatchObject({ name: second.name, hash: first.hash });
    // 幂等返回当前版本时也不能把缓存对象交出去
    const current = (await knowledge.restoreEntry(second.id, first.hash))!;
    current.name = "MUTATED-AGAIN";
    expect((await knowledge.entry(second.id))?.entry.name).toBe(second.name);
    await knowledge.whenIndexed();
    const disk = JSON.parse(readFileSync(join(home, "knowledge", "entries.json"), "utf8")) as { id: string; name: string; hash: string; versions?: unknown[] }[];
    const saved = disk.find((item) => item.id === second.id)!;
    expect(saved).toMatchObject({ name: second.name, hash: first.hash });
    expect(saved.versions).toHaveLength(1);
  });

  it("恢复历史版本拒绝越界路径、缺失正文和哈希不符的版本", async () => {
    const { home, knowledge } = setup();
    const path = join(home, "note.md");
    writeFileSync(path, "第一版");
    const first = (await knowledge.collect({ origin: "output", path, assistantId: "hob" }))!;
    writeFileSync(path, "第二版");
    const second = (await knowledge.collect({ origin: "output", path, assistantId: "hob" }))!;
    const entriesFile = join(home, "knowledge", "entries.json");
    const tamper = (mutate: (version: { hash: string; path: string }) => void) => {
      const stored = JSON.parse(readFileSync(entriesFile, "utf8")) as { id: string; versions: { hash: string; path: string }[] }[];
      mutate(stored.find((item) => item.id === second.id)!.versions[0]!);
      writeFileSync(entriesFile, JSON.stringify(stored));
    };
    tamper((version) => { version.path = join(home, "outside.md"); });
    await expect(knowledge.restoreEntry(second.id, first.hash)).rejects.toThrow("历史版本正文路径无效");
    tamper((version) => { version.path = join(home, "knowledge", "blobs", "missing.md"); });
    await expect(knowledge.restoreEntry(second.id, first.hash)).rejects.toThrow("历史版本正文不存在");
    tamper((version) => { version.path = first.path; });
    writeFileSync(first.path, "被改坏的正文");
    await expect(knowledge.restoreEntry(second.id, first.hash)).rejects.toThrow("历史版本正文校验失败");
    // 失败不能改动当前条目
    expect((await knowledge.entry(second.id))?.entry.hash).toBe(second.hash);
  });

  it("清理条目时保留仍被其他条目的历史版本引用的 blob", async () => {
    const { home, knowledge } = setup();
    const collection = await knowledge.createCollection("资料");
    const savedA = await knowledge.saveAssistantEntry({ collectionId: collection.id, name: "A", content: "共享旧正文", description: "A 条目", author: { assistantId: "a" } });
    if (savedA.kind !== "saved") throw new Error("预期保存成功");
    await knowledge.editAssistantEntry(savedA.entry.id, { content: "A 当前正文" });
    const oldHash = createHash("sha256").update("共享旧正文").digest("hex");
    const oldBlob = join(home, "knowledge", "blobs", `${oldHash}.md`);
    const content = new TextEncoder().encode("共享旧正文");
    const imported = await knowledge.importHobpack({
      assistantId: "b",
      collections: [{ id: "kc", name: "资料" }],
      entries: [{ id: "source", name: "B", kind: "markdown", collection: "kc", hash: oldHash, size: content.byteLength, content }],
    });
    const bId = imported.entryIds.source!;
    expect((await knowledge.entry(savedA.entry.id))?.entry.versions?.some((version) => version.hash === oldHash)).toBe(true);
    expect(existsSync(oldBlob)).toBe(true);

    // 删除 B 时，A 的历史仍引用旧正文，因此不得清掉内容寻址 blob。
    await knowledge.deleteEntry(bId);
    expect(existsSync(oldBlob)).toBe(true);
  });
});

describe("知识库接入", () => {
  it("收集页面、文件卡片、对话图片、对话附件及任务报告", async () => {
    const hob = makeHob();
    try {
      const pages = join(hob.home, "assistants", "hob", "files", "pages"); mkdirSync(pages, { recursive: true });
      const page = join(pages, "page.html"); writeFileSync(page, "<h1>页面内容</h1>");
      const file = join(hob.home, "output.txt"); writeFileSync(file, "文件内容");
      const image = join(hob.home, "picture.png"); writeFileSync(image, "图片内容");
      const upload = join(hob.home, "assistants", "hob", "files", "uploads", "u-abcdef-附件.txt"); mkdirSync(dirname(upload), { recursive: true }); writeFileSync(upload, "附件内容");
      const report = join(hob.home, "report.txt"); writeFileSync(report, "报告内容");
      const pageItem = await hob.runtime.router.addItem("hob", { kind: "file", path: page, name: "标题", meta: "摘要" });
      await hob.runtime.router.addItem("hob", { kind: "file", path: file, name: "output.txt" });
      const imageItem = await hob.runtime.router.addItem("hob", { kind: "image", status: "pending", prompt: "画一只猫", startedAt: new Date().toISOString() });
      await hob.runtime.router.updateImage("hob", imageItem.id, { status: "done", path: image });
      hob.faux.setResponses([text("收到")]);
      const user = await hob.runtime.router.send("hob", { text: "附件", files: [upload] });
      await hob.runtime.router.waitIdle("hob");
      hob.faux.setResponses([call("report", { outcome: "done", result: "完成", files: [report] }), text("好"), text("完成")]);
      const job = await hob.runtime.jobs.start("hob", { title: "整理报告", instruction: "报告" });
      await hob.runtime.jobs.waitIdle(); await hob.runtime.router.waitIdle("hob"); await hob.runtime.knowledge.whenIdle();
      const entries = (await hob.runtime.knowledge.list()).entries;
      expect(entries.find((e) => e.name === "标题")).toMatchObject({ origin: "output", description: "摘要", source: { assistantId: "hob", itemId: pageItem.id } });
      expect(entries.find((e) => e.name === "output.txt")).toMatchObject({ origin: "output" });
      expect(entries.find((e) => e.name === "picture.png")).toMatchObject({ description: "画一只猫", source: { itemId: imageItem.id } });
      expect(entries.find((e) => e.name === "附件.txt")).toMatchObject({ origin: "chat", source: { itemId: user.id } });
      expect(entries.find((e) => e.name === "report.txt")).toMatchObject({ description: "整理报告", source: { jobId: job.id } });
    } finally { await hob.runtime.knowledge.whenIdle(); hob.close(); }
  });

  it("未配置模型时也收集发出的对话附件", async () => {
    const hob = makeHob({}, { keepSettings: true });
    try {
      const path = join(hob.home, "assistants", "hob", "files", "uploads", "u-abcdef-原文.txt"); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "没有模型");
      const item = await hob.runtime.router.send("hob", { text: "附件", files: [path] });
      const entries = (await hob.runtime.knowledge.list({ origin: "chat" })).entries;
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ name: "原文.txt", source: { assistantId: "hob", itemId: item.id } });
    } finally { await hob.runtime.knowledge.whenIdle(); hob.close(); }
  });

  it("接口管理知识库和页面预览，缺失对象返回 404", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const json = (method: string, body: unknown) => ({ method, headers: { cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
      const created = await app.request("/api/knowledge/collections", json("POST", { name: "资料" }));
      const { collection } = await created.json() as { collection: { id: string } };
      expect(created.status).toBe(200);
      expect((await app.request(`/api/knowledge/collections/${collection.id}`, json("PATCH", { name: "新资料" }))).status).toBe(200);
      const form = new FormData(); form.append("file", new File(["中文内容"], "资料.txt"));
      const uploaded = await app.request(`/api/knowledge/upload?collection=${collection.id}`, { method: "POST", headers: { cookie }, body: form });
      const { entries } = await uploaded.json() as { entries: { id: string; updatedAt: string; hash: string }[] };
      expect(uploaded.status).toBe(200); expect(entries).toHaveLength(1);
      const versionPath = join(hob.home, "version.md");
      writeFileSync(versionPath, "第一版接口正文");
      const versionEntry = (await hob.runtime.knowledge.collect({ origin: "output", path: versionPath, assistantId: "hob", description: "接口说明" }))!;
      await hob.runtime.knowledge.updateEntry(versionEntry.id, { collections: [collection.id] });
      await hob.runtime.knowledge.whenIndexed();
      writeFileSync(versionPath, "第二版接口正文");
      await hob.runtime.knowledge.collect({ origin: "output", path: versionPath, assistantId: "hob" });
      const versionView = (await hob.runtime.knowledge.entry(versionEntry.id))?.entry;
      expect(versionView?.versions).toHaveLength(1);
      const oldHash = versionView!.versions![0]!.hash;
      const restore = (id: string, body: unknown, headers: Record<string, string> = {}) => app.request(`/api/knowledge/entries/${id}/restore`, { ...json("POST", body), headers: { ...json("POST", body).headers, ...headers } });
      expect((await restore(versionEntry.id, { hash: oldHash })).status).toBe(403);
      const invalidHash = await restore(versionEntry.id, { hash: "not-a-hash" }, { "X-Hob-Knowledge-Request": "1" });
      expect(invalidHash.status).toBe(400);
      expect(await invalidHash.json()).toMatchObject({ error: "历史版本哈希无效" });
      const missingVersion = await restore(versionEntry.id, { hash: "a".repeat(64) }, { "X-Hob-Knowledge-Request": "1" });
      expect(missingVersion.status).toBe(400);
      expect(await missingVersion.json()).toMatchObject({ error: "历史版本不存在" });
      expect((await restore("k-missing", { hash: oldHash }, { "X-Hob-Knowledge-Request": "1" })).status).toBe(404);
      const restoredResponse = await restore(versionEntry.id, { hash: oldHash }, { "X-Hob-Knowledge-Request": "1" });
      expect(restoredResponse.status).toBe(200);
      const restoredEntry = (await restoredResponse.json() as { entry: { hash: string; path: string; kind: string; description?: string; versions?: { hash: string }[]; index?: { state: string }; updatedAt: string } }).entry;
      expect(restoredEntry).toMatchObject({ hash: oldHash, path: versionEntry.path, kind: "markdown", description: "接口说明", index: { state: "queued" } });
      expect(restoredEntry.versions?.map((version) => version.hash)).toEqual([versionView!.hash]);
      expect(Date.parse(restoredEntry.updatedAt)).toBeGreaterThan(Date.parse(versionView!.updatedAt));
      await hob.runtime.knowledge.whenIndexed();
      expect((await hob.runtime.knowledge.entry(versionEntry.id))?.entry.index?.state).toBe("ready");
      const renamed = await app.request(`/api/knowledge/entries/${entries[0]!.id}`, json("PATCH", { name: "改名" }));
      expect(renamed.status).toBe(200);
      expect((await renamed.json() as { entry: { name: string; updatedAt: string } }).entry).toMatchObject({ name: "改名", updatedAt: entries[0]!.updatedAt });
      expect((await app.request(`/api/knowledge?collection=${collection.id}`, { headers: { cookie } })).status).toBe(200);
      expect((await app.request(`/api/knowledge/entries/${entries[0]!.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(200);
      expect((await app.request(`/api/knowledge/collections/${collection.id}`, { method: "DELETE", headers: { cookie } })).status).toBe(200);
      expect((await app.request("/api/knowledge/collections/missing", json("PATCH", { name: "x" }))).status).toBe(404);
      expect((await app.request("/api/knowledge/collections/missing", { method: "DELETE", headers: { cookie } })).status).toBe(404);
      expect((await app.request("/api/knowledge/entries/missing", json("PATCH", { name: "x" }))).status).toBe(404);
      expect((await app.request("/api/knowledge/entries/missing", { method: "DELETE", headers: { cookie } })).status).toBe(404);
      expect((await app.request("/api/knowledge/upload?collection=missing", { method: "POST", headers: { cookie } })).status).toBe(404);
      const pages = join(hob.home, "assistants", "hob", "files", "pages"); mkdirSync(pages, { recursive: true }); const page = join(pages, "original.html"); writeFileSync(page, "<p>页面</p>");
      const saved = (await hob.runtime.knowledge.collect({ origin: "output", path: page, assistantId: "hob" }))!;
      const meta = await app.request(`/api/files/meta?path=${encodeURIComponent(saved.path)}`, { headers: { cookie } });
      expect(await meta.json()).toMatchObject({ page: true });
    } finally { await hob.runtime.knowledge.whenIdle(); hob.close(); }
  });
});

describe("包导入的知识库归属", () => {
  it("同一份内容换个助手重新导入：不复用旧助手的条目，返回新 entryId 且新助手能查到", async () => {
    const hob = makeHob();
    try {
      const content = new TextEncoder().encode("周报模板正文");
      const hash = createHash("sha256").update(content).digest("hex");
      const input = (assistantId: string) => ({
        assistantId,
        collections: [{ id: "kc1", name: "周报资料" }],
        entries: [{ id: "k1", name: "周报模板", kind: "markdown", collection: "kc1", hash, size: content.byteLength, content }],
      });
      const first = await hob.runtime.knowledge.importHobpack(input("a-old"));
      expect(first.entryIds.k1).toBeTruthy();
      const second = await hob.runtime.knowledge.importHobpack(input("a-new"));
      // 旧 bug：全局按 hash+collection 去重直接 continue，entryIds 为空、新助手名下 0 条
      expect(second.entryIds.k1).toBeTruthy();
      expect(second.entryIds.k1).not.toBe(first.entryIds.k1);
      expect((await hob.runtime.knowledge.list({ assistantId: "a-new" })).entries).toHaveLength(1);
      expect((await hob.runtime.knowledge.list({ assistantId: "a-old" })).entries).toHaveLength(1);
      // 同一个助手再导一次：复用自己已有的条目
      const third = await hob.runtime.knowledge.importHobpack(input("a-new"));
      expect(third.entryIds.k1).toBe(second.entryIds.k1);
      expect((await hob.runtime.knowledge.list({ assistantId: "a-new" })).entries).toHaveLength(1);
    } finally { await hob.runtime.knowledge.whenIdle(); hob.close(); }
  });

  it("升级 applyPackEntries：新条目内容和别的助手重复时，给当前助手新建条目而不是挂到别人名下", async () => {
    const hob = makeHob();
    try {
      const content = new TextEncoder().encode("复盘清单正文");
      const hash = createHash("sha256").update(content).digest("hex");
      const collections = [{ id: "kc1", name: "周报资料" }];
      const first = await hob.runtime.knowledge.applyPackEntries({
        assistantId: "a-old", collections,
        entries: [{ id: "k1", name: "复盘清单", kind: "markdown", collection: "kc1", hash, size: content.byteLength, content }],
      });
      const second = await hob.runtime.knowledge.applyPackEntries({
        assistantId: "a-new", collections,
        entries: [{ id: "k1", name: "复盘清单", kind: "markdown", collection: "kc1", hash, size: content.byteLength, content }],
      });
      expect(second.entryIds.k1).toBeTruthy();
      expect(second.entryIds.k1).not.toBe(first.entryIds.k1);
      expect(second.createdEntryIds).toContain(second.entryIds.k1);
      expect((await hob.runtime.knowledge.list({ assistantId: "a-new" })).entries).toHaveLength(1);
    } finally { await hob.runtime.knowledge.whenIdle(); hob.close(); }
  });
});

describe("出处链接", () => {
  it("生成和解析 #k/<条目>/<段>，别的链接不认", () => {
    expect(knowledgeLink("k-abc123", 3)).toBe("#k/k-abc123/3");
    expect(parseKnowledgeLink("#k/k-abc123/3")).toEqual({ entryId: "k-abc123", chunk: 3 });
    expect(parseKnowledgeLink("#k/k-abc123")).toEqual({ entryId: "k-abc123" });
    for (const bad of ["#k/x/1", "#k/k-abc/1/2", "https://x.com/#k/k-a/1", "#k/k-a/-1"]) expect(parseKnowledgeLink(bad)).toBeNull();
  });
});
