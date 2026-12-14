// 一键投稿 / 下架：用假 fetch 验证请求构造（绝不真的调 GitHub），以及幂等、版本冲突和令牌缺失。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { COMMUNITY_ERROR_CODES, COMMUNITY_TOKEN_SECRET, type CommunityPublishRequest } from "../../shared/community.ts";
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
const TOKEN = "ghp_test_token_value";

interface Call { method: string; url: string; headers: Record<string, string>; body: unknown }

/** 极简 GitHub：contents + releases + assets，够验证请求构造。 */
function fakeGitHub(initialIndex: string | null = null) {
  const state = {
    calls: [] as Call[],
    index: initialIndex,
    indexSha: initialIndex ? "sha-1" : "",
    releases: [] as { id: number; tag: string; html_url: string }[],
    assets: [] as { id: number; release: number; name: string; url: string }[],
    nextId: 100,
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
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
    if (url === `${API}/contents/index.json` && method === "PUT") {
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

/** 先走发布前预览拿 ackToken，再带 scanAck 发布（和前端流程一致）。 */
async function publishWithAck(hob: TestHob, request: CommunityPublishRequest) {
  const scanAck = request.metadata.scanAck ?? (await hob.runtime.communityPublisher.preview({
    ...(request.exportId ? { exportId: request.exportId } : {}),
    ...(request.packageBase64 ? { packageBase64: request.packageBase64 } : {}),
  })).ackToken;
  return hob.runtime.communityPublisher.publish({ ...request, metadata: { ...request.metadata, scanAck } });
}

const githubCalls = (calls: Call[]) => calls.filter((call) => call.url.startsWith("https://api.github.com") || call.url.startsWith(UPLOAD));

describe("社区投稿", () => {
  it("上传 Release 附件并用 Contents API 写 index.json（带 sha、分支和提交说明）", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    const result = await publishWithAck(hob, {
      exportId: await exportId(hob),
      metadata: { id: "weekly", name: "周报助手", summary: "整理要点并起草周报", category: "效率", tags: ["写作", "总结"], license: "MIT", version: "1.0.0", releaseNotes: "首发" },
    });

    expect(result).toMatchObject({ id: "weekly", version: "1.0.0", kind: "assistant", alreadyPublished: false, size: expect.any(Number) });
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.downloadUrl).toBe(`https://github.com/me/packs/releases/download/weekly-v1.0.0/weekly-1.0.0.hobpack`);
    expect(result.releaseUrl).toBe("https://github.com/me/packs/releases/tag/weekly-v1.0.0");

    const calls = githubCalls(github.state.calls);
    // 令牌只放在请求头里
    for (const call of calls) expect(call.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(result)).not.toContain(TOKEN);

    // 1) 读索引 2) 查 tag 3) 建 Release 4) 列附件 5) 传附件 6) 重读索引再写（防并发覆盖）7) 写后校验再读一次
    const short = (url: string): string => url.replace("https://api.github.com", "").replace(UPLOAD, "uploads");
    expect(calls.map((call) => `${call.method} ${short(call.url)}`)).toEqual([
      "GET /repos/me/packs/contents/index.json?ref=main",
      "GET /repos/me/packs/releases/tags/weekly-v1.0.0",
      "POST /repos/me/packs/releases",
      "GET /repos/me/packs/releases/100/assets?per_page=100",
      "POST uploads/releases/100/assets?name=weekly-1.0.0.hobpack",
      "GET /repos/me/packs/contents/index.json?ref=main",
      "PUT /repos/me/packs/contents/index.json",
      "GET /repos/me/packs/contents/index.json?ref=main",
    ]);
    const upload = calls.find((call) => call.url.startsWith(UPLOAD))!;
    expect(upload.headers["content-type"]).toBe("application/zip");
    expect(upload.body).toBeInstanceOf(Uint8Array);

    // 写回的索引：保留顶层字段，packages 里是新条目
    const put = calls.find((call) => call.method === "PUT")!;
    const putBody = put.body as { sha?: string; branch: string; message: string; content: string };
    expect(putBody.branch).toBe("main");
    expect(putBody.message).toBe("community: publish weekly 1.0.0");
    expect(putBody.sha).toBeUndefined(); // 仓库里还没有 index.json
    const written = JSON.parse(Buffer.from(putBody.content, "base64").toString("utf8"));
    expect(written.name).toBe("Hob 社区");
    expect(written.packages).toHaveLength(1);
    expect(written.packages[0]).toMatchObject({
      id: "weekly",
      kind: "assistant",
      name: "周报助手",
      summary: "整理要点并起草周报",
      author: { name: "示例作者" },
      version: "1.0.0",
      category: "效率",
      tags: ["写作", "总结"],
      license: "MIT",
      status: "published",
      installs: null,
      releaseNotes: "首发",
      downloadUrl: result.downloadUrl,
      sha256: result.sha256,
      size: result.size,
    });
    expect(written.packages[0].minHobVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(typeof written.updatedAt).toBe("string");
  });

  it("同 id 同版本同哈希再投一次是幂等的：不重复建 Release、不重复写索引", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    const metadata = { id: "weekly", name: "周报助手", summary: "", category: "效率", tags: [], license: "MIT", version: "1.0.0" };
    // 同一个 exportId 重试（前端失败重试就是这样）
    const id = await exportId(hob);
    const first = await publishWithAck(hob, { exportId: id, metadata });
    const releaseCalls = github.state.calls.filter((call) => call.method === "POST" && call.url === `${API}/releases`).length;
    const putCalls = github.state.calls.filter((call) => call.method === "PUT").length;

    const second = await publishWithAck(hob, { exportId: id, metadata });
    expect(second.alreadyPublished).toBe(true);
    expect(second.sha256).toBe(first.sha256);
    expect(second.downloadUrl).toBe(first.downloadUrl);
    expect(github.state.calls.filter((call) => call.method === "POST" && call.url === `${API}/releases`)).toHaveLength(releaseCalls);
    expect(github.state.calls.filter((call) => call.method === "PUT")).toHaveLength(putCalls);
  });

  it("同 id 同版本但包内容变了：409，要求换版本号", async () => {
    const { hob } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    const metadata = { id: "weekly", name: "周报助手", summary: "", category: "效率", tags: [], license: "MIT", version: "1.0.0" };
    await publishWithAck(hob, { exportId: await exportId(hob), metadata });
    // 改一下助手的职责，包内容就变了（同名同版本）
    const assistant = hob.runtime.store.assistant("writer")!;
    hob.runtime.store.saveAssistant({ ...assistant, duty: "换个职责" });
    await expect(publishWithAck(hob, { exportId: await exportId(hob), metadata }))
      .rejects.toMatchObject({ status: 409, code: COMMUNITY_ERROR_CODES.versionConflict });
  });

  it("新版本追加到同一个 id，旧版本保留；下架把该 id 的所有版本改成 withdrawn", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    const base = { id: "weekly", name: "周报助手", summary: "", category: "效率", tags: [], license: "MIT" };
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: { ...base, version: "1.0.0" } });
    await publishWithAck(hob, { exportId: await exportId(hob), metadata: { ...base, version: "1.0.1" } });

    const written = JSON.parse(github.state.index!);
    expect(written.packages.map((item: { version: string }) => item.version)).toEqual(["1.0.0", "1.0.1"]);

    const withdrawn = await hob.runtime.communityPublisher.withdraw("weekly");
    expect(withdrawn).toEqual({ id: "weekly", status: "withdrawn", versions: ["1.0.0", "1.0.1"], alreadyWithdrawn: false });
    const afterWithdraw = JSON.parse(github.state.index!);
    expect(afterWithdraw.packages.every((item: { status: string }) => item.status === "withdrawn")).toBe(true);

    // 再下一次：不写索引
    const puts = github.state.calls.filter((call) => call.method === "PUT").length;
    expect(await hob.runtime.communityPublisher.withdraw("weekly")).toMatchObject({ alreadyWithdrawn: true });
    expect(github.state.calls.filter((call) => call.method === "PUT")).toHaveLength(puts);

    await expect(hob.runtime.communityPublisher.withdraw("nope")).rejects.toMatchObject({ status: 404, code: COMMUNITY_ERROR_CODES.notFound });
  });

  it("已下架的版本不能再用同一个版本号发布", async () => {
    const { hob } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    const metadata = { id: "weekly", name: "周报助手", summary: "", category: "效率", tags: [], license: "MIT", version: "1.0.0" };
    const id = await exportId(hob);
    await publishWithAck(hob, { exportId: id, metadata });
    await hob.runtime.communityPublisher.withdraw("weekly");
    await expect(publishWithAck(hob, { exportId: id, metadata }))
      .rejects.toMatchObject({ status: 409, code: COMMUNITY_ERROR_CODES.versionConflict });
  });

  it("写索引撞上并发修改（409）时重读再写，写后校验通过", async () => {
    const { hob, github } = setup(JSON.stringify({ name: "Hob 社区", version: 1, packages: [] }));
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    // 第一次 PUT 之前模拟别人先改了仓库：sha 变掉
    let tampered = false;
    const original = github.fetchImpl;
    const wrapped = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (!tampered && url === `${API}/contents/index.json` && (init?.method ?? "GET").toUpperCase() === "PUT") {
        tampered = true;
        github.state.indexSha = "sha-changed-by-someone";
        github.state.index = JSON.stringify({ name: "Hob 社区", version: 1, packages: [{ id: "other", kind: "assistant", name: "别的", version: "1.0.0", sha256: "c".repeat(64), size: 1, downloadUrl: "https://example.test/x.hobpack" }] });
      }
      return original(input, init);
    }) as typeof fetch;
    const publisher = new (hob.runtime.communityPublisher.constructor as typeof import("../src/community-publish.ts").CommunityPublisher)(hob.home, hob.runtime.community, { fetchImpl: wrapped, retryDelaysMs: [0, 0, 0] });

    const id = await exportId(hob);
    const scanAck = (await publisher.preview({ exportId: id })).ackToken;
    const result = await publisher.publish({ exportId: id, metadata: { id: "weekly", name: "周报助手", summary: "", category: "效率", tags: [], license: "MIT", version: "1.0.0", scanAck } });
    expect(result.alreadyPublished).toBe(false);
    const written = JSON.parse(github.state.index!);
    // 别人写的条目还在，我们的新条目追加进去
    expect(written.packages.map((item: { id: string }) => item.id).sort()).toEqual(["other", "weekly"]);
  });

  it("令牌没配：明确报错并提示先配置；令牌只写不读回", async () => {
    const { hob } = setup();
    await expect(publishWithAck(hob, { exportId: await exportId(hob), metadata: { name: "周报助手", summary: "", category: "效率", tags: [], license: "MIT" } }))
      .rejects.toMatchObject({ status: 400, code: COMMUNITY_ERROR_CODES.tokenMissing });
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    expect(hob.runtime.community.settings()).not.toHaveProperty("token");
  });

  it("元数据校验：许可证必填且只接受可再分发的四种；分类必须是已知值；版本要 SemVer", async () => {
    const { hob } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    const id = await exportId(hob);
    const base = { id: "weekly", name: "周报助手", summary: "", category: "效率", tags: [], version: "1.0.0" };
    await expect(publishWithAck(hob, { exportId: id, metadata: { ...base } }))
      .rejects.toMatchObject({ status: 400, code: COMMUNITY_ERROR_CODES.metadata });
    await expect(publishWithAck(hob, { exportId: id, metadata: { ...base, license: "GPL-3.0" } }))
      .rejects.toMatchObject({ status: 400, code: COMMUNITY_ERROR_CODES.metadata });
    await expect(publishWithAck(hob, { exportId: id, metadata: { ...base, license: "MIT", category: "瞎写" } }))
      .rejects.toMatchObject({ status: 400, code: COMMUNITY_ERROR_CODES.metadata });
    await expect(publishWithAck(hob, { exportId: id, metadata: { ...base, license: "MIT", version: "1.0" } }))
      .rejects.toMatchObject({ status: 400, code: COMMUNITY_ERROR_CODES.metadata });
    await expect(publishWithAck(hob, { exportId: "ex-nope", metadata: { ...base, license: "MIT" } }))
      .rejects.toMatchObject({ status: 410, code: COMMUNITY_ERROR_CODES.exportExpired });
  });

  it("不是 .hobpack 的字节直接拒绝，不会传到 GitHub", async () => {
    const { hob, github } = setup();
    writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
    await expect(publishWithAck(hob, {
      packageBase64: Buffer.from("not a zip").toString("base64"),
      metadata: { name: "周报助手", summary: "", category: "效率", tags: [], license: "MIT" },
    })).rejects.toMatchObject({ status: 422, code: COMMUNITY_ERROR_CODES.metadata });
    expect(github.state.calls).toHaveLength(0);
  });
});
