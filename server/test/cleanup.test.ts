// 数据目录清理：策略收敛、挑选规则、dry-run 不删、真删只碰 cache/ 和 jobs/。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_CLEANUP_POLICY,
  isActiveJobStatus,
  normalizeCleanupPolicy,
  selectJobsToDelete,
  selectStaleCacheEntries,
} from "../../shared/cleanup.ts";
import { readCleanupState, runCleanup, scanCleanup, writeCleanupPolicy } from "../src/cleanup.ts";

const DAY = 86_400_000;
const homes: string[] = [];

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "hob-cleanup-"));
  homes.push(home);
  mkdirSync(join(home, "system"), { recursive: true });
  mkdirSync(join(home, "cache"), { recursive: true });
  mkdirSync(join(home, "assistants"), { recursive: true });
  mkdirSync(join(home, "knowledge"), { recursive: true });
  mkdirSync(join(home, "archive"), { recursive: true });
  return home;
}

function job(home: string, assistant: string, name: string, options: { status?: string; bytes?: number; ageDays?: number } = {}) {
  const dir = join(home, "assistants", assistant, "jobs", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "job.json"), JSON.stringify({ status: options.status ?? "done" }));
  writeFileSync(join(dir, "work.log"), "x".repeat(options.bytes ?? 16));
  const at = new Date(Date.now() - (options.ageDays ?? 0) * DAY);
  for (const file of ["job.json", "work.log"]) {
    // 用 utimes 把目录里文件的时间往前拨
    const { utimesSync } = require("node:fs") as typeof import("node:fs");
    utimesSync(join(dir, file), at, at);
  }
  return dir;
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe("策略收敛", () => {
  it("缺字段用默认值，越界夹到范围内", () => {
    expect(normalizeCleanupPolicy(undefined)).toEqual(DEFAULT_CLEANUP_POLICY);
    const policy = normalizeCleanupPolicy({ enabled: false, cacheMaxAgeDays: -5, jobsKeepPerAssistant: 1e9, jobsMaxMiBPerAssistant: "x" });
    expect(policy.enabled).toBe(false);
    expect(policy.cacheMaxAgeDays).toBe(0);
    expect(policy.jobsKeepPerAssistant).toBe(10_000);
    expect(policy.jobsMaxMiBPerAssistant).toBe(DEFAULT_CLEANUP_POLICY.jobsMaxMiBPerAssistant);
  });

  it("配置坏掉时退回默认值，不抛错", () => {
    const home = makeHome();
    writeFileSync(join(home, "system", "cleanup.json"), "{ 不是 json");
    expect(readCleanupState(home).policy).toEqual(DEFAULT_CLEANUP_POLICY);
  });

  it("写进去再读回来一致", () => {
    const home = makeHome();
    writeCleanupPolicy(home, { enabled: false, cacheMaxAgeDays: 7, jobsKeepPerAssistant: 3, jobsMaxMiBPerAssistant: 10 });
    expect(JSON.parse(readFileSync(join(home, "system", "cleanup.json"), "utf8")).policy).toEqual({
      enabled: false,
      cacheMaxAgeDays: 7,
      jobsKeepPerAssistant: 3,
      jobsMaxMiBPerAssistant: 10,
    });
  });
});

describe("cache 过期", () => {
  it("只挑超过 N 天没动过的", () => {
    const now = Date.now();
    const targets = selectStaleCacheEntries(
      [
        { path: "github/old", mtimeMs: now - 40 * DAY, bytes: 100 },
        { path: "github/new", mtimeMs: now - 1 * DAY, bytes: 200 },
        { path: "thumbs", mtimeMs: now - 31 * DAY, bytes: 300 },
      ],
      { ...DEFAULT_CLEANUP_POLICY, cacheMaxAgeDays: 30 },
      now,
    );
    expect(targets.map((target) => target.path)).toEqual(["cache/github/old", "cache/thumbs"]);
    expect(targets.reduce((sum, target) => sum + target.bytes, 0)).toBe(400);
  });
});

