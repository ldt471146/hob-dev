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
import { SessionError } from "./sessions.ts";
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

/**
 * 会话位置：单聊（都不填）、助手话题（topicId）、群里的成员会话（groupId）。
 * 两个都给了 400；话题 id 不合法 400、话题不存在 404；群不存在 404；助手不在群里 400。
 */
function placeOfRequest(runtime: HobRuntime, assistantId: string, raw: Record<string, unknown>): Place {
  const groupId = typeof raw.groupId === "string" && raw.groupId !== "" ? raw.groupId : undefined;
  if (raw.groupId !== undefined && raw.groupId !== null && raw.groupId !== "" && !groupId) throw new ContextError(400, "CONTEXT_BAD_GROUP", t("群 id 不合法。"));
  const topicId = raw.topicId;
  const hasTopic = !(topicId === undefined || topicId === null || topicId === "");
  if (groupId && hasTopic) throw new ContextError(400, "CONTEXT_PLACE_CONFLICT", t("不能同时指定话题和群。"));
  // 单聊里的哪一段对话；助手话题和群成员这轮不拆会话，带了也不认（免得以为看的是另一段）
  const sessionId = typeof raw.sessionId === "string" && raw.sessionId !== "" ? raw.sessionId : undefined;
  if (raw.sessionId !== undefined && raw.sessionId !== null && raw.sessionId !== "" && !sessionId) throw new ContextError(400, "CONTEXT_BAD_SESSION", t("会话 id 不合法。"));
  if (groupId) {
    const group = runtime.store.group(groupId);
    if (!group) throw new ContextError(404, "CONTEXT_GROUP_NOT_FOUND", t("群不存在"));
    if (!group.members.includes(assistantId)) throw new ContextError(400, "CONTEXT_NOT_MEMBER", t("这个助手不在群里。"));
    return { groupId };
  }
  if (hasTopic) {
    if (!isValidTopicId(topicId)) throw new ContextError(400, "CONTEXT_BAD_TOPIC", t("话题 id 不合法。"));
    if (!runtime.store.assistantTopic(assistantId, topicId)) throw new ContextError(404, "CONTEXT_TOPIC_NOT_FOUND", t("话题不存在。"));
    return { topicId };
  }
  if (!sessionId) return {};
  // 未知会话 404、归档的也允许看用量（只是不能整理 / 清空，router 里再挡 409）
  let meta;
  try {
    meta = runtime.sessions.require({ assistantId }, sessionId, { allowArchived: true });
  } catch (error) {
    if (error instanceof SessionError) throw new ContextError(error.status, error.code, error.message);
    throw error;
  }
  return meta.isDefault ? {} : { sessionId: meta.id };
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
      const place = placeOfRequest(runtime, id, { topicId: c.req.query("topicId"), groupId: c.req.query("groupId"), sessionId: c.req.query("sessionId") });
      return c.json(await runtime.router.contextUsage(id, place), 200, NO_STORE);
    } catch (error) {
      return mapError(c, error);
    }
  });

  // 群的整体视图：每个成员各有一份上下文，时间线只用于显示（不是共享上下文占用）
  app.get("/api/groups/:id/context", async (c) => {
    try {
      return c.json(await runtime.router.groupContext(c.req.param("id")), 200, NO_STORE);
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
