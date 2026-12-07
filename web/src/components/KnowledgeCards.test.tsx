import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { KnowledgeCollection } from "../../../shared/knowledge.ts";
import type { State } from "../store.ts";

vi.mock("../store.ts", () => ({
  setKnowledgeFilter: vi.fn(),
  loadKnowledge: vi.fn().mockResolvedValue(undefined),
  createKnowledgeCollection: vi.fn(),
  deleteKnowledgeCollection: vi.fn(),
  patchKnowledgeCollection: vi.fn(),
}));
import { CollectionBoard, CollectionCard } from "./Knowledge.tsx";
import { COLLECTIONS_VIEW } from "../knowledge-collections.ts";

const collection = (patch: Partial<KnowledgeCollection>): KnowledgeCollection => ({ id: "kc-1", name: "资料", createdAt: "2026-01-01", count: 3, ...patch });

describe("知识库卡片", () => {
  it("说明为空时显眼提醒，并标出没有助手能查到", () => {
    const html = renderToStaticMarkup(<CollectionCard collection={collection({ name: "灵感收藏", scope: "restricted", assistants: [] })} groups={[]} assistants={[]} onOpen={() => {}} onEdit={() => {}} />);
    expect(html).toContain("还没写说明，助手不会知道什么时候该查它");
    expect(html).toContain("knowledge-card-warn");
    expect(html).toContain("仅指定助手");
    expect(html).toContain("还没选助手，暂时没有助手能查到");
    expect(html).toContain("knowledge-card-dead");
    expect(html).toContain("3 条");
  });

  it("写了说明就显示说明，不显示提醒", () => {
    const html = renderToStaticMarkup(<CollectionCard collection={collection({ description: "项目的需求、方案和会议记录" })} groups={[]} assistants={[]} onOpen={() => {}} onEdit={() => {}} />);
    expect(html).toContain("项目的需求、方案和会议记录");
    expect(html).not.toContain("还没写说明");
  });

  it("卡片墙按领域排，顶部汇总有几个库没写说明", () => {
    const knowledge = {
      category: COLLECTIONS_VIEW, q: "", kind: "" as const, assistantId: "",
      entries: [], collectionsLoaded: true, hasMore: false, loading: false, error: null,
      collections: [
        collection({ id: "kc-1", name: "项目手册", domain: "project", description: "存什么" }),
        collection({ id: "kc-2", name: "灵感", domain: "personal" }),
      ],
    } as unknown as State["knowledge"];
    const html = renderToStaticMarkup(<CollectionBoard knowledge={knowledge} groups={[]} assistants={[]} onCreate={() => {}} onEdit={() => {}} />);
    expect(html).toContain("所有知识库");
    expect(html).toContain("有 1 个库还没写说明，助手不会知道什么时候该查它。");
    expect(html).toContain("项目手册");
    expect(html).toContain("灵感");
    expect(html).toContain("这一组还没有库。");
    expect(html.indexOf("项目手册")).toBeLessThan(html.indexOf("灵感"));
  });

  it("一个库都没有时给新建入口", () => {
    const knowledge = {
      category: COLLECTIONS_VIEW, q: "", kind: "" as const, assistantId: "",
      entries: [], collections: [], collectionsLoaded: true, hasMore: false, loading: false, error: null,
    } as unknown as State["knowledge"];
    const html = renderToStaticMarkup(<CollectionBoard knowledge={knowledge} groups={[]} assistants={[]} onCreate={() => {}} onEdit={() => {}} />);
    expect(html).toContain("还没有知识库。把常用的资料放进来，助手就查得到。");
    expect(html).toContain("新建知识库");
  });
});
