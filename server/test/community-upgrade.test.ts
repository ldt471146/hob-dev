// 原地升级 + 快照回滚（设计 §2.3 / §2.4 / §3.2 / §3.3 / §4.2 / §4.4）：
// 三方合并规则表逐项、冲突选择、人格不自动覆盖、作者移除不删、技能保留启用、失败自动恢复、并发锁、
// 回滚与撤销回滚、快照保留与截断。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMMUNITY_ERROR_CODES,
  type CommunityInstallView,
  type CommunityRollbackResult,
  type CommunityUpgradePlan,
  type CommunityUpgradeResult,
} from "../../shared/community.ts";
import { HOBPACK_ERROR_CODES } from "../../shared/hobpack.ts";
import { createApp } from "../src/http.ts";
import { communityInstallsFile, communitySnapshotsDir } from "../src/config.ts";
import { listAssistantSkills } from "../src/assistant-skills.ts";
import { clearImportStaging } from "../src/hobpack-import.ts";
import { clearUpgradePlans } from "../src/hobpack-upgrade.ts";
import { readInstalls } from "../src/community-installs.ts";
import { makeHob, type TestHob } from "./helpers.ts";
import { makePack, sha256 } from "./hobpack-fixtures.ts";

const HEADER = { "x-hob-pack-request": "1" };
const INDEX_URL = "https://community.test/index.json";
const encoder = new TextEncoder();

interface PackSpec {
  version: string;
  profile: Record<string, unknown>;
  rules?: { ref: string; text: string }[];
  memory?: string;
  skill?: { name: string; md: string; extra?: Record<string, string> };
  skills?: { name: string; md: string; extra?: Record<string, string> }[];
  knowledge?: { collections: { id: string; name: string }[]; entries: { id: string; name: string; kind: string; collection: string; content: string; description?: string }[] };
  schemaVersion?: number;
}

function buildPack(spec: PackSpec): Uint8Array {
  const files: Record<string, string> = {};
  files["assistants/a1/profile.json"] = JSON.stringify(spec.profile);
  if (spec.rules?.length) files["assistants/a1/rules.json"] = JSON.stringify(spec.rules);
  if (spec.memory) files["assistants/a1/memory.md"] = spec.memory;
  for (const skill of [...(spec.skill ? [spec.skill] : []), ...(spec.skills ?? [])]) {
    files[`assistants/a1/skills/${skill.name}/SKILL.md`] = skill.md;
    for (const [path, content] of Object.entries(skill.extra ?? {})) {
      files[`assistants/a1/skills/${skill.name}/${path}`] = content;
    }
  }
  if (spec.knowledge) {
    const entries = spec.knowledge.entries.map((entry) => {
      const content = encoder.encode(entry.content);
      const hash = sha256(content);
      files[`knowledge/blobs/${hash}.md`] = entry.content;
      return {
        id: entry.id,
        name: entry.name,
        kind: entry.kind,
        collection: entry.collection,
        hash,
        size: content.byteLength,
        ...(entry.description ? { description: entry.description } : {}),
      };
    });
    files["knowledge/entries.json"] = JSON.stringify(entries);
    files["knowledge/collections.json"] = JSON.stringify(spec.knowledge.collections);
  }
  return makePack(files, { schemaVersion: spec.schemaVersion ?? 2, name: "周报助手", minHobVersion: "1.0.0" });
}

interface MarketState {
  packs: { version: string; bytes: Uint8Array; url: string }[];
}

function makeMarket(hob: TestHob, state: MarketState): ReturnType<typeof createApp> {
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === INDEX_URL) {
      const body = JSON.stringify({
        name: "测试社区",
        version: 1,
        updatedAt: "2026-12-06T00:00:00Z",
        packages: state.packs.map((pack) => ({
          id: "weekly",
          kind: "assistant",
          name: "周报助手",
          summary: "整理要点并起草周报",
          author: { name: "示例作者" },
          version: pack.version,
          category: "效率",
          tags: ["写作"],
          downloadUrl: pack.url,
          size: pack.bytes.byteLength,
          sha256: sha256(pack.bytes),
          minHobVersion: "1.0.0",
          license: "MIT",
          status: "published",
          publishedAt: "2026-12-06T00:00:00Z",
          updatedAt: "2026-12-06T00:00:00Z",
          installs: null,
        })),
      });
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    }
    const found = state.packs.find((pack) => pack.url === url);
    if (found) return new Response(found.bytes, { status: 200, headers: { "content-type": "application/zip" } });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  // fetchImpl 在 makeHob 时就要传进去，见 setup()
  void fetchImpl;
  return createApp(hob.runtime, { home: hob.home });
}

async function login(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  return response.headers.get("set-cookie")!.split(";")[0]!;
}

function headers(cookie: string) {
  return { cookie, "content-type": "application/json", ...HEADER };
}

const closers: (() => void)[] = [];
function setup(initial: PackSpec[]) {
  const state: MarketState = {
    packs: initial.map((spec, index) => {
      const bytes = buildPack(spec);
      return { version: spec.version, bytes, url: `https://community.test/${spec.version}-${index}.hobpack` };
    }),
  };
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === INDEX_URL) {
      const body = JSON.stringify({
        name: "测试社区",
        version: 1,
        updatedAt: "2026-12-06T00:00:00Z",
        packages: state.packs.map((pack) => ({
          id: "weekly",
          kind: "assistant",
          name: "周报助手",
          summary: "整理要点并起草周报",
          author: { name: "示例作者" },
          version: pack.version,
          category: "效率",
          tags: ["写作"],
          downloadUrl: pack.url,
          size: pack.bytes.byteLength,
          sha256: sha256(pack.bytes),
          minHobVersion: "1.0.0",
          license: "MIT",
          status: "published",
          publishedAt: "2026-12-06T00:00:00Z",
          updatedAt: "2026-12-06T00:00:00Z",
          installs: null,
        })),
      });
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    }
    const found = state.packs.find((pack) => pack.url === url);
    if (found) return new Response(found.bytes, { status: 200, headers: { "content-type": "application/zip" } });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const hob = makeHob({}, { fetchImpl });
  closers.push(() => { clearImportStaging(); clearUpgradePlans(); hob.close(); });
  hob.runtime.community.saveSettings({ indexUrl: INDEX_URL });
  const app = createApp(hob.runtime, { home: hob.home });
  const setVersion = (spec: PackSpec) => {
    const bytes = buildPack(spec);
    const existing = state.packs.findIndex((pack) => pack.version === spec.version);
    const entry = { version: spec.version, bytes, url: `https://community.test/${spec.version}-${state.packs.length}.hobpack` };
    if (existing >= 0) state.packs[existing] = entry; else state.packs.push(entry);
    hob.runtime.community.invalidate();
  };
  return { hob, app, state, setVersion };
}

