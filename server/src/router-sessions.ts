// 会话的 HTTP 接口：列会话、新建、看一个、改名、归档（软删除）、翻某一段的历史。
// 鉴权沿用 /api/* 的 hob 签名 Cookie；写操作再要一个自定义请求头并核对同源，挡掉跨站表单。
// 业务实现在 server/src/sessions.ts（索引和文件）和 router.ts（历史、上下文），这里只管协议。
import type { Context, Hono } from "hono";
import {
  SESSION_ERROR_CODES,
  SESSION_WRITE_HEADER,
  SESSION_WRITE_HEADER_VALUE,
  type CreateSessionBody,
  type RenameSessionBody,
} from "../../shared/sessions.ts";
import { t } from "../../shared/i18n.ts";
import { SessionError } from "./sessions.ts";
import { writeGuard } from "./router-write-guard.ts";
import type { HobRuntime } from "./runtime.ts";

const NO_STORE = { "cache-control": "no-store" };

function guard(c: Context): Response | null {
  return writeGuard(c, {
    header: SESSION_WRITE_HEADER,
    value: SESSION_WRITE_HEADER_VALUE,
    code: SESSION_ERROR_CODES.forbidden,
    missingMessage: t("缺少会话写入标记，请求被拒绝。"),
    originMessage: t("写入来源不对，请求被拒绝。"),
  });
}

function fail(c: Context, error: unknown): Response {
  if (error instanceof SessionError) return c.json({ error: error.message, code: error.code }, error.status as 400, NO_STORE);
  console.error("会话操作失败：", error);
  return c.json({ error: error instanceof Error ? error.message : String(error) }, 500, NO_STORE);
}

async function readBody(c: Context): Promise<Record<string, unknown> | null> {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

/** 标题只接受字符串（不填就是不填）；别的类型直接 400，不猜。 */
function titleOf(body: Record<string, unknown> | null): string | undefined | null {
  if (!body || body.title === undefined) return undefined;
  return typeof body.title === "string" ? body.title : null;
}

export function mountSessionRoutes(app: Hono, runtime: HobRuntime): void {
  app.get("/api/assistants/:id/sessions", (c) => {
    const id = c.req.param("id");
    try {
      return c.json(runtime.router.sessionSummaries(id), 200, NO_STORE);
    } catch (error) {
      return fail(c, error);
    }
  });

  app.post("/api/assistants/:id/sessions", async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    const id = c.req.param("id");
    const body = await readBody(c);
    if (c.req.header("content-length") && body === null) return c.json({ error: t("请求体必须是 JSON 对象。") }, 400, NO_STORE);
    const title = titleOf(body);
    if (title === null) return c.json({ error: t("标题必须是字符串。") }, 400, NO_STORE);
    try {
      const scope = runtime.sessions.scopeOf(id);
      const meta = runtime.sessions.create(scope, title);
      runtime.router.publishSessions(id);
      return c.json(meta, 201, NO_STORE);
    } catch (error) {
      return fail(c, error);
    }
  });

  app.get("/api/assistants/:id/sessions/:sid", (c) => {
    try {
      return c.json(runtime.router.sessionMeta(c.req.param("id"), c.req.param("sid")), 200, NO_STORE);
    } catch (error) {
      return fail(c, error);
    }
  });

  app.patch("/api/assistants/:id/sessions/:sid", async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    const id = c.req.param("id");
    const body = await readBody(c);
    if (!body) return c.json({ error: t("请求体必须是 JSON 对象。") }, 400, NO_STORE);
    const title = titleOf(body);
    if (title === null || title === undefined) return c.json({ error: t("标题必须是字符串。") }, 400, NO_STORE);
    try {
      const scope = runtime.sessions.scopeOf(id);
      const meta = runtime.sessions.rename(scope, c.req.param("sid"), title);
      runtime.router.publishSessions(id);
      return c.json(meta, 200, NO_STORE);
    } catch (error) {
      return fail(c, error);
    }
  });

  // 归档是软删除：不删消息、不删任务，只是不能再往里发新消息
  app.delete("/api/assistants/:id/sessions/:sid", (c) => {
    const denied = guard(c);
    if (denied) return denied;
    const id = c.req.param("id");
    try {
      const scope = runtime.sessions.scopeOf(id);
      const meta = runtime.sessions.archive(scope, c.req.param("sid"));
      runtime.router.publishSessions(id);
      return c.json(meta, 200, NO_STORE);
    } catch (error) {
      return fail(c, error);
    }
  });

  app.get("/api/assistants/:id/sessions/:sid/items", (c) => {
    const id = c.req.param("id");
    const limit = Number(c.req.query("limit") ?? 50);
    const before = c.req.query("before") ?? undefined;
    try {
      const sid = c.req.param("sid");
      return c.json(runtime.router.sessionItems(id, sid, { ...(before ? { before } : {}), limit }), 200, NO_STORE);
    } catch (error) {
      return fail(c, error);
    }
  });
}
