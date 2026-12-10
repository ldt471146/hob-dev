import { describe, expect, it } from "vitest";
import type { ModelInfo } from "../../shared/types.ts";
import { filterModels, fitThinking, groupByProvider, matchStationModel, modelLabel, modelLabeler, providerLabel, splitRef, thinkingLevels } from "../src/model-list.ts";

function model(provider: string, id: string, name = id): ModelInfo {
  return {
    ref: `${provider}/${id}`,
    provider,
    id,
    name,
    reasoning: false,
    thinkingLevels: ["off"],
    input: ["text"],
    contextWindow: 128_000,
    maxTokens: 8_192,
    cost: { input: 0, output: 0 },
  };
}

const LIST = [
  model("anthropic", "sonnet", "Claude Sonnet"),
  model("my-proxy", "astra", "GPT-6 Astra"),
  model("anthropic", "haiku", "Claude Haiku"),
  model("deepseek", "flash", "DeepSeek Flash"),
];

describe("「站名 · 模型名」标签", () => {
  const providers = [
    { kind: "custom" as const, id: "haha", name: "haha中转", api: "openai-completions" as const, baseUrl: "https://a.example", models: [] },
    { kind: "custom" as const, id: "123", name: "123中转站", api: "openai-completions" as const, baseUrl: "https://b.example", models: [] },
    { kind: "custom" as const, id: "noname", name: "  ", api: "openai-completions" as const, baseUrl: "https://c.example", models: [] },
  ];
  const deepseek = [model("haha", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"), model("123", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash")];

  it("ref 拆成服务商和模型 id", () => {
    expect(splitRef("haha/deepseek-v4.1-flash")).toEqual({ provider: "haha", id: "deepseek-v4.1-flash" });
    expect(splitRef("没有斜杠")).toEqual({ provider: "", id: "没有斜杠" });
    expect(splitRef("a/b/c")).toEqual({ provider: "a", id: "b/c" });
  });

  it("站名取设置里的名字，拿不到退回 id", () => {
    expect(providerLabel("haha", providers)).toBe("haha中转");
    expect(providerLabel("noname", providers)).toBe("noname");
    expect(providerLabel("gone", providers)).toBe("gone");
    expect(providerLabel("", providers)).toBe("");
  });

  it("同名的两个 deepseek 靠站名分得开", () => {
    expect(modelLabel("haha/deepseek-v4.1-flash", deepseek, providers)).toBe("haha中转 · DeepSeek V4.1 Flash");
    expect(modelLabel("123/deepseek-v4.1-flash", deepseek, providers)).toBe("123中转站 · DeepSeek V4.1 Flash");
  });

  it("可用模型里没有这个模型时原样显示 ref（别硬拆成「站 · 模型」）", () => {
    expect(modelLabel("haha/old-model", [], providers)).toBe("haha/old-model");
    expect(modelLabel("p/global-chat", null, providers)).toBe("p/global-chat");
    expect(modelLabel("", deepseek, providers)).toBe("");
  });

  it("模型名是空的时候用模型 id 兜底", () => {
    expect(modelLabel("haha/无名字", [model("haha", "无名字", "")], providers)).toBe("haha中转 · 无名字");
  });

  it("modelLabeler 给组件用：同一份标签，不各写一份", () => {
    const label = modelLabeler(deepseek, providers);
    expect(label("123/deepseek-v4.1-flash")).toBe("123中转站 · DeepSeek V4.1 Flash");
  });

  it("换站时先按模型 id 对上，再按模型名", () => {
    const target = [model("gpt", "deepseek-v4.1-flash", "别的名字"), model("gpt", "kimi-k3", "Kimi K3")];
    expect(matchStationModel("haha/deepseek-v4.1-flash", target, deepseek)).toEqual({ ref: "gpt/deepseek-v4.1-flash", how: "id" });
    const byName = [model("gpt", "ds-flash", "DeepSeek V4.1 Flash")];
    expect(matchStationModel("haha/deepseek-v4.1-flash", byName, deepseek)).toEqual({ ref: "gpt/ds-flash", how: "name" });
    expect(matchStationModel("haha/deepseek-v4.1-flash", [model("gpt", "kimi-k3", "Kimi K3")], deepseek)).toBeNull();
  });
});

describe("模型名单筛选", () => {
  it("空搜索就是全部", () => {
    expect(filterModels(LIST, "  ")).toHaveLength(4);
  });

  it("按名字过滤，不区分大小写", () => {
    expect(filterModels(LIST, "claude").map((m) => m.id)).toEqual(["sonnet", "haiku"]);
  });

  it("按 ref 过滤", () => {
    expect(filterModels(LIST, "my-proxy/").map((m) => m.id)).toEqual(["astra"]);
    expect(filterModels(LIST, "deepseek/flash").map((m) => m.id)).toEqual(["flash"]);
  });

  it("匹配不上就是空", () => {
    expect(filterModels(LIST, "zzz")).toEqual([]);
  });
});

describe("模型按服务商分组", () => {
  it("服务商按第一次出现的顺序，组内保持原顺序", () => {
    const groups = groupByProvider(LIST);
    expect(groups.map((group) => group.provider)).toEqual(["anthropic", "my-proxy", "deepseek"]);
    expect(groups[0]!.models.map((m) => m.id)).toEqual(["sonnet", "haiku"]);
  });

  it("只有一个模型也能成组", () => {
    expect(groupByProvider([model("faux", "fast")])).toEqual([{ provider: "faux", models: [model("faux", "fast")] }]);
  });

  it("空名单没有组", () => {
    expect(groupByProvider([])).toEqual([]);
  });
});

describe("思考档按模型", () => {
  it("只列这个模型支持的档；没拿到模型时只有关闭", () => {
    const smart: ModelInfo = { ...model("faux", "smart"), reasoning: true, thinkingLevels: ["off", "low", "high"] };
    expect(thinkingLevels(smart)).toEqual(["off", "low", "high"]);
    expect(thinkingLevels(undefined)).toEqual(["off"]);
  });

  it("换了模型后原来的档不在新模型的档里：往下取最近的一档", () => {
    const capped: ModelInfo = { ...model("gpt", "old"), reasoning: true, thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"] };
    expect(fitThinking(capped, "max")).toBe("xhigh");
    expect(fitThinking(capped, "medium")).toBe("medium");
    expect(fitThinking(undefined, "max")).toBe("max");
  });
});
