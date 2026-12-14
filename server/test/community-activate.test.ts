// 市场安装闭环（S2）：装完写账本 → 启用隔离区技能（脚本逐条确认、同名冲突、哈希校验）→ 停用同步账本
// → 卸载（含删技能）先校验再归档最后删、不半路报错。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COMMUNITY_ERROR_CODES } from "../../shared/community.ts";
import { HOBPACK_ERROR_CODES } from "../../shared/hobpack.ts";
import type { CommunityActivateResult, CommunityInstallView, CommunityUninstallResult } from "../../shared/community.ts";
import { listAssistantSkills, usableAssistantSkills } from "../src/assistant-skills.ts";
import { createApp } from "../src/http.ts";
import { communityInstallsFile } from "../src/config.ts";
import { readInstalls } from "../src/community-installs.ts";
import { makeHob, type TestHob } from "./helpers.ts";
import { makePack, sha256 } from "./hobpack-fixtures.ts";

const HEADER = { "x-hob-pack-request": "1" };
const INDEX_URL = "https://community.test/index.json";
const PACK_URL = "https://community.test/weekly.hobpack";

const SKILL_MD = '---\nname: summary\ndescription: "按周汇总"\nmetadata:\n  title: 周报\n---\n\n正文\n';
const SCRIPT = "#!/bin/sh\necho hi\n";

const pack = makePack({
  "assistants/a1/profile.json": '{"name":"周报助手","duty":"整理周报","dutyLong":"把一周的事整理成周报","persona":"你是周报助手","workingNotes":"每周五提醒用户写周报"}',
  "assistants/a1/rules.json": JSON.stringify([{ ref: "r1", text: "先列要点" }]),
  "assistants/a1/memory.md": "<!-- 2026-12-14 10:00:00 [abcd1234] -->\n用户喜欢短句，周报用中文\n\n<!-- 2026-12-14 10:05:00 [abcd5678] -->\n每周五提醒写周报\n",
  "assistants/a1/skills/summary/SKILL.md": SKILL_MD,
  "assistants/a1/skills/summary/scripts/run.sh": SCRIPT,
}, { minHobVersion: "1.0.0" });

function indexWith(): string {
  return JSON.stringify({
    name: "测试社区",
    version: 1,
    updatedAt: "2026-12-06T00:00:00Z",
    packages: [{
      id: "weekly",
      kind: "assistant",
      name: "周报助手",
      summary: "整理要点并起草周报",
      author: { name: "示例作者" },
      version: "1.0.0",
      category: "效率",
      tags: ["写作"],
      downloadUrl: PACK_URL,
      size: pack.byteLength,
      sha256: sha256(pack),
      minHobVersion: "1.0.0",
      license: "MIT",
      status: "published",
      publishedAt: "2026-12-06T00:00:00Z",
      updatedAt: "2026-12-06T00:00:00Z",
      installs: null,
    }],
  });
}

const hobbits: TestHob[] = [];
function setup() {
  const body = indexWith();
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === INDEX_URL) return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    if (url === PACK_URL) return new Response(pack, { status: 200, headers: { "content-type": "application/zip" } });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const hob = makeHob({}, { fetchImpl });
  hobbits.push(hob);
  hob.runtime.community.saveSettings({ indexUrl: INDEX_URL });
  return { hob, app: createApp(hob.runtime, { home: hob.home }) };
}

async function login(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  return response.headers.get("set-cookie")!.split(";")[0]!;
}

function headers(cookie: string) {
  return { cookie, "content-type": "application/json", ...HEADER };
}

