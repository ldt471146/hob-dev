// 连接配对：一次性配对码换登录 Cookie（扫码 / 手填码连服务器）。
// 码只在内存里，所以测试里用可控的时钟推进过期，不去等 5 分钟。
import { describe, expect, it } from "vitest";
import type { Context } from "hono";
import type { PairCodeView } from "../../shared/types.ts";
import { PAIR_GLOBAL_LIMIT, PAIR_IP_LIMIT, PAIR_MAX_WRONG, PAIR_TTL_MS, PairingStore, type PairingOptions } from "../src/pairing.ts";
import { clientIp } from "../src/router-pair.ts";
import { createApp } from "../src/http.ts";
import { makeHob } from "./helpers.ts";

interface Harness {
  app: ReturnType<typeof createApp>;
  runtime: ReturnType<typeof makeHob>["runtime"];
  cookie: string;
  clock: { at: number };
  newCode: (headers?: Record<string, string>) => Promise<Response>;
  qr: (headers?: Record<string, string>) => Promise<Response>;
  claim: (code: unknown, headers?: Record<string, string>) => Promise<Response>;
  me: (cookie: string) => Promise<Response>;
  close: () => void;
}

const body = async <T,>(res: Response): Promise<T> => (await res.json()) as T;

async function setup(pairing: Omit<PairingOptions, "now"> = {}): Promise<Harness> {
  const hob = makeHob();
  const clock = { at: Date.parse("2026-12-06T10:00:00.000Z") };
  const app = createApp(hob.runtime, { home: hob.home, pairing: { ...pairing, now: () => clock.at } });
  const login = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
  return {
    app,
    runtime: hob.runtime,
    cookie,
    clock,
    newCode: (headers = {}) => app.request("/api/pair/new", { method: "POST", headers: { cookie, ...headers } }),
    qr: (headers = {}) => app.request("/api/pair/qr", { headers: { cookie, ...headers } }),
    claim: (code, headers = {}) =>
      app.request("/api/pair/claim", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ code }),
      }),
    me: (value) => app.request("/api/me", { headers: { cookie: value } }),
    close: hob.close,
  };
}

describe("连接配对：发码", () => {
  it("未登录不能发码，也不能看二维码", async () => {
    const hob = await setup();
    try {
      expect((await hob.app.request("/api/pair/new", { method: "POST" })).status).toBe(401);
      expect((await hob.app.request("/api/pair/qr")).status).toBe(401);
    } finally {
      hob.close();
    }
  });

  it("发码：6 位数字、5 分钟有效，URI 是 hob://connect?url=…&code=…", async () => {
    const hob = await setup();
    try {
      const res = await hob.newCode({ origin: "https://hob.example.com" });
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const view = await body<PairCodeView>(res);
      expect(view.code).toMatch(/^\d{6}$/);
      expect(Date.parse(view.expiresAt) - hob.clock.at).toBe(PAIR_TTL_MS);
      expect(view.url).toBe("https://hob.example.com");
      expect(view.uri).toBe(`hob://connect?url=${encodeURIComponent("https://hob.example.com")}&code=${view.code}`);
    } finally {
      hob.close();
    }
  });

  it("地址优先 Origin，其次反代头（只在开启可信反代时），最后用请求自己的 Host", async () => {
    const hob = await setup();
    try {
      const fromOrigin = await body<PairCodeView>(await hob.qr({ origin: "http://192.168.1.9:30148" }));
      expect(fromOrigin.url).toBe("http://192.168.1.9:30148");

      // 默认不信任反代头：伪造的 X-Forwarded-Host 不能把扫码地址带跑
      const spoofed = await body<PairCodeView>(await hob.qr({ "x-forwarded-proto": "https", "x-forwarded-host": "evil.example.net" }));
      expect(spoofed.url).toBe("http://localhost");

      // 明确开启可信反代后才看反代头
      hob.runtime.config.trustProxy = true;
      const fromForwarded = await body<PairCodeView>(await hob.qr({ "x-forwarded-proto": "https", "x-forwarded-host": "hob.diecast.cloud" }));
      expect(fromForwarded.url).toBe("https://hob.diecast.cloud");
      expect(fromForwarded.uri).toContain("url=https%3A%2F%2Fhob.diecast.cloud");

      // 都没有时用这次请求的 URL（测试里是 http://localhost）
      const fallback = await body<PairCodeView>(await hob.qr());
      expect(fallback.url).toBe("http://localhost");
    } finally {
      hob.close();
    }
  });

  it("同一个码反复看二维码不会换码；点刷新才换，旧码立刻作废", async () => {
    const hob = await setup();
    try {
      const first = await body<PairCodeView>(await hob.qr());
      const again = await body<PairCodeView>(await hob.qr());
      expect(again.code).toBe(first.code);

      const refreshed = await body<PairCodeView>(await hob.newCode());
      expect(refreshed.code).not.toBe(first.code);

      const old = await hob.claim(first.code);
      expect(old.status).toBe(410);
      expect((await body<{ code: string }>(old)).code).toBe("PAIR_VOIDED");

      const fresh = await hob.claim(refreshed.code);
      expect(fresh.status).toBe(200);
    } finally {
      hob.close();
    }
  });
});

