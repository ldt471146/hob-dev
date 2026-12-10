import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { deleteKnowledgeTool, saveKnowledgeTool, searchKnowledgeTool, updateKnowledgeTool } from "../src/knowledge-tools.ts";
import { buildSystemPrompt, buildWorkerPrompt, KNOWLEDGE_WRITE_LINE, SKILL_FIRST_LINE } from "../src/prompt.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { scriptToolList } from "../src/script-tools.ts";
import { call, makeHob, text } from "./helpers.ts";

type EntryRow = { id: string; origin: string; name: string; description?: string; path: string; hash: string; author?: { assistantId: string; jobId?: string }; sourceRef?: string; tags?: string[]; collections: string[]; updatedAt: string; versions?: unknown[] };

function entries(home: string): EntryRow[] {
  const path = join(home, "knowledge", "entries.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as EntryRow[] : [];
}

/** 一个库 + 写工具，省得每个用例重复 */
async function setup() {
  const hob = makeHob();
  const collection = await hob.runtime.knowledge.createCollection({ name: "项目手册", description: "项目的方案和结论" });
  return { hob, collection };
}

describe("save_knowledge", () => {
  it("新建：正文落到 blobs/、按哈希命名，作者和说明都落盘，建好索引能查到", async () => {
    const { hob, collection } = await setup();
    try {
      const tool = saveKnowledgeTool(hob.runtime, "hob");
      const result = await tool.execute("x", { collection: "项目手册", name: "部署流程", content: "# 部署\n\n先构建再重启。", description: "部署 Hob 时看这条", source: "https://example.com/doc", tags: ["部署", " 部署 ", ""] });
      expect(result.isError).toBeFalsy();
      const created = collection;
      const rows = entries(hob.home);
      expect(rows).toHaveLength(1);
      const entry = rows[0]!;
      expect(entry).toMatchObject({ origin: "assistant", name: "部署流程", description: "部署 Hob 时看这条", sourceRef: "https://example.com/doc", tags: ["部署"], author: { assistantId: "hob" } });
      expect(entry.collections).toEqual([created.id]);
      expect(entry.path).toBe(join(hob.home, "knowledge", "blobs", `${entry.hash}.md`));
      expect(readFileSync(entry.path, "utf8")).toBe("# 部署\n\n先构建再重启。");
      expect(result.content[0].text).toContain("已新建「部署流程」到「项目手册」");
      expect(result.content[0].text).toContain(`#k/${entry.id}/0`);
      // 索引建好后 search_knowledge 查得到（说明和正文都算）
      await hob.runtime.knowledge.whenIndexed();
      const found = await searchKnowledgeTool(hob.runtime, "hob").execute("x", { query: "构建重启" });
      expect(found.content[0].text).toContain("部署流程");
      // find_knowledge 的关键词片段读的是 text/<哈希>.txt
      const page = await hob.runtime.knowledge.list({ q: "构建" });
      expect(page.entries[0]?.snippet).toContain("先构建再重启");
    } finally { hob.close(); }
  });

  it("任务里写的条目带上任务 id", async () => {
    const { hob } = await setup();
    try {
      await saveKnowledgeTool(hob.runtime, "hob", "t-abc").execute("x", { collection: "项目手册", name: "结论", content: "验证过的结论", description: "查结论时看" });
      expect(entries(hob.home)[0]?.author).toEqual({ assistantId: "hob", jobId: "t-abc" });
    } finally { hob.close(); }
  });

  it("同一个库里同名就更新：保留 id，刷新时间，不新增条目", async () => {
    const { hob } = await setup();
    try {
      const tool = saveKnowledgeTool(hob.runtime, "hob");
      await tool.execute("x", { collection: "项目手册", name: "部署流程", content: "第一版", description: "部署时看", source: "https://example.com/a", tags: ["部署"] });
      const first = entries(hob.home)[0]!;
      // 这次没给来源和标签：保留上次的，别把补过的丢掉
      const again = await tool.execute("x", { collection: "项目手册", name: "部署流程", content: "第二版", description: "部署时看（改过）" });
      const rows = entries(hob.home);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.id).toBe(first.id);
      expect(rows[0]!.hash).not.toBe(first.hash);
      expect(rows[0]!.updatedAt > first.updatedAt).toBe(true);
      expect(rows[0]!.versions).toHaveLength(1);
      expect(rows[0]!.sourceRef).toBe("https://example.com/a");
      expect(rows[0]!.tags).toEqual(["部署"]);
      expect(readFileSync(rows[0]!.path, "utf8")).toBe("第二版");
      expect(again.content[0].text).toContain("已更新「部署流程」到「项目手册」");
      expect(again.content[0].text).toContain(first.id);
    } finally { hob.close(); }
  });

  it("正文相同就是同一条：换个标题也按内容认出来，只存一份正文", async () => {
    const { hob } = await setup();
    try {
      const other = await hob.runtime.knowledge.createCollection({ name: "素材库", description: "素材" });
      const tool = saveKnowledgeTool(hob.runtime, "hob");
      await tool.execute("x", { collection: "项目手册", name: "甲", content: "完全一样的一段正文", description: "看甲" });
      // 同一个库里换标题、正文相同：更新原来那条
      const same = await tool.execute("x", { collection: "项目手册", name: "甲（改名）", content: "完全一样的一段正文", description: "看甲" });
      const rows = entries(hob.home);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.name).toBe("甲（改名）");
      expect(same.content[0].text).toContain("已更新");
      // 另一个库里写同样的正文：另建一条，但正文文件只有一份
      await tool.execute("x", { collection: "素材库", name: "乙", content: "完全一样的一段正文", description: "看乙" });
      const after = entries(hob.home);
      expect(after).toHaveLength(2);
      expect(after[0]!.hash).toBe(after[1]!.hash);
      expect(after[0]!.path).toBe(after[1]!.path);
      // 删掉其中一条，另一条还读得到（blob 还有条目在用）
      await deleteKnowledgeTool(hob.runtime, "hob").execute("x", { id: after[0]!.id });
      expect(existsSync(after[1]!.path)).toBe(true);
      expect(entries(hob.home)).toHaveLength(1);
      // 删掉最后一条，正文一起清掉
      await deleteKnowledgeTool(hob.runtime, "hob").execute("x", { id: after[1]!.id });
      expect(existsSync(after[1]!.path)).toBe(false);
      expect(other.id).toBeTruthy();
    } finally { hob.close(); }
  });

  it("看不到的库不写，报错里列出能写的库", async () => {
    const { hob } = await setup();
    try {
      const secret = await hob.runtime.knowledge.createCollection({ name: "别人的库", scope: "restricted", assistants: ["ops"] });
      const tool = saveKnowledgeTool(hob.runtime, "hob");
      const denied = await tool.execute("x", { collection: "别人的库", name: "甲", content: "内容", description: "说明" });
      expect(denied.isError).toBe(true);
      expect(denied.content[0].text).toContain("你写不了「别人的库」这个库");
      expect(denied.content[0].text).toContain("项目手册");
      expect(denied.content[0].text).not.toContain("别人的库、");
      expect(entries(hob.home)).toHaveLength(0);
      expect(secret.id).toBeTruthy();
      // 用 id 也写不进去
      const byId = await tool.execute("x", { collection: secret.id, name: "甲", content: "内容", description: "说明" });
      expect(byId.isError).toBe(true);
      // 参数不全时给中文提示，不落盘
      const missing = await tool.execute("x", { collection: "项目手册", name: "甲", content: "内容", description: "" });
      expect(missing.isError).toBe(true);
      expect(missing.content[0].text).toContain("说明不能为空");
      expect(entries(hob.home)).toHaveLength(0);
    } finally { hob.close(); }
  });

  it("库里同名的文件是用户上传的，不改它，说清楚为什么", async () => {
    const { hob, collection } = await setup();
    try {
      const path = join(hob.home, "资料.txt");
      const { writeFileSync } = await import("node:fs");
      writeFileSync(path, "用户上传的内容");
      const id = collection.id;
      await hob.runtime.knowledge.upload({ path, name: "甲.txt" }, id);
      const result = await saveKnowledgeTool(hob.runtime, "hob").execute("x", { collection: "项目手册", name: "甲.txt", content: "助手想写的", description: "说明" });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("不能改它");
      expect(entries(hob.home)).toHaveLength(1);
      expect(entries(hob.home)[0]!.origin).toBe("upload");
    } finally { hob.close(); }
  });
});

