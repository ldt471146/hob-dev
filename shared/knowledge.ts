// 知识库的数据契约：服务端（server/src/knowledge.ts、http.ts）和页面共用。设计见 .scratch/v2/design-knowledge.md。

import type { FileKind } from "./types.ts";

export const KNOWLEDGE_WRITE_HEADER = "X-Hob-Knowledge-Request";
export const KNOWLEDGE_WRITE_HEADER_VALUE = "1";

/**
 * 怎么进来的：助手产出、对话上传（这两类自动收，不建索引），在知识库里上传，或者助手自己写进来的（save_knowledge）。
 * assistant 这一类是助手自己判断沉淀的，只有它能改能删（见 knowledge-tools.ts）。
 */
export type KnowledgeOrigin = "output" | "chat" | "upload" | "assistant";

/** 页面上的类型筛选；一条只属于一组，由 FileKind 决定（见 knowledgeGroup）。 */
export type KnowledgeGroup = "image" | "document" | "table" | "page" | "other";

export interface KnowledgeVersion {
  hash: string;
  path: string;
  size: number;
  at: string;
  /** 保存版本时的文件类型；旧记录没有时由服务端按路径和内容推断。 */
  kind?: FileKind;
}

export interface KnowledgeEntry {
  id: string; // k-xxxx
  origin: KnowledgeOrigin;
  name: string; // 显示名：原文件名或页面标题，用户可改
  description?: string; // 页面摘要、生图提示词或任务标题
  kind: FileKind;
  path: string; // 当前版本在知识库目录里的绝对路径，经 /api/files 取
  hash: string;
  size: number;
  createdAt: string;
  updatedAt: string; // 只跟内容走（新版本时更新），改名和整理不动；列表按它排序
  versions?: KnowledgeVersion[]; // 旧版本，旧的在前
  source?: { assistantId: string; itemId?: string; jobId?: string; topicId?: string }; // 出处
  /** origin=assistant 时：谁写的（任务里写的带上任务 id）。页面据此标「谁写的」。 */
  author?: { assistantId: string; jobId?: string };
  /** 助手写条目时给的来源：链接或文件路径。 */
  sourceRef?: string;
  /** 助手写条目时给的标签。 */
  tags?: string[];
  collections: string[]; // 所在的用户知识库 id
  index?: KnowledgeIndex; // 二期：只在条目属于至少一个用户知识库时有
}

/** 库归到哪一组：项目 / 个人 / 素材。只用来分组，不做三级树。 */
export type KnowledgeDomain = "project" | "personal" | "material";

/**
 * 谁能查这个库：
 * - global：所有助手都能查（默认）
 * - group：只有 groups 里那几个群的成员能查
 * - restricted：只有 assistants 白名单里的助手能查
 * 助手侧另有一份 knowledgeExclude（见 Assistant），默认全开、按需排除。
 */
export type KnowledgeScope = "global" | "group" | "restricted";

export const KNOWLEDGE_DOMAINS: readonly KnowledgeDomain[] = ["project", "personal", "material"];
export const KNOWLEDGE_SCOPES: readonly KnowledgeScope[] = ["global", "group", "restricted"];
/** 说明只写一句话：太长时提示词里截断（见 knowledgeLabels）。 */
export const KNOWLEDGE_DESCRIPTION_MAX = 300;
/** 提示词里列库时，说明最多留几个字。 */
export const KNOWLEDGE_LABEL_DESCRIPTION_MAX = 30;

export interface KnowledgeCollection {
  id: string; // kc-xxxx
  name: string;
  /** 一句话：存什么 + 什么时候该查。可空（前端标黄提醒）。 */
  description?: string;
  /** 归到哪一组。服务端总会给（老库迁移成 material）；前端读到缺省时按 material 显示。 */
  domain?: KnowledgeDomain;
  /** 谁能查。服务端总会给（老库迁移成 global）；前端读到缺省时按 global 显示。 */
  scope?: KnowledgeScope;
  /** scope=group 时：哪几个群（群 id，含群话题）的成员能查。 */
  groups?: string[];
  /** scope=restricted 时：白名单助手 id。 */
  assistants?: string[];
  createdAt: string;
  count: number; // 里面有几条
  indexed?: number; // 二期：索引已建好的条数
  failed?: number; // 二期：建索引失败的条数
  unsupported?: number; // 二期：这类文件还不能建索引的条数（不算进「已建索引 a/b」的 b）
}

