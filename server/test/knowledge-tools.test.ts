import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { findKnowledgeTool } from "../src/knowledge-tools.ts";
import { activityLabel } from "../src/router-activity.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { monthDayTimeText } from "../src/time.ts";
import { call, makeHob, text } from "./helpers.ts";

describe("find_knowledge", () => {
  it("按关键词、类型和天数筛选并返回名称、来源、时间、路径及片段", async () => {
    const hob = makeHob();
    try {
      const oldPath = join(hob.home, "old.txt");
      writeFileSync(oldPath, "旧的中文资料");
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now - 3 * 86400_000);
      await hob.runtime.knowledge.collect({ origin: "output", path: oldPath, assistantId: "hob" });
      clock.mockRestore();
      const path = join(hob.home, "report.txt");
      writeFileSync(path, "第一行\n重要关键词资料\n最后一行");
      const entry = (await hob.runtime.knowledge.collect({ origin: "output", path, assistantId: "hob", description: "年度说明" }))!;
      const image = join(hob.home, "image.png");
      writeFileSync(image, "关键词图片");
      await hob.runtime.knowledge.collect({ origin: "chat", path: image, assistantId: "hob" });
      const tool = findKnowledgeTool(hob.runtime, "hob");
      const result = await tool.execute("x", { query: "关键词", type: "document", days: 1 });
      expect(result.content[0].text).toBe(`report.txt（文档，Hob，${monthDayTimeText("Asia/Shanghai", new Date(entry.updatedAt))}）：${entry.path}\n  第一行 重要关键词资料 最后一行`);
      expect((await tool.execute("x", { query: "年度说明" })).content[0].text).toContain("report.txt");
      expect((await tool.execute("x", { query: "report" })).content[0].text).toContain("report.txt");
      expect((await tool.execute("x", { query: "中文", days: 1 })).content[0].text).toBe("没有找到。");
      expect((await tool.execute("x", { type: "image" })).content[0].text).toContain("image.png（图片");
      expect((await tool.execute("x", { days: 0 })).isError).toBe(true);
      const read = buildRouterTools(hob.runtime, "hob").find((tool) => tool.name === "read")!;
      expect((await read.execute("x", { path: entry.path })).content[0].text).toContain("重要关键词资料");
      expect(activityLabel("find_knowledge", { query: "关键词" })).toBe("正在查找资料：关键词");
      expect(activityLabel("find_knowledge")).toBe("正在查找资料");
    } finally { vi.restoreAllMocks(); hob.close(); }
  });

  it("最多返回 20 条，只有时间范围内确有更多才提示", async () => {
    const hob = makeHob();
    try {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now - 3 * 86400_000);
      const old = join(hob.home, "old.txt"); writeFileSync(old, "旧文件");
      await hob.runtime.knowledge.collect({ origin: "output", path: old, assistantId: "hob" });
      clock.mockRestore();
      for (let i = 0; i < 20; i++) {
        const path = join(hob.home, `${i}.txt`); writeFileSync(path, `文件内容 ${i}`);
        await hob.runtime.knowledge.collect({ origin: "output", path, assistantId: "hob" });
      }
      const tool = findKnowledgeTool(hob.runtime, "hob");
      const recent = (await tool.execute("x", { days: 1 })).content[0].text;
      expect(recent.split("\n")).toHaveLength(20);
      expect(recent).not.toContain("还有更多");
      const all = (await tool.execute("x", {})).content[0].text;
      expect(all.split("\n")).toHaveLength(21);
      expect(all.endsWith("还有更多，换个关键词或缩短时间。")).toBe(true);
    } finally { vi.restoreAllMocks(); hob.close(); }
  });

  it("Router 和 Worker 的实际会话都能调用", async () => {
    const hob = makeHob();
    try {
      const path = join(hob.home, "资料.txt"); writeFileSync(path, "用于会话检索的资料");
      const entry = (await hob.runtime.knowledge.collect({ origin: "output", path, assistantId: "hob" }))!;
      const router = await hob.runtime.router.ensure("hob");
      hob.faux.setResponses([call("find_knowledge", { query: "会话检索" }), text("找到了")]);
      await hob.runtime.router.send("hob", { text: "找资料" });
      await hob.runtime.router.waitIdle("hob");
      expect(JSON.stringify(router.session.messages)).toContain(entry.path);
      hob.faux.setResponses([call("find_knowledge", { query: "会话检索" }), call("report", { outcome: "done", result: "找到" }), text("好")]);
      const job = await hob.runtime.jobs.start("hob", { title: "找资料", instruction: "找资料" });
      await hob.runtime.jobs.waitIdle();
      expect(hob.runtime.jobs.transcript(job.id)).toContainEqual(expect.objectContaining({ name: "find_knowledge", output: expect.stringContaining(entry.path) }));
      await hob.runtime.router.waitIdle("hob");
    } finally { hob.close(); }
  });
});

