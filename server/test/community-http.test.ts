// 社区市场 HTTP 接口：鉴权 / 写标记、列表、详情、安装（复用分享包导入流程）、设置、投稿与下架的前置错误。
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http.ts";
import { COMMUNITY_ERROR_CODES } from "../../shared/community.ts";
import { makeHob, type TestHob } from "./helpers.ts";
import { makePack, sha256 } from "./hobpack-fixtures.ts";

const HEADER = { "x-hob-pack-request": "1" };
const INDEX_URL = "https://community.test/index.json";
const PACK_URL = "https://community.test/weekly.hobpack";

const hobbits: TestHob[] = [];
afterEach(() => { for (const hob of hobbits.splice(0)) hob.close(); });

const pack = makePack({
  "assistants/a1/profile.json": '{"name":"周报助手","duty":"整理周报"}',
  "assistants/a1/skills/summary/SKILL.md": '---\nname: summary\ndescription: "按周汇总"\nmetadata:\n  title: 周报\n---\n\n正文\n',
  "assistants/a1/skills/summary/scripts/run.sh": "#!/bin/sh\necho hi\n",
}, { minHobVersion: "1.0.0" });

function indexWith(packages: unknown[]): string {
  return JSON.stringify({ name: "测试社区", version: 1, updatedAt: "2026-12-06T00:00:00Z", packages });
}

function entry(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "weekly",
    kind: "assistant",
    name: "周报助手",
    summary: "整理要点并起草周报",
    author: { name: "示例作者" },
    version: "1.0.0",
    category: "效率",
    tags: ["写作"],
    downloadUrl: PACK_URL,
    size: pack.byteLength,
    sha256: sha256(pack),
    minHobVersion: "1.0.0",
    license: "MIT",
    status: "published",
    publishedAt: "2026-12-06T00:00:00Z",
    updatedAt: "2026-12-06T00:00:00Z",
    installs: null,
    ...over,
  };
}

function setup(packages: unknown[] = []) {
  const body = indexWith(packages);
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === INDEX_URL) return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    if (url === PACK_URL) return new Response(pack, { status: 200, headers: { "content-type": "application/zip" } });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const hob = makeHob({}, { fetchImpl });
  hobbits.push(hob);
  hob.runtime.community.saveSettings({ indexUrl: INDEX_URL });
  return { hob, app: createApp(hob.runtime, { home: hob.home }) };
}

async function login(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
  return response.headers.get("set-cookie")!.split(";")[0]!;
}

