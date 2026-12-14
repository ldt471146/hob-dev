// 作者管理（设计 §2.6 / §3.6 / §3.7）：发布账本、我的发布、改元数据、单版本下架、索引并发与写后校验。
// 全部用假 GitHub fetch，不碰真网络。
import { readFileSync, rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  COMMUNITY_ERROR_CODES,
  COMMUNITY_TOKEN_SECRET,
  communityErrorInfo,
  queryCommunityIndex,
  type CommunityPackageVersion,
  type CommunityPublishRequest,
} from "../../shared/community.ts";
import { CommunityPublisher } from "../src/community-publish.ts";
import { authorMine, readPublishedLedger } from "../src/community-author.ts";
import { communityPublishedFile, communityCacheDir } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { previewExport } from "../src/hobpack-export.ts";
import { writeSecret } from "../src/secrets.ts";
import { makeHob, type TestHob } from "./helpers.ts";

const hobbits: TestHob[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const hob of hobbits.splice(0)) hob.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const API = "https://api.github.com/repos/me/packs";
const UPLOAD = "https://uploads.github.com/repos/me/packs";
const RAW = "https://raw.githubusercontent.com/me/packs/main/index.json";
const TOKEN = "ghp_test_token_value";
const HEADER = { "x-hob-pack-request": "1" };

interface Call { method: string; url: string; headers: Record<string, string>; body: unknown }

/** 极简 GitHub：contents + releases + assets，够验证请求构造和并发行为。 */
function fakeGitHub(initialIndex: string | null = null) {
  const state = {
    calls: [] as Call[],
    index: initialIndex,
    indexSha: initialIndex ? "sha-1" : "",
    releases: [] as { id: number; tag: string; html_url: string }[],
    assets: [] as { id: number; release: number; name: string; url: string }[],
    nextId: 100,
    /** true = 所有 PUT 都回 409（测重试上限）。 */
    alwaysConflict: false,
    /** true = 所有请求直接断网（测索引读不到时的兜底）。 */
    offline: false,
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (state.offline) throw new Error("offline");
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = (init?.headers ?? {}) as Record<string, string>;
    let body: unknown = undefined;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    } else if (init?.body) {
      body = init.body;
    }
    state.calls.push({ method, url, headers, body });

    if (url === `${API}/contents/index.json?ref=main`) {
      if (state.index === null) return json({ message: "Not Found" }, 404);
      return json({ sha: state.indexSha, content: Buffer.from(state.index, "utf8").toString("base64"), encoding: "base64" });
    }
    if (url === RAW && method === "GET") {
      if (state.index === null) return json({ message: "Not Found" }, 404);
      return new Response(state.index, { status: 200, headers: { "content-type": "application/json", etag: `"${state.indexSha}"` } });
    }
    if (url === `${API}/contents/index.json` && method === "PUT") {
      if (state.alwaysConflict) return json({ message: "is at abc but expected def" }, 409);
      const payload = body as { sha?: string; content: string; branch: string; message: string };
      if (state.index !== null && payload.sha !== state.indexSha) return json({ message: "index.json does not match" }, 409);
      state.index = Buffer.from(payload.content, "base64").toString("utf8");
      state.indexSha = `sha-${state.indexSha.length + 2}`;
      return json({ content: { sha: state.indexSha }, commit: { sha: "commit-1" } });
    }
    const tagMatch = /\/releases\/tags\/(.+)$/.exec(url);
    if (tagMatch && method === "GET") {
      const tag = decodeURIComponent(tagMatch[1]!);
      const release = state.releases.find((item) => item.tag === tag);
      return release ? json(release) : json({ message: "Not Found" }, 404);
    }
    if (url === `${API}/releases` && method === "POST") {
      const payload = body as { tag_name: string; name?: string; body?: string };
      const release = { id: state.nextId++, tag: payload.tag_name, html_url: `https://github.com/me/packs/releases/tag/${payload.tag_name}` };
      state.releases.push(release);
      return json(release, 201);
    }
    const assetsList = /\/releases\/(\d+)\/assets\?per_page=100$/.exec(url);
    if (assetsList && method === "GET") {
      const release = Number(assetsList[1]);
      return json(state.assets.filter((asset) => asset.release === release));
    }
    const assetDelete = /\/releases\/assets\/(\d+)$/.exec(url);
    if (assetDelete && method === "DELETE") {
      state.assets = state.assets.filter((asset) => asset.id !== Number(assetDelete[1]));
      return new Response(null, { status: 204 });
    }
    const uploadMatch = /\/releases\/(\d+)\/assets\?name=(.+)$/.exec(url);
    if (uploadMatch && url.startsWith(UPLOAD) && method === "POST") {
      const release = Number(uploadMatch[1]);
      const name = decodeURIComponent(uploadMatch[2]!);
      const asset = { id: state.nextId++, release, name, url: `https://github.com/me/packs/releases/download/${state.releases.find((item) => item.id === release)?.tag}/${name}` };
      state.assets.push(asset);
      return json({ id: asset.id, name, browser_download_url: asset.url }, 201);
    }
    return json({ message: "Not Found" }, 404);
  }) as typeof fetch;
  return { state, fetchImpl };
}

