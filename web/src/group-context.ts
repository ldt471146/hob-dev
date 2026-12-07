// 群会话的上下文卡（GroupContext.tsx）用到的纯逻辑：成员顺序、折叠、时间线那行字、错误码换成看得懂的话。
// 每个成员各有一份自己的上下文（GET /api/groups/:id/context 的 members），群时间线只用于显示，不占任何模型的上下文。
import { t } from "../../shared/i18n.ts";
import type { ContextUsage, GroupContextMember, GroupContextTimeline } from "../../shared/context.ts";
import { ApiError } from "./api.ts";

/** 成员多的时候默认只展开这么多个，其余折成「还有 N 个」。 */
export const GROUP_CONTEXT_FOLD = 5;

/** 群主排第一（和群信息里的成员列表一致），其余保持群里的成员顺序。 */
export function orderMembers<T extends { assistantId: string }>(members: readonly T[], ownerId?: string): T[] {
  if (!ownerId) return [...members];
  const isOwner = (member: T) => (member.assistantId === ownerId ? 0 : 1);
  return [...members].sort((a, b) => isOwner(a) - isOwner(b));
}

/** 折叠：没展开时只给前 GROUP_CONTEXT_FOLD 个，并告诉还有几个；展开了就全给。 */
export function foldMembers<T>(members: readonly T[], expanded: boolean): { shown: T[]; hidden: number } {
  if (expanded || members.length <= GROUP_CONTEXT_FOLD) return { shown: [...members], hidden: 0 };
  return { shown: members.slice(0, GROUP_CONTEXT_FOLD), hidden: members.length - GROUP_CONTEXT_FOLD };
}

/** 群时间线那行小字：只说条数，不画用量条（它不是谁的上下文，画成条会被当成占用）。 */
export function timelineLine(timeline: GroupContextTimeline): string {
  return t("群时间线 {n} 条消息 · 它只是显示用的，不占模型上下文", { n: timeline.messages });
}

/** 成员一条消息都没有时那行的说法。 */
export function emptyMemberNote(): string {
  return t("还没说过话");
}

/**
 * 整理 / 清空失败时说的话：409 说清是「正在回复」还是「正在整理」，
 * 没有可整理的内容也直说；别的错误照服务端的话显示。
 */
export function groupContextError(error: unknown, action: "compact" | "reset"): string {
  const code = error instanceof ApiError ? error.code : undefined;
  if (code === "CONTEXT_BUSY") return action === "compact" ? t("助手正在回复，等这一轮结束再整理。") : t("助手正在回复，等这一轮结束再清空。");
  if (code === "CONTEXT_COMPACTING") return t("正在整理上下文，请稍等。");
  if (code === "CONTEXT_NOTHING_TO_COMPACT") return t("对话太短，不用整理");
  if (code === "CONTEXT_NOT_MEMBER") return t("这个助手已经不在群里了，刷新后再试。");
  if (code === "CONTEXT_GROUP_NOT_FOUND") return t("群不存在了，刷新后再试。");
  return error instanceof Error ? error.message : String(error);
}

/** 整理完 / 清空完那一行的用量换成接口返回的最新数字（列表里只有这一行变）。 */
export function withUsage(member: GroupContextMember, usage: ContextUsage): GroupContextMember {
  return {
    ...member,
    messages: usage.messages,
    estimatedTokens: usage.estimatedTokens,
    percent: usage.percent,
    model: usage.model,
    compactionCount: usage.compactionCount,
    lastCompactedAt: usage.lastCompactedAt,
    busy: usage.busy,
    compacting: usage.compacting,
  };
}
