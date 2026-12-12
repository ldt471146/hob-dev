import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, type AssistantMessage, type AssistantMessageEventStream } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { classifyModelError, parseRetryAfter, retryDelayMs, retryModelCall, type ModelRetryOptions } from "../src/model-retry.ts";

const context = { messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "你好" }], timestamp: Date.now() }] };

const USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

function errorStream(message: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const partial: AssistantMessage = {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "fake",
    model: "fake-1",
    usage: USAGE,
    stopReason: "pending",
    timestamp: Date.now(),
  };
  const error: AssistantMessage = { ...partial, stopReason: "error", errorMessage: message };
  stream.push({ type: "start", partial });
  stream.push({ type: "error", reason: "error", error });
  stream.end(error);
  return stream;
}

function textStream(model: { api: string; provider: string; id: string }, text: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const partial: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: USAGE,
    stopReason: "pending",
    timestamp: Date.now(),
  };
  const message: AssistantMessage = { ...partial, content: [{ type: "text", text }], stopReason: "stop" };
  stream.push({ type: "start", partial });
  stream.push({ type: "text_start", contentIndex: 0, partial });
  stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: { ...partial, content: [{ type: "text", text }] } });
  stream.push({ type: "text_end", contentIndex: 0, content: text, partial: { ...partial, content: [{ type: "text", text }] } });
  stream.push({ type: "done", reason: "stop", message });
  stream.end(message);
  return stream;
}

function fakeModel() {
  return { id: "fake-1", api: "openai-completions", provider: "fake", baseUrl: "http://fake", contextWindow: 1000, maxTokens: 100, input: ["text"] } as any;
}

function wrapper(stream: any, overrides: Partial<ModelRetryOptions> = {}) {
  const sleeps: number[] = [];
  const retries: { attempt: number; maxAttempts: number; delayMs: number; error: string }[] = [];
  const retryStream = retryModelCall(stream, {
    enabled: () => true,
    maxRetries: 2,
    baseDelayMs: 1,
    sleep: async (ms) => { sleeps.push(ms); },
    onRetry: (info) => retries.push(info),
    ...overrides,
  });
  return { retryStream, sleeps, retries };
}

describe("模型错误分类", () => {
  it.each([
    "my-gateway API error (521): no body",
    "521 status code (no body)",
    "502 Bad Gateway",
    "500 Internal Server Error",
    "503 Service Unavailable",
    "504 Gateway Timeout",
    "520 status code (no body)",
    "524 status code (no body)",
    "529 status code (no body)",
    "429 status code (no body)",
    "408 Request Timeout",
    "409 Conflict",
    "fetch failed",
    "socket hang up",
    "read ECONNRESET",
    "connect ETIMEDOUT",
    "stream ended without a terminal event",
    "The service is temporarily unavailable",
  ])("可恢复：%s", (message) => {
    expect(classifyModelError(message)).toBe("retryable");
  });

  it.each([
    "401 status code (no body)",
    "403 status code (no body)",
    "400 status code (no body)",
    "404 status code (no body)",
    "422 Unprocessable Entity",
    "Invalid API key",
    "invalid_api_key",
    "Incorrect API key provided",
    "unauthorized",
    "forbidden",
    "insufficient_quota",
    "quota exceeded",
    "context length exceeded",
    "maximum context length is 128000 tokens",
    "model not found",
    "invalid_request_error",
  ])("不可恢复：%s", (message) => {
    expect(classifyModelError(message)).toBe("fatal");
  });

  it("没有错误信息时当作可重试（空响应/未知错误）", () => {
    expect(classifyModelError(undefined)).toBe("retryable");
    expect(classifyModelError("")).toBe("retryable");
  });

  it("400 里的 4000 不会被当成状态码", () => {
    expect(classifyModelError("request id 4000123 failed")).toBe("fatal");
  });
});

describe("Retry-After", () => {
  it("秒数", () => {
    expect(parseRetryAfter("5")).toBe(5000);
    expect(parseRetryAfter("0")).toBe(0);
    expect(parseRetryAfter("1.5")).toBe(1500);
  });

  it("HTTP 日期", () => {
    const now = Date.parse("2026-12-12T12:00:00Z");
    expect(parseRetryAfter("Sat, 12 Dec 2026 12:00:03 GMT", now)).toBe(3000);
    expect(parseRetryAfter("Sat, 12 Dec 2026 11:59:00 GMT", now)).toBe(0);
  });

  it("无效值", () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("later")).toBeUndefined();
  });
});

describe("退避时间", () => {
  it("按 1s、3s、8s 递增", () => {
    expect(retryDelayMs(1, 1000)).toBe(1000);
    expect(retryDelayMs(2, 1000)).toBe(3000);
    expect(retryDelayMs(3, 1000)).toBe(8000);
    expect(retryDelayMs(4, 1000)).toBe(8000);
  });

  it("Retry-After 优先", () => {
    expect(retryDelayMs(1, 1000, 5000)).toBe(5000);
  });

  it("有上限", () => {
    expect(retryDelayMs(1, 1000, 120_000, 60_000)).toBe(60_000);
  });
});