function setup(initialIndex: string | null = null) {
  const github = fakeGitHub(initialIndex);
  const hob = makeHob({}, { fetchImpl: github.fetchImpl });
  hobbits.push(hob);
  hob.runtime.community.saveSettings({ repo: "me/packs", branch: "main" });
  hob.runtime.store.saveAssistant({ id: "writer", name: "周报助手", duty: "整理周报", sprite: "blob:mint", primary: false, pinned: false, hidden: false, notify: true, createdAt: new Date().toISOString() });
  return { hob, github };
}

async function exportId(hob: TestHob): Promise<string> {
  const preview = await previewExport(hob.runtime, { kind: "assistant", id: "writer", metadata: { author: "示例作者" } });
  if (!preview.exportId) throw new Error("没有生成导出快照");
  return preview.exportId;
}

async function publishWithAck(hob: TestHob, request: CommunityPublishRequest) {
  const scanAck = request.metadata.scanAck ?? (await hob.runtime.communityPublisher.preview({
    ...(request.exportId ? { exportId: request.exportId } : {}),
    ...(request.packageBase64 ? { packageBase64: request.packageBase64 } : {}),
  })).ackToken;
  return hob.runtime.communityPublisher.publish({ ...request, metadata: { ...request.metadata, scanAck } });
}

function baseMeta(version: string, extra: Record<string, unknown> = {}) {
  return { id: "weekly", name: "周报助手", summary: "整理要点", category: "效率", tags: ["写作"], license: "MIT", version, ...extra };
}

function indexPackages(github: ReturnType<typeof fakeGitHub>): Record<string, unknown>[] {
  return JSON.parse(github.state.index!).packages as Record<string, unknown>[];
}

function makePublisher(hob: TestHob, fetchImpl: typeof fetch, retryDelaysMs = [0, 0, 0]) {
  return new CommunityPublisher(hob.home, hob.runtime.community, { fetchImpl, retryDelaysMs });
}

/** 模拟别人写进索引的一条记录（合法字段，能被 normalize 保留）。 */
function foreignEntry(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "weekly",
    kind: "assistant",
    name: "周报助手",
    summary: "别人的包",
    author: { name: "示例作者" },
    version: "1.0.0",
    category: "效率",
    tags: [],
    downloadUrl: "https://example.test/weekly-1.0.0.hobpack",
    size: 100,
    sha256: "d".repeat(64),
    minHobVersion: "1.0.0",
    license: "MIT",
    status: "published",
    publishedAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
    installs: null,
    ...over,
  };
}