/** 建库、改库时能带的字段（局部更新：没给的就不动）。 */
export interface KnowledgeCollectionPatch {
  name?: string;
  description?: string;
  domain?: KnowledgeDomain;
  scope?: KnowledgeScope;
  groups?: string[];
  assistants?: string[];
}

/**
 * 迁移：老库没有 domain / scope，一律当成 material / global；字段值不合法的也拉回默认值。
 * changed=true 表示需要写回文件（幂等：已经迁移过的再跑一次就是 false）。
 */
export function normalizeCollection<T extends Record<string, unknown>>(raw: T): { value: T & { domain: KnowledgeDomain; scope: KnowledgeScope }; changed: boolean } {
  let changed = false;
  const domain = KNOWLEDGE_DOMAINS.includes(raw.domain as KnowledgeDomain) ? raw.domain as KnowledgeDomain : "material";
  const scope = KNOWLEDGE_SCOPES.includes(raw.scope as KnowledgeScope) ? raw.scope as KnowledgeScope : "global";
  if (raw.domain !== domain) changed = true;
  if (raw.scope !== scope) changed = true;
  const value: Record<string, unknown> = { ...raw, domain, scope };
  // scope 用不上的名单去掉，省得以后切回来时带着旧 id
  if (scope === "global" && (raw.groups !== undefined || raw.assistants !== undefined)) { delete value.groups; delete value.assistants; changed = true; }
  if (scope === "group" && raw.assistants !== undefined) { delete value.assistants; changed = true; }
  if (scope === "restricted" && raw.groups !== undefined) { delete value.groups; changed = true; }
  if (typeof raw.description === "string" && !raw.description.trim()) { delete value.description; changed = true; }
  return { value: value as unknown as T & { domain: KnowledgeDomain; scope: KnowledgeScope }, changed };
}

/** 库里能被哪些助手查到：scope 的三种情况。老数据缺 scope 按 global。 */
export interface CollectionAccess {
  id: string;
  scope?: KnowledgeScope;
  groups?: string[];
  assistants?: string[];
}

/**
 * 一个助手实际能查的库：
 * （所有 global 库 + 它所属群的 group 库 + 白名单含它的 restricted 库）− 它排除的库。
 */
export function accessibleCollections<T extends CollectionAccess>(collections: T[], options: { assistantId: string; groups?: string[]; exclude?: string[] }): T[] {
  const exclude = new Set(options.exclude ?? []);
  const groups = new Set(options.groups ?? []);
  return collections.filter((collection) => {
    if (exclude.has(collection.id)) return false;
    if (collection.scope === "group") return (collection.groups ?? []).some((id) => groups.has(id));
    if (collection.scope === "restricted") return (collection.assistants ?? []).includes(options.assistantId);
    return true;
  });
}

/** 提示词里列库的写法：名称（说明）；说明超过 30 字截断。 */
export function knowledgeLabels(collections: { name: string; description?: string }[]): string[] {
  return collections.map((collection) => {
    const text = (collection.description ?? "").replace(/\s+/g, " ").trim();
    if (!text) return collection.name;
    const chars = [...text];
    const short = chars.length > KNOWLEDGE_LABEL_DESCRIPTION_MAX ? `${chars.slice(0, KNOWLEDGE_LABEL_DESCRIPTION_MAX).join("")}…` : text;
    return `${collection.name}（${short}）`;
  });
}

