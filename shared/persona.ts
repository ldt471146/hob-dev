// 人格（persona）和工作笔记（workingNotes）：两边共用的常量、类型和纯函数。
// persona 是用户写的「你是谁、什么语气、什么情况下先停下来问」，锁定，助手自己的工具不能改；
// workingNotes 是助手自己积累的做法，2000 字上限，每次改动留一份版本（assistants/<id>/notes-history/）。
import { t } from "./i18n.ts";
import type { Assistant } from "./types.ts";

/** 工作笔记的字数上限：按字符（code point）算，超出必须合并精简后再写。 */
export const WORKING_NOTES_MAX_CHARS = 2000;
/** 前端字数条从多少字开始变黄。 */
export const WORKING_NOTES_WARN_CHARS = 1800;
/** 工作笔记的历史版本最多留几份。 */
export const NOTES_HISTORY_LIMIT = 30;

/** 写操作要带的请求头：Cookie 之外再要一个自定义头，挡掉跨站表单。 */
export const PERSONA_WRITE_HEADER = "X-Hob-Persona-Request";
export const PERSONA_WRITE_HEADER_VALUE = "1";

/** 这次改动是谁做的：任务、对话，还是用户自己。 */
export type NotesSourceKind = "job" | "chat" | "manual";

export interface NotesSource {
  kind: NotesSourceKind;
  /** 任务 id；对话是会话位置（group:<id> / topic:<id>）；用户改的不填。 */
  id?: string;
}

/** 一份历史版本：前后两份都在，前端可以自己算 diff。 */
export interface NotesHistoryEntry {
  notes: string;
  previous?: string;
  source: NotesSource;
  reason: string;
  at: string; // ISO 时间，也是回滚时要传的版本标识
}

/** GET /api/assistants/:id/persona 里列出的版本摘要。 */
export interface NotesHistorySummary {
  at: string;
  reason: string;
  source: NotesSource;
  chars: number;
}

/** GET /api/assistants/:id/persona 的响应。 */
export interface PersonaView {
  persona: string;
  workingNotes: string;
  notesHistory: NotesHistorySummary[];
  /** 工作笔记字数上限，前端画字数条用。 */
  maxChars: number;
  /** 到多少字开始提醒（变黄）。 */
  warnAt: number;
  /** 人格锁定：助手自己的工具改不了，只有用户能改。 */
  locked: true;
}

/** 字数按字符算（一个 emoji 算一个字），和界面上数的「字」一致。 */
export function countNotesChars(text: string): number {
  return [...text].length;
}

/**
 * 这个人格是什么：persona 是权威字段；旧档案只有 instructions，
 * 迁移之前（或者从旧包导入的助手）读的时候回落到它，两段不会同时进提示词。
 * 回落只对「从没迁移过」的助手有意义：用户清空人格时 instructions 会一起清掉
 * （见 personaChange），所以清空过的助手这里拿到的就是空。
 */
export function personaOf(assistant: Pick<Assistant, "persona" | "instructions"> | undefined): string {
  const persona = assistant?.persona?.trim();
  if (persona) return persona;
  return assistant?.instructions?.trim() ?? "";
}

/**
 * 用户把人格改成 text 时要写进档案的字段。
 * 清空时 instructions 一起清掉：personaOf 会在 persona 为空时回落到 instructions，
 * 只清 persona 的话老助手的人格会被旧 instructions 顶回来，启动迁移还会把它再写回 persona。
 * 写成非空人格时不动 instructions（老导出还读它，见 store.migrateAssistantPersonas）。
 */
export function personaChange(text: string): Pick<Assistant, "persona" | "instructions"> {
  const persona = text.trim();
  if (persona) return { persona };
  return { persona: undefined, instructions: undefined };
}

/** 超上限时的错误文案：说清现在多少字，要求先合并精简。 */
export function notesTooLongError(chars: number): string {
  return t("工作笔记最多 {max} 字，这份有 {chars} 字。先把重复的合并、过时的删掉，精简到 {max} 字以内再写。", { max: WORKING_NOTES_MAX_CHARS, chars });
}

/** 写之前的校验：超了就不写，返回错误文案。 */
export function checkWorkingNotes(text: string): { ok: true } | { ok: false; chars: number; error: string } {
  const chars = countNotesChars(text);
  if (chars <= WORKING_NOTES_MAX_CHARS) return { ok: true };
  return { ok: false, chars, error: notesTooLongError(chars) };
}