describe("update_knowledge / delete_knowledge", () => {
  it("只能改、删助手自己写的条目：任务产出和用户上传的一律不动", async () => {
    const { hob, collection } = await setup();
    try {
      const { writeFileSync } = await import("node:fs");
      const path = join(hob.home, "产出.md");
      writeFileSync(path, "任务产出");
      const id = collection.id;
      const output = (await hob.runtime.knowledge.collect({ origin: "output", path, assistantId: "hob", description: "任务产出" }))!;
      await hob.runtime.knowledge.updateEntry(output.id, { collections: [id] });
      const update = updateKnowledgeTool(hob.runtime, "hob");
      const remove = deleteKnowledgeTool(hob.runtime, "hob");
      const deniedEdit = await update.execute("x", { id: output.id, content: "改了" });
      expect(deniedEdit.isError).toBe(true);
      expect(deniedEdit.content[0].text).toContain("只有助手自己写的条目能改");
      const deniedDelete = await remove.execute("x", { id: output.id });
      expect(deniedDelete.isError).toBe(true);
      expect(deniedDelete.content[0].text).toContain("只有助手自己写的条目能删");
      expect(readFileSync(output.path, "utf8")).toBe("任务产出");
      expect(entries(hob.home)).toHaveLength(1);
    } finally { hob.close(); }
  });

  it("按 id 或「库 + 标题」定位，改内容、说明和标签，删掉后条目和正文都没了", async () => {
    const { hob } = await setup();
    try {
      const save = saveKnowledgeTool(hob.runtime, "hob");
      await save.execute("x", { collection: "项目手册", name: "部署流程", content: "第一版", description: "部署时看" });
      const created = entries(hob.home)[0]!;
      const update = updateKnowledgeTool(hob.runtime, "hob");
      // 用「库 + 标题」定位
      const edited = await update.execute("x", { collection: "项目手册", title: "部署流程", content: "第二版", description: "改过的说明", tags: ["部署"] });
      expect(edited.isError).toBeFalsy();
      const rows = entries(hob.home);
      expect(rows[0]!.id).toBe(created.id);
      expect(rows[0]!.description).toBe("改过的说明");
      expect(rows[0]!.tags).toEqual(["部署"]);
      expect(rows[0]!.versions).toHaveLength(1);
      expect(readFileSync(rows[0]!.path, "utf8")).toBe("第二版");
      // 改名不动更新时间
      const before = rows[0]!.updatedAt;
      await update.execute("x", { id: created.id, name: "部署流程（新）" });
      expect(entries(hob.home)[0]!.name).toBe("部署流程（新）");
      expect(entries(hob.home)[0]!.updatedAt).toBe(before);
      // 删
      const removed = await deleteKnowledgeTool(hob.runtime, "hob").execute("x", { collection: "项目手册", title: "部署流程（新）" });
      expect(removed.isError).toBeFalsy();
      expect(entries(hob.home)).toHaveLength(0);
      expect(existsSync(created.path)).toBe(false);
    } finally { hob.close(); }
  });

  it("找不到、参数不全、没东西可改都给中文提示", async () => {
    const { hob } = await setup();
    try {
      const update = updateKnowledgeTool(hob.runtime, "hob");
      expect((await update.execute("x", {})).content[0].text).toContain("定位条目要给 id");
      expect((await update.execute("x", { collection: "项目手册", title: "没有这条" })).content[0].text).toContain("没有叫「没有这条」的条目");
      expect((await update.execute("x", { id: "k-none" })).content[0].text).toContain("没有 id 是 k-none 的条目");
      await saveKnowledgeTool(hob.runtime, "hob").execute("x", { collection: "项目手册", name: "甲", content: "内容", description: "说明" });
      const id = entries(hob.home)[0]!.id;
      expect((await update.execute("x", { id })).content[0].text).toContain("没有要改的");
      expect((await update.execute("x", { id, content: "  " })).content[0].text).toContain("正文不能改成空的");
    } finally { hob.close(); }
  });
});

