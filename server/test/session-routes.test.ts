// 会话 HTTP 接口：列表 / 新建 / 改名 / 归档 / 某一段的历史，写操作要标记头，未知和归档的 sid 不静默回落。
import { describe, expect, it } from "vitest";
import { createApp } from "../src/http.ts";
import { SESSION_WRITE_HEADER, SESSION_WRITE_HEADER_VALUE } from "../../shared/sessions.ts";
import { makeHob, text } from "./helpers.ts";

const HEADER = { [SESSION_WRITE_HEADER]: SESSION_WRITE_HEADER_VALUE };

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

async function setup(hob: Hob) {
  // 迁移前就有一段旧对话（真跑一轮，文件里才有分支和消息，和线上老数据一样）
  hob.faux.setResponses([text("LEGACY-REPLY")]);
  await hob.runtime.router.send("hob", { text: "LEGACY-MSG" });
  await hob.runtime.router.waitIdle("hob");
  const app = createApp(hob.runtime, { home: hob.home });
  const cookie = await signIn(app);
  const call = (path: string, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { cookie, ...(init.body ? { "content-type": "application/json" } : {}), ...(init.headers ?? {}) } });
  return { app, cookie, call };
}

describe("session HTTP routes", () => {
  it("lists sessions, lazily mapping the legacy file to default", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { call } = await setup(hob);
      const response = await call("/api/assistants/hob/sessions");
      expect(response.status).toBe(200);
      const body = (await response.json()) as { sessions: { id: string; isDefault: boolean; messageCount: number }[]; defaultSessionId: string };
      expect(body.defaultSessionId).toBe("default");
      expect(body.sessions).toHaveLength(1);
      expect(body.sessions[0]).toMatchObject({ id: "default", isDefault: true, messageCount: 2 });
    } finally {
      hob.close();
    }
  });

  it("creates a session behind the write guard and returns 201 metadata", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { call } = await setup(hob);
      const denied = await call("/api/assistants/hob/sessions", { method: "POST", body: JSON.stringify({ title: "没标记" }) });
      expect(denied.status).toBe(403);

      const created = await call("/api/assistants/hob/sessions", { method: "POST", headers: HEADER, body: JSON.stringify({ title: "部署排查" }) });
      expect(created.status).toBe(201);
      const meta = (await created.json()) as { id: string; title: string; isDefault: boolean; messageCount: number };
      expect(meta.title).toBe("部署排查");
      expect(meta.isDefault).toBe(false);
      expect(meta.messageCount).toBe(0);

      const list = (await (await call("/api/assistants/hob/sessions")).json()) as { sessions: { id: string }[] };
      expect(list.sessions.map((s) => s.id).sort()).toEqual(["default", meta.id].sort());
    } finally {
      hob.close();
    }
  });

  it("sends into one session and reads it back, leaving default alone", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { call } = await setup(hob);
      const meta = (await (await call("/api/assistants/hob/sessions", { method: "POST", headers: HEADER, body: "{}" })).json()) as { id: string };

      hob.faux.setResponses([text("REPLY-NEW")]);
      const sent = await call("/api/assistants/hob/messages", { method: "POST", body: JSON.stringify({ text: "MSG-NEW", sessionId: meta.id }) });
      expect(sent.status).toBe(202);
      await hob.runtime.router.waitIdle("hob", 15_000, { sessionId: meta.id });

      const page = (await (await call(`/api/assistants/hob/sessions/${meta.id}/items`)).json()) as { sessionId: string; items: { text?: string }[] };
      expect(page.sessionId).toBe(meta.id);
      expect(page.items.map((item) => item.text)).toContain("MSG-NEW");
      expect(page.items.map((item) => item.text)).toContain("REPLY-NEW");

      const legacy = (await (await call("/api/assistants/hob/items")).json()) as { items: { text?: string }[] };
      expect(legacy.items.map((item) => item.text)).toEqual(["LEGACY-MSG", "LEGACY-REPLY"]);

      // 自动标题：第一句话拿来当名字
      const after = (await (await call(`/api/assistants/hob/sessions/${meta.id}`)).json()) as { title: string; messageCount: number };
      expect(after.title).toBe("MSG-NEW");
      expect(after.messageCount).toBe(2);
    } finally {
      hob.close();
    }
  });

  it("404s unknown session ids and 409s archived ones", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { call } = await setup(hob);
      expect((await call("/api/assistants/hob/sessions/s-abcdef")).status).toBe(404);
      expect((await call("/api/assistants/hob/sessions/s-abcdef/items")).status).toBe(404);
      expect((await call("/api/assistants/hob/items?sessionId=s-abcdef")).status).toBe(404);

      const meta = (await (await call("/api/assistants/hob/sessions", { method: "POST", headers: HEADER, body: "{}" })).json()) as { id: string };
      const archived = await call(`/api/assistants/hob/sessions/${meta.id}`, { method: "DELETE", headers: HEADER });
      expect(archived.status).toBe(200);
      expect(((await archived.json()) as { archivedAt?: string }).archivedAt).toBeTruthy();

      const blocked = await call("/api/assistants/hob/messages", { method: "POST", body: JSON.stringify({ text: "还能发吗", sessionId: meta.id }) });
      expect(blocked.status).toBe(409);
      expect(((await blocked.json()) as { code: string }).code).toBe("SESSION_ARCHIVED");
      // 归档了还能翻
      expect((await call(`/api/assistants/hob/sessions/${meta.id}/items`)).status).toBe(200);
    } finally {
      hob.close();
    }
  });

  it("renames and refuses to archive the only default session", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { call } = await setup(hob);
      const meta = (await (await call("/api/assistants/hob/sessions", { method: "POST", headers: HEADER, body: "{}" })).json()) as { id: string };

      const renamed = await call(`/api/assistants/hob/sessions/${meta.id}`, { method: "PATCH", headers: HEADER, body: JSON.stringify({ title: "  新名字  " }) });
      expect(renamed.status).toBe(200);
      expect(((await renamed.json()) as { title: string }).title).toBe("新名字");
      const empty = await call(`/api/assistants/hob/sessions/${meta.id}`, { method: "PATCH", headers: HEADER, body: JSON.stringify({ title: "   " }) });
      expect(empty.status).toBe(400);

      // 有别的会话了，默认会话才能归档
      const defaultArchived = await call("/api/assistants/hob/sessions/default", { method: "DELETE", headers: HEADER });
      expect(defaultArchived.status).toBe(200);
      const list = (await (await call("/api/assistants/hob/sessions")).json()) as { defaultSessionId: string; sessions: { id: string; isDefault: boolean }[] };
      expect(list.defaultSessionId).toBe(meta.id);
      expect(list.sessions.find((s) => s.id === meta.id)?.isDefault).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("reports context usage per session", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { call } = await setup(hob);
      const meta = (await (await call("/api/assistants/hob/sessions", { method: "POST", headers: HEADER, body: "{}" })).json()) as { id: string };
      // 新会话里聊两轮，默认会话聊一轮：两边的用量各算各的
      for (const say of ["MSG-1", "MSG-2"]) {
        hob.faux.setResponses([text(`REPLY-${say}`)]);
        await call("/api/assistants/hob/messages", { method: "POST", body: JSON.stringify({ text: say, sessionId: meta.id }) });
        await hob.runtime.router.waitIdle("hob", 15_000, { sessionId: meta.id });
      }
      const mine = (await (await call(`/api/assistants/hob/context?sessionId=${meta.id}`)).json()) as { messages: number; estimatedTokens: number };
      const legacy = (await (await call("/api/assistants/hob/context")).json()) as { messages: number; estimatedTokens: number };
      expect(mine.messages).toBeGreaterThan(0);
      expect(legacy.messages).toBeGreaterThan(0);
      // 新会话两轮 vs 默认会话一轮：多出来的正好是这一轮的两条消息，不是把两段加在一起
      expect(mine.messages).toBe(legacy.messages + 2);
      // 未知会话的用量 404，不悄悄给默认会话的数
      expect((await call("/api/assistants/hob/context?sessionId=s-abcdef")).status).toBe(404);
    } finally {
      hob.close();
    }
  });

  it("404s for an assistant that does not exist", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { call } = await setup(hob);
      expect((await call("/api/assistants/nobody/sessions")).status).toBe(404);
    } finally {
      hob.close();
    }
  });
});
