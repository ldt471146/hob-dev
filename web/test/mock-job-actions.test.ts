import { describe, expect, it, vi } from "vitest";
import type { Job } from "../../shared/types.ts";
import { mockJobActions, mockJobDiff } from "../src/mock.ts";

function fixture(status: Job["status"], extra: Partial<Job> = {}) {
  const job: Job = { id: "target", assistantId: "hob", title: "test", instruction: "test", createdAt: "2026-01-01", status,
    worktree: { path: "/tree", repoRoot: "/repo", branch: "hob/test", changedFiles: 1 }, stats: { reads: 0, edits: 0, commands: 0 }, activity: [], ...extra };
  const jobs: Record<string, Job> = { target: job };
  const emit = vi.fn();
  return { jobs, emit, api: mockJobActions(jobs, emit) };
}

describe("mock job actions", () => {
  it.each(["queued", "running", "waiting", "done"] as const)("rejects resume for %s", async status => {
    const { jobs, emit, api } = fixture(status);
    await expect(api.resumeJob("target")).rejects.toMatchObject({ status: 400 });
    expect(jobs.target.status).toBe(status);
    expect(emit).not.toHaveBeenCalled();
  });

  it.each(["failed", "stuck", "stopped"] as const)("records the resumed %s round and protects its live checkout", async status => {
    const { api } = fixture(status, { interruptedByRestart: true, summary: "old" });
    expect((await api.resumeJob("target", "continue")).job).toMatchObject({ status: "running", rounds: [{ status, followUp: "continue", summary: "old" }] });
    await expect(api.cleanupJobWorktree("target", true)).rejects.toMatchObject({ status: 400 });
  });

  it("returns 409 for a dirty checkout until confirmed and accepts an idempotent retry", async () => {
    const { jobs, api, emit } = fixture("stopped");
    await expect(api.cleanupJobWorktree("target")).rejects.toMatchObject({ status: 409 });
    expect(jobs.target.worktree?.cleanedUp).toBeUndefined();
    const first = await api.cleanupJobWorktree("target", true);
    expect(first.job.worktree?.cleanedUp).toBe(true);
    expect(await api.cleanupJobWorktree("target")).toEqual(first);
    await expect(api.resumeJob("target")).rejects.toMatchObject({ status: 400 });
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it("distinguishes missing jobs, missing worktrees, active reviews, blocked dependencies and clean checkouts", async () => {
    const { jobs, api } = fixture("failed", { after: ["upstream"], sediment: { status: "running" } });
    await expect(api.resumeJob("missing")).rejects.toMatchObject({ status: 404 });
    await expect(api.cleanupJobWorktree("missing")).rejects.toMatchObject({ status: 404 });
    await expect(api.resumeJob("toString")).rejects.toMatchObject({ status: 404 });
    await expect(api.resumeJob("target", 1 as never)).rejects.toMatchObject({ status: 400 });
    await expect(api.cleanupJobWorktree("target", "true" as never)).rejects.toMatchObject({ status: 400 });
    await expect(api.resumeJob("target")).rejects.toThrow("upstream");
    await expect(api.cleanupJobWorktree("target", true)).rejects.toMatchObject({ status: 400 });
    jobs.target.sediment = undefined;
    jobs.target.worktree!.changedFiles = 0;
    expect((await api.cleanupJobWorktree("target")).job.worktree?.cleanedUp).toBe(true);
    delete jobs.target.worktree;
    await expect(api.cleanupJobWorktree("target")).rejects.toMatchObject({ status: 400 });
  });

  it("queues a job behind a running dependency and closes the interrupted review", async () => {
    const { jobs, api } = fixture("failed", { after: ["up"], sediment: { status: "running" } });
    jobs.up = { ...jobs.target, id: "up", status: "running" };
    const { job } = await api.resumeJob("target");
    expect(job.status).toBe("queued");
    expect(job.sediment).toBeUndefined();
    expect(job.rounds![0].sediment).toBeUndefined();
  });
});

describe("mock 撤销任务改动", () => {
  const job = (id: string, status: Job["status"]): Job => ({
    id, assistantId: "hob", title: id, instruction: id, status,
    createdAt: "2026-12-07T10:00:00Z", stats: { reads: 0, commands: 0, edits: 0 }, activity: [],
    worktree: { path: `/srv/app-worktrees/${id}`, repoRoot: "/srv/app", branch: "hob/x", base: "6d66091", changedFiles: 24 },
  });

  it("预览给出要撤的文件、新建的几个、备份大小；撤销后变更变空", async () => {
    const api = mockJobDiff({ "t-diff-many": job("t-diff-many", "done") });
    const before = await api.jobDiff("t-diff-many");
    const preview = await api.jobRevertPreview("t-diff-many");
    expect(preview.files).toHaveLength(before.files.length);
    expect(preview.removedFiles).toBe(before.files.filter((file) => file.status === "A" || file.status === "R").length);
    expect(preview.removedFiles).toBeGreaterThan(0);
    expect(preview.patchBytes).toBeGreaterThan(0);
    expect(preview.running).toBe(false);
    await expect(api.jobRevert("t-diff-many")).resolves.toMatchObject({ ok: true, restored: { removedFiles: preview.removedFiles } });
    await expect(api.jobDiff("t-diff-many")).resolves.toMatchObject({ stat: { files: 0, additions: 0, deletions: 0 }, files: [] });
    await expect(api.jobRevertPreview("t-diff-many")).resolves.toMatchObject({ files: [], removedFiles: 0 });
  });

  it("任务还在跑时预览标 running，撤销给 409 JOB_RUNNING", async () => {
    const api = mockJobDiff({ "t-diff-running": job("t-diff-running", "running") });
    await expect(api.jobRevertPreview("t-diff-running")).resolves.toMatchObject({ running: true });
    await expect(api.jobRevert("t-diff-running")).rejects.toMatchObject({ status: 409, code: "JOB_RUNNING" });
  });
});
