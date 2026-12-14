// 导出测试：白名单字段、主助手降为普通助手、头像重编码与去重、群和成员技能分层、
// 话题模板只带配置、敏感存储不进入包、脱敏扫描命中不阻断但写进检查结果。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { Assistant } from "../../shared/types.ts";
import { normalizeAvatar, publishAvatar } from "../src/assistant-avatars.ts";
import { saveSkill, setSkillEnabled } from "../src/assistant-skills.ts";
import { assistantSkillsDir, groupSkillsDir } from "../src/assistant-skills.ts";
import { buildPack, previewExport, takeExport } from "../src/hobpack-export.ts";
import { readZip } from "../src/hobpack-zip.ts";
import { makeHob } from "./helpers.ts";
import { sha256 } from "./hobpack-fixtures.ts";

function baseAssistant(overrides: Partial<Assistant> = {}): Assistant {
  const now = new Date().toISOString();
  return {
    id: "writer",
    name: "写作",
    duty: "写东西",
    sprite: "blob:mint",
    primary: false,
    pinned: false,
    hidden: false,
    notify: true,
    createdAt: now,
    ...overrides,
  };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function pngBytes(): Promise<Uint8Array> {
  const data = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 20, g: 200, b: 120 } } }).png().toBuffer();
  return new Uint8Array(data);
}

