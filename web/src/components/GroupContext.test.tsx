import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../../shared/i18n.ts";
import type { GroupContextMember, GroupContextTimeline } from "../../../shared/context.ts";

vi.mock("../store.ts", () => ({
  useAppSelect: () => [],
  shallow: Object.is,
}));

import { GroupContextList, GroupContextRow } from "./GroupContext.tsx";
import { ApiError } from "../api.ts";
import { messagesNote, usageLine } from "../context-text.ts";
import { GROUP_CONTEXT_FOLD, foldMembers, groupContextError, orderMembers, timelineLine, withUsage } from "../group-context.ts";
import "../i18n/en/index.ts";

const member = (patch: Partial<GroupContextMember> = {}): GroupContextMember => ({
  assistantId: "a-1",
  name: "阿青",
  messages: 12,
  timelineMessages: 3,
  chatMessages: 12,
  estimatedTokens: 12_000,
  percent: 6,
  model: { ref: "m-1", name: "模型", contextWindow: 200_000 },
  compactionCount: 1,
  lastCompactedAt: null,
  busy: false,
  compacting: false,
  ...patch,
});

const timeline: GroupContextTimeline = { messages: 42, updatedAt: null, sharedContext: false };

const row = (patch: Partial<GroupContextMember> = {}, extra: { compacting?: boolean; resetting?: boolean; notice?: { text: string; bad: boolean } } = {}) =>
  renderToStaticMarkup(
    <GroupContextRow
      member={member(patch)}
      compacting={extra.compacting ?? false}
      resetting={extra.resetting ?? false}
      notice={extra.notice}
      onCompact={() => {}}
      onReset={() => {}}
    />,
  );

afterEach(() => { setLocale("zh-CN"); });

describe("群上下文：每个成员一行", () => {
  it("用量条下面写已用多少和消息条数，两个按钮都在", () => {
    const html = row();
    expect(html).toContain("阿青");
    expect(html).toContain("已用 12k / 200k（6%）");
    expect(html).toContain("12 条消息 · 压缩过 1 次");
    expect(html).toContain("整理");
    expect(html).toContain("清空");
    expect(html).toContain('role="progressbar"');
    expect(html).toContain("width:6%");
  });

  it("70% 起黄色、85% 起红色，复用首页那个档位", () => {
    expect(row({ percent: 69 })).toContain('class="ctx-meter"');
    expect(row({ percent: 70 })).toContain('class="ctx-meter warn"');
    expect(row({ percent: 85 })).toContain('class="ctx-meter bad"');
  });

  it("还没说过话的成员也有一行，不显示已用多少", () => {
    const html = row({ messages: 0, chatMessages: 0, timelineMessages: 0, estimatedTokens: 0, percent: 0, compactionCount: 0 });
    expect(html).toContain("还没说过话");
    expect(html).not.toContain("已用");
    expect(html).toContain("整理");
  });

  it("只在本群交过任务、没有对话记录的成员，写清发言条数而不是「还没说过话」", () => {
    const html = row({ messages: 0, chatMessages: 0, timelineMessages: 40, estimatedTokens: 0, percent: 0, compactionCount: 0 });
    expect(html).toContain("在本群发言 40 条（含任务结果），没有对话记录");
    expect(html).not.toContain("还没说过话");
    expect(html).not.toContain("已用");
  });

  it("整理中按钮禁用并写「正在整理…」", () => {
    const html = row({}, { compacting: true });
    expect(html).toContain("正在整理…");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*正在整理…/);
    expect(html).toContain("清空");
  });

  it("整理失败的原因写在这一行下面", () => {
    const html = row({}, { notice: { text: "对话太短，不用整理", bad: true } });
    expect(html).toContain("对话太短，不用整理");
    expect(html).toContain('role="alert"');
  });

  it("英文界面不出现中文", () => {
    setLocale("en");
    const html = row({ name: "Ada", messages: 0, chatMessages: 0, timelineMessages: 0, estimatedTokens: 0, percent: 0, compactionCount: 0 });
    expect(html).toContain("No messages yet");
    expect(html).toContain("Compact");
    expect(html).toContain("Clear");
    expect(html).not.toMatch(/[\u3400-\u9fff]/);
  });
});

