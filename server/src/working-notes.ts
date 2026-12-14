// 工作笔记（workingNotes）的存储与版本：
// 写 assistants/<id>/profile.json 的 workingNotes，同时把 {notes, previous, source, reason, at}
// 存成 assistants/<id>/notes-history/<时间戳>.json，只留最近 30 份；回滚就是把某个版本的内容再写一遍。
// persona 不在这里写：人格锁定，只有用户走 /api/assistants/:id/persona 能改。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { renameSyncWithRetry } from "./fs-retry.ts";
import { dirname, join } from "node:path";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  NOTES_HISTORY_LIMIT,
  WORKING_NOTES_MAX_CHARS,
  checkWorkingNotes,
  countNotesChars,
  notesTooLongError,
  type NotesHistoryEntry,
  type NotesHistorySummary,
  type NotesSource,
} from "../../shared/persona.ts";
import type { Assistant } from "../../shared/types.ts";
import { assistantDir } from "./config.ts";
import type { HobRuntime } from "./runtime.ts";
import type { Store } from "./store.ts";

type Tool = ToolDefinition<any, any>;

/** 带 HTTP 状态和稳定错误码的失败：接口和工具都按它回话。 */
export class NotesError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "NotesError";
  }
}

export function notesHistoryDir(home: string, assistantId: string): string {
  return join(assistantDir(home, assistantId), "notes-history");
}

/** 现在的工作笔记：没写过就是空串。 */
export function workingNotesOf(assistant: Assistant | undefined): string {
  return assistant?.workingNotes?.trim() ?? "";
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSyncWithRetry(tmp, path);
}

/** ISO 时间做成文件名：2026-12-07T09:12:34.567Z → 2026-12-07T09-12-34-567Z.json（按文件名排序就是按时间）。 */
function fileStem(at: string): string {
  return at.replace(/[:.]/g, "-");
}

/** 同一毫秒里写两次也不能覆盖：撞了就在后面加 -2、-3。 */
function historyPath(dir: string, at: string): string {
  const stem = fileStem(at);
  let path = join(dir, `${stem}.json`);
  for (let n = 2; existsSync(path); n += 1) path = join(dir, `${stem}-${n}.json`);
  return path;
}

function readEntry(path: string): NotesHistoryEntry | undefined {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<NotesHistoryEntry> | null;
    if (!raw || typeof raw.at !== "string" || typeof raw.notes !== "string") return undefined;
    const source = raw.source && typeof raw.source.kind === "string" ? raw.source : { kind: "manual" as const };
    return {
      notes: raw.notes,
      ...(typeof raw.previous === "string" ? { previous: raw.previous } : {}),
      source,
      reason: typeof raw.reason === "string" ? raw.reason : "",
      at: raw.at,
    };
  } catch {
    return undefined;
  }
}

/** 目录里的版本，按时间从旧到新；坏文件跳过，不影响别的版本。 */
function listHistory(dir: string): { file: string; entry: NotesHistoryEntry }[] {
  if (!existsSync(dir)) return [];
  const items: { file: string; entry: NotesHistoryEntry }[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const entry = readEntry(join(dir, file));
    if (entry) items.push({ file, entry });
  }
  return items.sort((a, b) => a.entry.at.localeCompare(b.entry.at) || a.file.localeCompare(b.file));
}

/** 全部历史版本，新的在前。 */
export function readNotesHistory(home: string, assistantId: string): NotesHistoryEntry[] {
  return listHistory(notesHistoryDir(home, assistantId)).reverse().map(({ entry }) => entry);
}

/** 版本摘要：列表页只要时间、原因、来源和字数，不把整份笔记带过去。 */
export function notesHistorySummaries(home: string, assistantId: string): NotesHistorySummary[] {
  return readNotesHistory(home, assistantId).map((entry) => ({
    at: entry.at,
    reason: entry.reason,
    source: entry.source,
    chars: countNotesChars(entry.notes),
  }));
}

/** 只留最近 30 份：按版本时间从旧到新删（同一毫秒的多份按文件名）。 */
function pruneHistory(dir: string): void {
  const items = listHistory(dir);
  for (const { file } of items.slice(0, Math.max(0, items.length - NOTES_HISTORY_LIMIT))) {
    rmSync(join(dir, file), { force: true });
  }
}

export interface WriteNotesOptions {
  notes: string;
  reason: string;
  source: NotesSource;
}

export interface WriteNotesResult {
  /** 没变化时不写盘、不留版本。 */
  changed: boolean;
  notes: string;
  chars: number;
  /** 这一版的版本标识（就是 at），回滚时用它。 */
  at?: string;
}

/**
 * 写工作笔记：校验 2000 字上限 → 存版本 → 改 profile → 清到 30 份。
 * 超上限直接抛 NotesError(400)，一个字节都不写。
 */