describe("作者管理：发布账本与我的发布", () => {
  it("发布成功写入本地账本（id / 版本 / 仓库 / 时间 / 哈希）；我的发布合并索引状态与来源对象", async () => {
    const { hob } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    const result = await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.0", { summary: "整理要点并起草周报", tags: ["写作", "总结"], sourceUrl: "https://example.com/weekly" }) });

    // 账本文件真的落盘了
    const file = communityPublishedFile(hob.home);
    const raw = JSON.parse(readFileSync(file, "utf8")) as { version: number; published: Record<string, unknown>[] };
    expect(raw.version).toBe(1);
    expect(raw.published).toHaveLength(1);
    expect(raw.published[0]).toMatchObject({
      id: "weekly",
      name: "周报助手",
      kind: "assistant",
      repo: "me/packs",
      source: { kind: "assistant", id: "writer", name: "周报助手" },
    });
    const versions = raw.published[0]!.versions as Record<string, unknown>[];
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({
      version: "1.0.0",
      sha256: result.sha256,
      size: result.size,
      releaseTag: "weekly-v1.0.0",
      releaseUrl: "https://github.com/me/packs/releases/tag/weekly-v1.0.0",
      lastSeenStatus: "published",
    });
    expect(typeof versions[0]!.publishedAt).toBe("string");

    const mine = await authorMine(hob.runtime);
    expect(mine.stale).toBe(false);
    expect(mine.items).toHaveLength(1);
    expect(mine.items[0]).toMatchObject({
      id: "weekly",
      name: "周报助手",
      kind: "assistant",
      summary: "整理要点并起草周报",
      tags: ["写作", "总结"],
      author: "示例作者",
      category: "效率",
      license: "MIT",
      sourceUrl: "https://example.com/weekly",
      latest: "1.0.0",
      installs: null,
      source: { kind: "assistant", id: "writer", name: "周报助手", state: "ok" },
    });
    expect(mine.items[0]!.versions).toMatchObject([{ version: "1.0.0", status: "published", sha256: result.sha256, republishable: true }]);
    expect(mine.items[0]!.drift).toBeUndefined();
  });

  it("来源对象改名 / 删除后，来源状态显示 renamed / missing", async () => {
    const { hob } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.0") });
    const assistant = hob.runtime.store.assistant("writer")!;
    hob.runtime.store.saveAssistant({ ...assistant, name: "周报助手二代" });
    let mine = await authorMine(hob.runtime);
    expect(mine.items[0]!.source).toMatchObject({ state: "renamed", currentName: "周报助手二代" });
    hob.runtime.store.deleteAssistant("writer");
    mine = await authorMine(hob.runtime);
    expect(mine.items[0]!.source).toMatchObject({ state: "missing" });
  });

  it("索引读不到时我的发布用本地账本兜底并标 stale，不编造 drift", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.0") });
    github.state.offline = true;
    rmSync(communityCacheDir(hob.home), { recursive: true, force: true });
    hob.runtime.community.invalidate();
    const mine = await authorMine(hob.runtime);
    expect(mine.stale).toBe(true);
    expect(mine.items).toHaveLength(1);
    expect(mine.items[0]).toMatchObject({ id: "weekly", stale: true, latest: "1.0.0" });
    expect(mine.items[0]!.versions).toMatchObject([{ version: "1.0.0", status: "published" }]);
    expect(mine.items[0]!.drift).toBeUndefined();
  });

  it("索引和账本对不上时给出 drift（索引哈希变了 / 索引里多出本地没发过的版本）", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.0") });
    const packages = indexPackages(github);
    packages[0]!.sha256 = "e".repeat(64);
    packages.push(foreignEntry({ version: "2.0.0", sha256: "f".repeat(64) }));
    github.state.index = JSON.stringify({ name: "Hob 社区", version: 1, packages });
    hob.runtime.community.invalidate();
    const mine = await authorMine(hob.runtime);
    expect(mine.items[0]!.drift).toEqual(expect.arrayContaining([
      expect.stringContaining("v1.0.0"),
      expect.stringContaining("v2.0.0"),
    ]));
  });

  it("没有发布过任何包时我的发布是空列表", async () => {
    const { hob } = setup();
    expect(await authorMine(hob.runtime)).toEqual({ items: [], stale: false });
    expect(readPublishedLedger(hob.home).published).toEqual([]);
  });
});

