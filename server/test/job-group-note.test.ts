// 群里的任务结果回流时，往任务所属助手在这个群的会话里写的那条精简记录：
// 格式、长度上限、同一任务同一轮只写一次、写失败不影响结果回流。
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { JOB_RESULT_NOTE_MAX, jobResultNote } from "../src/jobs.ts";
import { call, makeHob, text, waitFor } from "./helpers.ts";

type Hob = ReturnType<typeof makeHob>;

/** 成员在这个群里的会话条目（会话文件还没建时是空的）。 */
function entriesOf(hob: Hob, gid: string, assistantId: string): { type?: string; customType?: string; content?: unknown; details?: unknown }[] {
  const file = hob.runtime.store.groupMemberFile(gid, assistantId);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type?: string; customType?: string; content?: unknown; details?: unknown });
}

/** 那条记录本身（去掉前面的时间块和 [hob-event] 标记）。 */
function noteText(entry: { content?: unknown }): string {
  const raw = typeof entry.content === "string" ? entry.content : "";
  return raw.split("[hob-event] ").at(-1) ?? "";
}

function groupNotes(hob: Hob, gid: string, assistantId: string): { content: string; marker?: string }[] {
  return entriesOf(hob, gid, assistantId)
    .filter((entry) => entry.type === "custom_message" && entry.customType === "hob.context")
    .map((entry) => ({ content: noteText(entry), marker: (entry.details as { jobNote?: string } | undefined)?.jobNote }))
    .filter((entry) => entry.content.includes("你在本群提交了任务"));
}

