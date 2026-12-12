import { isAbsolute, relative } from "node:path";
export { clampDuty } from "../../shared/assistant-create.ts";

/** 活动流里的路径：在工作目录下的就显示相对路径。 */
export function showPath(path: string, cwd: string): string {
  if (!path || !cwd || !isAbsolute(path)) return path;
  const rel = relative(cwd, path);
  return rel && !rel.startsWith("..") ? rel : path;
}

/**
 * 模型服务的报错压成一句：「my-proxy API error (429): {"message":"…"}」→「模型服务返回 429：…」。
 * 自动重试会在前面加上服务商（`gpt: …`），这里保留它，用户知道该去查哪一家。
 */
export function briefModelError(raw: string | undefined): string {
  if (!raw) return "模型服务出错";
  const prefixed = raw.match(/^([a-z0-9][a-z0-9._-]{0,40}):\s+(.+)$/is);
  const provider = prefixed && !/^(?:error|typeerror|apierror|request|fetch|network|http)$/i.test(prefixed[1]) ? prefixed[1] : undefined;
  const text = provider ? prefixed![2]! : raw;
  const code = text.match(/\((\d{3})\)/)?.[1];
  const detail = text.match(/"message"\s*:\s*"([^"]+)"/)?.[1] ?? text.replace(/\s+/g, " ");
  const short = detail.length > 120 ? `${detail.slice(0, 119)}…` : detail;
  const brief = code ? `模型服务返回 ${code}：${short}` : short;
  return provider ? `${provider}：${brief}` : brief;
}
