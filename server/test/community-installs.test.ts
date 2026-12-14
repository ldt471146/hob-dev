// 安装账本（设计 §2.2 / §3.1）：原子写、条数上限、写锁、localStorage 迁移（baseline=unknown）、
// 视图里目标状态推断（ok / renamed / archived / missing）、技能哈希口径。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { communitySkillHashInput, COMMUNITY_ERROR_CODES, type CommunityInstallView } from "../../shared/community.ts";
import { createApp } from "../src/http.ts";
import { communityInstallsFile, communityInstallsLockFile } from "../src/config.ts";
import {
  communityInstallSkillHash,
  findInstall,
  importLocalInstalls,
  installsView,
  mutateInstalls,
  readInstalls,
  removeInstall,
  upsertInstall,
  withInstallsLock,
  type CommunityInstallRecord,
} from "../src/community-installs.ts";
import { makeHob } from "./helpers.ts";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function record(over: Partial<CommunityInstallRecord> = {}): CommunityInstallRecord {
  const now = "2026-12-14T10:00:00.000Z";
  return {
    communityId: "weekly",
    kind: "assistant",
    name: "周报助手",
    installedVersion: "1.0.0",
    installedSha256: HASH_A,
    installedAt: now,
    updatedAt: now,
    target: { assistants: [{ ref: "a1", id: "a-1", name: "周报助手" }] },
    skills: [],
    memory: { entryCount: 0, mergedCount: 0 },
    knowledge: { createdCollections: [], entries: [] },
    baseline: { hashVersion: 1 },
    snapshots: [],
    ...over,
  };
}

async function login(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  return response.headers.get("set-cookie")!.split(";")[0]!;
}

