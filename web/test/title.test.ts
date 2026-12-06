import { describe, expect, it } from "vitest";
import { MAX_TITLE, pageTitle, type TitleState } from "../src/title.ts";

// 标题跟着当前这页走：安卓客户端顶栏和浏览器标签页都读 document.title
const base = {
  phase: "ready",
  page: "main",
  sel: null,
  gsel: null,
  tsel: null,
  newTopic: false,
  mobile: "list",
  panelStack: [],
  jobs: {},
  assistants: [
    { id: "a1", name: "Hob", unread: 0 },
    { id: "a2", name: "前端搭子", unread: 0 },
  ],
  groups: [
    { id: "g1", name: "产品群", unread: 0 },
    { id: "g2", name: "登录页改版", parentId: "g1", unread: 0 },
  ],
  assistantTopics: [{ id: "t1", name: "样式返工", assistantId: "a2", unread: 0 }],
} as unknown as TitleState;

const title = (patch: Partial<TitleState>, narrow = true) => pageTitle({ ...base, ...patch } as TitleState, narrow);

describe("页面标题", () => {
  it("首页是 Hob", () => {
    expect(title({})).toBe("Hob");
    expect(title({}, false)).toBe("Hob");
  });

  it("助手对话用助手名", () => {
    expect(title({ sel: "a2", mobile: "chat" })).toBe("前端搭子");
    expect(title({ sel: "a2" }, false)).toBe("前端搭子");
  });

  it("手机停在列表页时回 Hob，不带上一次打开的对话", () => {
    expect(title({ sel: "a2", mobile: "list" })).toBe("Hob");
  });

  it("话题用「话题名 · 助手名」，群话题用「话题名 · 群名」", () => {
    expect(title({ sel: "a2", tsel: "t1", mobile: "chat" })).toBe("样式返工 · 前端搭子");
    expect(title({ gsel: "g2", mobile: "chat" })).toBe("登录页改版 · 产品群");
  });

  it("新话题页标出来", () => {
    expect(title({ sel: "a2", newTopic: true, mobile: "chat" })).toBe("新话题 · 前端搭子");
  });

  it("设置、知识库、插件、收藏带页名", () => {
    expect(title({ page: "settings" })).toBe("设置 · Hob");
    expect(title({ page: "knowledge" }, false)).toBe("知识库 · Hob");
    expect(title({ page: "plugins" }, false)).toBe("插件 · Hob");
    expect(title({ page: "stars" }, false)).toBe("收藏 · Hob");
  });

  it("手机上打开任务详情是任务标题；桌面侧栏还留在对话上", () => {
    const panelStack = [{ kind: "job", id: "j1" }] as TitleState["panelStack"];
    const jobs = { j1: { id: "j1", title: "把输入框修好" } } as unknown as TitleState["jobs"];
    expect(title({ sel: "a2", mobile: "chat", panelStack, jobs })).toBe("把输入框修好 · Hob");
    expect(title({ sel: "a2", panelStack, jobs }, false)).toBe("前端搭子");
    expect(title({ sel: "a2", panelStack: [{ kind: "job", id: "j1", full: true }], jobs }, false)).toBe("把输入框修好 · Hob");
  });

  it("有未读时前面加 (n)", () => {
    const assistants = [{ id: "a1", name: "Hob", unread: 2 }] as unknown as TitleState["assistants"];
    expect(title({ assistants })).toBe("(2) Hob");
  });

  it("名字太长先压第一段，后缀留着", () => {
    const assistantTopics = [{ id: "t1", name: "一个特别特别特别特别长的话题名字写不完", assistantId: "a2", unread: 0 }] as unknown as TitleState["assistantTopics"];
    const text = title({ sel: "a2", tsel: "t1", mobile: "chat", assistantTopics });
    expect(text.length).toBeLessThanOrEqual(MAX_TITLE);
    expect(text.endsWith(" · 前端搭子")).toBe(true);
    expect(text).toContain("…");
  });

  it("加载中、登录页都是 Hob", () => {
    expect(title({ phase: "loading" })).toBe("Hob");
    expect(title({ phase: "login" })).toBe("Hob");
  });
});