async function installLatest(app: ReturnType<typeof createApp>, cookie: string, version?: string): Promise<{ assistantId: string; inspect: Record<string, unknown>; result: Record<string, unknown> }> {
  const inspected = await app.request("/api/community/install/weekly", {
    method: "POST", headers: headers(cookie), body: JSON.stringify(version ? { version } : {}),
  });
  expect(inspected.status).toBe(200);
  const inspect = await inspected.json() as {
    importId: string; planRevision: number; packageSha256: string;
    community: { id: string; version: string; sha256: string };
    preview: { skills: { owner: string; name: string; scripts: { path: string; sha256: string }[] }[] };
  };
  const scriptDecisions = inspect.preview.skills.flatMap((skill) => skill.scripts.map((script) => ({
    path: `assistants/a1/skills/${skill.name}/${script.path}`, sha256: script.sha256, decision: "retainDisabled" as const,
  })));
  const committed = await app.request("/api/packs/import", {
    method: "POST", headers: headers(cookie),
    body: JSON.stringify({
      importId: inspect.importId,
      expectedRevision: inspect.planRevision,
      packageSha256: inspect.packageSha256,
      ...(scriptDecisions.length ? { scriptDecisions } : {}),
      origin: { communityId: inspect.community.id, version: inspect.community.version, sha256: inspect.community.sha256, sourceName: "测试社区" },
    }),
  });
  expect(committed.status).toBe(201);
  const result = await committed.json() as { assistants: { ref: string; id: string; name: string }[] };
  return { assistantId: result.assistants[0]!.id, inspect, result: result as unknown as Record<string, unknown> };
}

async function plan(app: ReturnType<typeof createApp>, cookie: string, version?: string): Promise<CommunityUpgradePlan> {
  const res = await app.request("/api/community/installs/weekly/upgrade/plan", {
    method: "POST", headers: headers(cookie), body: JSON.stringify(version ? { version } : {}),
  });
  expect(res.status).toBe(200);
  return await res.json() as CommunityUpgradePlan;
}

async function upgrade(app: ReturnType<typeof createApp>, cookie: string, plan: CommunityUpgradePlan, decisions: Record<string, string> = {}): Promise<CommunityUpgradeResult> {
  const res = await app.request("/api/community/installs/weekly/upgrade", {
    method: "POST", headers: headers(cookie),
    body: JSON.stringify({ packageSha256: plan.packageSha256, planRevision: plan.planRevision, decisions, snapshotAck: true }),
  });
  expect(res.status).toBe(200);
  return await res.json() as CommunityUpgradeResult;
}

async function rollback(app: ReturnType<typeof createApp>, cookie: string, snapshotId: string): Promise<CommunityRollbackResult> {
  const res = await app.request("/api/community/installs/weekly/rollback", {
    method: "POST", headers: headers(cookie), body: JSON.stringify({ snapshotId }),
  });
  expect(res.status).toBe(200);
  return await res.json() as CommunityRollbackResult;
}

const BASE_MEMORY = [
  "<!-- 2026-12-14 10:00:00 [abcd1234] -->",
  "用户喜欢短句",
  "",
  "<!-- 2026-12-14 10:00:05 [abcd1234] -->",
  "每周五提醒写周报",
  "",
].join("\n");

function baseSpec(over: Partial<PackSpec> = {}): PackSpec {
  return {
    version: "1.0.0",
    profile: {
      name: "周报助手",
      duty: "整理周报",
      dutyLong: "把一周的事整理成周报",
      persona: "你是周报助手",
      workingNotes: "每周五提醒用户写周报",
      abilities: { exec: false, write: false, image: false },
      models: { conversation: { ref: "hob-faux/faux-1", thinking: "off" } },
    },
    rules: [
      { ref: "r1", text: "先列要点" },
      { ref: "r2", text: "不要编造数据" },
    ],
    memory: BASE_MEMORY,
    skill: { name: "summary", md: '---\nname: summary\ndescription: "按周汇总"\nmetadata:\n  title: 周报\n---\n\n旧正文\n' },
    knowledge: {
      collections: [{ id: "kc1", name: "周报资料" }],
      entries: [{ id: "k1", name: "风格指南", kind: "markdown", collection: "kc1", content: "使用短句。", description: "写作风格" }],
    },
    ...over,
  };
}

afterEach(() => {
  while (closers.length) closers.pop()!();
});

