// 连接配对：已登录的界面生成一次性配对码，新设备（安卓 App 的 WebView 壳）用码换登录 Cookie。
// /api/pair/new 和 /api/pair/qr 走 /api/* 的 Cookie 鉴权；/api/pair/claim 故意放行（新设备还没有 Cookie），
// 所以它只接受 POST、只认 6 位数字码，并且按 IP + 全局限流、猜错太多次就把码作废。
import type { Context, Hono } from "hono";
import { isIP } from "node:net";
import { setCookie } from "hono/cookie";
import type { PairCodeView } from "../../shared/types.ts";
import { issueCookie } from "./auth.ts";
import { isPairCodeFormat, type PairFailure, type PairingStore } from "./pairing.ts";
import type { HobRuntime } from "./runtime.ts";

const COOKIE = "hob";
const THIRTY_DAYS = 30 * 24 * 3600;
const NO_STORE = { "cache-control": "no-store" };

/** 兑换失败 → 状态码、稳定 code、给人看的一句话。 */
const FAILURES: Record<PairFailure, { status: 400 | 410 | 429; code: string; error: string }> = {
  rate: { status: 429, code: "PAIR_RATE_LIMITED", error: "尝试次数太多，请稍后再试。" },
  not_found: { status: 400, code: "PAIR_NOT_FOUND", error: "配对码不对，请重新核对。" },
  expired: { status: 410, code: "PAIR_EXPIRED", error: "配对码已过期，请在服务器上刷新后重试。" },
  used: { status: 410, code: "PAIR_USED", error: "配对码已经用过了，请在服务器上刷新后重试。" },
  voided: { status: 410, code: "PAIR_VOIDED", error: "配对码已失效，请在服务器上刷新后重试。" },
  too_many: { status: 410, code: "PAIR_TOO_MANY", error: "这个配对码错得太多次，已经作废，请在服务器上刷新后重试。" },
};

function fail(c: Context, status: number, code: string, error: string) {
  return c.json({ error, code }, status as 400, NO_STORE);
}

/**
 * 服务器对外的地址：优先用 Origin（浏览器带的完整来源），
 * 其次反代留下的 X-Forwarded-Proto + X-Forwarded-Host（只在明确信任反代时看），
 * 最后用这次请求自己的 URL（含 Host）。
 * 反代头默认不信：否则任何能直连的人都能用 X-Forwarded-Host 把扫码地址指向别处。
 */
export function externalOrigin(c: Context, trustProxy = false): string {
  const httpUrl = (value: string | undefined): string | null => {
    if (!value) return null;
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
    } catch {
      return null;
    }
  };
  const fromOrigin = httpUrl(c.req.header("origin"));
  if (fromOrigin) return fromOrigin;
  const forwardedHost = trustProxy ? lastHop(c.req.header("x-forwarded-host")) : "";
  if (forwardedHost) {
    const proto = lastHop(c.req.header("x-forwarded-proto"));
    const scheme = proto === "https" || proto === "http" ? proto : "http";
    const fromForwarded = httpUrl(`${scheme}://${forwardedHost}`);
    if (fromForwarded) return fromForwarded;
  }
  return httpUrl(c.req.url) ?? new URL(c.req.url).origin;
}

/** App 扫的 URI：hob://connect?url=<服务器地址>&code=<6 位码>，url 做 URL 编码。 */
export function connectUri(origin: string, code: string): string {
  return `hob://connect?url=${encodeURIComponent(origin)}&code=${encodeURIComponent(code)}`;
}

function view(c: Context, code: string, expiresAt: number, trustProxy = false): PairCodeView {
  const url = externalOrigin(c, trustProxy);
  return { code, expiresAt: new Date(expiresAt).toISOString(), url, uri: connectUri(url, code) };
}

