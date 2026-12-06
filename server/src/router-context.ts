// 助手上下文的 HTTP 接口：看用量、手动整理（压缩）、清空（默认留一条摘要）。
// 鉴权沿用 /api/* 的 hob 签名 Cookie；写操作再要一个自定义请求头并核对同源，挡掉跨站表单。
// 业务实现在 router.ts（contextUsage / compactContext / resetContext），这里只管协议。
import type { Context, Hono } from "hono";
import {
  CONTEXT_RESET_CONFIRM,
  CONTEXT_WRITE_HEADER,
  CONTEXT_WRITE_HEADER_VALUE,
  type ResetContextRequest,
} from "../../shared/context.ts";
import { t } from "../../shared/i18n.ts";
import type { Place } from "../../shared/types.ts";
import { ContextError } from "./context-usage.ts";
import { isValidTopicId } from "./place.ts";
import { writeGuard } from "./router-write-guard.ts";
import type { HobRuntime } from "./runtime.ts";

const NO_STORE = { "cache-control": "no-store" };

function fail(c: Context, status: number, code: string, error: string) {
  return c.json({ error, code }, status as 400, NO_STORE);
}

/** 写操作准入：Cookie 之外再要自定义请求头，有 Origin 就比对完整同源（实现在 router-write-guard.ts）。 */
function guard(c: Context): Response | null {
  return writeGuard(c, {
    header: CONTEXT_WRITE_HEADER,
    value: CONTEXT_WRITE_HEADER_VALUE,
    code: "CONTEXT_FORBIDDEN",
    missingMessage: t("缺少上下文写入标记，请求被拒绝。"),
    originMessage: t("写入来源不对，请求被拒绝。"),
  });
}

function mapError(c: Context, error: unknown) {
  if (error instanceof ContextError) return fail(c, error.status, error.code, error.message);
  return fail(c, 500, "CONTEXT_FAILED", error instanceof Error ? error.message : String(error));
}

/** 会话位置：只支持单聊和助手话题；话题 id 不合法 400、话题不存在 404、群会话 400。 */
function placeOfRequest(runtime: HobRuntime, assistantId: string, raw: Record<string, unknown>): Place {
  if (raw.groupId !== undefined) throw new ContextError(400, "CONTEXT_UNSUPPORTED", t("群会话的上下文要按成员分开处理，这里不支持。"));
  const topicId = raw.topicId;
  if (topicId === undefined || topicId === null || topicId === "") return {};
  if (!isValidTopicId(topicId)) throw new ContextError(400, "CONTEXT_BAD_TOPIC", t("话题 id 不合法。"));
  if (!runtime.store.assistantTopic(assistantId, topicId)) throw new ContextError(404, "CONTEXT_TOPIC_NOT_FOUND", t("话题不存在。"));
  return { topicId };
}

async function readBody(c: Context): Promise<Record<string, unknown> | null> {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

export function mountAssistantContextRoutes(app: Hono, runtime: HobRuntime): void {
  // 当前上下文用量（消息条数、估算 token、压缩次数、模型和窗口）
  app.get("/api/assistants/:id/context", async (c) => {
    const id = c.req.param("id");
    if (!runtime.store.assistant(id)) return fail(c, 404, "CONTEXT_NOT_FOUND", t("助手不存在"));
    try {
      const place = placeOfRequest(runtime, id, { topicId: c.req.query("topicId"), groupId: c.req.query("groupId") });
      return c.json(await runtime.router.contextUsage(id, place), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 手动整理一次上下文：正在回复 / 正在整理时 409
  app.post("/api/assistants/:id/compact", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const id = c.req.param("id");
    if (!runtime.store.assistant(id)) return fail(c, 404, "CONTEXT_NOT_FOUND", t("助手不存在"));
    const body = await readBody(c);
    if (!body) return fail(c, 400, "CONTEXT_BAD_REQUEST", t("请求体必须是 JSON 对象。"));
    try {
      const place = placeOfRequest(runtime, id, body);
      return c.json(await runtime.router.compactContext(id, place), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 清空上下文：破坏性操作，请求体必须带 confirm: "reset"
  app.post("/api/assistants/:id/context/reset", async (c) => {
    const blocked = guard(c);
    if (blocked) return blocked;
    const id = c.req.param("id");
    if (!runtime.store.assistant(id)) return fail(c, 404, "CONTEXT_NOT_FOUND", t("助手不存在"));
    const body = (await readBody(c)) as ResetContextRequest | null;
    if (!body) return fail(c, 400, "CONTEXT_BAD_REQUEST", t("请求体必须是 JSON 对象。"));
    if (body.confirm !== CONTEXT_RESET_CONFIRM) {
      return fail(c, 400, "CONTEXT_CONFIRM_REQUIRED", t("清空上下文会丢掉全部对话，请求体要带 confirm: \"reset\"。"));
    }
    if (body.keepSummary !== undefined && typeof body.keepSummary !== "boolean") {
      return fail(c, 400, "CONTEXT_BAD_REQUEST", t("keepSummary 只能是 true 或 false。"));
    }
    try {
      const place = placeOfRequest(runtime, id, body as Record<string, unknown>);
      return c.json(await runtime.router.resetContext(id, { keepSummary: body.keepSummary }, place), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });
}
