// 设置 → 模型「总览」和「一键换站」的纯函数：把「决定用哪个模型」的地方摊平成一张表，
// 再按站算一遍换到另一个站以后的对应关系。界面只管画和写，逻辑都在这里，测试单独跑。
import type {
  AssistantSummary,
  AssistantTopicSummary,
  GroupSummary,
  ModelInfo,
  ModelPick,
  ModelSettings,
  RosterEntry,
  ThinkingLevel,
} from "../../shared/types.ts";
import { matchStationModel, splitRef } from "./model-list.ts";

/** 全局的三个角色（推荐提问只在设置里有）。 */
export type ModelRole = "conversation" | "work" | "suggest";
/** 助手、群、话题上的角色（成员只有任务模型）。 */
export type PickRole = "conversation" | "work";

/** 一处模型设置写回哪里：每项对应一个现有接口，没有新接口。 */
export type ModelTarget =
  | { kind: "global"; role: ModelRole }
  | { kind: "assistant"; id: string; role: PickRole }
  | { kind: "group"; id: string; role: PickRole }
  | { kind: "groupMember"; groupId: string; assistantId: string }
  | { kind: "groupTopic"; topicId: string; role: PickRole }
  | { kind: "groupTopicMember"; topicId: string; assistantId: string }
  | { kind: "assistantTopic"; assistantId: string; topicId: string; role: PickRole };

export type OverviewKind = ModelTarget["kind"];

export interface OverviewRow {
  /** 表格里的行号，也是手选对应关系的键。 */
  key: string;
  target: ModelTarget;
  kind: OverviewKind;
  /** 「对象」这一列：助手名 / 群名 / 话题名 / 成员名 */
  object: string;
  /** 上级的名字：群 › 话题、群 › 成员 */
  parent?: string;
  role: ModelRole;
  /** 自己设的；null = 跟随上级 */
  pick: ModelPick | null;
  /** 跟随的上级叫什么：全局 / 助手 / 群 / 各成员 */
  inheritFrom?: string;
  /** 跟随的那个模型；上级也没有具体模型时是 null（比如群里跟随各成员） */
  inherited: ModelPick | null;
  /** 点「对象」跳过去用 */
  assistantId?: string;
  groupId?: string;
  topicId?: string;
}

const ROLES: PickRole[] = ["conversation", "work"];

function own(pick: ModelPick | null | undefined): ModelPick | null {
  return pick && pick.ref ? pick : null;
}

/**
 * 把全局、助手（含助手话题）、群（含群成员、群话题、话题里的成员）摊平成一行行。
 * 只读现有状态，不请求接口：群话题就是 s.groups 里有 parentId 的那些，助手话题在 s.assistantTopics 里。
 */
export function buildOverview(params: {
  settings: ModelSettings;
  assistants: readonly AssistantSummary[];
  groups: readonly GroupSummary[];
  assistantTopics: readonly AssistantTopicSummary[];
}): OverviewRow[] {
  const { settings, assistants, groups, assistantTopics } = params;
  const rows: OverviewRow[] = [];
  const assistantName = (id: string) => assistants.find((item) => item.id === id)?.name ?? id;
  const globalPick = (role: PickRole): ModelPick => settings[role];

  rows.push({
    key: "global:conversation",
    target: { kind: "global", role: "conversation" },
    kind: "global",
    object: "",
    role: "conversation",
    pick: own(settings.conversation),
    inherited: null,
  });
  rows.push({
    key: "global:work",
    target: { kind: "global", role: "work" },
    kind: "global",
    object: "",
    role: "work",
    pick: own(settings.work),
    inherited: null,
  });
  rows.push({
    key: "global:suggest",
    target: { kind: "global", role: "suggest" },
    kind: "global",
    object: "",
    role: "suggest",
    pick: own(settings.suggest),
    inheritFrom: "conversation",
    inherited: settings.suggest === null ? null : globalPick("conversation"),
  });

  for (const assistant of assistants) {
    for (const role of ROLES) {
      rows.push({
        key: `assistant:${assistant.id}:${role}`,
        target: { kind: "assistant", id: assistant.id, role },
        kind: "assistant",
        object: assistant.name,
        role,
        pick: own(assistant.models?.[role]),
        inheritFrom: "global",
        inherited: globalPick(role),
        assistantId: assistant.id,
      });
    }
    for (const topic of assistantTopics.filter((item) => item.assistantId === assistant.id)) {
      for (const role of ROLES) {
        const pick = own(topic.overrides?.models?.[role]);
        rows.push({
          key: `assistantTopic:${assistant.id}:${topic.id}:${role}`,
          target: { kind: "assistantTopic", assistantId: assistant.id, topicId: topic.id, role },
          kind: "assistantTopic",
          object: topic.name,
          parent: assistant.name,
          role,
          pick,
          inheritFrom: assistant.models?.[role] ? "assistant" : "global",
          inherited: own(assistant.models?.[role]) ?? globalPick(role),
          assistantId: assistant.id,
          topicId: topic.id,
        });
      }
    }
  }

  const tops = groups.filter((group) => !group.parentId);
  for (const group of tops) {
    for (const role of ROLES) {
      rows.push({
        key: `group:${group.id}:${role}`,
        target: { kind: "group", id: group.id, role },
        kind: "group",
        object: group.name,
        role,
        pick: own(group.models?.[role]),
        inheritFrom: "members",
        inherited: null,
        groupId: group.id,
      });
    }
    for (const memberId of group.members) {
      const inherited = own(group.models?.work);
      rows.push({
        key: `groupMember:${group.id}:${memberId}`,
        target: { kind: "groupMember", groupId: group.id, assistantId: memberId },
        kind: "groupMember",
        object: assistantName(memberId),
        parent: group.name,
        role: "work",
        pick: own(group.memberModels?.[memberId]?.work),
        inheritFrom: inherited ? "group" : "assistant",
        inherited,
        assistantId: memberId,
        groupId: group.id,
      });
    }
    for (const topic of groups.filter((item) => item.parentId === group.id)) {
      for (const role of ROLES) {
        rows.push({
          key: `groupTopic:${topic.id}:${role}`,
          target: { kind: "groupTopic", topicId: topic.id, role },
          kind: "groupTopic",
          object: topic.name,
          parent: group.name,
          role,
          pick: own(topic.overrides?.models?.[role]),
          inheritFrom: "group",
          inherited: own(group.models?.[role]),
          groupId: topic.id,
        });
      }
      for (const memberId of topic.members) {
        rows.push({
          key: `groupTopicMember:${topic.id}:${memberId}`,
          target: { kind: "groupTopicMember", topicId: topic.id, assistantId: memberId },
          kind: "groupTopicMember",
          object: assistantName(memberId),
          parent: `${group.name} › ${topic.name}`,
          role: "work",
          pick: own(topic.overrides?.memberModels?.[memberId]?.work),
          inheritFrom: "group",
          inherited: own(group.memberModels?.[memberId]?.work) ?? own(group.models?.work),
          assistantId: memberId,
          groupId: topic.id,
        });
      }
    }
  }

  return rows;
}

