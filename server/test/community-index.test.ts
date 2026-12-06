// 社区索引：拉取 / 缓存 / 断网回退、条目校验、分页搜索排序、包下载的 sha256 校验。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { COMMUNITY_ERROR_CODES, type CommunityPackageVersion } from "../../shared/community.ts";
import { CommunityIndex } from "../src/community-index.ts";
import { CommunityError } from "../src/community-errors.ts";
import { appendixBPack, makePack, sha256 } from "./hobpack-fixtures.ts";

const dirs: string[] = [];
function temp() { const dir = mkdtempSync(join(tmpdir(), "hob-community-test-")); dirs.push(dir); return dir; }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const INDEX_URL = "https://example.test/hob/index.json";

function raw(over: Partial<Record<string, unknown>> & { id: string }): Record<string, unknown> {
  return {
    kind: "assistant",
    name: `包 ${over.id}`,
    summary: "",
    author: { name: "作者" },
    version: "1.0.0",
    category: "效率",
    tags: [],
    downloadUrl: `https://example.test/${over.id}.hobpack`,
    size: 3,
    sha256: "a".repeat(64),
    minHobVersion: "1.0.0",
    license: "MIT",
    status: "published",
    publishedAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    installs: null,
    ...over,
  };
}

function indexJson(packages: unknown[]): string {
  return JSON.stringify({ name: "测试社区", version: 1, updatedAt: "2026-12-06T00:00:00Z", packages });
}

interface FakeNet {
  fetch: typeof fetch;
  /** 测试里的域名一律解析成公网地址（社区索引会核对解析结果）。 */
  resolveHost: (hostname: string) => Promise<string[]>;
  calls: { url: string; headers: Record<string, string> }[];
  /** 下一次索引请求返回什么。 */
  mode: "ok" | "304" | "boom" | "huge";
  body: string;
  etag: string;
  artifact: Uint8Array;
}

function fakeNet(body: string): FakeNet {
  const net: FakeNet = {
    calls: [],
    resolveHost: async () => ["93.184.216.34"],
    mode: "ok",
    body,
    etag: '"v1"',
    artifact: new Uint8Array([1, 2, 3]),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      net.calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      if (url === INDEX_URL) {
        if (net.mode === "boom") throw new Error("offline");
        if (net.mode === "304") return new Response(null, { status: 304, headers: { etag: net.etag } });
        if (net.mode === "huge") return new Response("x".repeat(1024 * 1024 + 10), { status: 200, headers: { "content-type": "application/json" } });
        return new Response(net.body, { status: 200, headers: { "content-type": "application/json", etag: net.etag } });
      }
      return new Response(net.artifact, { status: 200, headers: { "content-type": "application/zip" } });
    }) as typeof fetch,
  };
  return net;
}

function settingsFor(home: string): CommunityIndex {
  const index = new CommunityIndex(home);
  index.saveSettings({ indexUrl: INDEX_URL, repo: "me/hob-packages", branch: "main" });
  return index;
}