/** 取一个头里的最后一跳（最靠近服务端的那一段）；空值或没有就返回空串。 */
function lastHop(value: string | undefined): string {
  const hops = (value ?? "")
    .split(",")
    .map((hop) => hop.trim())
    .filter(Boolean);
  return hops[hops.length - 1] ?? "";
}

/** 把 `::ffff:1.2.3.4`、`1.2.3.4:5678`、`[::1]:1234` 这类写法收敛成裸 IP；不像 IP 就返回 null。 */
function normalizeIp(value: string | undefined): string | null {
  let text = (value ?? "").trim().replace(/^"(.*)"$/, "$1");
  if (!text) return null;
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(text);
  if (bracketed) text = bracketed[1]!;
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(text)) text = text.slice(0, text.lastIndexOf(":"));
  if (/^::ffff:/i.test(text) && isIP(text.slice(7)) === 4) text = text.slice(7);
  return isIP(text) ? text : null;
}

/** 这次连接的对端地址（客户端伪造不了）。 */
function socketIp(c: Context): string | null {
  const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming;
  return normalizeIp(incoming?.socket?.remoteAddress);
}

/**
 * 兑换方的 IP（限流用的键）。
 * 默认只认这次连接的对端地址：X-Forwarded-For / X-Real-IP 是客户端自己能写的头，一律不看。
 * 只有明确开启可信反代（HOB_TRUST_PROXY=1 或 config.json 的 trustProxy）时才取 XFF 的**最后一跳**
 * （反代自己写进去的那一段），不是第一段——第一段永远是客户端说了算。
 * 最后一跳不是合法 IP 就退回 socket 地址，不采信更早的段。取不到就归到一档，照样限流。
 */
export function clientIp(c: Context, trustProxy = false): string {
  if (trustProxy) {
    const forwarded = normalizeIp(lastHop(c.req.header("x-forwarded-for")));
    if (forwarded) return forwarded;
    const real = normalizeIp(c.req.header("x-real-ip"));
    if (real) return real;
  }
  return socketIp(c) ?? "unknown";
}

export function mountPairRoutes(app: Hono, runtime: HobRuntime, pairing: PairingStore): void {
  // 每次现读配置：改了 trustProxy 不用重建 app（测试和运行中都一样）
  const trustProxy = () => runtime.config.trustProxy === true;

  // 新码：旧码立刻作废（同一时间只有一个有效码）
  app.post("/api/pair/new", (c) => {
    const issued = pairing.issue();
    return c.json(view(c, issued.code, issued.expiresAt, trustProxy()), 200, NO_STORE);
  });

  // 当前码：没有有效码就现发一个，刷新页面/倒计时到点都调它
  app.get("/api/pair/qr", (c) => {
    const issued = pairing.currentCode();
    return c.json(view(c, issued.code, issued.expiresAt, trustProxy()), 200, NO_STORE);
  });

  // 兑换只接受 POST：GET 明确回 405（否则会被前端的页面兜底当成正常页面返回 200）
  app.get("/api/pair/claim", (c) => c.json({ error: "兑换配对码只能用 POST。", code: "PAIR_METHOD_NOT_ALLOWED" }, 405, NO_STORE));

  // 兑换：新设备没有 Cookie，靠码换登录 Cookie（POST-only，GET 不会触发）
  app.post("/api/pair/claim", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { code?: unknown } | null;
    const raw = typeof body?.code === "string" ? body.code.trim() : "";
    if (!isPairCodeFormat(raw)) return fail(c, 400, "PAIR_CODE_INVALID", "请填写 6 位配对码。");
    const result = pairing.claim(raw, clientIp(c, trustProxy()));
    if (!result.ok) {
      const failure = FAILURES[result.reason];
      return fail(c, failure.status, failure.code, failure.error);
    }
    setCookie(c, COOKIE, issueCookie(runtime.config), {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      maxAge: THIRTY_DAYS,
    });
    return c.json({ ok: true }, 200, NO_STORE);
  });
}
