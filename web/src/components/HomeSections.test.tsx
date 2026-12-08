import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AssistantSummary, JobStatus } from "../../../shared/types.ts";

const state = vi.hoisted(() => ({
  query: "",
  menu: null as null | { id: string; x: number; y: number; sheet?: boolean },
  assistants: [] as AssistantSummary[],
  jobs: {} as Record<string, { assistantId: string; status: JobStatus; endedAt?: string }>,
  approvals: {} as Record<string, { assistantId: string; status: string }>,
  delegations: {} as Record<string, { from: string; to: string; status: string; endedAt?: string }>,
}));
vi.mock("../store.ts", () => ({ useApp: () => state, useAppSelect: (pick: (s: unknown) => unknown) => pick(state), shallow: () => false }));
vi.mock("./AssistantMenu.tsx", () => ({ useAssistantMenu: () => ({ handlers: {}, takeHeld: () => false }) }));
vi.mock("./Panel.tsx", () => ({ activityParts: () => [] }));

import { AssistantRow, Pin } from "./HomeSections.tsx";
import { invalidateContextUsage, rememberContextUsage } from "../context-usage.ts";
import type { ContextUsage } from "../../../shared/context.ts";

const assistant = { id: "a", name: "助手", duty: "测试", sprite: "hob", unread: 1, busy: false } as AssistantSummary;
const render = (a = assistant) => [renderToStaticMarkup(<Pin a={a} />), renderToStaticMarkup(<AssistantRow a={a} />)];

describe("首页头像状态", () => {
  beforeEach(() => {
    state.assistants = [assistant];
    state.jobs = { done: { assistantId: "a", status: "done", endedAt: "2026-01-02" } };
    state.approvals = {};
    state.delegations = {};
  });

  it("最近结束的任务完成且有未读时显示 SVG 对勾", () => {
    for (const html of render()) expect(html).toMatch(/class="av-mark present done" aria-label="已完成，未读"[^>]*><span[^>]*><svg[^>]*><path/);
  });

  it("上次看过之前就结束的任务不挂标记，也没有数字角标", () => {
    state.jobs = { old: { assistantId: "a", status: "stuck", endedAt: "2026-01-02T01:00:00Z" } };
    const [pin] = render({ ...assistant, readAt: "2026-01-02T02:00:00Z" });
    expect(pin).not.toContain("av-mark present");
    expect(pin).not.toContain('class="badge"');
  });

  it("未读清零后不显示完成状态", () => {
    for (const html of render({ ...assistant, unread: 0 })) expect(html).not.toContain("av-mark present done");
  });

  it("忙碌时优先显示 busy", () => {
    const busy = { ...assistant, busy: true };
    state.assistants = [busy];
    const [pin, row] = render(busy);
    for (const html of [pin, row]) {
      expect(html).toContain('class="av-mark present busy"');
      expect(html).not.toContain('class="av-mark present done"');
    }
    expect(pin).not.toContain('class="badge"');
  });

  it("忙碌标记是三个独立的点，供依次跳动的动画使用", () => {
    const busy = { ...assistant, busy: true };
    state.assistants = [busy];
    for (const html of render(busy)) {
      const icon = html.slice(html.indexOf('class="av-mark present busy"'));
      expect(icon.match(/class="av-dot"/g)).toHaveLength(3);
    }
  });

  it("以最近结束任务为准，受阻优先于忙碌", () => {
    state.jobs.failed = { assistantId: "a", status: "failed", endedAt: "2026-01-03" };
    const busy = { ...assistant, busy: true };
    state.assistants = [busy];
    for (const html of render(busy)) expect(html).toContain('class="av-mark present stuck"');
  });

  it("任务提了问在等助手回，不算等你确认，算在办", () => {
    state.jobs.asking = { assistantId: "a", status: "waiting" };
    for (const html of render(assistant)) {
      expect(html).not.toContain('class="av-mark present ask"');
      expect(html).toContain('class="av-mark present busy"');
    }
  });

  it("转交出去的活还在对方那儿跑时，自己的头像不转圈", () => {
    state.jobs = {};
    state.delegations = { dg: { from: "a", to: "b", status: "running" } };
    for (const html of render()) {
      expect(html).not.toContain('class="av-mark present busy"');
      expect(html).not.toContain('class="av-mark present done"');
    }
  });

  it("自己转交的活干完且有未读时显示对勾", () => {
    state.jobs = {};
    state.delegations = { dg: { from: "a", to: "b", status: "done", endedAt: "2026-01-05" } };
    for (const html of render()) expect(html).toContain('class="av-mark present done"');
  });

  it("转交被退回或中断时显示受阻", () => {
    state.jobs = {};
    state.delegations = { dg: { from: "a", to: "b", status: "returned", endedAt: "2026-01-05" } };
    for (const html of render()) expect(html).toContain('class="av-mark present stuck"');
  });

  it("待确认优先于受阻和忙碌", () => {
    state.jobs.failed = { assistantId: "a", status: "stuck", endedAt: "2026-01-03" };
    state.approvals.ask = { assistantId: "a", status: "pending" };
    const busy = { ...assistant, busy: true };
    state.assistants = [busy];
    for (const html of render(busy)) expect(html).toContain('class="av-mark present ask"');
  });
});

