import type { Context } from "hono";
import { SessionError } from "./sessions.ts";
import type { Item, SendMessageBody } from "../../shared/types.ts";

const REPLAY_MS = 10 * 60_000;
const MAX_RECEIPTS = 1024;

interface MessageRequest {
  text?: unknown;
  files?: unknown;
  quote?: { itemId?: unknown; text?: unknown } | null;
  clientMessageId?: unknown;
  idempotencyKey?: unknown;
  sessionId?: unknown;
}

/** 三个发送接口共用同一份受理逻辑。只有显式带键才算重试，连续两句相同的话各自发送。 */
export function createChatMessageSender() {
  const sending = new Map<string, { payload: string; item: Promise<Item> }>();
  const completed = new Map<string, { payload: string; item: Item; expiresAt: number }>();

  const handle = async (c: Context, conversation: string[], send: (body: SendMessageBody) => Promise<Item>) => {
    const raw = await c.req.json<MessageRequest>().catch(() => null);
    const keys = [c.req.header("Idempotency-Key"), raw?.clientMessageId, raw?.idempotencyKey].filter((key) => key !== undefined);
    if (keys.some((key) => typeof key !== "string" || !key.trim())) return c.json({ error: "幂等键必须是非空字符串" }, 400);
    if (new Set(keys).size > 1) return c.json({ error: "请求中的幂等键不一致" }, 400);

    const text = typeof raw?.text === "string" ? raw.text.trim() : "";
    const files = Array.isArray(raw?.files) ? raw.files.filter((file): file is string => typeof file === "string" && !!file) : [];
    if (!text && !files.length) return c.json({ error: "消息内容为空" }, 400);
    const body: SendMessageBody = { text };
    const quote = raw?.quote;
    if (quote !== undefined) {
      if (typeof quote?.itemId !== "string" || typeof quote?.text !== "string") return c.json({ error: "引用的消息无效：要 itemId 和 text" }, 400);
      body.quote = { itemId: quote.itemId, text: quote.text };
    }
    if (files.length) body.files = files;
    if (raw?.sessionId !== undefined) {
      if (typeof raw.sessionId !== "string" || !raw.sessionId) return c.json({ error: "sessionId 必须是非空字符串" }, 400);
      body.sessionId = raw.sessionId;
      // 幂等键按「哪个会话 + 哪段对话」分开：同一个键发到两段对话是两件事
      conversation = [...conversation, raw.sessionId];
    }
    if (!keys.length) return c.json({ item: await send(body) }, 202);

    // 键和会话分段编码；正文按实际发给助手的字段比较，附件顺序也算在内。
    const key = JSON.stringify([...conversation, keys[0]]);
    const payload = JSON.stringify(body);
    const now = Date.now();
    for (const [id, receipt] of completed) {
      if (receipt.expiresAt > now) break;
      completed.delete(id);
    }
    const previous = sending.get(key) ?? completed.get(key);
    if (previous) {
      if (previous.payload !== payload) return c.json({ error: "同一幂等键已用于不同的消息" }, 409);
      const item = await previous.item;
      c.header("Idempotency-Replayed", "true");
      return c.json({ item }, 200);
    }

    const pending = send(body);
    sending.set(key, { payload, item: pending });
    try {
      const item = await pending;
      // 只淘汰已完成的回执。在途请求一直共用原 Promise，出错后立即放行重试。
      if (completed.size >= MAX_RECEIPTS) completed.delete(completed.keys().next().value!);
      completed.set(key, { payload, item, expiresAt: Date.now() + REPLAY_MS });
      return c.json({ item }, 202);
    } finally {
      sending.delete(key);
    }
  };

  return async (c: Context, conversation: string[], send: (body: SendMessageBody) => Promise<Item>) => {
    try {
      return await handle(c, conversation, send);
    } catch (error) {
      // 会话不存在 / 已归档：按接口约定回 404 / 409，不当成服务器错误
      if (error instanceof SessionError) return c.json({ error: error.message, code: error.code }, error.status as 400);
      throw error;
    }
  };
}
