// 上下文接口：用量、手动压缩（含运行中 / 整理中 409）、清空（保留摘要 / 彻底清空）、鉴权与写标记。
import { existsSync, readFileSync } from "node:fs";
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
  return entriesOf(hob.runtime.store.routerFile("hob"));
}

/** 一个会话文件里的条目（群成员的会话文件也用它）。 */
function entriesOf(file: string): { type?: string }[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type?: string });
}

/** 在现有助手的基础上造一个成员（群里的成员也是普通助手）。 */
function addAssistant(hob: Hob, id: string, name: string): void {
  const base = hob.runtime.store.assistant("hob")!;
  hob.runtime.store.saveAssistant({ ...base, id, name, primary: false, pinned: false });
}

/** 群里说一句，等这一轮结束：群时间线上多一条成员回复，群里没人忙了。 */
async function groupTalk(hob: Hob, gid: string, say: string, reply: string): Promise<void> {
  const replies = () => hob.runtime.groups.items(gid).items.filter((item) => item.kind === "assistant").length;
  const before = replies();
  hob.faux.setResponses([text(reply)]);
  await hob.runtime.groups.send(gid, { text: say });
  await waitFor(() => replies() > before);
  await waitFor(() => hob.runtime.groups.summary(gid).busy.length === 0);
}