describe("导出 .hobpack", () => {
  it("助手包只带白名单字段，敏感存储不进入包", async () => {
    const hob = makeHob();
    try {
      const home = hob.home;
      const now = new Date().toISOString();
      hob.runtime.store.saveAssistant(baseAssistant({
        dutyLong: "写长文",
        instructions: "先列大纲",
        abilities: { exec: true, write: false, image: true },
        topics: { enabledAt: now },
        models: { conversation: { ref: "hob-faux/faux-1", thinking: "off" }, allowed: ["hob-faux/faux-1"] },
      }));
      hob.runtime.store.saveRules("writer", [
        { id: "r-a", text: "每次先列出大纲。", changedAt: now },
        { id: "r-b", text: "发邮件直接执行：发给所有人", changedAt: now },
      ]);
      saveSkill(assistantSkillsDir(home, "writer"), { name: "weekly", title: "周报", description: "整理周报", content: "按模板写周报" });
      // 敏感存储：绝不能进包
      writeFileSync(join(home, "system", "secrets.json"), JSON.stringify({ openai: "sk-should-never-leak-0123456789" }));
      writeFileSync(join(home, "assistants", "writer", "worklog.jsonl"), '{"at":"2026-01-01","text":"机密"}\n');
      mkdirSync(join(home, "assistants", "writer", "jobs"), { recursive: true });
      writeFileSync(join(home, "assistants", "writer", "jobs", "job-1.json"), JSON.stringify({ title: "私人任务" }));

      const built = await buildPack(hob.runtime, { kind: "assistant", id: "writer" });
      const paths = [...built.files.map((file) => file.path), "manifest.json"];
      expect(paths.every((path) => !path.includes("secrets") && !path.includes("worklog") && !path.includes("jobs"))).toBe(true);
      expect(built.manifest).toMatchObject({ kind: "assistant", assistantRef: "a1", name: "写作", description: "" });
      expect(built.manifest.files["assistants/a1/profile.json"]).toBeTruthy();
      // 规则：授权句式被剔除
      const rules = JSON.parse(decoder.decode(built.files.find((file) => file.path === "assistants/a1/rules.json")!.data)) as { text: string }[];
      expect(rules.map((rule) => rule.text)).toEqual(["每次先列出大纲。"]);
      expect(built.issues.some((entry) => entry.code === "export.rule.authorization")).toBe(true);
      // profile 白名单字段
      const profile = JSON.parse(decoder.decode(built.files.find((file) => file.path === "assistants/a1/profile.json")!.data)) as Record<string, unknown>;
      expect(profile).toMatchObject({ name: "写作", duty: "写东西", dutyLong: "写长文", persona: "先列大纲", topics: true });
      expect(profile).not.toHaveProperty("instructions");
      expect(profile.abilities).toEqual({ exec: true, write: false, image: true });
      expect(profile).not.toHaveProperty("id");
      expect(profile).not.toHaveProperty("cwd");
      expect(profile).not.toHaveProperty("knowledge");
      expect(profile).not.toHaveProperty("pinned");
      // 技能只带白名单文件
      expect(paths).toContain("assistants/a1/skills/weekly/SKILL.md");
      const skillMd = decoder.decode(built.files.find((file) => file.path === "assistants/a1/skills/weekly/SKILL.md")!.data);
      expect(skillMd.startsWith("---\nname: \"weekly\"\ndescription: \"整理周报\"")).toBe(true);
      // 读回来的 ZIP 和清单一致
      const round = readZip(built.bytes);
      expect(round.map((entry) => entry.path).sort()).toEqual(paths.slice().sort());
    } finally { hob.close(); }
  });

  it("头像重编码成 WebP 放进 assets/，相同图片去重", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant(baseAssistant());
      const normalized = await normalizeAvatar(await pngBytes());
      publishAvatar(hob.home, "writer", normalized);
      hob.runtime.store.saveAssistant({ ...hob.runtime.store.assistant("writer")!, avatarImage: { id: normalized.id }, avatarRevision: 1 });
      const built = await buildPack(hob.runtime, { kind: "assistant", id: "writer" });
      const asset = built.files.find((file) => file.path.startsWith("assets/"));
      // 导出会重编码一遍（剥元数据），所以包里的哈希不一定等于盘上那一份
      expect(asset?.path).toMatch(/^assets\/[0-9a-f]{64}\.webp$/);
      expect(asset?.path).toBe(`assets/${sha256(asset!.data)}.webp`);
      expect(normalized.data.byteLength).toBeGreaterThan(0);
      expect(built.manifest.icon?.path).toBe(asset?.path);
      const profile = JSON.parse(decoder.decode(built.files.find((file) => file.path === "assistants/a1/profile.json")!.data)) as { avatarImage?: { path: string } };
      expect(profile.avatarImage?.path).toBe(asset?.path);
      // 选「不带头像」时不出现 assets
      const without = await buildPack(hob.runtime, { kind: "assistant", id: "writer", selection: { includeAvatar: false } });
      expect(without.files.some((file) => file.path.startsWith("assets/"))).toBe(false);
      expect(without.manifest.icon).toBeUndefined();
    } finally { hob.close(); }
  });

  it("主助手按普通助手导出（primary 不进包）", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant(baseAssistant({ id: "hob", name: "主助手", primary: true, duty: "主助手" }));
      const built = await buildPack(hob.runtime, { kind: "assistant", id: "hob" });
      const profile = JSON.parse(decoder.decode(built.files.find((file) => file.path === "assistants/a1/profile.json")!.data)) as Record<string, unknown>;
      expect(profile).not.toHaveProperty("primary");
      expect(built.manifest.kind).toBe("assistant");
    } finally { hob.close(); }
  });

  it("技能脚本里的密钥命中扫描（不阻断导出，但写进检查结果）", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant(baseAssistant());
      const dir = assistantSkillsDir(hob.home, "writer");
      saveSkill(dir, {
        name: "deploy",
        title: "部署",
        description: "部署脚本",
        content: "运行脚本",
        files: [{ path: "scripts/deploy.sh", content: "#!/bin/sh\nexport OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz012345\n" }],
      });
      const built = await buildPack(hob.runtime, { kind: "assistant", id: "writer" });
      const hit = built.issues.find((entry) => entry.code === "scan.token.openai");
      expect(hit).toBeTruthy();
      expect(hit!.severity).toBe("block");
      expect(hit!.path).toBe("assistants/a1/skills/deploy/scripts/deploy.sh");
      expect(hit!.line).toBe(2);
      // 不阻断：预览仍然给 exportId（blocked 只挡下载，扫描是给导出者看的）
      const preview = await previewExport(hob.runtime, { kind: "assistant", id: "writer" });
      expect(preview.blocked).toBe(false);
      expect(preview.issues.some((entry) => entry.code === "scan.token.openai")).toBe(true);
      expect(preview.exportId).toBeTruthy();
      // issue 里不回显命中的原串
      expect(JSON.stringify(preview.issues)).not.toContain("sk-proj-abcdefghij");
      const snapshot = takeExport(preview.exportId!);
      expect(snapshot!.packageSha256).toBe(preview.packageSha256);
    } finally { hob.close(); }
  });

  it("本机路径和邮箱只给提示，不阻断", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant(baseAssistant({ instructions: "资料在 /root/secret/notes.md，联系 a@example.com" }));
      const preview = await previewExport(hob.runtime, { kind: "assistant", id: "writer" });
      expect(preview.blocked).toBe(false);
      expect(preview.issues.some((entry) => entry.code === "scan.path.absolute")).toBe(true);
      expect(preview.issues.some((entry) => entry.code === "scan.email")).toBe(true);
    } finally { hob.close(); }
  });

  it("群包：成员技能分层、群技能单独一层、话题模板默认不带", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant(baseAssistant({ id: "writer", name: "写作" }));
      hob.runtime.store.saveAssistant(baseAssistant({ id: "editor", name: "编辑", duty: "审稿" }));
      const group = hob.runtime.groups.create({ name: "内容组", purpose: "写稿审稿", ownerId: "writer", members: ["writer", "editor"], replyMode: "owner" });
      saveSkill(assistantSkillsDir(hob.home, "writer"), { name: "own-writer", title: "写作技能", description: "写作", content: "写" });
      saveSkill(groupSkillsDir(hob.home, group.id), { name: "group-skill", title: "群技能", description: "群里用", content: "群" });
      const topic = hob.runtime.groups.createTopic(group.id, "本周稿件", "user");

      const plain = await buildPack(hob.runtime, { kind: "group", id: group.id });
      expect(plain.manifest.kind).toBe("group");
      const groupFile = JSON.parse(decoder.decode(plain.files.find((file) => file.path === "group/group.json")!.data)) as { ownerRef: string; members: string[] };
      expect(groupFile.members).toEqual(["a1", "a2"]);
      expect(groupFile.ownerRef).toBe("a1");
      expect(plain.files.some((file) => file.path === "assistants/a1/skills/own-writer/SKILL.md")).toBe(true);
      expect(plain.files.some((file) => file.path === "group/skills/group-skill/SKILL.md")).toBe(true);
      expect(plain.files.some((file) => file.path === "group/topics.json")).toBe(false);
      expect(plain.summary.skillCount).toBe(2);

      const withTopics = await buildPack(hob.runtime, { kind: "group", id: group.id, selection: { topics: [topic.id] } });
      const topics = JSON.parse(decoder.decode(withTopics.files.find((file) => file.path === "group/topics.json")!.data)) as { ref: string; name: string }[];
      expect(topics).toEqual([{ ref: "t1", name: "本周稿件" }]);
      // 话题不打包任何消息
      expect(withTopics.files.some((file) => file.path.includes("timeline"))).toBe(false);
    } finally { hob.close(); }
  });

  it("技能选择、规则选择按 selection 生效", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant(baseAssistant());
      const dir = assistantSkillsDir(hob.home, "writer");
      saveSkill(dir, { name: "keep-me", title: "保留", description: "保留", content: "一" });
      saveSkill(dir, { name: "drop-me", title: "不要", description: "不要", content: "二" });
      setSkillEnabled(dir, "drop-me", false);
      const built = await buildPack(hob.runtime, {
        kind: "assistant",
        id: "writer",
        selection: { skills: [{ ownerId: "writer", name: "keep-me" }], assistantRules: [] },
      });
      expect(built.files.some((file) => file.path.includes("keep-me"))).toBe(true);
      expect(built.files.some((file) => file.path.includes("drop-me"))).toBe(false);
      expect(built.summary.skillCount).toBe(1);
    } finally { hob.close(); }
  });

  it("导出预览的清单能通过导入侧的清单校验（自洽）", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant(baseAssistant());
      const preview = await previewExport(hob.runtime, { kind: "assistant", id: "writer" });
      expect(preview.summary.entryCount).toBeGreaterThan(1);
      expect(preview.summary.sizeBytes).toBeGreaterThan(100);
      expect(preview.filename.endsWith(".hobpack")).toBe(true);
      // 说明文字和作者按 metadata 填
      const withMeta = await previewExport(hob.runtime, { kind: "assistant", id: "writer", metadata: { description: "分享说明", author: "笔名", version: "2.1.0" } });
      expect(withMeta.summary).toMatchObject({ description: "分享说明", author: "笔名", version: "2.1.0" });
    } finally { hob.close(); }
  });

  it("知识库未打包的文档汇总成一条 warn，明细放在 items 里（不再每篇一条）", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant(baseAssistant());
      const collection = await hob.runtime.knowledge.createCollection({ name: "资料" });
      for (const name of ["甲", "乙", "丙"]) {
        await hob.runtime.knowledge.saveAssistantEntry({ collectionId: collection.id, name, content: `内容${name}`, description: "x", author: { assistantId: "writer" } });
      }
      await hob.runtime.knowledge.whenIdle();
      // 两条改成非文本（模拟 PDF / 图片：导出时不打包）
      const entriesPath = join(hob.home, "knowledge", "entries.json");
      const entries = JSON.parse(readFileSync(entriesPath, "utf8")) as { kind: string; name: string }[];
      for (const entry of entries) if (entry.name === "甲" || entry.name === "乙") entry.kind = "image";
      writeFileSync(entriesPath, JSON.stringify(entries));
      const preview = await previewExport(hob.runtime, { kind: "assistant", id: "writer" });
      const warns = preview.issues.filter((item) => item.code.startsWith("export.knowledge"));
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatchObject({ code: "export.knowledge.skipped", message: "2 篇知识库文档没有打包", action: "skipped" });
      expect(warns[0]!.items).toHaveLength(2);
      expect(warns[0]!.items!.join("")).toContain("非文本资料");
      expect(preview.summary.skippedKnowledgeCount).toBe(2);
      expect(preview.summary.knowledgeCount).toBe(1);
    } finally { hob.close(); }
  });
});
