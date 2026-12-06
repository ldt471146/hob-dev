// 社区索引 / 包下载的地址校验：默认只认 https，拒绝回环、私网、链路本地等地址；
// 重定向自己逐跳处理、每一跳都重新校验；每次发请求前都核对域名解析结果（防 DNS 重绑定）。
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

/** 地址被判定为内网 / 回环 / 保留段时抛这个，调用方再包成 502 或 400。 */
export class BlockedAddressError extends Error {
  constructor(readonly hostname: string, readonly address: string) {
    super(`地址 ${hostname} 指向内网、回环或保留地址（${address}），已拒绝。`);
    this.name = "BlockedAddressError";
  }
}

function isBlockedV4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return true;
  const nums = parts.map((part) => Number(part));
  if (nums.some((num) => !Number.isInteger(num) || num < 0 || num > 255)) return true;
  const [a, b, c] = nums as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8（含未指定地址）
  if (a === 10) return true; // 10/8
  if (a === 127) return true; // 127/8 回环
  if (a === 169 && b === 254) return true; // 169.254/16 链路本地（云元数据）
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0/24、192.0.2/24
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return true; // 198.18/15 基准测试、198.51.100/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113/24
  if (a >= 224) return true; // 组播 / 保留 / 广播
  return false;
}

function isBlockedV6(ip: string): boolean {
  const lower = ip.toLowerCase();
  // IPv4 映射（::ffff:a.b.c.d）、NAT64（64:ff9b::/96）、6to4（2002::/16）里带的 IPv4 也要查
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted && (lower.startsWith("::ffff:") || lower.startsWith("64:ff9b::") || lower.startsWith("2002:"))) {
    return isBlockedV4(dotted[1]!);
  }
  if (lower === "::" || lower === "::1") return true; // 未指定 / 回环
  const first = lower.startsWith("::") ? 0 : Number.parseInt(lower.split(":")[0] || "0", 16);
  if (!Number.isFinite(first)) return true;
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 站点本地（已废弃）
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 组播
  return false;
}

/** 是不是内网 / 回环 / 保留地址；认不出的也当危险处理。 */
export function isBlockedAddress(ip: string): boolean {
  const value = ip.trim().replace(/^\[|\]$/g, "").split("%")[0]!;
  const family = isIP(value);
  if (family === 4) return isBlockedV4(value);
  if (family === 6) return isBlockedV6(value);
  return true;
}

/** URL.hostname 对 IPv6 会带方括号，去掉再判断。 */
export function bareHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase();
}

/** 字面量主机名是否被禁：localhost 系、字面 IP 落在内网段。 */
export function isBlockedHostLiteral(hostname: string): boolean {
  const host = bareHostname(hostname);
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (isIP(host)) return isBlockedAddress(host);
  return false;
}

/** 解析域名（字面 IP 原样返回）。默认用系统 DNS，测试可注入。 */
export async function resolveHostAddresses(hostname: string): Promise<string[]> {
  const host = bareHostname(hostname);
  if (isIP(host)) return [host];
  const results = await dnsLookup(host, { all: true, verbatim: true });
  return results.map((item) => item.address);
}

export interface SafeRequestOptions {
  headers?: Record<string, string>;
  timeoutMs: number;
  /** 允许 http://（只有索引显式打开 allowInsecureIndex 时）。 */
  allowInsecure?: boolean;
  /** 允许内网 / 回环地址（只给自测用）。 */
  allowPrivate?: boolean;
  maxRedirects?: number;
}

export interface SafeFetchOptions {
  fetchImpl?: typeof fetch;
  /** 测试注入的解析器；默认走系统 DNS。 */
  resolveHost?: (hostname: string) => Promise<string[]>;
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

/**
 * 造一个带地址校验的 fetch：禁用自动跟随，每一跳都重新校验协议、账号密码、字面量和解析结果，
 * 整体共享一个超时预算。返回的 Response 已经是最终那一跳（不会再自动跳走）。
 */
export function createSafeFetch(options: SafeFetchOptions = {}): (url: string | URL, request: SafeRequestOptions) => Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const resolve = options.resolveHost ?? resolveHostAddresses;
  return async function safeFetch(rawUrl, request) {
    const deadline = Date.now() + request.timeoutMs;
    const maxRedirects = request.maxRedirects ?? MAX_REDIRECTS;
    let current = new URL(String(rawUrl));
    for (let hop = 0; ; hop += 1) {
      if (current.protocol !== "https:" && !(request.allowInsecure === true && current.protocol === "http:")) {
        throw new Error(`只允许 https 地址（当前是 ${current.protocol}//）。`);
      }
      if (current.username || current.password) throw new Error("地址里不能带账号密码。");
      if (request.allowPrivate !== true) {
        if (isBlockedHostLiteral(current.hostname)) throw new BlockedAddressError(current.hostname, bareHostname(current.hostname));
        const addresses = await resolve(current.hostname);
        if (!addresses.length) throw new Error(`解析不到 ${bareHostname(current.hostname)} 的地址。`);
        const blocked = addresses.find((address) => isBlockedAddress(address));
        if (blocked) throw new BlockedAddressError(current.hostname, blocked);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("请求超时。");
      const response = await fetchImpl(current.toString(), {
        ...(request.headers ? { headers: request.headers } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(remaining),
      });
      if (!REDIRECT_STATUS.has(response.status)) return response;
      const location = response.headers.get("location");
      if (!location) return response;
      if (hop >= maxRedirects) throw new Error("重定向次数太多，已停止。");
      current = new URL(location, current);
    }
  };
}
