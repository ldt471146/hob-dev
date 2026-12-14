import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../src/http.ts";
import { PluginSources, OFFICIAL_SOURCE_URL, describeSourceFailure } from "../src/plugin-sources.ts";
import { PluginStore } from "../src/plugin-store.ts";
import { makeHob } from "./helpers.ts";

const dirs: string[] = [];
const servers: Server[] = [];
function temp() { const dir = mkdtempSync(join(tmpdir(), "hob-source-official-")); dirs.push(dir); return dir; }
function repository() {
  const dir = temp();
  cpSync(new URL("./fixtures/hob-plugins/", import.meta.url), dir, { recursive: true });
  execFileSync("git", ["-C", dir, "init", "-q"], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  execFileSync("git", ["-C", dir, "add", "."], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  execFileSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "fixture"], { env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  return dir;
}
async function startJsonSource(files: Record<string, string>) {
  const server = createServer((req, res) => {
    const body = files[req.url ?? ""];
    if (body === undefined) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as import("node:net").AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("插件源失败提示", () => {
  it("连不上 GitHub 时明说连不上插件源（GitHub）并给两条出路", () => {
    const gitError = new Error("Command failed: git clone --depth 1 -- https://github.com/FFatTiger/hob-plugins /tmp/x\nfatal: unable to access 'https://github.com/FFatTiger/hob-plugins/': Could not resolve host: github.com");
    expect(describeSourceFailure(gitError, OFFICIAL_SOURCE_URL)).toBe("连不上插件源（GitHub）。可以配置代理，或在「插件源」里填写可访问的镜像地址。");
    const timeout = Object.assign(new Error("Command failed: git clone ..."), { killed: true });
    expect(describeSourceFailure(timeout, OFFICIAL_SOURCE_URL)).toContain("连不上插件源（GitHub）");
  });

  it("其他源连不上时报主机名；不是网络错误就保留原文", () => {
    const error = new Error("fatal: unable to access 'https://gitee.com/me/hob-plugins/': Failed to connect to gitee.com port 443 after 21000 ms: Timed out");
    expect(describeSourceFailure(error, "https://gitee.com/me/hob-plugins")).toContain("连不上插件源（gitee.com）");
    expect(describeSourceFailure(new Error("插件源包含不安全的文件路径"), OFFICIAL_SOURCE_URL)).toBe("插件源包含不安全的文件路径");
  });

  it("拉取失败时把原因存成可读文案，准备更新时也把这个原因抛出来", async () => {
    const home = temp();
    const store = new PluginStore(home, undefined, "http://127.0.0.1:1/index.json");
    await expect(store.sources.refresh("official")).rejects.toThrow("连不上插件源（127.0.0.1）");
    expect(store.sources.list()[0]!.error).toContain("连不上插件源（127.0.0.1）");

    // 已安装的官方插件在源不可达、又没有缓存时，更新应给出「连不上插件源」而不是「插件源没有插件」
    const fixture = new URL("./fixtures/hob-plugins/github/", import.meta.url);
    store.installBundled("github", fixture.pathname);
    expect(() => store.prepareProviderDirectory("github", true)).toThrow("连不上插件源（127.0.0.1）");
  });
});

describe("官方插件源地址", () => {
  it("可以改成镜像地址并持久化；空串恢复默认；构造参数（环境变量）优先", async () => {
    const repo = repository();
    const home = temp();
    const repoUrl = pathToFileURL(repo).href;
    const sources = new PluginSources(home);
    expect(sources.list()[0]!.url).toBe(OFFICIAL_SOURCE_URL);

    const updated = sources.setOfficialUrl(repoUrl);
    expect(updated.id).toBe("official");
    expect(updated.url).toBe(repoUrl);
    expect(sources.list()[0]!.url).toBe(repoUrl);
    await sources.refresh("official");
    expect(sources.catalog().map((entry) => entry.id)).toContain("github");

    // 重启后仍然生效（没传构造参数时读保存的地址）
    const restarted = new PluginSources(home);
    expect(restarted.list()[0]!.url).toBe(repoUrl);
    // 构造参数/环境变量是测试或显式覆盖，优先级更高
    expect(new PluginSources(home, undefined, "file:///override").list()[0]!.url).toBe("file:///override");

    expect(sources.setOfficialUrl("").url).toBe(OFFICIAL_SOURCE_URL);
    expect(() => sources.setOfficialUrl("-bad")).toThrow("插件源地址无效");
  });

  it("改官方源地址时如果旧地址正在拉取，会等旧的结束后按新地址再拉一次", async () => {
    let oldRequests = 0;
    const oldServer = createServer((_req, res) => {
      oldRequests += 1;
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name: "旧源", plugins: [] }));
      }, 150);
    });
    servers.push(oldServer);
    await new Promise<void>((resolve) => oldServer.listen(0, "127.0.0.1", resolve));
    const oldPort = (oldServer.address() as import("node:net").AddressInfo).port;
    const files: Record<string, string> = {
      "/index.json": JSON.stringify({ name: "新镜像源", plugins: [{ id: "alpha", path: "alpha" }] }),
      "/alpha/plugin.json": JSON.stringify({ name: "Alpha", version: "1.0.0" }),
      "/alpha/mcp.json": JSON.stringify({ mcpServers: { alpha: { url: "http://127.0.0.1:1/mcp" } } }),
    };
    const base = await startJsonSource(files);
    const sources = new PluginSources(temp());
    sources.setOfficialUrl(`http://127.0.0.1:${oldPort}/index.json`);
    const first = sources.refresh("official");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(oldRequests).toBe(1);
    sources.setOfficialUrl(`${base}/index.json`);
    await Promise.all([first, sources.refresh("official")]);
    expect(sources.catalog().map((entry) => entry.id)).toContain("alpha");
    expect(sources.list()[0]!.url).toBe(`${base}/index.json`);
    expect(sources.list()[0]!.error).toBeUndefined();
  });

  it("PUT /api/plugins/sources/official 改地址并刷新目录；其他 id 拒绝", async () => {
    const files: Record<string, string> = {
      "/index.json": JSON.stringify({ name: "镜像源", plugins: [{ id: "alpha", path: "alpha" }] }),
      "/alpha/plugin.json": JSON.stringify({ name: "Alpha", version: "1.0.0" }),
      "/alpha/mcp.json": JSON.stringify({ mcpServers: { alpha: { url: "http://127.0.0.1:1/mcp" } } }),
    };
    const base = await startJsonSource(files);
    const prevUrl = process.env.HOB_PLUGIN_OFFICIAL_URL;
    delete process.env.HOB_PLUGIN_OFFICIAL_URL;
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: hob.home });
      const login = await app.request("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }) });
      const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";

      const put = await app.request("/api/plugins/sources/official", {
        method: "PUT", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ url: `${base}/index.json` }),
      });
      expect(put.status).toBe(200);
      const source = await put.json() as { id: string; url: string; error?: string; updatedAt?: string };
      expect(source).toMatchObject({ id: "official", url: `${base}/index.json` });
      expect(source.error).toBeUndefined();
      expect(source.updatedAt).toBeTruthy();

      const catalog = await (await app.request("/api/plugins/catalog", { headers: { cookie } })).json() as { sources: { id: string; url: string }[]; plugins: { id: string; source: string }[] };
      expect(catalog.sources.find((item) => item.id === "official")?.url).toBe(`${base}/index.json`);
      expect(catalog.plugins.some((item) => item.id === "alpha" && item.source === "official")).toBe(true);
      // 保存在 system/plugin-sources.json 里
      const saved = JSON.parse(readFileSync(join(hob.home, "system/plugin-sources.json"), "utf8")) as { id: string; url: string }[];
      expect(saved.find((item) => item.id === "official")?.url).toBe(`${base}/index.json`);

      const wrongId = await app.request("/api/plugins/sources/other", {
        method: "PUT", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ url: `${base}/index.json` }),
      });
      expect(wrongId.status).toBe(400);
      expect((await wrongId.json() as { error: string }).error).toBe("只能修改官方插件源地址");

      const badBody = await app.request("/api/plugins/sources/official", {
        method: "PUT", headers: { cookie, "content-type": "application/json" }, body: JSON.stringify({ url: 123 }),
      });
      expect(badBody.status).toBe(400);
      expect((await badBody.json() as { error: string }).error).toBe("插件源地址无效");
    } finally {
      if (prevUrl === undefined) delete process.env.HOB_PLUGIN_OFFICIAL_URL;
      else process.env.HOB_PLUGIN_OFFICIAL_URL = prevUrl;
      hob.close();
    }
  });
});
