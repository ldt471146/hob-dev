import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { archiveAssistant } from "../src/actions.ts";
import { issueCookie } from "../src/auth.ts";
import { createApp } from "../src/http.ts";
import { ScriptToolCredentials } from "../src/script-tools.ts";
import { JobManager } from "../src/jobs.ts";
import { buildRouterTools } from "../src/router-tools.ts";
import { cleanupJobWorktree, createJobWorktree, DirtyWorktreeError, gitRepoRoot, inspectJobWorktree, isGitRepo } from "../src/worktree.ts";
import { call, makeHob, text } from "./helpers.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}

describe("Git job worktrees", () => {
  let dir: string, repo: string, checkout: string;
  beforeEach(() => {
    vi.spyOn(ScriptToolCredentials.prototype, "start").mockResolvedValue(undefined);
    dir = realpathSync(mkdtempSync(join(tmpdir(), "hob-worktree-")));
    repo = join(dir, "source repo");
    checkout = join(dir, "job; checkout");
    mkdirSync(repo);
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.email", "worker@example.test");
    git(repo, "config", "user.name", "Test Worker");
    git(repo, "config", "commit.gpgSign", "false");
    writeFileSync(join(repo, "tracked"), "base\n");
    git(repo, "add", "tracked");
    git(repo, "commit", "-m", "base");
  });
  afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

  it("resolves nested paths and rejects a non-repository", async () => {
    const nested = join(repo, "nested");
    mkdirSync(nested);
    expect(await isGitRepo(nested)).toBe(true);
    expect(await gitRepoRoot(nested)).toBe(repo);
    expect(await isGitRepo(dir)).toBe(false);
    await expect(gitRepoRoot(dir)).rejects.toThrow(/Git/);
    vi.stubEnv("GIT_DIR", join(repo, ".git"));
    vi.stubEnv("GIT_WORK_TREE", repo);
    try { expect(await isGitRepo(dir)).toBe(false); }
    finally { vi.unstubAllEnvs(); }
    const hob = makeHob();
    try {
      await expect(hob.runtime.jobs.start("hob", { title: "test", instruction: "test", cwd: dir, worktree: true })).rejects.toThrow(/Git/);
      expect(hob.runtime.store.jobs()).toEqual([]);
    } finally { hob.close(); }
  });

  it("isolates HEAD, counts staged renames and untracked files, and refuses dirty cleanup", async () => {
    writeFileSync(join(repo, "tracked"), "source edits\n");
    const tree = await createJobWorktree(repo, "t-1", checkout);
    expect(tree).toEqual({ repoRoot: repo, path: checkout, branch: "hob/t-1", base: git(repo, "rev-parse", "HEAD") });
    expect(git(checkout, "branch", "--show-current")).toBe(tree.branch);
    expect(readFileSync(join(checkout, "tracked"), "utf8")).toBe("base\n");
    expect(await inspectJobWorktree(checkout)).toEqual({ changedFiles: 0 });
    git(checkout, "mv", "tracked", "renamed");
    mkdirSync(join(checkout, "new"));
    writeFileSync(join(checkout, "new", process.platform === "win32" ? "one two" : "one\ntwo"), "x");
    writeFileSync(join(checkout, "new", "two"), "x");
    expect(await inspectJobWorktree(checkout)).toEqual({ changedFiles: 3, diffStat: expect.stringContaining("renamed") });
    await expect(cleanupJobWorktree(repo, checkout, tree.branch)).rejects.toThrow(DirtyWorktreeError);
    expect(existsSync(join(checkout, "renamed"))).toBe(true);
    await cleanupJobWorktree(repo, checkout, tree.branch, true);
    expect(existsSync(checkout)).toBe(false);
    expect(git(repo, "branch", "--list", tree.branch)).toBe("");
    expect(readFileSync(join(repo, "tracked"), "utf8")).toBe("source edits\n");
    expect(await inspectJobWorktree(checkout)).toEqual({ changedFiles: 0 });
    expect(git(repo, "worktree", "list")).not.toContain(tree.branch);
  });

  it.each(["merged", "unmerged", "forced"])("removes the checkout and preserves only an unmerged branch (%s)", async mode => {
    const tree = await createJobWorktree(repo, "t-2", checkout);
    if (mode !== "merged") {
      writeFileSync(join(checkout, "tracked"), "commit on job branch");
      git(checkout, "commit", "-am", "job work");
    }
    if (mode === "forced") writeFileSync(join(checkout, "tracked"), "discard only the working copy");
    await cleanupJobWorktree(repo, checkout, tree.branch, mode === "forced");
    expect(git(repo, "branch", "--list", tree.branch).trim()).toBe(mode === "merged" ? "" : tree.branch);
    if (mode !== "merged") expect(git(repo, "show", tree.branch + ":tracked")).toBe("commit on job branch");
    expect(existsSync(checkout)).toBe(false);
  });

  it("keeps occupied paths and branches intact and can unregister an externally removed checkout", async () => {
    mkdirSync(checkout);
    writeFileSync(join(checkout, "keep"), "keep");
    await expect(createJobWorktree(repo, "occupied", checkout)).rejects.toThrow(/非空/);
    expect(git(repo, "branch", "--list", "hob/occupied")).toBe("");
    expect(readFileSync(join(checkout, "keep"), "utf8")).toBe("keep");
    git(repo, "branch", "hob/existing");
    await expect(createJobWorktree(repo, "existing", join(dir, "new checkout"))).rejects.toThrow();
    expect(git(repo, "branch", "--list", "hob/existing").trim()).toBe("hob/existing");
    const tree = await createJobWorktree(repo, "deleted", join(dir, "gone"));
    rmSync(tree.path, { recursive: true });
    await cleanupJobWorktree(repo, tree.path, tree.branch);
    expect(git(repo, "worktree", "list")).not.toContain(tree.branch);
    expect(git(repo, "branch", "--list", tree.branch)).toBe("");
  });

  it.each(["ignored", "untracked"])("requires confirmation for an otherwise clean checkout with %s output", async kind => {
    writeFileSync(join(repo, ".gitignore"), "dist/\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-m", "ignore generated files");
    const tree = await createJobWorktree(repo, kind, checkout);
    const folder = join(checkout, kind === "ignored" ? "dist" : "exports");
    mkdirSync(folder);
    writeFileSync(join(folder, "report.txt"), "deliverable");
    expect((await inspectJobWorktree(checkout)).changedFiles).toBe(kind === "ignored" ? 0 : 1);
    await expect(cleanupJobWorktree(repo, checkout, tree.branch)).rejects.toBeInstanceOf(DirtyWorktreeError);
    expect(readFileSync(join(folder, "report.txt"), "utf8")).toBe("deliverable");
    await cleanupJobWorktree(repo, checkout, tree.branch, true);
    expect(existsSync(checkout)).toBe(false);
  });

  it("bounds each async Git subprocess and surfaces its timeout", async () => {
    const controller = new AbortController();
    const deadline = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const pending = gitRepoRoot(repo);
    expect(deadline).toHaveBeenCalledWith(30_000);
    controller.abort();
    await expect(pending).rejects.toThrow("Git 操作超时");
  });

  it("checks out and inspects ordinary Git blobs with hooks and configured external drivers disabled", async () => {
    writeFileSync(join(repo, ".gitattributes"), "tracked filter=review.demo\n");
    git(repo, "add", ".gitattributes");
    git(repo, "commit", "-m", "attributes");
    const hooks = join(dir, "hooks");
    mkdirSync(hooks);
    for (const name of ["post-checkout", "post-index-change", "reference-transaction"]) {
      const hook = join(hooks, name);
      writeFileSync(hook, "#!/bin/sh\nexit 1\n");
      chmodSync(hook, 0o755);
    }
    git(repo, "config", "core.hooksPath", hooks);
    for (const mode of ["process", "clean", "smudge"]) git(repo, "config", "filter.review.demo." + mode, "hob-missing-test-driver");
    git(repo, "config", "filter.review.demo.required", "true");
    const tree = await createJobWorktree(repo, "drivers", checkout);
    expect(readFileSync(join(tree.path, "tracked"), "utf8")).toBe("base\n");
    writeFileSync(join(tree.path, "tracked"), "edit\n");
    expect(await inspectJobWorktree(tree.path)).toMatchObject({ changedFiles: 1 });
    await cleanupJobWorktree(repo, tree.path, tree.branch, true);
    expect(git(repo, "branch", "--list", tree.branch)).toBe("");
  });

  it("runs the worker in the corresponding monorepo package with its committed AGENTS.md", async () => {
    const pkg = join(repo, "packages", "web");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "AGENTS.md"), "use the package contract");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "package");
    const hob = makeHob({}, { memory: "off" });
    try {
      const opened = vi.spyOn(hob.runtime.pi, "open");
      vi.spyOn(hob.runtime.router, "event").mockResolvedValue(false);
      hob.faux.setResponses([call("bash", { command: 'node -e "process.stdout.write(process.cwd())" > location' }), call("report", { outcome: "done", result: "OK" }), text("ok")]);
      const job = await hob.runtime.jobs.start("hob", { cwd: pkg, worktree: true, title: "web", instruction: "pwd" });
      await hob.runtime.jobs.waitIdle();
      const cwd = join(job.worktree!.path, "packages", "web");
      expect(job.cwd).toBe(cwd);
      expect(realpathSync(readFileSync(join(cwd, "location"), "utf8").trim())).toBe(realpathSync(cwd));
      expect(opened.mock.calls.map(([options]) => options).find(options => options.cwd === cwd)).toMatchObject({ cwd, agentsFiles: [{ content: "use the package contract" }] });
      mkdirSync(join(pkg, "untracked-only"));
      await expect(hob.runtime.jobs.start("hob", { cwd: join(pkg, "untracked-only"), worktree: true, title: "missing", instruction: "pwd" })).rejects.toThrow("工作目录不存在");
      expect(git(repo, "branch", "--format=%(refname:short)", "--list", "hob/*")).toBe(job.worktree!.branch);
    } finally { hob.close(); }
  });

  it("preserves each round's reported file bytes after cleanup and assistant archive", async () => {
    const hob = makeHob({}, { memory: "off" });
    const { store, jobs, router } = hob.runtime;
    try {
      store.saveAssistant({ ...store.assistant("hob")!, id: "writer", name: "Writer", primary: false });
      vi.spyOn(router, "event").mockResolvedValue(false);
      const alias = join(dir, "linked-worktrees");
      mkdirSync(join(hob.home, "worktrees"), { recursive: true });
      symlinkSync(join(hob.home, "worktrees"), alias, "junction");
      for (const value of ["first", "second"]) {
        hob.faux.setResponses([call("bash", { command: "printf " + value + " > output.txt" }),
          () => call("report", { outcome: "done", result: value, files: [
            value === "first" ? join(alias, store.jobs()[0].id, "checkout", "output.txt") : "output.txt",
          ] }), text("ok")]);
        if (value === "first") await jobs.start("writer", { cwd: repo, worktree: true, title: "outputs", instruction: "report" });
        else await jobs.reply(store.jobs()[0].id, "update", "router");
        await jobs.waitIdle();
      }
      const [job] = store.jobs();
      const files = [job.rounds![0].files![0], job.files![0]];
      expect(new Set(files).size).toBe(2);
      await jobs.cleanupWorktree(job.id, true);
      expect((await archiveAssistant(hob.runtime, "writer")).status).toBe(200);
      const archived = store.job(job.id)!;
      expect([archived.rounds![0].files![0], archived.files![0]]).toEqual(files);
      const app = createApp(hob.runtime, { home: hob.home });
      const headers = { cookie: "hob=" + issueCookie(hob.runtime.config) };
      for (const [i, file] of files.entries()) {
        const response = await app.request("/api/files?path=" + encodeURIComponent(file), { headers });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(["first", "second"][i]);
      }
      expect(readFileSync(archived.rounds![0].reportPath!, "utf8")).toContain("first");
      expect(readFileSync(archived.reportPath!, "utf8")).toContain("second");
    } finally { hob.close(); }
  });

  it.each([false, true])("archives a legacy checkout and its outputs, including retries after a Git move (%s)", async alreadyMoved => {
    const hob = makeHob({}, { memory: "off" });
    const { store, jobs } = hob.runtime;
    try {
      store.saveAssistant({ ...store.assistant("hob")!, id: "writer", name: "Writer", primary: false });
      store.workDir("legacy", "writer");
      const alias = join(dir, "home-alias");
      symlinkSync(hob.home, alias, "junction");
      const old = join(alias, "assistants", "writer", "jobs", "legacy", "worktree");
      const tree = await createJobWorktree(repo, "legacy", old);
      mkdirSync(join(old, "pkg"));
      const file = join(realpathSync(old), "pkg", "deliverable");
      writeFileSync(file, "saved");
      store.saveJob({ id: "legacy", assistantId: "writer", createdAt: new Date().toISOString(), title: "legacy", instruction: "test",
        status: "done", activity: [], stats: { reads: 0, commands: 0, edits: 0 }, worktree: tree, cwd: join(old, "pkg"), files: [file], rounds: [{ status: "done", files: [file] }] });
      if (alreadyMoved) {
        const target = join(hob.home, "worktrees", "legacy");
        mkdirSync(target, { recursive: true });
        git(repo, "worktree", "move", "--", realpathSync(old), join(target, "checkout"));
      }
      expect((await archiveAssistant(hob.runtime, "writer")).status).toBe(200);
      const job = store.job("legacy")!;
      const path = job.worktree!.path;
      expect(job.cwd).toBe(join(path, "pkg"));
      const registered = git(repo, "worktree", "list", "--porcelain");
      expect(registered).toContain("worktree " + realpathSync(path).replaceAll("\\", "/"));
      expect(registered).not.toContain(old);
      expect(readFileSync(job.rounds![0].files![0], "utf8")).toBe("saved");
      const cleaned = await jobs.cleanupWorktree(job.id, true);
      for (const output of [cleaned.files![0], cleaned.rounds![0].files![0]]) expect(readFileSync(output, "utf8")).toBe("saved");
      expect(git(repo, "worktree", "list")).not.toContain(tree.branch);
    } finally { hob.close(); }
  });

  it.each(["archive", "legacy archive", "interrupted repair"])("reconnects an external checkout when its main repository moves (%s)", async mode => {
    const hob = makeHob();
    try {
      const { store, jobs } = hob.runtime;
      store.saveAssistant({ ...store.assistant("hob")!, id: "writer", primary: false });
      const source = join(store.assistantDir("writer"), "project");
      git(dir, "clone", "--local", repo, source);
      const tree = await createJobWorktree(source, "internal-repo", join(hob.home, "worktrees", "internal-repo", "checkout"));
      const file = join(tree.path, "result.txt");
      writeFileSync(file, "deliverable");
      store.saveJob({ id: "internal-repo", assistantId: "writer", title: "output", instruction: "test", status: "done", cwd: tree.path,
        createdAt: "2026-01-01", stats: { reads: 0, edits: 0, commands: 0 }, activity: [], worktree: tree, files: [file] });
      if (mode === "legacy archive") store.archiveAssistant("writer", "writer-2026");
      else if (mode === "interrupted repair") {
        const events: string[] = [];
        hob.runtime.bus.subscribe(event => events.push(event.type));
        vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(AbortSignal.abort());
        await expect(archiveAssistant(hob.runtime, "writer")).rejects.toThrow("Git 操作超时");
        expect(events).toContain("assistant_removed");
        expect(store.assistant("writer")).toBeUndefined();
      } else {
        expect((await archiveAssistant(hob.runtime, "writer")).status).toBe(200);
        expect(git(tree.path, "branch", "--show-current")).toBe(tree.branch);
      }
      await expect(jobs.cleanupWorktree("internal-repo")).rejects.toBeInstanceOf(DirtyWorktreeError);
      const cleaned = await jobs.cleanupWorktree("internal-repo", true);
      expect(readFileSync(cleaned.files![0], "utf8")).toBe("deliverable");
      expect(git(cleaned.worktree!.repoRoot, "worktree", "list")).not.toContain(tree.branch);
    } finally { hob.close(); }
  });

  it("repairs a checkout already moved by an earlier archive before cleaning its historical output", async () => {
    const hob = makeHob({}, { memory: "off" });
    try {
      const { store, jobs } = hob.runtime;
      store.saveAssistant({ ...store.assistant("hob")!, id: "archived", primary: false });
      const old = join(store.workDir("old-job", "archived"), "..", "worktree");
      const tree = await createJobWorktree(repo, "old-job", old);
      writeFileSync(join(old, "result"), "legacy");
      store.saveJob({ id: "old-job", assistantId: "archived", title: "old", instruction: "test", status: "done", cwd: old,
        createdAt: "2026-01-01", stats: { reads: 0, edits: 0, commands: 0 }, activity: [], worktree: tree, files: [join(old, "result")] });
      store.archiveAssistant("archived", "archived-2026");
      const current = store.job("old-job")!;
      expect(readFileSync(current.files![0], "utf8")).toBe("legacy");
      await expect(jobs.cleanupWorktree("old-job")).rejects.toBeInstanceOf(DirtyWorktreeError);
      const cleaned = await jobs.cleanupWorktree("old-job", true);
      expect(readFileSync(cleaned.files![0], "utf8")).toBe("legacy");
      expect(git(repo, "worktree", "list")).not.toContain(tree.branch);
    } finally { hob.close(); }
  });

  it("inspects an interrupted checkout, resumes in place, and refreshes the diff on the next round", async () => {
    const hob = makeHob({}, { memory: "off", settings: { work: { maxJobs: 1 } } });
    const { store, router } = hob.runtime;
    vi.spyOn(router, "event").mockResolvedValue(false);
    try {
      const group = hob.runtime.groups.create({ name: "项目", purpose: "项目维护", ownerId: "hob", members: ["hob"], cwd: repo });
      store.saveJob({ id: "busy", assistantId: "hob", createdAt: new Date().toISOString(), title: "busy", instruction: "busy",
        status: "running", activity: [], stats: { reads: 0, commands: 0, edits: 0 } });
      const job = await hob.runtime.jobs.start("hob", { title: "恢复", instruction: "检查改动", groupId: group.id, worktree: true });
      const tree = job.worktree!;
      writeFileSync(join(tree.path, "tracked"), "unfinished\n");
      store.saveJob({ ...job, status: "running" });
      hob.runtime.jobs = new JobManager(hob.runtime);
      await hob.runtime.jobs.recover();
      expect(store.job(job.id)).toMatchObject({ status: "failed", interruptedByRestart: true,
        worktree: { ...tree, changedFiles: 1, diffStat: expect.stringContaining("tracked") } });
      hob.faux.setResponses([call("bash", { command: "git restore tracked" }), call("report", { outcome: "done", result: "恢复完成" }), text("好")]);
      await hob.runtime.jobs.resume(job.id);
      await hob.runtime.jobs.waitIdle();
      expect(store.job(job.id)).toMatchObject({ status: "done", rounds: [{ status: "failed" }], cwd: tree.path,
        worktree: { ...tree, changedFiles: 0 } });
      expect(store.job(job.id)?.worktree?.diffStat).toBeUndefined();
      expect(git(tree.path, "branch", "--show-current")).toBe(tree.branch);
    } finally { hob.close(); }
  });

  it.each(["failed", "stopped", "stuck"] as const)("reports the worktree when the worker is %s", async status => {
    const hob = makeHob({}, { memory: "off", settings: { work: { maxJobs: 1 } } });
    const { jobs, store, pi, router } = hob.runtime;
    const event = vi.spyOn(router, "event").mockResolvedValue(false);
    try {
      store.saveJob({ id: "busy", assistantId: "hob", createdAt: new Date().toISOString(), title: "busy", instruction: "busy",
        status: "running", activity: [], stats: { reads: 0, commands: 0, edits: 0 } });
      const job = await jobs.start("hob", { title: status, instruction: status, cwd: repo, worktree: true });
      writeFileSync(join(job.cwd!, "new"), "pending");
      store.saveJob({ ...store.job("busy")!, status: "done" });
      if (status === "stopped") await jobs.stop(job.id);
      else {
        if (status === "failed") vi.spyOn(pi, "open").mockRejectedValueOnce(new Error("模型不可用"));
        else hob.faux.setResponses([call("report", { outcome: "stuck", result: "需要补充" }), text("好")]);
        jobs.pump();
      }
      await jobs.waitIdle();
      expect(store.job(job.id)).toMatchObject({ status, worktree: { changedFiles: 1 } });
      expect(event.mock.calls[0][1]).toContain("工作树：hob/" + job.id + " · " + job.cwd + " · 1 个文件有改动");
    } finally { hob.close(); }
  });

  it("undoes the checkout if its job record cannot be saved", async () => {
    const hob = makeHob();
    try {
      vi.spyOn(hob.runtime.store, "saveJob").mockImplementationOnce(() => { throw new Error("保存失败"); });
      await expect(hob.runtime.jobs.start("hob", { title: "test", instruction: "test", cwd: repo, worktree: true })).rejects.toThrow("保存失败");
      expect(hob.runtime.store.jobs()).toEqual([]);
      expect(git(repo, "branch", "--list", "hob/*")).toBe("");
      expect(git(repo, "worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree "))).toEqual(["worktree " + repo.replaceAll("\\", "/")]);
    } finally { hob.close(); }
  });

  it("runs start_job in its checkout, reports changes to the router, and cleans up through HTTP", async () => {
    const hob = makeHob({}, { memory: "off" });
    const { store, jobs, router, config } = hob.runtime;
    const event = vi.spyOn(router, "event").mockResolvedValue(false);
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const headers = { cookie: "hob=" + issueCookie(config), "content-type": "application/json" };
      const cleanup = (id: string, force?: unknown) => app.request("/api/jobs/" + id + "/worktree/cleanup", {
        method: "POST", headers, body: force === undefined ? undefined : JSON.stringify({ force }),
      });
      const start = buildRouterTools(hob.runtime, "hob").find(tool => tool.name === "start_job")!;
      expect(start.parameters.properties.worktree).toMatchObject({ type: "boolean" });
      hob.faux.setResponses([call("bash", { command: "printf 'job edit\\n' > tracked" }), call("report", { outcome: "done", result: "改好了" }), text("好")]);
      await start.execute("start", { title: "改动", note: "修改 tracked", cwd: repo, worktree: true });
      const [job] = store.jobs();
      const path = join(hob.home, "worktrees", job.id, "checkout");
      expect(job).toMatchObject({ cwd: path, worktree: { repoRoot: repo, branch: "hob/" + job.id, path } });
      expect((await cleanup(job.id, true)).status).toBe(400);
      await jobs.waitIdle();
      expect(store.job(job.id)).toMatchObject({ status: "done", summary: "改好了", worktree: { changedFiles: 1, diffStat: expect.stringContaining("tracked") } });
      expect(readFileSync(join(repo, "tracked"), "utf8")).toBe("base\n");
      expect(event.mock.calls[0][1]).toContain("工作树：hob/" + job.id + " · " + path + " · 1 个文件有改动");
      expect((await cleanup("absent")).status).toBe(404);
      expect((await cleanup(job.id, "true")).status).toBe(400);
      const dirty = await cleanup(job.id);
      expect(dirty.status).toBe(409);
      expect((await dirty.json()).error).toContain("未提交");
      expect(store.job(job.id)?.worktree?.cleanedUp).toBeUndefined();
      const cleaned = await cleanup(job.id, true);
      expect(cleaned.status).toBe(200);
      expect((await cleaned.json()).job.worktree).toMatchObject({ cleanedUp: true, changedFiles: 1 });
      expect(store.job(job.id)?.worktree?.cleanedUp).toBe(true);
      expect((await cleanup(job.id)).status).toBe(200);
      expect(existsSync(path)).toBe(false);
      await expect(jobs.reply(job.id, "继续")).rejects.toThrow("工作树已移除");
    } finally { hob.close(); }
  });
});
