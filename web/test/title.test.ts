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
  routines: [{ id: "r1", name: "每日简报" }],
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

// 上限按字素簇算：一个 emoji 算一个字
const graphemeLength = (text: string) => [...new Intl.Segmenter("zh", { granularity: "grapheme" }).segment(text)].length;
const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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
    expect(title({ page: "plugins", pluginPage: "market" }, false)).toBe("插件 · Hob");
    expect(title({ page: "plugins", pluginPage: "community" }, false)).toBe("助手与群 · Hob");
    expect(title({ page: "plugins", pluginPage: "communityInstalled" }, false)).toBe("助手与群 · Hob");
    expect(title({ page: "stars" }, false)).toBe("收藏 · Hob");
  });

  it("手机上打开任务详情是任务标题；桌面侧栏还留在对话上", () => {
    const panelStack = [{ kind: "job", id: "j1" }] as TitleState["panelStack"];
    const jobs = { j1: { id: "j1", title: "把输入框修好" } } as unknown as TitleState["jobs"];
    expect(title({ sel: "a2", mobile: "chat", panelStack, jobs })).toBe("把输入框修好 · Hob");
    expect(title({ sel: "a2", panelStack, jobs }, false)).toBe("前端搭子");
    expect(title({ sel: "a2", panelStack: [{ kind: "job", id: "j1", full: true }], jobs }, false)).toBe("把输入框修好 · Hob");
  });

  it("手机上打开右栏其它页，标题是页名；桌面侧栏不抢标题", () => {
    const cases: [TitleState["panelStack"][number], string][] = [
      [{ kind: "routine", id: "r1" }, "每日简报 · Hob"],
      [{ kind: "routine", id: "missing" }, "定时任务 · Hob"],
      [{ kind: "newRoutine" }, "新建定时任务 · Hob"],
      [{ kind: "routines" }, "定时任务 · Hob"],
      [{ kind: "assistant" }, "编辑助手 · Hob"],
      [{ kind: "artifact", groupId: "g1" }, "新建文档 · Hob"],
      [{ kind: "artifact", groupId: "g1", name: "设计稿" }, "设计稿 · Hob"],
      [{ kind: "groupSettings", id: "g1" }, "编辑群 · Hob"],
      [{ kind: "member", id: "a2" }, "成员 · Hob"],
      [{ kind: "skills" }, "技能 · Hob"],
      [{ kind: "knowledge" }, "知识库 · Hob"],
      [{ kind: "rules" }, "规则 · Hob"],
      [{ kind: "topicRules" }, "规则 · Hob"],
      [{ kind: "topicModels" }, "模型 · Hob"],
    ];
    for (const [panel, expected] of cases) {
      expect(title({ sel: "a2", mobile: "chat", panelStack: [panel] }), JSON.stringify(panel)).toBe(expected);
      expect(title({ sel: "a2", panelStack: [panel] }, false), JSON.stringify(panel)).toBe("前端搭子");
    }
  });

  it("有未读时前面加 (n)", () => {
    const assistants = [{ id: "a1", name: "Hob", unread: 2 }] as unknown as TitleState["assistants"];
    expect(title({ assistants })).toBe("(2) Hob");
  });

  it("名字太长先压第一段，后缀留着", () => {
    const assistantTopics = [{ id: "t1", name: "一个特别特别特别特别长的话题名字写不完", assistantId: "a2", unread: 0 }] as unknown as TitleState["assistantTopics"];
    const text = title({ sel: "a2", tsel: "t1", mobile: "chat", assistantTopics });
    expect(graphemeLength(text)).toBeLessThanOrEqual(MAX_TITLE);
    expect(text.endsWith(" · 前端搭子")).toBe(true);
    expect(text).toContain("…");
  });

  it("后缀自己也很长时两段一起压，整行不超过上限", () => {
    const long = "一二三四五六七八九十".repeat(4); // 40 字，服务端群名上限
    const groups = [
      { id: "g9", name: long, unread: 0 },
      { id: "g10", name: "子话题", parentId: "g9", unread: 0 },
      { id: "g11", name: "另一个也特别长的子话题名字写不完啊", parentId: "g9", unread: 0 },
    ] as unknown as TitleState["groups"];
    const short = title({ gsel: "g10", mobile: "chat", groups });
    expect(graphemeLength(short)).toBeLessThanOrEqual(MAX_TITLE);
    expect(short.startsWith("子话题 · ")).toBe(true);
    expect(short.endsWith("…")).toBe(true); // 后缀被压过，不再原样 40 字

    const both = title({ gsel: "g11", mobile: "chat", groups });
    expect(graphemeLength(both)).toBe(MAX_TITLE);
    expect(both.split(" · ").every((part) => part.endsWith("…"))).toBe(true);
  });

  it("截断不会切出半个 emoji", () => {
    // 第 21 个字是 emoji，按 UTF-16 截会把代理对切开
    const name = "一二三四五六七八九十一二三四五六七八九十🙂尾巴";
    const assistants = [{ id: "a9", name, unread: 0 }] as unknown as TitleState["assistants"];
    const text = title({ sel: "a9", mobile: "chat", assistants });
    expect(text.endsWith("…")).toBe(true);
    expect(text).toContain("🙂");
    expect(graphemeLength(text)).toBe(MAX_TITLE);
    expect(loneSurrogate.test(text)).toBe(false);
    expect(text).not.toContain("\uFFFD");

    // 由多个码点组成的 emoji（ZWJ 连字）同样当成一个字
    const family = [{ id: "a10", name: "一二三四五六七八九十一二三四五六七八九十👨‍👩‍👧尾巴", unread: 0 }] as unknown as TitleState["assistants"];
    const zwj = title({ sel: "a10", mobile: "chat", assistants: family });
    expect(zwj).toContain("👨‍👩‍👧");
    expect(graphemeLength(zwj)).toBe(MAX_TITLE);
    expect(loneSurrogate.test(zwj)).toBe(false);
  });

  it("空白名字回落到 Hob，不留空标题", () => {
    const assistants = [{ id: "a3", name: "   ", unread: 0 }] as unknown as TitleState["assistants"];
    const groups = [{ id: "g3", name: "  ", unread: 0 }] as unknown as TitleState["groups"];
    const assistantTopics = [{ id: "t3", name: " ", assistantId: "a3", unread: 0 }] as unknown as TitleState["assistantTopics"];
    expect(title({ sel: "a3", mobile: "chat", assistants })).toBe("Hob");
    expect(title({ gsel: "g3", mobile: "chat", groups })).toBe("Hob");
    expect(title({ sel: "a3", tsel: "t3", mobile: "chat", assistants, assistantTopics })).toBe("Hob");
    expect(title({ sel: "a3", newTopic: true, mobile: "chat", assistants })).toBe("新话题");
  });

  it("未读前缀算在总长里", () => {
    const assistants = [{ id: "a2", name: "前端搭子", unread: 12 }] as unknown as TitleState["assistants"];
    const assistantTopics = [{ id: "t2", name: "一个特别特别特别特别长的话题名字写不完", assistantId: "a2", unread: 0 }] as unknown as TitleState["assistantTopics"];
    const text = title({ sel: "a2", tsel: "t2", mobile: "chat", assistants, assistantTopics });
    expect(text.startsWith("(12) ")).toBe(true);
    expect(graphemeLength(text)).toBeLessThanOrEqual(MAX_TITLE);
    expect(text).toContain("…");
    expect(text.endsWith(" · 前端搭子")).toBe(true);
  });

  it("加载中、登录页都是 Hob", () => {
    expect(title({ phase: "loading" })).toBe("Hob");
    expect(title({ phase: "login" })).toBe("Hob");
  });
});
