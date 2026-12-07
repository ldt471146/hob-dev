import { describe, expect, it } from "vitest";
import type { AssistantSummary, GroupSummary } from "../../shared/types.ts";
import type { KnowledgeCollection } from "../../shared/knowledge.ts";
import {
  assistantGroupIds,
  candidateCollections,
  collectionDeleteText,
  collectionDescription,
  collectionUnreachable,
  domainGroups,
  domainLabel,
  draftBody,
  draftError,
  draftOf,
  emptyDraft,
  knowledgeSummary,
  scopeBadge,
  scopeDetail,
  toggleId,
} from "../src/knowledge-collections.ts";

const collection = (patch: Partial<KnowledgeCollection>): KnowledgeCollection => ({ id: "kc-1", name: "资料", createdAt: "2026-01-01", count: 3, ...patch });
const group = (id: string, name: string, members: string[], parentId?: string): GroupSummary => ({ id, name, purpose: "", ownerId: members[0] ?? "hob", members, createdAt: "2026-01-01", parentId, unread: 0, busy: [] }) as unknown as GroupSummary;
const assistant = (id: string, name: string): AssistantSummary => ({ id, name, duty: "", sprite: "blob", unread: 0, busy: false }) as unknown as AssistantSummary;

describe("知识库分组与卡片", () => {
  it("按领域分三组，缺 domain 的归素材", () => {
    const sections = domainGroups([
      collection({ id: "kc-1", domain: "personal" }),
      collection({ id: "kc-2", domain: "project" }),
      collection({ id: "kc-3" }),
      collection({ id: "kc-4", domain: "material" }),
    ]);
    expect(sections.map((section) => section.domain)).toEqual(["project", "personal", "material"]);
    expect(sections.map((section) => section.label)).toEqual(["项目", "个人", "素材"]);
    expect(sections[0]!.items.map((item) => item.id)).toEqual(["kc-2"]);
    expect(sections[1]!.items.map((item) => item.id)).toEqual(["kc-1"]);
    expect(sections[2]!.items.map((item) => item.id)).toEqual(["kc-3", "kc-4"]);
  });

  it("空组也留着，看得出这一组还没有库", () => {
    const sections = domainGroups([collection({ domain: "project" })]);
    expect(sections.map((section) => section.items.length)).toEqual([1, 0, 0]);
    expect(domainLabel("personal")).toBe("个人");
  });

  it("范围徽章三种，带名字的说法另算", () => {
    const groups = [group("g-1", "家庭服务器", ["hob"])];
    const assistants = [assistant("hob", "Hob"), assistant("dev", "开发")];
    expect(scopeBadge({ scope: "global" })).toBe("所有人可查");
    expect(scopeBadge({ scope: "group" })).toBe("仅某些群");
    expect(scopeBadge({})).toBe("所有人可查");
    expect(scopeDetail({ scope: "global" }, groups, assistants)).toBe("所有助手都能查");
    expect(scopeDetail({ scope: "group", groups: ["g-1"] }, groups, assistants)).toBe("仅 家庭服务器 的成员能查");
    expect(scopeDetail({ scope: "restricted", assistants: ["hob", "dev"] }, groups, assistants)).toBe("仅 Hob、开发 能查");
    expect(scopeDetail({ scope: "group", groups: [] }, groups, assistants)).toBe("还没选群，暂时没有助手能查到");
    expect(scopeDetail({ scope: "restricted", assistants: [] }, groups, assistants)).toBe("还没选助手，暂时没有助手能查到");
  });

  it("群 / 白名单没选人时算「没助手能查到」", () => {
    expect(collectionUnreachable({ scope: "global" })).toBe(false);
    expect(collectionUnreachable({ scope: "group", groups: [] })).toBe(true);
    expect(collectionUnreachable({ scope: "group", groups: ["g-1"] })).toBe(false);
    expect(collectionUnreachable({ scope: "restricted", assistants: [] })).toBe(true);
    expect(collectionUnreachable({ scope: "restricted", assistants: ["hob"] })).toBe(false);
  });

  it("说明去掉首尾空白，空的算没写", () => {
    expect(collectionDescription({ description: "  存什么  " })).toBe("存什么");
    expect(collectionDescription({})).toBe("");
    expect(collectionDescription({ description: "   " })).toBe("");
  });
});

