// 桌面端后端日志：把后端子进程的 stdout/stderr 落到 userData/logs，出问题时能查。
// 超过 5 MB 轮转成 backend.1.log，只保留一份旧的；写之前把常见凭据打码。
import { appendFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { renameSyncWithRetry } from "../../server/src/fs-retry.ts";
import { join } from "node:path";

export const BACKEND_LOG_MAX_BYTES = 5 * 1024 * 1024;

/** 日志里不该出现的凭据：常见的 Key、Bearer、password/token 字段一律打码。 */
export function redactLogText(text: string): string {
  return text
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\b(\s*[:=]\s*)["']?[^\s"',}]{6,}/gi, "$1$2[redacted]");
}

export interface BackendLog {
  readonly path: string;
  write(text: string): void;
}

/**
 * 打开（或新建）<dir>/backend.log。同步写：后端日志量很小，顺序和进程退出都不会丢。
 * 日志写不进去时抛错，由调用方决定要不要继续（日志不能挡住应用启动）。
 */
export function openBackendLog(dir: string, maxBytes = BACKEND_LOG_MAX_BYTES): BackendLog {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "backend.log");
  const previous = join(dir, "backend.1.log");
  const rotate = () => {
    if (!existsSync(path)) return;
    rmSync(previous, { force: true });
    renameSyncWithRetry(path, previous);
  };
  // 上次退出时已经超限（或正好卡在边界）：先轮转，保证这次从空文件开始写
  if (existsSync(path) && statSync(path).size >= maxBytes) rotate();
  return {
    path,
    write(text: string) {
      const clean = redactLogText(text);
      if (!clean) return;
      // 每次现看文件大小：热更新会同时有新旧两个 runner 写同一份日志，不能各记各的
      const size = existsSync(path) ? statSync(path).size : 0;
      if (size > 0 && size + Buffer.byteLength(clean) > maxBytes) rotate();
      appendFileSync(path, clean, { mode: 0o600 });
    },
  };
}
