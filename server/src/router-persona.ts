// 人格（persona）和工作笔记（workingNotes）的 HTTP 接口：
//   GET   /api/assistants/:id/persona           看人格、工作笔记和版本列表
//   PATCH /api/assistants/:id/persona           body {persona?, workingNotes?}（仅用户；人格锁定，助手自己的工具改不了）
//   POST  /api/assistants/:id/notes/rollback    body {at} 恢复到该版本
// 写操作沿用 Cookie + 自定义请求头 + 同源校验（和分享包、社区市场、上下文、清理同一套守卫）。
import type { Context, Hono } from "hono";
import {
  PERSONA_WRITE_HEADER,
  PERSONA_WRITE_HEADER_VALUE,
  WORKING_NOTES_MAX_CHARS,
  WORKING_NOTES_WARN_CHARS,
  checkWorkingNotes,
  personaChange,
  personaOf,
  type PersonaView,
} from "../../shared/persona.ts";
import { t } from "../../shared/i18n.ts";
import type { Assistant } from "../../shared/types.ts";
import { writeGuard } from "./router-write-guard.ts";
import type { HobRuntime } from "./runtime.ts";
import { NotesError, notesHistorySummaries, rollbackWorkingNotes, workingNotesOf, writeWorkingNotes } from "./working-notes.ts";

const NO_STORE = { "cache-control": "no-store" };

/** 写操作准入：Cookie 之外再要自定义请求头，有 Origin 就比对完整同源（实现在 router-write-guard.ts）。 */
function guard(c: Context): Response | null {
  return writeGuard(c, {
    header: PERSONA_WRITE_HEADER,
    value: PERSONA_WRITE_HEADER_VALUE,
    code: "PERSONA_FORBIDDEN",
    missingMessage: t("缺少人格写入标记，请求被拒绝。"),
    originMessage: t("写入来源不对，请求被拒绝。"),
  });
}

function view(runtime: HobRuntime, assistant: Assistant): PersonaView {
  return {
    persona: personaOf(assistant),
    workingNotes: workingNotesOf(assistant),
    notesHistory: notesHistorySummaries(runtime.home, assistant.id),
    maxChars: WORKING_NOTES_MAX_CHARS,
    warnAt: WORKING_NOTES_WARN_CHARS,
    locked: true,
  };
}

function fail(c: Context, status: number, code: string, error: string) {
  return c.json({ error, code }, status as 400, NO_STORE);
}

function mapError(c: Context, error: unknown) {
  if (error instanceof NotesError) return fail(c, error.status, error.code, error.message);
  return fail(c, 500, "PERSONA_FAILED", error instanceof Error ? error.message : String(error));
}

async function readBody(c: Context): Promise<Record<string, unknown> | null> {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

export function mountAssistantPersonaRoutes(app: Hono, runtime: HobRuntime): void {
  const { store, bus } = runtime;

  app.get("/api/assistants/:id/persona", (c) => {
    const assistant = store.assistant(c.req.param("id"));
    if (!assistant) return fail(c, 404, "PERSONA_NOT_FOUND", t("助手不存在"));
    return c.json(view(runtime, assistant), 200, NO_STORE);
  });

  app.patch("/api/assistants/:id/persona", async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    const assistant = store.assistant(c.req.param("id"));
    if (!assistant) return fail(c, 404, "PERSONA_NOT_FOUND", t("助手不存在"));
    const body = await readBody(c);
    if (!body) return fail(c, 400, "PERSONA_BAD_REQUEST", t("人格必须是文字。"));
    if (body.persona === undefined && body.workingNotes === undefined) {
      return fail(c, 400, "PERSONA_BAD_REQUEST", t("没有要改的项：填 persona 或 workingNotes。"));
    }
    if (body.persona !== undefined && typeof body.persona !== "string") {
      return fail(c, 400, "PERSONA_BAD_REQUEST", t("人格必须是文字。"));
    }
    if (body.workingNotes !== undefined && typeof body.workingNotes !== "string") {
      return fail(c, 400, "PERSONA_BAD_REQUEST", t("工作笔记必须是文字。"));
    }
    // 先写工作笔记（带版本），再写人格：人格写失败时笔记已经存好，重试一次就行
    if (typeof body.workingNotes === "string") {
      const checked = checkWorkingNotes(body.workingNotes.trim());
      if (!checked.ok) return fail(c, 400, "NOTES_TOO_LONG", checked.error);
      try {
        writeWorkingNotes(store, assistant.id, { notes: body.workingNotes, reason: t("用户修改了工作笔记"), source: { kind: "manual" } });
      } catch (error) {
        return mapError(c, error);
      }
    }
    if (typeof body.persona === "string") {
      const latest = store.assistant(assistant.id);
      if (!latest) return fail(c, 404, "PERSONA_NOT_FOUND", t("助手不存在"));
      // 清空时 instructions 一起清掉，不然读的时候会回落到旧说明，重启迁移还会再写回 persona
      const change = personaChange(body.persona);
      const nextInstructions = "instructions" in change ? change.instructions : latest.instructions;
      if (latest.persona !== change.persona || latest.instructions !== nextInstructions) store.saveAssistant({ ...latest, ...change });
    }
    bus.emit({ type: "profile", assistantId: assistant.id });
    const latest = store.assistant(assistant.id);
    if (!latest) return fail(c, 404, "PERSONA_NOT_FOUND", t("助手不存在"));
    return c.json(view(runtime, latest), 200, NO_STORE);
  });

  app.post("/api/assistants/:id/notes/rollback", async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    const assistant = store.assistant(c.req.param("id"));
    if (!assistant) return fail(c, 404, "PERSONA_NOT_FOUND", t("助手不存在"));
    const body = await readBody(c);
    const at = typeof body?.at === "string" ? body.at.trim() : "";
    if (!at) return fail(c, 400, "PERSONA_BAD_REQUEST", t("回滚版本无效。"));
    try {
      rollbackWorkingNotes(store, assistant.id, at);
    } catch (error) {
      return mapError(c, error);
    }
    bus.emit({ type: "profile", assistantId: assistant.id });
    const latest = store.assistant(assistant.id);
    if (!latest) return fail(c, 404, "PERSONA_NOT_FOUND", t("助手不存在"));
    return c.json(view(runtime, latest), 200, NO_STORE);
  });
}