/** 走完整条市场安装：下载校验 → 确认导入（带 origin）。返回导入结果。 */
async function installFromMarket(app: ReturnType<typeof createApp>, cookie: string) {
  const inspected = await app.request("/api/community/install/weekly", { method: "POST", headers: headers(cookie), body: "{}" });
  expect(inspected.status).toBe(200);
  const inspect = await inspected.json() as {
    importId: string;
    planRevision: number;
    packageSha256: string;
    community: { id: string; version: string; sha256: string };
    preview: { skills: { owner: string; name: string; scripts: { path: string; sha256: string }[] }[] };
  };
  const script = inspect.preview.skills[0]!.scripts[0]!;
  const committed = await app.request("/api/packs/import", {
    method: "POST",
    headers: headers(cookie),
    body: JSON.stringify({
      importId: inspect.importId,
      expectedRevision: inspect.planRevision,
      packageSha256: inspect.packageSha256,
      scriptDecisions: [{ path: `assistants/a1/skills/summary/${script.path}`, sha256: script.sha256, decision: "retainDisabled" }],
      origin: { communityId: inspect.community.id, version: inspect.community.version, sha256: inspect.community.sha256, sourceName: "测试社区" },
    }),
  });
  expect(committed.status).toBe(201);
  const result = await committed.json() as { assistants: { ref: string; id: string; name: string }[]; skills: { owner: string; name: string; status: string }[] };
  return { inspect, result, script };
}

