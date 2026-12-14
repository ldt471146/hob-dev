// 快照（设计 §2.3）：拍 / 校验 / 恢复 / 截断标记 / 保留策略（3 份、20 MiB、200 MiB）。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { COMMUNITY_ERROR_CODES } from "../../shared/community.ts";
import { clearImportStaging, commitImport, stageImport } from "../src/hobpack-import.ts";
import {
  createSnapshot,
  pruneCommunitySnapshots,
  readSnapshotPolicy,
  restoreSnapshot,
  verifySnapshot,
  type SnapshotManifest,
} from "../src/community-snapshots.ts";
import { mutateInstalls, readInstalls } from "../src/community-installs.ts";
import { makeHob, type TestHob } from "./helpers.ts";
import { makePack, sha256 } from "./hobpack-fixtures.ts";

const encoder = new TextEncoder();
const closers: (() => void)[] = [];
afterEach(() => { while (closers.length) closers.pop()!(); });

function pack(): Uint8Array {
  const content = encoder.encode("使用短句。");
  const hash = sha256(content);
  return makePack({
    "assistants/a1/profile.json": JSON.stringify({ name: "周报助手", duty: "整理周报", dutyLong: "把一周的事整理成周报", persona: "你是周报助手", workingNotes: "每周五提醒" }),
    "assistants/a1/rules.json": JSON.stringify([{ ref: "r1", text: "先列要点" }]),
    "assistants/a1/memory.md": "<!-- 2026-12-14 10:00:00 [abcd1234] -->\n用户喜欢短句\n",
    "assistants/a1/skills/summary/SKILL.md": '---\nname: summary\ndescription: "按周汇总"\nmetadata:\n  title: 周报\n---\n\n正文\n',
    "knowledge/entries.json": JSON.stringify([{ id: "k1", name: "风格指南", kind: "markdown", collection: "kc1", hash, size: content.byteLength }]),
    "knowledge/collections.json": JSON.stringify([{ id: "kc1", name: "周报资料" }]),
    [`knowledge/blobs/${hash}.md`]: "使用短句。",
  }, { schemaVersion: 2, name: "周报助手", minHobVersion: "1.0.0" });
}

async function install(hob: TestHob, bytes: Uint8Array): Promise<string> {
  const inspected = stageImport(hob.runtime, bytes);
  const result = await commitImport(hob.runtime, {
    importId: inspected.importId,
    expectedRevision: inspected.planRevision,
    packageSha256: inspected.packageSha256,
    origin: { communityId: "weekly", version: "1.0.0", sha256: inspected.packageSha256, sourceName: "测试社区" },
  });
  return result.assistants[0]!.id;
}

function setup(): { hob: TestHob; assistantId: string } {
  const hob = makeHob();
  closers.push(() => { clearImportStaging(); hob.close(); });
  return { hob, assistantId: "" };
}

