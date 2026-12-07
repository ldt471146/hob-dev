// 人格（persona）+ 工作笔记（workingNotes）：迁移幂等、助手不能改人格、2000 字上限、
// 版本留 30 份、回滚、提示词两段、接口（写标记 + 同源）。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WORKING_NOTES_MAX_CHARS, personaChange, personaOf } from "../../shared/persona.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { buildSystemPrompt, buildWorkerPrompt } from "../src/prompt.ts";
import { createRuntime } from "../src/runtime.ts";
import { PiHost } from "../src/pi.ts";
import { applyEngineEnv } from "../src/boot.ts";
import type { Assistant, HobConfig } from "../../shared/types.ts";
import type { HobRuntime } from "../src/runtime.ts";
import { notesHistoryDir, readNotesHistory, writeWorkingNotes } from "../src/working-notes.ts";
import { createApp } from "../src/http.ts";
import { makeHob, type TestHob } from "./helpers.ts";

const HEADER = { "x-hob-persona-request": "1" };

function addAssistant(hob: TestHob, id = "ops", extra: Partial<Assistant> = {}): Assistant {
  const base = hob.runtime.store.assistant("hob")!;
  const assistant: Assistant = {
    ...base,
    id,
    name: "服务器",
    duty: "机器",
    dutyLong: "",
    primary: false,
    pinned: false,
    sprite: "page",
    createdAt: "2026-02-01T00:00:00.000Z",
    ...extra,
  };
  hob.runtime.store.saveAssistant(assistant);
  return assistant;
}

interface Result {
  content: { type: string; text: string }[];
  isError?: boolean;
}

async function run(hob: TestHob, assistantId: string, name: string, args: Record<string, unknown>): Promise<Result> {
  const tool = buildRouterTools(hob.runtime, assistantId).find((item) => item.name === name);
  if (!tool) throw new Error(`没有工具：${name}`);
  return (await tool.execute("call", args)) as Result;
}

const said = (result: Result) => result.content[0].text;

const promptSettings = { timezone: "UTC", aboutYou: { name: "", language: "", notes: "" }, memory: "off" as const };