/** 校验建库 / 改库的参数：只收认识的字段，值不合法就整份拒绝（不改任何东西）。 */
export function parseCollectionPatch(body: unknown): { patch: KnowledgeCollectionPatch } | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "知识库参数无效" };
  const raw = body as Record<string, unknown>;
  const patch: KnowledgeCollectionPatch = {};
  if (raw.name !== undefined) {
    if (typeof raw.name !== "string" || !raw.name.trim()) return { error: "名称不能为空" };
    patch.name = raw.name.trim();
  }
  if (raw.description !== undefined) {
    if (raw.description !== null && typeof raw.description !== "string") return { error: "说明要是文字" };
    const description = typeof raw.description === "string" ? raw.description.replace(/\s+/g, " ").trim() : "";
    if ([...description].length > KNOWLEDGE_DESCRIPTION_MAX) return { error: `说明不能超过 ${KNOWLEDGE_DESCRIPTION_MAX} 字` };
    patch.description = description;
  }
  if (raw.domain !== undefined) {
    if (!KNOWLEDGE_DOMAINS.includes(raw.domain as KnowledgeDomain)) return { error: `领域要是 ${KNOWLEDGE_DOMAINS.join(" / ")} 之一` };
    patch.domain = raw.domain as KnowledgeDomain;
  }
  if (raw.scope !== undefined) {
    if (!KNOWLEDGE_SCOPES.includes(raw.scope as KnowledgeScope)) return { error: `范围要是 ${KNOWLEDGE_SCOPES.join(" / ")} 之一` };
    patch.scope = raw.scope as KnowledgeScope;
  }
  for (const key of ["groups", "assistants"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) return { error: key === "groups" ? "群列表要是群 id 的列表" : "助手白名单要是助手 id 的列表" };
    patch[key] = [...new Set(value.map((item) => String(item).trim()))];
  }
  return { patch };
}

/** 二期：用户知识库里文件的索引状态。queued/indexing/failed 的文件查不到；unsupported = 这类文件还不能建索引。 */
export type KnowledgeIndexState = "queued" | "indexing" | "ready" | "failed" | "unsupported";

export interface KnowledgeIndex {
  state: KnowledgeIndexState;
  chunks?: number; // ready 时有几段
  error?: string; // failed / unsupported 的原因，直接给用户看
}

/** 一段原文。出处链接 #k/<条目 id>/<index> 指到这里。 */
export interface KnowledgeChunk {
  index: number; // 在这个文件里是第几段，从 0 起
  heading: string; // 标题路径：「文件名 › 一级 › 二级」
  text: string;
  page?: number; // PDF 的页码，从 1 起
}

/** GET /api/knowledge/entries/:id[?chunk=N] 的返回。 */
export interface KnowledgeEntryView {
  entry: KnowledgeEntry;
  chunk?: KnowledgeChunk; // 带了 chunk 且这段存在时才有
}

/** 出处链接：工具和自动检索给出，助手照抄进回答，界面点开定位。 */
export function knowledgeLink(entryId: string, chunk: number): string {
  return `#k/${entryId}/${chunk}`;
}

export function parseKnowledgeLink(href: string): { entryId: string; chunk?: number } | null {
  const match = /^#k\/(k-[\w-]+)(?:\/(\d+))?$/.exec(href.trim());
  return match ? { entryId: match[1]!, ...(match[2] !== undefined ? { chunk: Number(match[2]) } : {}) } : null;
}

/** GET /api/knowledge 的返回。 */
export interface KnowledgePage {
  entries: (KnowledgeEntry & { snippet?: string })[]; // snippet：关键词命中文字时的前后片段
  hasMore: boolean;
  collections: KnowledgeCollection[];
}

/**
 * 谁写的：助手自己写的看 author，助手产出（任务交的文件、图片）看 source，其余（用户上传）没有。
 * 页面上用 assistantId 换名字。
 */
export function knowledgeAuthor(entry: KnowledgeEntry): string | undefined {
  return entry.author?.assistantId ?? entry.source?.assistantId;
}

/** 助手写的条目才允许改、删（用户上传和任务产出的文件不动）。 */
export function editableEntry(entry: KnowledgeEntry): boolean {
  return entry.origin === "assistant";
}

/** 类型筛选的分组。 */
export function knowledgeGroup(kind: FileKind): KnowledgeGroup {
  if (kind === "image" || kind === "svg") return "image";
  if (kind === "csv" || kind === "json") return "table";
  if (kind === "html") return "page";
  if (kind === "markdown" || kind === "text" || kind === "pdf" || kind === "code" || kind === "xml") return "document";
  return "other";
}