describe("长按选中态", () => {
  it("长按弹出底部面板时，这一行和这一格都加 picked（整行高亮）", () => {
    state.assistants = [assistant];
    state.menu = { id: "a", x: 0, y: 0, sheet: true };
    const [pin, row] = render();
    expect(pin).toContain("pin picked");
    expect(row).toContain("home-row picked");
    state.menu = null;
  });

  it("桌面右键的浮层不算选中，行上不加 picked", () => {
    state.assistants = [assistant];
    state.menu = { id: "a", x: 10, y: 10 };
    const [pin, row] = render();
    expect(pin).not.toContain("picked");
    expect(row).not.toContain("picked");
    state.menu = null;
  });

  it("面板开在别的行上时，这一行不亮", () => {
    state.assistants = [assistant];
    state.menu = { id: "other", x: 0, y: 0, sheet: true };
    const [pin, row] = render();
    expect(pin).not.toContain("picked");
    expect(row).not.toContain("picked");
    state.menu = null;
  });
});

describe("首页的上下文占用标记", () => {
  const usage = (percent: number): ContextUsage => ({
    assistantId: "a",
    messages: 12,
    estimatedTokens: 12300,
    estimated: true,
    percent,
    model: { ref: "m", name: "m", contextWindow: 17000 },
    compactionCount: 0,
    lastCompactedAt: null,
    lastCompactedTokens: null,
    busy: false,
    compacting: false,
  });
  const html = () => renderToStaticMarkup(<AssistantRow a={assistant} />);

  beforeEach(() => { invalidateContextUsage(); });

  it("不到 70% 不显示，行里什么都不多", () => {
    rememberContextUsage(usage(69.9));
    expect(html()).not.toContain("ctx-pill");
  });

  it("70% 起是黄色小胶囊，85% 起变红，悬停提示带用量和窗口", () => {
    rememberContextUsage(usage(72));
    const warn = html();
    expect(warn).toContain("ctx-pill warn");
    expect(warn).toContain(">72%<");
    // 和对话详情那张卡一样用 fmtTokens：12300 → 12k（四舍五入到千位，和卡上「已用 12k / 17k」一致）
    expect(warn).toContain("上下文已用 72% · 12k / 17k · 点开可整理");
    rememberContextUsage(usage(88.4));
    const bad = html();
    expect(bad).toContain("ctx-pill bad");
    // 显示四舍五入后的整数，档位按真实占比算
    expect(bad).toContain(">88%<");
  });

  it("不知道模型窗口（percent 为 null）或者还没取到时都不占位置", () => {
    rememberContextUsage({ ...usage(0), percent: null, model: null });
    expect(html()).not.toContain("ctx-pill");
    invalidateContextUsage();
    expect(html()).not.toContain("ctx-pill");
  });

  it("话题的用量不会盖掉主对话那份", () => {
    rememberContextUsage(usage(90));
    rememberContextUsage({ ...usage(20), topicId: "tp-abc" });
    expect(html()).toContain("ctx-pill bad");
  });
});
