// 助手图片头像的 HTTP 接口：上传、读取（GET/HEAD）、切回内置果冻。
// 鉴权沿用 /api/* 的 hob 签名 Cookie；写操作再要一个自定义请求头并核对同源，挡掉跨站表单。
import type { Context, Hono } from "hono";
import {
  AVATAR_ID_RE,
  AVATAR_MAX_INPUT_BYTES,
  AVATAR_MAX_REQUEST_BYTES,
  AVATAR_UPLOAD_TIMEOUT_MS,
  AVATAR_WRITE_HEADER,
  AVATAR_WRITE_HEADER_VALUE,
  avatarImageIdOf,
  isAssistantIdFormat,
} from "../../shared/assistant-avatar.ts";
import { t } from "../../shared/i18n.ts";
import type { AssistantAvatarSpriteBody } from "../../shared/types.ts";
import { AvatarError, clearAvatarImage, readAvatarBytes, saveUploadedAvatar } from "./assistant-avatars.ts";
import type { ActionResult } from "./actions.ts";
import type { HobRuntime } from "./runtime.ts";

const NO_STORE = { "cache-control": "no-store" };
const IMAGE_HEADERS = {
  "content-type": "image/webp",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
  "cross-origin-resource-policy": "same-origin",
  "cache-control": "private, no-cache",
  vary: "Cookie",
};

function fail(c: Context, status: number, code: string, error: string, headers: Record<string, string> = {}) {
  return c.json({ error, code }, status as 400, { ...NO_STORE, ...headers });
}

function fromResult(c: Context, result: ActionResult) {
  return c.json(result.body as Record<string, unknown>, result.status as 200, NO_STORE);
}

/**
 * 写头像的准入：Cookie 之外再要自定义请求头（跨站表单发不出来），
 * 有 Origin 就比对完整同源（含反代保留的 Host），没有 Origin 时用 Sec-Fetch-Site 兜底。
 * 协议不在这里判定：和现有 WebSocket 同源检查一致，只比主机名。
 */
function writeGuard(c: Context): Response | null {
  if (c.req.header(AVATAR_WRITE_HEADER) !== AVATAR_WRITE_HEADER_VALUE) {
    return fail(c, 403, "AVATAR_FORBIDDEN", t("缺少头像写入标记，请求被拒绝。"));
  }
  const origin = c.req.header("origin");
  if (origin) {
    const forwarded = (c.req.header("x-forwarded-host") ?? "").split(",")[0]?.trim();
    const hosts = [c.req.header("host"), forwarded].filter((value): value is string => Boolean(value));
    let originHost = "";
    try { originHost = new URL(origin).host; } catch { originHost = ""; }
    if (!originHost || !hosts.includes(originHost)) {
      return fail(c, 403, "AVATAR_FORBIDDEN", t("写入来源不对，请求被拒绝。"));
    }
    return null;
  }
  const site = c.req.header("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") {
    return fail(c, 403, "AVATAR_FORBIDDEN", t("写入来源不对，请求被拒绝。"));
  }
  return null;
}

const TIMEOUT = Symbol("timeout");

/** 按流实际字节计数读取：超过上限立刻停止，已知超限的 Content-Length 提前拒绝。 */
async function readLimitedBody(request: Request, limit: number): Promise<Uint8Array> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) {
    throw new AvatarError(413, "AVATAR_TOO_LARGE", t("图片太大了，最多 2 MiB。"));
  }
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => undefined);
  }, AVATAR_UPLOAD_TIMEOUT_MS);
  timer.unref?.();
  try {
    while (true) {
      const next = await Promise.race([
        reader.read(),
        new Promise<typeof TIMEOUT>((resolve) => setTimeout(() => resolve(TIMEOUT), AVATAR_UPLOAD_TIMEOUT_MS)),
      ]);
      if (next === TIMEOUT || timedOut) throw new AvatarError(400, "AVATAR_BAD_REQUEST", t("上传超时，请重试。"));
      if (next.done) break;
      total += next.value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new AvatarError(413, "AVATAR_TOO_LARGE", t("图片太大了，最多 2 MiB。"));
      }
      chunks.push(next.value);
    }
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

/** 表单里恰好一个 file、一个十进制 expectedRevision，别的都不认。 */
async function readUploadForm(request: Request, body: Uint8Array): Promise<{ bytes: Uint8Array; expectedRevision: number }> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    throw new AvatarError(400, "AVATAR_BAD_REQUEST", t("上传要用 multipart/form-data。"));
  }
  const form = await new Response(new Uint8Array(body), { headers: { "content-type": contentType } }).formData().catch(() => null);
  if (!form) throw new AvatarError(400, "AVATAR_BAD_REQUEST", t("上传表单读不出来。"));
  const counts = new Map<string, number>();
  let file: File | undefined;
  let revision = "";
  for (const [key, value] of form.entries()) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (key === "file" && typeof value !== "string") file = value as File;
    if (key === "expectedRevision" && typeof value === "string") revision = value;
  }
  if (counts.size !== 2 || counts.get("file") !== 1 || counts.get("expectedRevision") !== 1) {
    throw new AvatarError(400, "AVATAR_BAD_REQUEST", t("上传表单要恰好一个 file 和一个 expectedRevision。"));
  }
  if (!file) throw new AvatarError(400, "AVATAR_BAD_REQUEST", t("没有收到图片文件。"));
  if (!/^\d{1,9}$/.test(revision)) throw new AvatarError(400, "AVATAR_BAD_REQUEST", t("expectedRevision 要是十进制数字。"));
  if (file.size > AVATAR_MAX_INPUT_BYTES) throw new AvatarError(413, "AVATAR_TOO_LARGE", t("图片太大了，最多 2 MiB。"));
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!bytes.byteLength) throw new AvatarError(400, "AVATAR_BAD_REQUEST", t("没有收到图片文件。"));
  if (bytes.byteLength > AVATAR_MAX_INPUT_BYTES) throw new AvatarError(413, "AVATAR_TOO_LARGE", t("图片太大了，最多 2 MiB。"));
  return { bytes, expectedRevision: Number(revision) };
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(",").map((part) => part.trim()).some((part) => part === "*" || part === etag || part === `W/${etag}`);
}

