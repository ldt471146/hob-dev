// 首页分类（文件夹）的前端小工具：类型和校验规则在 shared/categories.ts，这里只放界面要用的选项和本地预检。
import { t } from "../../shared/i18n.ts";
import { CATEGORY_NAME_MAX, categoryNameError, categoryNameLength, type CategoryKind, type CategoryList, type CategoryWithCount } from "../../shared/categories.ts";

/** 还没拉到分类（或者服务端还没这个接口）时用这份：首页保持平铺。 */
export const EMPTY_CATEGORIES: CategoryList = { assistants: [], groups: [] };

/** 分类下拉里「＋新建分类…」那一项的值；分类 id 都是 cat- 开头，撞不上。 */
export const NEW_CATEGORY = "__new__";

/** 这一节用的是哪一类分类：助手节用助手分类，群聊节用群分类。 */
export function categoriesOf(list: CategoryList, kind: CategoryKind): CategoryWithCount[] {
  return kind === "assistant" ? list.assistants : list.groups;
}

/** 分类下拉的选项：未分类在前，各分类按服务端给的顺序，最后一项是「＋新建分类…」。 */
export function categoryOptions(categories: CategoryWithCount[]): { value: string; label: string }[] {
  return [
    { value: "", label: t("未分类") },
    ...categories.map((category) => ({ value: category.id, label: category.name })),
    { value: NEW_CATEGORY, label: t("＋新建分类…") },
  ];
}

/**
 * 新建分类前在本地先挡一道：规则以 shared/categories.ts 的 categoryNameError 为准（服务端用同一份），
 * 只是把中文提示换成界面语言的文案。重名由服务端判（大小写不敏感），报错原文直接显示。
 */
export function categoryNameProblem(name: string): string | null {
  if (!categoryNameError(name)) return null;
  const trimmed = name.trim();
  if (!trimmed) return t("请填分类名称");
  if (categoryNameLength(trimmed) > CATEGORY_NAME_MAX) return t("分类名称最多 {n} 个字", { n: CATEGORY_NAME_MAX });
  return t("分类名称不能包含换行或控制字符");
}