describe("连接配对：兑换", () => {
  it("码对就签发登录 Cookie：拿新 Cookie 访问 /api/me 是 200", async () => {
    const hob = await setup();
    try {
      const view = await body<PairCodeView>(await hob.newCode());
      const res = await hob.claim(view.code);
      expect(res.status).toBe(200);
      expect(await body<{ ok: boolean }>(res)).toEqual({ ok: true });
      const setCookie = res.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain("hob=");
      expect(setCookie.toLowerCase()).toContain("httponly");
      expect(setCookie.toLowerCase()).toContain("samesite=lax");
      const issued = setCookie.split(";")[0]!;
      expect((await hob.me(issued)).status).toBe(200);
      // 和原来的 Cookie 不是同一个（新设备独立签发）
      expect(issued).not.toBe(hob.cookie);
    } finally {
      hob.close();
    }
  });

  it("同一个码只能用一次：第二次 410 PAIR_USED", async () => {
    const hob = await setup();
    try {
      const view = await body<PairCodeView>(await hob.newCode());
      expect((await hob.claim(view.code)).status).toBe(200);
      const reused = await hob.claim(view.code);
      expect(reused.status).toBe(410);
      expect((await body<{ code: string }>(reused)).code).toBe("PAIR_USED");
    } finally {
      hob.close();
    }
  });

  it("过 5 分钟就失效：410 PAIR_EXPIRED", async () => {
    const hob = await setup();
    try {
      const view = await body<PairCodeView>(await hob.newCode());
      hob.clock.at += PAIR_TTL_MS + 1;
      const expired = await hob.claim(view.code);
      expect(expired.status).toBe(410);
      expect((await body<{ code: string }>(expired)).code).toBe("PAIR_EXPIRED");
      // 过期的码也不会被当成有效码再发出来
      const next = await body<PairCodeView>(await hob.qr());
      expect(next.code).not.toBe(view.code);
    } finally {
      hob.close();
    }
  });

  it("错码：400 PAIR_NOT_FOUND，码本身还能用", async () => {
    const hob = await setup();
    try {
      const view = await body<PairCodeView>(await hob.newCode());
      const wrong = String((Number(view.code) + 1) % 1_000_000).padStart(6, "0");
      const res = await hob.claim(wrong);
      expect(res.status).toBe(400);
      expect((await body<{ code: string }>(res)).code).toBe("PAIR_NOT_FOUND");
      expect((await hob.claim(view.code)).status).toBe(200);
    } finally {
      hob.close();
    }
  });

  it("猜错 5 次后码直接作废：410 PAIR_TOO_MANY，正确的码也换不到 Cookie", async () => {
    const hob = await setup();
    try {
      const view = await body<PairCodeView>(await hob.newCode());
      for (let i = 0; i < 5; i += 1) {
        const res = await hob.claim("000000" === view.code ? "111111" : "000000");
        expect([400, 410]).toContain(res.status);
      }
      const res = await hob.claim(view.code);
      expect(res.status).toBe(410);
      expect((await body<{ code: string }>(res)).code).toBe("PAIR_TOO_MANY");
      expect(res.headers.get("set-cookie")).toBeNull();
    } finally {
      hob.close();
    }
  });

  it("限流：同一 IP 超过额度就 429，换 IP 还能兑换（开启可信反代时按 XFF 最后一跳算）", async () => {
    const hob = await setup({ ipLimit: 3, maxWrong: 100 });
    hob.runtime.config.trustProxy = true;
    try {
      const view = await body<PairCodeView>(await hob.newCode());
      for (let i = 0; i < 3; i += 1) {
        const res = await hob.claim("999999", { "x-forwarded-for": "203.0.113.7" });
        expect(res.status).toBe(400);
      }
      const blocked = await hob.claim(view.code, { "x-forwarded-for": "203.0.113.7" });
      expect(blocked.status).toBe(429);
      expect((await body<{ code: string }>(blocked)).code).toBe("PAIR_RATE_LIMITED");
      // 另一个 IP 不受这个 IP 的额度影响（全局额度还够）
      const other = await hob.claim(view.code, { "x-forwarded-for": "198.51.100.9" });
      expect(other.status).toBe(200);
    } finally {
      hob.close();
    }
  });

  it("格式不对（不是 6 位数字）直接 400，不消耗码也不计错", async () => {    const hob = await setup();
    try {
      const view = await body<PairCodeView>(await hob.newCode());
      for (const value of ["12345", "1234567", "abcdef", "", 123456, null]) {
        const res = await hob.claim(value);
        expect(res.status).toBe(400);
        expect((await body<{ code: string }>(res)).code).toBe("PAIR_CODE_INVALID");
      }
      expect((await hob.claim(view.code)).status).toBe(200);
    } finally {
      hob.close();
    }
  });

  it("GET 不会触发兑换：码还在，只接受 POST", async () => {
    const hob = await setup();
    try {
      const view = await body<PairCodeView>(await hob.newCode());
      const res = await hob.app.request(`/api/pair/claim?code=${view.code}`);
      expect(res.status).toBe(405);
      expect((await body<{ code: string }>(res)).code).toBe("PAIR_METHOD_NOT_ALLOWED");
      expect(res.headers.get("set-cookie")).toBeNull();
      expect((await hob.claim(view.code)).status).toBe(200);
    } finally {
      hob.close();
    }
  });

  it("兑换不需要原来的 Cookie（新设备什么都没有）", async () => {
    const hob = await setup();
    try {
      const view = await body<PairCodeView>(await hob.newCode());
      const res = await hob.claim(view.code, { cookie: "" });
      expect(res.status).toBe(200);
    } finally {
      hob.close();
    }
  });
});