describe("社区市场接口", () => {
  it("未登录 401；写操作缺标记 / 跨站 Origin 403", async () => {
    const { app } = setup();
    expect((await app.request("/api/community/packages")).status).toBe(401);
    const cookie = await login(app);
    expect((await app.request("/api/community/packages", { headers: { cookie } })).status).toBe(200);
    const post = (path: string, headers: Record<string, string> = {}) => app.request(path, { method: "POST", headers: { cookie, "content-type": "application/json", ...headers }, body: "{}" });
    const missing = await post("/api/community/install/weekly");
    expect(missing.status).toBe(403);
    expect((await missing.json()).code).toBe(COMMUNITY_ERROR_CODES.forbidden);
    expect((await post("/api/community/install/weekly", { ...HEADER, origin: "https://evil.test" })).status).toBe(403);
    expect((await post("/api/community/publish")).status).toBe(403);
    expect((await post("/api/community/withdraw/weekly")).status).toBe(403);
  });

  it("列表：空索引返回空列表 + 快照；kind 不合法 400；分页参数有上限", async () => {
    const { hob, app } = setup([]);
    const cookie = await login(app);
    const empty = await app.request("/api/community/packages", { headers: { cookie } });
    expect(empty.status).toBe(200);
    const body = await empty.json() as { items: unknown[]; total: number; pageSize: number; page: number; snapshot: { indexUrl: string; stale: boolean; count: number }; currentVersion: string };
    expect(body.pageSize).toBe(24);
    expect(body.page).toBe(1);
    expect(body.items).toEqual([]);
    expect(body.total).toBe(0);
    expect(body.snapshot.indexUrl).toBe(INDEX_URL);
    expect(body.snapshot.stale).toBe(false);
    expect(body.currentVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(hob.runtime.community.currentSnapshot()?.count).toBe(0);

    const badKind = await app.request("/api/community/packages?kind=plugin", { headers: { cookie } });
    expect(badKind.status).toBe(400);
    expect((await badKind.json()).code).toBe(COMMUNITY_ERROR_CODES.badRequest);

    const many = await app.request("/api/community/packages?pageSize=999&page=0", { headers: { cookie } });
    const manyBody = await many.json() as { pageSize: number; page: number };
    expect(manyBody.pageSize).toBe(48);
    expect(manyBody.page).toBe(1);
  });

  it("列表能筛选和搜索；详情给出技能清单；未知 id 404", async () => {
    const { app } = setup([entry(), entry({ id: "other", name: "审稿群", kind: "group", category: "写作" })]);
    const cookie = await login(app);
    const search = await app.request(`/api/community/packages?q=${encodeURIComponent("周报助手")}`, { headers: { cookie } });
    const searchBody = await search.json() as { items: { id: string }[]; total: number };
    expect(searchBody.total).toBe(1);
    expect(searchBody.items[0]!.id).toBe("weekly");

    const group = await app.request("/api/community/packages?kind=group", { headers: { cookie } });
    expect(((await group.json()) as { items: { id: string }[] }).items.map((item) => item.id)).toEqual(["other"]);

    const detail = await app.request("/api/community/packages/weekly", { headers: { cookie } });
    expect(detail.status).toBe(200);
    const detailBody = await detail.json() as { item: { name: string; license: string }; versions: unknown[]; inspection: { available: boolean; skills: { name: string; scripts: number }[] } };
    expect(detailBody.item).toMatchObject({ name: "周报助手", license: "MIT" });
    expect(detailBody.versions).toHaveLength(1);
    expect(detailBody.inspection.available).toBe(true);
    expect(detailBody.inspection.skills).toEqual([expect.objectContaining({ name: "summary", scripts: 1 })]);

    const missing = await app.request("/api/community/packages/nope", { headers: { cookie } });
    expect(missing.status).toBe(404);
    expect((await missing.json()).code).toBe(COMMUNITY_ERROR_CODES.notFound);
  });

  it("安装：下载校验后交给分享包导入流程，返回 importId；哈希不符 422；未知包 404", async () => {
    const { app } = setup([entry()]);
    const cookie = await login(app);
    const installed = await app.request("/api/community/install/weekly", { method: "POST", headers: { cookie, "content-type": "application/json", ...HEADER }, body: JSON.stringify({}) });
    expect(installed.status).toBe(200);
    const result = await installed.json() as { importId: string; packageSha256: string; planRevision: number; preview: { name: string; skillCount: number }; community: { id: string; version: string; license: string; sha256: string } };
    expect(result.packageSha256).toBe(sha256(pack));
    expect(result.preview).toMatchObject({ name: "周报助手", skillCount: 1 });
    expect(result.community).toMatchObject({ id: "weekly", version: "1.0.0", license: "MIT", sha256: sha256(pack) });

    // 返回的 importId 就是分享包导入流程的 id：可以直接改计划
    const plan = await app.request("/api/packs/plan", { method: "POST", headers: { cookie, "content-type": "application/json", ...HEADER }, body: JSON.stringify({ importId: result.importId, expectedRevision: result.planRevision, choices: {} }) });
    expect(plan.status).toBe(200);

    const missing = await app.request("/api/community/install/nope", { method: "POST", headers: { cookie, "content-type": "application/json", ...HEADER }, body: "{}" });
    expect(missing.status).toBe(404);
  });

  it("安装时 sha256 和索引不一致就拒绝（422）", async () => {
    const { app } = setup([entry({ sha256: "f".repeat(64) })]);
    const cookie = await login(app);
    const response = await app.request("/api/community/install/weekly", { method: "POST", headers: { cookie, "content-type": "application/json", ...HEADER }, body: "{}" });
    expect(response.status).toBe(422);
    const body = await response.json() as { code: string; error: string };
    expect(body.code).toBe(COMMUNITY_ERROR_CODES.hashMismatch);
    expect(body.error).toContain("SHA-256");
  });

  it("设置：令牌只写不读回，仓库/分支可改，坏值 400", async () => {
    const { app } = setup();
    const cookie = await login(app);
    const initial = await app.request("/api/community/settings", { headers: { cookie } });
    const initialBody = await initial.json() as Record<string, unknown>;
    expect(initialBody).toMatchObject({ repo: "ldt471146/hob-packages", branch: "main", tokenConfigured: false });
    expect(initialBody.categories).toContain("效率");
    expect(initialBody.licenses).toEqual(["MIT", "Apache-2.0", "CC-BY-4.0", "CC0-1.0"]);
    expect(JSON.stringify(initialBody)).not.toContain("token\"");

    const saved = await app.request("/api/community/settings", { method: "PUT", headers: { cookie, "content-type": "application/json", ...HEADER }, body: JSON.stringify({ repo: "me/packs", branch: "dev", token: "ghp_secret_value" }) });
    expect(saved.status).toBe(200);
    const savedText = await saved.text();
    expect(savedText).not.toContain("ghp_secret_value");
    expect(JSON.parse(savedText)).toMatchObject({ repo: "me/packs", branch: "dev", tokenConfigured: true, indexUrl: "https://raw.githubusercontent.com/me/packs/dev/index.json" });

    const cleared = await app.request("/api/community/settings", { method: "PUT", headers: { cookie, "content-type": "application/json", ...HEADER }, body: JSON.stringify({ clearToken: true }) });
    expect((await cleared.json()).tokenConfigured).toBe(false);

    const bad = await app.request("/api/community/settings", { method: "PUT", headers: { cookie, "content-type": "application/json", ...HEADER }, body: JSON.stringify({ repo: "nope" }) });
    expect(bad.status).toBe(400);
  });

  it("投稿 / 下架：没配令牌时明确报错；刷新索引走强制拉取", async () => {
    const { app } = setup([]);
    const cookie = await login(app);
    const publish = await app.request("/api/community/publish", { method: "POST", headers: { cookie, "content-type": "application/json", ...HEADER }, body: JSON.stringify({ packageBase64: Buffer.from(pack).toString("base64"), metadata: { name: "周报助手", summary: "", category: "效率", tags: [], license: "MIT" } }) });
    expect(publish.status).toBe(400);
    const publishBody = await publish.json() as { code: string; error: string };
    expect(publishBody.code).toBe(COMMUNITY_ERROR_CODES.tokenMissing);
    expect(publishBody.error).toContain("GitHub 令牌");

    const withdraw = await app.request("/api/community/withdraw/weekly", { method: "POST", headers: { cookie, "content-type": "application/json", ...HEADER }, body: "{}" });
    expect(withdraw.status).toBe(400);
    expect((await withdraw.json()).code).toBe(COMMUNITY_ERROR_CODES.tokenMissing);

    const refresh = await app.request("/api/community/refresh", { method: "POST", headers: { cookie, "content-type": "application/json", ...HEADER }, body: "{}" });
    expect(refresh.status).toBe(200);
    expect((await refresh.json()).snapshot.count).toBe(0);
  });
});
