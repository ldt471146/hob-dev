import type { ItemUsage } from "./types.ts";

/** 总输入 token：未命中（input）+ 命中（cacheRead）+ 缓存写（cacheWrite）。 */
export function usageInputTotal(usage: Pick<ItemUsage, "input" | "cacheRead" | "cacheWrite">): number {
  return usage.input + usage.cacheRead + usage.cacheWrite;
}

/** 缓存命中率（0–100 的整数百分比）；没有输入 token 时返回 null。算法和「设置 → 消耗」一致。 */
export function cacheHitPercent(usage: Pick<ItemUsage, "input" | "cacheRead" | "cacheWrite">): number | null {
  const total = usageInputTotal(usage);
  if (total <= 0) return null;
  return Math.round((usage.cacheRead / total) * 100);
}
