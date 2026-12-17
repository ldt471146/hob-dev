import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Item } from "../../shared/types.ts";
import { deriveItems, nextAssistantItemId } from "../src/router.ts";
import { makeHob, text } from "./helpers.ts";

const at = "2026-12-16T10:00:00.000Z";

function assistant(id: string, words: string, stopReason = "stop", errorMessage?: string) {
  return {
    type: "message",
    id,
    parentId: "root",
    timestamp: at,
    message: {
      role: "assistant",
      provider: "faux",
      model: "faux-1",
      timestamp: Date.parse(at),
      content: words ? [{ type: "text", text: words }] : [],
      stopReason,
      ...(errorMessage ? { errorMessage } : {}),
    },
  };
}

function contextEdit(id: string, targetId: string) {
  return { type: "context_edit", id, parentId: targetId, timestamp: at, targetId, replacement: null };
}

const assistantItems = (items: Item[]) =>
  items.filter((item): item is Extract<Item, { kind: "assistant" }> => item.kind === "assistant");

describe("同一轮回复不会显示两遍", () => {
  it("早先的失败半截被 context_edit 拿掉后，下一条的流式 id 和落盘 id 是同一个", () => {
    const entries = [
      assistant("old-1", ""),
      contextEdit("edit-1", "old-1"),
      assistant("old-2", ""),
      contextEdit("edit-2", "old-2"),
    ] as unknown as SessionEntry[];
    const streamingId = nextAssistantItemId(entries);
    const settled = assistantItems(deriveItems([...entries, assistant("new", "只生成一次。")] as unknown as SessionEntry[]));
    expect(settled).toHaveLength(1);
    expect(settled[0].id).toBe(streamingId);
    expect(settled[0].text).toBe("只生成一次。");
  });

  it("单聊：会话里有被 context_edit 拿掉的旧消息时，流式占位和最终条目只留一条", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const file = join(hob.home, "assistants", "hob", "router.jsonl");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, [
        '{"type":"session","version":3,"id":"s","timestamp":"2026-11-01T00:00:00.000Z","cwd":"/tmp"}\n',
        `${JSON.stringify(assistant("old-1", "", "error", "521 status code (no body)"))}\n`,
        `${JSON.stringify(contextEdit("edit-1", "old-1"))}\n`,
        `${JSON.stringify(assistant("old-2", "", "error", "521 status code (no body)"))}\n`,
        `${JSON.stringify(contextEdit("edit-2", "old-2"))}\n`,
      ].join(""));

      const seen: { id: string; streaming?: boolean; text: string }[] = [];
      hob.runtime.bus.subscribe((event) => {
        if (event.type === "item" && event.assistantId === "hob" && event.item.kind === "assistant") {
          seen.push({ id: event.item.id, streaming: event.item.streaming, text: event.item.text });
        }
      });

      hob.faux.setResponses([text("只生成一次。")]);
      await hob.runtime.router.send("hob", { text: "在吗" });
      await hob.runtime.router.waitIdle("hob");

      const settled = assistantItems(hob.runtime.router.items("hob").items);
      expect(settled).toHaveLength(1);
      expect(settled[0].text).toBe("只生成一次。");

      // 流式事件和最终事件必须共用同一个 id；前端 mergeItems 才会把占位换成最终条目，而不是并排留两条。
      const ids = new Set(seen.filter((item) => item.text.trim() || item.streaming).map((item) => item.id));
      expect([...ids]).toEqual([settled[0].id]);
      expect(seen.filter((item) => item.streaming).length).toBeGreaterThan(0);
      expect(seen.some((item) => !item.streaming && item.text === "只生成一次。")).toBe(true);
    } finally {
      hob.close();
    }
  });
});
