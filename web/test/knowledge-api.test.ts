import { afterEach, describe, expect, it, vi } from "vitest";
import { realApi } from "../src/api.ts";
import { createMock } from "../src/mock.ts";

describe("知识库客户端响应", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("从服务端响应拆出知识库和条目，并保留删除结果", async () => {
    const collection = { id: "kc-1", name: "资料", createdAt: "2026-01-01", count: 0 };
    const entry = { id: "k-1", name: "报告" };
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ collection })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ collection })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ entry })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true })));
    vi.stubGlobal("fetch", fetch);
    expect(await realApi.createKnowledgeCollection({ name: "资料" })).toEqual(collection);
    expect(await realApi.renameKnowledgeCollection("kc-1", "资料")).toEqual(collection);
    expect(await realApi.patchKnowledgeEntry("k-1", { name: "报告" })).toEqual(entry);
    expect(await realApi.deleteKnowledgeEntry("k-1")).toEqual({ ok: true });
  });

  it("恢复历史版本带知识库写入标记并拆出条目", async () => {
    const entry = { id: "k-1", name: "报告", hash: "a".repeat(64) };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ entry })));
    vi.stubGlobal("fetch", fetch);
    expect(await realApi.restoreKnowledgeEntry("k-1", "b".repeat(64))).toEqual(entry);
    expect(fetch).toHaveBeenCalledWith("/api/knowledge/entries/k-1/restore", expect.objectContaining({ headers: expect.objectContaining({ "X-Hob-Knowledge-Request": "1" }) }));
  });

  it("mock 恢复历史版本：切换当前版本并保留旧当前版本", async () => {
    const api = createMock();
    const entry = (await api.knowledge()).entries.find((item) => item.versions?.length);
    expect(entry).toBeTruthy();
    const version = entry!.versions![0]!;
    const restored = await api.restoreKnowledgeEntry(entry!.id, version.hash);
    expect(restored).toMatchObject({ id: entry!.id, hash: version.hash, path: version.path, size: version.size });
    expect(restored.versions?.map((item) => item.hash)).toEqual([entry!.hash]);
    expect((await api.restoreKnowledgeEntry(entry!.id, version.hash)).versions?.map((item) => item.hash)).toEqual([entry!.hash]);
    await expect(api.restoreKnowledgeEntry(entry!.id, "a".repeat(64))).rejects.toMatchObject({ status: 400 });
  });

  it("mock 返回与客户端相同的结果", async () => {
    const api = createMock();
    const collection = await api.createKnowledgeCollection({ name: "测试资料" });
    expect(collection.name).toBe("测试资料");
    expect((await api.renameKnowledgeCollection(collection.id, "新名称")).name).toBe("新名称");
    const entry = (await api.knowledge()).entries[0];
    expect((await api.patchKnowledgeEntry(entry.id, { collections: [collection.id] })).collections).toEqual([collection.id]);
    expect(await api.deleteKnowledgeEntry(entry.id)).toEqual({ ok: true });
  });
});
