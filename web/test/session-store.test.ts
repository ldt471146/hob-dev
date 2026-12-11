// 单聊多会话的前端状态：会话键分开、当前会话的条目各看各的、归档的只读、发件箱按会话排队。
import { describe, expect, it, vi } from "vitest";
import type { AssistantSummary } from "../../shared/types.ts";
import type { SessionMeta } from "../../shared/sessions.ts";

vi.stubGlobal("location", { search: "", hash: "" });
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined });
vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), innerWidth: 1440 });
vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => true });

const assistant = { id: "hob", name: "Hob", duty: "主助手", sprite: "hob", primary: true, pinned: true, hidden: false, notify: true, createdAt: "2026-12-11T00:00:00Z", unread: 0, busy: false } as AssistantSummary;

function session(id: string, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title: id,
    createdAt: "2026-12-11T00:00:00Z",
    updatedAt: "2026-12-11T00:00:00Z",
    messageCount: 0,
    isDefault: id === "default",
    ...patch,
  };
}

describe("单聊多会话的前端状态", () => {
  it("两段会话用不同的键，话题优先不受会话影响", async () => {
    const { assistantSessionKey } = await import("../src/store.ts");
    expect(assistantSessionKey("hob")).toBe("hob");
    expect(assistantSessionKey("hob", null, null)).toBe("hob");
    expect(assistantSessionKey("hob", null, "default")).toBe("hob");
    expect(assistantSessionKey("hob", null, "s-abc123456")).toBe("hob#s-abc123456");
    expect(assistantSessionKey("hob", "tp-123456", "s-abc123456")).toBe("hob@tp-123456");
  });

  it("对话状态按当前会话取条目，归档的标出来", async () => {
    const { conversationState } = await import("../src/components/Chat.tsx");
    const { getState } = await import("../src/store.ts");
    const base = { ...getState(), gsel: null, sel: "hob", newTopic: null, tsel: null, assistants: [assistant], assistantTopics: [] };
    const items = {
      hob: [{ kind: "user" as const, id: "u-default", at: "2026-12-11T00:00:00Z", text: "默认会话里的话" }],
      "hob#s-abc123456": [{ kind: "user" as const, id: "u-first", at: "2026-12-11T00:00:00Z", text: "第一段里的话" }],
    };
    const sessions = {
      hob: { sessions: [session("default"), session("s-abc123456", { messageCount: 1 })], defaultSessionId: "default", loading: false, error: null },
    };
    // 默认会话
    const onDefault = conversationState({ ...base, ssel: null, items, sessions, pending: {}, groupItems: {}, itemGen: {} });
    expect(onDefault.items.map((item) => item.text)).toEqual(["默认会话里的话"]);
    expect(onDefault.archived).toBe(false);
    // 第二段：只看到自己的条目
    const onFirst = conversationState({ ...base, ssel: "s-abc123456", items, sessions, pending: {}, groupItems: {}, itemGen: {} });
    expect(onFirst.items.map((item) => item.text)).toEqual(["第一段里的话"]);
    expect(onFirst.sessionId).toBe("s-abc123456");
    // 归档的那段：只读
    const archived = { hob: { ...sessions.hob, sessions: [session("default"), session("s-abc123456", { archivedAt: "2026-12-11T01:00:00Z" })] } };
    expect(conversationState({ ...base, ssel: "s-abc123456", items, sessions: archived, pending: {}, groupItems: {}, itemGen: {} }).archived).toBe(true);
    // 会话列表还没拉到时，忙闲退回助手摘要
    expect(conversationState({ ...base, ssel: null, items, sessions: {}, pending: {}, groupItems: {}, itemGen: {} }).busy).toBe(false);
  });

  it("发件箱和草稿按会话分开", async () => {
    const { pendingKeyOf, getState } = await import("../src/store.ts");
    const base = { ...getState(), gsel: null, sel: "hob", newTopic: null, tsel: null };
    expect(pendingKeyOf({ ...base, ssel: null })).toBe("hob");
    expect(pendingKeyOf({ ...base, ssel: "s-abc123456" })).toBe("hob#s-abc123456");
    expect(pendingKeyOf({ ...base, ssel: "s-abc123456", tsel: "tp-123456" })).toBe("hob@tp-123456");
  });
});