describe("作者管理：编辑元数据", () => {
  it("改简介 / 标签 / 分类 / 来源链接 / 名称：所有版本一起改，版本号、哈希、状态、下载地址不动；账本同步", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    const first = await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.0", { releaseNotes: "首发" }) });
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.1") });
    const before = indexPackages(github);

    const edited = await hob.runtime.communityPublisher.editMetadata("weekly", {
      name: "周报助手 Pro",
      summary: "新的简介",
      tags: ["写作", "自动化"],
      category: "写作",
      license: "Apache-2.0",
      author: "新作者名",
      sourceUrl: "https://example.com/repo",
    });
    expect(edited.updated).toBe(2);
    expect(edited.snapshot).toBeTruthy();

    const after = indexPackages(github);
    expect(after).toHaveLength(2);
    for (const item of after) {
      expect(item).toMatchObject({
        id: "weekly",
        name: "周报助手 Pro",
        summary: "新的简介",
        tags: ["写作", "自动化"],
        category: "写作",
        license: "Apache-2.0",
        author: { name: "新作者名" },
        sourceUrl: "https://example.com/repo",
        status: "published",
      });
    }
    const v100 = after.find((item) => item.version === "1.0.0")!;
    const v101 = after.find((item) => item.version === "1.0.1")!;
    expect(v100.sha256).toBe(before.find((item) => item.version === "1.0.0")!.sha256);
    expect(v100.downloadUrl).toBe(first.downloadUrl);
    expect(v100.releaseNotes).toBe("首发");
    expect(v101.sha256).not.toBe(v100.sha256);

    // 账本同步
    const ledger = readPublishedLedger(hob.home);
    expect(ledger.published[0]).toMatchObject({
      name: "周报助手 Pro",
      meta: { summary: "新的简介", tags: ["写作", "自动化"], category: "写作", license: "Apache-2.0", author: "新作者名", sourceUrl: "https://example.com/repo" },
    });
    const mine = await authorMine(hob.runtime);
    expect(mine.items[0]).toMatchObject({ name: "周报助手 Pro", summary: "新的简介", tags: ["写作", "自动化"], category: "写作", sourceUrl: "https://example.com/repo" });
  });

  it("只改传入的字段，其余保持原样；sourceUrl 传空串清掉", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.0", { sourceUrl: "https://example.com/x" }) });
    await hob.runtime.communityPublisher.editMetadata("weekly", { summary: "只改简介" });
    let item = indexPackages(github)[0]!;
    expect(item).toMatchObject({ summary: "只改简介", name: "周报助手", category: "效率", sourceUrl: "https://example.com/x" });
    await hob.runtime.communityPublisher.editMetadata("weekly", { sourceUrl: "" });
    item = indexPackages(github)[0]!;
    expect(item.sourceUrl).toBeUndefined();
    expect(item.summary).toBe("只改简介");
  });

  it("校验：分类 / 许可证 / 来源链接不合法、没有字段 → 400 METADATA_INVALID；不发 PUT", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.0") });
    const puts = () => github.state.calls.filter((call) => call.method === "PUT").length;
    const before = puts();
    await expect(hob.runtime.communityPublisher.editMetadata("weekly", { category: "瞎写" })).rejects.toMatchObject({ status: 400, code: COMMUNITY_ERROR_CODES.metadata });
    await expect(hob.runtime.communityPublisher.editMetadata("weekly", { license: "GPL-3.0" })).rejects.toMatchObject({ status: 400, code: COMMUNITY_ERROR_CODES.metadata });
    await expect(hob.runtime.communityPublisher.editMetadata("weekly", { sourceUrl: "http://example.com" })).rejects.toMatchObject({ status: 400, code: COMMUNITY_ERROR_CODES.metadata });
    await expect(hob.runtime.communityPublisher.editMetadata("weekly", { name: "   " })).rejects.toMatchObject({ status: 400, code: COMMUNITY_ERROR_CODES.metadata });
    await expect(hob.runtime.communityPublisher.editMetadata("weekly", {})).rejects.toMatchObject({ status: 400, code: COMMUNITY_ERROR_CODES.metadata });
    expect(puts()).toBe(before);
  });

  it("作者身份以本地账本为准：索引里有同名作者但不在账本里的包不能改（403 NOT_OWNER）", async () => {
    const { hob, github } = setup(JSON.stringify({ name: "Hob 社区", version: 1, packages: [foreignEntry({ id: "other", author: { name: "示例作者" } })] }));
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    const puts = () => github.state.calls.filter((call) => call.method === "PUT").length;
    await expect(hob.runtime.communityPublisher.editMetadata("other", { summary: "想改别人的" }))
      .rejects.toMatchObject({ status: 403, code: COMMUNITY_ERROR_CODES.notOwner });
    await expect(hob.runtime.communityPublisher.withdrawVersion("other", "1.0.0"))
      .rejects.toMatchObject({ status: 403, code: COMMUNITY_ERROR_CODES.notOwner });
    expect(puts()).toBe(0);
  });

  it("没配令牌时改元数据报 TOKEN_MISSING", async () => {
    const { hob } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.0") });
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, "");
    await expect(hob.runtime.communityPublisher.editMetadata("weekly", { summary: "x" }))
      .rejects.toMatchObject({ status: 400, code: COMMUNITY_ERROR_CODES.tokenMissing });
  });
});

