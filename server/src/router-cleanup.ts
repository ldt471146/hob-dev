// 数据目录清理的 HTTP 接口：看策略 / 改策略 / 跑一次（dry-run 或真删）。
// 写操作沿用 Cookie + 自定义请求头 + 同源校验，和分享包、社区市场同一套守卫。
import type { Hono } from "hono";
import type { Context } from "hono";
import { normalizeCleanupPolicy, type CleanupPolicy } from "../../shared/cleanup.ts";
import { t } from "../../shared/i18n.ts";
import { readCleanupState, runCleanup, writeCleanupPolicy } from "./cleanup.ts";
import { writeGuard } from "./router-write-guard.ts";
import type { HobRuntime } from "./runtime.ts";

export const CLEANUP_WRITE_HEADER = "X-Hob-Cleanup-Request";
export const CLEANUP_WRITE_HEADER_VALUE = "1";

function guard(c: Context): Response | null {
  return writeGuard(c, {
    header: CLEANUP_WRITE_HEADER,
    value: CLEANUP_WRITE_HEADER_VALUE,
    code: "CLEANUP_FORBIDDEN",
    missingMessage: t("缺少清理写入标记，请求被拒绝。"),
    originMessage: t("写入来源不对，请求被拒绝。"),
  });
}

export function mountCleanupRoutes(app: Hono, runtime: HobRuntime): void {
  const home = runtime.home;

  app.get("/api/cleanup", (c) => c.json(readCleanupState(home)));

  app.patch("/api/cleanup", async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: t("策略无效。"), code: "CLEANUP_BAD_REQUEST" }, 400);
    }
    const current = readCleanupState(home);
    const next: CleanupPolicy = normalizeCleanupPolicy({ ...current.policy, ...body });
    return c.json(writeCleanupPolicy(home, next, current.lastRun));
  });

  // dryRun 默认 true：不显式写 false 就只报告不删。
  app.post("/api/cleanup/run", async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as { dryRun?: unknown } | null;
    const dryRun = body?.dryRun !== false;
    const state = readCleanupState(home);
    const report = runCleanup(home, state.policy, { dryRun });
    if (!dryRun) {
      writeCleanupPolicy(home, state.policy, { at: report.finishedAt, freedBytes: report.freedBytes, deleted: report.targets.length });
    }
    return c.json(report);
  });
}
