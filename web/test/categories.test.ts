import { describe, expect, it, vi, afterEach } from "vitest";
import { realApi } from "../src/api.ts";
import type { CategoryWithCount } from "../../shared/categories.ts";
import type { AssistantSummary, GroupSummary } from "../../shared/types.ts";
import { byLast, categoryGroups, conversations, groupedByCategory, homeGroups } from "../src/home.ts";
import { categoriesOf, categoryNameProblem, categoryOptions, EMPTY_CATEGORIES, NEW_CATEGORY } from "../src/categories.ts";

const NOW = Date.UTC(2026, 10, 2, 12, 0, 0);
/** n 分钟前（ISO，和接口给的一致用 Z）。 */
const minsAgo = (n: number) => new Date(NOW - n * 60000).toISOString();

function asst(id: string, extra: Partial<AssistantSummary> = {}): AssistantSummary {
  return {
    id,
    name: id,
    duty: "",
    sprite: "hob",
    primary: false,
    pinned: false,
    hidden: false,
    notify: false,
    createdAt: minsAgo(60 * 24 * 30),
    unread: 0,
    busy: false,
    ...extra,
  };
}

function group(id: string, extra: Partial<GroupSummary> = {}): GroupSummary {
  return {
    id,
    name: id,
    purpose: "",
    ownerId: "hob",
    members: ["hob"],
    createdAt: minsAgo(60 * 24 * 20),
    unread: 0,
    busy: [],
    ...extra,
  };
}

function category(id: string, order: number, extra: Partial<CategoryWithCount> = {}): CategoryWithCount {
  return { id, name: id, kind: "assistant", order, count: 0, createdAt: minsAgo(60), ...extra };
}

const rowsOf = (list: AssistantSummary[], groups: GroupSummary[] = []) => conversations(list, groups, {});

describe("首页按分类分小组", () => {
  it("都没分类时只出一个「未分类」小组，调用方据此保持平铺", () => {
    const groups = categoryGroups(rowsOf([asst("a"), asst("b")]), []);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.id).toBeNull();
    expect(groups[0]!.rows.map((row) => row.id)).toEqual(["a", "b"]);
    expect(groupedByCategory(groups)).toBe(false);
  });

  it("分类按 order 排，空分类不出现，「未分类」永远在最后", () => {
    const rows = rowsOf([
      asst("in-b", { category: "cat-b" }),
      asst("in-a", { category: "cat-a" }),
      asst("none"),
    ]);
    const groups = categoryGroups(rows, [
      category("cat-a", 1),
      category("cat-b", 0),
      category("cat-empty", 2),
    ]);
    expect(groups.map((item) => item.id)).toEqual(["cat-b", "cat-a", null]);
    expect(groups.map((item) => item.name)).toEqual(["cat-b", "cat-a", "未分类"]);
    expect(groups.map((item) => item.rows.map((row) => row.id))).toEqual([["in-b"], ["in-a"], ["none"]]);
    expect(groupedByCategory(groups)).toBe(true);
  });

  it("组里的行保持原来的排序（最近活跃的仍在前面）", () => {
    const rows = rowsOf([
      asst("old", { category: "cat-a", last: { text: "x", at: minsAgo(60) } }),
      asst("new", { category: "cat-a", last: { text: "x", at: minsAgo(1) } }),
      asst("none", { last: { text: "x", at: minsAgo(5) } }),
    ]).sort(byLast);
    const groups = categoryGroups(rows, [category("cat-a", 0)]);
    expect(groups[0]!.rows.map((row) => row.id)).toEqual(["new", "old"]);
    expect(groups[1]!.rows.map((row) => row.id)).toEqual(["none"]);
  });

  it("指向不存在的分类按未分类算，群分类不会把助手分走", () => {
    const rows = rowsOf(
      [asst("gone", { category: "cat-deleted" }), asst("assistant-cat", { category: "cat-a" })],
      [group("g-one", { category: "cat-g" }), group("g-two", { category: "cat-a" })],
    );
    // 助手这一节只认助手分类：cat-g 是群分类，cat-a 只给助手用
    const assistantGroups = categoryGroups(rows.filter((row) => row.kind === "assistant"), [category("cat-a", 0)]);
    expect(assistantGroups.map((item) => item.id)).toEqual(["cat-a", null]);
    expect(assistantGroups[1]!.rows.map((row) => row.id)).toEqual(["gone"]);
    // 群聊这一节只认群分类：g-two 上的 cat-a 不是群分类，按未分类
    const groupSections = categoryGroups(rows.filter((row) => row.kind === "group"), [category("cat-g", 0, { kind: "group" })]);
    expect(groupSections.map((item) => item.id)).toEqual(["cat-g", null]);
    expect(groupSections[1]!.rows.map((row) => row.id)).toEqual(["g-two"]);
  });

  it("首页两节各自带出分类小组，筛选到「助手」也不丢", () => {
    const result = homeGroups({
      assistants: [asst("a1", { category: "cat-a" }), asst("a2")],
      groups: [group("g1", { category: "cat-g" })],
      jobs: {},
      approvals: {},
      routines: [],
      query: "",
      homeFilter: "assistants",
      categories: { assistants: [category("cat-a", 0)], groups: [category("cat-g", 0, { kind: "group" })] },
    }, NOW);
    expect(result.assistantGroups.map((item) => item.id)).toEqual(["cat-a", null]);
    expect(result.groupSections.map((item) => item.id)).toEqual(["cat-g"]);
  });

  it("没有分类数据时两节都平铺（只有一个未分类小组）", () => {
    const result = homeGroups({ assistants: [asst("a")], groups: [group("g")], jobs: {}, approvals: {}, routines: [], query: "" }, NOW);
    expect(groupedByCategory(result.assistantGroups)).toBe(false);
    expect(groupedByCategory(result.groupSections)).toBe(false);
  });
});

