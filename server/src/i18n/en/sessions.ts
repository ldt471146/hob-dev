import type { TranslationEntry } from "../../../../shared/i18n-en.ts";
/** English translations for the session HTTP routes (multiple conversations per assistant). */
export const sessionRoutesEn: Record<string, TranslationEntry> = {
  "缺少会话写入标记，请求被拒绝。": "Missing the conversation write marker; request rejected.",
  "写入来源不对，请求被拒绝。": "Wrong request origin; request rejected.",
  "请求体必须是 JSON 对象。": "The request body must be a JSON object.",
  "标题必须是字符串。": "The title must be a string.",
  "会话 id 不合法。": "Invalid conversation id.",
};