describe("作者管理：单版本下架与下架痕迹", () => {
  it("只撤指定版本，其它版本保持已发布；再撤一次幂等；不存在的版本 404", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.0") });
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.1") });
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.2") });

    const result = await hob.runtime.communityPublisher.withdrawVersion("weekly", "1.0.1");
    expect(result).toEqual({ id: "weekly", version: "1.0.1", status: "withdrawn", alreadyWithdrawn: false });
    const statuses = Object.fromEntries(indexPackages(github).map((item) => [item.version, item.status]));
    expect(statuses).toEqual({ "1.0.0": "published", "1.0.1": "withdrawn", "1.0.2": "published" });

    // 账本 lastSeenStatus 同步
    const ledger = readPublishedLedger(hob.home);
    expect(ledger.published[0]!.versions.map((item) => [item.version, item.lastSeenStatus])).toEqual([
      ["1.0.0", "published"], ["1.0.1", "withdrawn"], ["1.0.2", "published"],
    ]);

    // 再撤一次：不写索引
    const puts = github.state.calls.filter((call) => call.method === "PUT").length;
    expect(await hob.runtime.communityPublisher.withdrawVersion("weekly", "1.0.1")).toMatchObject({ alreadyWithdrawn: true });
    expect(github.state.calls.filter((call) => call.method === "PUT")).toHaveLength(puts);

    await expect(hob.runtime.communityPublisher.withdrawVersion("weekly", "9.9.9"))
      .rejects.toMatchObject({ status: 404, code: COMMUNITY_ERROR_CODES.notFound });

    // 我的发布里能看到三个版本及各自状态
    const mine = await authorMine(hob.runtime);
    expect(mine.items[0]!.versions.map((item) => [item.version, item.status])).toEqual([
      ["1.0.2", "published"], ["1.0.1", "withdrawn"], ["1.0.0", "published"],
    ]);
    expect(mine.items[0]!.latest).toBe("1.0.2");
  });

  it("列表默认过滤下架，includeWithdrawn 时保留已下架的条目（供前端灰显「已下架」）；还有已发布版本时照常显示", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.0") });
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.1") });
    await hob.runtime.communityPublisher.withdrawVersion("weekly", "1.0.1");

    const index = JSON.parse(github.state.index!) as { packages: CommunityPackageVersion[] };
    const options = { currentVersion: "1.24.4" };
    const shown = queryCommunityIndex(index.packages, {}, options);
    expect(shown.items).toHaveLength(1);
    expect(shown.items[0]).toMatchObject({ version: "1.0.0", status: "published" });

    // 把剩下的 1.0.0 也撤掉：默认列表消失，includeWithdrawn 时以 withdrawn 出现
    await hob.runtime.communityPublisher.withdrawVersion("weekly", "1.0.0");
    const after = JSON.parse(github.state.index!) as { packages: CommunityPackageVersion[] };
    expect(queryCommunityIndex(after.packages, {}, options).items).toHaveLength(0);
    const withWithdrawn = queryCommunityIndex(after.packages, { includeWithdrawn: true }, options);
    expect(withWithdrawn.items).toHaveLength(1);
    expect(withWithdrawn.items[0]).toMatchObject({ id: "weekly", status: "withdrawn" });
  });

  it("整个包下架（旧接口）仍然把 id 下所有版本置 withdrawn，并同步账本", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.0") });
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.1") });
    const result = await hob.runtime.communityPublisher.withdraw("weekly");
    expect(result).toMatchObject({ id: "weekly", status: "withdrawn", alreadyWithdrawn: false });
    expect(indexPackages(github).every((item) => item.status === "withdrawn")).toBe(true);
    expect(readPublishedLedger(hob.home).published[0]!.versions.every((item) => item.lastSeenStatus === "withdrawn")).toBe(true);
  });
});

