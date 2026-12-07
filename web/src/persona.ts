// 助手面板里「人格 / 工作笔记」两张卡的纯逻辑：字数条、版本来源的说法、历史版本排序。
// 接口见 server/src/router-persona.ts，契约在 shared/persona.ts。
import { countNotesChars, type NotesHistorySummary, type NotesSource } from "../../shared/persona.ts";
import type { AssistantTopicSummary, GroupSummary } from "../../shared/types.ts";
import { t } from "../../shared/i18n.ts";

/** 字数条的颜色：到 warnAt（1800）变黄，超上限变红。 */
export type NotesTone = "ok" | "warn" | "over";

export interface NotesMeter {
  chars: number;
  max: number;
  /** 进度条宽度，0–100（超上限时也封顶在 100）。 */
  percent: number;
  tone: NotesTone;
}

export function notesMeter(chars: number, max: number, warnAt: number): NotesMeter {
  const safeMax = max > 0 ? max : 1;
  const percent = Math.max(0, Math.min(100, Math.round((chars / safeMax) * 100)));
  const tone: NotesTone = chars > safeMax ? "over" : chars >= warnAt ? "warn" : "ok";
  return { chars, max, percent, tone };
}

/** 按服务端规则数「字」（一个 emoji 算一个字），和提示词里的上限一致。 */
export function countNotes(text: string): number {
  return countNotesChars(text);
}

/**
 * 这一版是谁写的、在哪写的：
 * - 任务：任务 t-xxxx（点得开）
 * - 对话：对话「话题名」/「群名」，没有名字就笼统说
 * - 用户改的（含回滚）：你改的
 */
export function notesSourceText(source: NotesSource | undefined, groups: GroupSummary[], topics: AssistantTopicSummary[]): string {
  if (!source || source.kind === "manual") return t("你改的");
  if (source.kind === "job") return source.id ? t("任务 {id}", { id: source.id }) : t("任务");
  const id = source.id ?? "";
  if (id.startsWith("group:")) {
    const group = groups.find((item) => item.id === id.slice("group:".length));
    return group ? t("对话「{name}」", { name: group.name }) : t("群对话");
  }
  if (id.startsWith("topic:")) {
    const topic = topics.find((item) => item.id === id.slice("topic:".length));
    return topic ? t("对话「{name}」", { name: topic.name }) : t("话题对话");
  }
  return t("和它的对话");
}

/**
 * 历史版本从新到旧：最近的改法最可能是想恢复的那一版。
 * 服务端本来就是新的在前（server/src/working-notes.ts 的 readNotesHistory），这里按时间排一遍，
 * 顺序反了也不会显示错。
 */
export function historyNewestFirst(history: NotesHistorySummary[]): NotesHistorySummary[] {
  return [...history].sort((a, b) => b.at.localeCompare(a.at));
}

/** 空笔记、没写过：卡片上显示一句解释，不显示一个空框。 */
export function notesPlaceholder(): string {
  return t("还没有工作笔记。助手做任务时会把摸索出来的做法记在这里，你也可以让它把某次的做法记下来。");
}