async function uploadEntry(hob: ReturnType<typeof makeHob>, collectionId: string, name: string, content: string) {
  const path = join(hob.home, name);
  writeFileSync(path, content);
  return (await hob.runtime.knowledge.upload({ path, name }, collectionId))!;
}

describe("find_knowledge / read 的知识库可见范围", () => {
  it("restricted 不在白名单：find_knowledge 搜不到、read 读不到；白名单里的助手能搜能读", async () => {
    const hob = makeHob();
    try {
      const collection = await hob.runtime.knowledge.createCollection({ name: "受限库", scope: "restricted", assistants: ["ops"] });
      const hidden = await uploadEntry(hob, collection.id, "secret.txt", "只有白名单能看的机密内容");
      // list() 不传可见范围时保持原样（所有库都返回）
      expect((await hob.runtime.knowledge.list({ q: "机密内容" })).entries).toHaveLength(1);
      const tool = findKnowledgeTool(hob.runtime, "hob");
      expect((await tool.execute("x", { query: "机密内容" })).content[0].text).toBe("没有找到。");
      const all = (await tool.execute("x", {})).content[0].text;
      expect(all).not.toContain("secret.txt");
      expect(all).not.toContain(hidden.path);
      const read = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "read")!;
      const denied = await read.execute("x", { path: hidden.path });
      expect(denied.isError).toBe(true);
      expect(denied.content[0].text).not.toContain("机密内容");

      hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, id: "ops", name: "运维", primary: false });
      expect((await findKnowledgeTool(hob.runtime, "ops").execute("x", { query: "机密内容" })).content[0].text).toContain(hidden.path);
      const opsRead = buildRouterTools(hob.runtime, "ops").find((item) => item.name === "read")!;
      expect((await opsRead.execute("x", { path: hidden.path })).content[0].text).toContain("机密内容");
    } finally { hob.close(); }
  });

  it("group 不在群：find_knowledge 搜不到、read 读不到（含 knowledge/pages）", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, id: "ops", name: "运维", primary: false });
      const group = hob.runtime.groups.create({ name: "别的群", purpose: "群资料", ownerId: "ops", members: ["ops"] });
      const collection = await hob.runtime.knowledge.createCollection({ name: "群资料", scope: "group", groups: [group.id] });
      const pages = join(hob.home, "assistants", "hob", "files", "pages");
      mkdirSync(pages, { recursive: true });
      const pagePath = join(pages, "page.html");
      writeFileSync(pagePath, "<h1>群里才看的资料</h1>");
      const hidden = (await hob.runtime.knowledge.upload({ path: pagePath, name: "page.html" }, collection.id))!;
      expect(hidden.path).toBe(join(hob.home, "knowledge", "pages", `${hidden.hash}.html`));

      const tool = findKnowledgeTool(hob.runtime, "hob");
      expect((await tool.execute("x", { query: "群里才看" })).content[0].text).toBe("没有找到。");
      expect((await tool.execute("x", {})).content[0].text).not.toContain("page.html");
      const read = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "read")!;
      const denied = await read.execute("x", { path: hidden.path });
      expect(denied.isError).toBe(true);
      expect(denied.content[0].text).not.toContain("群里才看");

      // 群成员能搜能读
      expect((await findKnowledgeTool(hob.runtime, "ops").execute("x", { query: "群里才看" })).content[0].text).toContain(hidden.path);
      const opsRead = buildRouterTools(hob.runtime, "ops").find((item) => item.name === "read")!;
      expect((await opsRead.execute("x", { path: hidden.path })).content[0].text).toContain("群里才看");
    } finally { hob.close(); }
  });

  it("knowledgeExclude 排除的库：find_knowledge 搜不到、read 读不到", async () => {
    const hob = makeHob();
    try {
      const collection = await hob.runtime.knowledge.createCollection({ name: "被排除的库" });
      const hidden = await uploadEntry(hob, collection.id, "excluded.txt", "被助手排除掉的库内容");
      hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, knowledgeExclude: [collection.id] });
      const tool = findKnowledgeTool(hob.runtime, "hob");
      expect((await tool.execute("x", { query: "排除掉的库内容" })).content[0].text).toBe("没有找到。");
      expect((await tool.execute("x", {})).content[0].text).not.toContain(hidden.path);
      const read = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "read")!;
      const denied = await read.execute("x", { path: hidden.path });
      expect(denied.isError).toBe(true);
      expect(denied.content[0].text).not.toContain("排除掉的库内容");
    } finally { hob.close(); }
  });

  it("正常可见库能搜能读，未归库产出仍可搜可读", async () => {
    const hob = makeHob();
    try {
      const collection = await hob.runtime.knowledge.createCollection({ name: "可见库", scope: "restricted", assistants: ["hob"] });
      const visible = await uploadEntry(hob, collection.id, "visible.txt", "可见库里的公开内容");
      const outPath = join(hob.home, "产出.txt");
      writeFileSync(outPath, "未归库产出内容");
      const output = (await hob.runtime.knowledge.collect({ origin: "output", path: outPath, assistantId: "hob" }))!;
      expect(output.collections).toEqual([]);

      const tool = findKnowledgeTool(hob.runtime, "hob");
      expect((await tool.execute("x", { query: "公开内容" })).content[0].text).toContain(visible.path);
      expect((await tool.execute("x", { query: "未归库产出" })).content[0].text).toContain(output.path);
      const all = (await tool.execute("x", {})).content[0].text;
      expect(all).toContain("visible.txt");
      expect(all).toContain("产出.txt");

      const read = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "read")!;
      expect((await read.execute("x", { path: visible.path })).content[0].text).toBe("可见库里的公开内容");
      expect((await read.execute("x", { path: output.path })).content[0].text).toBe("未归库产出内容");
    } finally { hob.close(); }
  });

  it("knowledge/text 与 index 按条目可见性放行，entries.json 等元数据一律拒绝", async () => {
    const hob = makeHob();
    try {
      const hiddenCollection = await hob.runtime.knowledge.createCollection({ name: "受限库", scope: "restricted", assistants: ["ops"] });
      const hidden = await uploadEntry(hob, hiddenCollection.id, "hidden.txt", "隐藏条目的全文内容");
      const visibleCollection = await hob.runtime.knowledge.createCollection({ name: "可见库", scope: "restricted", assistants: ["hob"] });
      const visible = await uploadEntry(hob, visibleCollection.id, "visible.txt", "可见条目的全文内容");
      await hob.runtime.knowledge.whenIndexed();

      const indexDir = join(hob.home, "knowledge", "index");
      const hiddenIndexJson = join(indexDir, `${hidden.hash}.json`);
      const hiddenIndexVec = join(indexDir, `${hidden.hash}.vec`);
      writeFileSync(hiddenIndexVec, "hidden-vector");
      const read = buildRouterTools(hob.runtime, "hob").find((item) => item.name === "read")!;
      const hiddenText = join(hob.home, "knowledge", "text", `${hidden.hash}.txt`);
      for (const path of [hiddenText, hiddenIndexJson, hiddenIndexVec]) {
        const denied = await read.execute("x", { path });
        expect(denied.isError).toBe(true);
        expect(denied.content[0].text).not.toContain("隐藏条目");
        expect(denied.content[0].text).not.toContain("hidden-vector");
      }

      const visibleText = join(hob.home, "knowledge", "text", `${visible.hash}.txt`);
      expect((await read.execute("x", { path: visibleText })).content[0].text).toBe("可见条目的全文内容");
      const visibleIndexJson = join(indexDir, `${visible.hash}.json`);
      expect((await read.execute("x", { path: visibleIndexJson })).content[0].text).toContain("可见条目的全文内容");

      for (const path of [join(hob.home, "knowledge", "entries.json"), join(hob.home, "knowledge", "collections.json")]) {
        const denied = await read.execute("x", { path });
        expect(denied.isError).toBe(true);
        expect(denied.content[0].text).toContain("内部文件");
      }
    } finally { hob.close(); }
  });
});
