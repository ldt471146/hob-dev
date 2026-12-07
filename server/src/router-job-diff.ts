// 任务变更视图的 HTTP 接口：文件清单（GET /api/jobs/:id/diff）、
// 单文件 patch（同地址带 ?path=）、整份 patch（GET /api/jobs/:id/diff.patch）。
// 只读：登录即可（/api/* 统一校验），不要写守卫头。
import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { t } from "../../shared/i18n.ts";
import { DIFF_FILE_LIMIT, DIFF_TOTAL_LIMIT, diffWorktree, JobDiffError, readJobDiff, readJobDiffFile, readJobDiffPatch, type JobDiffCode } from "./job-diff.ts";
import type { HobRuntime } from "./runtime.ts";

/** 响应被截断了（前端显示「已截断，下载完整 patch」）。 */
export const DIFF_TRUNCATED_HEADER = "X-Hob-Diff-Truncated";

const STATUS: Record<JobDiffCode, ContentfulStatusCode> = {
  JOB_NO_WORKTREE: 409,
  JOB_DIFF_BAD_PATH: 400,
  JOB_DIFF_NO_FILE: 404,
  JOB_DIFF_TIMEOUT: 504,
  JOB_DIFF_FAILED: 500,
};

function failed(c: Context, error: unknown): Response {
  if (error instanceof JobDiffError) return c.json({ error: error.message, code: error.code }, STATUS[error.code]);
  console.error("读取任务改动失败：", error);
  return c.json({
    error: t("读取任务改动失败：{error}", { error: error instanceof Error ? error.message : String(error) }),
    code: "JOB_DIFF_FAILED" as const,
  }, 500);
}

function textResponse(body: string, headers: Record<string, string>, truncated: boolean): Response {
  return new Response(body, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
      ...(truncated ? { [DIFF_TRUNCATED_HEADER]: "1" } : {}),
    },
  });
}

export function mountJobDiffRoutes(app: Hono, runtime: HobRuntime): void {
  // 文件清单 + 汇总；带 ?path=<相对路径> 时给这个文件的 unified patch
  app.get("/api/jobs/:id/diff", async (c) => {
    const job = runtime.store.job(c.req.param("id"));
    if (!job) return c.json({ error: t("任务不存在"), code: "JOB_NOT_FOUND" as const }, 404);
    const path = c.req.query("path");
    try {
      const tree = diffWorktree(job);
      if (path !== undefined) {
        const file = await readJobDiffFile(tree, path);
        return textResponse(file.text, { "x-hob-diff-path": encodeURIComponent(file.path), "x-hob-diff-limit": String(DIFF_FILE_LIMIT) }, file.truncated);
      }
      return c.json(await readJobDiff(tree, job.id), 200, { "cache-control": "no-store" });
    } catch (error) {
      return failed(c, error);
    }
  });

  // 整份 patch：前端「复制 patch」「下载 patch」都走这里
  app.get("/api/jobs/:id/diff.patch", async (c) => {
    const job = runtime.store.job(c.req.param("id"));
    if (!job) return c.json({ error: t("任务不存在"), code: "JOB_NOT_FOUND" as const }, 404);
    try {
      const tree = diffWorktree(job);
      const patch = await readJobDiffPatch(tree);
      return textResponse(patch.text, {
        "content-disposition": `attachment; filename="${job.id}.patch"`,
        "x-hob-diff-limit": String(DIFF_TOTAL_LIMIT),
      }, patch.truncated);
    } catch (error) {
      return failed(c, error);
    }
  });
}