describe("社区快照", () => {
  it("拍快照含 profile/rules/技能/记忆/知识库，哈希可校验，恢复只覆盖快照里有的项", async () => {
    const hob = makeHob();
    closers.push(() => { clearImportStaging(); hob.close(); });
    try {
      const assistantId = await install(hob, pack());
      const record = readInstalls(hob.home).installs[0]!;
      const snap = await createSnapshot(hob.runtime, record, { reason: "upgrade", version: "1.0.0" });
      expect(snap.record).toMatchObject({ reason: "upgrade", version: "1.0.0", truncated: false, items: { assistants: 1, skills: 0, memory: 1, knowledge: 1 } });
      expect(snap.dir).toMatch(/^system\/community-snapshots\/weekly\/sn-/);
      const dir = join(hob.home, ...snap.dir.split("/"));
      expect(existsSync(join(dir, "snapshot.json"))).toBe(true);
      expect(existsSync(join(dir, "assistants", assistantId, "profile.json"))).toBe(true);
      expect(existsSync(join(dir, "assistants", assistantId, "rules.json"))).toBe(true);
      expect(existsSync(join(dir, "assistants", assistantId, "imported-memory", "weekly.md"))).toBe(true);
      expect(existsSync(join(dir, "knowledge", "entries.json"))).toBe(true);
      const manifest = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8")) as SnapshotManifest;
      expect(manifest.schemaVersion).toBe(1);
      expect(manifest.knowledge).toHaveLength(1);
      expect(manifest.state?.installedVersion).toBe("1.0.0");
      expect(verifySnapshot(hob.home, snap.dir).id).toBe(snap.record.id);

      // 改动本地：改人格、改规则、加一条新规则、改知识内容、新增知识条目
      const assistant = hob.runtime.store.assistant(assistantId)!;
      hob.runtime.store.saveAssistant({ ...assistant, persona: "改过的人格", duty: "改过的职责" });
      const rules = hob.runtime.store.rules(assistantId);
      hob.runtime.store.saveRules(assistantId, [...rules.map((rule) => ({ ...rule, text: "改过的规则" })), { id: "r-local", text: "本地新增规则", changedAt: new Date().toISOString() }]);
      const k1 = (await hob.runtime.knowledge.list({})).entries[0]!;
      writeFileSync(k1.path, "改过的知识内容。");
      await hob.runtime.knowledge.createCollection({ name: "新库" });

      // 恢复快照：改过的回到快照；本地新增的规则不动并进 skipped
      const outcome = await restoreSnapshot(hob.runtime, record, snap.dir, manifest);
      expect(outcome.restored.some((item) => item.item === `profile:${assistantId}`)).toBe(true);
      expect(outcome.restored.some((item) => item.item.startsWith("memory:"))).toBe(true);
      expect(outcome.skipped.some((item) => item.item === "rule:r-local")).toBe(true);
      const restored = hob.runtime.store.assistant(assistantId)!;
      expect(restored.persona).toBe("你是周报助手");
      expect(restored.duty).toBe("整理周报");
      expect(hob.runtime.store.rules(assistantId).map((rule) => rule.text).sort()).toEqual(["先列要点", "本地新增规则"].sort());
      const knowledge = await hob.runtime.knowledge.list({});
      expect(readFileSync(knowledge.entries.find((entry) => entry.name === "风格指南")!.path, "utf8")).toBe("使用短句。");

      // 篡改快照文件 → 校验失败拒绝
      writeFileSync(join(dir, "assistants", assistantId, "profile.json"), '{"name":"被改了"}');
      expect(() => verifySnapshot(hob.home, snap.dir)).toThrowError(/校验失败/);
      try {
        verifySnapshot(hob.home, snap.dir);
      } catch (error) {
        expect((error as { code?: string }).code).toBe(COMMUNITY_ERROR_CODES.snapshotUnavailable);
      }
    } finally { /* afterEach */ }
  });

  it("超过快照预算时丢知识库 blob 并标 truncated；恢复时报告知识库没有完整备份", async () => {
    const hob = makeHob();
    closers.push(() => { clearImportStaging(); hob.close(); });
    try {
      const assistantId = await install(hob, pack());
      const record = readInstalls(hob.home).installs[0]!;
      // 把快照预算调到比知识库小（策略从 system/community.json 读）
      writeFileSync(join(hob.home, "system", "community.json"), JSON.stringify({ snapshotMaxBytes: 10 }));
      expect(readSnapshotPolicy(hob.home).snapshotMaxBytes).toBe(10);
      const snap = await createSnapshot(hob.runtime, record, { reason: "upgrade", version: "1.0.0" });
      expect(snap.manifest.truncated).toBe(true);
      expect(snap.record.truncated).toBe(true);
      expect(snap.manifest.knowledge).toEqual([]);
      const dir = join(hob.home, ...snap.dir.split("/"));
      expect(existsSync(join(dir, "knowledge", "entries.json"))).toBe(false);
      expect(existsSync(join(dir, "assistants", assistantId, "profile.json"))).toBe(true);
      const outcome = await restoreSnapshot(hob.runtime, record, snap.dir, snap.manifest);
      expect(outcome.skipped.some((item) => item.item === "knowledge" && item.reason.includes("截断"))).toBe(true);
    } finally { /* afterEach */ }
  });

  it("保留策略：每包最多 3 份、按最旧清理；全机 200 MiB 上限按最旧跨包清理", async () => {
    const hob = makeHob();
    closers.push(() => { clearImportStaging(); hob.close(); });
    try {
      const assistantId = await install(hob, pack());
      const record = readInstalls(hob.home).installs[0]!;
      // 连拍 5 张（时间错开），全部登记进账本
      const base = Date.parse("2026-12-14T10:00:00.000Z");
      for (let index = 0; index < 5; index += 1) {
        const snap = await createSnapshot(hob.runtime, record, { reason: "manual", version: `1.0.${index}`, at: new Date(base + index * 1000) });
        record.snapshots.push(snap.record);
      }
      mutateInstalls(hob.home, (file) => {
        const target = file.installs.find((item) => item.communityId === "weekly")!;
        target.snapshots = record.snapshots.map((snap) => ({ ...snap }));
      });
      const result = pruneCommunitySnapshots(hob.home);
      expect(result.removed).toBe(2);
      const kept = readInstalls(hob.home).installs[0]!.snapshots;
      expect(kept).toHaveLength(3);
      expect(kept.map((snap) => snap.version).sort()).toEqual(["1.0.2", "1.0.3", "1.0.4"]);
      // 被删的目录也清掉了
      for (const removed of record.snapshots.filter((snap) => !kept.some((item) => item.id === snap.id))) {
        expect(existsSync(join(hob.home, ...removed.dir.split("/")))).toBe(false);
      }

      // 每包体积上限：只剩最新一张（20 MiB 改成 1 字节）
      writeFileSync(join(hob.home, "system", "community.json"), JSON.stringify({ snapshotMaxBytes: 1, snapshotKeep: 10 }));
      pruneCommunitySnapshots(hob.home);
      expect(readInstalls(hob.home).installs[0]!.snapshots).toHaveLength(1);

      // 全机上限：两条安装各一张，总上限设为 1 字节 → 最旧的被清掉
      const now = Date.parse("2026-12-14T11:00:00.000Z");
      const second = { ...readInstalls(hob.home).installs[0]!, communityId: "other", name: "另一个包", snapshots: [] as typeof record.snapshots };
      const snapA = await createSnapshot(hob.runtime, readInstalls(hob.home).installs[0]!, { reason: "manual", version: "1.0.0", at: new Date(now) });
      const snapB = await createSnapshot(hob.runtime, second, { reason: "manual", version: "1.0.0", at: new Date(now + 1000) });
      mutateInstalls(hob.home, (file) => {
        const first = file.installs.find((item) => item.communityId === "weekly")!;
        first.snapshots = [{ ...snapA.record, bytes: 100 }];
        file.installs.push({ ...second, snapshots: [{ ...snapB.record, bytes: 100 }] });
      });
      writeFileSync(join(hob.home, "system", "community.json"), JSON.stringify({ snapshotTotalMax: 100, snapshotKeep: 10 }));
      pruneCommunitySnapshots(hob.home);
      const all = readInstalls(hob.home).installs.flatMap((item) => item.snapshots);
      expect(all).toHaveLength(1);
      expect(all[0]!.id).toBe(snapB.record.id);
    } finally { /* afterEach */ }
  });
});