describe("连接配对：限流键（反代信任）", () => {
  it("默认只认 socket 地址：换 X-Forwarded-For / X-Real-IP 也绕不开单 IP 限流", async () => {
    const hob = await setup({ ipLimit: 3, maxWrong: 100 });
    try {
      const view = await body<PairCodeView>(await hob.newCode());
      for (let i = 0; i < 3; i += 1) {
        // 每次换一个伪造的 XFF（测试请求没有 socket 信息 → 都归到同一档 unknown）
        const res = await hob.claim("999999", { "x-forwarded-for": `203.0.113.${i + 1}` });
        expect(res.status).toBe(400);
      }
      const blocked = await hob.claim(view.code, { "x-forwarded-for": "198.51.100.9" });
      expect(blocked.status).toBe(429);
      expect((await body<{ code: string }>(blocked)).code).toBe("PAIR_RATE_LIMITED");
      expect(blocked.headers.get("set-cookie")).toBeNull();
      // X-Real-IP 同样不认
      const viaRealIp = await hob.claim(view.code, { "x-real-ip": "198.51.100.10" });
      expect(viaRealIp.status).toBe(429);
    } finally {
      hob.close();
    }
  });

  it("开启可信反代后按最后一跳计数：改第一段（客户端能伪造的那段）不影响限流", async () => {
    const hob = await setup({ ipLimit: 3, maxWrong: 100 });
    hob.runtime.config.trustProxy = true;
    try {
      const view = await body<PairCodeView>(await hob.newCode());
      for (let i = 0; i < 3; i += 1) {
        const res = await hob.claim("999999", { "x-forwarded-for": `10.0.0.${i + 1}, 203.0.113.7` });
        expect(res.status).toBe(400);
      }
      const blocked = await hob.claim(view.code, { "x-forwarded-for": "10.9.9.9, 203.0.113.7" });
      expect(blocked.status).toBe(429);
      // 最后一跳不同的另一个来源不受这个额度影响
      const other = await hob.claim(view.code, { "x-forwarded-for": "203.0.113.7, 198.51.100.9" });
      expect(other.status).toBe(200);
    } finally {
      hob.close();
    }
  });
});

