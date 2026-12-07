// 助手与群分类（文件夹）接口（server/src/categories.ts、server/src/router-categories.ts）的界面词条。
import type { TranslationEntry } from "../../../../shared/i18n-en.ts";

export const categoriesEn: Record<string, TranslationEntry> = {
  "缺少分类写入标记，请求被拒绝。": "The category write marker is missing — request refused.",
  "分类不存在。": "This category doesn't exist.",
  "分类无效。": "Invalid category.",
  "分类类型只能是 assistant 或 group。": "kind must be either assistant or group.",
  "每类最多 {max} 个分类。": "At most {max} categories per kind.",
  "已经有叫「{name}」的分类。": "A category named \"{name}\" already exists.",
  "顺序必须是数字。": "order must be a number.",
  "分类必须是分类 id 或 null。": "category must be a category id or null.",
  "「{name}」不是助手分类。": "\"{name}\" isn't an assistant category.",
  "「{name}」不是群分类。": "\"{name}\" isn't a group category.",
  "话题不分类，请给所属的群设置分类。": "Topics aren't categorized — set the category on the parent group.",
};