describe("社区索引", () => {
  it("拉取后缓存；TTL 内不再打网络；304 继续用缓存；断网回退并标 stale", async () => {
    const home = temp();
    const net = fakeNet(indexJson([raw({ id: "weekly" }), raw({ id: "reviewer", kind: "group" })]));
    let clock = 1_000_000;
    const index = new CommunityIndex(home, { fetchImpl: net.fetch, resolveHost: net.resolveHost, now: () => clock, ttlMs: 60_000 });
    index.saveSettings({ indexUrl: INDEX_URL });

    const first = await index.list({});
    expect(first.total).toBe(2);
    expect(first.snapshot.stale).toBe(false);
    expect(first.snapshot.indexUrl).toBe(INDEX_URL);
    expect(net.calls).toHaveLength(1);
    // 缓存落到 HOB_HOME/cache/community/index-cache.json
    const cached = JSON.parse(readFileSync(join(home, "cache/community/index-cache.json"), "utf8")) as { packages: unknown[]; etag: string };
    expect(cached.packages).toHaveLength(2);
    expect(cached.etag).toBe('"v1"');

    // TTL 内：不再请求
    clock += 1000;
    await index.list({});
    expect(net.calls).toHaveLength(1);

    // 过期后带条件请求，304 表示没变
    clock += 61_000;
    net.mode = "304";
    const second = await index.list({});
    expect(net.calls).toHaveLength(2);
    expect(net.calls[1]!.headers["if-none-match"]).toBe('"v1"');
    expect(second.total).toBe(2);
    expect(second.snapshot.stale).toBe(false);

    // 断网：新实例（模拟进程重启）读磁盘缓存，列表照常、标 stale
    net.mode = "boom";
    const restarted = new CommunityIndex(home, { fetchImpl: net.fetch, resolveHost: net.resolveHost, now: () => clock });
    const offline = await restarted.list({});
    expect(offline.total).toBe(2);
    expect(offline.snapshot.stale).toBe(true);
    expect(offline.snapshot.error).toContain("offline");
  });

  it("没有缓存又拉不到时返回 502，不伪造空目录", async () => {
    const home = temp();
    const net = fakeNet(indexJson([]));
    net.mode = "boom";
    const index = new CommunityIndex(home, { fetchImpl: net.fetch, resolveHost: net.resolveHost });
    index.saveSettings({ indexUrl: INDEX_URL });
    await expect(index.list({})).rejects.toMatchObject({ status: 502, code: COMMUNITY_ERROR_CODES.indexUnavailable });
  });

  it("索引超过 1 MiB 按失败处理，回退到上一次缓存", async () => {
    const home = temp();
    const net = fakeNet(indexJson([raw({ id: "weekly" })]));
    let clock = 1_000_000;
    const index = new CommunityIndex(home, { fetchImpl: net.fetch, resolveHost: net.resolveHost, now: () => clock, ttlMs: 1000 });
    index.saveSettings({ indexUrl: INDEX_URL });
    expect((await index.list({})).total).toBe(1);
    clock += 5000;
    net.mode = "huge";
    const fallback = await index.list({});
    expect(fallback.total).toBe(1);
    expect(fallback.snapshot.stale).toBe(true);
  });

  it("坏条目只丢自己：非法 id / 非 SemVer / 坏 sha / 重复版本 / 类型冲突", async () => {
    const home = temp();
    const net = fakeNet(indexJson([
      raw({ id: "good" }),
      raw({ id: "bad id!" }),
      raw({ id: "badver", version: "1.0" }),
      raw({ id: "badsha", sha256: "xyz" }),
      raw({ id: "good", version: "1.0.0" }),
      raw({ id: "good", version: "2.0.0", kind: "group" }),
      raw({ id: "unknown-status", status: "pending" }),
    ]));
    const index = new CommunityIndex(home, { fetchImpl: net.fetch, resolveHost: net.resolveHost });
    index.saveSettings({ indexUrl: INDEX_URL });
    const result = await index.list({});
    expect(result.items.map((item) => item.id).sort()).toEqual(["good", "unknown-status"]);
    // pending 不是公开状态：按 published 处理（索引里只允许三种公开状态）
    expect(result.items.find((item) => item.id === "unknown-status")?.status).toBe("published");
    // 类型冲突的 2.0.0 被丢掉，所以 good 只有 1.0.0
    expect(result.items.find((item) => item.id === "good")?.version).toBe("1.0.0");
  });

  it("分页不重不漏，搜索多词 AND，分类计数不受分类筛选影响，安装量未知排最后", async () => {
    const home = temp();
    const packages: unknown[] = [];
    for (let i = 0; i < 30; i += 1) {
      packages.push(raw({
        id: `pkg-${String(i).padStart(2, "0")}`,
        name: i === 7 ? "周报助手" : `助手 ${i}`,
        summary: i === 7 ? "整理周报和项目进展" : "普通说明",
        tags: i % 3 === 0 ? ["写作"] : [],
        category: i % 2 === 0 ? "效率" : "写作",
        installs: i % 4 === 0 ? i : null,
        updatedAt: `2026-12-${String((i % 28) + 1).padStart(2, "0")}T00:00:00Z`,
      }));
    }
    const net = fakeNet(indexJson(packages));
    const index = new CommunityIndex(home, { fetchImpl: net.fetch, resolveHost: net.resolveHost });
    index.saveSettings({ indexUrl: INDEX_URL });

    const page1 = await index.list({ pageSize: 10, page: 1 });
    const page2 = await index.list({ pageSize: 10, page: 2 });
    const page3 = await index.list({ pageSize: 10, page: 3 });
    expect(page1.total).toBe(30);
    expect(page1.pageCount).toBe(3);
    expect(page1.hasMore).toBe(true);
    expect(page3.hasMore).toBe(false);
    const ids = [...page1.items, ...page2.items, ...page3.items].map((item) => item.id);
    expect(new Set(ids).size).toBe(30);

    // 搜索：两个词都要命中（名称 + 简介）
    const search = await index.list({ q: "周报 项目" });
    expect(search.items.map((item) => item.id)).toEqual(["pkg-07"]);
    // 只命中一个词就不算
    expect((await index.list({ q: "周报 不存在的词" })).total).toBe(0);
    // 默认按相关度：名称精确命中的排最前
    expect((await index.list({ q: "周报" })).items[0]!.id).toBe("pkg-07");

    // 分类筛选：facets 里仍然给出两个分类的计数（切换分类不用重新拉）
    const writing = await index.list({ category: "写作" });
    expect(writing.total).toBe(15);
    expect(writing.facets.categories.map((item) => item.id).sort()).toEqual(["写作", "效率"]);
    expect(writing.facets.total).toBe(30);
    expect(writing.facets.kinds).toEqual({ assistant: 30, group: 0 });

    // 最多安装：null 排最后
    const popular = await index.list({ sort: "popular", pageSize: 48 });
    const installs = popular.items.map((item) => item.installs);
    const firstNull = installs.indexOf(null);
    expect(firstNull).toBeGreaterThan(0);
    expect(installs.slice(firstNull).every((value) => value === null)).toBe(true);
  });

  it("详情：版本历史 + 从包里读出的技能清单；下架版本不读包", async () => {
    const home = temp();
    const pack = makePack({
      "assistants/a1/profile.json": '{"name":"周报助手","duty":"整理周报"}',
      "assistants/a1/skills/summary/SKILL.md": '---\nname: summary\ndescription: "按周汇总"\nmetadata:\n  title: 周报\n---\n\n正文\n',
      "assistants/a1/skills/summary/scripts/run.sh": "#!/bin/sh\necho hi\n",
    }, { minHobVersion: "1.0.0" });
    const net = fakeNet(indexJson([
      raw({ id: "weekly", version: "1.0.0", sha256: sha256(pack), size: pack.byteLength }),
      raw({ id: "weekly", version: "1.1.0", sha256: sha256(pack), size: pack.byteLength }),
    ]));
    net.artifact = pack;
    const index = new CommunityIndex(home, { fetchImpl: net.fetch, resolveHost: net.resolveHost });
    index.saveSettings({ indexUrl: INDEX_URL });
    const detail = await index.detail("weekly");
    expect(detail.versions.map((version) => version.version)).toEqual(["1.1.0", "1.0.0"]);
    expect(detail.item.version).toBe("1.1.0");
    expect(detail.inspection.available).toBe(true);
    expect(detail.inspection.skills).toEqual([
      { owner: "assistant:a1", name: "summary", title: "周报", description: "按周汇总", files: 2, scripts: 1, sizeBytes: expect.any(Number) },
    ]);
    expect(detail.inspection.models).toEqual([]);
    // 第二次详情不再下载（按包哈希缓存）
    const downloads = net.calls.filter((call) => call.url.endsWith(".hobpack")).length;
    await index.detail("weekly");
    expect(net.calls.filter((call) => call.url.endsWith(".hobpack")).length).toBe(downloads);

    // 下架的版本：详情看得到状态，但不再读包内容
    net.body = indexJson([raw({ id: "weekly", version: "1.1.0", status: "withdrawn", sha256: sha256(pack), size: pack.byteLength })]);
    index.invalidate();
    const withdrawn = await index.detail("weekly");
    expect(withdrawn.item.status).toBe("withdrawn");
    expect(withdrawn.inspection.available).toBe(false);
    await expect(index.resolve("weekly")).rejects.toMatchObject({ status: 410, code: COMMUNITY_ERROR_CODES.withdrawn });
    // 列表默认不显示下架项，显式要求才出现
    expect((await index.list({})).total).toBe(0);
    expect((await index.list({ includeWithdrawn: true })).total).toBe(1);
  });

  it("sha256 不符时拒绝安装；大小不符也拒绝；https 以外的地址直接拒绝", async () => {
    const home = temp();
    const pack = appendixBPack({ minHobVersion: "1.0.0" });
    const good = sha256(pack);
    const net = fakeNet(indexJson([
      raw({ id: "weekly", sha256: "b".repeat(64), size: pack.byteLength }),
      raw({ id: "wrongsize", sha256: good, size: pack.byteLength + 5 }),
      raw({ id: "plain", sha256: good, size: pack.byteLength, downloadUrl: "http://example.test/x.hobpack" }),
    ]));
    net.artifact = pack;
    const index = new CommunityIndex(home, { fetchImpl: net.fetch, resolveHost: net.resolveHost });
    index.saveSettings({ indexUrl: INDEX_URL });

    const { entry } = await index.resolve("weekly");
    await expect(index.download(entry)).rejects.toMatchObject({ status: 422, code: COMMUNITY_ERROR_CODES.hashMismatch });
    // 哈希不符的字节不会留在缓存里
    expect(() => readFileSync(join(home, "cache/community/artifacts", `${"b".repeat(64)}.hobpack`))).toThrow();

    const { entry: wrongSize } = await index.resolve("wrongsize");
    await expect(index.download(wrongSize)).rejects.toMatchObject({ status: 422, code: COMMUNITY_ERROR_CODES.hashMismatch });

    const { entry: plain } = await index.resolve("plain");
    await expect(index.download(plain)).rejects.toMatchObject({ status: 502, code: COMMUNITY_ERROR_CODES.artifactUnavailable });

    // 正确的包能下下来并进缓存（第二次不再请求）
    net.body = indexJson([raw({ id: "ok", sha256: good, size: pack.byteLength })]);
    index.invalidate();
    const { entry: ok } = await index.resolve("ok");
    const bytes = await index.download(ok);
    expect(sha256(bytes)).toBe(good);
    const before = net.calls.length;
    await index.download(ok);
    expect(net.calls.length).toBe(before);
  });

  it("低于 minHobVersion 的包标为不兼容", async () => {
    const home = temp();
    const net = fakeNet(indexJson([raw({ id: "future", minHobVersion: "99.0.0" }), raw({ id: "now", minHobVersion: "1.0.0" })]));
    const index = new CommunityIndex(home, { fetchImpl: net.fetch, resolveHost: net.resolveHost });
    index.saveSettings({ indexUrl: INDEX_URL });
    const result = await index.list({});
    expect(result.items.find((item) => item.id === "future")?.compatible).toBe(false);
    expect(result.items.find((item) => item.id === "now")?.compatible).toBe(true);
  });

  it("配置：默认指向用户的索引仓库；改仓库/分支会重算索引地址；坏地址报错", () => {
    const home = temp();
    const index = new CommunityIndex(home);
    const defaults = index.settings();
    expect(defaults.repo).toBe("ldt471146/hob-packages");
    expect(defaults.branch).toBe("main");
    expect(defaults.indexUrl).toBe("https://raw.githubusercontent.com/ldt471146/hob-packages/main/index.json");

    const moved = index.saveSettings({ repo: "someone/packs", branch: "dev" });
    expect(moved.indexUrl).toBe("https://raw.githubusercontent.com/someone/packs/dev/index.json");
    expect(() => index.saveSettings({ repo: "not a repo" })).toThrow(CommunityError);
    expect(() => index.saveSettings({ indexUrl: "ftp://example.test/index.json" })).toThrow(CommunityError);
    // 显式给的索引地址优先，不被仓库/分支覆盖
    const custom = index.saveSettings({ indexUrl: "https://mirror.example.test/index.json", branch: "main" });
    expect(custom.indexUrl).toBe("https://mirror.example.test/index.json");
  });

  it("列表里的条目字段原样给出前端要的东西", async () => {
    const home = temp();
    const net = fakeNet(indexJson([raw({
      id: "weekly",
      name: "周报助手",
      summary: "整理要点并起草周报",
      author: { name: "示例作者" },
      tags: ["写作", "总结"],
      category: "效率",
      license: "MIT",
      installs: null,
    })]));
    const index = new CommunityIndex(home, { fetchImpl: net.fetch, resolveHost: net.resolveHost });
    index.saveSettings({ indexUrl: INDEX_URL });
    const item = (await index.list({})).items[0] as CommunityPackageVersion;
    expect(item).toMatchObject({
      id: "weekly",
      kind: "assistant",
      name: "周报助手",
      summary: "整理要点并起草周报",
      author: { name: "示例作者" },
      tags: ["写作", "总结"],
      category: "效率",
      license: "MIT",
      installs: null,
      status: "published",
      versionCount: 1,
      compatible: true,
    });
  });
});
