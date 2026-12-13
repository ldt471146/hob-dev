import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import type { Settings } from "../../shared/types.ts";
import { ModelCatalog } from "../src/models.ts";
import type { PiHost } from "../src/pi.ts";
import { defaultSettings } from "../src/settings.ts";

const MODEL = {
  provider: "p",
  id: "m",
  name: "M",
  reasoning: false,
  input: ["text"] as ("text" | "image")[],
  contextWindow: 1_000,
  maxTokens: 100,
  cost: { input: 1, output: 2 },
};

function settingsWithProvider(): Settings {
  const settings = defaultSettings("Asia/Shanghai");
  settings.providers = [
    { kind: "custom", id: "p", name: "Proxy", api: "openai-completions", baseUrl: "https://example/v1", models: [{ id: "m" }] },
  ];
  return settings;
}

const okRuntime = { getAvailableOfType: async () => [MODEL] } as unknown as ModelRuntime;

function fakePi(runtime: () => Promise<ModelRuntime>): PiHost {
  return { runtime } as unknown as PiHost;
}

describe("模型名单目录：读不出来时兜底", () => {
  it("读失败保留上一次的列表，原因里带服务商名；再读成功就清掉错误", async () => {
    const settings = settingsWithProvider();
    let fail = true;
    const catalog = new ModelCatalog(
      fakePi(async () => {
        if (fail) throw new Error("API key auth failed for provider p");
        return okRuntime;
      }),
      () => settings,
      { retryMs: 0 },
    );

    expect(await catalog.get()).toEqual([]);
    expect(catalog.lastError).toContain("Proxy");
    expect(catalog.lastError).toContain("API key auth failed for provider p");

    fail = false;
    expect((await catalog.get()).map((model) => model.ref)).toEqual(["p/m"]);
    expect(catalog.lastError).toBeUndefined();

    fail = true;
    expect((await catalog.get(0)).map((model) => model.ref)).toEqual(["p/m"]);
    expect(catalog.cached.map((model) => model.ref)).toEqual(["p/m"]);
    expect(catalog.lastError).toContain("Proxy");
  });

  it("引擎启动超时按失败处理，不会一直挂着", async () => {
    const catalog = new ModelCatalog(
      fakePi(() => new Promise<ModelRuntime>(() => { /* 永不返回 */ })),
      () => settingsWithProvider(),
      { timeoutMs: 30, retryMs: 0 },
    );
    const started = Date.now();
    expect(await catalog.get()).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(catalog.lastError).toContain("启动模型引擎");
    expect(catalog.lastError).toContain("没有响应");
  });

  it("读模型列表这一步超时也按失败处理", async () => {
    const stuck = { getAvailableOfType: () => new Promise<ModelRuntime[]>(() => { /* 永不返回 */ }) } as unknown as ModelRuntime;
    const catalog = new ModelCatalog(
      fakePi(async () => stuck),
      () => settingsWithProvider(),
      { timeoutMs: 30, retryMs: 0 },
    );
    expect(await catalog.get()).toEqual([]);
    expect(catalog.lastError).toContain("读取模型列表");
    expect(catalog.lastError).toContain("没有响应");
  });
});