describe("群任务结果的精简记录", () => {
  it("格式：交了什么任务、结论是什么", () => {
    expect(jobResultNote({ title: "整理资料" }, "done", "整理完了，删了 3 个旧报告。")).toBe("你在本群提交了任务「整理资料」：整理完了，删了 3 个旧报告。");
  });

  it("没有结论时写状态和原因，不写空话", () => {
    expect(jobResultNote({ title: "查库" }, "stuck", undefined, "等不到数据库")).toBe("你在本群提交了任务「查库」：受阻（等不到数据库）");
    expect(jobResultNote({ title: "查库" }, "failed")).toBe("你在本群提交了任务「查库」：失败");
  });

  it("多行长结果压成一行，最多 200 字，截断带省略号", () => {
    const note = jobResultNote({ title: "整理资料" }, "done", `第一行\n\n第二行${"字".repeat(500)}`);
    expect(note).not.toContain("\n");
    expect([...note].length).toBe(JOB_RESULT_NOTE_MAX);
    expect(note.startsWith("你在本群提交了任务「整理资料」：第一行 第二行")).toBe(true);
    expect(note.endsWith("…")).toBe(true);
  });

  it("标题本身就超长也不越界", () => {
    const note = jobResultNote({ title: "标".repeat(300) }, "done", "结论");
    expect([...note].length).toBe(JOB_RESULT_NOTE_MAX);
    expect(note.endsWith("…")).toBe(true);
  });

  it("任务在群里做完：结果回流后，这个成员的群会话里多一条记录，同一轮不重复写", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, id: "ops", name: "服务器", primary: false, pinned: false });
      const group = hob.runtime.groups.create({ name: "资料群", purpose: "整理资料", ownerId: "hob", members: ["hob", "ops"] });
      // 结果事件回给派活的 hob，ops 的群会话里只该多出那一条记录
      hob.faux.setResponses([call("report", { outcome: "done", result: "整理完了，删了 3 个旧报告。" }), text("好")]);
      hob.faux.appendResponses([text("收到。")]);
      const job = await hob.runtime.jobs.start("ops", { title: "整理资料", instruction: "整理资料", groupId: group.id, startedBy: "hob" });
      await waitFor(() => hob.runtime.store.job(job.id)?.status === "done");
      await waitFor(() => groupNotes(hob, group.id, "ops").length === 1);

      const [note] = groupNotes(hob, group.id, "ops");
      expect(note!.content).toBe("你在本群提交了任务「整理资料」：整理完了，删了 3 个旧报告。");
      expect([...note!.content].length).toBeLessThanOrEqual(JOB_RESULT_NOTE_MAX);
      // 去重标记跟着条目存着：重启后靠它认出「这一轮已经记过了」
      expect(note!.marker).toBe(`${job.id}#0`);

      // 同一任务同一轮再记一次：不写第二条
      expect(await hob.runtime.router.rememberJobResult("ops", group.id, job.id, 0, "你在本群提交了任务「整理资料」：重复")).toBe(false);
      expect(groupNotes(hob, group.id, "ops")).toHaveLength(1);

      // 进程重启后内存里没有标记：靠会话条目里存的 jobNote 认出来，不重复写
      (hob.runtime.router as unknown as { jobNotes: Set<string> }).jobNotes.clear();
      expect(await hob.runtime.router.rememberJobResult("ops", group.id, job.id, 0, "你在本群提交了任务「整理资料」：重启后的重复")).toBe(false);
      expect(groupNotes(hob, group.id, "ops")).toHaveLength(1);
      // 续做的下一轮是另一条（round 变了）
      expect(await hob.runtime.router.rememberJobResult("ops", group.id, job.id, 1, "你在本群提交了任务「整理资料」：第 2 轮")).toBe(true);
      expect(groupNotes(hob, group.id, "ops")).toHaveLength(2);

      // 它确实进了这个成员的会话上下文（不是只写了个文件）
      const usage = await hob.runtime.router.contextUsage("ops", { groupId: group.id });
      expect(usage.messages).toBeGreaterThanOrEqual(1);
    } finally { hob.close(); }
  });

  it("已经不在群里的成员：不往它的单聊会话里写", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, id: "ops", name: "服务器", primary: false, pinned: false });
      const group = hob.runtime.groups.create({ name: "资料群", purpose: "整理资料", ownerId: "hob", members: ["hob"] });
      expect(await hob.runtime.router.rememberJobResult("ops", group.id, "t-x", 0, "你在本群提交了任务「X」：完成")).toBe(false);
      expect(existsSync(hob.runtime.store.groupMemberFile(group.id, "ops"))).toBe(false);
      expect(entriesOf(hob, group.id, "hob")).toHaveLength(0);
      // 单聊那份也没被写进东西
      const single = hob.runtime.store.routerFile("ops");
      expect(existsSync(single) ? readFileSync(single, "utf8") : "").not.toContain("你在本群提交了任务");
    } finally { hob.close(); }
  });

  it("记录写不进去也不影响任务结果回流", async () => {
    const hob = makeHob({}, { memory: "off" });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("hob")!, id: "ops", name: "服务器", primary: false, pinned: false });
      const group = hob.runtime.groups.create({ name: "资料群", purpose: "整理资料", ownerId: "hob", members: ["hob", "ops"] });
      vi.spyOn(hob.runtime.router, "rememberJobResult").mockRejectedValue(new Error("磁盘满了"));
      const event = vi.spyOn(hob.runtime.router, "event");
      hob.faux.setResponses([call("report", { outcome: "done", result: "做完了。" }), text("好")]);
      hob.faux.appendResponses([text("收到。")]);
      const job = await hob.runtime.jobs.start("ops", { title: "整理资料", instruction: "整理资料", groupId: group.id, startedBy: "hob" });
      await waitFor(() => hob.runtime.store.job(job.id)?.status === "done");
      // 结果照旧送到群里
      await waitFor(() => event.mock.calls.length > 0);
      expect(hob.runtime.store.job(job.id)?.summary).toBe("做完了。");
      await waitFor(() => errors.mock.calls.some((call) => String(call[0]).includes("记进群会话失败")));
    } finally {
      errors.mockRestore();
      hob.close();
    }
  });
});
