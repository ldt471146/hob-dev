// 群时间线的条数统计：流式读 jsonl，一行一行来，不把整份时间线读进内存。
// 时间线是追加写的：同 id 再写一行表示这条更新了（后者覆盖前者），所以按 id 去重。
// 去重只留「条目 id → 发言人」这一对小字段，不留整条记录；674 行、几万行都吃得下。
import { createReadStream, existsSync } from "node:fs";
import { createInterface } from "node:readline";

export interface TimelineCounts {
  /** 时间线上的条目数（去重后，含用户消息、成员发言、任务卡、提示等） */
  items: number;
  /** 每个发言人（speaker）各有多少条；没有 speaker 的条目不计入 */
  bySpeaker: Map<string, number>;
}

export async function countTimeline(file: string): Promise<TimelineCounts> {
  const speakers = new Map<string, string>();
  if (!existsSync(file)) return { items: 0, bySpeaker: new Map() };
  const input = createReadStream(file, { encoding: "utf8" });
  const reader = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of reader) {
      if (!line.trim()) continue;
      let item: { id?: unknown; speaker?: unknown };
      try {
        item = JSON.parse(line) as { id?: unknown; speaker?: unknown };
      } catch {
        // 中断留下的半行
        continue;
      }
      if (typeof item?.id !== "string" || !item.id) continue;
      speakers.set(item.id, typeof item.speaker === "string" ? item.speaker : "");
    }
  } finally {
    reader.close();
    input.destroy();
  }
  const bySpeaker = new Map<string, number>();
  for (const speaker of speakers.values()) {
    if (!speaker) continue;
    bySpeaker.set(speaker, (bySpeaker.get(speaker) ?? 0) + 1);
  }
  return { items: speakers.size, bySpeaker };
}
