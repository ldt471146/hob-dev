import { describe, expect, it } from "vitest";
import type {
  AssistantSummary,
  AssistantTopicSummary,
  GroupSummary,
  ModelInfo,
  ModelSettings,
} from "../../shared/types.ts";
import { buildOverview, planSwitch, remapRoster, rowPath, type OverviewRow } from "../src/model-overview.ts";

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

// 和测试实例里一样：四个中转站，三条 deepseek 同名
const MODELS: ModelInfo[] = [
  model("haha", "deepseek-v4.1-flash-1017", "DeepSeek V4.1 Flash"),
  model("haha", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
  model("123", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
  model("gpt", "gpt-6.2-sol", "GPT-6.2 Sol"),
  model("gpt", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
  model("qianduan", "kimi-k3.1-pro", "Kimi K3.1 Pro"),
];

const SETTINGS: ModelSettings = {
  roster: [
    { ref: "haha/deepseek-v4.1-flash-1017", note: "" },
    { ref: "haha/deepseek-v4.1-flash", note: "" },
    { ref: "123/deepseek-v4.1-flash", note: "" },
    { ref: "gpt/gpt-6.2-sol", note: "" },
    { ref: "qianduan/kimi-k3.1-pro", note: "" },
  ],
  conversation: { ref: "haha/deepseek-v4.1-flash", thinking: "medium" },
  work: { ref: "gpt/gpt-6.2-sol", thinking: "low" },
};

function assistant(id: string, name: string, models?: AssistantSummary["models"]): AssistantSummary {
  return {
    id,
    name,
    duty: "",
    sprite: "jelly",
    primary: id === "hob",
    pinned: false,
    hidden: false,
    notify: false,
    createdAt: "2026-12-01T00:00:00Z",
    unread: 0,
    busy: false,
    ...(models ? { models } : {}),
  };
}

function group(id: string, name: string, extra: Partial<GroupSummary> = {}): GroupSummary {
  return {
    id,
    name,
    purpose: "",
    ownerId: "hob",
    members: ["hob", "writer"],
    createdAt: "2026-12-01T00:00:00Z",
    unread: 0,
    busy: [],
    ...extra,
  };
}

function topic(assistantId: string, id: string, name: string, extra: Partial<AssistantTopicSummary> = {}): AssistantTopicSummary {
  return { id, assistantId, name, createdAt: "2026-12-01T00:00:00Z", createdBy: "user", unread: 0, busy: false, ...extra };
}

const ASSISTANTS = [
  assistant("hob", "主助手"),
  assistant("writer", "写作", { conversation: { ref: "123/deepseek-v4.1-flash", thinking: "off" } }),
  assistant("coder", "写代码", { models: undefined, work: { ref: "qianduan/kimi-k3.1-pro", thinking: "high" }, allowed: ["qianduan/kimi-k3.1-pro"] } as never),
];

const GROUPS: GroupSummary[] = [
  group("g-1", "发版群", { models: { work: { ref: "haha/deepseek-v4.1-flash", thinking: "low" } }, memberModels: { writer: { work: { ref: "gpt/gpt-6.2-sol", thinking: "off" } } } }),
  group("gt-1", "发版排查", { parentId: "g-1", models: undefined, overrides: { models: { conversation: { ref: "123/deepseek-v4.1-flash", thinking: "off" } } } }),
];

const TOPICS = [topic("writer", "tp-1", "周报", { overrides: { models: { work: { ref: "haha/deepseek-v4.1-flash", thinking: "off" } } } })];

const ROWS = buildOverview({ settings: SETTINGS, assistants: ASSISTANTS, groups: GROUPS, assistantTopics: TOPICS });

function row(key: string): OverviewRow {
  const found = ROWS.find((item) => item.key === key);
  if (!found) throw new Error(`没有这一行：${key}`);
  return found;
}

describe("模型总览：摊平所有决定模型的地方", () => {
  it("全局三个角色都在，推荐提问跟随对话模型", () => {
    expect(ROWS.slice(0, 3).map((item) => item.key)).toEqual(["global:conversation", "global:work", "global:suggest"]);
    expect(row("global:conversation").pick?.ref).toBe("haha/deepseek-v4.1-flash");
    expect(row("global:suggest").pick).toBeNull();
    expect(row("global:suggest").inherited?.ref).toBe("haha/deepseek-v4.1-flash");
  });

  it("每个助手有对话和任务两行，没设的标成跟随全局", () => {
    expect(row("assistant:writer:conversation").pick?.ref).toBe("123/deepseek-v4.1-flash");
    expect(row("assistant:writer:work").pick).toBeNull();
    expect(row("assistant:writer:work").inheritFrom).toBe("global");
    expect(row("assistant:writer:work").inherited?.ref).toBe("gpt/gpt-6.2-sol");
  });

  it("助手话题挂在助手下面，跟随助手或全局", () => {
    const item = row("assistantTopic:writer:tp-1:work");
    expect(item.pick?.ref).toBe("haha/deepseek-v4.1-flash");
    expect(item.parent).toBe("写作");
    expect(row("assistantTopic:writer:tp-1:conversation").pick).toBeNull();
    expect(row("assistantTopic:writer:tp-1:conversation").inheritFrom).toBe("assistant");
  });

  it("群、群成员、群话题、话题成员都在", () => {
    expect(row("group:g-1:work").pick?.ref).toBe("haha/deepseek-v4.1-flash");
    expect(row("group:g-1:conversation").pick).toBeNull();
    expect(row("group:g-1:conversation").inheritFrom).toBe("members");
    expect(row("groupMember:g-1:writer").pick?.ref).toBe("gpt/gpt-6.2-sol");
    expect(row("groupMember:g-1:hob").pick).toBeNull();
    expect(row("groupTopic:gt-1:conversation").pick?.ref).toBe("123/deepseek-v4.1-flash");
    expect(row("groupTopic:gt-1:conversation").inherited).toBeNull();
    expect(row("groupTopicMember:gt-1:writer").inheritFrom).toBe("group");
    expect(rowPath(row("groupTopic:gt-1:conversation"))).toBe("发版群 › 发版排查");
  });

  it("话题里的成员先看群成员设的，再看群默认", () => {
    expect(row("groupTopicMember:gt-1:writer").inherited?.ref).toBe("gpt/gpt-6.2-sol");
  });
});

describe("一键换站：算对应关系", () => {
  const candidates = MODELS.filter((item) => item.provider === "gpt");

  it("按模型 id 自动对上，认不出的留空等用户选", () => {
    const plan = planSwitch({ rows: ROWS, fromProvider: "haha", candidates, sourceModels: MODELS });
    const conv = plan.find((item) => item.key === "global:conversation");
    expect(conv?.to).toBe("gpt/deepseek-v4.1-flash");
    expect(conv?.how).toBe("id");
    // haha/deepseek-v4.1-flash-1017 在 gpt 站没有同 id 的，但名字一样 → 按名字对上
    const topic = plan.find((item) => item.key === "assistantTopic:writer:tp-1:work");
    expect(topic?.to).toBe("gpt/deepseek-v4.1-flash");
    expect(topic?.how).toBe("id");
  });

  it("目标站没有同款：留空，候选列出来给用户选", () => {
    const plan = planSwitch({ rows: ROWS, fromProvider: "qianduan", candidates, sourceModels: MODELS });
    const work = plan.find((item) => item.key === "assistant:coder:work");
    expect(work?.to).toBeNull();
    expect(work?.how).toBe("none");
    expect(work?.candidates.map((item) => item.ref)).toEqual(["gpt/gpt-6.2-sol", "gpt/deepseek-v4.1-flash"]);
  });

  it("不在这个站上的位置不算进来", () => {
    const plan = planSwitch({ rows: ROWS, fromProvider: "haha", candidates, sourceModels: MODELS });
    expect(plan.some((item) => item.key === "assistant:writer:conversation")).toBe(false);
    expect(plan.every((item) => item.from.ref.startsWith("haha/"))).toBe(true);
  });

  it("用户手选或跳过", () => {
    const plan = planSwitch({
      rows: ROWS,
      fromProvider: "haha",
      candidates,
      sourceModels: MODELS,
      overrides: { "global:conversation": "gpt/gpt-6.2-sol", "assistantTopic:writer:tp-1:work": null },
    });
    expect(plan.find((item) => item.key === "global:conversation")).toMatchObject({ to: "gpt/gpt-6.2-sol", how: "manual" });
    expect(plan.find((item) => item.key === "assistantTopic:writer:tp-1:work")).toMatchObject({ to: null, how: "skip" });
  });

  it("助手限定了可用模型：只在允许的里面挑", () => {
    const rows = buildOverview({
      settings: SETTINGS,
      assistants: [assistant("coder", "写代码", { work: { ref: "haha/deepseek-v4.1-flash", thinking: "off" }, allowed: ["haha/deepseek-v4.1-flash"] })],
      groups: [],
      assistantTopics: [topic("coder", "tp-2", "重构", { overrides: { models: { work: { ref: "haha/deepseek-v4.1-flash", thinking: "off" } } } })],
    });
    const plan = planSwitch({
      rows,
      fromProvider: "haha",
      candidates,
      sourceModels: MODELS,
      restrict: (item) => (item.target.kind === "assistantTopic" ? ["gpt/gpt-6.2-sol"] : undefined),
    });
    const topicRow = plan.find((item) => item.key === "assistantTopic:coder:tp-2:work");
    // 同 id 能对上，但助手只允许 gpt-6.2-sol → 换不过去，等用户从允许的里面选
    expect(topicRow?.to).toBeNull();
    expect(topicRow?.blocked).toBe("notAllowed");
    expect(topicRow?.candidates.map((item) => item.ref)).toEqual(["gpt/gpt-6.2-sol"]);
  });
});

describe("换站后名单", () => {
  it("换到的模型补进名单，原来的顺序不动，旧模型留着", () => {
    const mapping = new Map([
      ["haha/deepseek-v4.1-flash", "gpt/deepseek-v4.1-flash"],
      ["gpt/gpt-6.2-sol", "gpt/gpt-6.2-sol"],
    ]);
    expect(remapRoster(SETTINGS.roster, mapping).map((entry) => entry.ref)).toEqual([
      "haha/deepseek-v4.1-flash-1017",
      "gpt/deepseek-v4.1-flash",
      "123/deepseek-v4.1-flash",
      "gpt/gpt-6.2-sol",
      "qianduan/kimi-k3.1-pro",
    ]);
  });

  it("名单里本来就有目标模型：不重复加，保留原来的说明", () => {
    const roster = [
      { ref: "haha/a", note: "旧的" },
      { ref: "gpt/a", note: "新的" },
    ];
    const next = remapRoster(roster, new Map([["haha/a", "gpt/a"]]));
    expect(next).toEqual([{ ref: "gpt/a", note: "新的" }]);
  });

  it("没有映射就原样返回", () => {
    expect(remapRoster(SETTINGS.roster, new Map())).toEqual(SETTINGS.roster);
  });
});
