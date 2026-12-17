import { beforeAll, describe, expect, it, vi } from "vitest";
import { realApi } from "../src/api.ts";

beforeAll(() => {
  vi.stubGlobal("location", { search: "", hash: "" });
  vi.stubGlobal("localStorage", { getItem: () => null });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener() {} }), innerWidth: 1440 });
  vi.spyOn(realApi, "items").mockResolvedValue({ items: [], approvals: [], jobs: [], drafts: [], hasMore: false });
  vi.spyOn(realApi, "profile").mockResolvedValue({ assistant: { id: "hob" }, routines: [], rules: [], worklog: [] } as never);
  vi.spyOn(realApi, "knowledge").mockResolvedValue({ entries: [], collections: [], hasMore: false } as never);
});

describe("右栏状态切换", () => {
  it("创建定时后无需等待事件即可打开返回的定时", async () => {
    const store = await import("../src/store.ts");
    const routine = { id: "r-new", name: "新定时", assistantId: "hob", instruction: "", schedules: [], active: true, createdAt: "2026-01-01", runs: [] };
    vi.spyOn(realApi, "createRoutine").mockResolvedValueOnce({ routine });
    await store.createRoutine(routine);
    expect(store.getState().routines.find((r) => r.id === routine.id)).toEqual(routine);
    expect(store.getState().panelStack.at(-1)).toEqual({ kind: "routine", id: routine.id });
  });
  it("定时运行记录打开群任务详情，即使任务不在当前缓存", async () => {
    const store = await import("../src/store.ts");
    const job = { id: "t-routine", assistantId: "hob", groupId: "g-topic", title: "定时", instruction: "", status: "done", createdAt: "2026-01-01", stats: { reads: 0, commands: 0, edits: 0 }, activity: [] } as const;
    Object.assign(store.getState(), { groups: [{ id: "g-topic", name: "话题", members: ["hob"], ownerId: "hob", purpose: "", createdAt: "2026-01-01", unread: 0, busy: [] }] });
    vi.spyOn(realApi, "transcript").mockResolvedValueOnce({ job, steps: [] });
    vi.spyOn(realApi, "groupItems").mockResolvedValue({ items: [], approvals: [], jobs: [], hasMore: false });
    vi.stubGlobal("requestAnimationFrame", () => 0);
    await store.jumpToJob("hob", job.id);
    expect(store.getState().gsel).toBe("g-topic");
    expect(store.getState().panelStack.at(-1)).toEqual({ kind: "job", id: job.id });
  });

  it("opens a tray job from Plugins and still accepts older assistant notification targets", async () => {
    const store = await import("../src/store.ts");
    const job = { id: "tray-job", assistantId: "hob", topicId: "topic", title: "task", instruction: "", status: "running",
      createdAt: "2026-01-01", stats: { reads: 0, commands: 0, edits: 0 }, activity: [] } as const;
    Object.assign(store.getState(), { page: "plugins", jobs: { [job.id]: job } });
    vi.spyOn(realApi, "assistantTopicItems").mockResolvedValue({ items: [], approvals: [], jobs: [], drafts: [], hasMore: false });
    vi.spyOn(realApi, "transcript").mockResolvedValue({ job, steps: [] });
    await store.openDesktopTarget({ kind: "assistant", id: "hob", jobId: job.id });
    expect(store.getState()).toMatchObject({ page: "main", sel: "hob", tsel: "topic", panelStack: [{ kind: "job", id: job.id }] });
    await store.openDesktopTarget({ kind: "assistant", id: "hob" });
    expect(store.getState()).toMatchObject({ page: "main", sel: "hob", tsel: null, panelStack: [] });
  });

  it("总览进入已有话题、新话题或单聊会话时切回主界面", async () => {
    const store = await import("../src/store.ts");
    const empty = { items: [], approvals: [], jobs: [], drafts: [], hasMore: false };
    vi.spyOn(realApi, "assistantTopicItems").mockResolvedValue(empty);
    vi.spyOn(realApi, "assistantSessionItems").mockResolvedValue({ ...empty, sessionId: "s-a" });
    store.openAssistants();
    await store.openAssistantTopic("hob", "tp-a");
    expect.soft(store.getState()).toMatchObject({ page: "main", sel: "hob", tsel: "tp-a" });
    store.openAssistants();
    store.openNewAssistantTopic("hob");
    expect.soft(store.getState()).toMatchObject({ page: "main", sel: "hob", newTopic: { title: "" } });
    store.openAssistants();
    await store.switchAssistantSession("hob", "s-a");
    expect(store.getState()).toMatchObject({ page: "main", sel: "hob", ssel: "s-a" });
  });

  it("总览直接打开任务记录或独立任务时离开总览，设置内打开任务仍留在设置", async () => {
    const store = await import("../src/store.ts");
    vi.spyOn(realApi, "jobs").mockResolvedValue({ jobs: [], hasMore: false });
    vi.spyOn(realApi, "transcript").mockResolvedValueOnce({
      job: { id: "t-1", assistantId: "hob", title: "测试", instruction: "", status: "done",
        createdAt: "2026-01-01", stats: { reads: 0, commands: 0, edits: 0 }, activity: [] },
      steps: [],
    });
    store.openAssistants();
    store.openJobs();
    expect.soft(store.getState()).toMatchObject({ page: "main", panelStack: [{ kind: "jobs" }] });
    store.openAssistants();
    store.openJob("t-1");
    expect.soft(store.getState()).toMatchObject({ page: "main", panelStack: [{ kind: "job", id: "t-1" }] });
    store.openSettings();
    store.openJobs();
    expect(store.getState()).toMatchObject({ page: "settings", panelStack: [{ kind: "jobs" }] });
    store.goHome();
  });

  it("切换助手清空，任务记录跨助手跳转可保留栈", async () => {
    const store = await import("../src/store.ts");
    store.openRoutine("r");
    await store.select("bird");
    expect(store.getState().panelStack).toEqual([]);
    store.openRoutine("r");
    await store.select("hob", false, true, true);
    expect(store.getState().panelStack).toEqual([{ kind: "routine", id: "r" }]);
  });

  it("知识库条目预览带条目 id：图片也进侧栏，恢复后更新栈顶路径", async () => {
    const store = await import("../src/store.ts");
    store.closePanelPages(); store.closeImageViewer();
    store.openFilePreview("/a/b.png");
    expect(store.getState().viewer).toMatchObject({ path: "/a/b.png" });
    store.closeImageViewer();
    store.openFilePreview("/a/b.png", "图.png", { knowledgeEntryId: "k-1" });
    expect(store.getState().panelStack.at(-1)).toEqual({ kind: "file", path: "/a/b.png", full: false, title: "图.png", knowledgeEntryId: "k-1" });
    store.updateKnowledgeFilePreview({ id: "k-1", path: "/a/c.png", name: "新图.png" } as never);
    expect(store.getState().panelStack.at(-1)).toMatchObject({ path: "/a/c.png", title: "新图.png", knowledgeEntryId: "k-1" });
    store.updateKnowledgeFilePreview({ id: "k-other", path: "/a/d.png", name: "别的" } as never);
    expect(store.getState().panelStack.at(-1)).toMatchObject({ path: "/a/c.png", title: "新图.png" });
    store.closePanelPages();
  });

  it("进入知识库或设置清空栈", async () => {
    const store = await import("../src/store.ts");
    store.openFilePreview("/a");
    store.openKnowledge();
    expect(store.getState().panelStack).toEqual([]);
    store.openFilePreview("/b");
    store.openSettings();
    expect(store.getState().panelStack).toEqual([]);
    store.openFilePreview("/settings");
    store.closeSettings();
    expect(store.getState().panelStack).toEqual([]);
  });

  it("回首页：对话、右栏、弹层、设置一次全收起", async () => {
    const store = await import("../src/store.ts");
    await store.select("bird");
    Object.assign(store.getState(), { gsel: "g-1", sideHome: false, sheet: true });
    store.openRoutine("r");
    store.openSettings();
    store.goHome();
    const s = store.getState();
    expect({ sel: s.sel, gsel: s.gsel, page: s.page, panelStack: s.panelStack, sheet: s.sheet, sideHome: s.sideHome }).toEqual({ sel: null, gsel: null, page: "main", panelStack: [], sheet: false, sideHome: true });
  });

  it("宽页可存 290–820px，恢复自适应时保留普通右栏和云桌面偏好", async () => {
    const store = await import("../src/store.ts");
    const saved = new Map([["hob.ui", '{"panelWidth":320,"desktopWidth":710}']]);
    vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
    expect(store.loadPanelWidth("wide")).toBeUndefined();
    for (const [input, actual] of [[160, 290], [312.6, 313], [1200, 820]]) {
      store.savePanelWidth(input, "wide");
      expect(store.loadPanelWidth("wide")).toBe(actual);
    }
    store.savePanelWidth(null, "wide");
    expect(store.loadPanelWidth("wide")).toBeUndefined();
    expect(store.loadPanelWidth()).toBe(320);
    expect(store.loadDesktopWidth()).toBe(710);
  });
});
