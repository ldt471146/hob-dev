import { t } from "../../shared/i18n.ts";
import type { ItemUsage } from "../../shared/types.ts";
import { cacheHitPercent } from "../../shared/usage.ts";
import { fmtTokens } from "./util.ts";

/** 回复下方那一行摘要：缓存命中 12k · 未命中 1.2k · 命中 91% · 输出 456 */
export function usageSummary(usage: ItemUsage): string {
  const percent = cacheHitPercent(usage);
  return [
    t("缓存命中 {n}", { n: fmtTokens(usage.cacheRead) }),
    t("未命中 {n}", { n: fmtTokens(usage.input) }),
    ...(percent === null ? [] : [t("命中 {percent}", { percent: `${percent}%` })]),
    t("输出 {n}", { n: fmtTokens(usage.output) }),
  ].join(" · ");
}

/** 点开后的明细：输入（命中 / 未命中）、缓存写、输出、估算费用（没有单价写未定价）。 */
export function usageDetails(usage: ItemUsage): string[] {
  return [
    t("输入（命中）{n}", { n: fmtTokens(usage.cacheRead) }),
    t("输入（未命中）{n}", { n: fmtTokens(usage.input) }),
    t("缓存写 {n}", { n: fmtTokens(usage.cacheWrite) }),
    t("输出 {n}", { n: fmtTokens(usage.output) }),
    usage.cost === undefined ? t("未定价") : t("估算费用 {cost}", { cost: `$${usage.cost.toFixed(4)}` }),
  ];
}
