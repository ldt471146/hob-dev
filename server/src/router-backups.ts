// 本地数据备份与恢复的 HTTP 接口：列出 / 手动备份 / 改设置 / 一键恢复。
// 写操作沿用 Cookie + 自定义请求头 + 同源校验，和清理、人格、分享包同一套守卫。
import type { Hono } from "hono";
import type { Context } from "hono";
import { BACKUP_RESTORE_CONFIRM, BACKUP_WRITE_HEADER, BACKUP_WRITE_HEADER_VALUE } from "../../shared/backups.ts";
import { t } from "../../shared/i18n.ts";
import { writeGuard } from "./router-write-guard.ts";
import { BackupError, backupRuntimeBusy, canAutoRestart, createBackup, isRestoreLocked, listBackups, restoreBackup, updateBackupSettings } from "./backups.ts";
import type { HobRuntime } from "./runtime.ts";

export { BACKUP_WRITE_HEADER, BACKUP_WRITE_HEADER_VALUE };

const NO_STORE = { "cache-control": "no-store" };
type FailStatus = 400 | 404 | 409 | 500 | 503;

function fail(c: Context, status: FailStatus, code: string, error: string): Response {
  return c.json({ error, code }, status, NO_STORE);
}

function guard(c: Context): Response | null {
  return writeGuard(c, {
    header: BACKUP_WRITE_HEADER,
    value: BACKUP_WRITE_HEADER_VALUE,
    code: "BACKUP_FORBIDDEN",
    missingMessage: t("缺少备份写入标记，请求被拒绝。"),
    originMessage: t("写入来源不对，请求被拒绝。"),
  });
}

function failure(c: Context, error: unknown): Response {
  if (error instanceof BackupError) return fail(c, error.status as FailStatus, error.code, error.message);
  console.error("备份操作失败：", error);
  return fail(c, 500, "BACKUP_FAILED", t("备份操作失败：{error}", { error: error instanceof Error ? error.message : String(error) }));
}

export function mountBackupRoutes(app: Hono, runtime: HobRuntime, options: { restart?: () => void; restartMode?: boolean } = {}): void {
  app.get("/api/backups", async (c) => {
    try { return c.json(await listBackups(runtime.home), 200, NO_STORE); }
    catch (error) { return failure(c, error); }
  });

  app.post("/api/backups", async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    if (isRestoreLocked(runtime.home)) return fail(c, 503, "BACKUP_PENDING_RESTART", t("恢复已完成，重启 Hob 前不能继续写入。"));
    if (backupRuntimeBusy(runtime)) return fail(c, 409, "BACKUP_RUNTIME_BUSY", t("有任务或助手正在运行，请等它们结束后再备份。"));
    try { return c.json({ backup: await createBackup(runtime.home, "manual") }, 201, NO_STORE); }
    catch (error) { return failure(c, error); }
  });

  app.put("/api/backups/settings", async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    if (isRestoreLocked(runtime.home)) return fail(c, 503, "BACKUP_PENDING_RESTART", t("恢复已完成，重启 Hob 前不能继续写入。"));
    const body = await c.req.json().catch(() => null) as { retentionCount?: unknown; dailyTime?: unknown } | null;
    if (!body || !Number.isInteger(body.retentionCount)) return fail(c, 400, "BACKUP_BAD_RETENTION", t("保留份数必须是 1 到 365 的整数。"));
    if (body.dailyTime !== undefined && typeof body.dailyTime !== "string") return fail(c, 400, "BACKUP_BAD_TIME", t("每日备份时间必须是 HH:mm 格式的本地时间。"));
    try {
      const current = (await listBackups(runtime.home)).settings;
      const settings = await updateBackupSettings(runtime.home, body.retentionCount as number, (body.dailyTime as string | undefined) ?? current.dailyTime);
      return c.json({ settings }, 200, NO_STORE);
    } catch (error) { return failure(c, error); }
  });

  app.post("/api/backups/:id/restore", async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    if (isRestoreLocked(runtime.home)) return fail(c, 409, "BACKUP_RESTORE_BUSY", t("已有恢复正在进行，或恢复后等待重启。"));
    const body = await c.req.json().catch(() => null) as { confirm?: unknown } | null;
    if (body?.confirm !== BACKUP_RESTORE_CONFIRM) return fail(c, 400, "BACKUP_CONFIRM_REQUIRED", t("恢复前必须确认：body 里写 confirm: \"restore\"。"));
    try {
      const result = await restoreBackup(runtime, c.req.param("id"), {
        onRestart: options.restart ?? (() => {
          // Electron 子进程：告诉父进程这次退出是为了重启；其余（systemd/Docker/pm2）直接退出由守护拉起
          if (typeof process.send === "function") process.send({ type: "hob:restart-after-backup" });
          else process.exit(0);
        }),
        restartMode: options.restartMode ?? canAutoRestart(),
      });
      return c.json({ ok: true, ...result }, 200, NO_STORE);
    } catch (error) { return failure(c, error); }
  });
}