async function signedIn(runtime: HobRuntime, home: string) {
  const app = createApp(runtime, { home });
  const login = await app.request("/api/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test" }),
  });
  expect(login.status).toBe(200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const req = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    app.request(path, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return {
    get: (path: string) => req("GET", path),
    post: (path: string, body?: unknown, headers?: Record<string, string>) => req("POST", path, body, headers),
    patch: (path: string, body?: unknown, headers?: Record<string, string>) => req("PATCH", path, body, headers),
  };
}

describe("人格与工作笔记：迁移", () => {
  it("旧档案的 instructions 迁成 persona 并保留原值，重复启动不再改", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-persona-mig-"));
    try {
      applyEngineEnv(process.env, home);
      const legacy = (id: string, extra: Partial<Assistant>): Assistant => ({
        id,
        name: id,
        duty: "老助手",
        sprite: "page",
        primary: false,
        pinned: false,
        hidden: false,
        notify: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        ...extra,
      });
      const profiles = [
        legacy("old", { instructions: "  说话简短，先给结论。  " }),
        legacy("both", { instructions: "旧的说明", persona: "已经是人格了" }),
        legacy("empty", { instructions: "   " }),
        legacy("none", {}),
      ];
      for (const profile of profiles) {
        mkdirSync(join(home, "assistants", profile.id), { recursive: true });
        writeFileSync(join(home, "assistants", profile.id, "profile.json"), JSON.stringify(profile));
      }
      const config: HobConfig = { passwordHash: "x", cookieSecret: "y", host: "127.0.0.1", port: 0 };
      const pi = new PiHost({ engineDir: join(home, "system", "engine") });

      const first = createRuntime({ home, config, pi });
      first.router.disposeAll();
      expect(first.store.assistant("old")).toMatchObject({ persona: "说话简短，先给结论。", instructions: "  说话简短，先给结论。  " });
      expect(first.store.assistant("both")).toMatchObject({ persona: "已经是人格了", instructions: "旧的说明" });
      expect(first.store.assistant("empty")?.persona).toBeUndefined();
      expect(first.store.assistant("none")?.persona).toBeUndefined();

      // 第二次启动：persona 已经在了，不再动档案（幂等）
      const second = createRuntime({ home, config, pi });
      second.router.disposeAll();
      expect(second.store.assistant("old")).toMatchObject({ persona: "说话简短，先给结论。", instructions: "  说话简短，先给结论。  " });
      expect(second.store.assistant("both")?.persona).toBe("已经是人格了");
      const onDisk = JSON.parse(readFileSync(join(home, "assistants", "old", "profile.json"), "utf8")) as Assistant;
      expect(onDisk.persona).toBe("说话简短，先给结论。");
      expect(onDisk.instructions).toBe("  说话简短，先给结论。  ");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("迁移方法自己重复调用也不变", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const assistant = addAssistant(hob, "ops", { instructions: "旧说明" });
      delete (assistant as { persona?: string }).persona;
      hob.runtime.store.saveAssistant(assistant);
      hob.runtime.store.migrateAssistantPersonas();
      expect(hob.runtime.store.assistant("ops")?.persona).toBe("旧说明");
      hob.runtime.store.migrateAssistantPersonas();
      expect(hob.runtime.store.assistant("ops")).toMatchObject({ persona: "旧说明", instructions: "旧说明" });
    } finally { hob.close(); }
  });
});

describe("人格锁定：助手自己的工具不能改", () => {
  it("主助手和普通助手的 update_assistant 都拒绝改人格", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      addAssistant(hob, "ops", { persona: "用户写的人格", instructions: "用户写的人格" });
      for (const [caller, args] of [
        ["hob", { assistantId: "ops", persona: "助手自己写的人格" }],
        ["hob", { assistantId: "ops", instructions: "助手自己写的人格" }],
        ["ops", { persona: "助手自己写的人格" }],
        ["ops", { instructions: "助手自己写的人格" }],
      ] as const) {
        const result = await run(hob, caller, "update_assistant", args);
        expect(result.isError).toBe(true);
        expect(said(result)).toContain("人格由用户设定，助手不能改");
      }
      expect(hob.runtime.store.assistant("ops")?.persona).toBe("用户写的人格");
      // 别的项照旧能改
      const renamed = await run(hob, "hob", "update_assistant", { assistantId: "ops", name: "服务器二号" });
      expect(renamed.isError).toBeFalsy();
      expect(hob.runtime.store.assistant("ops")?.name).toBe("服务器二号");
      // 查看资料时人格是只读信息
      expect(said(await run(hob, "hob", "show_assistant", { assistantId: "ops" }))).toContain("人格（用户设定，助手不能改）");
    } finally { hob.close(); }
  });

  it("创建助手时的人格（用户原话）照抄，新旧参数名都认", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const persona = "你是插画顾问，先问清用途再动手。";
      const created = await run(hob, "hob", "create_assistant", { name: "插画顾问", duty: "插画", dutyLong: "审阅插画", sprite: "starFlower", persona });
      expect(created.isError).toBeFalsy();
      const draft = hob.runtime.store.drafts().find((item) => item.name === "插画顾问")!;
      expect(draft.instructions).toBe(persona);
      const assistant = hob.runtime.store.assistant(draft.createdAssistantId!)!;
      expect(assistant).toMatchObject({ persona, instructions: persona });

      // 旧参数名 instructions 也认（模型照旧习惯填）
      await run(hob, "hob", "create_assistant", { name: "记账管家", duty: "账本", dutyLong: "记账", sprite: "tablet", instructions: "说话直接。" });
      const second = hob.runtime.store.drafts().find((item) => item.name === "记账管家")!;
      expect(hob.runtime.store.assistant(second.createdAssistantId!)).toMatchObject({ persona: "说话直接。", instructions: "说话直接。" });
    } finally { hob.close(); }
  });
});

