// 助手与群的分类（文件夹）：存在 HOB_HOME/system/categories.json，读容错、写原子。
//
// 几条定死的规则：
// - 文件不在 / 读坏了都当空列表（首页不能因为一个分类文件起不来）；读坏的文件在下次写入前挪到
//   categories.json.corrupt-<时间> 留底，不直接盖掉。
// - 每类（助手分类、群分类）最多 50 个，同类内不重名（大小写不敏感）。
// - order 是同一类里的位置，0 开始、连续；接口里传的 order 是「挪到第几个」，服务端负责重排。
// - count 每次按现在的助手 / 群实时算，不存进文件，免得和实际对不上。
// - 删除分类只清掉成员档案上的 category 字段，绝不删助手 / 群。
// - 档案上的 category 指向不存在的分类时，读接口按「未分类」返回，但不改档案（可能是临时丢了文件、
//   或者从备份恢复的旧档案），用户自己改别的字段时也不会顺手把这一行抹掉。
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { renameSyncWithRetry } from "./fs-retry.ts";
import { dirname, join } from "node:path";
import {
  CATEGORY_ERROR_CODES,
  CATEGORY_LIMIT_PER_KIND,
  categoryNameError,
  categoryNameKey,
  compareCategories,
  isCategoryKind,
  type Category,
  type CategoryKind,
  type CategoryList,
} from "../../shared/categories.ts";
import { t } from "../../shared/i18n.ts";
import { systemDir } from "./config.ts";
import { newId } from "./ids.ts";
import type { Bus } from "./bus.ts";
import type { Store } from "./store.ts";

export const CATEGORIES_FILE = "categories.json";
export const CATEGORIES_VERSION = 1;

export function categoriesPath(home: string): string {
  return join(systemDir(home), CATEGORIES_FILE);
}

interface CategoriesFile {
  version: number;
  items: Category[];
}

/** 接口层用的错误：带上 HTTP 状态和稳定错误码。 */
export class CategoryError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "CategoryError";
  }
}

/** 逐条挑出能用的分类：手改坏了某一条就跳过那一条，不影响别的。 */
function sanitizeItems(raw: unknown): Category[] {
  const items = (raw as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return [];
  const out: Category[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || !record.id.trim()) continue;
    if (typeof record.name !== "string" || !record.name.trim()) continue;
    if (!isCategoryKind(record.kind)) continue;
    out.push({
      id: record.id.trim(),
      name: record.name.trim(),
      kind: record.kind,
      order: typeof record.order === "number" && Number.isFinite(record.order) ? Math.max(0, Math.round(record.order)) : 0,
      createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date(0).toISOString(),
    });
  }
  return out;
}

/** 读分类；文件不在、读坏都返回空列表，不抛错。 */
export function readCategories(home: string): Category[] {
  const path = categoriesPath(home);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`读不了 ${path}：`, error);
    return [];
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("顶层不是对象");
    return sanitizeItems(parsed);
  } catch (error) {
    console.error(`分类文件格式无效，先按空列表处理：${path}`, error);
    return [];
  }
}

