// 通知（Web Push）的 HTTP 接口：开关与订阅状态 / 订阅 / 退订 / 发一条测试。
// VAPID 密钥和订阅设备在 HOB_HOME/system/push.json（0600，私钥不回给页面）。
// 写操作沿用 Cookie + 自定义请求头 + 同源校验，和分享包、社区市场、清理同一套守卫。
import type { Hono } from "hono";
import type { Context } from "hono";
import { t } from "../../shared/i18n.ts";
import type { PushEvents, PushSubscriptionJson } from "../../shared/types.ts";
import { PUSH_WRITE_HEADER, PUSH_WRITE_HEADER_VALUE } from "./push.ts";
import { writeGuard, sameOriginGuard } from "./router-write-guard.ts";
import type { HobRuntime } from "./runtime.ts";

export { PUSH_WRITE_HEADER, PUSH_WRITE_HEADER_VALUE };

/**
 * 写守卫。新接口（/api/push/unsubscribe、/api/push/config）强制带标记头；
 * 旧接口（/api/push/subscribe、/api/push/test）不强制，是因为现在设置页还没带这个头，
 * 强制会让正在用的订阅按钮直接 403 —— 同源校验对所有写操作都生效。
 */
function guard(c: Context, requireMarker: boolean): Response | null {
  if (!requireMarker) {
    // 没带标记的旧客户端（现设置页）：只做同源校验
    return sameOriginGuard(c, "PUSH_FORBIDDEN", t("写入来源不对，请求被拒绝。"));
  }
  return writeGuard(c, {
    header: PUSH_WRITE_HEADER,
    value: PUSH_WRITE_HEADER_VALUE,
    code: "PUSH_FORBIDDEN",
    missingMessage: t("缺少推送写入标记，请求被拒绝。"),
    originMessage: t("写入来源不对，请求被拒绝。"),
  });
}

/** 订阅时记下设备名和 UA：ua 优先用请求体里报的，没有就用这个请求的 User-Agent。 */
function userAgent(c: Context, given: unknown): string {
  const ua = typeof given === "string" && given.trim() ? given : (c.req.header("user-agent") ?? "");
  return ua.trim().slice(0, 200);
}

export function mountPushRoutes(app: Hono, runtime: HobRuntime): void {
  // 设置 → 通知：开关 + VAPID 公钥 + 已订阅设备（endpoint 只回 host）
  app.get("/api/push/status", (c) => c.json(runtime.push.status()));

  // 旧接口（现设置页在用）：publicKey + 设备列表（带完整 endpoint，界面按它退订）
  app.get("/api/push", (c) => c.json(runtime.push.view()));

  // 订阅：body { subscription, ua?, label? }；同一台重新订阅只更新一条
  app.post("/api/push/subscribe", async (c) => {
    const denied = guard(c, false);
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as { subscription?: PushSubscriptionJson; label?: unknown; ua?: unknown };
    try {
      const device = runtime.push.subscribe(
        body.subscription as PushSubscriptionJson,
        typeof body.label === "string" ? body.label : "",
        userAgent(c, body.ua),
      );
      return c.json({ device, push: runtime.push.view(), status: runtime.push.status() });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  // 退订：body { id } 或 { endpoint }（旧客户端发 endpoint）
  app.post("/api/push/unsubscribe", async (c) => {
    const denied = guard(c, true);
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as { id?: unknown; endpoint?: unknown };
    const id = typeof body.id === "string" && body.id ? body.id : undefined;
    const endpoint = typeof body.endpoint === "string" && body.endpoint ? body.endpoint : undefined;
    if (!id && !endpoint) return c.json({ error: t("缺 id 或 endpoint"), code: "PUSH_BAD_REQUEST" }, 400);
    const removed = id ? runtime.push.unsubscribeById(id) : runtime.push.unsubscribe(endpoint!);
    if (!removed) return c.json({ error: t("这台设备尚未订阅推送"), code: "PUSH_NOT_SUBSCRIBED" }, 404);
    return c.json(runtime.push.status());
  });

  // 旧退订接口（现设置页在用）
  app.delete("/api/push/subscribe", async (c) => {
    const denied = guard(c, false);
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as { endpoint?: unknown; id?: unknown };
    const id = typeof body.id === "string" && body.id ? body.id : undefined;
    const endpoint = typeof body.endpoint === "string" && body.endpoint ? body.endpoint : undefined;
    if (!id && !endpoint) return c.json({ error: t("缺 endpoint"), code: "PUSH_BAD_REQUEST" }, 400);
    if (id) runtime.push.unsubscribeById(id);
    else runtime.push.unsubscribe(endpoint!);
    return c.json(runtime.push.view());
  });

  // 开关：body { enabled?, events? }（events 只认 jobDone / jobFailed / jobWaiting / approval / routine）
  app.patch("/api/push/config", async (c) => {
    const denied = guard(c, true);
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as { enabled?: unknown; events?: unknown };
    const events = body.events && typeof body.events === "object" && !Array.isArray(body.events) ? (body.events as Partial<PushEvents>) : undefined;
    return c.json(
      runtime.push.configure({
        ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
        ...(events ? { events } : {}),
      }),
    );
  });

  // 发一条测试：body { endpoint? } 或 { id? }，都不给就发给所有设备
  app.post("/api/push/test", async (c) => {
    const denied = guard(c, false);
    if (denied) return denied;
    const body = (await c.req.json().catch(() => ({}))) as { endpoint?: unknown; id?: unknown };
    const id = typeof body.id === "string" && body.id ? body.id : undefined;
    let endpoint = typeof body.endpoint === "string" && body.endpoint ? body.endpoint : undefined;
    if (!endpoint && id) {
      // 界面只有 id：按 id 找到那台设备的 endpoint 再发
      endpoint = runtime.push.endpointOf(id);
      if (!endpoint) return c.json({ error: t("这台设备尚未订阅推送"), code: "PUSH_NOT_SUBSCRIBED" }, 404);
    }
    const result = await runtime.push.test(endpoint);
    if (endpoint && result.skipped === "no-devices") return c.json({ error: t("这台设备尚未订阅推送"), code: "PUSH_NOT_SUBSCRIBED" }, 404);
    if (!result.sent && result.error) return c.json({ error: t("发送失败：{error}", { error: result.error }) }, 502);
    return c.json(result);
  });
}