/** 换站时要改的一处。 */
export interface SwitchRow {
  key: string;
  row: OverviewRow;
  from: ModelPick;
  /** 换成的 ref；null = 还没定（要手选）或者跳过 */
  to: string | null;
  /** id / name = 自动对上；manual = 用户手选；none = 对不上要选；skip = 跳过 */
  how: "id" | "name" | "manual" | "none" | "skip";
  /** 目标站里能选的模型（手选下拉用） */
  candidates: ModelInfo[];
  /** 换不了的原因（比如这个助手限定了可用模型） */
  blocked?: string;
}

/**
 * 算一遍从 fromProvider 换到另一个站：每个位置对应的目标站模型。
 * 先按模型 id 对上，再按模型名；都对不上就是「要选」。
 * restrict 给出某一行能用的 ref（助手限定了可用模型时用），手选也不能越过它。
 */
export function planSwitch(params: {
  rows: readonly OverviewRow[];
  fromProvider: string;
  candidates: readonly ModelInfo[];
  sourceModels?: readonly ModelInfo[] | null;
  /** 用户手选的：key → ref（null = 跳过） */
  overrides?: Readonly<Record<string, string | null>>;
  restrict?: (row: OverviewRow) => readonly string[] | null | undefined;
}): SwitchRow[] {
  const { rows, fromProvider, candidates, sourceModels, overrides, restrict } = params;
  const plan: SwitchRow[] = [];
  for (const row of rows) {
    if (!row.pick) continue;
    if (splitRef(row.pick.ref).provider !== fromProvider) continue;
    const allowed = restrict?.(row);
    const pickable = allowed && allowed.length ? candidates.filter((model) => allowed.includes(model.ref)) : [...candidates];
    const chosen = overrides && Object.prototype.hasOwnProperty.call(overrides, row.key) ? overrides[row.key] : undefined;
    if (chosen !== undefined) {
      const to = chosen && chosen !== "" ? chosen : null;
      plan.push({
        key: row.key,
        row,
        from: row.pick,
        to,
        how: to ? "manual" : "skip",
        candidates: pickable,
        ...(to && allowed && allowed.length && !allowed.includes(to) ? { blocked: "notAllowed" } : {}),
      });
      continue;
    }
    const matched = matchStationModel(row.pick.ref, pickable, sourceModels);
    if (matched && (!allowed || !allowed.length || allowed.includes(matched.ref))) {
      plan.push({ key: row.key, row, from: row.pick, to: matched.ref, how: matched.how, candidates: pickable });
      continue;
    }
    // 同 id 能对上、但不在这个位置允许的模型里：算「换不过去」，让用户从允许的里面挑
    const outside = matchStationModel(row.pick.ref, candidates, sourceModels);
    plan.push({
      key: row.key,
      row,
      from: row.pick,
      to: null,
      how: "none",
      candidates: pickable,
      ...(outside && allowed?.length && !allowed.includes(outside.ref) ? { blocked: "notAllowed" } : {}),
    });
  }
  return plan;
}

/** 换站以后的新名单：换到的模型补进来，原来的顺序不动，旧模型留着（别的地方可能还在用）。 */
export function remapRoster(roster: readonly RosterEntry[], mapping: ReadonlyMap<string, string>): RosterEntry[] {
  const byRef = new Map(roster.map((entry) => [entry.ref, entry]));
  const out: RosterEntry[] = [];
  const push = (ref: string) => {
    if (out.some((entry) => entry.ref === ref)) return;
    out.push(byRef.get(ref) ?? { ref, note: "" });
  };
  for (const entry of roster) {
    const to = mapping.get(entry.ref);
    if (to === undefined) push(entry.ref);
    else push(to);
  }
  for (const to of mapping.values()) push(to);
  return out;
}

/** 表格和换站预览里「这一行在哪」的说明，如「群 › 话题」。 */
export function rowPath(row: OverviewRow): string {
  return row.parent ? `${row.parent} › ${row.object}` : row.object;
}
