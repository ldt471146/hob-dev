// 助手与群的分类（文件夹）：前后端共用的类型、上限和校验纯函数。
// 存储和接口实现在 server/src/categories.ts、server/src/router-categories.ts；这里不碰文件系统。

/** 两类分类分开管理：同名不冲突，助手分类只能装助手，群分类只能装群。 */
export type CategoryKind = "assistant" | "group";

export const CATEGORY_KINDS: readonly CategoryKind[] = ["assistant", "group"];

/** 分类名长度上限（按字符数算，一个 emoji 算 1 个）。 */
export const CATEGORY_NAME_MAX = 24;

/** 每一类（助手分类、群分类各算一类）最多这么多个。 */
export const CATEGORY_LIMIT_PER_KIND = 50;

/** 写操作要带的标记头：跨站表单发不出自定义头，用它挡 CSRF。 */
export const CATEGORY_WRITE_HEADER = "X-Hob-Category-Request";
export const CATEGORY_WRITE_HEADER_VALUE = "1";

/** 接口返回的稳定错误码（前端按 code 判断，别按文案）。 */
export const CATEGORY_ERROR_CODES = {
  forbidden: "CATEGORY_FORBIDDEN",
  badRequest: "CATEGORY_BAD_REQUEST",
  notFound: "CATEGORY_NOT_FOUND",
  duplicate: "CATEGORY_DUPLICATE",
  limit: "CATEGORY_LIMIT",
} as const;

export type CategoryErrorCode = (typeof CATEGORY_ERROR_CODES)[keyof typeof CATEGORY_ERROR_CODES];

/** 一条分类。存在 HOB_HOME/system/categories.json 里。 */
export interface Category {
  id: string; // "cat-" + 6 位小写字母数字
  name: string; // 1–24 字，同类内不重名（大小写不敏感）
  kind: CategoryKind;
  /** 同一类里的位置，0 开始、连续；列表按它升序，相同时按创建时间 */
  order: number;
  createdAt: string;
}

/** GET /api/categories 里的一项：多一个实时算出来的成员数。 */
export interface CategoryWithCount extends Category {
  count: number;
}

/** GET /api/categories 的响应；两个数组分开给，前端按节各用各的。 */
export interface CategoryList {
  assistants: CategoryWithCount[];
  groups: CategoryWithCount[];
}

/** POST /api/categories 的请求体。 */
export interface CreateCategoryBody {
  name: string;
  kind: CategoryKind;
}

/** PATCH /api/categories/:id 的请求体：改名的同时可以挪位置，两个都可以不给。 */
export interface UpdateCategoryBody {
  name?: string;
  /** 挪到同类里的第几个（0 开始）；服务端按位置插入，并把同类整体重排成 0..n-1 */
  order?: number;
}

export function isCategoryKind(value: unknown): value is CategoryKind {
  return value === "assistant" || value === "group";
}

/** 按字符数算长度：代理对（emoji）算 1 个，和前端输入框的计数一致。 */
export function categoryNameLength(name: string): number {
  return [...name].length;
}

/**
 * 校验并规整分类名：去掉首尾空白，其余原样。
 * 返回错误文案（给人看的），没问题返回 undefined。
 */
export function categoryNameError(value: unknown): string | undefined {
  if (typeof value !== "string") return "分类名必须是文字。";
  const name = value.trim();
  if (!name) return "分类名不能为空。";
  if (categoryNameLength(name) > CATEGORY_NAME_MAX) return `分类名最多 ${CATEGORY_NAME_MAX} 个字。`;
  if (/[\u0000-\u001f\u007f]/.test(name)) return "分类名不能包含换行或控制字符。";
  return undefined;
}

/** 重名比较用的键：去空白、大小写不敏感。 */
export function categoryNameKey(name: string): string {
  return name.trim().toLowerCase();
}

/** 排序：先按 order，再按创建时间，最后按 id（保证稳定）。 */
export function compareCategories(a: Category, b: Category): number {
  return a.order - b.order || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}