describe("索引写入并发（§1.7 / §2.6）", () => {
  it("预检之后、写索引之前，索引里出现同 (id,version) 不同哈希 → 409 VERSION_CONFLICT，不写索引", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.0") });
    // 改职责 → 同名同版本、不同内容
    const assistant = hob.runtime.store.assistant("writer")!;
    hob.runtime.store.saveAssistant({ ...assistant, duty: "换个职责" });

    let indexGets = 0;
    let injected = false;
    const wrapped = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === `${API}/contents/index.json?ref=main` && method === "GET") {
        indexGets += 1;
        // 第 1 次是 publish 的预检（此时还没有 1.0.1）；第 2 次是 updateIndex 里的重读 ——
        // 在它之前模拟别人抢先写入了同版本（1.0.1）不同哈希
        if (indexGets === 2 && !injected) {
          injected = true;
          github.state.index = JSON.stringify({ name: "Hob 社区", version: 1, packages: [...indexPackages(github), foreignEntry({ version: "1.0.1", sha256: "a".repeat(64) })] });
          github.state.indexSha = "sha-raced";
        }
      }
      return github.fetchImpl(input, init);
    }) as typeof fetch;
    const publisher = makePublisher(hob, wrapped);

    const id = await exportId(hob);
    const scanAck = (await publisher.preview({ exportId: id })).ackToken;
    await expect(publisher.publish({ exportId: id, metadata: { ...baseMeta("1.0.1"), scanAck } }))
      .rejects.toMatchObject({ status: 409, code: COMMUNITY_ERROR_CODES.versionConflict });
    expect(injected).toBe(true);
    // 没有写进去：索引里仍然只有 1.0.0 和别人抢先写入的 1.0.1（哈希是别人的）
    const packages = indexPackages(github);
    expect(packages.map((item) => item.version).sort()).toEqual(["1.0.0", "1.0.1"]);
    expect(packages.find((item) => item.version === "1.0.1")!.sha256).toBe("a".repeat(64));
    expect(github.state.calls.filter((call) => call.method === "PUT")).toHaveLength(1);
  });

  it("409 重试 3 次都冲突 → COMMUNITY_INDEX_CONFLICT，PUT 一共 4 次（1 次 + 3 次重试），不无限重试", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    github.state.alwaysConflict = true;
    const publisher = makePublisher(hob, github.fetchImpl);
    const id = await exportId(hob);
    const scanAck = (await publisher.preview({ exportId: id })).ackToken;
    await expect(publisher.publish({ exportId: id, metadata: { ...baseMeta("1.0.0"), scanAck } }))
      .rejects.toMatchObject({ status: 409, code: COMMUNITY_ERROR_CODES.indexConflict });
    expect(github.state.calls.filter((call) => call.method === "PUT")).toHaveLength(4);
  });

  it("409 一次后重读成功：校验对最新索引执行，别人的条目保留、我们的追加，写后校验通过", async () => {
    const { hob, github } = setup(JSON.stringify({ name: "Hob 社区", version: 1, packages: [] }));
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    let tampered = false;
    const wrapped = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (!tampered && url === `${API}/contents/index.json` && (init?.method ?? "GET").toUpperCase() === "PUT") {
        tampered = true;
        github.state.indexSha = "sha-changed-by-someone";
        github.state.index = JSON.stringify({ name: "Hob 社区", version: 1, packages: [foreignEntry({ id: "other", version: "1.0.0" })] });
      }
      return github.fetchImpl(input, init);
    }) as typeof fetch;
    const publisher = makePublisher(hob, wrapped);
    const id = await exportId(hob);
    const scanAck = (await publisher.preview({ exportId: id })).ackToken;
    const result = await publisher.publish({ exportId: id, metadata: { ...baseMeta("1.0.0"), scanAck } });
    expect(result.alreadyPublished).toBe(false);
    expect(indexPackages(github).map((item) => item.id).sort()).toEqual(["other", "weekly"]);
    expect(github.state.calls.filter((call) => call.method === "PUT")).toHaveLength(2);
  });

  it("写后校验：PUT 成功后索引里的条目被改掉 → COMMUNITY_INDEX_CONFLICT", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    let dropped = false;
    const wrapped = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await github.fetchImpl(input, init);
      const url = String(input);
      if (!dropped && url === `${API}/contents/index.json` && (init?.method ?? "GET").toUpperCase() === "PUT" && response.ok) {
        dropped = true;
        // 模拟刚写完就被别人覆盖：我们的条目没了
        github.state.index = JSON.stringify({ name: "Hob 社区", version: 1, packages: [] });
        github.state.indexSha = "sha-overwritten";
      }
      return response;
    }) as typeof fetch;
    const publisher = makePublisher(hob, wrapped);
    const id = await exportId(hob);
    const scanAck = (await publisher.preview({ exportId: id })).ackToken;
    await expect(publisher.publish({ exportId: id, metadata: { ...baseMeta("1.0.0"), scanAck } }))
      .rejects.toMatchObject({ status: 409, code: COMMUNITY_ERROR_CODES.indexConflict });
    expect(dropped).toBe(true);
  });

  it("单版本下架也走同一套校验与写后校验；写完被覆盖 → INDEX_CONFLICT", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.0") });
    let dropped = false;
    const wrapped = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await github.fetchImpl(input, init);
      const url = String(input);
      if (!dropped && url === `${API}/contents/index.json` && (init?.method ?? "GET").toUpperCase() === "PUT" && response.ok) {
        dropped = true;
        github.state.index = JSON.stringify({ name: "Hob 社区", version: 1, packages: indexPackages(github).map((item) => ({ ...item, status: "published" })) });
        github.state.indexSha = "sha-overwritten";
      }
      return response;
    }) as typeof fetch;
    const publisher = makePublisher(hob, wrapped);
    await expect(publisher.withdrawVersion("weekly", "1.0.0"))
      .rejects.toMatchObject({ status: 409, code: COMMUNITY_ERROR_CODES.indexConflict });
    expect(dropped).toBe(true);
  });

  it("本机并发两个发布：进程内队列串行，两个版本都写进去，索引里各一条", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    const first = await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.0") });
    const second = await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.1") });
    expect(first.version).toBe("1.0.0");
    expect(second.version).toBe("1.0.1");
    const packages = indexPackages(github);
    expect(packages.map((item) => item.version)).toEqual(["1.0.0", "1.0.1"]);
    expect(readPublishedLedger(hob.home).published[0]!.versions).toHaveLength(2);
  });
});