export function mountAssistantAvatarRoutes(app: Hono, runtime: HobRuntime): void {
  const { store } = runtime;
  const home = runtime.home;

  app.post("/api/assistants/:id/avatar", async (c) => {
    const guard = writeGuard(c);
    if (guard) return guard;
    const id = c.req.param("id");
    if (!isAssistantIdFormat(id)) return fail(c, 404, "AVATAR_NOT_FOUND", t("助手不存在"));
    try {
      const body = await readLimitedBody(c.req.raw, AVATAR_MAX_REQUEST_BYTES);
      const form = await readUploadForm(c.req.raw, body);
      return fromResult(c, await saveUploadedAvatar(runtime, id, form.bytes, form.expectedRevision));
    } catch (error) {
      if (error instanceof AvatarError) return fail(c, error.status, error.code, error.message);
      return fail(c, 500, "AVATAR_SAVE_FAILED", t("保存头像失败，请稍后重试。"));
    }
  });

  app.patch("/api/assistants/:id/avatar", async (c) => {
    const guard = writeGuard(c);
    if (guard) return guard;
    const id = c.req.param("id");
    if (!isAssistantIdFormat(id)) return fail(c, 404, "AVATAR_NOT_FOUND", t("助手不存在"));
    const body = (await c.req.json().catch(() => null)) as AssistantAvatarSpriteBody | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail(c, 400, "AVATAR_BAD_REQUEST", t("请求体必须是 JSON 对象。"));
    if (body.mode !== "sprite") return fail(c, 400, "AVATAR_BAD_REQUEST", t("mode 只能是 sprite。"));
    if (!Number.isInteger(body.expectedRevision) || body.expectedRevision < 0) {
      return fail(c, 400, "AVATAR_BAD_REQUEST", t("expectedRevision 要是非负整数。"));
    }
    if (body.sprite !== undefined && typeof body.sprite !== "string") return fail(c, 400, "AVATAR_BAD_REQUEST", t("头像无效。"));
    return fromResult(c, clearAvatarImage(runtime, id, {
      expectedRevision: body.expectedRevision,
      ...(body.sprite !== undefined ? { sprite: body.sprite } : {}),
    }));
  });

  const image = (c: Context) => {
    const id = c.req.param("id") ?? "";
    const file = c.req.param("imageId") ?? "";
    if (!isAssistantIdFormat(id) || !file.endsWith(".webp")) return fail(c, 404, "AVATAR_NOT_FOUND", t("图片不存在"));
    const imageId = file.slice(0, -5);
    if (!AVATAR_ID_RE.test(imageId)) return fail(c, 404, "AVATAR_NOT_FOUND", t("图片不存在"));
    // 只给当前引用指向的那一张：换图或切回果冻后旧地址就是 404
    const assistant = store.assistant(id);
    if (!assistant || avatarImageIdOf(assistant) !== imageId) return fail(c, 404, "AVATAR_NOT_FOUND", t("图片不存在"));
    const bytes = readAvatarBytes(home, id, imageId);
    if (!bytes) return fail(c, 404, "AVATAR_NOT_FOUND", t("图片不存在"));
    const etag = `"${imageId}"`;
    const headers = { ...IMAGE_HEADERS, etag };
    if (etagMatches(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304, { "cache-control": IMAGE_HEADERS["cache-control"], etag, vary: "Cookie" });
    }
    if (c.req.method === "HEAD") return c.body(null, 200, { ...headers, "content-length": String(bytes.byteLength) });
    return c.body(new Uint8Array(bytes), 200, headers);
  };
  app.on(["GET", "HEAD"], "/api/assistants/:id/avatar/:imageId", image);

  // 给界面和工具查「这个助手已经上传过哪些图片」，只读盘点，不做清理
  app.get("/api/assistants/:id/avatar", (c) => {
    const id = c.req.param("id");
    if (!isAssistantIdFormat(id) || !store.assistant(id)) return fail(c, 404, "AVATAR_NOT_FOUND", t("助手不存在"));
    const assistant = store.assistant(id)!;
    return c.json({
      avatarImage: avatarImageIdOf(assistant) ?? null,
      avatarRevision: assistant.avatarRevision ?? 0,
      sprite: assistant.sprite,
    }, 200, NO_STORE);
  });
}
