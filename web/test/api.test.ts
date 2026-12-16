import { afterEach, describe, expect, it, vi } from "vitest";
import { realApi } from "../src/api.ts";
import { createMock } from "../src/mock.ts";

afterEach(() => vi.unstubAllGlobals());

describe("上传文件", () => {
  it("读取服务端返回的文件路径，并带上当前助手", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      files: ["/tmp/hob/assistants/hob/files/uploads/u-test.txt"],
      file: { path: "/tmp/hob/assistants/hob/files/uploads/u-test.txt", name: "test.txt" },
    })));
    vi.stubGlobal("fetch", fetch);

    await expect(realApi.upload(new File(["test"], "test.txt"), { assistantId: "hob" })).resolves.toBe("/tmp/hob/assistants/hob/files/uploads/u-test.txt");
    expect(fetch).toHaveBeenCalledWith("/api/uploads?assistantId=hob", expect.objectContaining({ method: "POST" }));
  });

  it("群里的上传带上群 id", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ file: { path: "/tmp/hob/groups/g-home/files/uploads/u-test.txt" } })));
    vi.stubGlobal("fetch", fetch);

    await expect(realApi.upload(new File(["test"], "test.txt"), { groupId: "g-home" })).resolves.toBe("/tmp/hob/groups/g-home/files/uploads/u-test.txt");
    expect(fetch).toHaveBeenCalledWith("/api/uploads?groupId=g-home", expect.objectContaining({ method: "POST" }));
  });

  it("响应没有路径时报告错误", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}")));
    await expect(realApi.upload(new File(["test"], "test.txt"), { assistantId: "hob" })).rejects.toThrow("上传响应缺少文件路径");
  });
});

describe("缓存接口", () => {
  it("读取占用并用专用写入头清空缓存", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ usage: { bytes: 12, files: 2 }, maxSizeMiB: 512 })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ usage: { bytes: 0, files: 0 }, deleted: { bytes: 12, files: 2 } })));
    vi.stubGlobal("fetch", fetch);
    await expect(realApi.cacheUsage()).resolves.toEqual({ usage: { bytes: 12, files: 2 }, maxSizeMiB: 512 });
    await expect(realApi.clearCache()).resolves.toEqual({ usage: { bytes: 0, files: 0 }, deleted: { bytes: 12, files: 2 } });
    expect(fetch).toHaveBeenNthCalledWith(2, "/api/cache/clear", expect.objectContaining({
      method: "POST",
      headers: { "content-type": "application/json", "X-Hob-Cache-Request": "1" },
      body: JSON.stringify({ confirm: true }),
    }));
  });
});

describe("推送订阅", () => {
  it("订阅后取服务端回的 push 视图（曾经整包当视图用，设置页白屏）", async () => {
    const push = { publicKey: "k", email: "", devices: [{ endpoint: "e", label: "iPhone", createdAt: "2026-11-02T00:00:00Z" }] };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ device: push.devices[0], push }))));
    await expect(realApi.subscribePush({ endpoint: "e", keys: { p256dh: "p", auth: "a" } }, "iPhone")).resolves.toEqual(push);
  });
});

describe("演示后端回收站", () => {
  it("恢复群时把群加回群列表，并从回收站移除", async () => {
    const api = createMock();
    const entry = (await api.archive()).groups[0]!;
    await api.restoreArchive("groups", entry.name);
    expect((await api.groups()).some((group) => group.id === entry.id)).toBe(true);
    expect((await api.archive()).groups.some((group) => group.name === entry.name)).toBe(false);
  });
});
