// 装前内容清单：inspection 新字段、按需读正文接口、v1 老包降级（设计 §2.5 / §3.4 / §5.2）。
import { afterEach, describe, expect, it } from "vitest";
import { COMMUNITY_ERROR_CODES } from "../../shared/community.ts";
import { createApp } from "../src/http.ts";
import { summarizePack } from "../src/community-package.ts";
import { makeHob, type TestHob } from "./helpers.ts";
import { makePack, sha256 } from "./hobpack-fixtures.ts";
import { parseMemoryText } from "../src/community-memory.ts";

const HEADER = { "x-hob-pack-request": "1" };
const INDEX_URL = "https://community.test/index.json";
const HIDDEN = "（含敏感内容，已隐藏）";

const hobbits: TestHob[] = [];
afterEach(() => { for (const hob of hobbits.splice(0)) hob.close(); });

const knowledgeText = `写作风格指南\n${"x".repeat(33_000)}`;
const knowledgeHash = sha256(knowledgeText);
const blobPath = `knowledge/blobs/${knowledgeHash}.md`;
const binaryAsset = new Uint8Array([0, 1, 2, 3, 255, 254, 0, 128]);
const binaryPath = `assets/${sha256(binaryAsset)}.webp`;

const memoryText = [
  "<!-- 2026-12-14 10:00:00 [abcd1234] -->",
  "第一条记忆的标题",
  "第一条记忆的正文，讲的是写作偏好。",
  "",
  "<!-- 2026-12-14 10:00:01 [abcd1234] -->",
  "第二条带密钥的记忆 sk-abcdefghijklmnopqrstuvwx",
  "正文里也带了敏感内容。",
].join("\n") + "\n";

const profile = {
  name: "写作助手",
  duty: "写作",
  dutyLong: "帮你写东西",
  persona: "你是一位严谨的中文写作助手。\n第二行人设。",
  workingNotes: "先查资料再写",
  abilities: { exec: false, write: true, image: false },
};

const v2Pack = makePack({
  "assistants/a1/profile.json": JSON.stringify(profile),
  "assistants/a1/rules.json": JSON.stringify([{ ref: "r1", text: "先问清楚再动笔" }]),
  "assistants/a1/memory.md": memoryText,
  "assistants/a1/skills/summary/SKILL.md": '---\nname: summary\ndescription: "按周汇总"\nmetadata:\n  title: 周报\n---\n\n正文\n',
  "knowledge/entries.json": JSON.stringify([{ id: "k1", name: "风格指南", description: "写作风格", kind: "markdown", collection: "kc1", hash: knowledgeHash, size: Buffer.byteLength(knowledgeText, "utf8") }]),
  "knowledge/collections.json": JSON.stringify([{ id: "kc1", name: "写作资料", description: "只给写作助手" }]),
  [blobPath]: knowledgeText,
  [binaryPath]: binaryAsset,
}, { schemaVersion: 2, minHobVersion: "1.24.1", name: "写作助手" });

const groupPack = makePack({
  "group/group.json": JSON.stringify({ name: "审稿群", purpose: "互相审稿", ownerRef: "a1", members: ["a1", "a2"], replyMode: "all" }),
  "group/rules.json": JSON.stringify([{ ref: "g1", text: "群规第一条" }]),
  "group/topics.json": JSON.stringify([{ ref: "t1", name: "初稿讨论", ruleOverrides: { own: [{ ref: "tr1", text: "话题专属规则" }], changed: {}, hidden: [] } }]),
  "assistants/a1/profile.json": JSON.stringify({ name: "主审", duty: "审稿", persona: "我是主审" }),
  "assistants/a1/rules.json": JSON.stringify([{ ref: "r1", text: "主审规则" }]),
  "assistants/a2/profile.json": JSON.stringify({ name: "副审", duty: "补充" }),
  "assistants/a2/rules.json": JSON.stringify([{ ref: "r2", text: "副审规则" }]),
  "assistants/a2/memory.md": "<!-- 2026-12-14 10:00:00 [abcd1234] -->\n副审的记忆\n内容\n",
}, { kind: "group", schemaVersion: 2, minHobVersion: "1.24.1", name: "审稿群" });

const v1Pack = makePack({
  "assistants/a1/profile.json": JSON.stringify({ name: "旧助手", duty: "旧职责", instructions: "旧人格" }),
  "assistants/a1/skills/summary/SKILL.md": '---\nname: summary\ndescription: "旧技能"\nmetadata:\n  title: 旧技能\n---\n\n正文\n',
}, { schemaVersion: 1, minHobVersion: "1.0.0", name: "旧助手" });

