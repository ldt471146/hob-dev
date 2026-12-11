import type { TranslationEntry } from "../../../../shared/i18n-en.ts";
/** English translations for the single-chat session picker (multiple conversations per assistant). */
export const sessionsEn: Record<string, TranslationEntry> = {
  "会话": "Conversations",
  "切换会话": "Switch conversation",
  "新建会话": "New conversation",
  "会话列表": "Conversation list",
  "会话名": "Conversation name",
  "会话名不能为空。": "The conversation name can’t be empty.",
  "默认会话": "Default",
  "已归档": "Archived",
  "已归档 {n}": "Archived ({n})",
  "归档": "Archive",
  "确认归档": "Archive it",
  "归档后只能翻看，不能再发消息。": "Once archived, you can read it but can’t send messages to it.",
  "还没有会话。": "No conversations yet.",
  "还没有消息": "No messages yet",
  "正在回复…": "Replying…",
  "{n} 条消息 · {time}": { one: "{n} message · {time}", other: "{n} messages · {time}" },
  "新建的会话从空白开始，助手的记忆和技能仍与其他会话共享。": "A new conversation starts empty; the assistant’s memory and skills are still shared with its other conversations.",
  "这是一个新的空白会话。助手的记忆和技能仍与其他会话共享。": "This is a new, empty conversation. The assistant’s memory and skills are still shared with its other conversations.",
  "这个会话已归档": "This conversation is archived",
  "只能翻看，不能再发消息。要接着聊就新建一个会话。": "You can read it but can’t send messages. Start a new conversation to keep talking.",
};
