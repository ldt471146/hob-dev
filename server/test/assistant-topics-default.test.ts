import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { Assistant, AssistantSummary, Draft, HobEvent } from "../../shared/types.ts";
import { createAssistant, createFromDraft } from "../src/actions.ts";
import { migrateAssistantTopics, topicsMigrationEnabled, topicsMigrationFile } from "../src/topics-migration.ts";
import { makeHob, type TestHob } from "./helpers.ts";

const NOTE = "已开启多话题，这里是主对话";

/** makeHob 会按默认语言种下敏捷团队和 hacker；迁移用例只留主助手，计数才看得清。 */
function isolate(hob: TestHob): void {
  for (const assistant of hob.runtime.store.assistants()) {
    if (assistant.id !== "hob") hob.runtime.store.deleteAssistant(assistant.id);
  }
}

function addAssistant(hob: TestHob, id: string, extra: Partial<Assistant> = {}): Assistant {
  const base = hob.runtime.store.assistant("hob")!;
  const assistant: Assistant = {
    ...base,
    id,
    name: `助手${id}`,
    duty: "测试",
    primary: false,
    pinned: false,
    sprite: "page",
    createdAt: "2026-11-26T00:00:00.000Z",
    ...extra,
  };
  hob.runtime.store.saveAssistant(assistant);
  return assistant;
}

/** 主对话里「已开启多话题」这条 note 的条数。 */
function topicsNotes(hob: TestHob, id: string): number {
  return hob.runtime.router.items(id).items.filter((item) => item.kind === "note" && item.text === NOTE).length;
}

function draft(overrides: Partial<Draft> = {}): Draft {
  return {
    id: "d-1",
    assistantId: "hob",
    status: "pending",
    name: "写作搭子",
    sprite: "page",
    duty: "写作",
    dutyLong: "写长文和周报",
    routines: [],
    routinesText: "",
    askFirst: [],
    createdAt: "2026-11-26T00:00:00.000Z",
    ...overrides,
  };
}

describe("新建助手默认多话题", () => {
  it("createAssistant 不传 topics 默认写 topics；显式 false 才是单会话", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      isolate(hob);
      const multi = await createAssistant(hob.runtime, { name: "周报助手" });
      expect(multi.status).toBe(201);
      const created = (multi.body as { assistant: AssistantSummary }).assistant;
      expect(created.topics?.enabledAt).toBeTruthy();
      expect(hob.runtime.store.assistant(created.id)?.topics).toEqual(created.topics);
      // 建的时候就是多话题，不需要写「已开启多话题」那条分隔 note（那条只在单会话切过去时写）
      expect(topicsNotes(hob, created.id)).toBe(0);

      const single = await createAssistant(hob.runtime, { name: "单聊助手", topics: false });
      expect(single.status).toBe(201);
      const singleCreated = (single.body as { assistant: AssistantSummary }).assistant;
      expect(singleCreated.topics).toBeUndefined();
      expect(hob.runtime.store.assistant(singleCreated.id)?.topics).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("createFromDraft：草稿没写对话方式默认多话题，draft.topics=false 或 options.topics=false 是单会话", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      isolate(hob);
      hob.runtime.store.saveDraft(draft({ id: "d-default", name: "默认搭子" }));
      const byDefault = await createFromDraft(hob.runtime, "d-default");
      expect(byDefault.status).toBe(200);
      const defaultAssistant = (byDefault.body as { assistant: AssistantSummary }).assistant;
      expect(defaultAssistant.topics?.enabledAt).toBeTruthy();

      hob.runtime.store.saveDraft(draft({ id: "d-single", name: "单聊搭子", topics: false }));
      const byDraft = await createFromDraft(hob.runtime, "d-single");
      expect(byDraft.status).toBe(200);
      expect((byDraft.body as { assistant: AssistantSummary }).assistant.topics).toBeUndefined();

      hob.runtime.store.saveDraft(draft({ id: "d-force-single", name: "临时单聊" }));
      const forcedSingle = await createFromDraft(hob.runtime, "d-force-single", { topics: false });
      expect(forcedSingle.status).toBe(200);
      expect((forcedSingle.body as { assistant: AssistantSummary }).assistant.topics).toBeUndefined();

      hob.runtime.store.saveDraft(draft({ id: "d-force-multi", name: "临时多话题", topics: false }));
      const forcedMulti = await createFromDraft(hob.runtime, "d-force-multi", { topics: true });
      expect(forcedMulti.status).toBe(200);
      expect((forcedMulti.body as { assistant: AssistantSummary }).assistant.topics?.enabledAt).toBeTruthy();
    } finally {
      hob.close();
    }
  });
});