describe("工作笔记：2000 字上限与版本", () => {
  it("超上限写入失败，错误说清要先合并精简；2000 字可以写", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      addAssistant(hob, "ops");
      const tooLong = "字".repeat(WORKING_NOTES_MAX_CHARS + 1);
      expect(() => writeWorkingNotes(hob.runtime.store, "ops", { notes: tooLong, reason: "试", source: { kind: "manual" } }))
        .toThrowError(/最多 2000 字.*2001 字.*合并/);
      expect(hob.runtime.store.assistant("ops")?.workingNotes).toBeUndefined();
      expect(existsSync(notesHistoryDir(hob.home, "ops"))).toBe(false);

      const toolTooLong = await run(hob, "ops", "update_working_notes", { notes: tooLong, reason: "试" });
      expect(toolTooLong.isError).toBe(true);
      expect(said(toolTooLong)).toContain("合并");
      expect(said(toolTooLong)).toContain("2000");

      const atLimit = "字".repeat(WORKING_NOTES_MAX_CHARS);
      const ok = await run(hob, "ops", "update_working_notes", { notes: atLimit, reason: "第一次记" });
      expect(ok.isError).toBeFalsy();
      expect(said(ok)).toContain(`2000/${WORKING_NOTES_MAX_CHARS}`);
      expect(hob.runtime.store.assistant("ops")?.workingNotes).toBe(atLimit);
      expect(readNotesHistory(hob.home, "ops")).toHaveLength(1);

      // 内容没变就不留新版本
      const same = await run(hob, "ops", "update_working_notes", { notes: atLimit, reason: "又写一遍" });
      expect(said(same)).toContain("没有改动");
      expect(readNotesHistory(hob.home, "ops")).toHaveLength(1);

      // reason 必填
      const noReason = await run(hob, "ops", "update_working_notes", { notes: "新的做法", reason: "  " });
      expect(noReason.isError).toBe(true);
      expect(said(noReason)).toContain("reason");
    } finally { hob.close(); }
  });

  it("版本文件格式和来源，只留最近 30 份", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      addAssistant(hob, "ops");
      for (let index = 1; index <= 35; index += 1) {
        writeWorkingNotes(hob.runtime.store, "ops", { notes: `第 ${index} 版做法`, reason: `第 ${index} 次`, source: { kind: "job", id: `t-${index}` } });
      }
      const files = readdirSync(notesHistoryDir(hob.home, "ops")).filter((file) => file.endsWith(".json"));
      expect(files).toHaveLength(30);
      const entries = readNotesHistory(hob.home, "ops");
      expect(entries).toHaveLength(30);
      // 新的在前：最新的 35，最旧的留下的是 6
      expect(entries[0]?.notes).toBe("第 35 版做法");
      expect(entries.at(-1)?.notes).toBe("第 6 版做法");
      // 时间严格递增，回滚按 at 找版本不会有歧义
      const ats = entries.map((entry) => entry.at).reverse();
      expect([...ats].sort()).toEqual(ats);
      expect(new Set(ats).size).toBe(ats.length);
      // 字段就是需求里那份：notes / previous / source / reason / at
      const newest = entries[0]!;
      expect(newest).toEqual({
        notes: "第 35 版做法",
        previous: "第 34 版做法",
        source: { kind: "job", id: "t-35" },
        reason: "第 35 次",
        at: newest.at,
      });
      const onDisk = JSON.parse(readFileSync(join(notesHistoryDir(hob.home, "ops"), files.sort().at(-1)!), "utf8")) as Record<string, unknown>;
      expect(Object.keys(onDisk).sort()).toEqual(["at", "notes", "previous", "reason", "source"]);
    } finally { hob.close(); }
  });
});

