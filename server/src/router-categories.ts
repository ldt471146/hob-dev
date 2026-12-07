// 助手与群的分类（文件夹）的 HTTP 接口：列表 / 新建 / 改名挪位 / 删除。
// 写操作沿用 Cookie + 自定义请求头 + 同源校验，和分享包、社区市场、数据清理同一套守卫。
import type { Hono } from "hono";
import type { Context } from "hono";
import { CATEGORY_ERROR_CODES, CATEGORY_WRITE_HEADER, CATEGORY_WRITE_HEADER_VALUE } from "../../shared/categories.ts";
import { t } from "../../shared/i18n.ts";
import { CategoryError } from "./categories.ts";
import { writeGuard } from "./router-write-guard.ts";
import type { HobRuntime } from "./runtime.ts";

function guard(c: Context): Response | null {
  return writeGuard(c, {
    header: CATEGORY_WRITE_HEADER,
    value: CATEGORY_WRITE_HEADER_VALUE,
    code: CATEGORY_ERROR_CODES.forbidden,
    missingMessage: t("缺少分类写入标记，请求被拒绝。"),
    originMessage: t("写入来源不对，请求被拒绝。"),
  });
}

function fail(c: Context, error: unknown): Response {
  if (error instanceof CategoryError) return c.json({ error: error.message, code: error.code }, error.status as 400);
  console.error("分类操作失败：", error);
  return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
}

export function mountCategoryRoutes(app: Hono, runtime: HobRuntime): void {
  const categories = runtime.categories;

  // count 每次按现在的助手 / 群现算，不从文件里读缓存
  app.get("/api/categories", (c) => c.json(categories.list()));

  app.post("/api/categories", async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    const body = await c.req.json().catch(() => null);
    try {
      const category = categories.create(body);
      return c.json({ category, ...categories.list() }, 201);
    } catch (error) {
      return fail(c, error);
    }
  });

  app.patch("/api/categories/:id", async (c) => {
    const denied = guard(c);
    if (denied) return denied;
    const body = await c.req.json().catch(() => null);
    try {
      const category = categories.update(c.req.param("id"), body);
      return c.json({ category, ...categories.list() });
    } catch (error) {
      return fail(c, error);
    }
  });

  app.delete("/api/categories/:id", (c) => {
    const denied = guard(c);
    if (denied) return denied;
    try {
      const { category, clearedAssistants, clearedGroups } = categories.remove(c.req.param("id"));
      // cleared 只报个数：前端收到 categories 事件后会重拉列表，不用逐条改
      return c.json({ ok: true, removed: category, cleared: { assistants: clearedAssistants.length, groups: clearedGroups.length }, ...categories.list() });
    } catch (error) {
      return fail(c, error);
    }
  });
}
