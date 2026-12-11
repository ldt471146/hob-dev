// 会话（一个助手单聊里可以有好几段互不串味的对话）的共用契约：元数据、ID 规则、标题规则、写操作请求头。
// 服务端在 server/src/sessions.ts 落盘，界面在 web/src/components/SessionMenu.tsx 用同一份类型。
import type { ItemsPage } from "./types.ts";

/** 系统保留的默认会话 id：迁移前的旧对话、没带 sessionId 的老客户端都落在这里，永远不重用。 */
export const DEFAULT_SESSION_ID = "default";

/** 新建会话的标题最长多少个字符（按 Unicode 字符数算，不是字节）。 */
export const SESSION_TITLE_MAX = 32;

/** 会话写操作的请求头：和上下文 / 分类 / 分享包一样，Cookie 之外再要一个自定义头，挡跨站表单。 */
export const SESSION_WRITE_HEADER = "X-Hob-Session-Request";
export const SESSION_WRITE_HEADER_VALUE = "1";

/** 会话错误码：前端按 code 判断「不存在」「已归档」「不能删默认会话」。 */
export const SESSION_ERROR_CODES = {
  notFound: "SESSION_NOT_FOUND",
  invalid: "SESSION_INVALID_ID",
  archived: "SESSION_ARCHIVED",
  defaultProtected: "SESSION_DEFAULT_PROTECTED",
  badTitle: "SESSION_BAD_TITLE",
  busy: "SESSION_BUSY",
  forbidden: "SESSION_FORBIDDEN",
  failed: "SESSION_FAILED",
} as const;

/** 一个会话在界面上的样子。 */
export interface SessionMeta {
  /** `default` 或服务端生成的 `s-…`（不透明、不含助手名和路径） */
  id: string;
  /** 创建时给的空标题、首条消息自动取的短标题，或者用户手动改的名字 */
  title: string;
  /** UTC ISO */
  createdAt: string;
  /** 最后一条可见消息的时间（UTC ISO）；还没有消息时等于 createdAt */
  updatedAt: string;
  /** 这段对话里用户和助手说过的话的条数（卡片、任务、事件不算） */
  messageCount: number;
  /** 是不是这个位置的默认会话（旧客户端不带 sessionId 时落在这里） */
  isDefault: boolean;
  /** 归档时间（软删除）：有值就不能再往里发消息，但历史还在、还能翻看 */
  archivedAt?: string;
  /** 用户手动改过标题：之后不再按首条消息自动改名 */
  titleLocked?: boolean;
  /** 已经按首条消息自动取过标题：只取一次，之后固定 */
  autoTitled?: boolean;
  /** 这段会话此刻正在回复（列表接口现算，不落盘） */
  busy?: boolean;
}

/** 一个上下文位置（助手单聊 / 群里的某个成员）的会话索引，落盘成一份原子 JSON。 */
export interface SessionRegistry {
  version: 1;
  /** 不带 sessionId 的请求落到哪个会话；索引里至少有一个可用的默认会话 */
  defaultSessionId: string;
  sessions: SessionMeta[];
}

/** 上下文容器身份：不带 groupId 是助手单聊，带 groupId 是群里的这个成员（群那半见阶段 3）。 */
export interface SessionScope {
  assistantId: string;
  groupId?: string;
}

/** GET /api/assistants/:id/sessions 的响应体。currentSessionId 只由界面/地址决定，接口不改它。 */
export interface SessionList {
  sessions: SessionMeta[];
  defaultSessionId: string;
}

/** GET …/sessions/:sid/items 的响应体：在普通分页外面带上这是哪个会话。 */
export interface SessionItemsPage extends ItemsPage {
  sessionId: string;
}

/** 新建会话的请求体（标题可选）。 */
export interface CreateSessionBody {
  title?: string;
}

/** 改名的请求体。 */
export interface RenameSessionBody {
  title?: string;
}

/** 合法的 sessionId：`default`，或者 `s-` 加 6~40 位小写字母数字。挡路径穿越和伪造 id。 */
const SESSION_ID = /^s-[a-z0-9]{6,40}$/;

export function isValidSessionId(id: unknown): id is string {
  return id === DEFAULT_SESSION_ID || (typeof id === "string" && SESSION_ID.test(id));
}

/** 空、undefined 和 `default` 都算「没指定会话」：老客户端和默认会话走同一条路。 */
export function normalizeSessionId(id: string | null | undefined): string | undefined {
  if (!id || id === DEFAULT_SESSION_ID) return undefined;
  return id;
}

export function isDefaultSessionId(id: string | null | undefined): boolean {
  return normalizeSessionId(id) === undefined;
}

/** 标题规整：折叠空白、去掉首尾空白、按 Unicode 字符截到 32 个。空标题返回空串（调用方报 400）。 */
export function cleanSessionTitle(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return Array.from(flat).slice(0, SESSION_TITLE_MAX).join("");
}

/**
 * 没给标题时的默认名：「12 月 11 日 14:32」。
 * 时区跟着设置里的 general.timezone，和界面上其他时间一致；时区不合法就退回 UTC，不抛错。
 */
export function fallbackSessionTitle(at: Date, timeZone?: string): string {
  const parts = (zone?: string) => {
    try {
      return new Intl.DateTimeFormat("zh-CN", {
        ...(zone ? { timeZone: zone } : {}),
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }).formatToParts(at);
    } catch {
      return undefined;
    }
  };
  const value = (list: Intl.DateTimeFormatPart[] | undefined, type: string) => list?.find((part) => part.type === type)?.value ?? "";
  const list = parts(timeZone) ?? parts(undefined)!;
  const month = value(list, "month");
  const day = value(list, "day");
  const hour = value(list, "hour");
  const minute = value(list, "minute");
  return `${month} 月 ${day} 日 ${hour}:${minute}`;
}