describe("读写工具接入会话", () => {
  it("Router 和 Worker 都能调 save_knowledge，写进库的东西会话里查得到", async () => {
    const hob = makeHob();
    try {
      const collection = await hob.runtime.knowledge.createCollection({ name: "项目手册", description: "项目的方案和结论" });
      hob.faux.setResponses([call("save_knowledge", { collection: "项目手册", name: "结论", content: "这条结论来自对话", description: "查结论时看" }), text("存好了")]);
      await hob.runtime.router.send("hob", { text: "把结论存一下" });
      await hob.runtime.router.waitIdle("hob");
      expect(entries(hob.home)).toHaveLength(1);
      expect(entries(hob.home)[0]!.author).toEqual({ assistantId: "hob" });

      hob.faux.setResponses([call("save_knowledge", { collection: collection.id, name: "任务结论", content: "这条来自任务", description: "查任务结论时看" }), call("report", { outcome: "done", result: "存好了" }), text("好")]);
      const job = await hob.runtime.jobs.start("hob", { title: "存结论", instruction: "存结论" });
      await hob.runtime.jobs.waitIdle();
      const rows = entries(hob.home);
      expect(rows).toHaveLength(2);
      expect(rows.find((row) => row.name === "任务结论")?.author).toEqual({ assistantId: "hob", jobId: job.id });
      await hob.runtime.router.waitIdle("hob");
    } finally { hob.close(); }
  });

  it("一个库都看不到时，读写知识库的工具都摘掉", async () => {
    const hob = makeHob();
    try {
      const collection = await hob.runtime.knowledge.createCollection({ name: "项目手册" });
      hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, knowledgeExclude: [collection.id] });
      await hob.runtime.router.send("hob", { text: "你好" });
      await hob.runtime.router.waitIdle("hob");
      const state = await hob.runtime.router.ensure("hob");
      const names = state.session?.getActiveToolNames() ?? [];
      for (const name of ["search_knowledge", "save_knowledge", "update_knowledge", "delete_knowledge"]) expect(names).not.toContain(name);
    } finally { hob.close(); }
  });
});