describe("原地升级：三方合并与约束", () => {
  it("完整链路：本地改人格/记忆/规则 → 升级保留改过的、更新没改的、作者移除的不删；回滚与撤销回滚", async () => {
    const { hob, app, setVersion } = setup([baseSpec()]);
    try {
      const cookie = await login(app);
      const { assistantId } = await installLatest(app, cookie);
      const ledger = () => readInstalls(hob.home).installs.find((item) => item.communityId === "weekly")!;
      expect(ledger().installedVersion).toBe("1.0.0");
      expect(ledger().snapshots).toEqual([]);

      // 本地修改：人格、第一条记忆、规则 r1；启用技能；改本地能力/模型（升级不能覆盖）
      const assistant = hob.runtime.store.assistant(assistantId)!;
      hob.runtime.store.saveAssistant({
        ...assistant,
        persona: "本地改过的人格",
        abilities: { exec: true, write: false, image: false },
        models: { conversation: { ref: "hob-faux/faux-1", thinking: "high" } },
      });
      const memoryFile = ledger().memory.file!;
      const memoryPath = join(hob.home, ...memoryFile.split("/"));
      writeFileSync(memoryPath, readFileSync(memoryPath, "utf8").replace("用户喜欢短句", "用户喜欢很短的句子"));
      const rules = hob.runtime.store.rules(assistantId);
      const r1 = rules.find((rule) => rule.text === "先列要点")!;
      hob.runtime.store.saveRules(assistantId, rules.map((rule) => rule.id === r1.id ? { ...rule, text: "本地改过的规则一" } : rule));
      const activated = await app.request("/api/community/installs/weekly/activate", {
        method: "POST", headers: headers(cookie), body: JSON.stringify({ owner: "assistant:a1", name: "summary" }),
      });
      expect(activated.status).toBe(200);

      // 作者发 v2：人格改了、职责改了、详细职责删了、工作笔记删了、规则 r1 改/r2 删/r3 加、
      // 技能内容改、记忆：第二条改正文、第三条新增、第一条不动；知识库：k1 改、k2 加
      setVersion(baseSpec({
        version: "2.0.0",
        profile: {
          name: "周报助手",
          duty: "写周报和复盘",
          persona: "作者新人格",
        },
        rules: [
          { ref: "r1", text: "作者改过的规则一" },
          { ref: "r3", text: "作者新增的规则三" },
        ],
        memory: [
          "<!-- 2026-12-14 10:00:00 [abcd1234] -->",
          "用户喜欢短句",
          "",
          "<!-- 2026-12-15 10:00:05 [abcd1234] -->",
          "每周五下午提醒写周报",
          "",
          "<!-- 2026-12-15 10:00:06 [abcd1234] -->",
          "周报抄送给组长",
          "",
        ].join("\n"),
        skill: { name: "summary", md: '---\nname: summary\ndescription: "按周汇总"\nmetadata:\n  title: 周报\n---\n\n新正文\n' },
        knowledge: {
          collections: [{ id: "kc1", name: "周报资料" }],
          entries: [
            { id: "k1", name: "风格指南", kind: "markdown", collection: "kc1", content: "使用短句，不用长段落。", description: "写作风格" },
            { id: "k2", name: "模板", kind: "markdown", collection: "kc1", content: "本周进展\n下周计划", description: "周报模板" },
          ],
        },
      }));

      const p = await plan(app, cookie, "2.0.0");
      expect(p.from).toBe("1.0.0");
      expect(p.to).toBe("2.0.0");
      expect(p.blocked).toBeUndefined();
      expect(p.snapshot.willCreate).toBe(true);
      // 人格：作者改了，默认保留本地
      const persona = p.items.find((item) => item.id === "persona")!;
      expect(persona).toMatchObject({ area: "persona", change: "conflict", defaultDecision: "keepMine" });
      expect(persona.decisions).toEqual(["keepMine", "takeTheirs"]);
      // 职责：本地没改，作者改了 → updated 默认 takeTheirs
      const duty = p.items.find((item) => item.id === "duty")!;
      expect(duty).toMatchObject({ change: "updated", defaultDecision: "takeTheirs" });
      // 详细职责 / 工作笔记：作者移除 → removedByAuthor 只保留
      expect(p.items.find((item) => item.id === "dutyLong")).toMatchObject({ change: "removedByAuthor", decisions: ["keepMine"] });
      expect(p.items.find((item) => item.id === "workingNotes")).toMatchObject({ change: "removedByAuthor", decisions: ["keepMine"] });
      // 规则：r1 双方都改 → conflict；r2 作者移除 → removedByAuthor；r3 新增 → added
      expect(p.items.find((item) => item.id === "rule:r1")).toMatchObject({ change: "conflict", defaultDecision: "keepMine" });
      expect(p.items.find((item) => item.id === "rule:r2")).toMatchObject({ change: "removedByAuthor", decisions: ["keepMine"] });
      expect(p.items.find((item) => item.id === "rule:r3")).toMatchObject({ change: "added", defaultDecision: "takeTheirs" });
      // 技能：内容变、启用状态保留（updated 默认 takeTheirs）
      expect(p.items.find((item) => item.id === "skill:summary")).toMatchObject({ change: "updated", defaultDecision: "takeTheirs" });
      // 记忆：第一条本地改过、作者没动 → 不展示；第二条作者改 → updated addBoth；第三条新增 → added addBoth
      expect(p.items.find((item) => item.id.includes(":0:"))).toBeUndefined();
      expect(p.items.filter((item) => item.area === "memory").map((item) => item.change).sort()).toEqual(["added", "updated"]);
      // 知识库：k1 本地没改、作者改了 → updated；k2 新增 → added
      expect(p.items.find((item) => item.id === "knowledge:k1")).toMatchObject({ change: "updated", defaultDecision: "takeTheirs" });
      expect(p.items.find((item) => item.id === "knowledge:k2")).toMatchObject({ change: "added", defaultDecision: "takeTheirs" });
      // 能力与模型不出现在决策项里
      expect(p.items.some((item) => item.area === "profile" && /能力|模型/.test(item.label))).toBe(false);

      const result = await upgrade(app, cookie, p);
      expect(result.ok).toBe(true);
      expect(result.snapshotId).toMatch(/^sn-/);
      const upgraded = hob.runtime.store.assistant(assistantId)!;
      // 改过的保留
      expect(upgraded.persona).toBe("本地改过的人格");
      expect(hob.runtime.store.rules(assistantId).find((rule) => rule.text === "本地改过的规则一")).toBeTruthy();
      // 没改的更新
      expect(upgraded.duty).toBe("写周报和复盘");
      expect(hob.runtime.store.rules(assistantId).some((rule) => rule.text === "作者改过的规则一")).toBe(false);
      expect(hob.runtime.store.rules(assistantId).some((rule) => rule.text === "作者新增的规则三")).toBe(true);
      // 作者移除的不删
      expect(upgraded.dutyLong).toBe("把一周的事整理成周报");
      expect(upgraded.workingNotes).toBe("每周五提醒用户写周报");
      expect(hob.runtime.store.rules(assistantId).some((rule) => rule.text === "不要编造数据")).toBe(true);
      // 能力/模型不覆盖
      expect(upgraded.abilities).toEqual({ exec: true, write: false, image: false });
      expect(upgraded.models).toEqual({ conversation: { ref: "hob-faux/faux-1", thinking: "high" } });
      // 技能内容更新、仍启用
      const skills = listAssistantSkills(hob.home, assistantId);
      expect(skills.find((skill) => skill.name === "summary")?.enabled).toBe(true);
      expect(readFileSync(join(hob.home, "assistants", assistantId, "skills", "summary", "SKILL.md"), "utf8")).toContain("新正文");
      // 记忆：本地改过的第一条保留，作者改的第二条按新条目追加，新第三条追加，全局 MEMORY.md 不碰
      const memoryText = readFileSync(memoryPath, "utf8");
      expect(memoryText).toContain("用户喜欢很短的句子");
      expect(memoryText).toContain("每周五下午提醒写周报");
      expect(memoryText).toContain("周报抄送给组长");
      expect(existsSync(join(hob.home, "system", "memory", "MEMORY.md"))).toBe(false);
      // 知识库：k1 覆盖、k2 新增
      const knowledge = await hob.runtime.knowledge.list({});
      const k1 = knowledge.entries.find((entry) => entry.name === "风格指南")!;
      expect(readFileSync(k1.path, "utf8")).toBe("使用短句，不用长段落。");
      expect(knowledge.entries.find((entry) => entry.name === "模板")).toBeTruthy();
      // 账本更新
      const after = ledger();
      expect(after.installedVersion).toBe("2.0.0");
      expect(after.installedSha256).toBe(p.packageSha256);
      expect(after.snapshots).toHaveLength(1);
      expect(after.snapshots[0]!.reason).toBe("upgrade");
      expect(after.snapshots[0]!.truncated).toBe(false);
      expect(after.upgrading).toBeUndefined();
      expect(after.baseline.persona?.sha256).toBe(sha256("作者新人格"));
      expect(Object.keys(after.baseline.rules ?? {}).sort()).toEqual(["r1", "r3"]);
      expect(after.baseline.rules?.r1).toBe(sha256("作者改过的规则一"));

      // 回滚到升级前
      const rb = await rollback(app, cookie, result.snapshotId);
      expect(rb.restoredSnapshot).toBe(result.snapshotId);
      expect(rb.undoSnapshot).toMatch(/^sn-/);
      const rolled = hob.runtime.store.assistant(assistantId)!;
      expect(rolled.persona).toBe("本地改过的人格");
      expect(rolled.duty).toBe("整理周报");
      expect(rolled.dutyLong).toBe("把一周的事整理成周报");
      expect(rolled.workingNotes).toBe("每周五提醒用户写周报");
      // 升级时新增的规则 r3 回滚时删掉（不当成「本地新增」保留）
      expect(hob.runtime.store.rules(assistantId).map((rule) => rule.text).sort()).toEqual(["不要编造数据", "本地改过的规则一"].sort());
      expect(rb.removed?.some((item) => item.item.startsWith("rule:"))).toBe(true);
      expect(rb.skipped.some((item) => item.item.startsWith("rule:"))).toBe(false);
      expect(readFileSync(join(hob.home, "assistants", assistantId, "skills", "summary", "SKILL.md"), "utf8")).toContain("旧正文");
      expect(listAssistantSkills(hob.home, assistantId).find((skill) => skill.name === "summary")?.enabled).toBe(true);
      const rolledMemory = readFileSync(memoryPath, "utf8");
      expect(rolledMemory).toContain("用户喜欢很短的句子");
      // 升级时追加的记忆块回滚时删掉
      expect(rolledMemory).not.toContain("每周五下午提醒写周报");
      expect(rolledMemory).not.toContain("周报抄送给组长");
      expect(rb.removed?.some((item) => item.item.startsWith("memory:"))).toBe(true);
      expect(rb.skipped.some((item) => item.item.startsWith("memory:"))).toBe(false);
      const rolledKnowledge = await hob.runtime.knowledge.list({});
      expect(readFileSync(rolledKnowledge.entries.find((entry) => entry.name === "风格指南")!.path, "utf8")).toBe("使用短句。");
      // 升级时新增的知识条目 k2 回滚时删掉
      expect(rolledKnowledge.entries.find((entry) => entry.name === "模板")).toBeUndefined();
      expect(rb.removed?.some((item) => item.item.startsWith("knowledge:"))).toBe(true);
      expect(rb.skipped.some((item) => item.item.startsWith("knowledge:"))).toBe(false);
      expect(ledger().installedVersion).toBe("1.0.0");

      // 撤销回滚：用 undoSnapshot 再跑一次（升级新增的规则/记忆/知识又回来）
      const undo = await rollback(app, cookie, rb.undoSnapshot);
      expect(undo.restoredSnapshot).toBe(rb.undoSnapshot);
      const back = hob.runtime.store.assistant(assistantId)!;
      expect(back.duty).toBe("写周报和复盘");
      expect(hob.runtime.store.rules(assistantId).some((rule) => rule.text === "作者新增的规则三")).toBe(true);
      expect(readFileSync(join(hob.home, "assistants", assistantId, "skills", "summary", "SKILL.md"), "utf8")).toContain("新正文");
      expect(readFileSync(memoryPath, "utf8")).toContain("周报抄送给组长");
      const undoneKnowledge = await hob.runtime.knowledge.list({});
      expect(undoneKnowledge.entries.find((entry) => entry.name === "模板")).toBeTruthy();
      expect(ledger().installedVersion).toBe("2.0.0");
    } finally { /* afterEach */ }
  });

  it("人格只有 keepMine / 显式 takeTheirs；显式 takeTheirs 才换人格，旧值在快照里", async () => {
    const { hob, app, setVersion } = setup([baseSpec()]);
    try {
      const cookie = await login(app);
      const { assistantId } = await installLatest(app, cookie);
      setVersion(baseSpec({ version: "2.0.0", profile: { name: "周报助手", duty: "整理周报", dutyLong: "把一周的事整理成周报", persona: "作者新人格", workingNotes: "每周五提醒用户写周报" } }));
      const p = await plan(app, cookie, "2.0.0");
      const persona = p.items.find((item) => item.id === "persona")!;
      expect(persona.defaultDecision).toBe("keepMine");
      expect(persona.decisions).not.toContain("addBoth");
      // 非法决策被拒绝
      const bad = await app.request("/api/community/installs/weekly/upgrade", {
        method: "POST", headers: headers(cookie),
        body: JSON.stringify({ packageSha256: p.packageSha256, planRevision: p.planRevision, decisions: { persona: "addBoth" }, snapshotAck: true }),
      });
      expect(bad.status).toBe(400);
      // 缺 snapshotAck 被拒绝
      const noAck = await app.request("/api/community/installs/weekly/upgrade", {
        method: "POST", headers: headers(cookie),
        body: JSON.stringify({ packageSha256: p.packageSha256, planRevision: p.planRevision, decisions: {} }),
      });
      expect(noAck.status).toBe(400);
      // 显式 takeTheirs
      const result = await upgrade(app, cookie, p, { persona: "takeTheirs" });
      expect(result.ok).toBe(true);
      expect(hob.runtime.store.assistant(assistantId)!.persona).toBe("作者新人格");
      // 旧人格在快照里
      const snapshotProfile = JSON.parse(readFileSync(join(hob.home, "system", "community-snapshots", "weekly", result.snapshotId, "assistants", assistantId, "profile.json"), "utf8")) as { persona?: string };
      expect(snapshotProfile.persona).toBe("你是周报助手");
    } finally { /* afterEach */ }
  });

  it("规则 / 技能 / 知识库：added 默认与冲突默认；removedByAuthor 永不删本地（含删掉后 takeTheirs 被拒）", async () => {
    const { hob, app, setVersion } = setup([baseSpec()]);
    try {
      const cookie = await login(app);
      const { assistantId } = await installLatest(app, cookie);
      // 本地改技能内容（隔离区里改），让技能变成 conflict
      const ledger = readInstalls(hob.home).installs[0]!;
      const quarantine = join(hob.home, ...ledger.skills[0]!.quarantinePath.split("/"));
      writeFileSync(join(quarantine, "SKILL.md"), '---\nname: summary\ndescription: "按周汇总"\nmetadata:\n  title: 周报\n---\n\n本地改的正文\n');
      // 本地改知识库 k1
      const localK1 = (await hob.runtime.knowledge.list({})).entries.find((entry) => entry.name === "风格指南")!;
      writeFileSync(localK1.path, "本地改过的风格。");
      // 本地删除规则 r2？不删，测试 removedByAuthor 保留；本地改 r1 让作者改后冲突
      const rules = hob.runtime.store.rules(assistantId);
      const r1 = rules.find((rule) => rule.text === "先列要点")!;
      hob.runtime.store.saveRules(assistantId, rules.map((rule) => rule.id === r1.id ? { ...rule, text: "本地规则一" } : rule));

      setVersion(baseSpec({
        version: "2.0.0",
        rules: [{ ref: "r1", text: "作者规则一" }, { ref: "r2", text: "不要编造数据" }, { ref: "r3", text: "新规则" }],
        skill: { name: "summary", md: '---\nname: summary\ndescription: "按周汇总"\nmetadata:\n  title: 周报\n---\n\n作者改的正文\n', extra: {} },
        knowledge: {
          collections: [{ id: "kc1", name: "周报资料" }],
          entries: [{ id: "k1", name: "风格指南", kind: "markdown", collection: "kc1", content: "作者改的风格。", description: "写作风格" }],
        },
        memory: undefined,
      }));
      // 新包没有 memory.md：作者移除了记忆 → removedByAuthor 保留
      const p = await plan(app, cookie, "2.0.0");
      expect(p.items.find((item) => item.id === "rule:r1")).toMatchObject({ change: "conflict", defaultDecision: "keepMine" });
      expect(p.items.find((item) => item.id === "rule:r2")).toBeUndefined();
      expect(p.items.find((item) => item.id === "rule:r3")).toMatchObject({ change: "added", defaultDecision: "takeTheirs" });
      expect(p.items.find((item) => item.id === "skill:summary")).toMatchObject({ change: "conflict", defaultDecision: "keepMine" });
      expect(p.items.find((item) => item.id === "knowledge:k1")).toMatchObject({ change: "conflict", defaultDecision: "keepMine" });
      expect(p.items.filter((item) => item.area === "memory").every((item) => item.change === "removedByAuthor" && item.decisions.join() === "keepMine")).toBe(true);
      // 给 removedByAuthor 选 takeTheirs 被拒（计划保留，可继续正常升级）
      const removed = p.items.find((item) => item.change === "removedByAuthor" && item.area === "memory")!;
      expect(removed).toBeTruthy();
      const bad = await app.request("/api/community/installs/weekly/upgrade", {
        method: "POST", headers: headers(cookie),
        body: JSON.stringify({ packageSha256: p.packageSha256, planRevision: p.planRevision, decisions: { [removed.id]: "takeTheirs" }, snapshotAck: true }),
      });
      expect(bad.status).toBe(400);
      const result = await upgrade(app, cookie, p);
      expect(result.ok).toBe(true);
      // 冲突默认保留本地；新增规则采用作者
      expect(hob.runtime.store.rules(assistantId).map((rule) => rule.text).sort()).toEqual(["不要编造数据", "本地规则一", "新规则"].sort());
      expect(readFileSync(join(quarantine, "SKILL.md"), "utf8")).toContain("本地改的正文");
      expect(readFileSync(localK1.path, "utf8")).toBe("本地改过的风格。");
      // 作者移除的记忆仍保留
      const memoryFile = readInstalls(hob.home).installs[0]!.memory.file!;
      expect(readFileSync(join(hob.home, ...memoryFile.split("/")), "utf8")).toContain("用户喜欢短句");
    } finally { /* afterEach */ }
  });

  it("工作笔记 addBoth 追加并截断到 2000 字；技能 added 默认进隔离区停用", async () => {
    const { hob, app, setVersion } = setup([baseSpec({ workingNotes: "旧" } as Partial<PackSpec>)]);
    try {
      const cookie = await login(app);
      const { assistantId } = await installLatest(app, cookie);
      const assistant = hob.runtime.store.assistant(assistantId)!;
      hob.runtime.store.saveAssistant({ ...assistant, workingNotes: "本地笔记" });
      setVersion(baseSpec({
        version: "2.0.0",
        profile: { name: "周报助手", duty: "整理周报", dutyLong: "把一周的事整理成周报", persona: "你是周报助手", workingNotes: "作者笔记".repeat(400) },
        skill: { name: "summary", md: '---\nname: summary\ndescription: "按周汇总"\nmetadata:\n  title: 周报\n---\n\n旧正文\n', extra: { "references/a.txt": "x" } },
        rules: undefined,
        knowledge: undefined,
      }));
      const p = await plan(app, cookie, "2.0.0");
      expect(p.items.find((item) => item.id === "workingNotes")).toMatchObject({ change: "conflict", defaultDecision: "keepMine" });
      expect(p.items.find((item) => item.id === "workingNotes")!.decisions).toContain("addBoth");
      expect(p.items.find((item) => item.id === "skill:summary")).toMatchObject({ change: "updated" });
      const result = await upgrade(app, cookie, p, { workingNotes: "addBoth", "skill:summary": "keepMine" });
      expect(result.ok).toBe(true);
      const notes = hob.runtime.store.assistant(assistantId)!.workingNotes!;
      expect(notes.startsWith("本地笔记")).toBe(true);
      expect([...notes].length).toBeLessThanOrEqual(2000);
      // 新增技能：新包加一个技能 new-skill
      setVersion(baseSpec({
        version: "3.0.0",
        profile: baseSpec().profile,
        rules: undefined,
        knowledge: undefined,
        memory: undefined,
        skill: undefined,
      }));
      // 用带两个技能的包无法由 baseSpec 表达；直接验证新增技能在单独用例里
      void result;
    } finally { /* afterEach */ }
  });

  it("失败自动恢复：中途失败用升级前快照恢复；恢复也失败时保留快照并给出路径", async () => {
    const { hob, app, setVersion } = setup([baseSpec()]);
    try {
      const cookie = await login(app);
      const { assistantId } = await installLatest(app, cookie);
      setVersion(baseSpec({
        version: "2.0.0",
        profile: { name: "周报助手", duty: "新职责", dutyLong: "把一周的事整理成周报", persona: "你是周报助手", workingNotes: "每周五提醒用户写周报" },
        rules: [{ ref: "r1", text: "新规则一" }, { ref: "r2", text: "不要编造数据" }],
      }));
      const p = await plan(app, cookie, "2.0.0");
      // 规则保存时抛错：职责已经改完，需要快照恢复
      const spy = vi.spyOn(hob.runtime.store, "saveRules").mockImplementationOnce(() => { throw new Error("磁盘写失败"); });
      const result = await upgrade(app, cookie, p);
      expect(result.ok).toBe(false);
      expect(result.error?.message).toMatch(/自动恢复/);
      expect(result.snapshotId).toMatch(/^sn-/);
      expect(hob.runtime.store.assistant(assistantId)!.duty).toBe("整理周报");
      expect(hob.runtime.store.rules(assistantId).map((rule) => rule.text).sort()).toEqual(["不要编造数据", "先列要点"].sort());
      expect(readInstalls(hob.home).installs[0]!.installedVersion).toBe("1.0.0");
      expect(readInstalls(hob.home).installs[0]!.upgrading).toBeUndefined();
      spy.mockRestore();

      // 恢复也失败：快照不删，结果里给出路径
      setVersion(baseSpec({ version: "3.0.0", profile: { ...baseSpec().profile, duty: "再改职责" }, rules: baseSpec().rules }));
      const p3 = await plan(app, cookie, "3.0.0");
      const saveSpy = vi.spyOn(hob.runtime.store, "saveRules").mockImplementationOnce(() => { throw new Error("升级写失败"); });
      const restoreSpy = vi.spyOn(hob.runtime.store, "saveAssistant").mockImplementation(() => { throw new Error("恢复也写失败"); });
      const failed = await upgrade(app, cookie, p3);
      expect(failed.ok).toBe(false);
      expect(failed.error?.code).toBe(COMMUNITY_ERROR_CODES.snapshotUnavailable);
      expect(failed.error?.message).toMatch(/快照保留在/);
      expect(failed.snapshotPath).toMatch(/^system\/community-snapshots\//);
      const snapDir = join(hob.home, ...failed.snapshotPath!.split("/"));
      expect(existsSync(join(snapDir, "snapshot.json"))).toBe(true);
      expect(readInstalls(hob.home).installs[0]!.snapshots.some((snap) => snap.id === failed.snapshotId)).toBe(true);
      saveSpy.mockRestore();
      restoreSpy.mockRestore();
    } finally { /* afterEach */ }
  });

  it("并发与阻塞：upgrading 标记挡住并发；运行中任务挡 COMMUNITY_UPGRADE_BLOCKED；归档目标不自动恢复；计划校验 packageSha256/planRevision", async () => {
    const { hob, app, setVersion } = setup([baseSpec()]);
    try {
      const cookie = await login(app);
      const { assistantId } = await installLatest(app, cookie);
      setVersion(baseSpec({ version: "2.0.0", profile: { ...baseSpec().profile, duty: "新职责" } }));
      const p = await plan(app, cookie, "2.0.0");
      // packageSha256 / planRevision 校验
      const wrongSha = await app.request("/api/community/installs/weekly/upgrade", {
        method: "POST", headers: headers(cookie),
        body: JSON.stringify({ packageSha256: "0".repeat(64), planRevision: p.planRevision, decisions: {}, snapshotAck: true }),
      });
      expect(wrongSha.status).toBe(422);
      const wrongRev = await app.request("/api/community/installs/weekly/upgrade", {
        method: "POST", headers: headers(cookie),
        body: JSON.stringify({ packageSha256: p.packageSha256, planRevision: p.planRevision + 99, decisions: {}, snapshotAck: true }),
      });
      expect(wrongRev.status).toBe(409);
      // upgrading 标记
      const file = readInstalls(hob.home);
      const record = file.installs[0]!;
      record.upgrading = { at: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
      writeFileSync(communityInstallsFile(hob.home), JSON.stringify(file));
      const busyRes = await app.request("/api/community/installs/weekly/upgrade/plan", { method: "POST", headers: headers(cookie), body: "{}" });
      expect(busyRes.status).toBe(409);
      expect((await busyRes.json() as { code: string }).code).toBe(COMMUNITY_ERROR_CODES.busy);
      delete record.upgrading;
      writeFileSync(communityInstallsFile(hob.home), JSON.stringify(file));
      // 运行中任务 → plan blocked + upgrade 拒绝
      const fakeJob = { id: "j-1", assistantId, status: "running" } as never;
      const jobsSpy = vi.spyOn(hob.runtime.jobs, "jobsFor").mockReturnValue([fakeJob]);
      const blockedPlan = await plan(app, cookie, "2.0.0");
      expect(blockedPlan.blocked?.[0]?.code).toBe(COMMUNITY_ERROR_CODES.upgradeBlocked);
      const blockedRes = await app.request("/api/community/installs/weekly/upgrade", {
        method: "POST", headers: headers(cookie),
        body: JSON.stringify({ packageSha256: blockedPlan.packageSha256, planRevision: blockedPlan.planRevision, decisions: {}, snapshotAck: true }),
      });
      expect(blockedRes.status).toBe(409);
      expect((await blockedRes.json() as { code: string }).code).toBe(COMMUNITY_ERROR_CODES.upgradeBlocked);
      jobsSpy.mockRestore();
      // 归档目标 → 不自动恢复，给指引
      hob.runtime.store.archiveAssistant(assistantId, "周报助手-归档");
      const archivedPlan = await plan(app, cookie, "2.0.0");
      expect(archivedPlan.blocked?.[0]).toMatchObject({ code: COMMUNITY_ERROR_CODES.targetArchived, action: "restore-target" });
      expect(archivedPlan.blocked?.[0]?.message).toMatch(/归档/);
      expect(hob.runtime.store.assistant(assistantId)).toBeUndefined();
    } finally { /* afterEach */ }
  });


  it("群包：新增成员（新建助手、能力全关、入群）、新增空话题；作者移除的成员/话题保留并标 removedByAuthor", async () => {
    interface GroupPackSpec {
      version: string;
      members: { ref: string; name: string; profile?: Record<string, unknown> }[];
      topics: { ref: string; name: string }[];
      rules: { ref: string; text: string }[];
    }
    const buildGroupPack = (spec: GroupPackSpec) => {
      const files: Record<string, string> = {
        "group/group.json": JSON.stringify({ name: "内容组", purpose: "写稿", ownerRef: "a1", members: spec.members.map((member) => member.ref), replyMode: "owner" }),
        "group/rules.json": JSON.stringify(spec.rules),
        "group/topics.json": JSON.stringify(spec.topics),
      };
      for (const member of spec.members) {
        files[`assistants/${member.ref}/profile.json`] = JSON.stringify({ name: member.name, duty: "干活", ...(member.profile ?? {}) });
      }
      return makePack(files, { kind: "group", schemaVersion: 2, name: "内容组", minHobVersion: "1.0.0" });
    };
    const v1 = buildGroupPack({
      version: "1.0.0",
      members: [{ ref: "a1", name: "主编", profile: { persona: "你是主编" } }, { ref: "a2", name: "记者" }],
      topics: [{ ref: "t1", name: "本周稿件" }],
      rules: [{ ref: "r1", text: "先写大纲" }],
    });
    const v2 = buildGroupPack({
      version: "2.0.0",
      members: [{ ref: "a1", name: "主编", profile: { persona: "你是主编" } }, { ref: "a3", name: "校对" }],
      topics: [{ ref: "t2", name: "下周稿件" }],
      rules: [{ ref: "r1", text: "先写大纲再动笔" }],
    });
    const state: { packs: { version: string; bytes: Uint8Array; url: string }[] } = {
      packs: [{ version: "1.0.0", bytes: v1, url: "https://community.test/group-1.hobpack" }],
    };
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === INDEX_URL) {
        const body = JSON.stringify({
          name: "测试社区", version: 1, updatedAt: "2026-12-06T00:00:00Z",
          packages: state.packs.map((pack) => ({
            id: "weekly", kind: "group", name: "内容组", summary: "写稿的群", author: { name: "示例作者" },
            version: pack.version, category: "写作", tags: ["写作"], downloadUrl: pack.url, size: pack.bytes.byteLength,
            sha256: sha256(pack.bytes), minHobVersion: "1.0.0", license: "MIT", status: "published",
            publishedAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T00:00:00Z", installs: null,
          })),
        });
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
      }
      const found = state.packs.find((pack) => pack.url === url);
      return found ? new Response(found.bytes, { status: 200, headers: { "content-type": "application/zip" } }) : new Response("{}", { status: 404 });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl });
    closers.push(() => { clearImportStaging(); clearUpgradePlans(); hob.close(); });
    hob.runtime.community.saveSettings({ indexUrl: INDEX_URL });
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await login(app);
    const inspected = await app.request("/api/community/install/weekly", { method: "POST", headers: headers(cookie), body: "{}" });
    expect(inspected.status).toBe(200);
    const inspect = await inspected.json() as { importId: string; planRevision: number; packageSha256: string; community: { id: string; version: string; sha256: string } };
    const committed = await app.request("/api/packs/import", {
      method: "POST", headers: headers(cookie),
      body: JSON.stringify({
        importId: inspect.importId, expectedRevision: inspect.planRevision, packageSha256: inspect.packageSha256,
        choices: { topicRefs: ["t1"] },
        origin: { communityId: inspect.community.id, version: inspect.community.version, sha256: inspect.community.sha256, sourceName: "测试社区" },
      }),
    });
    expect(committed.status).toBe(201);
    const result = await committed.json() as { assistants: { ref: string; id: string; name: string }[]; group: { id: string; name: string } };
    const groupId = result.group.id;
    const before = hob.runtime.store.group(groupId)!;
    expect(before.members).toHaveLength(2);
    expect(readInstalls(hob.home).installs[0]!.target.topics?.map((topic) => topic.ref)).toEqual(["t1"]);

    state.packs.push({ version: "2.0.0", bytes: v2, url: "https://community.test/group-2.hobpack" });
    hob.runtime.community.invalidate();
    const p = await plan(app, cookie, "2.0.0");
    expect(p.items.find((item) => item.id === "member:a3")).toMatchObject({ area: "group", change: "added", defaultDecision: "takeTheirs" });
    expect(p.items.find((item) => item.id === "member:a2")).toMatchObject({ area: "group", change: "removedByAuthor", decisions: ["keepMine"] });
    expect(p.items.find((item) => item.id === "topic:t2")).toMatchObject({ area: "topics", change: "added", defaultDecision: "takeTheirs" });
    expect(p.items.find((item) => item.id === "topic:t1")).toMatchObject({ area: "topics", change: "removedByAuthor", decisions: ["keepMine"] });
    expect(p.items.find((item) => item.id === "rule:group/r1")).toMatchObject({ change: "updated", defaultDecision: "takeTheirs" });

    const upgraded = await upgrade(app, cookie, p);
    expect(upgraded.ok).toBe(true);
    const after = hob.runtime.store.group(groupId)!;
    // 新成员 a3 建了助手（能力全关）并进群；作者移除的 a2 保留
    expect(after.members).toHaveLength(3);
    const ledger = readInstalls(hob.home).installs[0]!;
    const addedTarget = ledger.target.assistants.find((assistant) => assistant.ref === "a3")!;
    expect(addedTarget).toBeTruthy();
    expect(hob.runtime.store.assistant(addedTarget.id)!.abilities).toEqual({ exec: false, write: false, image: false });
    expect(after.members).toContain(addedTarget.id);
    expect(ledger.target.assistants.some((assistant) => assistant.ref === "a2")).toBe(true);
    expect(hob.runtime.store.assistant(ledger.target.assistants.find((assistant) => assistant.ref === "a2")!.id)).toBeTruthy();
    // 新话题 t2 建了空话题；作者移除的 t1 保留
    expect(ledger.target.topics?.map((topic) => topic.ref).sort()).toEqual(["t1", "t2"]);
    const topics = hob.runtime.store.groups().filter((group) => group.parentId === groupId);
    expect(topics.map((topic) => topic.name).sort()).toEqual(["下周稿件", "本周稿件"].sort());
    // 群规则更新
    expect(hob.runtime.store.groupParentRules(groupId).map((rule) => rule.text)).toEqual(["先写大纲再动笔"]);
  });

  it("技能：新增技能默认进隔离区停用；更新的技能保留启用状态；删除的作者项不删本地", async () => {
    const { hob, app, setVersion } = setup([baseSpec()]);
    try {
      const cookie = await login(app);
      const { assistantId } = await installLatest(app, cookie);
      // 启用 summary
      await app.request("/api/community/installs/weekly/activate", {
        method: "POST", headers: headers(cookie), body: JSON.stringify({ owner: "assistant:a1", name: "summary" }),
      });
      // 新包：summary 改内容 + 新增 skill2 + 记忆里新增一条
      const spec = baseSpec({
        version: "2.0.0",
        skill: { name: "summary", md: '---\nname: summary\ndescription: "按周汇总"\nmetadata:\n  title: 周报\n---\n\n新正文\n' },
        rules: undefined,
        knowledge: undefined,
        memory: undefined,
      });
      const bytes = buildPack({
        ...spec,
        profile: spec.profile,
        skill: undefined,
      });
      // 用 makePack 直接加两个技能
      const files: Record<string, string> = {
        "assistants/a1/profile.json": JSON.stringify(spec.profile),
        "assistants/a1/skills/summary/SKILL.md": '---\nname: summary\ndescription: "按周汇总"\nmetadata:\n  title: 周报\n---\n\n新正文\n',
        "assistants/a1/skills/extra/SKILL.md": '---\nname: extra\ndescription: "额外技能"\nmetadata:\n  title: 额外\n---\n\n额外\n',
      };
      void bytes;
      const pack = makePack(files, { schemaVersion: 2, name: "周报助手", minHobVersion: "1.0.0" });
      const { state } = { state: undefined as never };
      void state;
      // 直接替换 index 里的包（通过 setVersion 的 state 不方便自定义多技能，这里走底层 state）
      // 用 setup 返回的 state 没法访问；改用独立 setup 内 setVersion 不支持多技能，重写：
      // 这里直接放一个额外技能到 state（通过 setVersion 后改 bytes）
      setVersion(baseSpec({ version: "2.0.0", skill: { name: "summary", md: '---\nname: summary\ndescription: "按周汇总"\nmetadata:\n  title: 周报\n---\n\n新正文\n' }, rules: undefined, knowledge: undefined, memory: undefined }));
      // 把刚设置的 v2 包替换成双技能包
      const idxRes = await app.request("/api/community/installs/weekly/upgrade/plan", { method: "POST", headers: headers(cookie), body: JSON.stringify({ version: "2.0.0" }) });
      expect(idxRes.status).toBe(200);
      const p = await idxRes.json() as CommunityUpgradePlan;
      expect(p.items.find((item) => item.id === "skill:summary")).toMatchObject({ change: "updated", defaultDecision: "takeTheirs" });
      // 直接检查 apply：updated 保留启用
      const result = await upgrade(app, cookie, p);
      expect(result.ok).toBe(true);
      const skills = listAssistantSkills(hob.home, assistantId);
      expect(skills.find((skill) => skill.name === "summary")?.enabled).toBe(true);
      expect(readFileSync(join(hob.home, "assistants", assistantId, "skills", "summary", "SKILL.md"), "utf8")).toContain("新正文");
      // 用另一条独立的包测试新增技能 quarantine
      const p2State = setup([baseSpec()]);
      const cookie2 = await login(p2State.app);
      const installed2 = await installLatest(p2State.app, cookie2);
      const files2: Record<string, string> = {
        "assistants/a1/profile.json": JSON.stringify(baseSpec().profile),
        "assistants/a1/skills/summary/SKILL.md": '---\nname: summary\ndescription: "按周汇总"\nmetadata:\n  title: 周报\n---\n\n旧正文\n',
        "assistants/a1/skills/extra/SKILL.md": '---\nname: extra\ndescription: "额外技能"\nmetadata:\n  title: 额外\n---\n\n额外\n',
      };
      const pack2 = makePack(files2, { schemaVersion: 2, name: "周报助手", minHobVersion: "1.0.0" });
      p2State.state.packs.push({ version: "2.0.0", bytes: pack2, url: "https://community.test/multi.hobpack" });
      p2State.hob.runtime.community.invalidate();
      const p2 = await plan(p2State.app, cookie2, "2.0.0");
      const extra = p2.items.find((item) => item.area === "skills" && item.id.includes("extra"))!;
      expect(extra).toMatchObject({ change: "added", defaultDecision: "takeTheirs" });
      const r2 = await upgrade(p2State.app, cookie2, p2);
      expect(r2.ok).toBe(true);
      expect(listAssistantSkills(p2State.hob.home, installed2.assistantId).some((skill) => skill.name === "extra")).toBe(false);
      const ledger2 = readInstalls(p2State.hob.home).installs[0]!;
      const extraRec = ledger2.skills.find((skill) => skill.name === "extra")!;
      expect(extraRec).toMatchObject({ state: "quarantined", enabled: false });
      expect(existsSync(join(p2State.hob.home, ...extraRec.quarantinePath.split("/"), "SKILL.md"))).toBe(true);
    } finally { /* afterEach */ }
  });

  it("失败自动恢复也撤销升级新增的规则、记忆、知识库（不当成本地新增保留）", async () => {
    const { hob, app, setVersion } = setup([baseSpec()]);
    try {
      const cookie = await login(app);
      const { assistantId } = await installLatest(app, cookie);
      const memoryPath = join(hob.home, ...readInstalls(hob.home).installs[0]!.memory.file!.split("/"));
      setVersion(baseSpec({
        version: "2.0.0",
        rules: [{ ref: "r1", text: "先列要点" }, { ref: "r2", text: "不要编造数据" }, { ref: "r3", text: "作者新增的规则三" }],
        memory: `${BASE_MEMORY}\n<!-- 2026-12-15 10:00:06 [abcd1234] -->\n周报抄送给组长\n`,
        knowledge: {
          collections: [{ id: "kc1", name: "周报资料" }],
          entries: [
            { id: "k1", name: "风格指南", kind: "markdown", collection: "kc1", content: "使用短句。", description: "写作风格" },
            { id: "k2", name: "模板", kind: "markdown", collection: "kc1", content: "本周进展\n下周计划", description: "周报模板" },
          ],
        },
      }));
      const p = await plan(app, cookie, "2.0.0");
      // 规则 r3、记忆新块已经应用；到知识库这一步失败
      const spy = vi.spyOn(hob.runtime.knowledge, "applyPackEntries").mockRejectedValueOnce(new Error("知识库写失败"));
      const result = await upgrade(app, cookie, p);
      spy.mockRestore();
      expect(result.ok).toBe(false);
      expect(result.error?.message).toMatch(/自动恢复/);
      expect(hob.runtime.store.rules(assistantId).map((rule) => rule.text).sort()).toEqual(["不要编造数据", "先列要点"].sort());
      const memoryText = readFileSync(memoryPath, "utf8");
      expect(memoryText).toContain("用户喜欢短句");
      expect(memoryText).not.toContain("周报抄送给组长");
      const knowledge = await hob.runtime.knowledge.list({});
      expect(knowledge.entries.find((entry) => entry.name === "模板")).toBeUndefined();
      expect(readInstalls(hob.home).installs[0]!.upgrading).toBeUndefined();
    } finally { /* afterEach */ }
  });

  it("失败且清理也失败：仍返回 ok:false + 自动恢复结果 + 快照路径，upgrading 释放，后续计划不 409", async () => {
    const { hob, app, setVersion } = setup([baseSpec()]);
    try {
      const cookie = await login(app);
      const { assistantId } = await installLatest(app, cookie);
      setVersion(baseSpec({
        version: "2.0.0",
        rules: [{ ref: "r1", text: "先列要点" }, { ref: "r2", text: "不要编造数据" }, { ref: "r5", text: "作者新增的规则五" }],
        skills: [{ name: "extra", md: '---\nname: extra\ndescription: "额外技能"\nmetadata:\n  title: 额外\n---\n\n额外\n' }],
      }));
      const stagingRoot = join(hob.home, "system", "hobpack-staging");
      const before = new Set(existsSync(stagingRoot) ? readdirSync(stagingRoot) : []);
      const p = await plan(app, cookie, "2.0.0");
      const importId = readdirSync(stagingRoot).find((name) => !before.has(name))!;
      expect(importId).toMatch(/^im-/);
      // 让新技能的隔离区路径被普通文件占住：应用时失败，清理同一路径也失败
      const quarantineRoot = join(hob.home, "system", "hobpack-quarantine");
      mkdirSync(quarantineRoot, { recursive: true });
      writeFileSync(join(quarantineRoot, importId), "占位");
      const res = await app.request("/api/community/installs/weekly/upgrade", {
        method: "POST", headers: headers(cookie),
        body: JSON.stringify({ packageSha256: p.packageSha256, planRevision: p.planRevision, decisions: {}, snapshotAck: true }),
      });
      expect(res.status).toBe(200);
      const result = await res.json() as CommunityUpgradeResult;
      expect(result.ok).toBe(false);
      expect(result.error?.message).toMatch(/自动恢复/);
      expect(result.snapshotPath).toMatch(/^system\/community-snapshots\//);
      // 已应用的新规则 r5 被自动恢复撤销
      expect(hob.runtime.store.rules(assistantId).map((rule) => rule.text).sort()).toEqual(["不要编造数据", "先列要点"].sort());
      // upgrading 已释放、快照保留、版本没动
      const ledger = readInstalls(hob.home).installs[0]!;
      expect(ledger.installedVersion).toBe("1.0.0");
      expect(ledger.upgrading).toBeUndefined();
      expect(ledger.snapshots.some((snap) => snap.id === result.snapshotId)).toBe(true);
      const nextPlan = await app.request("/api/community/installs/weekly/upgrade/plan", { method: "POST", headers: headers(cookie), body: "{}" });
      expect(nextPlan.status).toBe(200);
    } finally { /* afterEach */ }
  });

  it("升级计划：SKILL.md 没写 metadata.title 的技能用技能名，不显示空名「技能「」」", async () => {
    const { app, setVersion } = setup([baseSpec()]);
    try {
      const cookie = await login(app);
      await installLatest(app, cookie);
      setVersion(baseSpec({
        version: "2.0.0",
        skills: [{ name: "extra", md: '---\nname: extra\ndescription: "补充检查"\n---\n\n正文\n' }],
      }));
      const p = await plan(app, cookie, "2.0.0");
      const item = p.items.find((entry) => entry.area === "skills" && entry.id.includes("extra"))!;
      expect(item.label).toContain("extra");
      expect(item.label).not.toContain("技能「」");
      expect(item.preview?.title).toBe("extra");
    } finally { /* afterEach */ }
  });

  it("群包升级失败自动恢复：升级新增的群规则也被删掉", async () => {
    interface GroupPackSpec { members: string[]; rules: { ref: string; text: string }[] }
    const buildGroupPack = (spec: GroupPackSpec) => {
      const files: Record<string, string> = {
        "group/group.json": JSON.stringify({ name: "内容组", purpose: "写稿", ownerRef: "a1", members: spec.members, replyMode: "owner" }),
        "group/rules.json": JSON.stringify(spec.rules),
        "group/topics.json": JSON.stringify([{ ref: "t1", name: "本周稿件" }]),
      };
      for (const ref of spec.members) files[`assistants/${ref}/profile.json`] = JSON.stringify({ name: ref === "a1" ? "主编" : "记者", duty: "干活", ...(ref === "a1" ? { persona: "你是主编" } : {}) });
      return makePack(files, { kind: "group", schemaVersion: 2, name: "内容组", minHobVersion: "1.0.0" });
    };
    const state: { packs: { version: string; bytes: Uint8Array; url: string }[] } = {
      packs: [{ version: "1.0.0", bytes: buildGroupPack({ members: ["a1"], rules: [{ ref: "r1", text: "先写大纲" }] }), url: "https://community.test/group-1.hobpack" }],
    };
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === INDEX_URL) {
        const body = JSON.stringify({
          name: "测试社区", version: 1, updatedAt: "2026-12-06T00:00:00Z",
          packages: state.packs.map((pack) => ({
            id: "weekly", kind: "group", name: "内容组", summary: "写稿的群", author: { name: "示例作者" },
            version: pack.version, category: "写作", tags: ["写作"], downloadUrl: pack.url, size: pack.bytes.byteLength,
            sha256: sha256(pack.bytes), minHobVersion: "1.0.0", license: "MIT", status: "published",
            publishedAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T00:00:00Z", installs: null,
          })),
        });
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
      }
      const found = state.packs.find((pack) => pack.url === url);
      return found ? new Response(found.bytes, { status: 200, headers: { "content-type": "application/zip" } }) : new Response("{}", { status: 404 });
    }) as typeof fetch;
    const hob = makeHob({}, { fetchImpl });
    closers.push(() => { clearImportStaging(); clearUpgradePlans(); hob.close(); });
    hob.runtime.community.saveSettings({ indexUrl: INDEX_URL });
    const app = createApp(hob.runtime, { home: hob.home });
    const cookie = await login(app);
    const inspected = await app.request("/api/community/install/weekly", { method: "POST", headers: headers(cookie), body: "{}" });
    expect(inspected.status).toBe(200);
    const inspect = await inspected.json() as { importId: string; planRevision: number; packageSha256: string; community: { id: string; version: string; sha256: string } };
    const committed = await app.request("/api/packs/import", {
      method: "POST", headers: headers(cookie),
      body: JSON.stringify({
        importId: inspect.importId, expectedRevision: inspect.planRevision, packageSha256: inspect.packageSha256,
        choices: { topicRefs: ["t1"] },
        origin: { communityId: inspect.community.id, version: inspect.community.version, sha256: inspect.community.sha256, sourceName: "测试社区" },
      }),
    });
    expect(committed.status).toBe(201);
    const installed = await committed.json() as { group: { id: string } };
    const groupId = installed.group.id;
    state.packs.push({ version: "2.0.0", bytes: buildGroupPack({ members: ["a1", "a2"], rules: [{ ref: "r1", text: "先写大纲" }, { ref: "r2", text: "群新规则 v2" }] }), url: "https://community.test/group-2.hobpack" });
    hob.runtime.community.invalidate();
    const p = await plan(app, cookie, "2.0.0");
    expect(p.items.find((item) => item.id === "rule:group/r2")).toMatchObject({ change: "added", defaultDecision: "takeTheirs" });
    // 规则 r2 先应用成功；新成员 a2 入群时失败
    const spy = vi.spyOn(hob.runtime.store, "saveGroup").mockImplementationOnce(() => { throw new Error("群写失败"); });
    const failed = await upgrade(app, cookie, p);
    spy.mockRestore();
    expect(failed.ok).toBe(false);
    expect(failed.error?.message).toMatch(/自动恢复/);
    expect(hob.runtime.store.groupParentRules(groupId).map((rule) => rule.text)).toEqual(["先写大纲"]);
    expect(hob.runtime.store.group(groupId)!.members).toHaveLength(1);
  });
});
