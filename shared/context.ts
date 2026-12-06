// 助手上下文的接口契约：看用量、手动整理（压缩）、清空（可留一条摘要）。
// 前后端共用一份类型；写操作的自定义请求头也放这里，免得两边写错。
export const CONTEXT_WRITE_HEADER = "X-Hob-Context-Request";
export const CONTEXT_WRITE_HEADER_VALUE = "1";

/** 清空上下文要带的确认串：破坏性操作，请求体没带这个直接 400。 */
export const CONTEXT_RESET_CONFIRM = "reset";

/** 当前对话模型（界面显示「占 200k 的多少」用）。 */
export interface ContextModelInfo {
  ref: string;
  name: string;
  /** 模型的上下文窗口；注册表里没写就是 null */
  contextWindow: number | null;
}

/** GET /api/assistants/:id/context 的响应体，也是压缩 / 清空之后返回的最新用量。 */
export interface ContextUsage {
  assistantId: string;
  /** 助手话题（单聊没有这个字段） */
  topicId?: string;
  /** 上下文里的消息条数：压缩后只算摘要 + 压缩时保留下来的近期消息 */
  messages: number;
  /** 估算的上下文 token 数（中文一字算 1，其余 4 字符算 1） */
  estimatedTokens: number;
  /** 这个数是估算的，不是模型自己报的计数 */
  estimated: true;
  /** 占上下文窗口的百分比（0-100，一位小数）；不知道窗口或没有模型时是 null */
  percent: number | null;
  /** 当前对话模型；一个可用的都没有时是 null */
  model: ContextModelInfo | null;
  /** 这条会话压缩过几次（会话文件里 compaction 条目的数量） */
  compactionCount: number;
  /** 最近一次压缩的时间（ISO） */
  lastCompactedAt: string | null;
  /** 最近一次压缩前的 token 数（模型当时报的，不是估算） */
  lastCompactedTokens: number | null;
  /** 助手正在回复：这时不能整理、也不能清空 */
  busy: boolean;
  /** 正在整理上下文（自动或手动） */
  compacting: boolean;
}

/** POST /api/assistants/:id/compact 的响应体。 */
export interface CompactContextResult {
  ok: true;
  /** 这次压缩生成的摘要正文（界面上想展示「整理成什么」时用） */
  summary: string;
  /** 压缩前上下文有多大（模型自己的计数） */
  tokensBefore: number;
  /** 压缩后估算的 token 数 */
  estimatedTokensAfter: number;
  /** 压缩后的最新用量 */
  usage: ContextUsage;
}

/** POST /api/assistants/:id/context/reset 的请求体。 */
export interface ResetContextRequest {
  /** 必须是 "reset"，否则 400 */
  confirm?: string;
  /** 默认 true：把之前的要点压成一条摘要留着；false 是彻底清空（模型什么都不记得） */
  keepSummary?: boolean;
  /** 助手话题（单聊不填） */
  topicId?: string;
}

/** POST /api/assistants/:id/context/reset 的响应体。 */
export interface ResetContextResult {
  ok: true;
  /** 是否真的留下了一条摘要（keepSummary 为 true 且确实有内容可留） */
  keptSummary: boolean;
  /** 留下的摘要正文；没留就是 null */
  summary: string | null;
  /** 这次丢掉了多少条消息 */
  removedMessages: number;
  /** 清空后的最新用量 */
  usage: ContextUsage;
}