describe("人格与工作笔记：接口", () => {
  it("看 / 改 / 回滚，写操作要写标记，超上限 400", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      addAssistant(hob, "ops", { persona: "用户写的人格" });
      const api = await signedIn(hob.runtime, hob.home);

      const initial = await api.get("/api/assistants/ops/persona");
      expect(initial.status).toBe(200);
      expect(await initial.json()).toMatchObject({
        persona: "用户写的人格",
        workingNotes: "",
        notesHistory: [],
        maxChars: WORKING_NOTES_MAX_CHARS,
        warnAt: 1800,
        locked: true,
      });
      expect((await api.get("/api/assistants/nope/persona")).status).toBe(404);

      // 没有写标记 / 来源不对：403
      const noHeader = await api.patch("/api/assistants/ops/persona", { persona: "新人格" });
      expect(noHeader.status).toBe(403);
      expect(await noHeader.json()).toMatchObject({ code: "PERSONA_FORBIDDEN" });
      const badOrigin = await api.patch("/api/assistants/ops/persona", { persona: "新人格" }, { ...HEADER, origin: "https://evil.example" });
      expect(badOrigin.status).toBe(403);
      expect(hob.runtime.store.assistant("ops")?.persona).toBe("用户写的人格");

      // 改人格：只动 persona，旧的 instructions 原值保留
      const patched = await api.patch("/api/assistants/ops/persona", { persona: "  新的：先给结论  " }, HEADER);
      expect(patched.status).toBe(200);
      expect(hob.runtime.store.assistant("ops")).toMatchObject({ persona: "新的：先给结论" });

      // 改工作笔记：留一版，来源是 manual
      const withNotes = await api.patch("/api/assistants/ops/persona", { workingNotes: "查日志先看 journalctl。" }, HEADER);
      expect(withNotes.status).toBe(200);
      const body = await withNotes.json() as { workingNotes: string; notesHistory: { at: string; reason: string; source: { kind: string }; chars: number }[] };
      expect(body.workingNotes).toBe("查日志先看 journalctl。");
      expect(body.notesHistory).toHaveLength(1);
      expect(body.notesHistory[0]).toMatchObject({ reason: "用户修改了工作笔记", source: { kind: "manual" }, chars: 17 });
      const firstAt = body.notesHistory[0]!.at;

      // 超上限 400，不写
      const tooLong = await api.patch("/api/assistants/ops/persona", { workingNotes: "字".repeat(WORKING_NOTES_MAX_CHARS + 1) }, HEADER);
      expect(tooLong.status).toBe(400);
      expect(await tooLong.json()).toMatchObject({ code: "NOTES_TOO_LONG" });
      expect(hob.runtime.store.assistant("ops")?.workingNotes).toBe("查日志先看 journalctl。");

      // 再改一版，然后回滚到第一版
      await api.patch("/api/assistants/ops/persona", { workingNotes: "新做法：先看系统日志。" }, HEADER);
      expect(hob.runtime.store.assistant("ops")?.workingNotes).toBe("新做法：先看系统日志。");
      const rolled = await api.post("/api/assistants/ops/notes/rollback", { at: firstAt }, HEADER);
      expect(rolled.status).toBe(200);
      expect(hob.runtime.store.assistant("ops")?.workingNotes).toBe("查日志先看 journalctl。");
      const rolledBody = await rolled.json() as { notesHistory: { reason: string }[] };
      expect(rolledBody.notesHistory[0]?.reason).toBe(`回滚到 ${firstAt} 的版本`);

      // 不存在的版本 404；没写标记 403
      const missing = await api.post("/api/assistants/ops/notes/rollback", { at: "2020-01-01T00:00:00.000Z" }, HEADER);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ code: "NOTES_VERSION_NOT_FOUND" });
      expect((await api.post("/api/assistants/ops/notes/rollback", { at: firstAt })).status).toBe(403);
      expect((await api.post("/api/assistants/ops/notes/rollback", {}, HEADER)).status).toBe(400);
    } finally { hob.close(); }
  });
});

describe("提示词：人格一段、工作笔记一段", () => {
  it("persona 替换原来 instructions 的位置，两段不重复；笔记只在有内容时出现", () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const store = hob.runtime.store;
      addAssistant(hob, "ops", { persona: "你是老张，说话简短。", instructions: "旧的说明", workingNotes: "查日志先看 journalctl。" });
      const prompt = buildSystemPrompt(store, "ops", promptSettings);
      expect(prompt).toContain("你是老张，说话简短。");
      expect(prompt).not.toContain("旧的说明");
      expect(prompt.match(/你是老张/g)).toHaveLength(1);
      expect(prompt).toContain("## 你积累的做法\n查日志先看 journalctl。\n\n这些是你自己的笔记，发现更好的做法可以修正。");
      expect(prompt.indexOf("你是老张")).toBeLessThan(prompt.indexOf("## 你积累的做法"));
      expect(prompt.indexOf("## 你积累的做法")).toBeLessThan(prompt.indexOf("## 你和任务"));

      // 只有旧字段时回落到 instructions，不会两段都出现
      const onlyLegacy = { ...store.assistant("ops")! };
      delete (onlyLegacy as { persona?: string }).persona;
      store.saveAssistant({ ...onlyLegacy, workingNotes: undefined });
      const legacyPrompt = buildSystemPrompt(store, "ops", promptSettings);
      expect(legacyPrompt).toContain("旧的说明");
      expect(legacyPrompt).not.toContain("## 你积累的做法");

      // 两段都没有时提示词里没有这两段
      store.saveAssistant({ ...onlyLegacy, instructions: undefined, persona: undefined, workingNotes: undefined });
      const plain = buildSystemPrompt(store, "ops", promptSettings);
      expect(plain).not.toContain("## 你积累的做法");
      expect(plain).not.toContain("旧的说明");
    } finally { hob.close(); }
  });

  it("任务提示词里人格和工作笔记也各一段，任务改笔记记成 job 来源", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      addAssistant(hob, "ops", { persona: "你是老张，说话简短。", workingNotes: "查日志先看 journalctl。" });
      hob.runtime.store.saveJob({
        id: "t-notes", assistantId: "ops", title: "测试", instruction: "", status: "done", createdAt: "",
        stats: { reads: 0, commands: 0, edits: 0 }, activity: [],
      });
      const worker = buildWorkerPrompt(hob.runtime.store, "t-notes", promptSettings);
      expect(worker).toContain("## 「服务器」的人格");
      expect(worker).toContain("你是老张，说话简短。");
      expect(worker).toContain("## 你积累的做法");
      expect(worker).toContain("查日志先看 journalctl。");

      const tool = buildRouterTools(hob.runtime, "ops").find((item) => item.name === "update_working_notes")!;
      expect(tool).toBeDefined();
      const result = await tool.execute("call", { notes: "对话里攒的做法。", reason: "对话里改的" }) as Result;
      expect(result.isError).toBeFalsy();
      const entry = readNotesHistory(hob.home, "ops")[0]!;
      expect(entry.source).toEqual({ kind: "chat" });
      expect(entry.reason).toBe("对话里改的");
    } finally { hob.close(); }
  });
});

