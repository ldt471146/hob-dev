import type { Place } from "../../shared/types.ts";
import { normalizeSessionId } from "../../shared/sessions.ts";

/**
 * 从 Job / Approval / CardRecord 等记录取出所在会话（只保留有值的字段）。
 * sessionId 只跟着助手单聊（和群成员）走：助手话题还是老样子，带 topicId 时忽略 sessionId。
 */
export function placeOf(record?: { groupId?: string; topicId?: string; sessionId?: string } | null): Place {
  if (record?.groupId) return { groupId: record.groupId, ...(normalizeSessionId(record.sessionId) ? { sessionId: record.sessionId } : {}) };
  if (record?.topicId) return { topicId: record.topicId };
  const sid = normalizeSessionId(record?.sessionId);
  return sid ? { sessionId: sid } : {};
}

/** 两个地址是不是同一个会话（未填、groupId 相同、topicId 相同、sessionId 相同分别匹配）。 */
export function samePlace(a?: Place | null, b?: Place | null): boolean {
  return (a?.groupId || undefined) === (b?.groupId || undefined)
    && (a?.topicId || undefined) === (b?.topicId || undefined)
    && normalizeSessionId(a?.sessionId) === normalizeSessionId(b?.sessionId);
}

/**
 * 会话键：主对话/单聊是 assistantId，群会话是 `<assistantId>@<gid>`，助手话题是 `<assistantId>@<tid>`。
 * 非默认会话再接一段 `#<sid>`：同一位置的不同会话各自一份内存状态、文件、忙闲和整理标记，互不串。
 */
export function sessionKey(assistantId: string, place?: Place | null): string {
  const scope = place?.groupId || place?.topicId;
  const base = scope ? `${assistantId}@${scope}` : assistantId;
  const sid = place?.topicId ? undefined : normalizeSessionId(place?.sessionId);
  return sid ? `${base}#${sid}` : base;
}

/** 校验话题 ID 合法性（拒绝非字符串、空值、`.`、`..`、`/`、`\\` 等路径别名或穿越字符）。 */
export function isValidTopicId(tid: unknown): tid is string {
  return typeof tid === "string" && Boolean(tid) && tid !== "." && !tid.includes("/") && !tid.includes("\\") && !tid.includes("..");
}

/** 展开成记录上的字段（都不填时返回空对象，不写入 undefined 字段）。 */
export function placeFields(place?: Place | null): Place {
  if (place?.groupId) return { groupId: place.groupId, ...(normalizeSessionId(place.sessionId) ? { sessionId: place.sessionId } : {}) };
  if (place?.topicId) return { topicId: place.topicId };
  const sid = normalizeSessionId(place?.sessionId);
  return sid ? { sessionId: sid } : {};
}
