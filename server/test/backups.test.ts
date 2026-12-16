import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http.ts";
import {
  cleanupRestoreLeftovers,
  clearPendingRestore,
  createBackup,
  isExcludedBackupPath,
  isRestoreLocked,
  listBackups,
  recoverInterruptedRestore,
  restoreStatePath,
} from "../src/backups.ts";
import { makeHob, type TestHob } from "./helpers.ts";

const hobbits: TestHob[] = [];
afterEach(() => { for (const hob of hobbits.splice(0)) hob.close(); });

const MARK = { "X-Hob-Backup-Request": "1" };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type App = ReturnType<typeof createApp>;
type Json = (path: string, method: string, body?: unknown, mark?: boolean) => Promise<Response>;
interface Context { hob: TestHob; app: App; cookie: string; json: Json; get: (path: string) => Promise<Response> }

async function setup(options: { restartMode?: boolean; restart?: () => void } = {}): Promise<Context> {
  const hob = makeHob({}, { memory: "off" });
  hobbits.push(hob);
  // 测试里显式关闭自动重启检测（跑测试的环境可能带着 INVOCATION_ID 等变量）
  const app = createApp(hob.runtime, { home: hob.home, restartMode: options.restartMode ?? false, ...(options.restart ? { restart: options.restart } : {}) });
  const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const json: Json = (path, method, body, mark = true) => app.request(path, {
    method,
    headers: { cookie, "content-type": "application/json", ...(mark ? MARK : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const get = (path: string) => app.request(path, { headers: { cookie } });
  return { hob, app, cookie, json, get };
}

function put(home: string, path: string, value: string): void {
  const target = join(home, path);
  mkdirSync(target.slice(0, target.lastIndexOf("/")), { recursive: true });
  writeFileSync(target, value);
}

function backupIdOf(body: unknown): string {
  return (body as { backup: { id: string } }).backup.id;
}

describe("每日备份与恢复接口", () => {
  it("需要登录；写操作需要自定义请求头与同源；健康检查公开", async () => {
    const ctx = await setup();
    expect((await ctx.app.request("/api/backups")).status).toBe(401);
    expect((await ctx.app.request("/api/health")).status).toBe(200);
    expect((await ctx.json("/api/backups", "POST", {}, false)).status).toBe(403);
    const crossSite = await ctx.app.request("/api/backups", {
      method: "POST",
      headers: { cookie: ctx.cookie, "content-type": "application/json", ...MARK, origin: "https://attacker.invalid", host: "hob.invalid" },
      body: "{}",
    });
    expect(crossSite.status).toBe(403);
    expect((await crossSite.json() as { code: string }).code).toBe("BACKUP_FORBIDDEN");
    const fetchSite = await ctx.app.request("/api/backups", {
      method: "POST",
      headers: { cookie: ctx.cookie, "content-type": "application/json", ...MARK, "sec-fetch-site": "cross-site" },
      body: "{}",
    });
    expect(fetchSite.status).toBe(403);
    const listed = await ctx.get("/api/backups");
    expect(listed.headers.get("cache-control")).toBe("no-store");
  });

  it("列出备份没有副作用：backups 目录不存在时返回空列表，不创建目录", async () => {
    const ctx = await setup();
    expect(existsSync(join(ctx.hob.home, "backups"))).toBe(false);
    const listed = await ctx.get("/api/backups");
    expect(listed.status).toBe(200);
    const body = await listed.json() as { backups: unknown[]; settings: { retentionCount: number; dailyTime: string; timezone: string } };
    expect(body.backups).toEqual([]);
    expect(body.settings).toEqual({ retentionCount: 7, dailyTime: "03:30", timezone: "Asia/Shanghai" });
    expect(existsSync(join(ctx.hob.home, "backups"))).toBe(false);
  });

  it("排除规则只排除助手和任务的临时工作目录，保留任务元数据", () => {
    expect(isExcludedBackupPath("assistants/hob/work")).toBe(true);
    expect(isExcludedBackupPath("assistants/hob/work/notes.md")).toBe(true);
    expect(isExcludedBackupPath("assistants/a-7esi/jobs/t-1/work")).toBe(true);
    expect(isExcludedBackupPath("assistants/a-7esi/jobs/t-1/work/deep/file.bin")).toBe(true);
    expect(isExcludedBackupPath("assistants/hob/jobs/t-1/report.md")).toBe(false);
    expect(isExcludedBackupPath("assistants/hob/jobs/t-1/job.json")).toBe(false);
    expect(isExcludedBackupPath("assistants/hob/jobs/t-1/steps/01.json")).toBe(false);
    expect(isExcludedBackupPath("assistants/hob/jobs/t-1/worker.jsonl")).toBe(false);
    expect(isExcludedBackupPath("assistants/hob/notes.md")).toBe(false);
    expect(isExcludedBackupPath("assistants/hob/workspace/file.md")).toBe(false);
    expect(isExcludedBackupPath("assistants/hob/files/work")).toBe(false);
    expect(isExcludedBackupPath("groups/g-home/work")).toBe(false);
  });

  it("创建本地备份：排除临时工作目录、cache、logs、client、worktrees 和临时文件，保留任务元数据", async () => {
    const ctx = await setup();
    put(ctx.hob.home, "assistants/hob/notes.md", "important notes");
    ctx.hob.runtime.store.saveJob({ id: "t-1", assistantId: "hob", title: "任务", instruction: "", status: "done", createdAt: new Date().toISOString(), stats: { reads: 0, commands: 0, edits: 0 }, activity: [] });
    put(ctx.hob.home, "assistants/hob/jobs/t-1/report.md", "report");
    put(ctx.hob.home, "assistants/hob/jobs/t-1/steps/01.json", "{}");
    put(ctx.hob.home, "assistants/hob/jobs/t-1/worker.jsonl", "{}\n");
    put(ctx.hob.home, "groups/g-home/chat.md", "group data");
    put(ctx.hob.home, "knowledge/text/k.md", "knowledge data");
    put(ctx.hob.home, "system/settings.json", "{}");
    put(ctx.hob.home, "assistants/hob/work/notes.md", "rebuildable work data");
    put(ctx.hob.home, "assistants/hob/work/scratch.tmp", "tmp");
    put(ctx.hob.home, "assistants/hob/jobs/t-1/work/huge.bin", "rebuildable job work");
    put(ctx.hob.home, "assistants/a-7esi/work/big.bin", "rebuildable assistant work");
    put(ctx.hob.home, "cache/rebuildable.bin", "cache");
    put(ctx.hob.home, "logs/hob.log", "log");
    put(ctx.hob.home, "client/hob-client.apk", "client");
    put(ctx.hob.home, "worktrees/t-1/checkout/code.ts", "code");

    const created = await ctx.json("/api/backups", "POST", {});
    expect(created.status).toBe(201);
    const body = await created.json() as { backup: { id: string; fileCount: number; sizeBytes: number; kind: string } };
    expect(body.backup).toMatchObject({ kind: "manual", state: "ready" });
    expect(body.backup.fileCount).toBeGreaterThan(0);
    expect(body.backup.sizeBytes).toBeGreaterThan(0);
    const listed = await ctx.get("/api/backups");
    expect(listed.status).toBe(200);
    const list = await listed.json() as { backups: { id: string }[]; settings: { retentionCount: number; dailyTime: string; timezone: string } };
    expect(list.backups.map((item) => item.id)).toContain(body.backup.id);
    expect(list.settings).toEqual({ retentionCount: 7, dailyTime: "03:30", timezone: "Asia/Shanghai" });
    const backupRoot = join(ctx.hob.home, "backups", body.backup.id);
    expect(existsSync(join(backupRoot, "data", "assistants", "hob", "notes.md"))).toBe(true);
    expect(existsSync(join(backupRoot, "data", "assistants", "hob", "jobs", "t-1", "job.json"))).toBe(true);
    expect(existsSync(join(backupRoot, "data", "assistants", "hob", "jobs", "t-1", "report.md"))).toBe(true);
    expect(existsSync(join(backupRoot, "data", "assistants", "hob", "jobs", "t-1", "steps", "01.json"))).toBe(true);
    expect(existsSync(join(backupRoot, "data", "assistants", "hob", "jobs", "t-1", "worker.jsonl"))).toBe(true);
    expect(existsSync(join(backupRoot, "data", "groups", "g-home", "chat.md"))).toBe(true);
    expect(existsSync(join(backupRoot, "data", "knowledge", "text", "k.md"))).toBe(true);
    expect(existsSync(join(backupRoot, "data", "system", "settings.json"))).toBe(true);
    expect(existsSync(join(backupRoot, "data", "assistants", "hob", "work"))).toBe(false);
    expect(existsSync(join(backupRoot, "data", "assistants", "hob", "jobs", "t-1", "work"))).toBe(false);
    expect(existsSync(join(backupRoot, "data", "assistants", "a-7esi", "work"))).toBe(false);
    expect(existsSync(join(backupRoot, "data", "cache"))).toBe(false);
    expect(existsSync(join(backupRoot, "data", "logs"))).toBe(false);
    expect(existsSync(join(backupRoot, "data", "client"))).toBe(false);
    expect(existsSync(join(backupRoot, "data", "worktrees"))).toBe(false);
    // 备份不会把 backups 目录自己再打进去
    expect(existsSync(join(backupRoot, "data", "backups"))).toBe(false);
    const manifest = JSON.parse(readFileSync(join(backupRoot, "manifest.json"), "utf8")) as { skippedSymlinks: number; excluded: string[] };
    expect(manifest.skippedSymlinks).toBe(0);
    expect(manifest.excluded).toEqual(["assistants/*/work", "assistants/*/jobs/*/work"]);
  });

  it("保留份数限制只裁掉本功能生成的最旧备份；设置支持保留份数和时间", async () => {
    const ctx = await setup();
    mkdirSync(join(ctx.hob.home, "backups"), { recursive: true });
    put(ctx.hob.home, "backups/user-kept.txt", "not ours");
    mkdirSync(join(ctx.hob.home, "backups", "hob-backup-20200101T000000Z-deadbeef"), { recursive: true });
    const settings = await ctx.json("/api/backups/settings", "PUT", { retentionCount: 2, dailyTime: "04:15" });
    expect(settings.status).toBe(200);
    expect(await settings.json()).toMatchObject({ settings: { retentionCount: 2, dailyTime: "04:15" } });
    for (let index = 0; index < 3; index += 1) {
      const response = await ctx.json("/api/backups", "POST", {});
      expect(response.status).toBe(201);
      await sleep(3);
    }
    const listed = await ctx.get("/api/backups");
    expect((await listed.json() as { backups: unknown[] }).backups).toHaveLength(2);
    expect(readFileSync(join(ctx.hob.home, "backups/user-kept.txt"), "utf8")).toBe("not ours");
    expect(existsSync(join(ctx.hob.home, "backups", "hob-backup-20200101T000000Z-deadbeef"))).toBe(true);
    expect((await ctx.json("/api/backups/settings", "PUT", { retentionCount: 0 })).status).toBe(400);
    expect((await ctx.json("/api/backups/settings", "PUT", { retentionCount: 366 })).status).toBe(400);
    expect((await ctx.json("/api/backups/settings", "PUT", { retentionCount: 1.5 })).status).toBe(400);
    expect((await ctx.json("/api/backups/settings", "PUT", { retentionCount: 3, dailyTime: "25:00" })).status).toBe(400);
  });

  it("安全备份最多留 1 份（最近一份），总份数不超过保留份数 + 1", async () => {
    const ctx = await setup();
    put(ctx.hob.home, "assistants/hob/notes.md", "data");
    expect((await ctx.json("/api/backups/settings", "PUT", { retentionCount: 2 })).status).toBe(200);
    for (let index = 0; index < 3; index += 1) {
      await createBackup(ctx.hob.home, "safety");
      await sleep(3);
    }
    let safety = (await listBackups(ctx.hob.home)).backups.filter((item) => item.kind === "safety");
    expect(safety).toHaveLength(1);
    for (let index = 0; index < 3; index += 1) {
      await createBackup(ctx.hob.home, "manual");
      await sleep(3);
    }
    await createBackup(ctx.hob.home, "safety");
    const all = (await listBackups(ctx.hob.home)).backups;
    expect(all.filter((item) => item.kind === "safety")).toHaveLength(1);
    expect(all.filter((item) => item.kind !== "safety")).toHaveLength(2);
    expect(all.length).toBeLessThanOrEqual(3);
  });

  it("恢复必须显式确认；确认后先留安全备份，再还原所选快照", async () => {
    const ctx = await setup();
    put(ctx.hob.home, "assistants/hob/jobs/t-1/report.md", "before backup");
    const created = await ctx.json("/api/backups", "POST", {});
    const id = backupIdOf(await created.json());
    put(ctx.hob.home, "assistants/hob/jobs/t-1/report.md", "changed after backup");
    put(ctx.hob.home, "assistants/hob/added-later.md", "should disappear");

    expect((await ctx.json(`/api/backups/${encodeURIComponent(id)}/restore`, "POST", {})).status).toBe(400);
    const restored = await ctx.json(`/api/backups/${encodeURIComponent(id)}/restore`, "POST", { confirm: "restore" });
    expect(restored.status).toBe(200);
    const result = await restored.json() as { ok: boolean; restartScheduled: boolean; pendingRestart: boolean; safetyBackup: { id: string; kind: string } };
    expect(result).toMatchObject({ ok: true, restartScheduled: false, pendingRestart: true });
    expect(result.safetyBackup.kind).toBe("safety");
    expect(readFileSync(join(ctx.hob.home, "assistants/hob/jobs/t-1/report.md"), "utf8")).toBe("before backup");
    expect(existsSync(join(ctx.hob.home, "assistants/hob/added-later.md"))).toBe(false);
    // 覆盖前当前状态留在了安全备份里
    expect(readFileSync(join(ctx.hob.home, "backups", result.safetyBackup.id, "data", "assistants/hob/jobs/t-1/report.md"), "utf8")).toBe("changed after backup");
    expect(existsSync(join(ctx.hob.home, "backups", result.safetyBackup.id, "data", "assistants/hob/added-later.md"))).toBe(true);
  });

  it("恢复完成后进入待重启：拒绝写入并暴露 restoreState，清掉标记后恢复写入", async () => {
    const ctx = await setup();
    put(ctx.hob.home, "assistants/hob/notes.md", "v1");
    const id = backupIdOf(await (await ctx.json("/api/backups", "POST", {})).json());
    put(ctx.hob.home, "assistants/hob/notes.md", "v2");
    const restored = await ctx.json(`/api/backups/${encodeURIComponent(id)}/restore`, "POST", { confirm: "restore" });
    expect(restored.status).toBe(200);

    const listed = await ctx.get("/api/backups");
    expect((await listed.json() as { restoreState: { state: string; backupId: string } }).restoreState).toMatchObject({ state: "pending-restart", backupId: id });
    const blockedRule = await ctx.json("/api/rules", "PUT", { rules: [] });
    expect(blockedRule.status).toBe(503);
    expect((await blockedRule.json() as { code: string }).code).toBe("BACKUP_PENDING_RESTART");
    expect((await ctx.json("/api/backups", "POST", {})).status).toBe(503);
    expect((await ctx.json("/api/backups/settings", "PUT", { retentionCount: 3 })).status).toBe(503);
    expect((await ctx.get("/api/me")).status).toBe(200);

    await clearPendingRestore(ctx.hob.home); // 模拟重启完成
    expect(isRestoreLocked(ctx.hob.home)).toBe(false);
    expect((await ctx.json("/api/rules", "PUT", { rules: [] })).status).toBe(200);
    expect((await (await ctx.get("/api/backups")).json() as { restoreState?: unknown }).restoreState).toBeUndefined();
  });

  it("能自动重启时返回 restartScheduled 并延迟调用重启回调", async () => {
    let restarts = 0;
    const ctx = await setup({ restartMode: true, restart: () => { restarts += 1; } });
    put(ctx.hob.home, "assistants/hob/notes.md", "v1");
    const id = backupIdOf(await (await ctx.json("/api/backups", "POST", {})).json());
    const restored = await ctx.json(`/api/backups/${encodeURIComponent(id)}/restore`, "POST", { confirm: "restore" });
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ restartScheduled: true, pendingRestart: false });
    expect(restarts).toBe(0);
    await sleep(1200);
    expect(restarts).toBe(1);
  });

  it("拒绝保留值非法、穿越 ID、非本功能备份目录、符号链接和被篡改的备份", async () => {
    const ctx = await setup();
    const badCount = await ctx.json("/api/backups/settings", "PUT", { retentionCount: 0 });
    expect(badCount.status).toBe(400);
    const traversal = await ctx.json("/api/backups/%2e%2e%2foutside/restore", "POST", { confirm: "restore" });
    expect(traversal.status).toBe(400);
    expect((await traversal.json() as { code: string }).code).toBe("BACKUP_BAD_ID");
    const notBackup = await ctx.json("/api/backups/not-a-backup/restore", "POST", { confirm: "restore" });
    expect(notBackup.status).toBe(404);
    const missing = await ctx.json("/api/backups/hob-backup-20200101T000000Z-00000000/restore", "POST", { confirm: "restore" });
    expect(missing.status).toBe(404);

    put(ctx.hob.home, "assistants/hob/notes.md", "v1");
    const id = backupIdOf(await (await ctx.json("/api/backups", "POST", {})).json());

    // 备份目录被换成符号链接
    const linkedId = "hob-backup-20200101T000000Z-aaaaaaaa";
    symlinkSync(join(ctx.hob.home, "backups", id), join(ctx.hob.home, "backups", linkedId));
    const linkedRestore = await ctx.json(`/api/backups/${linkedId}/restore`, "POST", { confirm: "restore" });
    expect(linkedRestore.status).toBe(400);
    expect((await linkedRestore.json() as { code: string }).code).toBe("BACKUP_SYMLINK");
    expect((await listBackups(ctx.hob.home)).backups.map((item) => item.id)).not.toContain(linkedId);

    // 备份数据里被塞了符号链接：恢复校验仍然拒绝
    const dataDir = join(ctx.hob.home, "backups", id, "data");
    symlinkSync(join(ctx.hob.home, "assistants"), join(dataDir, "evil-link"));
    const evilRestore = await ctx.json(`/api/backups/${id}/restore`, "POST", { confirm: "restore" });
    expect(evilRestore.status).toBe(400);
    expect((await evilRestore.json() as { code: string }).code).toBe("BACKUP_CORRUPT");

    // 备份内容被改
    const id2 = backupIdOf(await (await ctx.json("/api/backups", "POST", {})).json());
    writeFileSync(join(ctx.hob.home, "backups", id2, "data", "assistants", "hob", "notes.md"), "tampered");
    const tampered = await ctx.json(`/api/backups/${id2}/restore`, "POST", { confirm: "restore" });
    expect(tampered.status).toBe(400);
    expect((await tampered.json() as { code: string }).code).toBe("BACKUP_CORRUPT");
    expect(isRestoreLocked(ctx.hob.home)).toBe(false);

    // 待备份数据里有符号链接：跳过并记数，不让整次备份失败
    mkdirSync(join(ctx.hob.home, "cache"), { recursive: true });
    symlinkSync(join(ctx.hob.home, "cache"), join(ctx.hob.home, "assistants", "evil-link"));
    const symlinkBackup = await ctx.json("/api/backups", "POST", {});
    expect(symlinkBackup.status).toBe(201);
    const symlinkId = backupIdOf(await symlinkBackup.json());
    expect(existsSync(join(ctx.hob.home, "backups", symlinkId, "data", "assistants", "evil-link"))).toBe(false);
    const symlinkManifest = JSON.parse(readFileSync(join(ctx.hob.home, "backups", symlinkId, "manifest.json"), "utf8")) as { skippedSymlinks: number };
    expect(symlinkManifest.skippedSymlinks).toBe(1);
  });

  it("有任务在运行时不能备份也不能恢复", async () => {
    const ctx = await setup();
    put(ctx.hob.home, "assistants/hob/notes.md", "v1");
    const id = backupIdOf(await (await ctx.json("/api/backups", "POST", {})).json());
    ctx.hob.runtime.store.saveJob({ id: "t-running", assistantId: "hob", title: "任务", instruction: "", status: "running", createdAt: new Date().toISOString(), stats: { reads: 0, commands: 0, edits: 0 }, activity: [] });
    const backup = await ctx.json("/api/backups", "POST", {});
    expect(backup.status).toBe(409);
    expect((await backup.json() as { code: string }).code).toBe("BACKUP_RUNTIME_BUSY");
    const restore = await ctx.json(`/api/backups/${id}/restore`, "POST", { confirm: "restore" });
    expect(restore.status).toBe(409);
    expect((await restore.json() as { code: string }).code).toBe("BACKUP_RUNTIME_BUSY");
  });

  it("启动时把中断在 restoring 状态的恢复回滚到安全备份，并清掉遗留暂存目录", async () => {
    const ctx = await setup();
    put(ctx.hob.home, "assistants/hob/notes.md", "before");
    const safety = await createBackup(ctx.hob.home, "safety");
    put(ctx.hob.home, "assistants/hob/notes.md", "half-restored");
    writeFileSync(restoreStatePath(ctx.hob.home), JSON.stringify({ state: "restoring", updatedAt: new Date().toISOString(), backupId: safety.id }));
    expect(isRestoreLocked(ctx.hob.home)).toBe(true);
    await recoverInterruptedRestore(ctx.hob.home);
    expect(readFileSync(join(ctx.hob.home, "assistants/hob/notes.md"), "utf8")).toBe("before");
    expect(existsSync(restoreStatePath(ctx.hob.home))).toBe(false);
    expect(isRestoreLocked(ctx.hob.home)).toBe(false);

    mkdirSync(join(ctx.hob.home, ".hob-backup-restore-stage-x"), { recursive: true });
    mkdirSync(join(ctx.hob.home, "backups", ".hob-backup-rollback-y"), { recursive: true });
    mkdirSync(join(ctx.hob.home, "backups", "keep-me"), { recursive: true });
    await cleanupRestoreLeftovers(ctx.hob.home);
    expect(existsSync(join(ctx.hob.home, ".hob-backup-restore-stage-x"))).toBe(false);
    expect(existsSync(join(ctx.hob.home, "backups", ".hob-backup-rollback-y"))).toBe(false);
    expect(lstatSync(join(ctx.hob.home, "backups", "keep-me")).isDirectory()).toBe(true);
  });
});