describe("人格：清空之后不能被旧 instructions 顶回来", () => {
  it("老助手清空人格：接口返回空、档案里两个字段都清掉、重启迁移也不写回", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      // 老档案：只有 instructions，persona 由启动迁移补上（模拟生产里的老助手）
      addAssistant(hob, "legacy", { instructions: "说话简短，先给结论。" });
      hob.runtime.store.migrateAssistantPersonas();
      expect(hob.runtime.store.assistant("legacy")).toMatchObject({ persona: "说话简短，先给结论。", instructions: "说话简短，先给结论。" });

      const api = await signedIn(hob.runtime, hob.home);
      const cleared = await api.patch("/api/assistants/legacy/persona", { persona: "" }, HEADER);
      expect(cleared.status).toBe(200);
      expect(await cleared.json()).toMatchObject({ persona: "" });
      // instructions 一起清掉：不然 personaOf 会回落到它，启动迁移还会把它写回 persona
      expect(hob.runtime.store.assistant("legacy")?.persona).toBeUndefined();
      expect(hob.runtime.store.assistant("legacy")?.instructions).toBeUndefined();
      expect((await api.get("/api/assistants/legacy/persona")).status).toBe(200);
      const onDisk = JSON.parse(readFileSync(join(hob.home, "assistants", "legacy", "profile.json"), "utf8")) as Assistant;
      expect(onDisk.persona).toBeUndefined();
      expect(onDisk.instructions).toBeUndefined();

      // 重启（跑迁移）：仍然是空，提示词里也没有这段人格
      hob.runtime.router.disposeAll();
      const restarted = createRuntime({ home: hob.home, config: hob.runtime.config, pi: hob.runtime.pi });
      try {
        restarted.store.migrateAssistantPersonas();
        expect(restarted.store.assistant("legacy")?.persona).toBeUndefined();
        expect(restarted.store.assistant("legacy")?.instructions).toBeUndefined();
        expect(personaOf(restarted.store.assistant("legacy"))).toBe("");
        expect(buildSystemPrompt(restarted.store, "legacy", promptSettings)).not.toContain("说话简短，先给结论。");
      } finally {
        restarted.router.disposeAll();
      }
    } finally { hob.close(); }
  });

  it("通用 PATCH /api/assistants/:id 传 persona 空串，也把 instructions 一起清掉", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      addAssistant(hob, "legacy", { persona: "旧的说明", instructions: "旧的说明" });
      const api = await signedIn(hob.runtime, hob.home);
      const cleared = await api.patch("/api/assistants/legacy", { persona: "  " });
      expect(cleared.status).toBe(200);
      expect(hob.runtime.store.assistant("legacy")?.persona).toBeUndefined();
      expect(hob.runtime.store.assistant("legacy")?.instructions).toBeUndefined();
      hob.runtime.store.migrateAssistantPersonas();
      expect(personaOf(hob.runtime.store.assistant("legacy"))).toBe("");
    } finally { hob.close(); }
  });

  it("写新人格时不动旧 instructions（老导出还读它），清空只清这两个字段", () => {
    expect(personaChange("  新人格  ")).toEqual({ persona: "新人格" });
    expect(personaChange("   ")).toEqual({ persona: undefined, instructions: undefined });
    expect(personaChange("")).toEqual({ persona: undefined, instructions: undefined });
  });
});
