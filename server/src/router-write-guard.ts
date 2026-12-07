// 写操作准入：Cookie 之外再要一个自定义请求头（跨站表单发不出来），有 Origin 就比对完整同源。
// 分享包和社区市场共用这一套，只是错误码和文案不同。
import type { Context } from "hono";

export interface WriteGuardOptions {
  /** 自定义请求头名。 */
  header: string;
  /** 请求头要等于的值。 */
  value: string;
  /** 被拒时返回的稳定错误码。 */
  code: string;
  missingMessage: string;
  originMessage: string;
}

export function writeGuard(c: Context, options: WriteGuardOptions): Response | null {
  const reject = (message: string): Response => c.json({ error: message, code: options.code }, 403, { "cache-control": "no-store" });
  if (c.req.header(options.header) !== options.value) return reject(options.missingMessage);
  return sameOriginGuard(c, options.code, options.originMessage);
}

/** 只要同源校验（给还在用、又不方便立刻加标记头的旧接口用）。 */
export function sameOriginGuard(c: Context, code: string, message: string): Response | null {
  const reject = (): Response => c.json({ error: message, code }, 403, { "cache-control": "no-store" });
  const origin = c.req.header("origin");
  if (origin) {
    const forwarded = (c.req.header("x-forwarded-host") ?? "").split(",")[0]?.trim();
    const hosts = [c.req.header("host"), forwarded].filter((value): value is string => Boolean(value));
    let originHost = "";
    try { originHost = new URL(origin).host; } catch { originHost = ""; }
    if (!originHost || !hosts.includes(originHost)) return reject();
    return null;
  }
  const site = c.req.header("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return reject();
  return null;
}