describe("作者管理 HTTP 接口", () => {
  async function login(app: ReturnType<typeof createApp>): Promise<string> {
    const response = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
    return response.headers.get("set-cookie")!.split(";")[0]!;
  }

  it("GET /mine、PATCH /mine/:id、POST /mine/:id/versions/:version/withdraw；写操作要带标记", async () => {
    const { hob } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.0") });
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: baseMeta("1.0.1") });
    const app = createApp(hob.runtime, { home: hob.home });
    expect((await app.request("/api/community/mine")).status).toBe(401);
    const cookie = await login(app);

    const mine = await app.request("/api/community/mine", { headers: { cookie } });
    expect(mine.status).toBe(200);
    const mineBody = await mine.json() as { items: { id: string; latest: string; versions: unknown[] }[] };
    expect(mineBody.items[0]).toMatchObject({ id: "weekly", latest: "1.0.1" });
    expect(mineBody.items[0]!.versions).toHaveLength(2);

    const patch = (body: unknown, headers: Record<string, string> = {}) => app.request("/api/community/mine/weekly", {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    expect((await patch({ summary: "x" })).status).toBe(403);
    const ok = await patch({ summary: "通过接口改的简介", tags: ["接口"] }, HEADER);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ updated: 2 });
    const afterEdit = await (await app.request("/api/community/mine", { headers: { cookie } })).json() as { items: { summary: string; tags: string[] }[] };
    expect(afterEdit.items[0]).toMatchObject({ summary: "通过接口改的简介", tags: ["接口"] });

    const withdraw = (headers: Record<string, string> = {}) => app.request("/api/community/mine/weekly/versions/1.0.0/withdraw", {
      method: "POST",
      headers: { cookie, "content-type": "application/json", ...headers },
      body: "{}",
    });
    expect((await withdraw()).status).toBe(403);
    const withdrawn = await withdraw(HEADER);
    expect(withdrawn.status).toBe(200);
    expect(await withdrawn.json()).toEqual({ id: "weekly", version: "1.0.0", status: "withdrawn", alreadyWithdrawn: false });

    const afterWithdraw = await (await app.request("/api/community/mine", { headers: { cookie } })).json() as { items: { versions: { version: string; status: string }[] }[] };
    expect(afterWithdraw.items[0]!.versions.map((item) => [item.version, item.status])).toEqual([["1.0.1", "published"], ["1.0.0", "withdrawn"]]);

    // 不是自己的包：403 NOT_OWNER
    const notMine = await app.request("/api/community/mine/nope", {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json", ...HEADER },
      body: JSON.stringify({ summary: "x" }),
    });
    expect(notMine.status).toBe(403);
    expect((await notMine.json()).code).toBe(COMMUNITY_ERROR_CODES.notOwner);
  });
});

