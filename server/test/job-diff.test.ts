import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueCookie } from "../src/auth.ts";
import { createApp } from "../src/http.ts";
import { ScriptToolCredentials } from "../src/script-tools.ts";
import { createJobWorktree } from "../src/worktree.ts";
import { makeHob, type TestHob } from "./helpers.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

const JOB = "t-diff";

describe("task change view", () => {
  let dir: string, repo: string, outside: string, hob: TestHob, app: ReturnType<typeof createApp>, headers: Record<string, string>, base: string;

  async function request(path: string) {
    return app.request(path, { headers });
  }

  beforeEach(async () => {
    vi.spyOn(ScriptToolCredentials.prototype, "start").mockResolvedValue(undefined);
    dir = realpathSync(mkdtempSync(join(tmpdir(), "hob-jobdiff-")));
    repo = join(dir, "source repo");
    outside = join(dir, "outside");
    mkdirSync(repo);
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "not yours\n");
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.email", "worker@example.test");
    git(repo, "config", "user.name", "Test Worker");
    git(repo, "config", "commit.gpgSign", "false");
    writeFileSync(join(repo, "tracked.txt"), "a\nb\nc\n");
    writeFileSync(join(repo, "old.txt"), "rename me\n");
    writeFileSync(join(repo, "gone.txt"), "bye\n");
    writeFileSync(join(repo, "unchanged.txt"), "keep\n");
    mkdirSync(join(repo, "bin"));
    writeFileSync(join(repo, "bin", "blob.dat"), Buffer.from([0, 1, 2, 3]));
    git(repo, "add", ".");
    git(repo, "commit", "-m", "base");
    base = git(repo, "rev-parse", "HEAD");

    hob = makeHob({}, { memory: "off" });
    app = createApp(hob.runtime, { home: hob.home });
    headers = { cookie: "hob=" + issueCookie(hob.runtime.config) };
    const tree = await createJobWorktree(repo, JOB, join(dir, "checkout"));
    // 一个典型的任务改动：改一个、重命名一个、删一个（含二进制）、新增两个（含二进制）
    writeFileSync(join(tree.path, "tracked.txt"), "a\nB\nc\n");
    git(tree.path, "mv", "old.txt", "new.txt");
    unlinkSync(join(tree.path, "gone.txt"));
    unlinkSync(join(tree.path, "bin", "blob.dat"));
    writeFileSync(join(tree.path, "untracked.txt"), "new file\nline2\n");
    writeFileSync(join(tree.path, "bin", "blob2.dat"), Buffer.from([0, 255, 254]));
    hob.runtime.store.saveJob({
      id: JOB, assistantId: "hob", title: "改代码", instruction: "改代码", status: "done", cwd: tree.path,
      createdAt: new Date().toISOString(), activity: [], stats: { reads: 0, commands: 0, edits: 0 }, worktree: tree,
    });
  });

  afterEach(() => { vi.restoreAllMocks(); hob?.close(); rmSync(dir, { recursive: true, force: true }); });

  it("lists every changed file with status, counts and binary flags relative to the job base", async () => {
    const response = await request(`/api/jobs/${JOB}/diff`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json() as {
      jobId: string; base: string; stat: { files: number; additions: number; deletions: number };
      files: { path: string; status: string; additions: number; deletions: number; binary: boolean; oldPath?: string }[];
    };
    expect(body.jobId).toBe(JOB);
    expect(body.base).toBe(base.slice(0, 7));
    expect(body.stat).toEqual({ files: 6, additions: 3, deletions: 2 });
    expect(body.files.map((file) => [file.path, file.status, file.additions, file.deletions, file.binary])).toEqual([
      ["bin/blob.dat", "D", 0, 0, true],
      ["bin/blob2.dat", "A", 0, 0, true],
      ["gone.txt", "D", 0, 1, false],
      ["new.txt", "R", 0, 0, false],
      ["tracked.txt", "M", 1, 1, false],
      ["untracked.txt", "A", 2, 0, false],
    ]);
    expect(body.files.find((file) => file.path === "new.txt")?.oldPath).toBe("old.txt");
    // 只读：真实索引和文件都没被动过（新文件还是「未跟踪」，没被标成待添加）
    const status = git(join(dir, "checkout"), "status", "--porcelain", "--untracked-files=all");
    expect(status.split("\n").filter(Boolean)).toHaveLength(6);
    expect(status).toContain("?? untracked.txt");
    expect(git(join(dir, "checkout"), "diff", "--cached", "--name-status")).toBe("R100\told.txt\tnew.txt");
  });

  it("computes the base from the branch fork point for jobs created before bases were recorded", async () => {
    const job = hob.runtime.store.job(JOB)!;
    hob.runtime.store.saveJob({ ...job, worktree: { ...job.worktree!, base: undefined } });
    git(repo, "commit", "--allow-empty", "-m", "main moved on");
    const body = await (await request(`/api/jobs/${JOB}/diff`)).json() as { base: string; stat: { files: number } };
    expect(body.base).toBe(base.slice(0, 7));
    expect(body.stat.files).toBe(6);
  });

  it("returns one file's unified patch as text/plain", async () => {
    const modified = await request(`/api/jobs/${JOB}/diff?path=tracked.txt`);
    expect(modified.status).toBe(200);
    expect(modified.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(modified.headers.get("cache-control")).toBe("no-store");
    expect(modified.headers.get("X-Hob-Diff-Truncated")).toBeNull();
    expect(modified.headers.get("x-hob-diff-path")).toBe("tracked.txt");
    const text = await modified.text();
    expect(text).toContain("diff --git a/tracked.txt b/tracked.txt");
    expect(text).toContain("@@ -1,3 +1,3 @@");
    expect(text).toContain(" a\n-b\n+B\n c\n");
    expect(text).not.toContain("new.txt");
  });

  it("covers new, deleted, renamed and binary files in the per-file patch", async () => {
    const untracked = await (await request(`/api/jobs/${JOB}/diff?path=untracked.txt`)).text();
    expect(untracked).toContain("new file mode 100644");
    expect(untracked).toContain("+new file\n+line2\n");
    expect(untracked).not.toContain("worktree");

    const deleted = await (await request(`/api/jobs/${JOB}/diff?path=gone.txt`)).text();
    expect(deleted).toContain("deleted file mode 100644");
    expect(deleted).toContain("-bye\n");

    const renamed = await request(`/api/jobs/${JOB}/diff?path=new.txt`);
    expect(renamed.status).toBe(200);
    expect(await renamed.text()).toContain("+rename me\n");

    const binary = await request(`/api/jobs/${JOB}/diff?path=bin/blob2.dat`);
    expect(binary.status).toBe(200);
    expect(await binary.text()).toContain("Binary files");

    const unchanged = await request(`/api/jobs/${JOB}/diff?path=unchanged.txt`);
    expect(unchanged.status).toBe(404);
    expect(await unchanged.json()).toMatchObject({ code: "JOB_DIFF_NO_FILE" });
  });

  it.each([
    ["../outside/secret.txt", ".."],
    ["bin/../../outside/secret.txt", ".."],
    ["/etc/passwd", "绝对路径"],
    ["..\\outside\\secret.txt", ".."],
    ["", "空路径"],
    [".", "空路径"],
  ])("rejects path %j with 400", async (path) => {
    const response = await request(`/api/jobs/${JOB}/diff?path=${encodeURIComponent(path)}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "JOB_DIFF_BAD_PATH" });
  });

  it("rejects a path that reaches outside through a symlinked directory", async () => {
    symlinkSync(outside, join(dir, "checkout", "link"), "dir");
    const response = await request(`/api/jobs/${JOB}/diff?path=link/secret.txt`);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "JOB_DIFF_BAD_PATH" });
  });

  it("downloads the whole patch and marks it truncated past the size limit", async () => {
    const whole = await request(`/api/jobs/${JOB}/diff.patch`);
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(whole.headers.get("content-disposition")).toBe(`attachment; filename="${JOB}.patch"`);
    expect(whole.headers.get("X-Hob-Diff-Truncated")).toBeNull();
    const text = await whole.text();
    for (const path of ["tracked.txt", "new.txt", "gone.txt", "untracked.txt"]) expect(text).toContain(path);

    // 单文件超过 256KB：给已截断的部分 + 标记
    writeFileSync(join(dir, "checkout", "big.txt"), "x".repeat(1023) + "\n" + "y".repeat(300 * 1024) + "\n");
    const file = await request(`/api/jobs/${JOB}/diff?path=big.txt`);
    expect(file.status).toBe(200);
    expect(file.headers.get("X-Hob-Diff-Truncated")).toBe("1");
    const fileText = await file.text();
    expect(Buffer.byteLength(fileText)).toBeLessThanOrEqual(256 * 1024);
    expect(fileText.endsWith("\n")).toBe(true);

    // 整份超过 1MB：同样截断
    writeFileSync(join(dir, "checkout", "huge.txt"), ("z".repeat(1023) + "\n").repeat(1200));
    const truncated = await request(`/api/jobs/${JOB}/diff.patch`);
    expect(truncated.status).toBe(200);
    expect(truncated.headers.get("X-Hob-Diff-Truncated")).toBe("1");
    const truncatedText = await truncated.text();
    expect(Buffer.byteLength(truncatedText)).toBeLessThanOrEqual(1024 * 1024);
    expect(truncatedText.endsWith("\n")).toBe(true);
    expect(truncatedText.startsWith("diff --git")).toBe(true);
  });

  it("includes binary contents in the whole patch so it can be applied", async () => {
    const whole = await request(`/api/jobs/${JOB}/diff.patch`);
    expect(whole.status).toBe(200);
    const text = await whole.text();
    // 带 --binary 时二进制以「GIT binary patch」形式内联，才能 git apply
    expect(text).toContain("GIT binary patch");
    expect(text).not.toContain("Binary files a/bin/blob.dat and /dev/null differ");
  });

  it("explains a job without a worktree and a job that does not exist", async () => {
    const job = hob.runtime.store.job(JOB)!;
    hob.runtime.store.saveJob({ ...job, worktree: { ...job.worktree!, cleanedUp: true } });
    for (const path of [`/api/jobs/${JOB}/diff`, `/api/jobs/${JOB}/diff.patch`, `/api/jobs/${JOB}/diff?path=tracked.txt`]) {
      const response = await request(path);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "JOB_NO_WORKTREE" });
    }
    hob.runtime.store.saveJob({ ...job, worktree: undefined });
    expect((await request(`/api/jobs/${JOB}/diff`)).status).toBe(409);
    const missing = await request("/api/jobs/t-nope/diff");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ code: "JOB_NOT_FOUND" });
  });

  it("returns 504 when reading the diff times out", async () => {
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    const response = await request(`/api/jobs/${JOB}/diff`);
    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({ code: "JOB_DIFF_TIMEOUT" });
  });

  it("requires login", async () => {
    expect((await app.request(`/api/jobs/${JOB}/diff`)).status).toBe(401);
  });
});
