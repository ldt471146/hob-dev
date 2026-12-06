// 安卓客户端分发：App 自己检查新版本、下载/续传安装包。
// 路径全部写死在 HOB_HOME/client/ 下（version.json + hob-client.apk），不接受任何用户输入拼路径；
// 两个接口都在 /api/* 的 Cookie 鉴权后面，只当 API 用，不参与页面路由。
import { createReadStream, readFileSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import type { Context, Hono } from "hono";
import { clientApkPath, clientVersionPath } from "./config.ts";

const NO_STORE = { "cache-control": "no-store" };
/** 安装包可以反复下载，但每次要回源问一下有没有换包（ETag 是 version.json 里的 sha256）。 */
const APK_CACHE = "private, no-cache";
const APK_TYPE = "application/vnd.android.package-archive";
/** 版本说明最多回这么多字，别让 version.json 把接口撑大。 */
const NOTES_MAX = 2000;

/** 发布流程写进 HOB_HOME/client/version.json 的内容（对外就是 GET /api/client/latest）。 */
export interface ClientVersion {
  versionCode: number;
  versionName: string;
  size: number;
  sha256: string;
  url: string;
  notes?: string;
}

function fail(c: Context, status: number, code: string, error: string) {
  return c.json({ error, code }, status as 400, NO_STORE);
}

/** 读并校验 version.json：格式不对当没有（返回 null 的第二种情况由调用方给不同的错误）。 */
export function readClientVersion(home: string): { ok: true; version: ClientVersion } | { ok: false; reason: "missing" | "invalid" } {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(clientVersionPath(home), "utf8"));
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "invalid" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "invalid" };
  const value = raw as Record<string, unknown>;
  const versionCode = value.versionCode;
  const versionName = value.versionName;
  const size = value.size;
  const sha256 = value.sha256;
  if (typeof versionCode !== "number" || !Number.isInteger(versionCode) || versionCode < 1) return { ok: false, reason: "invalid" };
  if (typeof versionName !== "string" || !versionName.trim() || versionName.length > 64) return { ok: false, reason: "invalid" };
  if (typeof size !== "number" || !Number.isInteger(size) || size < 0) return { ok: false, reason: "invalid" };
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(sha256)) return { ok: false, reason: "invalid" };
  const notes = typeof value.notes === "string" ? value.notes.trim().slice(0, NOTES_MAX) : "";
  // 地址只认本站的固定路径：version.json 写别的也不给（别让它变成开放重定向）
  const url = typeof value.url === "string" && value.url.startsWith("/api/client/") ? value.url : "/api/client/apk";
  return {
    ok: true,
    version: { versionCode, versionName: versionName.trim(), size, sha256: sha256.toLowerCase(), url, ...(notes ? { notes } : {}) },
  };
}

/** If-None-Match 比对：支持 *、逗号列表和弱校验前缀。 */
function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((part) => {
    const value = part.trim().replace(/^W\//, "");
    return value === "*" || value === etag;
  });
}

interface Range {
  start: number;
  end: number;
}

/** 单段 Range；不认多段（多段按整份给，RFC 允许忽略）。返回 "invalid" 表示越界。 */
function parseRange(header: string | undefined, size: number): Range | "invalid" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, rawStart = "", rawEnd = ""] = match;
  if (!rawStart && !rawEnd) return null;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isFinite(start) || start >= size) return "invalid";
  const end = rawEnd ? Math.min(Number(rawEnd), size - 1) : size - 1;
  if (!Number.isFinite(end) || end < start) return "invalid";
  return { start, end };
}

export function mountClientRoutes(app: Hono, home: string): void {
  // 版本信息：App 启动/定时调，没有发布过就 404
  app.get("/api/client/latest", (c) => {
    const result = readClientVersion(home);
    if (!result.ok) {
      return result.reason === "missing"
        ? fail(c, 404, "CLIENT_NOT_FOUND", "还没有可用的客户端版本")
        : fail(c, 500, "CLIENT_VERSION_INVALID", "客户端版本信息有误，请重新发布。");
    }
    return c.json(result.version, 200, NO_STORE);
  });

  // 安装包：支持 If-None-Match（304）和单段 Range（206），流式返回不整份读进内存
  app.on(["GET", "HEAD"], "/api/client/apk", (c) => {
    const result = readClientVersion(home);
    if (!result.ok) {
      return result.reason === "missing"
        ? fail(c, 404, "CLIENT_NOT_FOUND", "还没有可用的客户端版本")
        : fail(c, 500, "CLIENT_VERSION_INVALID", "客户端版本信息有误，请重新发布。");
    }
    const path = clientApkPath(home);
    let size: number;
    try {
      const info = statSync(path);
      if (!info.isFile()) return fail(c, 404, "CLIENT_APK_MISSING", "客户端安装包不存在");
      size = info.size;
    } catch {
      return fail(c, 404, "CLIENT_APK_MISSING", "客户端安装包不存在");
    }
    const etag = `"${result.version.sha256}"`;
    const headers: Record<string, string> = {
      etag,
      "cache-control": APK_CACHE,
      "accept-ranges": "bytes",
      "x-content-type-options": "nosniff",
    };
    if (etagMatches(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304, headers);
    }
    const range = parseRange(c.req.header("range"), size);
    if (range === "invalid") {
      return c.body(null, 416, { ...headers, "content-range": `bytes */${size}`, ...NO_STORE });
    }
    const start = range?.start ?? 0;
    const end = range?.end ?? size - 1;
    const status = range ? 206 : 200;
    const responseHeaders: Record<string, string> = {
      ...headers,
      "content-type": APK_TYPE,
      "content-length": String(size === 0 ? 0 : end - start + 1),
      ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
    };
    if (c.req.method === "HEAD" || size === 0) return c.body(null, status, responseHeaders);
    const stream = Readable.toWeb(createReadStream(path, { start, end })) as unknown as ReadableStream;
    return c.body(stream, status, responseHeaders);
  });
}
