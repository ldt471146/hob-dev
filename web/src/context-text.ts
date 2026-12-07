// 上下文用量的文字：单聊那张卡（ContextUsage.tsx）和群里的成员列表（GroupContext.tsx）共用同一套说法，
// 免得同一个数字在两处写成两种样子。
import { t } from "../../shared/i18n.ts";
import { contextLevel } from "./context-usage.ts";
import { fmtTokens, fmtWhen } from "./util.ts";

/** 写这几行字要用的字段：ContextUsage 和 GroupContextMember 都有。 */
export interface UsageText {
  messages: number;
  estimatedTokens: number;
  /** 占模型窗口的百分比；不知道窗口时是 null */
  percent: number | null;
  /** 当前对话模型；只要窗口大小，不知道就是 null */
  model: { contextWindow: number | null } | null;
  compactionCount: number;
  lastCompactedAt: string | null;
}

/** 用量条的档位：70% 起提醒，85% 起告警（阈值在 ./context-usage.ts，首页那个小标记用的是同一份）。 */
export function usageLevel(percent: number | null): "" | " warn" | " bad" {
  const level = contextLevel(percent);
  return level ? ` ${level}` : "";
}

/** 一行用量：「已用 12k / 200k（6%）」；不知道模型窗口时只说已用多少。 */
export function usageLine(usage: UsageText): string {
  const used = fmtTokens(usage.estimatedTokens);
  const window = usage.model?.contextWindow ?? null;
  if (!window || usage.percent === null) return t("已用 {used}（模型窗口未知）", { used });
  return t("已用 {used} / {window}（{percent}%）", { used, window: fmtTokens(window), percent: usage.percent });
}

/** 小字：多少条消息，压缩过的再加上次数（群里的成员行用它）。 */
export function messagesNote(usage: Pick<UsageText, "messages" | "compactionCount">): string {
  const parts = [t("{n} 条消息", { n: usage.messages })];
  if (usage.compactionCount > 0) parts.push(t("压缩过 {n} 次", { n: usage.compactionCount }));
  return parts.join(" · ");
}

/** 小字：消息条数、压缩过几次、最近一次压缩什么时候（单聊那张卡用它）。 */
export function usageNote(usage: UsageText): string {
  const parts = [messagesNote(usage)];
  if (usage.compactionCount > 0 && usage.lastCompactedAt) parts.push(t("上次压缩 {when}", { when: fmtWhen(usage.lastCompactedAt) }));
  return parts.join(" · ");
}