/** 原子写：临时文件 + rename。原来那个文件读不出来时先挪开留底，别直接盖掉用户的东西。 */
function writeCategories(home: string, items: Category[]): void {
  const path = categoriesPath(home);
  mkdirSync(dirname(path), { recursive: true });
  try {
    JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      const backup = `${path}.corrupt-${Date.now()}`;
      try {
        renameSyncWithRetry(path, backup);
        console.error(`分类文件读不出来，已挪到 ${backup}`);
      } catch { /* 挪不动就照常写，至少服务能用 */ }
    }
  }
  const file: CategoriesFile = { version: CATEGORIES_VERSION, items };
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`);
  renameSyncWithRetry(tmp, path);
}

/** 把同类里的某个分类挪到第 position 个，然后按 0..n-1 重排（其他类原样）。 */
function reorder(items: Category[], kind: CategoryKind, id: string, position: number): Category[] {
  const same = items.filter((item) => item.kind === kind).sort(compareCategories);
  const others = items.filter((item) => item.kind !== kind);
  const target = same.find((item) => item.id === id);
  if (!target) return items;
  const rest = same.filter((item) => item.id !== id);
  const index = Math.min(Math.max(Math.round(position), 0), rest.length);
  rest.splice(index, 0, target);
  return [...others, ...rest.map((item, at) => (item.order === at ? item : { ...item, order: at }))];
}

/** 删掉一个以后把同类剩下的重排成 0..n-1，避免留下空档。 */
function renumber(items: Category[], kind: CategoryKind): Category[] {
  const others = items.filter((item) => item.kind !== kind);
  const same = items.filter((item) => item.kind === kind).sort(compareCategories);
  return [...others, ...same.map((item, at) => (item.order === at ? item : { ...item, order: at }))];
}

function objectOf(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CategoryError(400, CATEGORY_ERROR_CODES.badRequest, message);
  return value as Record<string, unknown>;
}

export interface CategoryManagerOptions {
  home: string;
  store: Store;
  bus: Bus;
}

/**
 * 分类的业务逻辑：增删改、成员归属校验、实时计数。
 *
 * 并发：所有读—校验—写都在一个同步块里完成（Node 单线程，中途没有 await），所以两个请求同时
 * 建同名分类时，第二个一定看到第一个写进去的结果而被 409 挡掉，不会两边都成功。
 */
export class CategoryManagerImpl {
  /** 文件戳 → 分类列表；文件一变（自己写或别人改）就重读。 */
  private cache: { stamp: string; items: Category[] } | null = null;

  constructor(private readonly options: CategoryManagerOptions) {}

  private get home(): string {
    return this.options.home;
  }

  private get store(): Store {
    return this.options.store;
  }

  private stamp(): string {
    try {
      const stat = statSync(categoriesPath(this.home));
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return "missing";
    }
  }

  /** 全部分类，按类内顺序排好。 */
  all(): Category[] {
    const stamp = this.stamp();
    if (this.cache && this.cache.stamp === stamp) return this.cache.items;
    const items = readCategories(this.home).sort(compareCategories);
    this.cache = { stamp, items };
    return items;
  }

  private save(items: Category[]): void {
    const sorted = [...items].sort(compareCategories);
    writeCategories(this.home, sorted);
    this.cache = { stamp: this.stamp(), items: sorted };
  }

  /** 写完了通知前端重拉（前端收到 categories 事件后重拉 /api/categories 与助手/群列表）。 */
  private changed(): void {
    this.options.bus.emit({ type: "categories" });
  }

  /** GET /api/categories：两类分开给，count 现算。 */
  list(): CategoryList {
    const items = this.all();
    const kindOf = new Map(items.map((item) => [item.id, item.kind]));
    const counts = new Map<string, number>();
    const bump = (id: string | undefined, kind: CategoryKind): void => {
      if (!id || kindOf.get(id) !== kind) return;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    };
    for (const assistant of this.store.assistants()) bump(assistant.category, "assistant");
    // 话题是挂在群下面的群，首页不列，也不进分类
    for (const group of this.store.groups()) if (!group.parentId) bump(group.category, "group");
    const pick = (kind: CategoryKind) => items.filter((item) => item.kind === kind).map((item) => ({ ...item, count: counts.get(item.id) ?? 0 }));
    return { assistants: pick("assistant"), groups: pick("group") };
  }

  private find(id: unknown): Category {
    const key = typeof id === "string" ? id.trim() : "";
    const category = key ? this.all().find((item) => item.id === key) : undefined;
    if (!category) throw new CategoryError(404, CATEGORY_ERROR_CODES.notFound, t("分类不存在。"));
    return category;
  }

  create(input: unknown): Category {
    const body = objectOf(input, t("分类无效。"));
    if (!isCategoryKind(body.kind)) throw new CategoryError(400, CATEGORY_ERROR_CODES.badRequest, t("分类类型只能是 assistant 或 group。"));
    const kind = body.kind;
    const nameProblem = categoryNameError(body.name);
    if (nameProblem) throw new CategoryError(400, CATEGORY_ERROR_CODES.badRequest, nameProblem);
    const name = (body.name as string).trim();
    const items = this.all();
    const same = items.filter((item) => item.kind === kind);
    if (same.length >= CATEGORY_LIMIT_PER_KIND) {
      throw new CategoryError(400, CATEGORY_ERROR_CODES.limit, t("每类最多 {max} 个分类。", { max: CATEGORY_LIMIT_PER_KIND }));
    }
    if (same.some((item) => categoryNameKey(item.name) === categoryNameKey(name))) {
      throw new CategoryError(409, CATEGORY_ERROR_CODES.duplicate, t("已经有叫「{name}」的分类。", { name }));
    }
    const category: Category = {
      id: newId("cat-"),
      name,
      kind,
      order: same.reduce((max, item) => Math.max(max, item.order), -1) + 1,
      createdAt: new Date().toISOString(),
    };
    this.save([...items, category]);
    this.changed();
    return category;
  }

  update(id: unknown, input: unknown): Category {
    const category = this.find(id);
    const body = objectOf(input, t("分类无效。"));
    let items = this.all();
    if (body.name !== undefined) {
      const nameProblem = categoryNameError(body.name);
      if (nameProblem) throw new CategoryError(400, CATEGORY_ERROR_CODES.badRequest, nameProblem);
      const name = (body.name as string).trim();
      if (items.some((item) => item.kind === category.kind && item.id !== category.id && categoryNameKey(item.name) === categoryNameKey(name))) {
        throw new CategoryError(409, CATEGORY_ERROR_CODES.duplicate, t("已经有叫「{name}」的分类。", { name }));
      }
      items = items.map((item) => (item.id === category.id ? { ...item, name } : item));
    }
    if (body.order !== undefined) {
      if (typeof body.order !== "number" || !Number.isFinite(body.order)) {
        throw new CategoryError(400, CATEGORY_ERROR_CODES.badRequest, t("顺序必须是数字。"));
      }
      items = reorder(items, category.kind, category.id, body.order);
    }
    const next = items.find((item) => item.id === category.id) ?? category;
    this.save(items);
    this.changed();
    return next;
  }

  /** 删除分类：成员变未分类，助手和群本身一个都不删。 */
  remove(id: unknown): { category: Category; clearedAssistants: string[]; clearedGroups: string[] } {
    const category = this.find(id);
    this.save(renumber(this.all().filter((item) => item.id !== category.id), category.kind));
    const clearedAssistants: string[] = [];
    for (const assistant of this.store.assistants()) {
      if (assistant.category !== category.id) continue;
      const { category: _dropped, ...rest } = assistant;
      this.store.saveAssistant(rest);
      clearedAssistants.push(assistant.id);
    }
    const clearedGroups: string[] = [];
    for (const group of this.store.groups()) {
      if (group.parentId || group.category !== category.id) continue;
      const { category: _dropped, ...rest } = group;
      this.store.saveGroup(rest);
      clearedGroups.push(group.id);
    }
    this.changed();
    return { category, clearedAssistants, clearedGroups };
  }

  /**
   * 校验助手 / 群要设的分类：undefined = 没给（不改），null / 空串 = 移出分类，
   * 其余必须是同类下存在的分类 id，否则 400 / 404。
   */
  memberCategory(kind: CategoryKind, value: unknown): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    if (typeof value !== "string") throw new CategoryError(400, CATEGORY_ERROR_CODES.badRequest, t("分类必须是分类 id 或 null。"));
    const id = value.trim();
    if (!id) return null;
    const category = this.all().find((item) => item.id === id);
    if (!category) throw new CategoryError(404, CATEGORY_ERROR_CODES.notFound, "分类不存在。");
    if (category.kind !== kind) {
      throw new CategoryError(
        400,
        CATEGORY_ERROR_CODES.badRequest,
        kind === "assistant" ? t("「{name}」不是助手分类。", { name: category.name }) : t("「{name}」不是群分类。", { name: category.name }),
      );
    }
    return category.id;
  }

  /** 读时归一：指向不存在的分类（或类型不对）按未分类返回，不写回档案。 */
  normalize<T extends { category?: string }>(item: T, kind: CategoryKind): T {
    if (!item.category) return item;
    const category = this.all().find((entry) => entry.id === item.category);
    if (category && category.kind === kind) return item;
    const { category: _dropped, ...rest } = item;
    return rest as T;
  }
}