describe("安装账本", () => {
  it("首次写入落盘成 system/community-installs.json，读回来一致；同 id 覆盖、不并存", () => {
    const hob = makeHob();
    try {
      upsertInstall(hob.home, record());
      const file = readInstalls(hob.home);
      expect(file.version).toBe(1);
      expect(file.installs).toHaveLength(1);
      expect(findInstall(file, "weekly")).toMatchObject({ installedVersion: "1.0.0", installedSha256: HASH_A });
      const onDisk = JSON.parse(readFileSync(communityInstallsFile(hob.home), "utf8")) as { installs: { communityId: string }[] };
      expect(onDisk.installs.map((item) => item.communityId)).toEqual(["weekly"]);
      // 同 id 再次安装：覆盖，不出现两条
      upsertInstall(hob.home, record({ installedVersion: "1.1.0", installedSha256: HASH_B }));
      expect(readInstalls(hob.home).installs).toHaveLength(1);
      expect(readInstalls(hob.home).installs[0]).toMatchObject({ installedVersion: "1.1.0", installedSha256: HASH_B });
      // 同 id 不同类型：拒绝
      expect(() => upsertInstall(hob.home, record({ kind: "group" }))).toThrowError(/类型变了/);
      // 只删记录
      removeInstall(hob.home, "weekly");
      expect(readInstalls(hob.home).installs).toEqual([]);
      expect(() => removeInstall(hob.home, "weekly")).toThrowError(/没有这条安装记录/);
    } finally { hob.close(); }
  });

  it("超过 200 条拒绝写入；账本文件坏了直接报错，不静默覆盖", () => {
    const hob = makeHob();
    try {
      mutateInstalls(hob.home, (file) => {
        for (let index = 0; index < 200; index += 1) {
          file.installs.push(record({ communityId: `p-${index}` }));
        }
      });
      expect(readInstalls(hob.home).installs).toHaveLength(200);
      expect(() => upsertInstall(hob.home, record({ communityId: "p-200" }))).toThrowError(/超过 200 条/);
      writeFileSync(communityInstallsFile(hob.home), "{ not json", "utf8");
      expect(() => readInstalls(hob.home)).toThrowError(/安装账本读不出来/);
    } finally { hob.close(); }
  });

  it("写锁：锁文件被占着时报 COMMUNITY_BUSY；过期锁会被收回", async () => {
    const hob = makeHob();
    try {
      mkdirSync(join(hob.home, "system"), { recursive: true });
      writeFileSync(communityInstallsLockFile(hob.home), "999999 other\n", { mode: 0o600 });
      expect(() => mutateInstalls(hob.home, () => undefined)).toThrowError(/另一个安装操作/);
      try {
        await withInstallsLock(hob.home, () => undefined);
        throw new Error("应该报 busy");
      } catch (error) {
        expect((error as { code?: string }).code).toBe(COMMUNITY_ERROR_CODES.busy);
      }
      // 过期锁（mtime 拉到很久以前）：自动收回，能写
      const stale = new Date(Date.now() - 60_000);
      const { utimesSync } = await import("node:fs");
      utimesSync(communityInstallsLockFile(hob.home), stale, stale);
      mutateInstalls(hob.home, (file) => { file.installs.push(record()); });
      expect(readInstalls(hob.home).installs).toHaveLength(1);
      // 锁用完就删了
      expect(existsSync(communityInstallsLockFile(hob.home))).toBe(false);
    } finally { hob.close(); }
  });

  it("localStorage 迁移：只写目标 id 和版本，baseline 标 unknown；已有 id 跳过", () => {
    const hob = makeHob();
    try {
      upsertInstall(hob.home, record({ communityId: "existing" }));
      const result = importLocalInstalls(hob.home, [
        {
          id: "existing",
          version: "0.9.0",
          name: "旧的",
          kind: "assistant",
          importedAt: "2026-11-01T00:00:00.000Z",
          assistants: [{ ref: "a1", id: "a-old", name: "旧的" }],
          skills: [],
        },
        {
          id: "legacy",
          version: "1.2.0",
          name: "老包",
          kind: "assistant",
          importedAt: "2026-11-02T00:00:00.000Z",
          sourceName: "Hob 社区",
          assistants: [{ ref: "a1", id: "a-legacy", name: "老包" }],
          skills: [{ owner: "assistant:a1", name: "summary" }],
        },
        { id: "empty", version: "1.0.0", name: "没目标", kind: "assistant", importedAt: "2026-11-03T00:00:00.000Z", assistants: [], skills: [] },
      ]);
      expect(result).toEqual({ imported: 1, skipped: 2 });
      const file = readInstalls(hob.home);
      const legacy = findInstall(file, "legacy")!;
      expect(legacy).toMatchObject({
        installedVersion: "1.2.0",
        sourceName: "Hob 社区",
        installedSha256: "",
        baseline: { hashVersion: "unknown" },
        memory: { entryCount: 0, mergedCount: 0 },
      });
      expect(legacy.target.assistants).toEqual([{ ref: "a1", id: "a-legacy", name: "老包" }]);
      expect(legacy.skills[0]).toMatchObject({ owner: "assistant:a1", name: "summary", state: "quarantined", enabled: false, quarantinePath: "" });
      // 已有记录没被迁移覆盖
      expect(findInstall(file, "existing")!.installedVersion).toBe("1.0.0");
    } finally { hob.close(); }
  });

  it("视图里的目标状态：ok / renamed / archived / missing 按本地实际查", async () => {
    const hob = makeHob();
    try {
      const created = hob.runtime.store.assistants();
      const a = created[0]!;
      const now = new Date().toISOString();
      // ok + renamed + missing
      upsertInstall(hob.home, record({
        communityId: "ok-pack",
        target: { assistants: [{ ref: "a1", id: a.id, name: a.name }] },
      }));
      upsertInstall(hob.home, record({
        communityId: "renamed-pack",
        target: { assistants: [{ ref: "a1", id: a.id, name: "以前的名字" }] },
      }));
      upsertInstall(hob.home, record({
        communityId: "missing-pack",
        target: { assistants: [{ ref: "a1", id: "a-gone", name: "没了的助手" }] },
      }));
      // 归档一个：只放在 archive/assistants 里（和真实归档后的目录形状一致）
      const archivedDir = join(hob.home, "archive", "assistants", `a-temp-2026`);
      mkdirSync(archivedDir, { recursive: true });
      writeFileSync(join(archivedDir, "profile.json"), JSON.stringify({ id: "a-temp", name: "临时助手" }), "utf8");
      upsertInstall(hob.home, record({
        communityId: "archived-pack",
        target: { assistants: [{ ref: "a1", id: "a-temp", name: "临时助手" }] },
      }));
      const views = installsView(hob.runtime);
      const stateOf = (id: string): CommunityInstallView["target"]["assistants"][0]["state"] => views.find((item) => item.communityId === id)!.target.assistants[0]!.state;
      expect(stateOf("ok-pack")).toBe("ok");
      expect(stateOf("renamed-pack")).toBe("renamed");
      expect(stateOf("archived-pack")).toBe("archived");
      expect(stateOf("missing-pack")).toBe("missing");
      // 迁移来的记录标 baselineUnknown
      importLocalInstalls(hob.home, [{ id: "legacy", version: "1.0.0", name: "老包", kind: "assistant", importedAt: now, assistants: [{ id: a.id, name: a.name }], skills: [] }]);
      expect(installsView(hob.runtime).find((item) => item.communityId === "legacy")!.baselineUnknown).toBe(true);
    } finally { hob.close(); }
  });

  it("技能哈希口径：按路径排序、不看文件顺序，pack-meta.json 不进哈希", () => {
    const files = [
      { path: "scripts/run.sh", sha256: HASH_B },
      { path: "SKILL.md", sha256: HASH_A },
    ];
    const reversed = [...files].reverse();
    expect(communitySkillHashInput(files)).toBe(communitySkillHashInput(reversed));
    expect(communityInstallSkillHash(files)).toBe(communityInstallSkillHash(reversed));
    expect(communityInstallSkillHash(files)).not.toBe(communityInstallSkillHash([files[1]!]));
    expect(communitySkillHashInput([...files, { path: "pack-meta.json", sha256: HASH_A }])).toBe(communitySkillHashInput(files));
    // 坏哈希（不是 64 位小写十六进制）不进哈希
    expect(communitySkillHashInput([...files, { path: "evil", sha256: "nope" }])).toBe(communitySkillHashInput(files));
  });

  it("HTTP：GET /api/community/installs 返回视图；import-local 迁移；DELETE 只删记录", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const cookie = await login(app);
      const header = { cookie, "content-type": "application/json", "x-hob-pack-request": "1" };
      const a = hob.runtime.store.assistants()[0]!;
      const imported = await app.request("/api/community/installs/import-local", {
        method: "POST",
        headers: header,
        body: JSON.stringify({ records: [{ id: "legacy", version: "1.2.0", name: "老包", kind: "assistant", importedAt: "2026-11-02T00:00:00.000Z", assistants: [{ ref: "a1", id: a.id, name: a.name }], skills: [{ owner: "assistant:a1", name: "summary" }] }] }),
      });
      expect(imported.status).toBe(200);
      expect(await imported.json()).toEqual({ imported: 1, skipped: 0 });

      const listed = await app.request("/api/community/installs", { headers: { cookie } });
      expect(listed.status).toBe(200);
      const body = await listed.json() as { installs: CommunityInstallView[] };
      expect(body.installs).toHaveLength(1);
      expect(body.installs[0]).toMatchObject({
        communityId: "legacy",
        kind: "assistant",
        installedVersion: "1.2.0",
        baselineUnknown: true,
        target: { assistants: [{ ref: "a1", id: a.id, name: a.name, state: "ok" }] },
        skills: [{ owner: "assistant:a1", name: "summary", state: "quarantined", enabled: false, scripts: [] }],
        memory: { count: 0, merged: 0 },
        knowledge: { entries: 0, collections: 0 },
      });

      // 写接口要写标记
      expect((await app.request("/api/community/installs/import-local", { method: "POST", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ records: [] }) })).status).toBe(403);
      // 请求体不对 400
      expect((await app.request("/api/community/installs/import-local", { method: "POST", headers: header, body: JSON.stringify({}) })).status).toBe(400);

      // DELETE 只删记录，助手还在
      const removed = await app.request("/api/community/installs/legacy", { method: "DELETE", headers: header });
      expect(removed.status).toBe(200);
      expect(readInstalls(hob.home).installs).toEqual([]);
      expect(hob.runtime.store.assistant(a.id)).toBeDefined();
      expect((await app.request("/api/community/installs/legacy", { method: "DELETE", headers: header })).status).toBe(404);
    } finally { hob.close(); }
  });
});
