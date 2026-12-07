// Tavily 搜索（远程 MCP 版）：Hob 内置联网搜索的 tavily 通道走这里。
//
// 背景：服务端同时提供 Tavily 兼容 HTTP 接口和 MCP 接口，但 HTTP 接口在本机
// 调用时会在鉴权后挂住（长时间无响应），MCP 接口正常（初始化约 1s、搜索约 6s）。
// 所以这里用 Streamable HTTP MCP 协议直接调 tools/call。
//
// 协议要点：POST JSON-RPC，Accept 必须同时带 application/json 和 text/event-stream；
// 响应是 SSE（data: 行）；initialize 返回的 mcp-session-id 要在后续请求里带上；
// initialize 之后要发一条 notifications/initialized 通知（无 id，服务端可能回空体）。

export interface McpSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface McpSearchResponse {
  query: string;
  results: McpSearchResultItem[];
}

export const DEFAULT_TAVILY_MCP_URL = "https://search.diecast.cloud/mcp";
const PROTOCOL_VERSION = "2025-06-18";
const SESSION_TTL_MS = 10 * 60 * 1000;

interface Session {
  id: string;
  at: number;
}

/** 按「地址 + 令牌」缓存会话，省掉每次搜索都 initialize。 */
const sessions = new Map<string, Session>();

function headersFor(apiKey: string, sessionId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${apiKey}`,
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  return headers;
}

/** 从 SSE 或纯 JSON 响应里取出 JSON-RPC 消息。 */
function parseMessage(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    try {
      return JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }
  let found: Record<string, unknown> | undefined;
  for (const line of trimmed.split("\n")) {
    const value = line.startsWith("data:") ? line.slice(5).trim() : "";
    if (!value || value === "[DONE]") continue;
    try {
      found = JSON.parse(value) as Record<string, unknown>;
    } catch {
      /* 忽略非 JSON 的事件行 */
    }
  }
  return found;
}

async function rpc(
  url: string,
  apiKey: string,
  payload: Record<string, unknown>,
  sessionId: string | undefined,
  signal: AbortSignal,
): Promise<{ message: Record<string, unknown>; sessionId?: string }> {
  const res = await fetch(url, {
    method: "POST",
    headers: headersFor(apiKey, sessionId),
    body: JSON.stringify(payload),
    signal,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`搜索服务返回 ${res.status}：${text.slice(0, 200)}`);
  }
  const nextSession = res.headers.get("mcp-session-id") ?? sessionId;
  const message = parseMessage(text);
  if (!message) throw new Error("搜索服务返回了空响应。");
  return { message, sessionId: nextSession };
}

async function notify(
  url: string,
  apiKey: string,
  sessionId: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: headersFor(apiKey, sessionId),
    body: JSON.stringify(payload),
    signal,
  });
  await res.text().catch(() => "");
}

async function ensureSession(url: string, apiKey: string, signal: AbortSignal): Promise<string> {
  const key = `${url}\n${apiKey}`;
  const cached = sessions.get(key);
  if (cached && Date.now() - cached.at < SESSION_TTL_MS) return cached.id;

  const { message, sessionId } = await rpc(
    url,
    apiKey,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "hob", version: "1" },
      },
    },
    undefined,
    signal,
  );
  if (message.error) throw new Error(`搜索服务初始化失败：${JSON.stringify(message.error)}`);
  if (!sessionId) throw new Error("搜索服务没有返回会话 id。");
  await notify(url, apiKey, sessionId, { jsonrpc: "2.0", method: "notifications/initialized" }, signal);
  sessions.set(key, { id: sessionId, at: Date.now() });
  return sessionId;
}

function parseSearchPayload(text: string): McpSearchResultItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("搜索服务返回的内容不是 JSON。");
  }
  const results = (parsed as { results?: unknown })?.results;
  if (!Array.isArray(results)) return [];
  return results
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => ({
      title: typeof item.title === "string" ? item.title : "",
      url: typeof item.url === "string" ? item.url : "",
      snippet: typeof item.content === "string" ? item.content : "",
    }));
}

/** 创建走远程 MCP 的 tavily 搜索提供者，形状和内置 provider 一致（search 方法）。 */
export function createTavilyMcpProvider(apiKey: string, baseUrl?: string) {
  const url = (baseUrl ?? "").trim() || DEFAULT_TAVILY_MCP_URL;
  return {
    name: "tavily",
    label: "Tavily",
    async search(query: string, maxResults: number, signal?: AbortSignal): Promise<McpSearchResponse> {
      if (!apiKey.trim()) throw new Error("未配置 Tavily 搜索令牌。");
      const abort = signal ?? AbortSignal.timeout(45_000);
      let sessionId = await ensureSession(url, apiKey, abort);
      let message: Record<string, unknown>;
      try {
        ({ message } = await rpc(
          url,
          apiKey,
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "tavily_search", arguments: { query, max_results: maxResults } },
          },
          sessionId,
          abort,
        ));
      } catch (error) {
        // 会话过期（401/404）时重建一次
        sessions.delete(`${url}\n${apiKey}`);
        sessionId = await ensureSession(url, apiKey, abort);
        ({ message } = await rpc(
          url,
          apiKey,
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "tavily_search", arguments: { query, max_results: maxResults } },
          },
          sessionId,
          abort,
        ));
        if (!message) throw error;
      }
      if (message.error) throw new Error(`搜索失败：${JSON.stringify(message.error)}`);
      const result = message.result as { content?: Array<{ text?: unknown }> } | undefined;
      const text = result?.content?.find((item) => typeof item?.text === "string")?.text;
      if (typeof text !== "string") throw new Error("搜索服务没有返回内容。");
      return { query, results: parseSearchPayload(text) };
    },
  };
}