describe("summarizePack 装前内容清单", () => {
  it("v2 助手包返回记忆/知识库/人格/成员/规则/能力/文件清单，敏感标题被隐藏", () => {
    const result = summarizePack(v2Pack);
    expect(result.available).toBe(true);
    expect(result.schemaVersion).toBe(2);
    expect(result.hasMemory).toBe(true);
    expect(result.memory).toMatchObject({ count: 2, unattributed: 0 });
    expect(result.memory!.chars).toBe(parseMemoryText(memoryText).reduce((sum, entry) => sum + [...entry.text].length, 0));
    expect(result.memory!.entries.map((entry) => entry.title)).toEqual(["第一条记忆的标题", HIDDEN]);
    expect(result.memory!.entries[0]).toMatchObject({ updatedAt: "2026-12-14 10:00:00", path: "assistants/a1/memory.md" });
    expect(result.knowledge).toMatchObject({
      count: 1,
      bytes: Buffer.byteLength(knowledgeText, "utf8"),
      collections: [{ name: "写作资料", description: "只给写作助手", count: 1 }],
      documents: [{ name: "风格指南", kind: "markdown", collection: "写作资料", description: "写作风格", path: blobPath }],
      skipped: 0,
    });
    expect(result.persona).toMatchObject({ chars: [...profile.persona].length, headline: "你是一位严谨的中文写作助手。", locked: true, path: "assistants/a1/profile.json" });
    expect(result.workingNotes).toMatchObject({ chars: [...profile.workingNotes].length, path: "assistants/a1/profile.json" });
    expect(result.members).toEqual([{
      ref: "a1", name: "写作助手", duty: "写作", isOwner: true, hasPersona: true,
      personaChars: [...profile.persona].length, skills: 1, memoryCount: 2, knowledgeCount: 1,
    }]);
    expect(result.group).toBeUndefined();
    expect(result.rules).toEqual({ count: 1, items: [{ owner: "assistant:a1", headline: "先问清楚再动笔" }] });
    expect(result.abilities).toEqual({ exec: false, write: true, image: false });
    expect(result.content!.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: blobPath, kind: "text" }),
      expect.objectContaining({ path: binaryPath, kind: "binary" }),
      expect.objectContaining({ path: "assistants/a1/memory.md", kind: "text" }),
    ]));
    // 扫描问题里带了字段/行号等结构化信息
    expect(result.issues!.some((issue) => issue.path === "assistants/a1/memory.md" && issue.code === "scan.token.openai")).toBe(true);
  });

  it("v2 群包返回成员、群信息、话题模板与各来源规则", () => {
    const result = summarizePack(groupPack);
    expect(result.kind).toBe("group");
    expect(result.group).toEqual({
      name: "审稿群", purpose: "互相审稿", replyMode: "all", memberCount: 2,
      topics: [{ name: "初稿讨论" }],
    });
    expect(result.members?.map((member) => [member.ref, member.name, member.isOwner, member.memoryCount, member.knowledgeCount])).toEqual([
      ["a1", "主审", true, 0, 0],
      ["a2", "副审", false, 1, 0],
    ]);
    expect(result.members?.[0]).toMatchObject({ hasPersona: true, personaChars: [..."我是主审"].length });
    expect(result.rules?.count).toBe(4);
    expect(result.rules?.items.map((item) => item.owner)).toEqual(["assistant:a1", "assistant:a2", "group", "topic:t1"]);
    expect(result.persona).toMatchObject({ headline: "我是主审" });
  });

  it("v1 老包不返回新字段，技能等旧摘要仍然正常", () => {
    const result = summarizePack(v1Pack);
    expect(result.available).toBe(true);
    expect(result.schemaVersion).toBe(1);
    expect(result.skills).toHaveLength(1);
    expect(result.skills![0]).toMatchObject({ owner: "assistant:a1", name: "summary" });
    for (const key of ["hasMemory", "memory", "knowledge", "persona", "workingNotes", "members", "group", "rules", "abilities", "content"]) {
      expect(result).not.toHaveProperty(key);
    }
  });
});

function indexWith(packages: unknown[]): string {
  return JSON.stringify({ name: "测试社区", version: 1, updatedAt: "2026-12-06T00:00:00Z", packages });
}

function entry(id: string, name: string, pack: Uint8Array, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, kind: "assistant", name, summary: "摘要", author: { name: "示例作者" }, version: "1.0.0",
    category: "效率", tags: [], downloadUrl: `https://community.test/${id}.hobpack`, size: pack.byteLength,
    sha256: sha256(pack), minHobVersion: "1.0.0", license: "MIT", status: "published",
    publishedAt: "2026-12-06T00:00:00Z", updatedAt: "2026-12-06T00:00:00Z", installs: null, ...over,
  };
}

