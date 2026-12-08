import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  menu: null as null | { id: string; x: number; y: number; sheet?: boolean },
  rowDialog: null as null | { mode: "rename" | "delete"; kind: "assistant" | "group"; id: string },
  assistants: [] as { id: string; name: string; duty?: string; pinned: boolean; primary: boolean; hidden: boolean; category?: string | null }[],
  groups: [] as { id: string; name: string; members: string[]; ownerId: string; category?: string | null }[],
  groupPrefs: {} as Record<string, { pinned?: boolean }>,
  categories: { assistants: [], groups: [] },
  noop: () => undefined,
}));
vi.mock("../store.ts", () => ({
  useApp: () => state,
  closeAssistantMenu: state.noop,
  openAssistant: state.noop,
  openAssistantMenu: state.noop,
  openAssistantSheet: state.noop,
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
  createCategory: state.noop,
  moveToCategory: state.noop,
}));

import { AssistantMenu } from "./AssistantMenu.tsx";
import { RowActionSheet, type RowAction } from "./RowActionSheet.tsx";
import { rowPicked } from "./row-picked.ts";

const assistant = { id: "a", name: "小助手", duty: "整理资料", pinned: false, primary: false, hidden: false };
const group = { id: "g", name: "家里", members: ["a"], ownerId: "a" };

const actions: RowAction[] = [
  { key: "open", label: "打开", run: () => undefined },
  { key: "category", label: "移动到分类", chevron: true, run: () => undefined },
  { key: "rename", label: "重命名", run: () => undefined },
  { key: "delete", label: "删除助手", danger: true, detail: "从列表移除", run: () => undefined },
];

function order(html: string, labels: string[]) {
  const at = (label: string) => html.indexOf(label);
  for (let i = 1; i < labels.length; i += 1) expect(at(labels[i - 1]!), labels[i - 1]! + " 应在 " + labels[i]! + " 前面").toBeLessThan(at(labels[i]!));
  expect(at(labels[0]!)).toBeGreaterThanOrEqual(0);
}

describe("长按后的底部操作面板", () => {
  it("按给的顺序列出动作，危险项在最后且是红字，最下面是「取消」", () => {
    const html = renderToStaticMarkup(<RowActionSheet title="小助手" subtitle="整理资料" actions={actions} onClose={() => undefined} />);
    order(html, ["打开", "移动到分类", "重命名", "删除助手", "取消"]);
    expect(html).toContain('class="rsheet-row danger"');
    expect(html).toContain('class="rsheet-cancel"');
    // 有说明的动作把说明放在主标题下面
    expect(html).toContain("从列表移除");
    // 二级菜单入口带箭头
    expect(html).toContain('rsheet-chev');
  });

  it("面板带遮罩、抓手和标题，遮罩用来点一下关掉", () => {
    const html = renderToStaticMarkup(<RowActionSheet title="家里" actions={actions} onClose={() => undefined} />);
    expect(html).toContain('class="rsheet-scrim"');
    expect(html).toContain('class="rsheet-grab-bar"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-label="家里"');
  });

  it("「移动到分类」的二级内容有返回行和分类项（带数量、当前分类打勾）", () => {
    const html = renderToStaticMarkup(
      <RowActionSheet
        title="小助手"
        back={{ label: "移动到分类", onBack: () => undefined }}
        actions={[
          { key: "cat:1", label: "工作", count: 3, checked: true, run: () => undefined },
          { key: "out", label: "移出分类", disabled: true, run: () => undefined },
        ]}
        onClose={() => undefined}
      />,
    );
    expect(html).toContain('class="rsheet-row back"');
    expect(html).toContain('class="rsheet-count">3<');
    expect(html).toContain('rsheet-check');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>[\s\S]*移出分类/);
  });

  it("收起动画结束后仍然挂到卸载为止（leaving 时还渲染）", () => {
    const html = renderToStaticMarkup(<RowActionSheet leaving title="小助手" actions={actions} onClose={() => undefined} />);
    expect(html).toContain('class="rsheet leaving"');
    expect(html).toContain('class="rsheet-scrim leaving"');
  });
});

describe("手机长按走面板、桌面右键走浮层", () => {
  it("menu.sheet 为真时弹底部面板，不再是按坐标的浮层", () => {
    state.assistants = [];
    state.groups = [group];
    state.menu = { id: "g", x: 0, y: 0, sheet: true };
    const html = renderToStaticMarkup(<AssistantMenu />);
    expect(html).toContain('class="rsheet');
    expect(html).not.toContain('class="amenu');
    // 群的动作按群的说法叫：群设置 / 改群名 / 解散群；解散这一行先说清后果
    order(html, ["打开", "移动到分类", "群设置", "改群名", "解散群", "取消"]);
    expect(html).toContain("从列表移除，话题和时间线移进归档");
  });

  it("没有 sheet 还是原来的右键浮层，群照旧写「编辑群 / 重命名 / 解散群」", () => {
    state.assistants = [];
    state.groups = [group];
    state.menu = { id: "g", x: 10, y: 10 };
    const html = renderToStaticMarkup(<AssistantMenu />);
    expect(html).toContain('class="amenu"');
    expect(html).not.toContain('class="rsheet');
    order(html, ["打开", "移动到分类", "编辑群", "重命名", "解散群"]);
  });

  it("助手行：面板里也是同一份动作，主助手不给删除", () => {
    state.assistants = [{ ...assistant, primary: true }];
    state.groups = [];
    state.menu = { id: "a", x: 0, y: 0, sheet: true };
    const html = renderToStaticMarkup(<AssistantMenu />);
    expect(html).toContain("助手设置");
    expect(html).not.toContain("删除助手");
  });
});

describe("选中态只认手机长按", () => {
  it("面板开着的那一行才算选中，浮层不算", () => {
    expect(rowPicked({ id: "a", x: 0, y: 0, sheet: true }, "a")).toBe(true);
    expect(rowPicked({ id: "a", x: 0, y: 0, sheet: true }, "b")).toBe(false);
    expect(rowPicked({ id: "a", x: 10, y: 10 }, "a")).toBe(false);
    expect(rowPicked(null, "a")).toBe(false);
  });
});
