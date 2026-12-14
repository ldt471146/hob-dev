// S1 包格式 v2：人格/工作笔记、助手归属记忆、文本知识库、预算，以及 v1 导入兼容。
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Assistant } from "../../shared/types.ts";
import { buildPack } from "../src/hobpack-export.ts";
import { commitImport, stageImport, clearImportStaging } from "../src/hobpack-import.ts";
import { readZip } from "../src/hobpack-zip.ts";
import { makePack, sha256 } from "./hobpack-fixtures.ts";
import { selectKnowledgeBudget } from "../src/hobpack-budget.ts";
import { makeHob } from "./helpers.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function assistant(overrides: Partial<Assistant> = {}): Assistant {
  return {
    id: "writer", name: "写作", duty: "写东西", sprite: "blob:mint", primary: false,
    pinned: false, hidden: false, notify: true, createdAt: new Date().toISOString(), ...overrides,
  };
}

function zipText(hob: Awaited<ReturnType<typeof buildPack>>, path: string): string {
  const entry = hob.files.find((file) => file.path === path);
  if (!entry) throw new Error(`缺少 ${path}`);
  return decoder.decode(entry.data);
}

describe("hobpack schema v2", () => {
  it("导出再导入时保留 persona、工作笔记、归属记忆和文本知识库", async () => {
    const source = makeHob();
    const target = makeHob();
    try {
      const sid = "01a2b3c4";
      source.runtime.store.saveAssistant(assistant({ persona: "我是新人格", instructions: "废弃人格", workingNotes: "先查资料再写" }));
      writeFileSync(join(source.home, "assistants", "writer", "router.jsonl"), `${JSON.stringify({ type: "session", id: `${sid}-0000-0000-0000-000000000000` })}\n`);
      mkdirSync(join(source.home, "system", "memory"), { recursive: true });
      writeFileSync(join(source.home, "system", "memory", "MEMORY.md"), `<!-- 2026-12-14 10:00:00 [${sid}] -->\n只属于写作的记忆\n\n<!-- 2026-12-14 10:00:01 [user] -->\n全局用户记忆不应打包\n`);
      const collection = await source.runtime.knowledge.createCollection({ name: "写作资料", description: "只给写作助手" });
      await source.runtime.knowledge.saveAssistantEntry({ collectionId: collection.id, name: "风格指南", content: "使用短句。", description: "写作风格", author: { assistantId: "writer" } });
      await source.runtime.knowledge.whenIdle();

      const built = await buildPack(source.runtime, { kind: "assistant", id: "writer" });
      expect(built.manifest.schemaVersion).toBe(2);
      expect(zipText(built, "assistants/a1/profile.json")).toContain('"persona":"我是新人格"');
      expect(zipText(built, "assistants/a1/profile.json")).not.toContain("废弃人格");
      expect(zipText(built, "assistants/a1/memory.md")).toContain("只属于写作的记忆");
      expect(zipText(built, "assistants/a1/memory.md")).not.toContain("全局用户记忆");
      expect(built.files.some((file) => file.path === "knowledge/entries.json")).toBe(true);

      const inspected = stageImport(target.runtime, built.bytes);
      const firstMemoryEntry = inspected.preview.memory[0];
      expect(firstMemoryEntry?.text).toBe("只属于写作的记忆");
      expect(inspected.preview.memoryCount).toBe(1);
      expect(inspected.preview.knowledgeCount).toBe(1);
      expect(inspected.preview.knowledge).toEqual([{ name: "风格指南", collection: "写作资料", chars: "使用短句。".length }]);
      const result = await commitImport(target.runtime, { importId: inspected.importId, expectedRevision: inspected.planRevision, packageSha256: inspected.packageSha256 });
      const imported = target.runtime.store.assistant(result.assistants[0]!.id)!;
      expect(imported).toMatchObject({ persona: "我是新人格", workingNotes: "先查资料再写" });
      expect(imported.instructions).toBeUndefined();
      const memoryDir = join(target.home, "assistants", imported.id, "imported-memory");
      const memoryFiles = readdirSync(memoryDir);
      expect(memoryFiles).toHaveLength(1);
      expect(readFileSync(join(memoryDir, memoryFiles[0]!), "utf8")).toContain("只属于写作的记忆");
      expect(existsSync(join(target.home, "system", "memory", "MEMORY.md"))).toBe(false);
      const merged = await stageImport(target.runtime, built.bytes);
      const mergeEntry = merged.preview.memory[0]!;
      await commitImport(target.runtime, { importId: merged.importId, expectedRevision: merged.planRevision, packageSha256: merged.packageSha256, choices: { memory: { [mergeEntry.id]: true } } });
      expect(readFileSync(join(target.home, "system", "memory", "MEMORY.md"), "utf8")).toContain("只属于写作的记忆");
      const knowledge = await target.runtime.knowledge.list({ assistantId: imported.id });
      expect(knowledge.entries.map((entry) => entry.name)).toContain("风格指南");
      expect(readFileSync(knowledge.entries.find((entry) => entry.name === "风格指南")!.path, "utf8")).toBe("使用短句。");
    } finally { clearImportStaging(); source.close(); target.close(); }
  });

  it("v1 包仍按旧字段导入，v2 包不会被只支持 v1 的旧校验器误当作 v1", async () => {
    const hob = makeHob();
    try {
      const v1 = makePack({ "assistants/a1/profile.json": JSON.stringify({ name: "旧助手", instructions: "旧人格" }) }, { schemaVersion: 1, minHobVersion: "1.24.1" });
      const inspected = stageImport(hob.runtime, v1);
      const result = await commitImport(hob.runtime, { importId: inspected.importId, expectedRevision: inspected.planRevision, packageSha256: inspected.packageSha256 });
      const imported = hob.runtime.store.assistant(result.assistants[0]!.id)!;
      expect(imported.instructions).toBe("旧人格");
      expect(imported.persona).toBeUndefined();
      const v2 = makePack({ "assistants/a1/profile.json": JSON.stringify({ name: "新助手", persona: "新人格" }) }, { schemaVersion: 2, minHobVersion: "1.24.1" });
      expect(() => stageImport(hob.runtime, v2)).not.toThrow();
    } finally { clearImportStaging(); hob.close(); }
  });

  it("知识库超过 5 MiB 时按最近更新时间截断，并把每篇未打包文档列入预览问题", () => {
    const candidates = Array.from({ length: 12 }, (_, index) => ({ name: `文档-${index}`, collectionId: "kc1", content: encoder.encode(`${index}${"x".repeat(449_999)}`) }));
    const selected = selectKnowledgeBudget(candidates);
    expect(selected.selected.length).toBe(11);
    expect(selected.bytes).toBeLessThanOrEqual(5 * 1024 * 1024);
    expect(selected.skipped.map((item) => item.candidate.name)).toEqual(["文档-11"]);
    expect(selected.skipped.every((item) => item.reason.includes("预算"))).toBe(true);
  });

  it("人格字段优先于废弃 instructions，导出包不携带旧人格", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant(assistant({ persona: "权威人格", instructions: "旧字段" }));
      const built = await buildPack(hob.runtime, { kind: "assistant", id: "writer" });
      const profile = JSON.parse(zipText(built, "assistants/a1/profile.json")) as Record<string, unknown>;
      expect(profile.persona).toBe("权威人格");
      expect(profile).not.toHaveProperty("instructions");
    } finally { clearImportStaging(); hob.close(); }
  });

  it("记忆归属索引排除 user 条目和其他助手条目", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant(assistant());
      hob.runtime.store.saveAssistant(assistant({ id: "editor", name: "编辑" }));
      writeFileSync(join(hob.home, "assistants", "writer", "router.jsonl"), `${JSON.stringify({ type: "session", id: "11111111-0000-0000-0000-000000000000" })}\n`);
      writeFileSync(join(hob.home, "assistants", "editor", "router.jsonl"), `${JSON.stringify({ type: "session", id: "22222222-0000-0000-0000-000000000000" })}\n`);
      mkdirSync(join(hob.home, "system", "memory"), { recursive: true });
      writeFileSync(join(hob.home, "system", "memory", "MEMORY.md"), [
        "<!-- 2026-12-14 10:00:00 [11111111] -->\n写作记忆",
        "<!-- 2026-12-14 10:00:01 [22222222] -->\n编辑记忆",
        "<!-- 2026-12-14 10:00:02 [user] -->\n用户记忆",
      ].join("\n\n") + "\n");
      const built = await buildPack(hob.runtime, { kind: "assistant", id: "writer" });
      const memory = zipText(built, "assistants/a1/memory.md");
      expect(memory).toContain("写作记忆");
      expect(memory).not.toContain("编辑记忆");
      expect(memory).not.toContain("用户记忆");
    } finally { clearImportStaging(); hob.close(); }
  });

  it("v1 包带 v2 路径、或 v2 知识库清单不完整，都被明确拒绝", () => {
    const hob = makeHob();
    try {
      const knowledge = { "knowledge/entries.json": "[]", "knowledge/collections.json": "[]" };
      const v1WithMemory = makePack({ "assistants/a1/profile.json": JSON.stringify({ name: "旧助手" }), "assistants/a1/memory.md": "<!-- 2026-12-14 10:00:00 [abcd1234] -->\n旧包不该有记忆\n" }, { schemaVersion: 1 });
      expect(() => stageImport(hob.runtime, v1WithMemory)).toThrowError(/白名单|v2/);
      const v1WithKnowledge = makePack({ "assistants/a1/profile.json": JSON.stringify({ name: "旧助手" }), ...knowledge }, { schemaVersion: 1 });
      expect(() => stageImport(hob.runtime, v1WithKnowledge)).toThrowError(/白名单|v2/);
      const missingCollections = makePack({ "assistants/a1/profile.json": JSON.stringify({ name: "新助手" }), "knowledge/entries.json": "[]" }, { schemaVersion: 2 });
      expect(() => stageImport(hob.runtime, missingCollections)).toThrowError(/entries\.json|collections\.json/);
    } finally { clearImportStaging(); hob.close(); }
  });

  it("包里的 memory.md 不接受 user 条目和非法的元数据行", () => {
    const hob = makeHob();
    try {
      const userEntry = makePack({
        "assistants/a1/profile.json": JSON.stringify({ name: "新助手" }),
        "assistants/a1/memory.md": "<!-- 2026-12-14 10:00:00 [user] -->\n不该进包的记忆\n",
      }, { schemaVersion: 2 });
      expect(() => stageImport(hob.runtime, userEntry)).toThrowError(/user/);
      const badFormat = makePack({
        "assistants/a1/profile.json": JSON.stringify({ name: "新助手" }),
        "assistants/a1/memory.md": "没有元数据行的一段文字\n",
      }, { schemaVersion: 2 });
      expect(() => stageImport(hob.runtime, badFormat)).toThrowError(/格式无效/);
    } finally { clearImportStaging(); hob.close(); }
  });
});