describe("现有助手补多话题的迁移", () => {
  it("只补缺失的非主助手，主助手跳过；补的那次追加分隔 note 并推事件", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      isolate(hob);
      addAssistant(hob, "writer");
      addAssistant(hob, "reader", { topics: { enabledAt: "2026-11-01T00:00:00.000Z" } });
      const events: HobEvent[] = [];
      hob.runtime.bus.subscribe((event) => events.push(event));
      const lines: string[] = [];

      const summary = await migrateAssistantTopics(hob.runtime, { log: (line) => lines.push(line) });
      expect(summary.skipped).toBeNull();
      expect(summary.enabled).toEqual(["writer"]);
      expect(summary.already).toBe(1);
      expect(summary.primary).toBe(1);
      expect(summary.failed).toEqual([]);

      expect(hob.runtime.store.assistant("writer")?.topics?.enabledAt).toBeTruthy();
      // 已经有多话题的不改时间、不追加 note
      expect(hob.runtime.store.assistant("reader")?.topics).toEqual({ enabledAt: "2026-11-01T00:00:00.000Z" });
      expect(topicsNotes(hob, "reader")).toBe(0);
      expect(hob.runtime.store.assistant("hob")?.topics).toBeUndefined();
      expect(topicsNotes(hob, "writer")).toBe(1);
      expect(events.some((event) => event.type === "assistant" && event.assistant.id === "writer" && Boolean(event.assistant.topics))).toBe(true);
      expect(lines.join("\n")).toContain("补开 1 个助手");
      expect(existsSync(topicsMigrationFile(hob.home))).toBe(true);
    } finally {
      hob.close();
    }
  });

  it("幂等：重复跑不再补、不再追加 note；迁移后显式建的单会话助手重启也不会被打开", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      isolate(hob);
      addAssistant(hob, "writer");
      const first = await migrateAssistantTopics(hob.runtime, { log: () => undefined });
      expect(first.enabled).toEqual(["writer"]);
      const enabledAt = hob.runtime.store.assistant("writer")?.topics?.enabledAt;
      const routerFile = hob.runtime.store.routerFile("writer");
      const before = readFileSync(routerFile);

      const lines: string[] = [];
      const second = await migrateAssistantTopics(hob.runtime, { log: (line) => lines.push(line) });
      expect(second.skipped).toBe("done");
      expect(second.enabled).toEqual([]);
      expect(second.previous?.enabled).toEqual(["writer"]);
      expect(hob.runtime.store.assistant("writer")?.topics?.enabledAt).toBe(enabledAt);
      expect(topicsNotes(hob, "writer")).toBe(1);
      expect(readFileSync(routerFile).equals(before)).toBe(true);
      expect(lines.join("\n")).toContain("已经做过");

      // 迁移之后用户明确建的单会话助手：下次启动不能被迁移顺手打开
      const single = await createAssistant(hob.runtime, { name: "单聊助手", topics: false });
      expect(single.status).toBe(201);
      await migrateAssistantTopics(hob.runtime, { log: () => undefined });
      expect(hob.runtime.store.assistant((single.body as { assistant: AssistantSummary }).assistant.id)?.topics).toBeUndefined();
    } finally {
      hob.close();
    }
  });

  it("开关关闭时不迁移、不写记号；打开后再跑才补", async () => {
    const hob = makeHob({}, { memory: "off" });
    const previous = process.env.HOB_TOPICS_MIGRATION;
    try {
      isolate(hob);
      addAssistant(hob, "writer");
      process.env.HOB_TOPICS_MIGRATION = "0";
      const lines: string[] = [];
      const off = await migrateAssistantTopics(hob.runtime, { log: (line) => lines.push(line) });
      expect(off.skipped).toBe("disabled");
      expect(off.enabled).toEqual([]);
      expect(hob.runtime.store.assistant("writer")?.topics).toBeUndefined();
      expect(topicsNotes(hob, "writer")).toBe(0);
      expect(existsSync(topicsMigrationFile(hob.home))).toBe(false);
      expect(lines.join("\n")).toContain("已关闭");

      // 显式 enabled: false 同样不动
      expect((await migrateAssistantTopics(hob.runtime, { enabled: false, log: () => undefined })).skipped).toBe("disabled");

      delete process.env.HOB_TOPICS_MIGRATION;
      const on = await migrateAssistantTopics(hob.runtime, { log: () => undefined });
      expect(on.skipped).toBeNull();
      expect(on.enabled).toEqual(["writer"]);
    } finally {
      if (previous === undefined) delete process.env.HOB_TOPICS_MIGRATION;
      else process.env.HOB_TOPICS_MIGRATION = previous;
      hob.close();
    }
  });

  it("环境变量开关：默认开，0/false/off/no 关", () => {
    expect(topicsMigrationEnabled({})).toBe(true);
    expect(topicsMigrationEnabled({ HOB_TOPICS_MIGRATION: "1" })).toBe(true);
    expect(topicsMigrationEnabled({ HOB_TOPICS_MIGRATION: "yes" })).toBe(true);
    for (const value of ["0", "false", "off", "no", " OFF "]) {
      expect(topicsMigrationEnabled({ HOB_TOPICS_MIGRATION: value })).toBe(false);
    }
  });

  it("补的时候出错不写记号，下次启动只重试失败的那个", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      isolate(hob);
      addAssistant(hob, "writer");
      // 让写 profile.json 这一步失败（磁盘错误一类）：enableAssistantTopics 里被 catch，记成 failed
      const realSave = hob.runtime.store.saveAssistant.bind(hob.runtime.store);
      const spy = vi.spyOn(hob.runtime.store, "saveAssistant").mockImplementation((assistant) => {
        if (assistant.id === "writer") throw new Error("模拟写入失败");
        realSave(assistant);
      });
      const failed = await migrateAssistantTopics(hob.runtime, { log: () => undefined });
      expect(failed.enabled).toEqual([]);
      expect(failed.failed.map((item) => item.id)).toEqual(["writer"]);
      expect(existsSync(topicsMigrationFile(hob.home))).toBe(false);

      spy.mockRestore();
      const retry = await migrateAssistantTopics(hob.runtime, { log: () => undefined });
      expect(retry.skipped).toBeNull();
      expect(retry.enabled).toEqual(["writer"]);
      expect(topicsNotes(hob, "writer")).toBe(1);
    } finally {
      hob.close();
    }
  });
});
