// 上下文用量的估算与压缩统计：只读会话条目，不打开会话、不调模型。
// 估算方式故意做得简单可核对：中日韩文字一字算 1 token，其余按 4 字符 1 token。
// 它不是模型自己报的计数，只用来给用户看个大概（界面上要标明「估算」）。
import { buildContextEntries, sessionEntryToContextMessages, type SessionEntry } from "@earendil-works/pi-coding-agent";

/** 图片按固定值算：真实 token 数随分辨率变，这里只求量级对。 */
const IMAGE_TOKENS = 1024;

const CJK = /[\u2e80-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff00-\uffef]/;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  const chars = [...text];
  let cjk = 0;
  for (const char of chars) if (CJK.test(char)) cjk += 1;
  return cjk + Math.ceil((chars.length - cjk) / 4);
}

/** 一条消息里的文字部分：字符串正文、文本块、思考、工具调用的名字和参数。 */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (!block || typeof block !== "object") continue;
    const value = block as Record<string, unknown>;
    if (typeof value.text === "string") parts.push(value.text);
    else if (typeof value.thinking === "string") parts.push(value.thinking);
    else if (value.type === "toolCall") parts.push(`${typeof value.name === "string" ? value.name : ""} ${JSON.stringify(value.arguments ?? {})}`);
  }
  return parts.join("\n");
}

/** 一条模型可见消息的估算 token 数（图片只数个数，不算 base64 正文）。 */
export function messageTokens(message: unknown): number {
  if (!message || typeof message !== "object") return 0;
  const record = message as Record<string, unknown>;
  const content = record.content;
  const images = Array.isArray(content) ? content.filter((block) => (block as { type?: unknown } | null)?.type === "image").length : 0;
  const summary = typeof record.summary === "string" ? record.summary : "";
  return estimateTokens(contentText(content)) + estimateTokens(summary) + images * IMAGE_TOKENS;
}

export interface ContextEstimate {
  /** 上下文里的消息条数（压缩后只算摘要 + 压缩时保留下来的近期消息） */
  messages: number;
  /** 估算的 token 数 */
  estimatedTokens: number;
}

/** 按当前分支（最后一条）算出模型真正看得到的消息条数和估算 token 数。 */
export function estimateContext(entries: SessionEntry[]): ContextEstimate {
  let messages = 0;
  let estimatedTokens = 0;
  for (const entry of buildContextEntries(entries)) {
    for (const message of sessionEntryToContextMessages(entry)) {
      messages += 1;
      estimatedTokens += messageTokens(message);
    }
  }
  return { messages, estimatedTokens };
}

export interface CompactionStats {
  count: number;
  lastAt: string | null;
  lastTokens: number | null;
}

/** 这条会话压过几次、最近一次什么时候、压之前多大。 */
export function compactionStats(entries: SessionEntry[]): CompactionStats {
  const compactions = entries.filter((entry) => entry.type === "compaction");
  const last = compactions.at(-1);
  return {
    count: compactions.length,
    lastAt: last?.timestamp ?? null,
    lastTokens: last ? last.tokensBefore : null,
  };
}

/** 上下文接口的错误：带状态码和稳定 code，HTTP 层照搬。 */
export class ContextError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ContextError";
  }
}
