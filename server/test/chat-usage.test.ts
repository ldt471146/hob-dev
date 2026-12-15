import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Item } from "../../shared/types.ts";
import { deriveItems } from "../src/router.ts";
import { itemUsageOf } from "../src/usage.ts";
import { makeHob, text, waitFor } from "./helpers.ts";

const at = "2026-11-13T10:00:00.000Z";

function assistant(id: string, words: string, usage?: Record<string, unknown>, model = "claude-sonnet-4-5") {
  return {
    type: "message",
    id,
    timestamp: at,
    message: {
      role: "assistant",
      provider: "anthropic",
      model,
      timestamp: Date.parse(at),
      content: [{ type: "text", text: words }],
      ...(usage === undefined ? {} : { usage }),
    },
  };
}

function assistantLine(words: string, usage: Record<string, number>, model = "claude-sonnet-4-5"): string {
  return `${JSON.stringify({
    type: "message",
    id: `m-${words}`,
    timestamp: at,
    message: { role: "assistant", provider: "anthropic", model, timestamp: Date.parse(at), content: [{ type: "text", text: words }], usage },
  })}\n`;
}

const assistantItems = (items: Item[]) => items.filter((item): item is Extract<Item, { kind: "assistant" }> => item.kind === "assistant");

const PRICES = {
  anthropic: { id: "anthropic", models: { "claude-sonnet-4-5": { id: "claude-sonnet-4-5", cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } } } },
};

function fakePrices(): typeof fetch {
  return (async () => new Response(JSON.stringify(PRICES), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
}

describe("对话条目的 token 用量", () => {
  it("会话记录里的 usage 带到 assistant 条目；没有 usage 或全 0 的不带", () => {
    const items = assistantItems(deriveItems([
      assistant("a1", "有缓存", { input: 1200, output: 456, cacheRead: 12300, cacheWrite: 300 }),
      assistant("a2", "旧消息没有 usage"),
      assistant("a3", "全 0", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
      assistant("a4", "只有输出", { input: 0, output: 7, cacheRead: 0, cacheWrite: 0 }),
    ] as unknown as SessionEntry[]));

    expect(items).toHaveLength(4);
    expect(items[0].usage).toEqual({ input: 1200, output: 456, cacheRead: 12300, cacheWrite: 300 });
    expect(items[1]).not.toHaveProperty("usage");
    expect(items[2]).not.toHaveProperty("usage");
    expect(items[3].usage).toEqual({ input: 0, output: 7, cacheRead: 0, cacheWrite: 0 });
  });

  it("itemUsageOf 对坏数据不报错，负数和非数字当 0", () => {
    expect(itemUsageOf(undefined)).toBeUndefined();
    expect(itemUsageOf(null)).toBeUndefined();
    expect(itemUsageOf("x")).toBeUndefined();
    expect(itemUsageOf([])).toBeUndefined();
    expect(itemUsageOf({ input: -5, output: Number.NaN, cacheRead: "9", cacheWrite: 0 })).toBeUndefined();
    expect(itemUsageOf({ input: 2, output: 3 })).toEqual({ input: 2, output: 3, cacheRead: 0, cacheWrite: 0 });
  });

  it("按价格表估算花费；改自定单价后重新推导，没单价的不填 cost", async () => {
    const hob = makeHob({}, { fetchImpl: fakePrices() });
    try {
      const file = join(hob.home, "assistants", "hob", "router.jsonl");
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, [
        '{"type":"session","version":3,"id":"s","timestamp":"2026-11-01T00:00:00.000Z","cwd":"/tmp"}\n',
        assistantLine("按价格表算", { input: 100, output: 10, cacheRead: 900, cacheWrite: 50 }),
        assistantLine("没价格的模型", { input: 5, output: 1 }, "unknown-model"),
      ].join(""));

      await hob.runtime.usage.priceOf("claude-sonnet-4-5");
      const priced = assistantItems(hob.runtime.router.items("hob").items);
      // (100*3 + 10*15 + 900*0.3 + 50*3.75) / 1e6
      expect(priced[0].usage?.cost).toBeCloseTo(0.0009075, 10);
      expect(priced[1].usage).toEqual({ input: 5, output: 1, cacheRead: 0, cacheWrite: 0 });
      expect(priced[1].usage).not.toHaveProperty("cost");

      const saved = hob.runtime.settings.get();
      hob.runtime.settings.setUsagePrice(saved.revision, "claude-sonnet-4-5", { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 });
      const custom = assistantItems(hob.runtime.router.items("hob").items);
      // (100*1 + 10*2 + 900*0.5 + 50*0.25) / 1e6
      expect(custom[0].usage?.cost).toBeCloseTo(0.0005825, 10);
    } finally {
      hob.close();
    }
  });

  it("单聊：流式占位不带 usage，说完的条目带上这一轮的 usage", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const seen: Item[] = [];
      hob.runtime.bus.subscribe((event) => {
        if (event.type === "item" && event.assistantId === "hob" && event.item.kind === "assistant") seen.push(event.item);
      });
      hob.faux.setResponses([text("记下了。")]);
      await hob.runtime.router.send("hob", { text: "记一下" });
      await hob.runtime.router.waitIdle("hob");

      const streaming = seen.filter((item) => item.kind === "assistant" && item.streaming);
      expect(streaming.length).toBeGreaterThan(0);
      expect(streaming.every((item) => item.kind === "assistant" && item.usage === undefined)).toBe(true);
      const settled = assistantItems(seen.filter((item) => !item.streaming));
      expect(settled.at(-1)?.text).toBe("记下了。");
      const usage = settled.at(-1)?.usage;
      expect(usage).toMatchObject({ input: expect.any(Number), output: expect.any(Number), cacheRead: expect.any(Number), cacheWrite: expect.any(Number) });
      expect(usage!.output).toBeGreaterThan(0);
      expect(usage).not.toHaveProperty("cost");
    } finally {
      hob.close();
    }
  });

  it("助手话题：话题里的回复也带 usage", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const base = hob.runtime.store.assistant("hob")!;
      hob.runtime.store.saveAssistant({ ...base, id: "writer", name: "写作", duty: "写东西", primary: false, pinned: false, topics: { enabledAt: "2026-01-01T00:00:00.000Z" } });
      hob.faux.setResponses([text("话题里答一句")]);
      const { topic } = await hob.runtime.assistantTopics.create("writer", { title: "测试", text: "你好" });
      await hob.runtime.router.waitIdle("writer", 10_000, { topicId: topic.id });

      const reply = assistantItems(hob.runtime.router.items("writer", {}, { topicId: topic.id }).items).at(-1);
      expect(reply?.text).toBe("话题里答一句");
      expect(reply?.usage?.output).toBeGreaterThan(0);
    } finally {
      hob.close();
    }
  });

  it("群聊：成员回复的条目也带 usage", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const group = hob.runtime.groups.create({ name: "群", purpose: "测试", ownerId: "hob", members: ["hob"] });
      hob.faux.setResponses([text("群里答一句")]);
      await hob.runtime.groups.send(group.id, { text: "在吗" });
      await waitFor(() => hob.runtime.groups.items(group.id).items.some((item) => item.kind === "assistant" && item.text === "群里答一句"));
      await waitFor(() => hob.runtime.groups.summary(group.id).busy.length === 0);

      const reply = assistantItems(hob.runtime.groups.items(group.id).items).at(-1);
      expect(reply?.text).toBe("群里答一句");
      expect(reply?.usage?.output).toBeGreaterThan(0);
    } finally {
      hob.close();
    }
  });
});
