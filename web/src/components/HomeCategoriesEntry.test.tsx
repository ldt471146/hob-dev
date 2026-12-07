// 节标题上的「＋分类」：助手、群聊两节标题右边各一个，和折叠按钮分开，一个分类都没有的时候也在。
// 点开的是 Categories.tsx 里那个同一个新建分类对话框（空白处右键用的也是它），这里只看渲染位置。
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AssistantSummary, GroupSummary } from "../../../shared/types.ts";

const NOW = "2026-01-02T00:00:00.000Z";
const asst = (id: string): AssistantSummary => ({ id, name: id, duty: "", sprite: "hob", primary: false, pinned: false, hidden: false, notify: false, createdAt: NOW, unread: 0, busy: false });
const group = (id: string): GroupSummary => ({ id, name: id, purpose: "", ownerId: "a", members: ["a"], createdAt: NOW, unread: 0, busy: [] });

const state = vi.hoisted(() => ({}) as Record<string, unknown>);
Object.assign(state, {
  assistants: [asst("a")],
  assistantTopics: [],
  groups: [group("g")],
  groupPrefs: {},
  categories: { assistants: [], groups: [] },
  jobs: {},
  approvals: {},
  delegations: {},
  routines: [],
  query: "",
  tick: 0,
  homeFilter: "all",
  homeOrder: "recent",
  homeFolded: {},
  sel: null,
  gsel: null,
  locale: "zh-CN",
});

vi.mock("../store.ts", () => {
  const noop = () => {};
  return {
    useApp: () => state,
    useAppSelect: (pick: (s: unknown) => unknown) => pick(state),
    shallow: () => false,
    assistantSessionKey: () => "",
    closePanelPages: noop,
    getState: () => state,
    openAssistant: noop,
    openAssistantTopic: noop,
    openGroup: noop,
    openJob: noop,
    openJobs: noop,
    openRoutine: noop,
    select: noop,
    selectGroup: noop,
    setHomeFilter: noop,
    setHomeFolded: noop,
    setHomeOrder: noop,
    createCategory: async () => ({ error: "x" }),
    createGroup: async () => ({ error: "x" }),
    setAssistantCreateOpen: noop,
  };
});
vi.mock("./AssistantMenu.tsx", () => ({ useAssistantMenu: () => ({ handlers: {}, takeHeld: () => false }) }));
vi.mock("./Panel.tsx", () => ({ activityParts: () => [] }));

import { HomeSections } from "./HomeSections.tsx";

describe("节标题上的「＋分类」", () => {
  it("助手、群聊两节标题右边各一个，都在折叠按钮外面", () => {
    const html = renderToStaticMarkup(<HomeSections />);
    const buttons = html.match(/<button type="button" class="more gt-newcat"[^>]*>/g) ?? [];
    expect(buttons).toEqual([
      '<button type="button" class="more gt-newcat" aria-label="新建助手分类" title="新建助手分类">',
      '<button type="button" class="more gt-newcat" aria-label="新建群分类" title="新建群分类">',
    ]);
    // 助手节的标题是折叠按钮，按钮挂在它后面；折叠按钮里没有这个新按钮
    const fold = html.match(/<button class="gt-fold"[\s\S]*?<\/button>/)?.[0] ?? "";
    expect(fold).toContain("<span>助手</span>");
    expect(fold).not.toContain("gt-newcat");
    expect(html).toContain('</button><span class="gt-actions"><button type="button" class="more gt-newcat" aria-label="新建助手分类"');
    // 群聊节没有折叠，标题是普通文字，按钮照样在
    expect(html).toContain('<div class="gt"><span>群聊</span><span class="gt-actions"><button type="button" class="more gt-newcat" aria-label="新建群分类"');
    // 一个分类都没有的时候按钮也在（state.categories 是空的，按钮不按分类有无来藏）
    expect(state.categories).toEqual({ assistants: [], groups: [] });
  });
});
