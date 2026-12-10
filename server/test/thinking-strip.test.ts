import { describe, expect, it } from "vitest";
import type { Assistant, Group } from "../../shared/types.ts";
import { makeHob, text, waitFor, type TestHob } from "./helpers.ts";

// 模型偶尔把内部推理用 <thinking>…</thinking> 写进正文：那不该落盘，也不该流式推给前端。
// 这里走真模型路径（假模型 + 流式），确认群时间线和助手对话里都只剩给用户看的文字。

function addAssistant(hob: TestHob, id: string, name: string, duty: string): Assistant {
  const base = hob.runtime.store.assistant("hob")!;
  const assistant: Assistant = { ...base, id, name, duty, primary: false, pinned: false, sprite: "page" };
  hob.runtime.store.saveAssistant(assistant);
  return assistant;
}

function setup(options: { tokensPerSecond?: number } = {}): { hob: TestHob; group: Group } {
  const hob = makeHob({}, { memory: "off", ...options });
  addAssistant(hob, "ops", "服务器", "机器");
  const group = hob.runtime.groups.create({ name: "家里机器", purpose: "机器上的事", ownerId: "hob", members: ["hob", "ops"] });
  return { hob, group };
}

const replies = (hob: TestHob, gid: string) => hob.runtime.groups.items(gid).items.filter((item) => item.kind === "assistant");

async function settled(hob: TestHob, gid: string, count: number): Promise<void> {
  await waitFor(() => replies(hob, gid).length >= count);
  await waitFor(() => hob.runtime.groups.summary(gid).busy.length === 0);
}

describe("<thinking> 不进对话", () => {
  it("群时间线里落盘的是剥掉推理之后的正文", async () => {
    const { hob, group } = setup();
    try {
      hob.faux.setResponses([() => text("<thinking>先看是不是磁盘满了，再问要不要重启</thinking>磁盘 82%，先把日志清了。")]);
      await hob.runtime.groups.send(group.id, { text: "看下机器" });
      await settled(hob, group.id, 1);
      expect(replies(hob, group.id).map((item) => item.text)).toEqual(["磁盘 82%，先把日志清了。"]);
      const raw = JSON.stringify(hob.runtime.groups.items(group.id).items);
      expect(raw).not.toContain("thinking");
      expect(raw).not.toContain("先看是不是磁盘满了");
    } finally {
      hob.close();
    }
  });

  it("流式推送里没有半截推理：标签没闭合之前一个字都不推", async () => {
    // 每秒 5 个词：一段话会被切成很多小片段，标签一定跨片段
    const { hob, group } = setup({ tokensPerSecond: 5 });
    const deltas: string[] = [];
    const off = hob.runtime.bus.subscribe((event) => { if (event.type === "group-delta") deltas.push(event.text); });
    try {
      hob.faux.setResponses([() => text("<thinking>这是一段很长的内部推理，用户不该看到它，一个字都不该看到。</thinking>好，弄完了。")]);
      await hob.runtime.groups.send(group.id, { text: "看下机器" });
      await settled(hob, group.id, 1);
      off();
      const streamed = deltas.join("");
      expect(streamed).toBe("好，弄完了。");
      expect(deltas.join("")).not.toContain("内部推理");
      // 流式的每一段也不能带标签的碎片
      for (const delta of deltas) expect(delta).not.toContain("<thin");
    } finally {
      hob.close();
    }
  });

  it("整段只有推理、没写完标签：这一条不落盘", async () => {
    const { hob, group } = setup();
    try {
      hob.faux.setResponses([() => text("<thinking>想了一半，觉得不该回话")]);
      await hob.runtime.groups.send(group.id, { text: "看下机器" });
      // 等模型真的答过一轮，再等这一轮收尾，不能只看「现在不忙」
      await waitFor(() => hob.faux.state.callCount >= 1);
      await waitFor(() => hob.runtime.groups.summary(group.id).busy.length === 0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(replies(hob, group.id)).toEqual([]);
      expect(JSON.stringify(hob.runtime.groups.items(group.id).items)).not.toContain("想了一半");
    } finally {
      hob.close();
    }
  });

  it("普通回复一个字都不动（没有标签就不该改）", async () => {
    const { hob, group } = setup();
    try {
      hob.faux.setResponses([() => text("日志清了，磁盘降到 61%。")]);
      await hob.runtime.groups.send(group.id, { text: "看下机器" });
      await settled(hob, group.id, 1);
      expect(replies(hob, group.id).map((item) => item.text)).toEqual(["日志清了，磁盘降到 61%。"]);
    } finally {
      hob.close();
    }
  });

  it("助手单聊：流式推送和刷新后的对话都没有推理", async () => {
    const hob = makeHob({}, { memory: "off", tokensPerSecond: 5 });
    const deltas: string[] = [];
    const off = hob.runtime.bus.subscribe((event) => { if (event.type === "delta") deltas.push(event.text); });
    try {
      hob.faux.setResponses([() => text("<thinking>先查一下昨天的记录再答</thinking>昨天的三条都办完了。")]);
      await hob.runtime.router.send("hob", { text: "昨天的事怎么样" });
      await waitFor(() => hob.runtime.router.items("hob").items.some((item) => item.kind === "assistant" && item.text === "昨天的三条都办完了。"));
      await waitFor(() => !hob.runtime.router.isBusy("hob"));
      off();
      expect(deltas.join("")).toBe("昨天的三条都办完了。");
      const items = hob.runtime.router.items("hob").items;
      expect(items.filter((item) => item.kind === "assistant").map((item) => item.text)).toEqual(["昨天的三条都办完了。"]);
      // 刷新是从会话文件重新推导的：那里也得是干净的文字
      hob.runtime.router.disposeAll();
      const again = hob.runtime.router.items("hob").items;
      expect(again.filter((item) => item.kind === "assistant").map((item) => item.text)).toEqual(["昨天的三条都办完了。"]);
    } finally {
      hob.close();
    }
  });
});