describe("群上下文：成员多时折叠", () => {
  const many = Array.from({ length: GROUP_CONTEXT_FOLD + 2 }, (_, index) => member({ assistantId: `a-${index}`, name: `成员${index}` }));

  it("默认只给前 5 个，其余折成「还有 N 个」", () => {
    const html = renderToStaticMarkup(
      <GroupContextList members={many} assistants={[]} timeline={timeline} compacting="" resetting="" notice={null} onCompact={() => {}} onReset={() => {}} />,
    );
    expect(html).toContain("成员0");
    expect(html).toContain(`成员${GROUP_CONTEXT_FOLD - 1}`);
    expect(html).not.toContain(`成员${GROUP_CONTEXT_FOLD}`);
    expect(html).toContain("还有 2 个");
  });

  it("5 个以内不折叠", () => {
    const html = renderToStaticMarkup(
      <GroupContextList members={many.slice(0, GROUP_CONTEXT_FOLD)} assistants={[]} timeline={timeline} compacting="" resetting="" notice={null} onCompact={() => {}} onReset={() => {}} />,
    );
    expect(html).not.toContain("还有");
    expect(html).not.toContain("收起");
  });

  it("时间线只在最后一行写条数，不画成用量条", () => {
    const html = renderToStaticMarkup(
      <GroupContextList members={many} assistants={[]} timeline={timeline} compacting="" resetting="" notice={null} onCompact={() => {}} onReset={() => {}} />,
    );
    expect(html).toContain("群时间线 42 条消息 · 它只是显示用的，不占模型上下文");
    // 时间线那行不是 progressbar：页面上的 progressbar 只属于成员
    expect(html.match(/role="progressbar"/g)).toHaveLength(GROUP_CONTEXT_FOLD);
  });

  it("折叠和顺序：群主排第一，其余保持群里的顺序", () => {
    const list = [member({ assistantId: "a" }), member({ assistantId: "b" }), member({ assistantId: "c" })];
    expect(orderMembers(list, "c").map((item) => item.assistantId)).toEqual(["c", "a", "b"]);
    expect(orderMembers(list).map((item) => item.assistantId)).toEqual(["a", "b", "c"]);
    expect(foldMembers(list, false)).toEqual({ shown: list, hidden: 0 });
    expect(foldMembers(Array.from({ length: 8 }, (_, index) => index), false)).toEqual({ shown: [0, 1, 2, 3, 4], hidden: 3 });
    expect(foldMembers(Array.from({ length: 8 }, (_, index) => index), true).hidden).toBe(0);
  });
});

describe("群上下文：文字和错误", () => {
  it("用量那行的说法和单聊那张卡一致", () => {
    expect(usageLine(member())).toBe("已用 12k / 200k（6%）");
    expect(usageLine(member({ model: null, percent: null }))).toBe("已用 12k（模型窗口未知）");
    expect(messagesNote({ messages: 3, compactionCount: 0 })).toBe("3 条消息");
    expect(messagesNote({ messages: 3, compactionCount: 2 })).toBe("3 条消息 · 压缩过 2 次");
    expect(timelineLine(timeline)).toBe("群时间线 42 条消息 · 它只是显示用的，不占模型上下文");
  });

  it("409 说清是正在回复还是正在整理，太短就直说", () => {
    expect(groupContextError(new ApiError(409, "助手正在回复，等这一轮结束再整理。", "CONTEXT_BUSY"), "compact")).toBe("助手正在回复，等这一轮结束再整理。");
    expect(groupContextError(new ApiError(409, "助手正在回复，等这一轮结束再清空。", "CONTEXT_BUSY"), "reset")).toBe("助手正在回复，等这一轮结束再清空。");
    expect(groupContextError(new ApiError(409, "正在整理上下文，请稍等。", "CONTEXT_COMPACTING"), "compact")).toBe("正在整理上下文，请稍等。");
    expect(groupContextError(new ApiError(400, "这段对话还很短，没有可以整理的内容。", "CONTEXT_NOTHING_TO_COMPACT"), "compact")).toBe("对话太短，不用整理");
    expect(groupContextError(new ApiError(400, "这个助手不在群里。", "CONTEXT_NOT_MEMBER"), "compact")).toBe("这个助手已经不在群里了，刷新后再试。");
    expect(groupContextError(new ApiError(404, "群不存在", "CONTEXT_GROUP_NOT_FOUND"), "reset")).toBe("群不存在了，刷新后再试。");
    expect(groupContextError(new Error("网络断了"), "compact")).toBe("网络断了");
  });

  it("整理完只换那一行的数字", () => {
    const before = [member({ assistantId: "a" }), member({ assistantId: "b", messages: 5, estimatedTokens: 900, percent: 0.5 })];
    const after = withUsage(before[1], {
      assistantId: "b", groupId: "g-1", messages: 1, estimatedTokens: 200, estimated: true, percent: 0.1,
      model: { ref: "m-1", name: "模型", contextWindow: 200_000 }, compactionCount: 3, lastCompactedAt: null,
      lastCompactedTokens: null, busy: false, compacting: false,
    });
    expect(after).toMatchObject({ assistantId: "b", name: "阿青", messages: 1, estimatedTokens: 200, percent: 0.1, compactionCount: 3 });
    expect(before[0].messages).toBe(12);
  });
});