describe("模型调用自动重试", () => {
  it("521 连续两次失败后第三次成功：只发一次 start，结果是成功那条", async () => {
    const model = fakeModel();
    let calls = 0;
    const stream = () => {
      calls += 1;
      return calls < 3 ? errorStream("521 status code (no body)") : textStream(model, "好了");
    };
    const { retryStream, sleeps, retries } = wrapper(stream);
    const response = await retryStream(model, context, {});
    const events = [];
    for await (const event of response) events.push(event);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([1, 3]);
    expect(retries.map((r) => r.attempt)).toEqual([1, 2]);
    expect(events.filter((event) => event.type === "start")).toHaveLength(1);
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect((await response.result()).content).toEqual([{ type: "text", text: "好了" }]);
  });

  it("重试全失败：返回最后一次错误，带服务商", async () => {
    const model = fakeModel();
    const { retryStream, sleeps } = wrapper(() => errorStream("521 status code (no body)"));
    const response = await retryStream(model, context, {});
    for await (const _event of response) { /* 消费流 */ }
    expect(sleeps).toEqual([1, 3]);
    expect(await response.result()).toMatchObject({ stopReason: "error", errorMessage: "fake: 521 status code (no body)" });
  });

  it("鉴权失败不重试", async () => {
    const model = fakeModel();
    let calls = 0;
    const { retryStream, sleeps } = wrapper(() => {
      calls += 1;
      return errorStream("401 status code (no body)");
    });
    const response = await retryStream(model, context, {});
    for await (const _event of response) { /* 消费流 */ }
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(await response.result()).toMatchObject({ stopReason: "error", errorMessage: "fake: 401 status code (no body)" });
  });

  it("429 按 Retry-After 等", async () => {
    const model = fakeModel();
    let calls = 0;
    const fetches: string[] = [];
    const fakeFetch = async () => {
      fetches.push("fetch");
      return new Response("no", { status: 429, headers: { "retry-after": "5" } });
    };
    const stream = async (m: any, _c: any, options: any) => {
      calls += 1;
      await options.fetch("http://fake/v1/chat/completions", {});
      return calls === 1 ? errorStream("429 status code (no body)") : textStream(m, "好了");
    };
    const { retryStream, sleeps } = wrapper(stream);
    const response = await retryStream(model, context, { fetch: fakeFetch as any });
    for await (const _event of response) { /* 消费流 */ }
    expect(calls).toBe(2);
    expect(fetches).toHaveLength(2);
    expect(sleeps).toEqual([5000]);
    expect((await response.result()).content).toEqual([{ type: "text", text: "好了" }]);
  });

  it("空响应重试", async () => {
    const model = fakeModel();
    let calls = 0;
    const stream = () => {
      calls += 1;
      return calls === 1 ? textStream(model, "") : textStream(model, "有内容了");
    };
    const { retryStream, sleeps } = wrapper(stream);
    const response = await retryStream(model, context, {});
    for await (const _event of response) { /* 消费流 */ }
    expect(calls).toBe(2);
    expect(sleeps).toEqual([1]);
    expect((await response.result()).content).toEqual([{ type: "text", text: "有内容了" }]);
  });

  it("已经吐了正文再断：不重试，不重复正文", async () => {
    const model = fakeModel();
    let calls = 0;
    const stream = () => {
      calls += 1;
      const out = createAssistantMessageEventStream();
      const partial: AssistantMessage = {
        role: "assistant",
        content: [{ type: "text", text: "半截" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: USAGE,
        stopReason: "pending",
        timestamp: Date.now(),
      };
      const error: AssistantMessage = { ...partial, stopReason: "error", errorMessage: "521 status code (no body)" };
      out.push({ type: "start", partial });
      out.push({ type: "text_start", contentIndex: 0, partial });
      out.push({ type: "text_delta", contentIndex: 0, delta: "半截", partial });
      out.push({ type: "error", reason: "error", error });
      out.end(error);
      return out;
    };
    const { retryStream, sleeps } = wrapper(stream);
    const response = await retryStream(model, context, {});
    const events = [];
    for await (const event of response) events.push(event);
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(events.filter((event) => event.type === "text_delta")).toHaveLength(1);
    expect(await response.result()).toMatchObject({ stopReason: "error", errorMessage: "fake: 521 status code (no body)" });
  });

  it("开关关掉时不重试", async () => {
    const model = fakeModel();
    let calls = 0;
    const { retryStream, sleeps } = wrapper(() => {
      calls += 1;
      return errorStream("521 status code (no body)");
    }, { enabled: () => false });
    const response = await retryStream(model, context, {});
    for await (const _event of response) { /* 消费流 */ }
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(await response.result()).toMatchObject({ stopReason: "error", errorMessage: "fake: 521 status code (no body)" });
  });

  it("用户中止不重试", async () => {
    const model = fakeModel();
    let calls = 0;
    const { retryStream, sleeps } = wrapper(() => {
      calls += 1;
      const out = createAssistantMessageEventStream();
      const aborted: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: USAGE,
        stopReason: "aborted",
        errorMessage: "Request was aborted",
        timestamp: Date.now(),
      };
      out.push({ type: "start", partial: { ...aborted, stopReason: "pending" } });
      out.push({ type: "error", reason: "aborted", error: aborted });
      out.end(aborted);
      return out;
    });
    const response = await retryStream(model, context, {});
    for await (const _event of response) { /* 消费流 */ }
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(await response.result()).toMatchObject({ stopReason: "aborted" });
  });

  it("和假服务商一起用：错误后重试成功", async () => {
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "521 status code (no body)" }),
      fauxAssistantMessage("接着做完了。"),
    ]);
    const { retryStream } = wrapper(faux.provider.streamSimple.bind(faux.provider), { maxRetries: 2, baseDelayMs: 1 });
    const response = await retryStream(faux.getModel(), context, {});
    for await (const _event of response) { /* 消费流 */ }
    expect(faux.state.callCount).toBe(2);
    expect((await response.result()).content).toEqual([{ type: "text", text: "接着做完了。" }]);
  });
});
