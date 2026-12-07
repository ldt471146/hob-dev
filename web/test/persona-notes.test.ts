import { describe, expect, it } from "vitest";
import type { AssistantTopicSummary, GroupSummary } from "../../shared/types.ts";
import type { NotesHistorySummary } from "../../shared/persona.ts";
import { countNotes, historyNewestFirst, notesMeter, notesPlaceholder, notesSourceText } from "../src/persona.ts";

const group = (id: string, name: string): GroupSummary => ({ id, name, purpose: "", ownerId: "hob", members: ["hob"], createdAt: "2026-01-01", unread: 0, busy: [] }) as unknown as GroupSummary;
const topic = (id: string, name: string): AssistantTopicSummary => ({ id, assistantId: "hob", name, createdAt: "2026-01-01", createdBy: "user", unread: 0, busy: false }) as unknown as AssistantTopicSummary;
const version = (at: string, chars = 100): NotesHistorySummary => ({ at, reason: "改了", source: { kind: "manual" }, chars });

describe("工作笔记字数条", () => {
  it("没到 1800 是正常色，1800 起变黄，超上限变红", () => {
    expect(notesMeter(1200, 2000, 1800)).toEqual({ chars: 1200, max: 2000, percent: 60, tone: "ok" });
    expect(notesMeter(1799, 2000, 1800).tone).toBe("ok");
    expect(notesMeter(1800, 2000, 1800).tone).toBe("warn");
    expect(notesMeter(2000, 2000, 1800).tone).toBe("warn");
    expect(notesMeter(2100, 2000, 1800).tone).toBe("over");
  });

  it("进度条封顶 100，空笔记是 0", () => {
    expect(notesMeter(0, 2000, 1800).percent).toBe(0);
    expect(notesMeter(2100, 2000, 1800).percent).toBe(100);
    expect(notesMeter(500, 2000, 1800).percent).toBe(25);
  });

  it("按字符数，一个 emoji 算一个字", () => {
    expect(countNotes("abc")).toBe(3);
    expect(countNotes("👍👍")).toBe(2);
    expect(countNotes("")).toBe(0);
  });

  it("空笔记给一句解释，不显示空框", () => {
    expect(notesPlaceholder()).toContain("还没有工作笔记");
  });
});

describe("历史版本的来源", () => {
  const groups = [group("g-dev", "开发群")];
  const topics = [topic("tp-notes", "第三章读书笔记")];

  it("任务带 id，对话说名字，用户改的说你改的", () => {
    expect(notesSourceText({ kind: "job", id: "t-abc" }, groups, topics)).toBe("任务 t-abc");
    expect(notesSourceText({ kind: "job" }, groups, topics)).toBe("任务");
    expect(notesSourceText({ kind: "chat", id: "group:g-dev" }, groups, topics)).toBe("对话「开发群」");
    expect(notesSourceText({ kind: "chat", id: "topic:tp-notes" }, groups, topics)).toBe("对话「第三章读书笔记」");
    expect(notesSourceText({ kind: "chat" }, groups, topics)).toBe("和它的对话");
    expect(notesSourceText({ kind: "manual" }, groups, topics)).toBe("你改的");
    expect(notesSourceText(undefined, groups, topics)).toBe("你改的");
  });

  it("群或话题已经不在了也不报错", () => {
    expect(notesSourceText({ kind: "chat", id: "group:g-gone" }, groups, topics)).toBe("群对话");
    expect(notesSourceText({ kind: "chat", id: "topic:tp-gone" }, groups, topics)).toBe("话题对话");
  });

  it("历史版本从新到旧排，最近的在前（服务端已经是新的在前，再排一次也不变）", () => {
    const older = version("2026-01-01T00:00:00Z");
    const newer = version("2026-01-02T00:00:00Z");
    expect(historyNewestFirst([older, newer]).map((entry) => entry.at)).toEqual([newer.at, older.at]);
    expect(historyNewestFirst([newer, older]).map((entry) => entry.at)).toEqual([newer.at, older.at]);
    expect(historyNewestFirst([])).toEqual([]);
  });
});
