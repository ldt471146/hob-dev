// 上下文接口：用量、手动压缩（含运行中 / 整理中 409）、清空（保留摘要 / 彻底清空）、鉴权与写标记。
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http.ts";
import { estimateContext, estimateTokens } from "../src/context-usage.ts";
import { makeHob, text, waitFor } from "./helpers.ts";

const HEADER = { "x-hob-context-request": "1" };

type Hob = ReturnType<typeof makeHob>;

async function signIn(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function appWithCookie(hob: Hob) {
  const app = createApp(hob.runtime, { home: hob.home });
  return { app, cookie: await signIn(app) };
}

/** 说一句、等这一轮结束，留下真实的会话条目。 */
async function talk(hob: Hob, say: string, reply: string) {
  hob.faux.setResponses([text(reply)]);
  await hob.runtime.router.send("hob", { text: say });
  await hob.runtime.router.waitIdle("hob");
}

/** 打开会话，把 compact() 换成「真的往会话里写一条 compaction 条目」的假实现（和 SDK 的落盘一致）。 */
async function mockCompaction(hob: Hob, summary = "之前聊了怎么部署测试实例，结论是端口 30149。") {
  const state = await hob.runtime.router.ensure("hob");
  const compact = vi.spyOn(state.session!, "compact").mockImplementation(async () => {
    const id = state.manager!.appendCompaction(summary, null, 4321);
    return { summary, firstKeptEntryId: id, tokensBefore: 4321, estimatedTokensAfter: 20 };
  });
  return { state, compact };
}

function entries(hob: Hob): { type?: string }[] {
  const file = hob.runtime.store.routerFile("hob");
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type?: string });
}

describe("token 估算", () => {
  it("中文一字算一个，其余按 4 字符一个，空串是 0", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("上下文")).toBe(3);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcd上下文")).toBe(4);
    expect(estimateTokens("abc")).toBe(1);
  });

  it("压缩之后只算摘要和保留下来的消息，前面被摘掉的条目不再计入", () => {
    const message = (id: string, role: "user" | "assistant", content: string, parentId: string | null) => ({
      type: "message" as const,
      id,
      parentId,
      timestamp: new Date().toISOString(),
      message: { role, content, timestamp: Date.now() },
    });
    const old = [message("1", "user", "很久以前说过的话", null), message("2", "assistant", "很久以前的回答", "1")];
    const before = estimateContext(old as never);
    expect(before.messages).toBe(2);
    expect(before.estimatedTokens).toBe(estimateTokens("很久以前说过的话") + estimateTokens("很久以前的回答"));

    const compaction = {
      type: "compaction" as const,
      id: "3",
      parentId: "2",
      timestamp: new Date().toISOString(),
      summary: "一句话要点",
      firstKeptEntryId: "4",
      tokensBefore: 999,
    };
    const after = estimateContext([...old, compaction, message("4", "user", "最近一句", "3")] as never);
    // 摘要 + 最近这一条，前面的两条不再计入
    expect(after.messages).toBe(2);
    expect(after.estimatedTokens).toBe(estimateTokens("一句话要点") + estimateTokens("最近一句"));
  });
});

