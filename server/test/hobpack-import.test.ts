// 导入测试：附录 B 最小包往返、坏哈希/坏版本、路径穿越、技能脚本默认停用与逐条确认、
// 群成员的四种模式、话题模板、重名自动加后缀、脱敏命中拒绝提交。
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Assistant } from "../../shared/types.ts";
import { clearImportStaging, commitImport, planImport, readStagedText, stageImport } from "../src/hobpack-import.ts";
import { HobpackError } from "../src/hobpack-schema.ts";
import { readZip } from "../src/hobpack-zip.ts";
import { APPENDIX_B_PROFILE, appendixBPack, makePack, sha256 } from "./hobpack-fixtures.ts";
import { makeHob } from "./helpers.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function baseAssistant(overrides: Partial<Assistant> = {}): Assistant {
  const now = new Date().toISOString();
  return { id: "writer", name: "写作", duty: "写东西", sprite: "blob:mint", primary: false, pinned: false, hidden: false, notify: true, createdAt: now, ...overrides };
}

const skillMd = (name: string, title = "标题") => `---\nname: ${name}\ndescription: "做事"\nmetadata:\n  title: ${title}\n---\n\n正文\n`;

function skillPack(skillName: string, script = "#!/bin/sh\necho hi\n"): Uint8Array {
  return makePack({
    "assistants/a1/profile.json": APPENDIX_B_PROFILE,
    [`assistants/a1/skills/${skillName}/SKILL.md`]: skillMd(skillName),
    [`assistants/a1/skills/${skillName}/scripts/run.sh`]: script,
    [`assistants/a1/skills/${skillName}/references/notes.md`]: "参考资料\n",
  });
}

function groupPack(): Uint8Array {
  const profile = (name: string) => JSON.stringify({ name, duty: "干活" });
  return makePack({
    "group/group.json": JSON.stringify({ name: "内容组", purpose: "写稿", ownerRef: "a1", members: ["a1", "a2", "a3", "a4"], replyMode: "owner" }),
    "group/rules.json": JSON.stringify([{ ref: "r1", text: "先写大纲。" }, { ref: "r2", text: "稿子要短。" }]),
    "group/topics.json": JSON.stringify([{ ref: "t1", name: "本周稿件" }, { ref: "t2", name: "下周稿件" }]),
    "assistants/a1/profile.json": profile("主编"),
    "assistants/a2/profile.json": profile("记者"),
    "assistants/a3/profile.json": profile("校对"),
    "assistants/a4/profile.json": profile("外援"),
  }, { kind: "group", name: "内容组" });
}

