// 社区索引 / 包下载的地址校验：默认 https、拒绝内网回环、解析结果核对、重定向逐跳校验。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { COMMUNITY_ERROR_CODES } from "../../shared/community.ts";
import { CommunityIndex } from "../src/community-index.ts";
import { CommunityError } from "../src/community-errors.ts";
import { isBlockedAddress, isBlockedHostLiteral } from "../src/community-net.ts";
import { makePack, sha256 } from "./hobpack-fixtures.ts";

const dirs: string[] = [];
function temp() { const dir = mkdtempSync(join(tmpdir(), "hob-community-net-")); dirs.push(dir); return dir; }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const INDEX_URL = "https://mirror.example.test/index.json";
const PUBLIC_DNS = async () => ["93.184.216.34"];

function indexJson(): string {
  return JSON.stringify({ name: "测试社区", version: 1, updatedAt: "2026-12-06T00:00:00Z", packages: [] });
}

interface Net {
  fetch: typeof fetch;
  calls: string[];
  respond: (url: string) => Response | Promise<Response>;
  resolveHost: (hostname: string) => Promise<string[]>;
}

function net(respond: Net["respond"], resolveHost: Net["resolveHost"] = PUBLIC_DNS): Net {
  const net: Net = {
    calls: [],
    respond,
    resolveHost,
    fetch: (async (input: string | URL | Request) => {
      const url = String(input);
      net.calls.push(url);
      return net.respond(url);
    }) as typeof fetch,
  };
  return net;
}

function indexWith(n: Net): CommunityIndex {
  return new CommunityIndex(temp(), { fetchImpl: n.fetch, resolveHost: n.resolveHost, ttlMs: 0 });
}