describe("clientIp", () => {
  const fake = (headers: Record<string, string>, remote?: string): Context =>
    ({
      req: { header: (name: string) => headers[name.toLowerCase()] },
      env: remote ? { incoming: { socket: { remoteAddress: remote } } } : undefined,
    }) as unknown as Context;

  it("默认不信任任何反代头，只取 socket 地址", () => {
    expect(clientIp(fake({ "x-forwarded-for": "203.0.113.7" }, "10.1.2.3"))).toBe("10.1.2.3");
    expect(clientIp(fake({ "x-real-ip": "203.0.113.7" }, "10.1.2.3"))).toBe("10.1.2.3");
    expect(clientIp(fake({ "x-forwarded-for": "203.0.113.7" }))).toBe("unknown");
    // IPv4-mapped IPv6 归一成 IPv4，同一个来源不会算成两个键
    expect(clientIp(fake({}, "::ffff:10.1.2.3"))).toBe("10.1.2.3");
  });

  it("开启可信反代后取 XFF 最后一跳，而不是第一段", () => {
    expect(clientIp(fake({ "x-forwarded-for": "1.1.1.1, 203.0.113.7" }, "127.0.0.1"), true)).toBe("203.0.113.7");
    expect(clientIp(fake({ "x-forwarded-for": "1.1.1.1, 2.2.2.2, 203.0.113.7" }, "127.0.0.1"), true)).toBe("203.0.113.7");
    // 带端口 / IPv4-mapped 的写法也能归一
    expect(clientIp(fake({ "x-forwarded-for": "203.0.113.7:5555" }), true)).toBe("203.0.113.7");
    expect(clientIp(fake({ "x-forwarded-for": "::ffff:203.0.113.7" }), true)).toBe("203.0.113.7");
    // 没有 XFF 时退到 X-Real-IP
    expect(clientIp(fake({ "x-real-ip": "203.0.113.8" }), true)).toBe("203.0.113.8");
    // 最后一跳不是合法 IP：退回 socket，不采信更早的段（那些是客户端自己写的）
    expect(clientIp(fake({ "x-forwarded-for": "203.0.113.7, not-an-ip" }, "127.0.0.1"), true)).toBe("127.0.0.1");
    expect(clientIp(fake({}), true)).toBe("unknown");
  });
});

describe("PairingStore", () => {
  it("默认额度：5 分钟有效、10 次/分钟/IP、猜错 5 次作废", () => {
    expect(PAIR_TTL_MS).toBe(5 * 60 * 1000);
    expect(PAIR_IP_LIMIT).toBe(10);
    expect(PAIR_MAX_WRONG).toBe(5);
    expect(PAIR_GLOBAL_LIMIT).toBeGreaterThan(PAIR_IP_LIMIT);
  });

  it("默认 10 次/分钟：同一 IP 第 11 次被限流，窗口过去后恢复", () => {
    let at = 1_000;
    const store = new PairingStore({ now: () => at });
    store.issue();
    for (let i = 0; i < 10; i += 1) expect(store.claim("999999", "1.2.3.4").ok).toBe(false);
    expect(store.claim("999999", "1.2.3.4")).toEqual({ ok: false, reason: "rate" });
    at += 61_000;
    // 窗口过去后额度恢复；但之前猜错太多，那个码已经作废，得重新发一个
    const next = store.issue();
    expect(store.claim(next.code, "1.2.3.4")).toEqual({ ok: true });
  });

  it("全局限流挡分布式撞码", () => {
    let at = 1_000;
    const store = new PairingStore({ now: () => at, ipLimit: 1_000 });
    store.issue();
    for (let i = 0; i < PAIR_GLOBAL_LIMIT; i += 1) store.claim("999999", `10.0.0.${i}`);
    expect(store.claim("999999", "10.0.0.99")).toEqual({ ok: false, reason: "rate" });
  });

  it("没有有效码时 currentCode 自动发一个；兑换成功后 hasValidCode 变 false", () => {
    const store = new PairingStore({ now: () => 1_000 });
    const first = store.currentCode();
    expect(store.hasValidCode()).toBe(true);
    expect(store.currentCode().code).toBe(first.code);
    expect(store.claim(first.code, "127.0.0.1")).toEqual({ ok: true });
    expect(store.hasValidCode()).toBe(false);
    expect(store.currentCode().code).not.toBe(first.code);
  });

  it("码是 6 位数字（前导零也算），换码不会和当前这个一样", () => {
    const store = new PairingStore({ now: () => 1_000 });
    let previous = store.issue().code;
    for (let i = 0; i < 200; i += 1) {
      const next = store.issue().code;
      expect(next).toMatch(/^\d{6}$/);
      expect(next).not.toBe(previous);
      previous = next;
    }
    // 6 位随机码不做全局唯一保证（旧码过期就回收了），只保证同一时间活着的码不撞
    const live = store.currentCode();
    expect(live.code).toMatch(/^\d{6}$/);
  });
});