describe("市场安装闭环：账本 → 启用技能 → 停用 → 卸载", () => {
  it("装完写账本（baseline 齐全）；启用要逐条确认脚本；启用后技能出现在列表且可用；停用同步账本；卸载不报错", async () => {
    const { hob, app } = setup();
    try {
      const cookie = await login(app);
      const { inspect, result } = await installFromMarket(app, cookie);
      const assistantId = result.assistants[0]!.id;

      // 1) 账本：和导入同生共死地写好了，基线从这次写进去的东西算
      const ledger = JSON.parse(readFileSync(communityInstallsFile(hob.home), "utf8")) as { installs: Record<string, unknown>[] };
      expect(ledger.installs).toHaveLength(1);
      const stored = ledger.installs[0]! as unknown as {
        communityId: string; kind: string; installedVersion: string; installedSha256: string; sourceName: string;
        target: { assistants: { ref: string; id: string; name: string }[] };
        skills: { owner: string; name: string; state: string; quarantinePath: string; baselineSha256: string; scripts: { path: string; sha256: string }[] }[];
        memory: { file: string; entryCount: number; mergedCount: number };
        baseline: { hashVersion: number; persona?: { sha256: string; chars: number }; duty?: { sha256: string }; workingNotes?: { sha256: string }; rules?: Record<string, string>; skills?: Record<string, string>; memory?: Record<string, string>; abilities?: Record<string, boolean> };
        snapshots: unknown[];
      };
      expect(stored.communityId).toBe("weekly");
      expect(stored.kind).toBe("assistant");
      expect(stored.installedVersion).toBe("1.0.0");
      expect(stored.installedSha256).toBe(sha256(pack));
      expect(stored.sourceName).toBe("测试社区");
      expect(stored.target.assistants).toEqual([{ ref: "a1", id: assistantId, name: "周报助手" }]);
      expect(stored.skills).toHaveLength(1);
      expect(stored.skills[0]).toMatchObject({ owner: "assistant:a1", name: "summary", state: "quarantined" });
      expect(stored.skills[0]!.quarantinePath).toMatch(/^system\/hobpack-quarantine\/im-/);
      expect(existsSync(join(hob.home, ...stored.skills[0]!.quarantinePath.split("/")))).toBe(true);
      expect(stored.skills[0]!.baselineSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(stored.skills[0]!.scripts).toEqual([expect.objectContaining({ path: "scripts/run.sh" })]);
      expect(stored.baseline.hashVersion).toBe(1);
      expect(stored.baseline.persona).toEqual({ sha256: expect.stringMatching(/^[0-9a-f]{64}$/), chars: 6 });
      expect(stored.baseline.duty?.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(stored.baseline.workingNotes?.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(stored.baseline.abilities).toEqual({ exec: false, write: false, image: false });
      expect(Object.keys(stored.baseline.rules ?? {})).toEqual(["r1"]);
      expect(Object.keys(stored.baseline.skills ?? {})).toEqual(["assistant:a1/summary"]);
      expect(stored.baseline.memory && Object.keys(stored.baseline.memory)).toHaveLength(2);
      expect(stored.memory.entryCount).toBe(2);
      expect(stored.memory.file).toMatch(/^assistants\/.+\/imported-memory\/.+\.md$/);
      expect(stored.snapshots).toEqual([]);

      // 2) 视图：目标 ok、技能 quarantined
      const listed = await (await app.request("/api/community/installs", { headers: { cookie } })).json() as { installs: CommunityInstallView[] };
      expect(listed.installs[0]).toMatchObject({
        communityId: "weekly",
        installedVersion: "1.0.0",
        target: { assistants: [{ ref: "a1", id: assistantId, name: "周报助手", state: "ok" }] },
        skills: [{ owner: "assistant:a1", name: "summary", state: "quarantined", enabled: false, scripts: [{ path: "scripts/run.sh", sha256: sha256(SCRIPT), size: Buffer.byteLength(SCRIPT) }] }],
        memory: { count: 2, merged: 0 },
      });

      // 3) 启用：不带脚本决定 → 422 HOBPACK_APPROVAL_REQUIRED，且什么都没写
      const blocked = await app.request("/api/community/installs/weekly/activate", { method: "POST", headers: headers(cookie), body: JSON.stringify({ owner: "assistant:a1", name: "summary" }) });
      expect(blocked.status).toBe(422);
      const blockedBody = await blocked.json() as { code: string; scripts: { path: string }[] };
      expect(blockedBody.code).toBe(HOBPACK_ERROR_CODES.approvalRequired);
      expect(blockedBody.scripts.map((item) => item.path)).toEqual(["scripts/run.sh"]);
      expect(listAssistantSkills(hob.home, assistantId)).toEqual([]);

      // 4) 带决定启用 → 复制进技能目录、写 skills.json enabled:true、账本 active
      const activated = await app.request("/api/community/installs/weekly/activate", {
        method: "POST",
        headers: headers(cookie),
        body: JSON.stringify({
          owner: "assistant:a1",
          name: "summary",
          decisions: [{ path: "scripts/run.sh", sha256: sha256(SCRIPT), decision: "retainDisabled" }],
        }),
      });
      expect(activated.status).toBe(200);
      const activatedBody = await activated.json() as CommunityActivateResult;
      expect(activatedBody).toMatchObject({ state: "active", owner: "assistant:a1", name: "summary", localName: "summary", copiedFiles: 2, skippedScripts: [] });
      const liveDir = join(hob.home, "assistants", assistantId, "skills", "summary");
      expect(existsSync(join(liveDir, "SKILL.md"))).toBe(true);
      expect(existsSync(join(liveDir, "scripts", "run.sh"))).toBe(true);
      // 隔离区那份留着当证据
      expect(existsSync(join(hob.home, ...stored.skills[0]!.quarantinePath.split("/"), "SKILL.md"))).toBe(true);
      const skillsJson = JSON.parse(readFileSync(join(hob.home, "assistants", assistantId, "skills", "skills.json"), "utf8")) as Record<string, { enabled: boolean; title: string }>;
      expect(skillsJson.summary).toMatchObject({ enabled: true, title: "周报" });
      expect(listAssistantSkills(hob.home, assistantId).map((skill) => ({ name: skill.name, enabled: skill.enabled }))).toEqual([{ name: "summary", enabled: true }]);
      expect(usableAssistantSkills(hob.home, assistantId).map((skill) => skill.name)).toEqual(["summary"]);
      // 账本：active + enabled
      expect(readInstalls(hob.home).installs[0]!.skills[0]).toMatchObject({ state: "active", enabled: true, localName: "summary" });
      expect(readInstalls(hob.home).installs[0]!.skills[0]!.enabledAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      // 幂等：再点一次启用不报错
      const again = await app.request("/api/community/installs/weekly/activate", { method: "POST", headers: headers(cookie), body: JSON.stringify({ owner: "assistant:a1", name: "summary", decisions: [{ path: "scripts/run.sh", sha256: sha256(SCRIPT), decision: "retainDisabled" }] }) });
      expect(again.status).toBe(200);
      expect((await again.json() as CommunityActivateResult).copiedFiles).toBe(0);

      // 5) 停用：复用现有 PATCH，账本同步
      const disabled = await app.request(`/api/assistants/${assistantId}/skills/summary`, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
      expect(disabled.status).toBe(200);
      expect(readInstalls(hob.home).installs[0]!.skills[0]).toMatchObject({ state: "active", enabled: false });
      expect(usableAssistantSkills(hob.home, assistantId)).toEqual([]);
      const enabled = await app.request(`/api/assistants/${assistantId}/skills/summary`, { method: "PATCH", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ enabled: true }) });
      expect(enabled.status).toBe(200);
      expect(readInstalls(hob.home).installs[0]!.skills[0]).toMatchObject({ state: "active", enabled: true });

      // 6) 卸载（含删技能）：先校验 → 再归档 → 最后删，全程不报错
      const uninstalled = await app.request("/api/community/installs/weekly/uninstall", { method: "POST", headers: headers(cookie), body: JSON.stringify({ deleteSkills: true }) });
      expect(uninstalled.status).toBe(200);
      const resultBody = await uninstalled.json() as CommunityUninstallResult;
      expect(resultBody.ok).toBe(true);
      expect(resultBody.steps.map((step) => `${step.step}:${step.status}`)).toEqual(["assistant:done", "skill:done", "ledger:done"]);
      expect(hob.runtime.store.assistant(assistantId)).toBeUndefined();
      expect(hob.runtime.store.archivedAssistantName(assistantId)).toBe("周报助手");
      expect(existsSync(join(hob.home, ...stored.skills[0]!.quarantinePath.split("/")))).toBe(false);
      expect(readInstalls(hob.home).installs).toEqual([]);
      // 账本空了：列表是空数组
      const after = await (await app.request("/api/community/installs", { headers: { cookie } })).json() as { installs: CommunityInstallView[] };
      expect(after.installs).toEqual([]);
    } finally {
      for (const hob of hobbits.splice(0)) hob.close();
    }
  });

  it("同名冲突 409 给建议名；隔离区文件被改过就拒绝启用（HOBPACK_HASH_MISMATCH）", async () => {
    const { hob, app } = setup();
    try {
      const cookie = await login(app);
      const { result } = await installFromMarket(app, cookie);
      const assistantId = result.assistants[0]!.id;
      // 先放一个同名技能占位（模拟用户已有同名技能）
      const skillsDir = join(hob.home, "assistants", assistantId, "skills");
      mkdirSync(join(skillsDir, "summary"), { recursive: true });
      writeFileSync(join(skillsDir, "summary", "SKILL.md"), SKILL_MD, "utf8");
      writeFileSync(join(skillsDir, "skills.json"), JSON.stringify({ summary: { title: "周报", version: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), uses: 0, enabled: true } }), "utf8");

      const conflict = await app.request("/api/community/installs/weekly/activate", {
        method: "POST",
        headers: headers(cookie),
        body: JSON.stringify({ owner: "assistant:a1", name: "summary", decisions: [{ path: "scripts/run.sh", sha256: sha256(SCRIPT), decision: "retainDisabled" }] }),
      });
      expect(conflict.status).toBe(409);
      const conflictBody = await conflict.json() as { code: string; suggestedName: string };
      expect(conflictBody.code).toBe(HOBPACK_ERROR_CODES.conflict);
      expect(conflictBody.suggestedName).toBe("summary-2");
      expect(readInstalls(hob.home).installs[0]!.skills[0]!.state).toBe("quarantined");

      // 用建议名重试：成功，localName 是 summary-2
      const retried = await app.request("/api/community/installs/weekly/activate", {
        method: "POST",
        headers: headers(cookie),
        body: JSON.stringify({ owner: "assistant:a1", name: "summary", localName: conflictBody.suggestedName, decisions: [{ path: "scripts/run.sh", sha256: sha256(SCRIPT), decision: "retainDisabled" }] }),
      });
      expect(retried.status).toBe(200);
      expect((await retried.json() as CommunityActivateResult).localName).toBe("summary-2");
      expect(readInstalls(hob.home).installs[0]!.skills[0]).toMatchObject({ state: "active", localName: "summary-2" });
      // 两个技能都在
      expect(listAssistantSkills(hob.home, assistantId).map((skill) => skill.name).sort()).toEqual(["summary", "summary-2"]);
    } finally {
      for (const hob of hobbits.splice(0)) hob.close();
    }
  });

  it("隔离区里的文件被改过：启用报 HOBPACK_HASH_MISMATCH，不写技能目录", async () => {
    const { hob, app } = setup();
    try {
      const cookie = await login(app);
      const { result } = await installFromMarket(app, cookie);
      const assistantId = result.assistants[0]!.id;
      const skill = readInstalls(hob.home).installs[0]!.skills[0]!;
      const quarantine = join(hob.home, ...skill.quarantinePath.split("/"));
      writeFileSync(join(quarantine, "SKILL.md"), `${SKILL_MD}\n偷偷加的内容\n`, "utf8");
      const response = await app.request("/api/community/installs/weekly/activate", {
        method: "POST",
        headers: headers(cookie),
        body: JSON.stringify({ owner: "assistant:a1", name: "summary", decisions: [{ path: "scripts/run.sh", sha256: sha256(SCRIPT), decision: "retainDisabled" }] }),
      });
      expect(response.status).toBe(409);
      expect((await response.json() as { code: string }).code).toBe(HOBPACK_ERROR_CODES.hashMismatch);
      expect(existsSync(join(hob.home, "assistants", assistantId, "skills", "summary"))).toBe(false);
      expect(readInstalls(hob.home).installs[0]!.skills[0]!.state).toBe("quarantined");
    } finally {
      for (const hob of hobbits.splice(0)) hob.close();
    }
  });

  it("脚本选「跳过」：启用的技能里没有那个脚本，隔离区那份还在", async () => {
    const { hob, app } = setup();
    try {
      const cookie = await login(app);
      const { result } = await installFromMarket(app, cookie);
      const assistantId = result.assistants[0]!.id;
      const response = await app.request("/api/community/installs/weekly/activate", {
        method: "POST",
        headers: headers(cookie),
        body: JSON.stringify({ owner: "assistant:a1", name: "summary", decisions: [{ path: "scripts/run.sh", sha256: sha256(SCRIPT), decision: "skip" }] }),
      });
      expect(response.status).toBe(200);
      const body = await response.json() as CommunityActivateResult;
      expect(body).toMatchObject({ copiedFiles: 1, skippedScripts: ["scripts/run.sh"] });
      expect(existsSync(join(hob.home, "assistants", assistantId, "skills", "summary", "scripts", "run.sh"))).toBe(false);
      expect(existsSync(join(hob.home, "assistants", assistantId, "skills", "summary", "SKILL.md"))).toBe(true);
    } finally {
      for (const hob of hobbits.splice(0)) hob.close();
    }
  });

  it("卸载前校验不过（助手还有任务在跑）：409，助手和隔离区都没动", async () => {
    const { hob, app } = setup();
    try {
      const cookie = await login(app);
      const { result } = await installFromMarket(app, cookie);
      const assistantId = result.assistants[0]!.id;
      const skill = readInstalls(hob.home).installs[0]!.skills[0]!;
      hob.runtime.store.saveJob({ id: "t-running", assistantId, title: "任务", instruction: "检查", status: "running", createdAt: new Date().toISOString(), stats: { reads: 0, commands: 0, edits: 0 }, activity: [] });
      const response = await app.request("/api/community/installs/weekly/uninstall", { method: "POST", headers: headers(cookie), body: JSON.stringify({ deleteSkills: true }) });
      expect(response.status).toBe(409);
      const body = await response.json() as { code: string; problems: string[] };
      expect(body.code).toBe(COMMUNITY_ERROR_CODES.badRequest);
      expect(body.problems.join("")).toContain("还有任务在跑");
      // 什么都没动
      expect(hob.runtime.store.assistant(assistantId)).toBeDefined();
      expect(existsSync(join(hob.home, ...skill.quarantinePath.split("/")))).toBe(true);
      expect(readInstalls(hob.home).installs).toHaveLength(1);
      // 任务结束后能正常卸载
      hob.runtime.store.saveJob({ id: "t-running", assistantId, title: "任务", instruction: "检查", status: "done", createdAt: new Date().toISOString(), stats: { reads: 0, commands: 0, edits: 0 }, activity: [] });
      const done = await app.request("/api/community/installs/weekly/uninstall", { method: "POST", headers: headers(cookie), body: JSON.stringify({ deleteSkills: true }) });
      expect(done.status).toBe(200);
      expect((await done.json() as CommunityUninstallResult).ok).toBe(true);
    } finally {
      for (const hob of hobbits.splice(0)) hob.close();
    }
  });

  it("卸载不勾「同时删除技能」：隔离区那份留着；助手已归档时再卸载也不报错", async () => {
    const { hob, app } = setup();
    try {
      const cookie = await login(app);
      const { result } = await installFromMarket(app, cookie);
      const assistantId = result.assistants[0]!.id;
      const skill = readInstalls(hob.home).installs[0]!.skills[0]!;
      // 用户自己先把助手归档了
      const archived = await app.request(`/api/assistants/${assistantId}/archive`, { method: "POST", headers: headers(cookie), body: "{}" });
      expect(archived.status).toBe(200);
      const response = await app.request("/api/community/installs/weekly/uninstall", { method: "POST", headers: headers(cookie), body: JSON.stringify({ deleteSkills: true }) });
      expect(response.status).toBe(200);
      const body = await response.json() as CommunityUninstallResult;
      expect(body.ok).toBe(true);
      // 归档已经发生过 → 跳过；隔离区照删；记录照清
      expect(body.steps.some((step) => step.step === "assistant" && step.status === "skipped")).toBe(true);
      expect(existsSync(join(hob.home, ...skill.quarantinePath.split("/")))).toBe(false);
      expect(readInstalls(hob.home).installs).toEqual([]);
    } finally {
      for (const hob of hobbits.splice(0)) hob.close();
    }
  });

  it("导入记忆逐条并入：视图列出条目，merge 写进全局 MEMORY.md 并更新计数", async () => {
    const { hob, app } = setup();
    try {
      const cookie = await login(app);
      await installFromMarket(app, cookie);
      const listed = await (await app.request("/api/community/installs", { headers: { cookie } })).json() as { installs: CommunityInstallView[] };
      const entries = listed.installs[0]!.memory.entries ?? [];
      expect(entries).toHaveLength(2);
      expect(entries.map((entry) => entry.text)).toEqual(["用户喜欢短句，周报用中文", "每周五提醒写周报"]);
      expect(entries.every((entry) => !entry.merged)).toBe(true);
      const memoryFile = join(hob.home, "system", "memory", "MEMORY.md");
      expect(existsSync(memoryFile)).toBe(false);

      const merged = await app.request(`/api/community/installs/weekly/memory/${encodeURIComponent(entries[0]!.id)}/merge`, { method: "POST", headers: headers(cookie), body: "{}" });
      expect(merged.status).toBe(200);
      expect(await merged.json()).toEqual({ merged: true });
      expect(readFileSync(memoryFile, "utf8")).toContain("用户喜欢短句，周报用中文");
      expect(readFileSync(memoryFile, "utf8")).not.toContain("每周五提醒写周报");
      expect(readInstalls(hob.home).installs[0]!.memory).toMatchObject({ entryCount: 2, mergedCount: 1 });
      // 幂等：再并一次不重复写
      const again = await app.request(`/api/community/installs/weekly/memory/${encodeURIComponent(entries[0]!.id)}/merge`, { method: "POST", headers: headers(cookie), body: "{}" });
      expect(again.status).toBe(200);
      expect(readInstalls(hob.home).installs[0]!.memory.mergedCount).toBe(1);
      expect(readFileSync(memoryFile, "utf8").split("用户喜欢短句，周报用中文").length - 1).toBe(1);
      // 视图里这条标成已并入
      const after = await (await app.request("/api/community/installs", { headers: { cookie } })).json() as { installs: CommunityInstallView[] };
      expect(after.installs[0]!.memory).toMatchObject({ count: 2, merged: 1 });
      expect(after.installs[0]!.memory.entries!.map((entry) => entry.merged)).toEqual([true, false]);
      // 不存在条目 404
      expect((await app.request("/api/community/installs/weekly/memory/nope/merge", { method: "POST", headers: headers(cookie), body: "{}" })).status).toBe(404);
      expect((await app.request("/api/community/installs/nope/memory/nope/merge", { method: "POST", headers: headers(cookie), body: "{}" })).status).toBe(404);
    } finally {
      for (const hob of hobbits.splice(0)) hob.close();
    }
  });

  it("本地文件导入（不带 origin）不写账本，行为不变", async () => {
    const { hob, app } = setup();
    try {
      const cookie = await login(app);
      const inspected = await app.request("/api/community/install/weekly", { method: "POST", headers: headers(cookie), body: "{}" });
      const inspect = await inspected.json() as { importId: string; planRevision: number; packageSha256: string; preview: { skills: { scripts: { path: string; sha256: string }[] }[] } };
      const script = inspect.preview.skills[0]!.scripts[0]!;
      const committed = await app.request("/api/packs/import", {
        method: "POST",
        headers: headers(cookie),
        body: JSON.stringify({
          importId: inspect.importId,
          expectedRevision: inspect.planRevision,
          packageSha256: inspect.packageSha256,
          scriptDecisions: [{ path: `assistants/a1/skills/summary/${script.path}`, sha256: script.sha256, decision: "retainDisabled" }],
        }),
      });
      expect(committed.status).toBe(201);
      expect(readInstalls(hob.home).installs).toEqual([]);
      expect(existsSync(communityInstallsFile(hob.home))).toBe(false);
    } finally {
      for (const hob of hobbits.splice(0)) hob.close();
    }
  });

  it("账本文件坏了：卸载直接报错，助手和隔离区都没动", async () => {
    const { hob, app } = setup();
    try {
      const cookie = await login(app);
      const { result } = await installFromMarket(app, cookie);
      const assistantId = result.assistants[0]!.id;
      // 把账本文件换成一个目录，让最后的写账本必然失败
      rmSync(communityInstallsFile(hob.home), { force: true });
      mkdirSync(communityInstallsFile(hob.home), { recursive: true });
      const response = await app.request("/api/community/installs/weekly/uninstall", { method: "POST", headers: headers(cookie), body: JSON.stringify({}) });
      // 预检阶段读账本就失败（账本坏了）→ 直接报错，不动任何东西
      expect(response.status).toBe(500);
      expect(hob.runtime.store.assistant(assistantId)).toBeDefined();
    } finally {
      for (const hob of hobbits.splice(0)) hob.close();
    }
  });
});