describe("地址判定", () => {
  it("内网 / 回环 / 链路本地 / 保留段都算危险，公网地址放行", () => {
    for (const ip of [
      "10.1.2.3", "10.255.255.255", "172.16.0.1", "172.31.255.254", "192.168.1.1",
      "127.0.0.1", "127.8.8.8", "169.254.169.254", "0.0.0.0", "100.64.0.1", "224.0.0.1", "255.255.255.255",
      "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "::ffff:10.0.0.1", "64:ff9b::192.168.0.1",
      "not-an-ip",
    ]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2001:4860:4860::8888", "::ffff:93.184.216.34"]) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
    expect(isBlockedHostLiteral("localhost")).toBe(true);
    expect(isBlockedHostLiteral("a.localhost")).toBe(true);
    expect(isBlockedHostLiteral("[::1]")).toBe(true);
    expect(isBlockedHostLiteral("raw.githubusercontent.com")).toBe(false);
  });
});

describe("索引地址策略", () => {
  it("默认只允许 https：http 被拒，字面量内网 / 回环被拒", () => {
    const index = indexWith(net(() => new Response(indexJson())));
    for (const url of [
      "http://mirror.example.test/index.json",
      "https://10.1.2.3/index.json",
      "https://192.168.1.10/index.json",
      "https://172.16.0.9/index.json",
      "https://127.0.0.1:8792/index.json",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/index.json",
      "https://[fe80::1]/index.json",
      "https://localhost/index.json",
      "file:///etc/passwd",
    ]) {
      expect(() => index.saveSettings({ indexUrl: url }), url).toThrow(CommunityError);
    }
  });

  it("显式打开 allowInsecureIndex 后 http 可用，配置落盘；关掉开关前必须先改成 https", () => {
    const n = net(() => new Response(indexJson()));
    const home = temp();
    const index = new CommunityIndex(home, { fetchImpl: n.fetch, resolveHost: n.resolveHost });
    const saved = index.saveSettings({ allowInsecureIndex: true, indexUrl: "http://mirror.example.test/index.json" });
    expect(saved.allowInsecureIndex).toBe(true);
    expect(saved.indexUrl).toBe("http://mirror.example.test/index.json");
    expect(index.settings()).toMatchObject({ allowInsecureIndex: true, indexUrl: "http://mirror.example.test/index.json" });
    // 仍然是 http 地址时不许直接关开关
    expect(() => index.saveSettings({ allowInsecureIndex: false })).toThrow(CommunityError);
    // 先换回 https 就能关
    const back = index.saveSettings({ indexUrl: "https://mirror.example.test/index.json", allowInsecureIndex: false });
    expect(back.allowInsecureIndex).toBe(false);
    expect(back.indexUrl).toBe("https://mirror.example.test/index.json");
  });

  it("坏掉的配置文件里残留 http 地址：读配置时退回默认 https 地址", async () => {
    const home = temp();
    const fs = await import("node:fs");
    fs.mkdirSync(join(home, "system"), { recursive: true });
    fs.writeFileSync(join(home, "system/community.json"), JSON.stringify({ indexUrl: "http://10.1.2.3/index.json" }));
    const index = new CommunityIndex(home);
    const settings = index.settings();
    expect(settings.allowInsecureIndex).toBe(false);
    expect(settings.indexUrl).toBe("https://raw.githubusercontent.com/ldt471146/hob-packages/main/index.json");
  });

  it("域名解析到内网 / 回环时在发请求前拒绝（防 DNS 重绑定）", async () => {
    for (const address of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "fe80::1"]) {
      const n = net(() => new Response(indexJson()), async () => [address]);
      const index = indexWith(n);
      index.saveSettings({ indexUrl: INDEX_URL });
      await expect(index.list({})).rejects.toMatchObject({ status: 502, code: COMMUNITY_ERROR_CODES.indexUnavailable });
      expect(n.calls, address).toHaveLength(0);
    }
    // 一个公网 + 一个内网：整条解析结果都要干净才放行
    const mixed = net(() => new Response(indexJson()), async () => ["93.184.216.34", "192.168.0.1"]);
    const mixedIndex = indexWith(mixed);
    mixedIndex.saveSettings({ indexUrl: INDEX_URL });
    await expect(mixedIndex.list({})).rejects.toMatchObject({ status: 502 });
    expect(mixed.calls).toHaveLength(0);
  });

  it("解析到公网地址时正常拉取", async () => {
    const n = net(() => new Response(indexJson(), { status: 200 }));
    const index = indexWith(n);
    index.saveSettings({ indexUrl: INDEX_URL });
    expect((await index.list({})).total).toBe(0);
    expect(n.calls).toEqual([INDEX_URL]);
  });

  it("重定向逐跳校验：跳到内网 / 明文 http 都被拒，跳到公网 https 继续", async () => {
    const toPrivate = net((url) => url === INDEX_URL
      ? new Response(null, { status: 302, headers: { location: "https://10.1.2.3/index.json" } })
      : new Response(indexJson()));
    const a = indexWith(toPrivate);
    a.saveSettings({ indexUrl: INDEX_URL });
    await expect(a.list({})).rejects.toMatchObject({ status: 502 });
    expect(toPrivate.calls).toEqual([INDEX_URL]);

    const toHttp = net((url) => url === INDEX_URL
      ? new Response(null, { status: 301, headers: { location: "http://mirror.example.test/index.json" } })
      : new Response(indexJson()));
    const b = indexWith(toHttp);
    b.saveSettings({ indexUrl: INDEX_URL });
    await expect(b.list({})).rejects.toMatchObject({ status: 502 });
    expect(toHttp.calls).toEqual([INDEX_URL]);

    const toPublic = net((url) => url === INDEX_URL
      ? new Response(null, { status: 307, headers: { location: "/moved/index.json" } })
      : new Response(indexJson()));
    const c = indexWith(toPublic);
    c.saveSettings({ indexUrl: INDEX_URL });
    expect((await c.list({})).total).toBe(0);
    expect(toPublic.calls).toEqual([INDEX_URL, "https://mirror.example.test/moved/index.json"]);
  });
});