/** 打开某个群成员在这个群里的会话，把 compact() 换成真的往会话里写一条 compaction 条目。 */
async function mockGroupCompaction(hob: Hob, gid: string, assistantId = "hob", summary = "群里聊了部署，结论是端口 30149。") {
  const state = await hob.runtime.router.ensure(assistantId, { groupId: gid });
  const compact = vi.spyOn(state.session!, "compact").mockImplementation(async () => {
    const id = state.manager!.appendCompaction(summary, null, 4321);
    return { summary, firstKeptEntryId: id, tokensBefore: 4321, estimatedTokensAfter: 20 };
  });
  return { state, compact };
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

  it("助手不存在 404，话题不存在 404，群不存在 404，不在群里 400", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      addAssistant(hob, "ops", "服务器");
      const group = hob.runtime.groups.create({ name: "家里机器", purpose: "机器上的事", ownerId: "hob", members: ["hob"] });
      const { app, cookie } = await appWithCookie(hob);
      expect((await app.request("/api/assistants/nope/context", { headers: { cookie } })).status).toBe(404);
      const missingTopic = await app.request("/api/assistants/hob/context?topicId=t-missing", { headers: { cookie } });
      expect(missingTopic.status).toBe(404);
      expect((await missingTopic.json()).code).toBe("CONTEXT_TOPIC_NOT_FOUND");
      const missingGroup = await app.request("/api/assistants/hob/context?groupId=g-1", { headers: { cookie } });
      expect(missingGroup.status).toBe(404);
      expect((await missingGroup.json()).code).toBe("CONTEXT_GROUP_NOT_FOUND");
      const outsider = await app.request(`/api/assistants/ops/context?groupId=${group.id}`, { headers: { cookie } });
      expect(outsider.status).toBe(400);
      expect((await outsider.json()).code).toBe("CONTEXT_NOT_MEMBER");
      // 群视图同样：群不存在 404
      const missingView = await app.request("/api/groups/g-1/context", { headers: { cookie } });
      expect(missingView.status).toBe(404);
      expect((await missingView.json()).code).toBe("CONTEXT_GROUP_NOT_FOUND");
    } finally { hob.close(); }
  });

  it("话题和群同时给 400，不猜用户想清哪一个", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const group = hob.runtime.groups.create({ name: "家里机器", purpose: "机器上的事", ownerId: "hob", members: ["hob"] });
      const { app, cookie } = await appWithCookie(hob);
      // 先查互斥再查存在性：话题 id 存不存在都不该影响这个 400
      const get = await app.request(`/api/assistants/hob/context?groupId=${group.id}&topicId=t-deploy`, { headers: { cookie } });
      expect(get.status).toBe(400);
      expect((await get.json()).code).toBe("CONTEXT_PLACE_CONFLICT");
      const post = (path: string, body: unknown) => app.request(path, {
        method: "POST",
        headers: { cookie, "content-type": "application/json", ...HEADER },
        body: JSON.stringify(body),
      });
      const compact = await post("/api/assistants/hob/compact", { groupId: group.id, topicId: "t-deploy" });
      expect(compact.status).toBe(400);
      expect((await compact.json()).code).toBe("CONTEXT_PLACE_CONFLICT");
      const reset = await post("/api/assistants/hob/context/reset", { confirm: "reset", groupId: group.id, topicId: "t-deploy" });
      expect(reset.status).toBe(400);
      expect((await reset.json()).code).toBe("CONTEXT_PLACE_CONFLICT");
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

describe("群会话的上下文", () => {
  /** 三人群：hob（群主）、ops、write；另开一个群，用来验证清空只动这一个群。 */
  function groupSetup() {
    const hob = makeHob({}, { memory: "off" });
    addAssistant(hob, "ops", "服务器");
    addAssistant(hob, "write", "写作");
    const group = hob.runtime.groups.create({ name: "家里机器", purpose: "机器上的事", ownerId: "hob", members: ["hob", "ops", "write"] });
    const other = hob.runtime.groups.create({ name: "另一个群", purpose: "别的", ownerId: "hob", members: ["hob", "ops"] });
    return { hob, group, other };
  }

  it("成员用量：群里的每个成员各有一份，带上 groupId，单聊的数字不受影响", async () => {
    const { hob, group } = groupSetup();
    try {
      const { app, cookie } = await appWithCookie(hob);
      await talk(hob, "单聊里的一句", "单聊的回复");
      const single = await (await app.request("/api/assistants/hob/context", { headers: { cookie } })).json() as { messages: number; groupId?: string };
      expect(single.groupId).toBeUndefined();

      await groupTalk(hob, group.id, "群里的一句", "群里的回复");

      const member = await app.request(`/api/assistants/hob/context?groupId=${group.id}`, { headers: { cookie } });
      expect(member.status).toBe(200);
      expect(member.headers.get("cache-control")).toBe("no-store");
      const usage = await member.json() as { assistantId: string; groupId: string; messages: number; estimatedTokens: number; percent: number | null; model: { ref: string; contextWindow: number } | null; busy: boolean; compacting: boolean };
      expect(usage).toMatchObject({ assistantId: "hob", groupId: group.id, busy: false, compacting: false, model: { ref: "hob-faux/faux-1", contextWindow: 200_000 } });
      expect(usage.messages).toBeGreaterThanOrEqual(2);
      expect(usage.estimatedTokens).toBeGreaterThan(0);
      expect(usage.percent).toBe(Math.round((usage.estimatedTokens / 200_000) * 1000) / 10);

      // 群会话的文件在 groups/<gid>/members/ 下，和单聊那份不是同一个
      expect(hob.runtime.store.groupMemberFile(group.id, "hob")).not.toBe(hob.runtime.store.routerFile("hob"));
      // 单聊的用量没被群里的对话改掉
      const again = await (await app.request("/api/assistants/hob/context", { headers: { cookie } })).json() as { messages: number };
      expect(again.messages).toBe(single.messages);
      // 一句话都没说的成员是 0
      const idle = await (await app.request(`/api/assistants/ops/context?groupId=${group.id}`, { headers: { cookie } })).json() as { messages: number };
      expect(idle.messages).toBe(0);
    } finally { hob.close(); }
  });

  it("群视图：成员逐个给用量，时间线单独算（不是共享上下文）", async () => {
    const { hob, group } = groupSetup();
    try {
      const { app, cookie } = await appWithCookie(hob);
      await groupTalk(hob, group.id, "群里的一句", "群里的回复");
      const response = await app.request(`/api/groups/${group.id}/context`, { headers: { cookie } });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const view = await response.json() as {
        groupId: string;
        members: { assistantId: string; name: string; messages: number; timelineMessages: number; chatMessages: number; estimatedTokens: number; percent: number | null; model: { ref: string } | null; compactionCount: number; lastCompactedAt: string | null; busy: boolean; compacting: boolean }[];
        timeline: { messages: number; updatedAt: string | null; sharedContext: boolean };
      };
      expect(view.groupId).toBe(group.id);
      // 按群的成员顺序，每个成员一份
      expect(view.members.map((member) => member.assistantId)).toEqual(["hob", "ops", "write"]);
      expect(view.members.map((member) => member.name)).toEqual(["Hob", "服务器", "写作"]);
      const hobMember = view.members[0]!;
      expect(hobMember.messages).toBeGreaterThanOrEqual(2);
      expect(hobMember).toMatchObject({ compactionCount: 0, lastCompactedAt: null, busy: false, compacting: false, model: { ref: "hob-faux/faux-1" } });
      expect(view.members.slice(1).every((member) => member.messages === 0)).toBe(true);
      // 说过话的成员：时间线发言和群会话条数各算各的，两个都在
      expect(hobMember.timelineMessages).toBeGreaterThanOrEqual(1);
      expect(hobMember.chatMessages).toBe(hobMember.messages);

      // 时间线：条数就是群时间线上的条目，明确标着不是共享上下文
      expect(view.timeline.messages).toBe(hob.runtime.store.groupItems(group.id).length);
      expect(view.timeline.messages).toBeGreaterThanOrEqual(2);
      expect(view.timeline.sharedContext).toBe(false);
      expect(Number.isFinite(Date.parse(view.timeline.updatedAt!))).toBe(true);
    } finally { hob.close(); }
  });

  it("只在本群交过任务、没说过话的成员：时间线有发言，群会话还是 0", async () => {
    const { hob, group } = groupSetup();
    try {
      const { app, cookie } = await appWithCookie(hob);
      await groupTalk(hob, group.id, "群里的一句", "群里的回复");
      // 任务卡 / 任务结果进时间线：发言人是干活的成员，但不进它在这个群的会话
      hob.runtime.groups.appendItem(group.id, "ops", { kind: "note", icon: "info", text: "在群里交了个任务" });
      hob.runtime.groups.appendItem(group.id, "ops", { kind: "note", icon: "info", text: "又交了一个" });
      const view = await (await app.request(`/api/groups/${group.id}/context`, { headers: { cookie } })).json() as {
        members: { assistantId: string; messages: number; timelineMessages: number; chatMessages: number }[];
        timeline: { messages: number };
      };
      const ops = view.members.find((member) => member.assistantId === "ops")!;
      expect(ops).toMatchObject({ timelineMessages: 2, chatMessages: 0, messages: 0 });
      // 时间线总数把这两个也算进去
      expect(view.timeline.messages).toBe(hob.runtime.store.groupItems(group.id).length);
      expect(view.timeline.messages).toBeGreaterThanOrEqual(4);
      const write = view.members.find((member) => member.assistantId === "write")!;
      expect(write).toMatchObject({ timelineMessages: 0, chatMessages: 0 });
    } finally { hob.close(); }
  });

  it("整理群里的成员：只压这一份，压缩次数 +1，时间线和其他会话不动", async () => {
    const { hob, group } = groupSetup();
    try {
      const { app, cookie } = await appWithCookie(hob);
      await talk(hob, "单聊里的一句", "单聊的回复");
      await groupTalk(hob, group.id, "群里的一句", "群里的回复");
      const timelineBefore = hob.runtime.store.groupItems(group.id).length;
      const singleBefore = await (await app.request("/api/assistants/hob/context", { headers: { cookie } })).json() as { messages: number; compactionCount: number };

      const { compact } = await mockGroupCompaction(hob, group.id);
      const response = await app.request("/api/assistants/hob/compact", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", ...HEADER },
        body: JSON.stringify({ groupId: group.id }),
      });
      expect(response.status).toBe(200);
      const result = await response.json() as { ok: boolean; summary: string; usage: { groupId: string; compactionCount: number; messages: number; compacting: boolean } };
      expect(compact).toHaveBeenCalledTimes(1);
      expect(result.ok).toBe(true);
      expect(result.summary).toContain("30149");
      expect(result.usage.groupId).toBe(group.id);
      expect(result.usage.compactionCount).toBe(1);
      expect(result.usage.messages).toBe(2);
      expect(result.usage.compacting).toBe(false);

      // 压缩条目落在群成员的会话文件里，不在单聊那份
      const memberLines = entriesOf(hob.runtime.store.groupMemberFile(group.id, "hob"));
      expect(memberLines.filter((line) => line.type === "compaction")).toHaveLength(1);
      expect(entries(hob).filter((line) => line.type === "compaction")).toHaveLength(0);

      // 单聊的用量、群的成员、群时间线都没变
      const singleAfter = await (await app.request("/api/assistants/hob/context", { headers: { cookie } })).json() as { messages: number; compactionCount: number };
      expect(singleAfter).toEqual(singleBefore);
      expect(hob.runtime.store.groupItems(group.id).length).toBe(timelineBefore);
      const ops = await (await app.request(`/api/assistants/ops/context?groupId=${group.id}`, { headers: { cookie } })).json() as { compactionCount: number };
      expect(ops.compactionCount).toBe(0);

      // 群视图里这个成员的压缩次数也跟着变了
      const view = await (await app.request(`/api/groups/${group.id}/context`, { headers: { cookie } })).json() as { members: { assistantId: string; compactionCount: number }[] };
      expect(view.members.find((member) => member.assistantId === "hob")?.compactionCount).toBe(1);
    } finally { hob.close(); }
  });

  it("按群清空：只清这个成员在这个群里的对话，单聊、别的群、别的成员都不动", async () => {
    const { hob, group, other } = groupSetup();
    try {
      const { app, cookie } = await appWithCookie(hob);
      await talk(hob, "单聊里的一句", "单聊的回复");
      await groupTalk(hob, group.id, "这个群里的一句", "这个群的回复");
      await groupTalk(hob, other.id, "另一个群里的一句", "另一个群的回复");
      const singleBefore = await (await app.request("/api/assistants/hob/context", { headers: { cookie } })).json() as { messages: number };
      const otherBefore = await (await app.request(`/api/assistants/hob/context?groupId=${other.id}`, { headers: { cookie } })).json() as { messages: number };
      expect(singleBefore.messages).toBeGreaterThanOrEqual(2);
      expect(otherBefore.messages).toBeGreaterThanOrEqual(2);
      const timelineBefore = hob.runtime.store.groupItems(group.id).length;
      const stateBefore = hob.runtime.store.state("hob");

      const reset = await app.request("/api/assistants/hob/context/reset", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", ...HEADER },
        body: JSON.stringify({ confirm: "reset", keepSummary: false, groupId: group.id }),
      });
      expect(reset.status).toBe(200);
      const result = await reset.json() as { ok: boolean; keptSummary: boolean; removedMessages: number; usage: { groupId: string; messages: number; compactionCount: number } };
      expect(result.ok).toBe(true);
      expect(result.keptSummary).toBe(false);
      expect(result.removedMessages).toBeGreaterThanOrEqual(2);
      expect(result.usage).toMatchObject({ groupId: group.id, messages: 0, compactionCount: 0 });

      // 这个群里的那一份只剩 header
      const lines = entriesOf(hob.runtime.store.groupMemberFile(group.id, "hob"));
      expect(lines).toHaveLength(1);
      expect(lines[0]!.type).toBe("session");
      // 群时间线一条都没少（清的是成员自己的对话，不是群记录）
      expect(hob.runtime.store.groupItems(group.id).length).toBe(timelineBefore);

      // 单聊、别的群、别的成员都没动
      expect(((await (await app.request("/api/assistants/hob/context", { headers: { cookie } })).json()) as { messages: number }).messages).toBe(singleBefore.messages);
      expect(((await (await app.request(`/api/assistants/hob/context?groupId=${other.id}`, { headers: { cookie } })).json()) as { messages: number }).messages).toBe(otherBefore.messages);
      expect(((await (await app.request(`/api/assistants/ops/context?groupId=${group.id}`, { headers: { cookie } })).json()) as { messages: number }).messages).toBe(0);
      // 单聊的状态（已读位置、表情）没被顺手清掉
      expect(hob.runtime.store.state("hob")).toEqual(stateBefore);

      // 清空后还能接着在群里说
      await groupTalk(hob, group.id, "清空后的一句", "清空后的回复");
      const after = await (await app.request(`/api/assistants/hob/context?groupId=${group.id}`, { headers: { cookie } })).json() as { messages: number };
      expect(after.messages).toBeGreaterThanOrEqual(2);
    } finally { hob.close(); }
  });

  it("群里的成员正在回复时整理 / 清空都 409，跑完就好", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: 4 });
    try {
      addAssistant(hob, "ops", "服务器");
      const group = hob.runtime.groups.create({ name: "家里机器", purpose: "机器上的事", ownerId: "hob", members: ["hob", "ops"] });
      const { app, cookie } = await appWithCookie(hob);
      hob.faux.setResponses([text("这是一段慢慢说完的群回复，用来占住这一轮。")]);
      await hob.runtime.groups.send(group.id, { text: "说点长的" });
      await waitFor(() => hob.runtime.router.isBusy("hob", { groupId: group.id }));
      const post = (path: string, body: unknown) => app.request(path, {
        method: "POST",
        headers: { cookie, "content-type": "application/json", ...HEADER },
        body: JSON.stringify(body),
      });
      const compact = await post("/api/assistants/hob/compact", { groupId: group.id });
      expect(compact.status).toBe(409);
      expect((await compact.json()).code).toBe("CONTEXT_BUSY");
      const reset = await post("/api/assistants/hob/context/reset", { confirm: "reset", groupId: group.id });
      expect(reset.status).toBe(409);
      expect((await reset.json()).code).toBe("CONTEXT_BUSY");
      // 用量接口照样能看，并且标着忙
      const usage = await (await app.request(`/api/assistants/hob/context?groupId=${group.id}`, { headers: { cookie } })).json() as { busy: boolean };
      expect(usage.busy).toBe(true);
      await waitFor(() => !hob.runtime.router.isBusy("hob", { groupId: group.id }), 20_000);
      await mockGroupCompaction(hob, group.id);
      expect((await post("/api/assistants/hob/compact", { groupId: group.id })).status).toBe(200);
    } finally { hob.close(); }
  });
});
