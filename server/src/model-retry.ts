import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEvent, type AssistantMessageEventStream, type FetchFunction, type Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { t } from "../../shared/i18n.ts";

/** 默认重试次数：第一次失败后再试 3 次（1s、3s、8s）。 */
export const DEFAULT_MAX_RETRIES = 3;
/** 默认第一次重试前等多久。 */
export const DEFAULT_BASE_DELAY_MS = 1000;
/** 服务端给的 Retry-After 最多听多久；再长就放弃这一轮，免得用户干等。 */
export const DEFAULT_MAX_DELAY_MS = 60_000;

/** 重试前告诉界面：第几次、一共几次、这次等多久、上次为什么失败。 */
export interface ModelRetryInfo {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  error: string;
}

export interface ModelRetryOptions {
  /** 每次调用前现读：设置里关掉就立刻不再重试。 */
  enabled: () => boolean;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** 测试注入：不真的等。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: (info: ModelRetryInfo) => void;
}

export type ModelErrorKind = "retryable" | "fatal";

const FATAL_STATUS = /(?<![a-z0-9])(?:400|401|403|404|405|413|422)(?![a-z0-9])/i;
const RETRYABLE_STATUS = /(?<![a-z0-9])(?:408|409|425|429|5\d{2})(?![a-z0-9])/i;
const FATAL_TEXT = /invalid[\s_-]*api[\s_-]*key|incorrect[\s_-]*api[\s_-]*key|unauthorized|forbidden|authentication|permission denied|no api key|missing api key|invalid[\s_-]*request|bad request|model not found|does not exist|context[\s_-]*length|maximum context|insufficient[\s_-]*quota|quota exceeded|out of budget|billing|subscription|content policy|safety|unsupported (?:model|parameter)/i;
const RETRYABLE_TEXT = /overloaded|server_busy|servers are currently busy|currently experiencing high demand|model is at capacity|rate.?limit|too many requests|service.?(?:is.?)?(?:temporarily.?)?unavailable|server.?error|internal.?error|provider.?returned.?(?:an.?)?error|timeout|timed out|etimedout|econnreset|econnrefused|enotfound|eai_again|socket hang up|fetch failed|network.?error|connection.?(?:reset|refused|lost|closed)|terminated|stream (?:ended|disconnected|was interrupted)|premature|unexpected end|no body|empty response/i;

/**
 * 这次模型调用失败值不值得再试。
 * 可恢复：网络、超时、5xx（含 Cloudflare 520–530）、429、空响应。
 * 不可恢复：401/403 鉴权、400/422 参数、额度用尽、上下文超限——再试也不会好。
 * 不认识的错误按不可恢复处理，避免在确定性错误上白等。
 */
export function classifyModelError(raw: string | undefined): ModelErrorKind {
  const text = (raw ?? "").trim();
  if (!text) return "retryable";
  if (FATAL_STATUS.test(text) || FATAL_TEXT.test(text)) return "fatal";
  if (RETRYABLE_STATUS.test(text) || RETRYABLE_TEXT.test(text)) return "retryable";
  return "fatal";
}

/** 解析 Retry-After（秒数或 HTTP 日期）；解析不了返回 undefined。 */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (value === null || value === undefined) return undefined;
  const text = value.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number.parseFloat(text);
    return Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : undefined;
  }
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/**
 * 第 n 次重试前等多久：默认 1s、3s、8s，之后保持 8s；服务端给了 Retry-After 就听它的。
 */
export function retryDelayMs(attempt: number, baseDelayMs = DEFAULT_BASE_DELAY_MS, retryAfterMs?: number, maxDelayMs = DEFAULT_MAX_DELAY_MS): number {
  const cap = Math.max(0, maxDelayMs);
  if (retryAfterMs !== undefined) return Math.min(Math.max(0, retryAfterMs), cap);
  const factors = [1, 3, 8];
  const factor = factors[Math.min(Math.max(1, attempt), factors.length) - 1]!;
  return Math.min(Math.max(0, baseDelayMs) * factor, cap);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emptyUsage(): AssistantMessage["usage"] {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function errorMessage(model: Model<any>, message: string): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: "error",
    errorMessage: message,
    timestamp: Date.now(),
  };
}

function abortedMessage(model: Model<any>): AssistantMessage {
  return { ...errorMessage(model, "Request was aborted"), stopReason: "aborted" };
}

function hasContent(message: AssistantMessage): boolean {
  return message.content.some((block) => block.type === "text" ? block.text.trim().length > 0 : block.type === "toolCall" || block.type === "thinking");
}

