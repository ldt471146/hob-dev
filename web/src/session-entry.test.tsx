// 窄屏点助手落在哪一页：多话题助手以前一律先进话题列表页，可空列表页里没有会话胶囊，
// 于是「同一个助手桌面有胶囊、手机没有」。现在只有真有话题的助手才先过一道话题列表页。
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AssistantSummary, AssistantTopicSummary } from "../../shared/types.ts";

const storage = new Map<string, string>();
const api = vi.hoisted(() => ({ items: vi.fn(), assistantSessionItems: vi.fn(), profile: vi.fn(), assistantSessions: vi.fn() }));

vi.mock("./api.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./api.ts")>();
  return { ...original, realApi: { ...original.realApi, items: api.items, assistantSessionItems: api.assistantSessionItems, profile: api.profile, assistantSessions: api.assistantSessions } };
});
vi.mock("./theme.ts", () => ({
  resolveTheme: () => ({ dark: false }),
  updateStatusColor: () => undefined,
  updateManifest: () => undefined,
  isNarrow: () => window.innerWidth < 768,
}));

let store: typeof import("./store.ts");

const at = (h: number) => new Date(2026, 11, 12, h).toISOString();

function assistant(id: string, topics: boolean): AssistantSummary {
  return {
    id,
    name: id,
    duty: "",
    primary: false,
    pinned: false,
    hidden: false,
    notify: true,
    unread: 0,
    busy: false,
    createdAt: at(8),
    ...(topics ? { topics: { enabledAt: at(8) } } : {}),
  } as AssistantSummary;
}

function topic(id: string, assistantId: string, closedAt?: string): AssistantTopicSummary {
  return { id, assistantId, name: id, createdAt: at(9), createdBy: "user", unread: 0, busy: false, ...(closedAt ? { closedAt } : {}) };
}

function width(px: number) {
  (window as unknown as { innerWidth: number }).innerWidth = px;
}

beforeAll(async () => {
  vi.stubGlobal("location", { search: "", hash: "" });
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener: () => undefined }), innerWidth: 390 });
  vi.stubGlobal("document", { visibilityState: "visible", documentElement: { classList: { toggle: () => undefined }, style: {} } });
  store = await import("./store.ts");
  api.items.mockResolvedValue({ items: [] });
  api.assistantSessionItems.mockResolvedValue({ items: [] });
  api.profile.mockResolvedValue({});
  api.assistantSessions.mockResolvedValue({ sessions: [], defaultSessionId: "default", loading: false, error: null });
});

function reset() {
  const state = store.getState();
  state.assistants = [assistant("empty-topics", true), assistant("has-topics", true), assistant("single", false)];
  state.assistantTopics = [topic("tp-1", "has-topics")];
  state.sel = null;
  state.gsel = null;
  state.tsel = null;
  state.ssel = null;
  state.mobile = "list";
  state.sideHome = true;
  api.items.mockClear();
  api.assistantSessionItems.mockClear();
  api.assistantSessions.mockClear();
}

describe("窄屏点助手落在哪一页", () => {
  it("开了多话题但一个话题都没有：直接进单聊，不挡一层空的话题列表页", async () => {
    reset();
    width(390);
    await store.select("empty-topics");
    expect(store.getState().mobile).toBe("chat");
    expect(store.getState().sel).toBe("empty-topics");
    // 会话列表照样拉：单聊页标题下那颗胶囊要用
    expect(api.assistantSessions).toHaveBeenCalledWith("empty-topics");
  });

  it("真有话题的助手照旧先落在话题列表页", async () => {
    reset();
    width(390);
    await store.select("has-topics");
    expect(store.getState().mobile).toBe("topics");
  });

  it("话题全都关掉了也算有话题（那一页还有「主对话」和已关闭列表可看）", async () => {
    reset();
    store.getState().assistantTopics = [topic("tp-1", "has-topics", at(10))];
    width(390);
    await store.select("has-topics");
    expect(store.getState().mobile).toBe("topics");
  });

  it("没开多话题的助手和桌面宽度都不受影响", async () => {
    reset();
    width(390);
    await store.select("single");
    expect(store.getState().mobile).toBe("chat");

    reset();
    width(1440);
    await store.select("has-topics");
    expect(store.getState().mobile).toBe("chat");
  });

  it("从话题列表页点「主对话」仍然强制进单聊", async () => {
    reset();
    width(390);
    await store.openAssistantMain("empty-topics");
    expect(store.getState().mobile).toBe("chat");
  });

  it("在话题列表页上切会话：直接进单聊，胶囊写的是刚选的那段", async () => {
    reset();
    width(390);
    await store.select("has-topics");
    expect(store.getState().mobile).toBe("topics");
    await store.switchAssistantSession("has-topics", "s-2");
    expect(store.getState().mobile).toBe("chat");
    expect(store.getState().ssel).toBe("s-2");
    expect(store.getState().sel).toBe("has-topics");
  });
});
