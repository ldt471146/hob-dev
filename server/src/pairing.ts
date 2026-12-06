// 连接配对：服务器生成一次性配对码，新设备（安卓 App 的 WebView 壳）扫码或填码换登录 Cookie。
// 码只存在内存里：进程重启就全部失效，不落盘、不写日志。同一时间只有一个有效码，刷新即作废旧码。
import { randomInt, timingSafeEqual } from "node:crypto";

/** 配对码的生存期：5 分钟。 */
export const PAIR_TTL_MS = 5 * 60 * 1000;
/** 同一个 IP 在窗口内允许的兑换次数（含失败）。 */
export const PAIR_IP_LIMIT = 10;
/** 所有 IP 合计在窗口内允许的兑换次数，挡分布式撞码。 */
export const PAIR_GLOBAL_LIMIT = 60;
/** 限流窗口。 */
export const PAIR_WINDOW_MS = 60 * 1000;
/** 一个码被猜错这么多次就作废（不用等过期）。 */
export const PAIR_MAX_WRONG = 5;
/** 同时留在内存里的码上限（正常只会有一个，这里只是兜底）。 */
export const PAIR_MAX_CODES = 8;
/** 配对码位数。 */
export const PAIR_CODE_DIGITS = 6;
/** 兑换失败的稳定原因，接口按它映射状态码和提示。 */
export type PairFailure = "rate" | "not_found" | "expired" | "used" | "voided" | "too_many";

export type PairClaim = { ok: true } | { ok: false; reason: PairFailure };

export interface PairCode {
  code: string;
  /** 毫秒时间戳 */
  expiresAt: number;
}

interface Entry {
  code: string;
  expiresAt: number;
  usedAt?: number;
  /** 作废原因：被新码顶掉，或者猜错太多次 */
  voided?: "replaced" | "guesses";
}

export interface PairingOptions {
  /** 取当前时间，测试用来控制过期 */
  now?: () => number;
  ttlMs?: number;
  ipLimit?: number;
  globalLimit?: number;
  windowMs?: number;
  maxWrong?: number;
  maxCodes?: number;
}

/** 6 位数字码，前导零保留。 */
export function isPairCodeFormat(value: unknown): value is string {
  return typeof value === "string" && new RegExp(`^\\d{${PAIR_CODE_DIGITS}}$`).test(value);
}

function sameCode(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export class PairingStore {
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly ipLimit: number;
  private readonly globalLimit: number;
  private readonly windowMs: number;
  private readonly maxWrong: number;
  private readonly maxCodes: number;
  /** code -> 条目；已用/已作废的留到过期，好区分「用过」和「没这个码」 */
  private entries = new Map<string, Entry>();
  /** 当前展示给界面的码 */
  private current?: string;
  /** 当前这个码被猜错的次数 */
  private wrong = 0;
  /** ip -> 兑换尝试的时间戳 */
  private attempts = new Map<string, number[]>();
  private globalAttempts: number[] = [];

  constructor(options: PairingOptions = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? PAIR_TTL_MS;
    this.ipLimit = options.ipLimit ?? PAIR_IP_LIMIT;
    this.globalLimit = options.globalLimit ?? PAIR_GLOBAL_LIMIT;
    this.windowMs = options.windowMs ?? PAIR_WINDOW_MS;
    this.maxWrong = options.maxWrong ?? PAIR_MAX_WRONG;
    this.maxCodes = options.maxCodes ?? PAIR_MAX_CODES;
  }

  /** 发一个新码，旧码立刻作废（一个服务器同时只有一个有效码）。 */
  issue(): PairCode {
    const now = this.now();
    this.prune(now);
    // 旧码不再可用，但保留到过期，兑换时报「已作废」比「没这个码」更清楚
    for (const entry of this.entries.values()) if (!entry.usedAt && !entry.voided) entry.voided = "replaced";
    let code = this.randomCode();
    for (let tries = 0; this.entries.has(code) && tries < 20; tries += 1) code = this.randomCode();
    const entry: Entry = { code, expiresAt: now + this.ttlMs };
    this.entries.set(code, entry);
    while (this.entries.size > this.maxCodes) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
    this.current = code;
    this.wrong = 0;
    return { code, expiresAt: entry.expiresAt };
  }

  /** 当前还能用的码；没有就发一个（GET /api/pair/qr 的语义）。 */
  currentCode(): PairCode {
    const entry = this.current ? this.entries.get(this.current) : undefined;
    if (entry && !entry.usedAt && !entry.voided && entry.expiresAt > this.now()) {
      return { code: entry.code, expiresAt: entry.expiresAt };
    }
    return this.issue();
  }

  /** 用码换登录权限：成功即作废，失败给稳定原因。 */
  claim(code: string, ip: string): PairClaim {
    const now = this.now();
    this.prune(now);
    if (this.rateLimited(ip, now)) return { ok: false, reason: "rate" };
    const entry = [...this.entries.values()].find((candidate) => sameCode(candidate.code, code));
    if (!entry) {
      this.wrong += 1;
      if (this.wrong >= this.maxWrong) this.voidCurrent(now);
      return { ok: false, reason: this.wrong >= this.maxWrong ? "too_many" : "not_found" };
    }
    if (entry.usedAt) return { ok: false, reason: "used" };
    if (entry.voided) return { ok: false, reason: entry.voided === "replaced" ? "voided" : "too_many" };
    if (entry.expiresAt <= now) return { ok: false, reason: "expired" };
    entry.usedAt = now;
    this.wrong = 0;
    return { ok: true };
  }

  /** 只给测试和自检用：现在有没有有效码。 */
  hasValidCode(): boolean {
    const entry = this.current ? this.entries.get(this.current) : undefined;
    return !!entry && !entry.usedAt && !entry.voided && entry.expiresAt > this.now();
  }

  private randomCode(): string {
    return String(randomInt(0, 10 ** PAIR_CODE_DIGITS)).padStart(PAIR_CODE_DIGITS, "0");
  }

  private voidCurrent(now: number): void {
    const entry = this.current ? this.entries.get(this.current) : undefined;
    if (entry && !entry.usedAt) entry.voided = "guesses";
  }

  private rateLimited(ip: string, now: number): boolean {
    const since = now - this.windowMs;
    const hits = (this.attempts.get(ip) ?? []).filter((at) => at > since);
    this.globalAttempts = this.globalAttempts.filter((at) => at > since);
    hits.push(now);
    this.globalAttempts.push(now);
    this.attempts.set(ip, hits);
    if (this.attempts.size > 512) {
      // 换过 IP 的客户端攒太多就清一遍过期的
      for (const [key, list] of this.attempts) if (!list.some((at) => at > since)) this.attempts.delete(key);
    }
    return hits.length > this.ipLimit || this.globalAttempts.length > this.globalLimit;
  }

  /** 过期后再留一会儿：这样拿过期码来兑换时报「已过期」而不是「没这个码」。 */
  private prune(now: number): void {
    const keepUntil = now - this.ttlMs;
    for (const [code, entry] of this.entries) if (entry.expiresAt <= keepUntil) this.entries.delete(code);
    if (this.current && !this.entries.has(this.current)) this.current = undefined;
  }
}
