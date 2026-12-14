// 发布前扫描闸门：规则分级、掩码预览、ackToken 绑定哈希/命中集合/服务端有效期、block/warn 拒绝与放行。
import { afterEach, describe, expect, it } from "vitest";
import {
  COMMUNITY_ERROR_CODES,
  COMMUNITY_TOKEN_SECRET,
  communityScanAck,
  communityScanAckInput,
} from "../../shared/community.ts";
import { createApp } from "../src/http.ts";
import { CommunityPublisher } from "../src/community-publish.ts";
import { scanText } from "../src/hobpack-scan.ts";
import { writeSecret } from "../src/secrets.ts";
import { makeHob, type TestHob } from "./helpers.ts";
import { makePack, sha256 } from "./hobpack-fixtures.ts";

const HEADER = { "x-hob-pack-request": "1" };
const API = "https://api.github.com/repos/me/packs";
const UPLOAD = "https://uploads.github.com/repos/me/packs";
const TOKEN = "ghp_test_token_value";
const SECRET = "sk-proj-abcdefghijklmnopqrstuvwxyz012345";

const hobbits: TestHob[] = [];
afterEach(() => { for (const hob of hobbits.splice(0)) hob.close(); });

interface Call { method: string; url: string }

function fakeGitHub() {
  const state = {
    calls: [] as Call[],
    index: null as string | null,
    indexSha: "",
    releases: [] as { id: number; tag: string; html_url: string }[],
    assets: [] as { id: number; release: number; name: string; url: string }[],
    nextId: 100,
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    state.calls.push({ method, url });
    if (url === `${API}/contents/index.json?ref=main`) {
      if (state.index === null) return json({ message: "Not Found" }, 404);
      return json({ sha: state.indexSha, content: Buffer.from(state.index, "utf8").toString("base64"), encoding: "base64" });
    }
    if (url === `${API}/contents/index.json` && method === "PUT") {
      const payload = JSON.parse(String(init?.body)) as { sha?: string; content: string };
      if (state.index !== null && payload.sha !== state.indexSha) return json({ message: "conflict" }, 409);
      state.index = Buffer.from(payload.content, "base64").toString("utf8");
      state.indexSha = `sha-${state.indexSha.length + 2}`;
      return json({ content: { sha: state.indexSha } });
    }
    const tagMatch = /\/releases\/tags\/(.+)$/.exec(url);
    if (tagMatch && method === "GET") {
      const tag = decodeURIComponent(tagMatch[1]!);
      const release = state.releases.find((item) => item.tag === tag);
      return release ? json(release) : json({ message: "Not Found" }, 404);
    }
    if (url === `${API}/releases` && method === "POST") {
      const payload = JSON.parse(String(init?.body)) as { tag_name: string };
      const release = { id: state.nextId++, tag: payload.tag_name, html_url: `https://github.com/me/packs/releases/tag/${payload.tag_name}` };
      state.releases.push(release);
      return json(release, 201);
    }
    const assetsList = /\/releases\/(\d+)\/assets\?per_page=100$/.exec(url);
    if (assetsList && method === "GET") return json(state.assets.filter((asset) => asset.release === Number(assetsList[1])));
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

function setup() {
  const github = fakeGitHub();
  const hob = makeHob({}, { fetchImpl: github.fetchImpl });
  hobbits.push(hob);
  hob.runtime.community.saveSettings({ repo: "me/packs", branch: "main" });
  writeSecret(hob.home, COMMUNITY_TOKEN_SECRET, TOKEN);
  return { hob, github };
}

const secretPack = makePack({
  "assistants/a1/profile.json": JSON.stringify({ name: "写作助手", duty: "写作", persona: `请帮我改稿，令牌是 ${SECRET}` }),
}, { schemaVersion: 2, minHobVersion: "1.24.1", name: "写作助手" });

const warnPack = makePack({
  "assistants/a1/profile.json": JSON.stringify({
    name: "提醒助手",
    duty: "提醒",
    persona: "联系 a@example.com 或 13800138000，资料在 /root/secret/notes.md，内网 192.168.1.20",
  }),
}, { schemaVersion: 2, minHobVersion: "1.24.1", name: "提醒助手" });

const cleanPack = (duty: string) => makePack({
  "assistants/a1/profile.json": JSON.stringify({ name: "周报助手", duty }),
}, { schemaVersion: 2, minHobVersion: "1.24.1", name: "周报助手" });

const metadata = (version = "1.0.0") => ({
  id: "weekly", name: "写作助手", summary: "测试", category: "效率", tags: [], license: "MIT", version,
});

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

describe("ackToken 与扫描规则", () => {
  it("communityScanAck 是 sha256(包哈希 + 排序去重命中码)，前后端同一实现", () => {
    const sha = "a".repeat(64);
    expect(communityScanAckInput(sha, ["b", "a", "a"])).toBe(`${sha}:a,b`);
    expect(communityScanAck(sha, ["b", "a", "a"])).toBe(sha256(`${sha}:a,b`));
    expect(communityScanAck(sha, ["a"])).not.toBe(communityScanAck(sha, ["a", "b"]));
    expect(communityScanAck("b".repeat(64), ["a"])).not.toBe(communityScanAck(sha, ["a"]));
  });

  it("新增规则：手机号、内网 IP 是 warn；其他助手名字是 publish 作用域；sk- 仍是 block", () => {
    const phone = scanText({ path: "p.md", text: "电话 13800138000", withMasked: true });
    expect(phone.find((item) => item.code === "scan.phone")).toMatchObject({ severity: "warn", masked: "1380…00" });

    const ip = scanText({ path: "p.md", text: "服务在 192.168.1.20，回环 ::1", withMasked: true, all: true });
    expect(ip.filter((item) => item.code === "scan.ip.private")).toHaveLength(2);
    expect(ip.every((item) => item.severity === "warn")).toBe(true);

    const name = scanText({ path: "p.md", text: "先找小助手甲帮忙", foreignNames: ["小助手甲"], withMasked: true });
    expect(name.find((item) => item.code === "scan.name.other-assistant")).toMatchObject({ severity: "warn", scope: "publish", masked: "小…" });

    const key = scanText({ path: "p.md", text: `token=${SECRET}`, withMasked: true });
    expect(key.find((item) => item.code === "scan.token.openai")).toMatchObject({ severity: "block", masked: "sk-p…45" });
    expect(JSON.stringify(key)).not.toContain(SECRET);
  });
});

describe("发布前预览", () => {
  it("返回「别人会看到什么」+ 掩码命中 + ackToken；掩码片段不含完整密钥", async () => {
    const { hob } = setup();
    const preview = await hob.runtime.communityPublisher.preview({ packageBase64: base64(secretPack) });
    expect(preview.packageSha256).toBe(sha256(secretPack));
    expect(preview.kind).toBe("assistant");
    expect(preview.inspection.available).toBe(true);
    expect(preview.blocked).toBe(true);
    expect(preview.counts.block).toBeGreaterThanOrEqual(1);
    const hit = preview.hits.find((item) => item.code === "scan.token.openai")!;
    expect(hit).toMatchObject({ severity: "block", path: "assistants/a1/profile.json", field: "persona", scope: "pack" });
    expect(hit.masked).toBe("sk-p…45");
    expect(JSON.stringify(preview.hits)).not.toContain(SECRET);
    // 别人会看到的文本里有 persona 原文
    expect(preview.publicText.some((section) => section.path === "assistants/a1/profile.json" && section.text.includes("令牌是"))).toBe(true);
    expect(preview.ackToken).toBe(communityScanAck(sha256(secretPack), preview.hits.map((item) => item.code)));
    expect(Date.parse(preview.expiresAt)).toBeGreaterThan(Date.now());
  });

  it("「别人会看到什么」有体积上限：总量 ≤ 64 KiB，超出标 truncated", async () => {
    const big = "x".repeat(100 * 1024);
    const pack = makePack({
      "assistants/a1/profile.json": '{"name":"大包助手","duty":"测试"}',
      "assistants/a1/skills/big/SKILL.md": '---\nname: big\ndescription: "大文件"\nmetadata:\n  title: 大\n---\n\n正文\n',
      "assistants/a1/skills/big/references/notes.txt": big,
    }, { schemaVersion: 1, name: "大包助手" });
    const { hob } = setup();
    const preview = await hob.runtime.communityPublisher.preview({ packageBase64: base64(pack) });
    const totalBytes = preview.publicText.reduce((sum, section) => sum + Buffer.byteLength(section.text, "utf8"), 0);
    expect(totalBytes).toBeLessThanOrEqual(64 * 1024);
    expect(preview.publicTextTruncated).toBe(true);
    const notes = preview.publicText.find((section) => section.path.endsWith("notes.txt"))!;
    expect(notes.truncated).toBe(true);
    expect(notes.chars).toBe(big.length);
    expect(Buffer.byteLength(notes.text, "utf8")).toBeLessThanOrEqual(8 * 1024);
  });

  it("publish 作用域命中（其他助手名字）只在本机预览，不进详情摘要", async () => {
    const { hob } = setup();
    hob.runtime.store.saveAssistant({
      id: "other", name: "小助手甲", duty: "打杂", sprite: "blob:mint",
      primary: false, pinned: false, hidden: false, notify: true, createdAt: new Date().toISOString(),
    });
    const pack = makePack({
      "assistants/a1/profile.json": JSON.stringify({ name: "写作助手", duty: "写作", persona: "有事先找小助手甲" }),
    }, { schemaVersion: 2, minHobVersion: "1.24.1", name: "写作助手" });
    const preview = await hob.runtime.communityPublisher.preview({ packageBase64: base64(pack) });
    const hit = preview.hits.find((item) => item.code === "scan.name.other-assistant");
    expect(hit).toMatchObject({ scope: "publish", severity: "warn" });
    expect(preview.inspection.issues?.some((issue) => issue.code === "scan.name.other-assistant")).toBeFalsy();
  });
});

describe("发布闸门", () => {
  it("带 sk- 的包：没确认直接发布被 400 SCAN_BLOCKED 挡住，不碰 GitHub；带预览 ackToken 才放行", async () => {
    const { hob, github } = setup();
    const request = { packageBase64: base64(secretPack), metadata: metadata() };
    await expect(hob.runtime.communityPublisher.publish(request)).rejects.toMatchObject({
      status: 400,
      code: COMMUNITY_ERROR_CODES.scanBlocked,
      extra: { counts: { block: expect.any(Number), warn: expect.any(Number) } },
    });
    expect(github.state.calls).toHaveLength(0);

    const preview = await hob.runtime.communityPublisher.preview(request);
    const result = await hob.runtime.communityPublisher.publish({ ...request, metadata: { ...request.metadata, scanAck: preview.ackToken } });
    expect(result).toMatchObject({ id: "weekly", version: "1.0.0", sha256: sha256(secretPack), alreadyPublished: false });
    expect(github.state.calls.some((call) => call.url.startsWith(API))).toBe(true);
  });

  it("只有 warn 命中（邮箱/手机号/路径/内网 IP）：没确认 422 SCAN_UNACKNOWLEDGED；逐条确认的 ackToken 放行", async () => {
    const { hob } = setup();
    const request = { packageBase64: base64(warnPack), metadata: { ...metadata(), id: "warn-pack", name: "提醒助手" } };
    const preview = await hob.runtime.communityPublisher.preview(request);
    expect(preview.blocked).toBe(false);
    expect(preview.counts.block).toBe(0);
    const codes = new Set(preview.hits.map((hit) => hit.code));
    expect(codes.has("scan.email")).toBe(true);
    expect(codes.has("scan.phone")).toBe(true);
    expect(codes.has("scan.path.absolute")).toBe(true);
    expect(codes.has("scan.ip.private")).toBe(true);
    expect(preview.hits.every((hit) => hit.severity === "warn" && hit.masked)).toBe(true);

    await expect(hob.runtime.communityPublisher.publish(request)).rejects.toMatchObject({
      status: 422,
      code: COMMUNITY_ERROR_CODES.scanUnacknowledged,
    });
    const result = await hob.runtime.communityPublisher.publish({ ...request, metadata: { ...request.metadata, scanAck: preview.ackToken } });
    expect(result.alreadyPublished).toBe(false);
    expect(result.sha256).toBe(sha256(warnPack));
  });

  it("ackToken 绑定包哈希：换一个字节，旧 ack 失效；自己算的 ack 没经过预览也不认", async () => {
    const { hob, github } = setup();
    const packA = cleanPack("整理周报");
    const packB = cleanPack("换个职责");
    const preview = await hob.runtime.communityPublisher.preview({ packageBase64: base64(packA), metadata: metadata() });
    expect(preview.hits).toHaveLength(0);
    expect(preview.ackToken).toBe(communityScanAck(sha256(packA), []));

    // 换字节重发：旧 token 不匹配新包哈希
    await expect(hob.runtime.communityPublisher.publish({
      packageBase64: base64(packB),
      metadata: { ...metadata(), scanAck: preview.ackToken },
    })).rejects.toMatchObject({ status: 422, code: COMMUNITY_ERROR_CODES.scanUnacknowledged });
    expect(github.state.calls).toHaveLength(0);

    // 自己按公式算出来的 token，服务端没有预览记录 → 也不认
    const forged = communityScanAck(sha256(packB), []);
    await expect(hob.runtime.communityPublisher.publish({
      packageBase64: base64(packB),
      metadata: { ...metadata(), scanAck: forged },
    })).rejects.toMatchObject({ status: 422, code: COMMUNITY_ERROR_CODES.scanUnacknowledged });
  });

  it("ackToken 在服务端短期过期：超过有效期后带旧 token 被拒", async () => {
    const { hob, github } = setup();
    let now = 1_000_000;
    const publisher = new CommunityPublisher(hob.home, hob.runtime.community, { fetchImpl: github.fetchImpl, now: () => now });
    const request = { packageBase64: base64(cleanPack("整理周报")), metadata: metadata() };
    const preview = await publisher.preview(request);
    now += 30 * 60 * 1000 + 1;
    await expect(publisher.publish({ ...request, metadata: { ...request.metadata, scanAck: preview.ackToken } }))
      .rejects.toMatchObject({ status: 422, code: COMMUNITY_ERROR_CODES.scanUnacknowledged });
    expect(github.state.calls).toHaveLength(0);
  });

  it("HTTP：/api/community/publish/preview 返回预览与 ackToken；发布路由把 metadata.scanAck 传进闸门", async () => {
    const { hob } = setup();
    const app = createApp(hob.runtime, { home: hob.home });
    const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const headers = { cookie, "content-type": "application/json", ...HEADER };

    const previewRes = await app.request("/api/community/publish/preview", {
      method: "POST",
      headers,
      body: JSON.stringify({ packageBase64: base64(secretPack), metadata: metadata() }),
    });
    expect(previewRes.status).toBe(200);
    const preview = await previewRes.json() as { ackToken: string; hits: { code: string; masked?: string }[]; counts: { block: number } };
    expect(preview.ackToken).toMatch(/^[0-9a-f]{64}$/);
    expect(preview.counts.block).toBeGreaterThanOrEqual(1);
    expect(preview.hits.find((hit) => hit.code === "scan.token.openai")?.masked).toBe("sk-p…45");

    const blockedRes = await app.request("/api/community/publish", {
      method: "POST",
      headers,
      body: JSON.stringify({ packageBase64: base64(secretPack), metadata: metadata() }),
    });
    expect(blockedRes.status).toBe(400);
    const blockedBody = await blockedRes.json() as { code: string; hits: { code: string }[] };
    expect(blockedBody.code).toBe(COMMUNITY_ERROR_CODES.scanBlocked);
    expect(blockedBody.hits.some((hit) => hit.code === "scan.token.openai")).toBe(true);

    const okRes = await app.request("/api/community/publish", {
      method: "POST",
      headers,
      body: JSON.stringify({ packageBase64: base64(secretPack), metadata: { ...metadata(), scanAck: preview.ackToken } }),
    });
    expect(okRes.status).toBe(201);
  });
});
