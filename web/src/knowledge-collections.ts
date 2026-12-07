// 知识库页「库」视图的纯逻辑：按领域分组、范围徽章、卡片提醒、编辑表单的提交体。
// 谁能查的规则在服务端（shared/knowledge.ts 的 accessibleCollections），这里只负责展示和提交。
import { KNOWLEDGE_DESCRIPTION_MAX, accessibleCollections, type KnowledgeCollection, type KnowledgeCollectionPatch, type KnowledgeDomain, type KnowledgeScope } from "../../shared/knowledge.ts";
import type { AssistantSummary, GroupSummary } from "../../shared/types.ts";
import { t } from "../../shared/i18n.ts";

/** 知识库页里「库」那一栏的伪分类：列所有库的卡片，不是某个库。 */
export const COLLECTIONS_VIEW = "collections";

/** 知识库页里「使用统计」那一栏的伪分类：看条目被命中 / 读取的情况，不列文件。 */
export const STATS_VIEW = "stats";

/** 老库没有 domain，按素材算（服务端迁移前也能显示对）。 */
export function domainOf(collection: Pick<KnowledgeCollection, "domain">): KnowledgeDomain {
  return collection.domain ?? "material";
}

/** 老库没有 scope，按所有人可查算。 */
export function scopeOf(collection: Pick<KnowledgeCollection, "scope">): KnowledgeScope {
  return collection.scope ?? "global";
}

export function domainLabel(domain: KnowledgeDomain): string {
  if (domain === "project") return t("项目");
  if (domain === "personal") return t("个人");
  return t("素材");
}

/** 三组固定按「项目 / 个人 / 素材」排，空组也留着——页面上能看出这一组还没有库。 */
export function domainGroups(collections: KnowledgeCollection[]): { domain: KnowledgeDomain; label: string; items: KnowledgeCollection[] }[] {
  const order: KnowledgeDomain[] = ["project", "personal", "material"];
  return order.map((domain) => ({ domain, label: domainLabel(domain), items: collections.filter((collection) => domainOf(collection) === domain) }));
}

/** 卡片右上角的范围徽章（短）：所有人可查 / 仅某些群 / 仅指定助手。 */
export function scopeBadge(collection: Pick<KnowledgeCollection, "scope">): string {
  switch (scopeOf(collection)) {
    case "group": return t("仅某些群");
    case "restricted": return t("仅指定助手");
    default: return t("所有人可查");
  }
}

function namesOf(ids: string[] | undefined, name: (id: string) => string | undefined): string[] {
  return (ids ?? []).map(name).filter((item): item is string => !!item);
}

/** 卡片上说明范围的那句话（带名字）：让人知道这个库谁能查到。 */
export function scopeDetail(collection: Pick<KnowledgeCollection, "scope" | "groups" | "assistants">, groups: GroupSummary[], assistants: AssistantSummary[]): string {
  const scope = scopeOf(collection);
  if (scope === "global") return t("所有助手都能查");
  if (scope === "group") {
    const names = namesOf(collection.groups, (id) => groups.find((group) => group.id === id)?.name);
    return names.length ? t("仅 {names} 的成员能查", { names: names.join(t("、")) }) : t("还没选群，暂时没有助手能查到");
  }
  const names = namesOf(collection.assistants, (id) => assistants.find((assistant) => assistant.id === id)?.name);
  return names.length ? t("仅 {names} 能查", { names: names.join(t("、")) }) : t("还没选助手，暂时没有助手能查到");
}

/**
 * 有没有助手能查到：群范围没选群、白名单没选助手时，这个库等于放进去了也没用，
 * 列表上要能一眼看出来（需求：「别让人以为丢进去了就有用」）。
 */
export function collectionUnreachable(collection: Pick<KnowledgeCollection, "scope" | "groups" | "assistants">): boolean {
  const scope = scopeOf(collection);
  if (scope === "group") return !(collection.groups ?? []).length;
  if (scope === "restricted") return !(collection.assistants ?? []).length;
  return false;
}

