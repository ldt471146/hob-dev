// 撤销任务改动的 HTTP 接口：预览（GET /api/jobs/:id/revert/preview）和执行（POST /api/jobs/:id/revert）。
// 写操作沿用 Cookie + 自定义请求头 + 同源校验，和清理、分享包、社区市场同一套守卫。
import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { t } from "../../shared/i18n.ts";
import { assertRevertIdle, JobRevertError, previewJobRevert, revertJobWorktree, type JobRevertCode } from "./job-revert.ts";
import { writeGuard } from "./router-write-guard.ts";
import type { HobRuntime } from "./runtime.ts";

export const JOB_REVERT_WRITE_HEADER = "X-Hob-Job-Request";
export const JOB_REVERT_WRITE_HEADER_VALUE = "1";
/** body 里必须原样带上这个值，防止误触。 */
export const JOB_REVERT_CONFIRM = "revert";

const STATUS: Record<JobRevertCode, ContentfulStatusCode> = {
  JOB_NOT_FOUND: 404,
  JOB_NO_WORKTREE: 409,
  JOB_RUNNING: 409,
  JOB_REVERT_CONFIRM_REQUIRED: 400,
  JOB_REVERT_FORBIDDEN: 403,
  JOB_REVERT_FAILED: 500,
};

function guard(c: Context): Response | null {
  return writeGuard(c, {
    header: JOB_REVERT_WRITE_HEADER,
    value: JOB_REVERT_WRITE_HEADER_VALUE,
    code: "JOB_REVERT_FORBIDDEN",
    missingMessage: t("缺少撤销写入标记，请求被拒绝。"),
    originMessage: t("写入来源不对，请求被拒绝。"),
  });
}

function failed(c: Context, error: unknown): Response {
  if (error instanceof JobRevertError) {
    return c.json({ error: error.message, code: error.code }, STATUS[error.code], { "cache-control": "no-store" });
  }
  console.error("撤销任务改动失败：", error);
  return c.json({
    error: t("撤销失败：{error}", { error: error instanceof Error ? error.message : String(error) }),
    code: "JOB_REVERT_FAILED" as const,
  }, 500, { "cache-control": "no-store" });
}

export function mountJobRevertRoutes(app: Hono, runtime: HobRuntime): void {
  // 预览：会撤掉什么、删掉几个文件、patch 多大。只读，登录即可。
  app.get("/api/jobs/:id/revert/preview", async (c) => {
    const job = runtime.store.job(c.req.param("id"));
    if (!job) return c.json({ error: t("任务不存在"), code: "JOB_NOT_FOUND" as const }, 404);
    try {
      return c.json(await previewJobRevert(job), 200, { "cache-control": "no-store" });
    } catch (error) {
      return failed(c, error);
    }
  });

  // 执行撤销：需要守卫头 + 同源 + body 里 confirm:"revert"。
  app.post("/api/jobs/:id/revert", async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    const job = runtime.store.job(c.req.param("id"));
    if (!job) return c.json({ error: t("任务不存在"), code: "JOB_NOT_FOUND" as const }, 404);
    const body = (await c.req.json().catch(() => null)) as { confirm?: unknown } | null;
    if (body?.confirm !== JOB_REVERT_CONFIRM) {
      return c.json({ error: t("撤销要把 confirm 写成 revert。"), code: "JOB_REVERT_CONFIRM_REQUIRED" as const }, 400);
    }
    try {
      assertRevertIdle(job, runtime.jobs.worktreeBusy(job.id));
      const { job: next, result } = await revertJobWorktree(job, runtime.store.workDir(job.id, job.assistantId));
      runtime.store.saveJob(next);
      // 界面上任务详情的改动区跟着刷新（复用现有事件总线）
      runtime.bus.emit({ type: "job", job: next });
      return c.json(result, 200, { "cache-control": "no-store" });
    } catch (error) {
      return failed(c, error);
    }
  });
}