describe("上下文接口", () => {
  it("未登录三个接口都 401", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      expect((await app.request("/api/assistants/hob/context")).status).toBe(401);
      const post = (path: string) => app.request(path, { method: "POST", headers: { "content-type": "application/json", ...HEADER }, body: JSON.stringify({ confirm: "reset" }) });
      expect((await post("/api/assistants/hob/compact")).status).toBe(401);
      expect((await post("/api/assistants/hob/context/reset")).status).toBe(401);
    } finally { hob.close(); }
  });

  it("用量接口给出消息条数、估算 token、模型和窗口、压缩次数", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { app, cookie } = await appWithCookie(hob);
      const empty = await app.request("/api/assistants/hob/context", { headers: { cookie } });
      expect(empty.status).toBe(200);
      expect(empty.headers.get("cache-control")).toBe("no-store");
      const usage = await empty.json() as Record<string, unknown>;
      expect(usage).toMatchObject({
        assistantId: "hob",
        messages: 0,
        estimatedTokens: 0,
        estimated: true,
        percent: 0,
        compactionCount: 0,
        lastCompactedAt: null,
        lastCompactedTokens: null,
        busy: false,
        compacting: false,
        model: { ref: "hob-faux/faux-1", contextWindow: 200_000 },
      });

      await talk(hob, "你好，帮我看看部署", "好，先看端口。");
      const after = await (await app.request("/api/assistants/hob/context", { headers: { cookie } })).json() as { messages: number; estimatedTokens: number; percent: number };
      expect(after.messages).toBeGreaterThanOrEqual(2);
      expect(after.estimatedTokens).toBeGreaterThan(0);
      // 一句话占 200k 的窗口不到 0.1%，一位小数就是 0
      expect(after.percent).toBe(Math.round((after.estimatedTokens / 200_000) * 1000) / 10);
    } finally { hob.close(); }
  });

  it("助手不存在 404，话题不存在 404，群会话 400", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { app, cookie } = await appWithCookie(hob);
      expect((await app.request("/api/assistants/nope/context", { headers: { cookie } })).status).toBe(404);
      const missingTopic = await app.request("/api/assistants/hob/context?topicId=t-missing", { headers: { cookie } });
      expect(missingTopic.status).toBe(404);
      expect((await missingTopic.json()).code).toBe("CONTEXT_TOPIC_NOT_FOUND");
      const group = await app.request("/api/assistants/hob/context?groupId=g-1", { headers: { cookie } });
      expect(group.status).toBe(400);
      expect((await group.json()).code).toBe("CONTEXT_UNSUPPORTED");
    } finally { hob.close(); }
  });

  it("写操作缺自定义头 403，跨站 Origin 403", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { app, cookie } = await appWithCookie(hob);
      const post = (path: string, headers: Record<string, string>) => app.request(path, {
        method: "POST",
        headers: { cookie, "content-type": "application/json", ...headers },
        body: JSON.stringify({ confirm: "reset" }),
      });
      expect((await post("/api/assistants/hob/compact", {})).status).toBe(403);
      expect((await post("/api/assistants/hob/context/reset", {})).status).toBe(403);
      const crossSite = await post("/api/assistants/hob/compact", { ...HEADER, origin: "https://evil.example" });
      expect(crossSite.status).toBe(403);
      expect((await crossSite.json()).code).toBe("CONTEXT_FORBIDDEN");
      expect((await post("/api/assistants/hob/context/reset", { ...HEADER, origin: "https://evil.example" })).status).toBe(403);
    } finally { hob.close(); }
  });

  it("助手正在回复时压缩返回 409 CONTEXT_BUSY，跑完再压就好", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: 4 });
    try {
      const { app, cookie } = await appWithCookie(hob);
      hob.faux.setResponses([text("这是一段慢慢说完的回复，用来占住这一轮。")]);
      await hob.runtime.router.send("hob", { text: "说点长的" });
      await waitFor(() => hob.runtime.router.isBusy("hob"));
      const busy = await app.request("/api/assistants/hob/compact", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", ...HEADER },
        body: "{}",
      });
      expect(busy.status).toBe(409);
      expect((await busy.json()).code).toBe("CONTEXT_BUSY");
      await hob.runtime.router.waitIdle("hob", 20_000);

      const { compact } = await mockCompaction(hob);
      const ok = await app.request("/api/assistants/hob/compact", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", ...HEADER },
        body: "{}",
      });
      expect(ok.status).toBe(200);
      expect(compact).toHaveBeenCalledTimes(1);
    } finally { hob.close(); }
  });

  it("手动压缩复用 compact()，成功后压缩次数 +1、返回新用量", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { app, cookie } = await appWithCookie(hob);
      await talk(hob, "第一句", "第一句的回复");
      await talk(hob, "第二句", "第二句的回复");
      const before = await (await app.request("/api/assistants/hob/context", { headers: { cookie } })).json() as { compactionCount: number; messages: number };
      expect(before.compactionCount).toBe(0);

      const { compact } = await mockCompaction(hob);
      const response = await app.request("/api/assistants/hob/compact", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", ...HEADER },
        body: "{}",
      });
      expect(response.status).toBe(200);
      const result = await response.json() as { ok: boolean; summary: string; tokensBefore: number; usage: { compactionCount: number; lastCompactedAt: string; lastCompactedTokens: number; messages: number; busy: boolean } };
      expect(compact).toHaveBeenCalledTimes(1);
      expect(result.ok).toBe(true);
      expect(result.summary).toContain("30149");
      expect(result.tokensBefore).toBe(4321);
      expect(result.usage.compactionCount).toBe(1);
      expect(result.usage.lastCompactedTokens).toBe(4321);
      expect(Number.isFinite(Date.parse(result.usage.lastCompactedAt))).toBe(true);
      expect(result.usage.messages).toBe(2);
      // 压缩已经结束，返回的用量里不该还挂着「正在整理」
      expect(result.usage.compacting).toBe(false);

      const after = await (await app.request("/api/assistants/hob/context", { headers: { cookie } })).json() as { compactionCount: number };
      expect(after.compactionCount).toBe(1);
      // 压缩只加一条摘要条目，界面上的对话一条都不少
      expect(hob.runtime.router.items("hob").items.length).toBeGreaterThanOrEqual(4);
    } finally { hob.close(); }
  });

  it("压缩进行中再点一次返回 409 CONTEXT_COMPACTING", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { app, cookie } = await appWithCookie(hob);
      await talk(hob, "先聊一句", "好");
      const state = await hob.runtime.router.ensure("hob");
      let release: () => void = () => undefined;
      const compact = vi.spyOn(state.session!, "compact").mockImplementation(() => new Promise((resolve) => {
        release = () => {
          const id = state.manager!.appendCompaction("摘要", null, 100);
          resolve({ summary: "摘要", firstKeptEntryId: id, tokensBefore: 100 } as never);
        };
      }));
      const post = () => app.request("/api/assistants/hob/compact", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", ...HEADER },
        body: "{}",
      });
      const first = post();
      await waitFor(() => compact.mock.calls.length === 1);
      const second = await post();
      expect(second.status).toBe(409);
      expect((await second.json()).code).toBe("CONTEXT_COMPACTING");
      const during = await (await app.request("/api/assistants/hob/context", { headers: { cookie } })).json() as { compacting: boolean };
      expect(during.compacting).toBe(true);
      release();
      expect((await first).status).toBe(200);
    } finally { hob.close(); }
  });

  it("清空要带 confirm: reset，keepSummary 只能是布尔", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { app, cookie } = await appWithCookie(hob);
      const post = (body: unknown) => app.request("/api/assistants/hob/context/reset", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", ...HEADER },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
      const missing = await post({});
      expect(missing.status).toBe(400);
      expect((await missing.json()).code).toBe("CONTEXT_CONFIRM_REQUIRED");
      const wrong = await post({ confirm: "yes" });
      expect(wrong.status).toBe(400);
      const badType = await post({ confirm: "reset", keepSummary: "no" });
      expect(badType.status).toBe(400);
      expect((await badType.json()).code).toBe("CONTEXT_BAD_REQUEST");
      const notJson = await post("不是 JSON");
      expect(notJson.status).toBe(400);
    } finally { hob.close(); }
  });

  it("清空（默认保留摘要）：对话清空、留一条摘要、压缩次数仍在，助手档案不动", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { app, cookie } = await appWithCookie(hob);
      await talk(hob, "第一句", "第一句的回复");
      await talk(hob, "第二句", "第二句的回复");
      const { compact } = await mockCompaction(hob);
      const response = await app.request("/api/assistants/hob/context/reset", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", ...HEADER },
        body: JSON.stringify({ confirm: "reset" }),
      });
      expect(response.status).toBe(200);
      const result = await response.json() as { ok: boolean; keptSummary: boolean; summary: string | null; removedMessages: number; usage: { messages: number; compactionCount: number; estimatedTokens: number } };
      expect(compact).toHaveBeenCalledTimes(1);
      expect(result.keptSummary).toBe(true);
      expect(result.summary).toContain("30149");
      expect(result.removedMessages).toBeGreaterThanOrEqual(4);
      // 只剩那条摘要
      expect(result.usage.messages).toBe(1);
      expect(result.usage.compactionCount).toBe(1);
      expect(result.usage.estimatedTokens).toBeGreaterThan(0);
      expect(result.usage.compacting).toBe(false);

      // 对话在界面上真的空了，会话文件只剩 header + 一条 compaction
      expect(hob.runtime.router.items("hob").items).toEqual([]);
      const lines = entries(hob);
      expect(lines[0]!.type).toBe("session");
      expect(lines).toHaveLength(2);
      expect(lines[1]!.type).toBe("compaction");

      // 助手档案、状态都没动
      expect(hob.runtime.store.assistant("hob")?.name).toBeTruthy();
      expect(hob.runtime.store.state("hob").reactions ?? {}).toEqual({});

      // 再查一次用量还是只有那条摘要
      const again = await (await app.request("/api/assistants/hob/context", { headers: { cookie } })).json() as { messages: number };
      expect(again.messages).toBe(1);
    } finally { hob.close(); }
  });

  it("清空 keepSummary:false：彻底丢对话，也不压摘要（不调模型）", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { app, cookie } = await appWithCookie(hob);
      await talk(hob, "第一句", "第一句的回复");
      await talk(hob, "第二句", "第二句的回复");
      const state = await hob.runtime.router.ensure("hob");
      const compact = vi.spyOn(state.session!, "compact");
      const response = await app.request("/api/assistants/hob/context/reset", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", ...HEADER },
        body: JSON.stringify({ confirm: "reset", keepSummary: false }),
      });
      expect(response.status).toBe(200);
      const result = await response.json() as { keptSummary: boolean; summary: string | null; removedMessages: number; usage: { messages: number; compactionCount: number } };
      expect(compact).not.toHaveBeenCalled();
      expect(result.keptSummary).toBe(false);
      expect(result.summary).toBeNull();
      expect(result.removedMessages).toBeGreaterThanOrEqual(4);
      expect(result.usage.messages).toBe(0);
      expect(result.usage.compactionCount).toBe(0);
      expect(hob.runtime.router.items("hob").items).toEqual([]);
      const lines = entries(hob);
      expect(lines).toHaveLength(1);
      expect(lines[0]!.type).toBe("session");
    } finally { hob.close(); }
  });

  it("清空后助手还能接着聊（新会话从文件重新打开）", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { app, cookie } = await appWithCookie(hob);
      await talk(hob, "旧话题", "旧回复");
      const reset = await app.request("/api/assistants/hob/context/reset", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", ...HEADER },
        body: JSON.stringify({ confirm: "reset", keepSummary: false }),
      });
      expect(reset.status).toBe(200);
      await talk(hob, "新话题", "新回复");
      const items = hob.runtime.router.items("hob").items;
      expect(items).toHaveLength(2);
      expect(items[0]).toMatchObject({ kind: "user", text: "新话题" });
      expect((await app.request("/api/assistants/hob/context", { headers: { cookie } })).status).toBe(200);
    } finally { hob.close(); }
  });
});
