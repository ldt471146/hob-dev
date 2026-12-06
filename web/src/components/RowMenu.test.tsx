import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  menu: null as null | { id: string; x: number; y: number },
  rowDialog: null as null | { mode: "rename" | "delete"; kind: "assistant" | "group"; id: string },
  assistants: [] as { id: string; name: string; pinned: boolean; primary: boolean; hidden: boolean }[],
  groups: [] as { id: string; name: string; members: string[]; ownerId: string }[],
  groupPrefs: {} as Record<string, { pinned?: boolean }>,
  noop: () => undefined,
}));
vi.mock("../store.ts", () => ({
  useApp: () => state,
  closeAssistantMenu: state.noop,
  openAssistant: state.noop,
  openAssistantMenu: state.noop,
  openAssistantPanel: state.noop,
  openCommunityShare: state.noop,
  openGroup: state.noop,
  openGroupSettings: state.noop,
  openPackExport: state.noop,
  openRowDialog: state.noop,
  patchAssistant: state.noop,
  pinConversation: state.noop,
  select: state.noop,
  selectGroup: state.noop,
  unpinConversation: state.noop,
  archiveAssistant: state.noop,
  archiveGroup: state.noop,
  closeRowDialog: state.noop,
  patchGroup: state.noop,
}));

import { AssistantMenu } from "./AssistantMenu.tsx";
import { deleteRowText } from "./RowMenuDialog.tsx";

const assistant = { id: "a", name: "小助手", pinned: false, primary: false, hidden: false };
const group = { id: "g", name: "家里", members: ["a"], ownerId: "a" };

/** 菜单项的先后：用文案在 HTML 里的位置比，删除按钮认 class="danger"。 */
function order(html: string, labels: string[]) {
  const at = (label: string) => html.indexOf(label);
  for (let i = 1; i < labels.length; i += 1) expect(at(labels[i - 1]!), labels[i - 1]! + " 应在 " + labels[i]! + " 前面").toBeLessThan(at(labels[i]!));
  expect(at(labels[0]!)).toBeGreaterThanOrEqual(0);
}

describe("首页行菜单", () => {
  it("助手行：打开 / 置顶 / 导出助手 / 重命名 / 删除助手，删除红字放最后", () => {
    state.assistants = [assistant];
    state.groups = [];
    state.menu = { id: "a", x: 10, y: 10 };
    const html = renderToStaticMarkup(<AssistantMenu />);
    order(html, ["打开", "放在顶部", "导出助手", "重命名", 'class="danger"']);
    expect(html).toContain('<button class="danger">删除助手</button>');
    // 删除是最后一个按钮：danger 之后再没有别的按钮
    expect(html.slice(html.indexOf('class="danger"'))).not.toContain("<button");
  });

  it("群行：打开 / 置顶 / 导出群 / 重命名 / 删除群", () => {
    state.assistants = [];
    state.groups = [group];
    state.menu = { id: "g", x: 10, y: 10 };
    const html = renderToStaticMarkup(<AssistantMenu />);
    order(html, ["打开", "放在顶部", "导出群", "重命名", 'class="danger"']);
    expect(html).toContain('<button class="danger">删除群</button>');
  });

  it("主助手不能归档：不给删除，重命名还在", () => {
    state.assistants = [{ ...assistant, primary: true }];
    state.groups = [];
    state.menu = { id: "a", x: 10, y: 10 };
    const html = renderToStaticMarkup(<AssistantMenu />);
    expect(html).not.toContain("删除助手");
    expect(html).toContain("重命名");
  });

  it("删除确认写清删的是哪个助手、会怎样", () => {
    const text = deleteRowText("assistant", "小助手");
    expect(text).toContain("删除「小助手」？");
    expect(text).toContain("从列表和所在的群里移除");
    expect(text).toContain("定时任务一并停止");
    expect(text).toContain("对话、技能和规则移进归档");
    expect(text).toContain("不会转交给其他助手");
  });

  it("删除确认写清删的是哪个群、会怎样", () => {
    const text = deleteRowText("group", "家里");
    expect(text).toContain("删除「家里」？");
    expect(text).toContain("话题和时间线移进归档");
    expect(text).toContain("不会转交给其他助手");
  });
});

describe("菜单和弹窗在同一棵树上", () => {
  // 点「删除助手 / 重命名」是关菜单 + 开弹窗一起发生的，菜单 165ms 后才真卸载。
  // 弹窗要是换到另一棵子树里，React 会把它整个卸掉重挂，遮罩和卡片的入场动画从头再播一遍，看着就是闪一下。
  it("AssistantMenu 只有一个 return、弹窗只写一次：收起前后弹窗都在同一个位置", () => {
    const src = readFileSync(new URL("./AssistantMenu.tsx", import.meta.url), "utf8");
    const body = src.slice(src.indexOf("export function AssistantMenu"));
    expect(body.match(/<RowMenuDialog \/>/g) ?? []).toHaveLength(1);
    expect(body.match(/\breturn\b/g) ?? []).toHaveLength(1);
  });
});
