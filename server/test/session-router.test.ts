// 单聊多会话的服务端行为：两段对话交错读写不串、旧请求还落 default、未知/归档 sid 报错、
// 上下文用量/整理/清空/回退/任务/待办各归各的会话。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sessionTodosPath } from "../src/todos.ts";
import type { HobEvent } from "../../shared/types.ts";
import { makeHob, text, waitFor } from "./helpers.ts";

type Hob = ReturnType<typeof makeHob>;

async function talk(hob: Hob, say: string, reply: string, sessionId?: string) {
  hob.faux.setResponses([text(reply)]);
  const place = sessionId ? { sessionId } : undefined;
  await hob.runtime.router.send("hob", { text: say }, place);
  await hob.runtime.router.waitIdle("hob", 15_000, place);
}

function texts(hob: Hob, sessionId?: string): string[] {
  return hob.runtime.router.items("hob", {}, sessionId ? { sessionId } : undefined).items
    .filter((item) => item.kind === "user" || item.kind === "assistant")
    .map((item) => (item as { text: string }).text);
}

function newSession(hob: Hob, title?: string): string {
  return hob.runtime.sessions.create({ assistantId: "hob" }, title).id;
}

describe("single-chat sessions", () => {
  it("keeps two interleaved sessions apart and leaves the legacy default untouched", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const first = newSession(hob, "第一段");
      const second = newSession(hob, "第二段");

      await talk(hob, "MSG-FIRST", "REPLY-FIRST", first);
      await talk(hob, "MSG-SECOND", "REPLY-SECOND", second);
      await talk(hob, "MSG-LEGACY", "REPLY-LEGACY"); // 不带 sessionId：老客户端

      expect(texts(hob, first)).toEqual(["MSG-FIRST", "REPLY-FIRST"]);
      expect(texts(hob, second)).toEqual(["MSG-SECOND", "REPLY-SECOND"]);
      expect(texts(hob)).toEqual(["MSG-LEGACY", "REPLY-LEGACY"]);

      // 三个文件各写各的，旧文件里没有新会话的内容
      const store = hob.runtime.store;
      expect(readFileSync(store.sessionFile({ assistantId: "hob" }, first), "utf8")).toContain("MSG-FIRST");
      expect(readFileSync(store.sessionFile({ assistantId: "hob" }, first), "utf8")).not.toContain("MSG-SECOND");
      expect(readFileSync(store.routerFile("hob"), "utf8")).toContain("MSG-LEGACY");
      expect(readFileSync(store.routerFile("hob"), "utf8")).not.toContain("MSG-FIRST");

      // 上下文用量各自独立：每段只算自己那份，不是把三段加在一起
      const usageFirst = await hob.runtime.router.contextUsage("hob", { sessionId: first });
      const usageSecond = await hob.runtime.router.contextUsage("hob", { sessionId: second });
      const usageDefault = await hob.runtime.router.contextUsage("hob");
      expect(usageFirst.messages).toBeGreaterThan(0);
      expect(usageFirst.messages).toBe(usageSecond.messages);
      expect(usageDefault.messages).toBe(usageFirst.messages);
      // 每段会话的用量各自算：两段都是 2 条消息、都占自己那份窗口，不是把三段加在一起
      expect(usageFirst.percent).not.toBeNull();
      expect(usageFirst.compactionCount).toBe(0);
    } finally {
      hob.close();
    }
  });

  it("binds cards / notes / events to the session that wrote them", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const first = newSession(hob);
      const second = newSession(hob);
      const events: HobEvent[] = [];
      hob.runtime.bus.subscribe((event) => events.push(event));

      await hob.runtime.router.addItem("hob", { kind: "note", icon: "info", text: "只给第一段" }, { sessionId: first });
      hob.faux.setResponses([text("收到")]);
      await hob.runtime.router.event("hob", "只给第二段", undefined, { sessionId: second });
      const fileOf = (sid?: string) => readFileSync(sid ? hob.runtime.store.sessionFile({ assistantId: "hob" }, sid) : hob.runtime.store.routerFile("hob"), "utf8");
      await waitFor(() => fileOf(second).includes("只给第二段"));

      const firstItems = hob.runtime.router.items("hob", {}, { sessionId: first }).items;
      expect(firstItems.map((item) => item.text)).toContain("只给第一段");
      // 事件（隐藏条目）只落在第二段的文件里，第一段和默认会话都没有
      expect(fileOf(first)).not.toContain("只给第二段");
      expect(existsSync(hob.runtime.store.routerFile("hob")) ? fileOf() : "").not.toContain("只给第二段");

      // 事件带着 sessionId，界面据此把流式文字塞进对的会话
      await talk(hob, "MSG-SECOND", "REPLY-SECOND", second);
      const itemEvents = events.filter((event) => event.type === "item");
      expect(itemEvents.some((event) => event.type === "item" && event.sessionId === first && event.item.text === "只给第一段")).toBe(true);
      expect(itemEvents.some((event) => event.type === "item" && event.sessionId === second && event.item.text === "REPLY-SECOND")).toBe(true);
      expect(events.some((event) => event.type === "delta" && event.sessionId === second)).toBe(true);
      // 默认会话的事件不带 sessionId（老前端按老路子处理）
      await hob.runtime.router.addItem("hob", { kind: "note", icon: "info", text: "默认" });
      expect(events.some((event) => event.type === "item" && event.sessionId === undefined && event.item.text === "默认")).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("404s on unknown ids and 409s on archived ones instead of falling back to default", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      await expect(hob.runtime.router.send("hob", { text: "去哪？" }, { sessionId: "s-abcdef" })).rejects.toMatchObject({ status: 404 });
      expect(texts(hob)).toEqual([]);

      const archived = newSession(hob, "已归档");
      await hob.runtime.sessions.archive({ assistantId: "hob" }, archived);
      await expect(hob.runtime.router.send("hob", { text: "还能发吗" }, { sessionId: archived })).rejects.toMatchObject({ status: 409 });
      await expect(hob.runtime.router.compactContext("hob", { sessionId: archived })).rejects.toMatchObject({ status: 409 });
      await expect(hob.runtime.router.resetContext("hob", {}, { sessionId: archived })).rejects.toMatchObject({ status: 409 });
      // 归档的会话还能翻看（历史不删）
      expect(hob.runtime.router.items("hob", {}, { sessionId: archived }).items).toEqual([]);
      // 默认会话没被这些失败请求弄脏
      expect(texts(hob)).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("resets / rewinds only the session it was asked about", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const first = newSession(hob);
      const second = newSession(hob);
      await talk(hob, "MSG-FIRST", "REPLY-FIRST", first);
      await talk(hob, "MSG-SECOND", "REPLY-SECOND", second);

      const before = hob.runtime.router.items("hob", {}, { sessionId: second }).items;
      const target = before.find((item) => item.kind === "user")!;
      const rewind = await hob.runtime.router.rewind("hob", target.id, { sessionId: second });
      expect(rewind).toBeTruthy();
      expect(texts(hob, second)).toEqual([]);
      expect(texts(hob, first)).toEqual(["MSG-FIRST", "REPLY-FIRST"]);

      await hob.runtime.router.resetContext("hob", {}, { sessionId: first });
      expect(texts(hob, first)).toEqual([]);
      expect(existsSync(hob.runtime.store.sessionFile({ assistantId: "hob" }, first))).toBe(true);
      // 默认会话一点没动
      expect(hob.runtime.router.items("hob").items).toEqual([]);
    } finally {
      hob.close();
    }
  });

  it("compacts only the requested session", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const first = newSession(hob);
      const second = newSession(hob);
      await talk(hob, "MSG-FIRST", "REPLY-FIRST", first);
      await talk(hob, "MSG-SECOND", "REPLY-SECOND", second);

      const state = await hob.runtime.router.ensure("hob", { sessionId: first });
      vi.spyOn(state.session!, "compact").mockImplementation(async () => {
        const id = state.manager!.appendCompaction("第一段聊了什么", null, 4321);
        return { summary: "第一段聊了什么", firstKeptEntryId: id, tokensBefore: 4321, estimatedTokensAfter: 20 };
      });
      const result = await hob.runtime.router.compactContext("hob", { sessionId: first });
      expect(result.ok).toBe(true);
      expect(result.usage.assistantId).toBe("hob");
      expect((await hob.runtime.router.contextUsage("hob", { sessionId: second })).compactionCount).toBe(0);
      expect(texts(hob, second)).toEqual(["MSG-SECOND", "REPLY-SECOND"]);
    } finally {
      hob.close();
    }
  });

  it("keeps todos and jobs with the session that created them", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const first = newSession(hob);
      const second = newSession(hob);
      // 待办文件按会话分开：默认还是助手目录下的 todos.json
      const home = hob.home;
      expect(sessionTodosPath(home, "hob")).toBe(join(home, "assistants/hob/todos.json"));
      expect(sessionTodosPath(home, "hob", { sessionId: first })).toBe(join(home, `assistants/hob/sessions/${first}.todos.json`));
      expect(sessionTodosPath(home, "hob", { sessionId: first })).not.toBe(sessionTodosPath(home, "hob", { sessionId: second }));

      // 任务：绑定当前会话，任务卡进那一段对话，别的会话看不到
      const job = await hob.runtime.jobs.start("hob", { title: "查一下", instruction: "查日志", sessionId: first });
      expect(job.sessionId).toBe(first);
      expect(hob.runtime.store.job(job.id)?.sessionId).toBe(first);
      expect(hob.runtime.router.items("hob", {}, { sessionId: first }).items.some((item) => item.kind === "job" && item.jobId === job.id)).toBe(true);
      expect(hob.runtime.router.items("hob", {}, { sessionId: second }).items.some((item) => item.kind === "job")).toBe(false);
      await hob.runtime.jobs.finish(job.id, "stopped", undefined, "测试收尾");
    } finally {
      hob.close();
    }
  });
});