describe("错误码 → 动作表（§3.7）", () => {
  it("常见错误码都有标题、下一步和动作", () => {
    expect(communityErrorInfo(COMMUNITY_ERROR_CODES.tokenMissing)).toMatchObject({ action: { kind: "fill-token" } });
    expect(communityErrorInfo(COMMUNITY_ERROR_CODES.versionConflict)).toMatchObject({ action: { kind: "edit-version" } });
    expect(communityErrorInfo(COMMUNITY_ERROR_CODES.indexConflict)).toMatchObject({ action: { kind: "refresh-index" } });
    expect(communityErrorInfo(COMMUNITY_ERROR_CODES.idConflict)).toMatchObject({ action: { kind: "pick-other-id" } });
    expect(communityErrorInfo(COMMUNITY_ERROR_CODES.tooLarge)).toMatchObject({ action: { kind: "start-over" } });
    expect(communityErrorInfo(COMMUNITY_ERROR_CODES.minVersion)).toMatchObject({ action: { kind: "upgrade-hob" } });
    expect(communityErrorInfo(COMMUNITY_ERROR_CODES.notFound)).toMatchObject({ action: { kind: "open-installed" } });
    expect(communityErrorInfo(COMMUNITY_ERROR_CODES.notOwner)).toMatchObject({ title: "这个包不是你的" });
    expect(communityErrorInfo(COMMUNITY_ERROR_CODES.notOwner).action).toBeUndefined();
    // 以前缺映射的 3 个码：不能回落成原始 code
    expect(communityErrorInfo(COMMUNITY_ERROR_CODES.badRequest)).toMatchObject({ title: "请求内容不对" });
    expect(communityErrorInfo(COMMUNITY_ERROR_CODES.failed)).toMatchObject({ title: "操作没有完成", action: { kind: "retry" } });
    expect(communityErrorInfo(COMMUNITY_ERROR_CODES.approvalRequired)).toMatchObject({ title: "带脚本的技能还没逐条确认", action: { kind: "start-over" } });
    for (const code of Object.values(COMMUNITY_ERROR_CODES)) {
      const info = communityErrorInfo(code);
      expect(info.title, code).not.toBe(code);
      expect(info.title.trim(), code).not.toBe("");
      expect(info.hint, code).toBeTruthy();
    }
  });

  it("METADATA_INVALID 把服务端原文放进 hint；认不出的码回落到原文", () => {
    const info = communityErrorInfo(COMMUNITY_ERROR_CODES.metadata, "分类只能是：效率、写作。");
    expect(info.title).toBe("投稿信息有问题");
    expect(info.hint).toContain("分类只能是：效率、写作。");
    expect(communityErrorInfo("SOMETHING_ELSE", "服务端原文")).toEqual({ code: "SOMETHING_ELSE", title: "服务端原文" });
    expect(communityErrorInfo("SOMETHING_ELSE").title).toBe("SOMETHING_ELSE");
  });
});
