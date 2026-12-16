// Cache quota and the explicit, confirmed clear action.
import type { Context } from "hono";
import type { Hono } from "hono";
import { clearManagedCache, readManagedCache } from "./cache-budget.ts";
import { t } from "../../shared/i18n.ts";
import { writeGuard } from "./router-write-guard.ts";
import type { HobRuntime } from "./runtime.ts";

export const CACHE_WRITE_HEADER = "X-Hob-Cache-Request";
export const CACHE_WRITE_HEADER_VALUE = "1";
function guard(c: Context): Response | null {
  return writeGuard(c, {
    header: CACHE_WRITE_HEADER,
    value: CACHE_WRITE_HEADER_VALUE,
    code: "CACHE_FORBIDDEN",
    missingMessage: t("缺少缓存写入标记，请求被拒绝。"),
    originMessage: t("写入来源不对，请求被拒绝。"),
  });
}

export function mountCacheRoutes(app: Hono, runtime: HobRuntime): void {
  app.get("/api/cache", (c) => c.json({ usage: readManagedCache(runtime.home), maxSizeMiB: runtime.settings.settings.general.cacheMaxSizeMiB ?? 512 }));
  app.post("/api/cache/clear", async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    const body = await c.req.json().catch(() => null) as { confirm?: unknown } | null;
    if (body?.confirm !== true) return c.json({ error: t("请确认清空可再生缓存。"), code: "CACHE_CONFIRM_REQUIRED" }, 400);
    return c.json(clearManagedCache(runtime.home));
  });
}