describe("提示词", () => {
  it("助手和任务的提示词都写了什么时候该写、不用问用户，技能那段写了先读对得上的", async () => {
    const { hob } = await setup();
    try {
      const settings = {
        timezone: "Asia/Shanghai", aboutYou: { name: "", language: "", notes: "" }, memory: "off" as const,
        searchEnabled: false, imageEnabled: false, desktopEnabled: false,
        knowledgeNames: ["项目手册（项目的方案和结论）"], taskSkills: true,
      };
      const assistant = buildSystemPrompt(hob.runtime.store, "hob", settings);
      expect(assistant).toContain(KNOWLEDGE_WRITE_LINE);
      expect(assistant).toContain("不用问用户，你自己判断");
      expect(assistant).toContain("有就用 update_knowledge 补，没有才用 save_knowledge 新建");
      expect(assistant).toContain(SKILL_FIRST_LINE);
      // 没有知识库时不提写入
      expect(buildSystemPrompt(hob.runtime.store, "hob", { ...settings, knowledgeNames: [] })).not.toContain(KNOWLEDGE_WRITE_LINE);

      const store = Object.create(hob.runtime.store) as typeof hob.runtime.store;
      store.job = () => ({ id: "t-test", assistantId: "hob", cwd: hob.home }) as never;
      const worker = buildWorkerPrompt(store, "t-test", settings);
      expect(worker).toContain(KNOWLEDGE_WRITE_LINE);
      expect(worker).toContain("任务说明只给了目标、没说怎么做时，先看有没有对得上的技能，有就先读再动手。");
    } finally { hob.close(); }
  });

  it("脚本里也能读写知识库：有库时列进脚本工具，没库时不列", async () => {
    const { hob } = await setup();
    try {
      const withKnowledge = scriptToolList(buildRouterTools(hob.runtime, "hob"), true).map((tool) => tool.name);
      for (const name of ["search_knowledge", "save_knowledge", "update_knowledge", "delete_knowledge"]) expect(withKnowledge).toContain(name);
      const without = scriptToolList(buildRouterTools(hob.runtime, "hob"), false).map((tool) => tool.name);
      for (const name of ["search_knowledge", "save_knowledge", "update_knowledge", "delete_knowledge"]) expect(without).not.toContain(name);
    } finally { hob.close(); }
  });
});