function withProvider(provider: string, message: string): string {
  return message.startsWith(`${provider}:`) ? message : `${provider}: ${message}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 记录这次请求有没有遇到 429/5xx 的 Retry-After；各服务商的 SDK 都把 headers 丢掉了，只能从 fetch 层拿。 */
function trackRetryAfter(fetchImpl: FetchFunction, capture: { retryAfterMs?: number }): FetchFunction {
  return async (input, init) => {
    const response = await fetchImpl(input, init);
    if (response.status === 429 || response.status >= 500) {
      const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after-ms"));
      if (retryAfterMs !== undefined) capture.retryAfterMs = retryAfterMs;
      else if (retryAfter !== undefined) capture.retryAfterMs = retryAfter;
    }
    return response;
  };
}

/**
 * 包一层模型请求：可恢复错误自动重试，重试过程通过 onRetry 让界面看见。
 *
 * 只在“还没有吐正文”时重试（HTTP 层失败、空响应）：已经写出来的半截不重来，
 * 否则用户会看到同一段话说两遍，会话里也会留下失败的半截。
 * 重试成功时失败的尝试一条都不落盘；重试全失败才把最后一次错误交出去。
 */
export function retryModelCall(stream: StreamFn, options: ModelRetryOptions): StreamFn {
  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const wait = options.sleep ?? sleep;
  return (model, context, request) => {
    const output = createAssistantMessageEventStream();
    void (async () => {
      let sentStart = false;
      let lastError: string | undefined;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const capture: { retryAfterMs?: number } = {};
        const baseFetch = request?.fetch ?? globalThis.fetch;
        const attemptRequest = baseFetch ? { ...request, fetch: trackRetryAfter(baseFetch, capture) } : request;
        let response: AssistantMessageEventStream;
        let emittedContent = false;
        let result: AssistantMessage | undefined;
        try {
          response = await Promise.resolve(stream(model, context, attemptRequest));
        } catch (error) {
          result = errorMessage(model, messageOf(error));
          response = undefined as never;
        }
        if (response) {
          try {
            for await (const event of response) {
              if (event.type === "start") {
                if (!sentStart) {
                  sentStart = true;
                  output.push(event);
                }
                continue;
              }
              if (event.type === "done" || event.type === "error") {
                result = event.type === "done" ? event.message : event.error;
                break;
              }
              // 只有真的吐出内容才算“说到一半”：text_start / text_delta("") 不算，
              // 空响应才敢重试，已经写出来的正文不重来。
              if (
                (event.type === "text_delta" && event.delta.length > 0) ||
                (event.type === "text_end" && event.content.trim().length > 0) ||
                (event.type === "thinking_delta" && event.delta.length > 0) ||
                (event.type === "thinking_end" && event.content.trim().length > 0) ||
                event.type === "toolcall_start" ||
                event.type === "toolcall_delta" ||
                event.type === "toolcall_end"
              ) emittedContent = true;
              output.push(event);
            }
          } catch (error) {
            result ??= errorMessage(model, messageOf(error));
          }
          if (!result) {
            try {
              result = await response.result();
            } catch (error) {
              result = errorMessage(model, messageOf(error));
            }
          }
        }
        const final = result!;
        if (final.stopReason === "aborted") {
          output.push({ type: "error", reason: "aborted", error: final });
          output.end(final);
          return;
        }
        // 看门狗（retryStalledModel）已经自己重试过一次了：这一条不再重试，也原样交出去，
        // 让 Router 按“无响应”处理（它会写“X 无响应，已停止”而不是“未能回复”）。
        if (final.stopReason === "error" && final.errorMessage === "模型没有响应") {
          output.push({ type: "error", reason: "error", error: final });
          output.end(final);
          return;
        }
        const retryable = final.stopReason === "error" && classifyModelError(final.errorMessage) === "retryable";
        // 工具跑完后的空回复是正常的（比如只点了个表情）；只有一上来就空才当服务商抽风
        const lastRole = context.messages.at(-1)?.role;
        const empty = final.stopReason === "stop" && !hasContent(final) && lastRole !== "toolResult";
        const canRetry = (retryable || empty) && !emittedContent && attempt < maxRetries && options.enabled();
        if (canRetry) {
          lastError = empty ? t("模型返回空响应") : final.errorMessage ?? "模型服务出错";
          const delayMs = retryDelayMs(attempt + 1, baseDelayMs, capture.retryAfterMs, maxDelayMs);
          options.onRetry?.({ attempt: attempt + 1, maxAttempts: maxRetries, delayMs, error: lastError });
          await wait(delayMs, request?.signal);
          if (request?.signal?.aborted) {
            const aborted = abortedMessage(model);
            output.push({ type: "error", reason: "aborted", error: aborted });
            output.end(aborted);
            return;
          }
          continue;
        }
        if (empty) {
          const failed = errorMessage(model, withProvider(model.provider, t("模型返回空响应")));
          output.push({ type: "error", reason: "error", error: failed });
          output.end(failed);
          return;
        }
        if (final.stopReason === "error") {
          const failed: AssistantMessage = { ...final, errorMessage: withProvider(model.provider, final.errorMessage ?? lastError ?? "模型服务出错") };
          output.push({ type: "error", reason: "error", error: failed });
          output.end(failed);
          return;
        }
        output.push({ type: "done", reason: final.stopReason as Exclude<AssistantMessage["stopReason"], "error" | "aborted" | "pending">, message: final });
        output.end(final);
        return;
      }
    })();
    return output;
  };
}