function setup(packs: Record<string, Uint8Array>, packages: unknown[]) {
  const body = indexWith(packages);
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === INDEX_URL) return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    for (const [id, pack] of Object.entries(packs)) {
      if (url === `https://community.test/${id}.hobpack`) return new Response(pack, { status: 200, headers: { "content-type": "application/zip" } });
    }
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

describe("内容清单接口与按需读正文", () => {
  it("详情返回新清单字段；content 接口按路径读文本、截断、拒绝非法路径/非文本/缺失文件", async () => {
    const { app } = setup(
      { "v2": v2Pack, "v1": v1Pack },
      [entry("v2", "写作助手", v2Pack), entry("v1", "旧助手", v1Pack, { kind: "assistant" })],
    );
    const cookie = await login(app);

    const detail = await app.request("/api/community/packages/v2", { headers: { cookie } });
    expect(detail.status).toBe(200);
    const detailBody = await detail.json() as { inspection: { available: boolean; hasMemory: boolean; memory: { count: number; entries: { title: string }[] }; knowledge: { count: number; documents: { path: string }[] }; persona: { headline: string }; content: { files: { path: string }[] } } };
    expect(detailBody.inspection.available).toBe(true);
    expect(detailBody.inspection.hasMemory).toBe(true);
    expect(detailBody.inspection.memory.count).toBe(2);
    expect(detailBody.inspection.memory.entries[1]!.title).toBe(HIDDEN);
    expect(detailBody.inspection.knowledge.count).toBe(1);
    expect(detailBody.inspection.persona.headline).toBe("你是一位严谨的中文写作助手。");
    expect(detailBody.inspection.content.files.some((file) => file.path === blobPath)).toBe(true);

    const full = await app.request(`/api/community/packages/v2/content?path=${encodeURIComponent(blobPath)}`, { headers: { cookie } });
    expect(full.status).toBe(200);
    const fullBody = await full.json() as { path: string; sha256: string; text: string; truncated: boolean };
    expect(fullBody).toMatchObject({ path: blobPath, sha256: knowledgeHash, truncated: true });
    expect(Buffer.byteLength(fullBody.text, "utf8")).toBeLessThanOrEqual(32 * 1024);
    expect(fullBody.text.startsWith("写作风格指南\n")).toBe(true);

    const profileText = await app.request(`/api/community/packages/v2/content?path=${encodeURIComponent("assistants/a1/rules.json")}`, { headers: { cookie } });
    expect(profileText.status).toBe(200);
    expect(await profileText.json()).toMatchObject({ path: "assistants/a1/rules.json", truncated: false, text: expect.stringContaining("先问清楚再动笔") });

    const badPath = await app.request(`/api/community/packages/v2/content?path=${encodeURIComponent("../manifest.json")}`, { headers: { cookie } });
    expect(badPath.status).toBe(400);
    expect((await badPath.json()).code).toBe(COMMUNITY_ERROR_CODES.badRequest);
    const notAllowed = await app.request(`/api/community/packages/v2/content?path=${encodeURIComponent("secret.txt")}`, { headers: { cookie } });
    expect(notAllowed.status).toBe(400);
    const missingParam = await app.request("/api/community/packages/v2/content", { headers: { cookie } });
    expect(missingParam.status).toBe(400);

    const binary = await app.request(`/api/community/packages/v2/content?path=${encodeURIComponent(binaryPath)}`, { headers: { cookie } });
    expect(binary.status).toBe(415);

    const missingFile = await app.request(`/api/community/packages/v2/content?path=${encodeURIComponent("assistants/a1/skills/nope/SKILL.md")}`, { headers: { cookie } });
    expect(missingFile.status).toBe(404);
    expect((await missingFile.json()).code).toBe(COMMUNITY_ERROR_CODES.notFound);

    // v1 老包详情正常打开、没有新字段；按需读正文仍可用
    const v1Detail = await app.request("/api/community/packages/v1", { headers: { cookie } });
    expect(v1Detail.status).toBe(200);
    const v1Body = await v1Detail.json() as { inspection: Record<string, unknown> & { available: boolean; schemaVersion: number; skills: unknown[] } };
    expect(v1Body.inspection.available).toBe(true);
    expect(v1Body.inspection.schemaVersion).toBe(1);
    expect(v1Body.inspection.skills).toHaveLength(1);
    expect(v1Body.inspection).not.toHaveProperty("memory");
    expect(v1Body.inspection).not.toHaveProperty("knowledge");
    expect(v1Body.inspection).not.toHaveProperty("content");
    const v1Content = await app.request(`/api/community/packages/v1/content?path=${encodeURIComponent("assistants/a1/profile.json")}`, { headers: { cookie } });
    expect(v1Content.status).toBe(200);
    expect(await v1Content.json()).toMatchObject({ path: "assistants/a1/profile.json", truncated: false, text: expect.stringContaining("旧人格") });
  });
});