describe("分类下拉和名称检查", () => {
  it("选项：未分类在最前，「＋新建分类…」在最后", () => {
    const options = categoryOptions([category("cat-a", 0, { name: "开发" }), category("cat-b", 1, { name: "生活" })]);
    expect(options.map((option) => option.value)).toEqual(["", "cat-a", "cat-b", NEW_CATEGORY]);
    expect(options[0]!.label).toBe("未分类");
    expect(options.at(-1)!.label).toBe("＋新建分类…");
  });

  it("助手分类和群分类各取各的", () => {
    const list = { assistants: [category("cat-a", 0)], groups: [category("cat-g", 0, { kind: "group" })] };
    expect(categoriesOf(list, "assistant").map((item) => item.id)).toEqual(["cat-a"]);
    expect(categoriesOf(list, "group").map((item) => item.id)).toEqual(["cat-g"]);
    expect(categoriesOf(EMPTY_CATEGORIES, "group")).toEqual([]);
  });

  it("空名字不能提交，超过 24 字提示，emoji 按一个字算", () => {
    expect(categoryNameProblem("")).toBe("请填分类名称");
    expect(categoryNameProblem("   ")).toBe("请填分类名称");
    expect(categoryNameProblem("开发")).toBeNull();
    expect(categoryNameProblem("字".repeat(24))).toBeNull();
    expect(categoryNameProblem("字".repeat(25))).toBe("分类名称最多 24 个字");
    expect(categoryNameProblem("🙂".repeat(24))).toBeNull();
    expect(categoryNameProblem("🙂".repeat(25))).toBe("分类名称最多 24 个字");
    // 换行 / 控制字符跟服务端同一套规则
    expect(categoryNameProblem("开发\n组")).toBe("分类名称不能包含换行或控制字符");
  });
});

describe("分类接口的调用形状", () => {
  afterEach(() => vi.unstubAllGlobals());

  const stub = (body: unknown) => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    return fetch;
  };

  it("GET /api/categories", async () => {
    const fetch = stub({ assistants: [], groups: [] });
    await realApi.categories();
    expect(fetch).toHaveBeenCalledWith("/api/categories", expect.objectContaining({ credentials: "same-origin" }));
  });

  it("新建分类：POST，带写标记头和 {name, kind}", async () => {
    const fetch = stub({ category: { id: "cat-a" }, assistants: [], groups: [] });
    await realApi.createCategory({ name: "开发", kind: "assistant" });
    const [url, init] = fetch.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe("/api/categories");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ "content-type": "application/json", "X-Hob-Category-Request": "1" });
    expect(JSON.parse(String(init.body))).toEqual({ name: "开发", kind: "assistant" });
  });

  it("删除分类：DELETE，带写标记头", async () => {
    const fetch = stub({ ok: true, removed: { id: "cat-a" }, cleared: { assistants: 1, groups: 0 }, assistants: [], groups: [] });
    await realApi.deleteCategory("cat-a");
    const [url, init] = fetch.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe("/api/categories/cat-a");
    expect(init.method).toBe("DELETE");
    expect(init.headers).toMatchObject({ "X-Hob-Category-Request": "1" });
  });

  it("把助手移出分类：PATCH 带 category: null", async () => {
    const fetch = stub({});
    await realApi.patchAssistant("a-1", { category: null } as Partial<AssistantSummary>);
    const [url, init] = fetch.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe("/api/assistants/a-1");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(String(init.body))).toEqual({ category: null });
  });
});