describe("包下载地址策略", () => {
  const pack = makePack({ "assistants/a1/profile.json": '{"name":"周报助手"}' }, { minHobVersion: "1.0.0" });
  const good = sha256(pack);

  function entry(url: string): Record<string, unknown> {
    return {
      id: "weekly", kind: "assistant", name: "周报助手", summary: "", author: { name: "作者" },
      version: "1.0.0", category: "效率", tags: [], downloadUrl: url, size: pack.byteLength, sha256: good,
      minHobVersion: "1.0.0", license: "MIT", status: "published",
      publishedAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", installs: null,
    };
  }

  async function downloadVia(downloadUrl: string, resolveHost: Net["resolveHost"]) {
    const body = JSON.stringify({ name: "测试社区", version: 1, updatedAt: "2026-12-06T00:00:00Z", packages: [entry(downloadUrl)] });
    const n = net((url) => (url === INDEX_URL ? new Response(body) : new Response(pack)), resolveHost);
    const index = new CommunityIndex(temp(), { fetchImpl: n.fetch, resolveHost: n.resolveHost });
    index.saveSettings({ indexUrl: INDEX_URL });
    const { entry: resolved } = await index.resolve("weekly");
    return { index, entry: resolved, calls: n.calls };
  }

  it("https 但字面量是内网地址：拒绝，不发请求", async () => {
    const { index, entry: resolved, calls } = await downloadVia("https://10.1.2.3/weekly.hobpack", PUBLIC_DNS);
    await expect(index.download(resolved)).rejects.toMatchObject({ status: 502, code: COMMUNITY_ERROR_CODES.artifactUnavailable });
    expect(calls.filter((url) => url.endsWith(".hobpack"))).toHaveLength(0);
  });

  it("域名解析到内网：拒绝，不发请求", async () => {
    const { index, entry: resolved, calls } = await downloadVia("https://packs.example.test/weekly.hobpack", async (host) => (host === "packs.example.test" ? ["192.168.1.5"] : ["93.184.216.34"]));
    await expect(index.download(resolved)).rejects.toMatchObject({ status: 502, code: COMMUNITY_ERROR_CODES.artifactUnavailable });
    expect(calls.filter((url) => url.endsWith(".hobpack"))).toHaveLength(0);
  });

  it("公网 https 正常下载并通过哈希校验", async () => {
    const { index, entry: resolved } = await downloadVia("https://packs.example.test/weekly.hobpack", PUBLIC_DNS);
    expect(sha256(await index.download(resolved))).toBe(good);
  });

  it("重定向到内网同样被拒", async () => {
    const body = JSON.stringify({ name: "测试社区", version: 1, updatedAt: "2026-12-06T00:00:00Z", packages: [entry("https://packs.example.test/weekly.hobpack")] });
    const n = net((url) => {
      if (url === INDEX_URL) return new Response(body);
      if (url === "https://packs.example.test/weekly.hobpack") return new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest/meta-data/" } });
      return new Response(pack);
    });
    const index = new CommunityIndex(temp(), { fetchImpl: n.fetch, resolveHost: n.resolveHost });
    index.saveSettings({ indexUrl: INDEX_URL });
    const { entry: resolved } = await index.resolve("weekly");
    await expect(index.download(resolved)).rejects.toMatchObject({ status: 502 });
    expect(n.calls).not.toContain("https://169.254.169.254/latest/meta-data/");
  });
});

describe("自测开关（HOB_COMMUNITY_ALLOW_LOOPBACK_HTTP）", () => {
  it("打开后允许回环 http 索引并真的去拉；默认关时同样的地址被拒", async () => {
    const n = net(() => new Response(indexJson()));
    const open = new CommunityIndex(temp(), { fetchImpl: n.fetch, resolveHost: n.resolveHost, allowLoopbackHttp: true });
    expect(open.saveSettings({ allowInsecureIndex: true, indexUrl: "http://127.0.0.1:8792/index.json" }).indexUrl).toBe("http://127.0.0.1:8792/index.json");
    expect((await open.list({})).total).toBe(0);
    expect(n.calls).toEqual(["http://127.0.0.1:8792/index.json"]);

    const closed = new CommunityIndex(temp(), { fetchImpl: n.fetch, resolveHost: n.resolveHost });
    expect(() => closed.saveSettings({ allowInsecureIndex: true, indexUrl: "http://127.0.0.1:8792/index.json" })).toThrow(CommunityError);
  });
});