export function writeWorkingNotes(store: Store, assistantId: string, options: WriteNotesOptions): WriteNotesResult {
  const assistant = store.assistant(assistantId);
  if (!assistant) throw new NotesError(404, "PERSONA_NOT_FOUND", "助手不存在");
  const notes = options.notes.trim();
  const checked = checkWorkingNotes(notes);
  if (!checked.ok) throw new NotesError(400, "NOTES_TOO_LONG", checked.error);
  const previous = workingNotesOf(assistant);
  const chars = countNotesChars(notes);
  if (notes === previous) return { changed: false, notes, chars };
  const dir = notesHistoryDir(store.home, assistantId);
  mkdirSync(dir, { recursive: true });
  // 版本标识（at）严格递增：同一毫秒里连着写几次也不会撞，回滚按 at 找版本就不会有歧义
  const latestAt = listHistory(dir).at(-1)?.entry.at;
  let at = new Date().toISOString();
  if (latestAt && at <= latestAt) at = new Date(Date.parse(latestAt) + 1).toISOString();
  const entry: NotesHistoryEntry = {
    notes,
    ...(previous ? { previous } : {}),
    source: options.source,
    reason: options.reason.trim(),
    at,
  };
  writeJsonAtomic(historyPath(dir, at), entry);
  // 先存版本再改档案：中途出错最多多一份没生效的版本，不会丢旧内容
  store.saveAssistant({ ...assistant, workingNotes: notes || undefined });
  pruneHistory(dir);
  return { changed: true, notes, chars, at };
}

/** 回滚到某一版：把那一版的内容当成新的一次改动写一遍（source=manual），历史不删。 */
export function rollbackWorkingNotes(store: Store, assistantId: string, at: string): WriteNotesResult {
  const assistant = store.assistant(assistantId);
  if (!assistant) throw new NotesError(404, "PERSONA_NOT_FOUND", "助手不存在");
  const target = readNotesHistory(store.home, assistantId).find((entry) => entry.at === at);
  if (!target) throw new NotesError(404, "NOTES_VERSION_NOT_FOUND", `没有 ${at} 这个版本，可能已经超出最近 ${NOTES_HISTORY_LIMIT} 份。`);
  const checked = checkWorkingNotes(target.notes);
  if (!checked.ok) throw new NotesError(400, "NOTES_TOO_LONG", notesTooLongError(checked.chars));
  return writeWorkingNotes(store, assistantId, {
    notes: target.notes,
    reason: `回滚到 ${at} 的版本`,
    source: { kind: "manual" },
  });
}

function ok(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined };
}

function fail(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, isError: true };
}

/**
 * 助手和任务共用的 update_working_notes：整份替换工作笔记，自动存版本。
 * source 由调用方填：任务带 job id，对话带会话位置，用户自己改的走接口（manual）。
 */
export function workingNotesTool(runtime: HobRuntime, assistantId: string, source: NotesSource): Tool {
  return {
    name: "update_working_notes",
    label: "更新工作笔记",
    description: `把你积累的做法记进自己的工作笔记（整份替换，最多 ${WORKING_NOTES_MAX_CHARS} 字）。只写以后还会用上的做法：怎么查、怎么验证、踩过什么坑、用户纠正过什么。人格由用户设定，你改不了，这里也写不了人格。超字数先合并精简再写；每次改动都会留一份版本，用户可以在界面上回滚。`,
    parameters: Type.Object({
      notes: Type.String({ description: `整份工作笔记的新内容（不是追加）：把原来的内容和这次学到的合在一起，重复的合并、过时的删掉，最多 ${WORKING_NOTES_MAX_CHARS} 字。` }),
      reason: Type.String({ description: "这次改了什么、为什么改，一句话；会记进版本历史给用户看。" }),
    }),
    execute: async (_id, params: any) => {
      const reason = String(params.reason ?? "").trim();
      if (!reason) return fail("reason 不能为空：写一句这次改了什么、为什么改。");
      try {
        const result = writeWorkingNotes(runtime.store, assistantId, { notes: String(params.notes ?? ""), reason, source });
        if (!result.changed) return ok("工作笔记和现在一样，没有改动。");
        return ok(`已更新工作笔记（${result.chars}/${WORKING_NOTES_MAX_CHARS} 字），这一版存成 ${result.at}，用户可以在界面上回滚。`);
      } catch (error) {
        if (error instanceof NotesError) return fail(error.message);
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

/** 任务的版本来源：source 自动填当前 job。 */
export function registerWorkingNotesTool(runtime: HobRuntime, assistantId: string, jobId: string): Tool {
  return workingNotesTool(runtime, assistantId, { kind: "job", id: jobId });
}