describe("导入 .hobpack", () => {
  it("附录 B 的最小包能往返（字节、大小、哈希都和文档一致）", async () => {
    const hob = makeHob();
    try {
      // 文档里的 minHobVersion 是 1.30.0，本机 1.24.1 会拒绝——这本身就是最小版本校验的用例
      expect(() => stageImport(hob.runtime, appendixBPack())).toThrow(/要求 Hob 1\.30\.0/);
      const pack = appendixBPack({ minHobVersion: "1.24.1" });
      const inspected = stageImport(hob.runtime, pack);
      expect(inspected.preview).toMatchObject({ kind: "assistant", name: "周报助手", assistantCount: 1, skillCount: 0, ruleCount: 0 });
      expect(inspected.preview.members[0]).toMatchObject({ ref: "a1", name: "周报助手", suggestedMode: "create" });
      expect(inspected.packageSha256).toBe(sha256(pack));
      const result = await commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: inspected.planRevision,
        packageSha256: inspected.packageSha256,
      });
      expect(result.activationPending).toBe(true);
      expect(result.assistants).toHaveLength(1);
      const created = hob.runtime.store.assistant(result.assistants[0]!.id)!;
      expect(created.name).toBe("周报助手");
      expect(created.duty).toBe("整理周报");
      expect(created.primary).toBe(false);
      // 能力默认全关，等用户激活时逐项批准
      expect(created.abilities).toEqual({ exec: false, write: false, image: false });
      // 技能索引没有写（没有技能）
      expect(existsSync(join(hob.home, "assistants", created.id, "skills"))).toBe(false);
      // 幂等：同一个 importId + 同样的参数再提交返回同一结果
      const again = await commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: inspected.planRevision,
        packageSha256: inspected.packageSha256,
      });
      expect(again).toEqual(result);
      // 导入记录
      const records = JSON.parse(readFileSync(join(hob.home, "system", "hobpack-imports.json"), "utf8")) as { id: string; activationPending: boolean }[];
      expect(records.at(-1)).toMatchObject({ id: result.importRecord, activationPending: true });
    } finally { clearImportStaging(); hob.close(); }
  });

  it("坏哈希、坏 schemaVersion、路径穿越、多余文件都拒绝", async () => {
    const hob = makeHob();
    try {
      const good = appendixBPack({ minHobVersion: "1.24.1" });
      const badHash = makePack({ "assistants/a1/profile.json": APPENDIX_B_PROFILE }, { minHobVersion: "1.24.1", wrongHashFor: "assistants/a1/profile.json" });
      expect(() => stageImport(hob.runtime, badHash)).toThrow(HobpackError);
      expect(() => stageImport(hob.runtime, badHash)).toThrow(/哈希和清单不一致/);
      const badSchema = makePack({ "assistants/a1/profile.json": APPENDIX_B_PROFILE }, { schemaVersion: 3 });
      expect(() => stageImport(hob.runtime, badSchema)).toThrow(/不认识的包格式版本/);
      // 路径穿越：读 ZIP 这一层就拒
      const traversal = makePack({ "assistants/a1/profile.json": APPENDIX_B_PROFILE }, { extra: [{ path: "../evil.txt", data: encoder.encode("x") }] });
      expect(() => stageImport(hob.runtime, traversal)).toThrow(/路径/);
      // 白名单外（比如把 secrets.json 塞进来）也拒
      const sneaky = makePack({ "assistants/a1/profile.json": APPENDIX_B_PROFILE, "system/secrets.json": "{}" });
      expect(() => stageImport(hob.runtime, sneaky)).toThrow(/白名单|路径/);
      // 清单没列的文件
      const unreferenced = makePack({ "assistants/a1/profile.json": APPENDIX_B_PROFILE }, { omitFromManifest: ["assistants/a1/profile.json"] });
      expect(() => stageImport(hob.runtime, unreferenced)).toThrow(/助手包缺少入口档案|清单没列|哈希和清单不一致/);
      expect(good.byteLength).toBeGreaterThan(0);
    } finally { clearImportStaging(); hob.close(); }
  });

  it("技能脚本逐条确认：没确认不给提交，确认后默认停用、只进隔离区", async () => {
    const hob = makeHob();
    try {
      const inspected = stageImport(hob.runtime, skillPack("weekly"));
      expect(inspected.preview.scriptFileCount).toBe(1);
      expect(inspected.preview.skills[0]).toMatchObject({ name: "weekly", enabled: false, includeByDefault: true });
      expect(inspected.preview.skills[0]!.scripts[0]!.path).toBe("scripts/run.sh");
      // 脚本原文可以按行读
      const file = readStagedText(inspected.importId, "assistants/a1/skills/weekly/scripts/run.sh");
      expect(file.text).toContain("echo hi");
      expect(file.sha256).toBe(sha256("#!/bin/sh\necho hi\n"));
      // 没有脚本决定 → 422 HOBPACK_APPROVAL_REQUIRED
      await expect(commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: inspected.planRevision,
        packageSha256: inspected.packageSha256,
      })).rejects.toMatchObject({ code: "HOBPACK_APPROVAL_REQUIRED" });
      // 哈希不对 → HOBPACK_HASH_MISMATCH
      await expect(commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: inspected.planRevision,
        packageSha256: inspected.packageSha256,
        scriptDecisions: [{ path: "assistants/a1/skills/weekly/scripts/run.sh", sha256: "0".repeat(64), decision: "retainDisabled" }],
      })).rejects.toMatchObject({ code: "HOBPACK_HASH_MISMATCH" });
      // 正确确认 → 建成，技能在隔离区
      const result = await commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: inspected.planRevision,
        packageSha256: inspected.packageSha256,
        scriptDecisions: [{ path: "assistants/a1/skills/weekly/scripts/run.sh", sha256: file.sha256, decision: "retainDisabled" }],
      });
      expect(result.skills).toEqual([{ owner: "assistant:a1", name: "weekly", status: "quarantined", files: 3, scripts: 1 }]);
      const id = result.assistants[0]!.id;
      // 没有写技能索引、没有进技能目录
      expect(existsSync(join(hob.home, "assistants", id, "skills"))).toBe(false);
      const quarantine = join(hob.home, "system", "hobpack-quarantine", inspected.importId, "assistant-a1", "weekly");
      expect(readdirSync(quarantine).sort()).toEqual(["SKILL.md", "pack-meta.json", "references", "scripts"]);
      expect(readFileSync(join(quarantine, "scripts", "run.sh"), "utf8")).toContain("echo hi");
      const meta = JSON.parse(readFileSync(join(quarantine, "pack-meta.json"), "utf8")) as { enabled: boolean; scripts: unknown[]; activationPending: boolean };
      expect(meta).toMatchObject({ enabled: false, activationPending: true });
      expect(meta.scripts).toHaveLength(1);
      // 助手自己的技能列表里看不到这份技能
      expect(hob.runtime.store.assistant(id)!.name).toBe("周报助手");
    } finally { clearImportStaging(); hob.close(); }
  });

  it("脚本选「不导入」时整份技能剔除", async () => {
    const hob = makeHob();
    try {
      const inspected = stageImport(hob.runtime, skillPack("weekly"));
      const result = await commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: inspected.planRevision,
        packageSha256: inspected.packageSha256,
        scriptDecisions: [{ path: "assistants/a1/skills/weekly/scripts/run.sh", sha256: sha256("#!/bin/sh\necho hi\n"), decision: "skip" }],
      });
      expect(result.skills).toEqual([{ owner: "assistant:a1", name: "weekly", status: "skipped", files: 0, scripts: 1 }]);
      expect(existsSync(join(hob.home, "system", "hobpack-quarantine", inspected.importId, "assistant-a1", "weekly"))).toBe(false);
    } finally { clearImportStaging(); hob.close(); }
  });

  it("技能整份不选时既不要求脚本确认，也不落隔离区", async () => {
    const hob = makeHob();
    try {
      const inspected = stageImport(hob.runtime, skillPack("weekly"));
      const plan = planImport(hob.runtime, inspected.importId, inspected.planRevision, {
        skillChoices: [{ owner: "assistant:a1", name: "weekly", include: false }],
      });
      expect(plan.preview.scriptFileCount).toBe(0);
      expect(plan.preview.writeCount.skills).toBe(0);
      // 旧计划版本不能再用
      await expect(commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: inspected.planRevision,
        packageSha256: inspected.packageSha256,
      })).rejects.toMatchObject({ code: "HOBPACK_PLAN_STALE" });
      const result = await commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: plan.planRevision,
        packageSha256: inspected.packageSha256,
        choices: plan.choices,
      });
      expect(result.skills).toEqual([]);
    } finally { clearImportStaging(); hob.close(); }
  });

  it("commit 不带 choices 时沿用 plan 存下的选择（不按默认重算）", async () => {
    const hob = makeHob();
    try {
      const inspected = stageImport(hob.runtime, skillPack("weekly"));
      const plan = planImport(hob.runtime, inspected.importId, inspected.planRevision, {
        skillChoices: [{ owner: "assistant:a1", name: "weekly", include: false }],
      });
      expect(plan.preview.skillCount).toBe(0);
      expect(plan.preview.scriptFileCount).toBe(0);
      // 不带 choices、也不带 scriptDecisions：应该按 plan 走，不能要求脚本确认
      const result = await commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: plan.planRevision,
        packageSha256: inspected.packageSha256,
      });
      expect(result.skills).toEqual([]);
      expect(existsSync(join(hob.home, "system", "hobpack-quarantine", inspected.importId))).toBe(false);

      // 空对象也算没带（设计文档的 commit 请求体本来就没有 choices）
      const second = stageImport(hob.runtime, skillPack("weekly"));
      const secondPlan = planImport(hob.runtime, second.importId, second.planRevision, {
        skillChoices: [{ owner: "assistant:a1", name: "weekly", include: false }],
      });
      const empty = await commitImport(hob.runtime, {
        importId: second.importId,
        expectedRevision: secondPlan.planRevision,
        packageSha256: second.packageSha256,
        choices: {},
      });
      expect(empty.skills).toEqual([]);
    } finally { clearImportStaging(); hob.close(); }
  });

  it("提交失败时不留下空隔离区目录和 .tmp 文件", async () => {
    const hob = makeHob();
    try {
      const inspected = stageImport(hob.runtime, skillPack("weekly"));
      // 故障注入：把导入记录文件换成目录，写记录（rename）时必然失败
      const importsFile = join(hob.home, "system", "hobpack-imports.json");
      expect(existsSync(importsFile)).toBe(false);
      mkdirSync(importsFile);
      const tempFiles = () => readdirSync(join(hob.home, "system")).filter((name) => name.endsWith(".tmp"));
      expect(tempFiles()).toEqual([]);
      await expect(commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: inspected.planRevision,
        packageSha256: inspected.packageSha256,
        scriptDecisions: [{ path: "assistants/a1/skills/weekly/scripts/run.sh", sha256: sha256("#!/bin/sh\necho hi\n"), decision: "retainDisabled" }],
      })).rejects.toThrow();
      // 助手回滚、隔离区整棵 <importId> 收干净、没留 .tmp
      expect(hob.runtime.store.assistants().some((assistant) => assistant.name === "周报助手")).toBe(false);
      expect(existsSync(join(hob.home, "system", "hobpack-quarantine", inspected.importId))).toBe(false);
      expect(tempFiles()).toEqual([]);
      // 修好故障后重试同一个 importId 仍然能成功
      rmSync(importsFile, { recursive: true, force: true });
      const result = await commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: inspected.planRevision,
        packageSha256: inspected.packageSha256,
        scriptDecisions: [{ path: "assistants/a1/skills/weekly/scripts/run.sh", sha256: sha256("#!/bin/sh\necho hi\n"), decision: "retainDisabled" }],
      });
      expect(result.skills).toEqual([{ owner: "assistant:a1", name: "weekly", status: "quarantined", files: 3, scripts: 1 }]);
      expect(readFileSync(importsFile, "utf8")).toContain(result.importRecord);
    } finally { clearImportStaging(); hob.close(); }
  });

  it("脱敏命中高置信度凭据时拒绝提交", async () => {
    const hob = makeHob();
    try {
      const pack = skillPack("leaky", "#!/bin/sh\nexport GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\n");
      const inspected = stageImport(hob.runtime, pack);
      expect(inspected.issues.some((entry) => entry.code === "scan.token.github" && entry.severity === "block")).toBe(true);
      expect(JSON.stringify(inspected.issues)).not.toContain("ghp_abcdefghij");
      await expect(commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: inspected.planRevision,
        packageSha256: inspected.packageSha256,
        scriptDecisions: [{ path: "assistants/a1/skills/leaky/scripts/run.sh", sha256: sha256("#!/bin/sh\nexport GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\n"), decision: "retainDisabled" }],
      })).rejects.toMatchObject({ code: "HOBPACK_CONTENT_REJECTED" });
      expect(hob.runtime.store.assistants().some((assistant) => assistant.name === "周报助手")).toBe(false);
    } finally { clearImportStaging(); hob.close(); }
  });

  it("重名时 create 自动加后缀", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant(baseAssistant({ id: "writer", name: "周报助手" }));
      const inspected = stageImport(hob.runtime, appendixBPack({ minHobVersion: "1.24.1" }));
      expect(inspected.preview.members[0]).toMatchObject({ nameConflict: true, suggestedName: "周报助手（2）" });
      const result = await commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: inspected.planRevision,
        packageSha256: inspected.packageSha256,
      });
      expect(result.assistants[0]!.name).toBe("周报助手（2）");
      expect(result.assistants[0]!.id).not.toBe("writer");
      // 纯中文名字不能把「（2）」里的数字当成 ID
      expect(result.assistants[0]!.id).toMatch(/^a-[a-z0-9]{6}$/);
    } finally { clearImportStaging(); hob.close(); }
  });

  it("群成员四种模式：新建 / 副本 / 复用 / 跳过", async () => {
    const hob = makeHob();
    try {
      hob.runtime.store.saveAssistant(baseAssistant({ id: "existing", name: "现有助手" }));
      const inspected = stageImport(hob.runtime, groupPack());
      expect(inspected.preview.members.map((member) => member.ref)).toEqual(["a1", "a2", "a3", "a4"]);
      expect(inspected.preview.topics.map((topic) => topic.ref)).toEqual(["t1", "t2"]);
      expect(inspected.preview.rules.map((rule) => rule.ref)).toEqual(["r1", "r2"]);
      const plan = planImport(hob.runtime, inspected.importId, inspected.planRevision, {
        members: [
          { ref: "a1", mode: "create" },
          { ref: "a2", mode: "copy", name: "记者（副本）" },
          { ref: "a3", mode: "reuse", existingAssistantId: "existing" },
          { ref: "a4", mode: "skip" },
        ],
        topicRefs: ["t1"],
        groupName: "新内容组",
      });
      expect(plan.preview.writeCount).toMatchObject({ assistants: 2, groups: 1, topics: 1 });
      const result = await commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: plan.planRevision,
        packageSha256: inspected.packageSha256,
        choices: plan.choices,
      });
      expect(result.assistants.map((assistant) => [assistant.ref, assistant.mode])).toEqual([["a1", "create"], ["a2", "copy"], ["a3", "reuse"]]);
      expect(result.assistants[2]!.id).toBe("existing");
      expect(result.group?.name).toBe("新内容组");
      const group = hob.runtime.store.group(result.group!.id)!;
      expect(group.members).toHaveLength(3);
      expect(group.members).toContain("existing");
      expect(group.ownerId).toBe(result.assistants[0]!.id);
      // 话题模板只生成空话题：有 parentId、没有消息
      expect(result.topics).toHaveLength(1);
      const topic = hob.runtime.store.group(result.topics[0]!.id)!;
      expect(topic.parentId).toBe(group.id);
      expect(topic.createdBy).toBe("user");
      expect(hob.runtime.groups.items(topic.id, { limit: 50 }).items).toHaveLength(0);
      // 群规则换成了新的 r- id
      const rules = hob.runtime.store.groupParentRules(group.id);
      expect(rules.map((rule) => rule.text)).toEqual(["先写大纲。", "稿子要短。"]);
      expect(rules.every((rule) => rule.id.startsWith("r-"))).toBe(true);
      // 群主不能跳过
      const another = stageImport(hob.runtime, groupPack());
      const blocked = planImport(hob.runtime, another.importId, another.planRevision, {
        members: [{ ref: "a1", mode: "skip" }],
      });
      expect(blocked.preview.issues.some((entry) => entry.code === "plan.member.owner-skip")).toBe(true);
      // 复用主助手也不行
      const third = stageImport(hob.runtime, groupPack());
      const blockedReuse = planImport(hob.runtime, third.importId, third.planRevision, {
        members: [{ ref: "a2", mode: "reuse", existingAssistantId: "hob" }],
      });
      expect(blockedReuse.preview.issues.some((entry) => entry.code === "plan.member.reuse-primary")).toBe(true);
    } finally { clearImportStaging(); hob.close(); }
  });

  it("ASCII 名字用 slug 当 ID，撞了再加随机短串", async () => {
    const hob = makeHob();
    try {
      const pack = makePack({ "assistants/a1/profile.json": JSON.stringify({ name: "Weekly Writer", duty: "写" }) }, { minHobVersion: "1.24.1", name: "Weekly Writer" });
      const inspected = stageImport(hob.runtime, pack);
      const result = await commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: inspected.planRevision,
        packageSha256: inspected.packageSha256,
      });
      expect(result.assistants[0]!.id).toBe("weekly-writer");
      expect(hob.runtime.store.assistant("weekly-writer")?.name).toBe("Weekly Writer");
      // 再导一次：名字自动加后缀，ID 换成 slug-随机短串
      const second = stageImport(hob.runtime, pack);
      const again = await commitImport(hob.runtime, {
        importId: second.importId,
        expectedRevision: second.planRevision,
        packageSha256: second.packageSha256,
      });
      expect(again.assistants[0]!.name).toBe("Weekly Writer（2）");
      // 「（2）」里的数字能进 slug，就接着用它（合法且不撞）
      expect(again.assistants[0]!.id).toBe("weekly-writer-2");
    } finally { clearImportStaging(); hob.close(); }
  });

  it("configDecisions 能舍弃规则和补充提示词", async () => {
    const hob = makeHob();
    try {
      const pack = makePack({
        "assistants/a1/profile.json": JSON.stringify({ name: "写作", duty: "写", instructions: "我的私人提示" }),
        "assistants/a1/rules.json": JSON.stringify([{ ref: "r1", text: "保留这条" }, { ref: "r2", text: "舍弃这条" }]),
      }, { minHobVersion: "1.24.1" });
      const inspected = stageImport(hob.runtime, pack);
      expect(inspected.preview.rules.map((rule) => rule.text)).toEqual(["保留这条", "舍弃这条"]);
      const result = await commitImport(hob.runtime, {
        importId: inspected.importId,
        expectedRevision: inspected.planRevision,
        packageSha256: inspected.packageSha256,
        configDecisions: {
          instructions: { "assistant:a1": "discard" },
          rules: { "assistant:a1/r2": "discard" },
        },
      });
      const id = result.assistants[0]!.id;
      const created = hob.runtime.store.assistant(id)!;
      expect(created.instructions).toBeUndefined();
      expect(hob.runtime.store.rules(id).map((rule) => rule.text)).toEqual(["保留这条"]);
    } finally { clearImportStaging(); hob.close(); }
  });

  it("过期和坏 importId 返回 410", () => {
    const hob = makeHob();
    try {
      expect(() => planImport(hob.runtime, "im-nope", 1, {})).toThrow(HobpackError);
      expect(() => planImport(hob.runtime, "im-nope", 1, {})).toThrow(/过期/);
      expect(() => readStagedText("im-nope", "manifest.json")).toThrow(/过期/);
    } finally { clearImportStaging(); hob.close(); }
  });

  it("导出的包能原样导回来（跨实例往返）", async () => {
    const source = makeHob();
    const target = makeHob();
    try {
      source.runtime.store.saveAssistant(baseAssistant({ dutyLong: "写长文", instructions: "先列大纲", topics: { enabledAt: new Date().toISOString() } }));
      source.runtime.store.saveRules("writer", [{ id: "r-1", text: "每次先列出大纲。", changedAt: new Date().toISOString() }]);
      const { buildPack } = await import("../src/hobpack-export.ts");
      const built = await buildPack(source.runtime, { kind: "assistant", id: "writer" });
      const inspected = stageImport(target.runtime, built.bytes);
      expect(inspected.preview).toMatchObject({ name: "写作", ruleCount: 1, assistantCount: 1 });
      const result = await commitImport(target.runtime, {
        importId: inspected.importId,
        expectedRevision: inspected.planRevision,
        packageSha256: inspected.packageSha256,
      });
      const created = target.runtime.store.assistant(result.assistants[0]!.id)!;
      expect(created).toMatchObject({ name: "写作", duty: "写东西", dutyLong: "写长文", persona: "先列大纲" });
      expect(created.instructions).toBeUndefined();
      expect(created.topics).toBeTruthy();
      expect(target.runtime.store.rules(created.id).map((rule) => rule.text)).toEqual(["每次先列出大纲。"]);
      // 源实例没有被动过
      expect(source.runtime.store.assistant("writer")?.instructions).toBe("先列大纲");
      // 包里的字节和导入时算的哈希一致
      expect(sha256(built.bytes)).toBe(inspected.packageSha256);
      expect(decoder.decode(readZip(built.bytes).find((entry) => entry.path === "assistants/a1/profile.json")!.data)).toContain("先列大纲");
    } finally { clearImportStaging(); source.close(); target.close(); }
  });
});
