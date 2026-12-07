import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueCookie } from "../src/auth.ts";
import { createApp } from "../src/http.ts";
import { revertBackupPath } from "../src/job-revert.ts";
import { ScriptToolCredentials } from "../src/script-tools.ts";
import { createJobWorktree } from "../src/worktree.ts";
import { makeHob, type TestHob } from "./helpers.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

const JOB = "t-revert";
const GUARD = { "x-hob-job-request": "1" };

describe("revert a job's changes", () => {
  let dir: string, repo: string, hob: TestHob, app: ReturnType<typeof createApp>, headers: Record<string, string>, base: string;

  function post(body: unknown, extra: Record<string, string> = GUARD) {
    return app.request(`/api/jobs/${JOB}/revert`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", ...extra },
      body: JSON.stringify(body),
    });
  }

  function preview() {
    return app.request(`/api/jobs/${JOB}/revert/preview`, { headers });
  }

  /** 主仓库的完整状态：HEAD + porcelain（含未跟踪、含忽略）。撤销前后必须一模一样。 */
  function repoState(): string {
    return [
      git(repo, "rev-parse", "HEAD"),
      git(repo, "status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching"),
      git(repo, "for-each-ref", "--format=%(refname) %(objectname)"),
    ].join("\n");
  }

  beforeEach(async () => {
    vi.spyOn(ScriptToolCredentials.prototype, "start").mockResolvedValue(undefined);
    dir = realpathSync(mkdtempSync(join(tmpdir(), "hob-revert-")));
    repo = join(dir, "source repo");
    mkdirSync(repo);
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.email", "worker@example.test");
    git(repo, "config", "user.name", "Test Worker");
    git(repo, "config", "commit.gpgSign", "false");
    writeFileSync(join(repo, "tracked.txt"), "a\nb\nc\n");
    writeFileSync(join(repo, "gone.txt"), "bye\n");
    writeFileSync(join(repo, "keep.txt"), "keep\n");
    mkdirSync(join(repo, "bin"));
    writeFileSync(join(repo, "bin", "blob.dat"), Buffer.from([0, 1, 2, 3]));
    git(repo, "add", ".");
    git(repo, "commit", "-m", "base");
    base = git(repo, "rev-parse", "HEAD");

    hob = makeHob({}, { memory: "off" });
    app = createApp(hob.runtime, { home: hob.home });
    headers = { cookie: "hob=" + issueCookie(hob.runtime.config) };
    const tree = await createJobWorktree(repo, JOB, join(dir, "checkout"));
    // 典型改动：改一个、删一个、新增文本 + 新增二进制 + 新建目录里的文件
    writeFileSync(join(tree.path, "tracked.txt"), "a\nB\nc\n");
    unlinkSync(join(tree.path, "gone.txt"));
    writeFileSync(join(tree.path, "untracked.txt"), "new file\nline2\n");
    unlinkSync(join(tree.path, "bin", "blob.dat"));
    writeFileSync(join(tree.path, "bin", "blob2.dat"), Buffer.from([0, 255, 254]));
    mkdirSync(join(tree.path, "fresh"));
    writeFileSync(join(tree.path, "fresh", "deep.txt"), "deep\n");
    hob.runtime.store.saveJob({
      id: JOB, assistantId: "hob", title: "改代码", instruction: "改代码", status: "done", cwd: tree.path,
      createdAt: new Date().toISOString(), activity: [], stats: { reads: 0, commands: 0, edits: 0 }, worktree: tree,
    });
  });

  afterEach(() => { vi.restoreAllMocks(); hob?.close(); rmSync(dir, { recursive: true, force: true }); });

  it("previews what would be reverted without touching anything", async () => {
    const before = repoState();
    const worktreeBefore = git(join(dir, "checkout"), "status", "--porcelain", "--untracked-files=all");
    const response = await preview();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json() as { jobId: string; base: string; files: { path: string; status: string }[]; removedFiles: number; patchBytes: number; running: boolean };
    expect(body.jobId).toBe(JOB);
    expect(body.base).toBe(base.slice(0, 7));
    expect(body.files.map((file) => [file.path, file.status])).toEqual([
      ["bin/blob.dat", "D"],
      ["bin/blob2.dat", "A"],
      ["fresh/deep.txt", "A"],
      ["gone.txt", "D"],
      ["tracked.txt", "M"],
      ["untracked.txt", "A"],
    ]);
    // 任务新建的 3 个（含新目录里的）
    expect(body.removedFiles).toBe(3);
    expect(body.patchBytes).toBeGreaterThan(0);
    expect(body.running).toBe(false);
    // 预览是只读的
    expect(git(join(dir, "checkout"), "status", "--porcelain", "--untracked-files=all")).toBe(worktreeBefore);
    expect(repoState()).toBe(before);
  });

  it("reverts modified files, deletes new ones and keeps a patch that applies cleanly", async () => {
    const repoBefore = repoState();
    const events: { type: string; job?: { id: string } }[] = [];
    hob.runtime.bus.subscribe((event) => events.push(event as never));

    const response = await post({ confirm: "revert" });
    expect(response.status).toBe(200);
    const body = await response.json() as { ok: boolean; restored: { files: number; removedFiles: number }; backupPath: string };
    expect(body.ok).toBe(true);
    expect(body.restored).toEqual({ files: 6, removedFiles: 3 });
    expect(body.backupPath.startsWith(join(hob.home, "assistants", "hob", "jobs", JOB, "work"))).toBe(true);
    expect(body.backupPath).toMatch(/revert-backup-\d{8}-\d{6}\.patch$/);

    // 工作树回到基线：改动全没了，新文件（含新目录）都删了，删掉的文件回来了
    const checkout = join(dir, "checkout");
    expect(git(checkout, "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(readFileSync(join(checkout, "tracked.txt"), "utf8")).toBe("a\nb\nc\n");
    expect(readFileSync(join(checkout, "gone.txt"), "utf8")).toBe("bye\n");
    for (const path of ["untracked.txt", "fresh", "bin/blob2.dat"]) expect(existsSync(join(checkout, path))).toBe(false);
    expect(git(checkout, "rev-parse", "HEAD")).toBe(base);

    // 备份 patch 真的存在、非空，且能干净地应用回去
    expect(existsSync(body.backupPath)).toBe(true);
    const patch = readFileSync(body.backupPath, "utf8");
    expect(patch).toContain("diff --git a/tracked.txt b/tracked.txt");
    expect(patch).toContain("+new file\n+line2\n");
    expect(patch).toContain("GIT binary patch");
    expect(() => git(checkout, "apply", "--check", body.backupPath)).not.toThrow();
    // 应用一遍，改动就回来了（证明备份是可恢复的）
    git(checkout, "apply", body.backupPath);
    expect(git(checkout, "status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean)).toHaveLength(6);
    git(checkout, "reset", "--hard", base);
    git(checkout, "clean", "-fd");

    // 撤销后改动视图是空的
    const diff = await app.request(`/api/jobs/${JOB}/diff`, { headers });
    expect(diff.status).toBe(200);
    expect(await diff.json()).toMatchObject({ stat: { files: 0, additions: 0, deletions: 0 }, files: [] });

    // 任务记录跟着更新，并广播了一条 job 事件
    const job = hob.runtime.store.job(JOB)!;
    expect(job.worktree?.changedFiles).toBe(0);
    expect(job.worktree?.base).toBe(base);
    expect(events.filter((event) => event.type === "job").map((event) => event.job?.id)).toContain(JOB);

    // 主仓库一个字节都没动
    expect(repoState()).toBe(repoBefore);
  });

  it("says there is nothing to revert when the worktree is clean", async () => {
    const checkout = join(dir, "checkout");
    git(checkout, "reset", "--hard", base);
    git(checkout, "clean", "-fd");
    const response = await post({ confirm: "revert" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, restored: { files: 0, removedFiles: 0 }, backupPath: null });
    expect(readdirSync(join(hob.home, "assistants", "hob", "jobs", JOB, "work")).filter((name) => name.startsWith("revert-backup-"))).toEqual([]);
  });

  it.each(["queued", "running", "waiting"] as const)("refuses to revert a %s job", async (status) => {
    const job = hob.runtime.store.job(JOB)!;
    hob.runtime.store.saveJob({ ...job, status });
    const response = await post({ confirm: "revert" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "JOB_RUNNING" });
    // 预览照给，但标出 running
    expect(await (await preview()).json()).toMatchObject({ running: true, removedFiles: 3 });
    // 什么都没撤
    expect(git(join(dir, "checkout"), "status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean)).toHaveLength(6);
  });

  it("refuses when the job is still using the worktree even after it ended", async () => {
    vi.spyOn(hob.runtime.jobs, "worktreeBusy").mockReturnValue(true);
    const response = await post({ confirm: "revert" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "JOB_RUNNING" });
  });

  it("requires confirm:\"revert\" in the body", async () => {
    for (const body of [{}, { confirm: true }, { confirm: "yes" }, { confirm: "" }]) {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "JOB_REVERT_CONFIRM_REQUIRED" });
    }
    const notJson = await app.request(`/api/jobs/${JOB}/revert`, { method: "POST", headers: { ...headers, ...GUARD }, body: "nope" });
    expect(notJson.status).toBe(400);
    expect(await notJson.json()).toMatchObject({ code: "JOB_REVERT_CONFIRM_REQUIRED" });
    expect(git(join(dir, "checkout"), "status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean)).toHaveLength(6);
  });

  it("requires the write header and a same-origin request", async () => {
    const missing = await post({ confirm: "revert" }, {});
    expect(missing.status).toBe(403);
    expect(await missing.json()).toMatchObject({ code: "JOB_REVERT_FORBIDDEN" });

    const wrongValue = await post({ confirm: "revert" }, { "x-hob-job-request": "yes" });
    expect(wrongValue.status).toBe(403);

    const crossSite = await post({ confirm: "revert" }, { ...GUARD, origin: "https://evil.example" });
    expect(crossSite.status).toBe(403);
    expect(await crossSite.json()).toMatchObject({ code: "JOB_REVERT_FORBIDDEN" });

    const crossFetch = await post({ confirm: "revert" }, { ...GUARD, "sec-fetch-site": "cross-site" });
    expect(crossFetch.status).toBe(403);

    // 同源请求放行（浏览器会带 sec-fetch-site: same-origin）
    const sameOrigin = await post({ confirm: "revert" }, { ...GUARD, "sec-fetch-site": "same-origin" });
    expect(sameOrigin.status).toBe(200);

    expect(git(join(dir, "checkout"), "status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean)).toHaveLength(0);
  });

  it("explains a job without a worktree", async () => {
    const job = hob.runtime.store.job(JOB)!;
    hob.runtime.store.saveJob({ ...job, worktree: { ...job.worktree!, cleanedUp: true } });
    for (const response of [await preview(), await post({ confirm: "revert" })]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "JOB_NO_WORKTREE" });
    }
    hob.runtime.store.saveJob({ ...job, worktree: undefined });
    expect((await preview()).status).toBe(409);
    expect((await post({ confirm: "revert" })).status).toBe(409);

    const missing = await app.request("/api/jobs/t-nope/revert/preview", { headers });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: "JOB_NOT_FOUND" });
    expect((await app.request("/api/jobs/t-nope/revert", { method: "POST", headers: { ...headers, "content-type": "application/json", ...GUARD }, body: JSON.stringify({ confirm: "revert" }) })).status).toBe(404);
  });

  it("refuses to run in the main repository when the worktree path points at it", async () => {
    const job = hob.runtime.store.job(JOB)!;
    hob.runtime.store.saveJob({ ...job, worktree: { ...job.worktree!, path: repo } });
    // 主仓库先弄点改动，确认它不会被 reset 掉
    writeFileSync(join(repo, "scratch.txt"), "main repo work\n");
    const before = repoState();
    for (const response of [await preview(), await post({ confirm: "revert" })]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "JOB_NO_WORKTREE" });
    }
    expect(repoState()).toBe(before);
    expect(readFileSync(join(repo, "scratch.txt"), "utf8")).toBe("main repo work\n");
  });

  it("reports a git failure as 500 and leaves the worktree alone", async () => {
    const job = hob.runtime.store.job(JOB)!;
    hob.runtime.store.saveJob({ ...job, worktree: { ...job.worktree!, base: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" } });
    const before = git(join(dir, "checkout"), "status", "--porcelain", "--untracked-files=all");
    const response = await post({ confirm: "revert" });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: "JOB_REVERT_FAILED" });
    expect(git(join(dir, "checkout"), "status", "--porcelain", "--untracked-files=all")).toBe(before);
  });

  it("requires login", async () => {
    expect((await app.request(`/api/jobs/${JOB}/revert/preview`)).status).toBe(401);
    expect((await app.request(`/api/jobs/${JOB}/revert`, { method: "POST", headers: { "content-type": "application/json", ...GUARD }, body: JSON.stringify({ confirm: "revert" }) })).status).toBe(401);
  });
});

describe("revert backup file name", () => {
  it("uses server local time and never overwrites an existing backup", () => {
    const dir = mkdtempSync(join(tmpdir(), "hob-revert-name-"));
    try {
      const at = new Date(2026, 11, 7, 16, 3, 38); // 本地时间 2026-12-07 16:03:38
      const first = revertBackupPath(dir, at);
      expect(first).toBe(join(dir, "revert-backup-20261207-160338.patch"));
      writeFileSync(first, "x");
      expect(revertBackupPath(dir, at)).toBe(join(dir, "revert-backup-20261207-160338-1.patch"));
      writeFileSync(join(dir, "revert-backup-20261207-160338-1.patch"), "x");
      expect(revertBackupPath(dir, at)).toBe(join(dir, "revert-backup-20261207-160338-2.patch"));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