describe("知识库表单", () => {
  it("名称必填、说明不超 300 字", () => {
    expect(draftError(emptyDraft())).toBe("请给知识库起个名字。");
    expect(draftError({ ...emptyDraft(), name: "手册" })).toBeNull();
    expect(draftError({ ...emptyDraft(), name: "手册", description: "字".repeat(301) })).toBe("说明最多 300 字。");
  });

  it("提交体只带这个范围用得上的名单，说明清空发空串", () => {
    expect(draftBody({ name: " 手册 ", description: " 存什么 ", domain: "project", scope: "global", groups: ["g-1"], assistants: ["hob"] })).toEqual({
      name: "手册", description: "存什么", domain: "project", scope: "global",
    });
    expect(draftBody({ name: "手册", description: "", domain: "personal", scope: "group", groups: ["g-1"], assistants: [] })).toEqual({
      name: "手册", description: "", domain: "personal", scope: "group", groups: ["g-1"],
    });
    expect(draftBody({ name: "手册", description: "", domain: "material", scope: "restricted", groups: [], assistants: ["hob"] })).toEqual({
      name: "手册", description: "", domain: "material", scope: "restricted", assistants: ["hob"],
    });
  });

  it("编辑时把库里的值填进草稿，老库缺字段按默认值", () => {
    expect(draftOf(collection({ name: "手册", description: "存什么", domain: "project", scope: "group", groups: ["g-1"] }))).toEqual({
      name: "手册", description: "存什么", domain: "project", scope: "group", groups: ["g-1"], assistants: [],
    });
    expect(draftOf(collection({}))).toEqual({ name: "资料", description: "", domain: "material", scope: "global", groups: [], assistants: [] });
  });

  it("勾选是加上或去掉，不重排", () => {
    expect(toggleId(["a"], "b")).toEqual(["a", "b"]);
    expect(toggleId(["a", "b"], "a")).toEqual(["b"]);
  });

  it("删库确认说清会连带删掉的文件", () => {
    expect(collectionDeleteText("甲")).toContain("直接上传到这里、又不在别的知识库里的文件会一起删除");
  });
});

describe("助手能查哪些库", () => {
  it("群里的话题也算所属的群", () => {
    const groups = [group("g-1", "开发", ["hob", "dev"]), group("t-1", "话题", ["hob"], "g-1")];
    expect(assistantGroupIds(groups, "hob").sort()).toEqual(["g-1", "t-1"]);
    expect(assistantGroupIds(groups, "po")).toEqual([]);
  });

  it("候选库按范围算，不减掉排除的（排除的还要能加回来）", () => {
    const groups = [group("g-1", "开发", ["hob"])];
    const collections = [
      collection({ id: "kc-1", scope: "global" }),
      collection({ id: "kc-2", scope: "group", groups: ["g-1"] }),
      collection({ id: "kc-3", scope: "group", groups: ["g-9"] }),
      collection({ id: "kc-4", scope: "restricted", assistants: ["hob"] }),
      collection({ id: "kc-5", scope: "restricted", assistants: ["dev"] }),
    ];
    expect(candidateCollections(collections, groups, "hob").map((item) => item.id)).toEqual(["kc-1", "kc-2", "kc-4"]);
  });

  it("收起时的说法：全部 / 部分 / 没有", () => {
    expect(knowledgeSummary(3, 3)).toBe("全部（3 个）");
    expect(knowledgeSummary(3, 1)).toBe("可查 1 / 3 个");
    expect(knowledgeSummary(0, 0)).toBe("没有");
  });
});