describe("任务目录", () => {
  it("超过保留数量的旧任务才删，还在跑的不动", () => {
    const jobs = [
      { name: "t-new", mtimeMs: 5000, bytes: 1, status: "done" },
      { name: "t-mid", mtimeMs: 4000, bytes: 1, status: "stuck" },
      { name: "t-old", mtimeMs: 3000, bytes: 1, status: "done" },
      { name: "t-run", mtimeMs: 1000, bytes: 1, status: "running" },
    ];
    const targets = selectJobsToDelete(jobs, { ...DEFAULT_CLEANUP_POLICY, jobsKeepPerAssistant: 1 }, "dev");
    expect(targets.map((target) => target.path)).toEqual(["assistants/dev/jobs/t-old", "assistants/dev/jobs/t-mid"]);
    expect(isActiveJobStatus("waiting")).toBe(true);
    expect(isActiveJobStatus("done")).toBe(false);
  });

  it("按体积上限从旧往新删", () => {
    const jobs = [
      { name: "t-a", mtimeMs: 4000, bytes: 3 * 1024 * 1024, status: "done" },
      { name: "t-b", mtimeMs: 3000, bytes: 3 * 1024 * 1024, status: "done" },
      { name: "t-c", mtimeMs: 2000, bytes: 3 * 1024 * 1024, status: "done" },
    ];
    const targets = selectJobsToDelete(jobs, { ...DEFAULT_CLEANUP_POLICY, jobsKeepPerAssistant: 10, jobsMaxMiBPerAssistant: 4 }, "dev");
    expect(targets.map((target) => target.path)).toEqual(["assistants/dev/jobs/t-c", "assistants/dev/jobs/t-b"]);
  });
});

describe("dry-run 与真删", () => {
  it("dry-run 只报告，一个文件都不删", () => {
    const home = makeHome();
    const old = join(home, "cache", "github", "owner");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "index.json"), "x".repeat(1024));
    const past = new Date(Date.now() - 60 * DAY);
    require("node:fs").utimesSync(join(old, "index.json"), past, past);
    job(home, "dev", "t-1");
    const report = runCleanup(home, { ...DEFAULT_CLEANUP_POLICY, jobsKeepPerAssistant: 0 }, { dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(report.targets.length).toBe(2);
    expect(report.freedBytes).toBeGreaterThan(1024);
    expect(existsSync(old)).toBe(true);
    expect(existsSync(join(home, "assistants", "dev", "jobs", "t-1"))).toBe(true);
  });

  it("真删只删命中的 cache 条目和旧任务，knowledge/ archive/ system/ 不碰", () => {
    const home = makeHome();
    const stale = join(home, "cache", "github", "owner");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "a.json"), "x");
    const past = new Date(Date.now() - 60 * DAY);
    require("node:fs").utimesSync(join(stale, "a.json"), past, past);
    const fresh = join(home, "cache", "thumbs");
    mkdirSync(fresh, { recursive: true });
    writeFileSync(join(fresh, "b.webp"), "y");
    writeFileSync(join(home, "knowledge", "note.md"), "keep");
    writeFileSync(join(home, "archive", "old.json"), "keep");
    writeFileSync(join(home, "system", "config.json"), "keep");
    mkdirSync(join(home, "assistants", "dev"), { recursive: true });
    writeFileSync(join(home, "assistants", "dev", "profile.json"), "keep");
    job(home, "dev", "t-old", { ageDays: 3 });
    job(home, "dev", "t-new", { ageDays: 1 });

    const report = runCleanup(home, { ...DEFAULT_CLEANUP_POLICY, cacheMaxAgeDays: 30, jobsKeepPerAssistant: 1 }, { dryRun: false });
    expect(report.dryRun).toBe(false);
    expect(report.errors).toEqual([]);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(join(home, "assistants", "dev", "jobs", "t-old"))).toBe(false);
    expect(existsSync(join(home, "assistants", "dev", "jobs", "t-new"))).toBe(true);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(join(home, "knowledge", "note.md"))).toBe(true);
    expect(existsSync(join(home, "archive", "old.json"))).toBe(true);
    expect(existsSync(join(home, "system", "config.json"))).toBe(true);
    expect(existsSync(join(home, "assistants", "dev", "profile.json"))).toBe(true);
  });

  it("scanCleanup 不写文件", () => {
    const home = makeHome();
    job(home, "dev", "t-1");
    const report = scanCleanup(home, { ...DEFAULT_CLEANUP_POLICY, jobsKeepPerAssistant: 0 });
    expect(report.dryRun).toBe(true);
    expect(existsSync(join(home, "assistants", "dev", "jobs", "t-1"))).toBe(true);
  });
});
