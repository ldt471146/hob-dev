// 首页「上下文占用」小标记的数据层。
// 接口只有单个助手的用量（GET /api/assistants/:id/context，见 api.ts 的 contextApi），没有批量接口，
// 所以这里自己排队：同一个助手 60 秒内不重复取（切页回来直接用缓存），同时最多发 2 个请求，
// 一次只给最近活跃的几个人取（名单见 home.ts 的 contextWatchIds）。
// 为什么限量：服务端每次都要把整份会话读出来重新估算（readEntries + estimateContext 都是同步的，
// 会占住事件循环），一次进首页发十几个请求等于把服务端堵上一段时间。
import type { ContextUsage } from "../../shared/context.ts";
import { contextApi } from "./api.ts";

/** 到这个占比才显示标记（低于它不占位置）。 */
export const CONTEXT_WARN_PERCENT = 70;
/** 到这个占比换成告警色。 */
export const CONTEXT_BAD_PERCENT = 85;
/** 同一个助手多久之内不重复取。 */
export const CONTEXT_USAGE_TTL_MS = 60_000;
/** 同时最多几个请求在路上。 */
export const CONTEXT_USAGE_CONCURRENCY = 2;

/** 占比的档位：70% 起提醒，85% 起告警；不知道窗口（null）时不提醒。 */
export function contextLevel(percent: number | null | undefined): "" | "warn" | "bad" {
  if (percent === null || percent === undefined || !Number.isFinite(percent)) return "";
  if (percent >= CONTEXT_BAD_PERCENT) return "bad";
  if (percent >= CONTEXT_WARN_PERCENT) return "warn";
  return "";
}

interface Snapshot {
  usage: ContextUsage;
  /** 取到的时间（毫秒） */
  at: number;
}

const cache = new Map<string, Snapshot>();
const inflight = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

/** 用量变了（取回来一批、或者刚整理完）：首页那些标记跟着重画。 */
function emit(): void {
  version += 1;
  for (const listener of listeners) listener();
}

/** useSyncExternalStore 用：订阅缓存变化。 */
export function subscribeContextUsage(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** useSyncExternalStore 用：缓存版本号，变了才重画。 */
export function contextUsageVersion(): number {
  return version;
}

/** 缓存里的用量（不管新旧）：首页标记显示的就是这份，什么时候刷新由 loadContextUsage 决定。 */
export function peekContextUsage(assistantId: string): ContextUsage | undefined {
  return cache.get(assistantId)?.usage;
}

/** 这份是不是 60 秒内取回来的。 */
export function contextUsageFresh(assistantId: string, now = Date.now()): boolean {
  const hit = cache.get(assistantId);
  return Boolean(hit && now - hit.at < CONTEXT_USAGE_TTL_MS);
}

/** 记一份刚拿到的用量（对话详情那张卡读完、整理完、清空完都调，首页标记就不用再取一遍）。 */
export function rememberContextUsage(usage: ContextUsage): void {
  // 话题、群会话的用量不是这条助手主对话的用量：首页标记看的是主对话，别把它们的数字盖上去
  if (usage.topicId || usage.groupId) return;
  cache.set(usage.assistantId, { usage, at: Date.now() });
  emit();
}

/** 作废：不传就全清。 */
export function invalidateContextUsage(assistantId?: string): void {
  if (assistantId) cache.delete(assistantId);
  else cache.clear();
  emit();
}

/**
 * 取这几个助手的用量：跳过 60 秒内取过的和正在取的，并发不超过 2，失败的不吭声（下回再取）。
 * 列表不该因为用量取不到而报错。
 */
export async function loadContextUsage(ids: readonly string[]): Promise<void> {
  const now = Date.now();
  const queue = [...new Set(ids)].filter((id) => !contextUsageFresh(id, now) && !inflight.has(id));
  if (!queue.length) return;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < queue.length) {
      const id = queue[next++];
      if (!id) return;
      inflight.add(id);
      try {
        const usage = await contextApi.usage(id);
        cache.set(id, { usage, at: Date.now() });
        emit();
      } catch {
        // 取不到就先不显示：下回进首页或名单变了再试
      } finally {
        inflight.delete(id);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONTEXT_USAGE_CONCURRENCY, queue.length) }, worker));
}
