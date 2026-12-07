import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContextUsage } from "../../shared/context.ts";

const state = vi.hoisted(() => ({
  calls: [] as string[],
  release: [] as (() => void)[],
  fail: new Set<string>(),
}));

function usageOf(id: string): ContextUsage {
  return {
    assistantId: id,
    messages: 1,
    estimatedTokens: 100,
    estimated: true,
    percent: 10,
    model: null,
    compactionCount: 0,
    lastCompactedAt: null,
    lastCompactedTokens: null,
    busy: false,
    compacting: false,
  };
}

// 接口按助手一个个取（没有批量）：这里拿一个手动放行的假接口数清楚发了几个、几个在路上
vi.mock("./api.ts", () => ({
  contextApi: {
    usage: (id: string) => new Promise<ContextUsage>((resolve, reject) => {
      state.calls.push(id);
      state.release.push(() => {
        if (state.fail.has(id)) reject(new Error("boom"));
        else resolve(usageOf(id));
      });
    }),
  },
}));

import { CONTEXT_USAGE_CONCURRENCY, CONTEXT_USAGE_TTL_MS, contextLevel, contextUsageFresh, invalidateContextUsage, loadContextUsage, peekContextUsage } from "./context-usage.ts";

/** 放行一个请求，等它的后续微任务跑完。 */
async function releaseOne(): Promise<void> {
  const next = state.release.shift();
  next?.();
  await Promise.resolve();
  await Promise.resolve();
}

async function releaseAll(): Promise<void> {
  while (state.release.length) await releaseOne();
}

describe("首页上下文用量的取数", () => {
  beforeEach(() => {
    invalidateContextUsage();
    state.calls.length = 0;
    state.release.length = 0;
    state.fail.clear();
    vi.useRealTimers();
  });

  it("70% 起提醒，85% 起告警，不知道窗口不提醒", () => {
    expect(contextLevel(null)).toBe("");
    expect(contextLevel(69.9)).toBe("");
    expect(contextLevel(70)).toBe("warn");
    expect(contextLevel(84.9)).toBe("warn");
    expect(contextLevel(85)).toBe("bad");
  });

  it(`一次最多 ${CONTEXT_USAGE_CONCURRENCY} 个请求在路上，取完一个再发下一个`, async () => {
    const task = loadContextUsage(["a", "b", "c"]);
    expect(state.calls).toEqual(["a", "b"]);
    await releaseOne();
    expect(state.calls).toEqual(["a", "b", "c"]);
    await releaseAll();
    await task;
    expect(state.calls).toEqual(["a", "b", "c"]);
    expect(peekContextUsage("c")?.percent).toBe(10);
  });

  it(`取过的不重复取（${CONTEXT_USAGE_TTL_MS / 1000} 秒内）`, async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T00:00:00Z"));
    const first = loadContextUsage(["a"]);
    await releaseAll();
    await first;
    expect(state.calls).toEqual(["a"]);
    // 切页回来、重进首页：还在 60 秒里，直接用缓存
    await loadContextUsage(["a"]);
    expect(state.calls).toEqual(["a"]);
    expect(contextUsageFresh("a")).toBe(true);
    // 过了 60 秒才重新取
    vi.setSystemTime(new Date(Date.now() + CONTEXT_USAGE_TTL_MS + 1000));
    expect(contextUsageFresh("a")).toBe(false);
    const again = loadContextUsage(["a"]);
    await releaseAll();
    await again;
    expect(state.calls).toEqual(["a", "a"]);
  });

  it("同一个助手同时只要一份：在路上的不重复发", async () => {
    const first = loadContextUsage(["a"]);
    const second = loadContextUsage(["a"]);
    expect(state.calls).toEqual(["a"]);
    await releaseAll();
    await Promise.all([first, second]);
    expect(state.calls).toEqual(["a"]);
  });

  it("某个助手取失败就不显示它，其它助手照常", async () => {
    state.fail.add("bad");
    const task = loadContextUsage(["bad", "ok"]);
    await releaseAll();
    await expect(task).resolves.toBeUndefined();
    expect(peekContextUsage("bad")).toBeUndefined();
    expect(peekContextUsage("ok")?.percent).toBe(10);
    // 失败的不进缓存：下次还会再取
    const retry = loadContextUsage(["bad"]);
    expect(state.calls).toEqual(["bad", "ok", "bad"]);
    await releaseAll();
    await retry;
  });
});
