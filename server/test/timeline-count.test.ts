// 群时间线的条数统计：流式读、按 id 去重、按发言人分。
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { countTimeline } from "../src/timeline-count.ts";

const homes: string[] = [];
function file(lines: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "hob-timeline-"));
  homes.push(dir);
  const path = join(dir, "timeline.jsonl");
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  return path;
}
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("群时间线条数", () => {
  it("没有时间线文件时是 0", async () => {
    expect(await countTimeline(join(tmpdir(), "hob-没有这个文件", "timeline.jsonl"))).toEqual({ items: 0, bySpeaker: new Map() });
  });

  it("同 id 后写的覆盖前面的，只算一条；按发言人分开数", async () => {
    const path = file([
      { id: "g-1", kind: "user", speaker: "user", text: "在吗" },
      { id: "g-2", kind: "assistant", speaker: "dev", text: "", streaming: true },
      // 同一个 id 更新一次（说完以后整段再写一行）
      { id: "g-2", kind: "assistant", speaker: "dev", text: "在的" },
      { id: "g-3", kind: "job", speaker: "dev", jobId: "t-1" },
      { id: "g-4", kind: "job", speaker: "qa", jobId: "t-2" },
      { id: "g-5", kind: "note", speaker: "dev", text: "提示" },
      { id: "g-6", kind: "note", text: "系统提示，没有发言人" },
    ]);
    const counts = await countTimeline(path);
    expect(counts.items).toBe(6);
    expect(counts.bySpeaker.get("dev")).toBe(3);
    expect(counts.bySpeaker.get("qa")).toBe(1);
    expect(counts.bySpeaker.get("user")).toBe(1);
  });

  it("坏行和空行跳过，不影响后面的行", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-timeline-"));
    homes.push(dir);
    const path = join(dir, "timeline.jsonl");
    writeFileSync(path, `${JSON.stringify({ id: "g-1", speaker: "dev" })}\n{"id":"g-2",\n\n${JSON.stringify({ id: "g-3", speaker: "dev" })}\n`);
    const counts = await countTimeline(path);
    expect(counts.items).toBe(2);
    expect(counts.bySpeaker.get("dev")).toBe(2);
  });

  it("大时间线：两千条也只是一条一条读过去", async () => {
    const lines = Array.from({ length: 2000 }, (_, index) => ({ id: `g-${index + 1}`, kind: "job", speaker: index % 2 ? "dev" : "qa", jobId: `t-${index}` }));
    const counts = await countTimeline(file(lines));
    expect(counts.items).toBe(2000);
    expect(counts.bySpeaker.get("dev")).toBe(1000);
    expect(counts.bySpeaker.get("qa")).toBe(1000);
  });
});
