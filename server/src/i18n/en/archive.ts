// 归档回收站接口（server/src/router-archive.ts）的界面词条。
import type { TranslationEntry } from "../../../../shared/i18n-en.ts";

export const archiveEn: Record<string, TranslationEntry> = {
  "缺少回收站写入标记，请求被拒绝。": "The recycle-bin write marker is missing — request refused.",
  "写入来源不对，请求被拒绝。": "Wrong request origin; request rejected.",
  "归档条目标识无效。": "Invalid archive entry id.",
  "归档条目不存在。": "This archive entry doesn't exist.",
  "归档档案中的 id 无效。": "The archived profile has an invalid id.",
  "目标位置已存在，未覆盖现有内容。": "Something already exists at the target location; nothing was overwritten.",
  "归档路径无效。": "Invalid archive path.",
  "归档话题路径无效。": "Invalid archived topic path.",
  "群或话题目标已存在，未覆盖现有内容。": "A group or topic already exists at the target location; nothing was overwritten.",
  "归档话题档案无效。": "The archived topic profile is invalid.",
  "恢复失败。": "Restore failed.",
  "缺少彻底删除确认标记。": "The permanent-delete confirmation marker is missing.",
  "彻底删除失败。": "Permanent deletion failed.",
};