/** 删库前的确认话：说清会连带删掉什么。 */
export function collectionDeleteText(name: string): string {
  return t("删除知识库「{name}」？直接上传到这里、又不在别的知识库里的文件会一起删除，其余文件只是移出。", { name });
}

/** 卡片上的说明；空串表示还没写。 */
export function collectionDescription(collection: Pick<KnowledgeCollection, "description">): string {
  return collection.description?.trim() ?? "";
}

/* ---------------- 助手面板：可查的知识库 ---------------- */

/** 这个助手在哪些群（含话题）：和服务端 assistantGroupIds 一样，话题也算上父群。 */
export function assistantGroupIds(groups: GroupSummary[], assistantId: string): string[] {
  const ids = new Set<string>();
  for (const group of groups) {
    if (!group.members.includes(assistantId)) continue;
    ids.add(group.id);
    if (group.parentId) ids.add(group.parentId);
  }
  return [...ids];
}

/**
 * 按范围这个助手本来能查的库（还没减去 knowledgeExclude）。
 * 面板上的开关要能把它加回来，所以不能用 profile.knowledgeCollections（那份已经减过排除）。
 */
export function candidateCollections(collections: KnowledgeCollection[], groups: GroupSummary[], assistantId: string): KnowledgeCollection[] {
  return accessibleCollections(collections, { assistantId, groups: assistantGroupIds(groups, assistantId), exclude: [] });
}

/** 收起时那一行的说法：全部（N 个）/ 可查 3 / 5 个 / 没有。 */
export function knowledgeSummary(total: number, reachable: number): string {
  if (!total) return t("没有");
  if (reachable === total) return t("全部（{n} 个）", { n: total });
  return t("可查 {reachable} / {total} 个", { reachable, total });
}

/* ---------------- 新建 / 编辑表单 ---------------- */

/** 表单里的草稿：各字段都可以先空着，提交时再整理。 */
export interface CollectionDraft {
  name: string;
  description: string;
  domain: KnowledgeDomain;
  scope: KnowledgeScope;
  groups: string[];
  assistants: string[];
}

export function emptyDraft(domain: KnowledgeDomain = "material"): CollectionDraft {
  return { name: "", description: "", domain, scope: "global", groups: [], assistants: [] };
}

/** 打开编辑时把库里的值填进草稿。 */
export function draftOf(collection: KnowledgeCollection): CollectionDraft {
  return {
    name: collection.name,
    description: collection.description ?? "",
    domain: domainOf(collection),
    scope: scopeOf(collection),
    groups: [...(collection.groups ?? [])],
    assistants: [...(collection.assistants ?? [])],
  };
}

/** 提交前的检查：名称必填、说明不能超长（服务端也拦，这里先给出能看懂的话）。 */
export function draftError(draft: CollectionDraft): string | null {
  if (!draft.name.trim()) return t("请给知识库起个名字。");
  if ([...draft.description.trim()].length > KNOWLEDGE_DESCRIPTION_MAX) return t("说明最多 {max} 字。", { max: KNOWLEDGE_DESCRIPTION_MAX });
  return null;
}

/** 点提交时发给服务端的字段：范围用不上的名单不传（服务端换范围时也会自己清）。 */
export function draftBody(draft: CollectionDraft): KnowledgeCollectionPatch & { name: string } {
  return {
    name: draft.name.trim(),
    description: draft.description.trim(),
    domain: draft.domain,
    scope: draft.scope,
    ...(draft.scope === "group" ? { groups: [...draft.groups] } : {}),
    ...(draft.scope === "restricted" ? { assistants: [...draft.assistants] } : {}),
  };
}

/** 勾掉或勾上一个 id（群、助手的多选都用它）。 */
export function toggleId(ids: string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id];
}
