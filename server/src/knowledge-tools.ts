import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { accessibleCollections, knowledgeAuthor, knowledgeGroup, knowledgeLabels, knowledgeLink, KNOWLEDGE_DESCRIPTION_MAX, type KnowledgeCollection, type KnowledgeChunk, type KnowledgeEntry } from "../../shared/knowledge.ts";
import type { AssistantEntryPatch } from "./knowledge.ts";
import type { HobRuntime } from "./runtime.ts";
import type { Store } from "./store.ts";
import { monthDayTimeText } from "./time.ts";

/** 读写知识库的工具：助手一个库都看不到时，这些从会话里摘掉（见 router.ts 的 refreshTools）。 */
export const KNOWLEDGE_TOOL_NAMES = ["search_knowledge", "save_knowledge", "update_knowledge", "delete_knowledge"] as const;

export const KNOWLEDGE_INTRO = "（知识库里可能相关的内容。用得上就引用，并照抄出处链接；用不上就忽略。）";

/** 这个助手在哪些群里（含群话题）：scope=group 的库按它算。 */
export function assistantGroupIds(store: Store, assistantId: string): string[] {
  const ids = new Set<string>();
  for (const group of store.groups()) {
    if (!group.members.includes(assistantId)) continue;
    ids.add(group.id);
    if (group.parentId) ids.add(group.parentId);
  }
  return [...ids];
}

/**
 * 这个助手实际能查的库：
 * （所有 global 库 + 它所属群的 group 库 + 白名单含它的 restricted 库）− knowledgeExclude。
 * 默认全开：没设 exclude 的助手就是全部库。读不出来时当作没有：对话和任务照常，不被知识库拖垮。
 */
export function boundKnowledge(runtime: HobRuntime, assistantId: string): KnowledgeCollection[] {
  const assistant = runtime.store.assistant(assistantId);
  if (!assistant) return [];
  try {
    return accessibleCollections(runtime.knowledge.collectionList(), {
      assistantId,
      groups: assistantGroupIds(runtime.store, assistantId),
      exclude: assistant.knowledgeExclude ?? [],
    });
  } catch (error) {
    console.error("读取知识库失败：", error);
    return [];
  }
}

/** 提示词里列的库：名称（说明，超 30 字截断）。 */
export function boundKnowledgeLabels(runtime: HobRuntime, assistantId: string): string[] {
  return knowledgeLabels(boundKnowledge(runtime, assistantId));
}

export function formatKnowledge(results: { entry: KnowledgeEntry; chunk: KnowledgeChunk }[], max: number): string {
  let remaining = max;
  const lines: string[] = [];
  for (const { entry, chunk } of results) {
    const header = `${lines.length + 1}. ${chunk.heading}（[${entry.name}](${knowledgeLink(entry.id, chunk.index)})）\n   `;
    const overhead = [...header].length + (lines.length ? 1 : 0);
    if (remaining <= overhead) break;
    const text = [...chunk.text].slice(0, remaining - overhead).join("");
    if (!text) continue;
    lines.push(header + text);
    remaining -= overhead + [...text].length;
  }
  return lines.join("\n");
}

/**
 * 检索命中的条目各记一次（同一条目同一次结果只 +1）；同时把这次检索放进最近检索的环形缓冲。
 * 统计出任何问题都只记日志：检索结果照常返回。
 */
function noteSearchUse(runtime: HobRuntime, query: string, collectionId: string | undefined, results: { entry: KnowledgeEntry }[]): void {
  try {
    runtime.stats.noteSearch({ query, ...(collectionId ? { collectionId } : {}), entryIds: [...new Set(results.map((item) => item.entry.id))] });
  } catch (error) { console.error("记录知识库检索统计失败：", error); }
}

/** 标题上限：太长的标题在列表里挤成一团，模型也写不出「一眼知道什么时候查」。 */
const ENTRY_NAME_MAX = 120;
/** 正文上限：知识库是沉淀结论的，不是存整篇原文的；更大的东西写成文件再收进库。 */
const ENTRY_CONTENT_MAX = 200_000;

/** 库名或 id → 库。只在这个助手能看到的库里找。 */
function resolveCollection(bound: KnowledgeCollection[], value: string): KnowledgeCollection | undefined {
  const key = value.trim();
  return bound.find((collection) => collection.id === key) ?? bound.find((collection) => collection.name === key);
}

/** 能写的库：报错时说清楚往哪儿写。 */
function writableNames(bound: KnowledgeCollection[]): string {
  return bound.length ? bound.map((collection) => collection.name).join("、") : "没有（你还没有能用的知识库）";
}

function text(value: string | undefined, field: string): string {
  return typeof value === "string" ? value.trim() : "";
}

function entryTags(value: string[] | undefined): string[] {
  return [...new Set((value ?? []).map((tag) => tag.trim()).filter(Boolean))];
}

/** 库里已有同名 / 同内容但不是助手写的条目：说清楚为什么没写成，别让模型以为存好了。 */
function conflictText(entry: KnowledgeEntry, collectionName: string): string {
  const who = entry.origin === "upload" ? "用户在知识库里上传的" : "任务 / 对话自动收进来的";
  const same = entry.origin === "upload" ? "同名" : "同内容";
  return `「${collectionName}」里已有${same}条目「${entry.name}」（${entry.id}，${who}文件），不能改它。换个标题再存，或者先 find_knowledge 看看它写了什么。`;
}

export function searchKnowledgeTool(runtime: HobRuntime, assistantId: string): ToolDefinition<any, any> {
  return {
    name: "search_knowledge",
    label: "查知识库",
    description: "在这个助手能查的知识库里查内容，返回和问题最相关的几段原文，每段带出处链接。",
    parameters: Type.Object({
      query: Type.String({ description: "要查的问题或关键词，写成完整的一句效果更好。" }),
      collection: Type.Optional(Type.String({ description: "可选，只查这个知识库，填名称。" })),
    }),
    execute: async (_id, params: { query: string; collection?: string }) => {
      try {
        const bound = boundKnowledge(runtime, assistantId);
        const selected = bound.find((collection) => collection.name === params.collection);
        const results = await runtime.knowledge.search(params.query, selected ? [selected.id] : bound.map((collection) => collection.id), { limit: 6 });
        // 统计：每个条目这次最多记一次命中（结果里同一条目可能有好几段）
        noteSearchUse(runtime, params.query, selected?.id, results);
        const prefix = runtime.settings.settings.knowledge?.embedding.source === "openai" ? "" : "（只按关键词查）\n";
        const intro = `${KNOWLEDGE_INTRO}\n`;
        const formatted = formatKnowledge(results, 6000 - [...prefix, ...intro].length);
        return { content: [{ type: "text", text: prefix + (formatted ? intro + formatted : "知识库里没有找到相关内容。") }], details: undefined };
      } catch (error) {
        return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], details: undefined, isError: true };
      }
    },
  };
}

/**
 * 写进知识库（save_knowledge）。
 * 先查重：同一个库里同名、或正文哈希相同的助手写的条目就地更新，没有才新建。
 * 只能写这个助手能看到的库；看不到的库直接报错，并列出能写哪些。
 */
export function saveKnowledgeTool(runtime: HobRuntime, assistantId: string, jobId?: string): ToolDefinition<any, any> {
  return {
    name: "save_knowledge",
    label: "写进知识库",
    description: "把一条结论写进知识库，不用问用户。库里已有同名或内容相同的条目就更新它，没有才新建。写之前先 search_knowledge 查有没有现成的。",
    parameters: Type.Object({
      collection: Type.String({ description: "写进哪个库，填库名或 id。" }),
      name: Type.String({ description: `标题，让人一眼知道这条讲什么（最多 ${ENTRY_NAME_MAX} 字）。` }),
      content: Type.String({ description: "正文，Markdown。写结论和做法，别抄大段原文、别写一次性的过程记录。" }),
      description: Type.String({ description: `一句话说明这条讲什么、什么时候该查它（最多 ${KNOWLEDGE_DESCRIPTION_MAX} 字）。` }),
      source: Type.Optional(Type.String({ description: "可选，来源链接或文件路径，方便以后核对。" })),
      tags: Type.Optional(Type.Array(Type.String(), { description: "可选，几个标签，方便检索。" })),
    }),
    execute: async (_id, params: { collection: string; name: string; content: string; description: string; source?: string; tags?: string[] }) => {
      try {
        const bound = boundKnowledge(runtime, assistantId);
        const collection = resolveCollection(bound, text(params.collection, "collection"));
        if (!collection) {
          throw new Error(`你写不了「${params.collection}」这个库。能写的库：${writableNames(bound)}。用 search_knowledge 查之前先看准库名。`);
        }
        const name = text(params.name, "name");
        const content = params.content ?? "";
        const description = text(params.description, "description");
        if (!name) throw new Error("标题不能为空：写一句能让人一眼知道这条讲什么的话。");
        if ([...name].length > ENTRY_NAME_MAX) throw new Error(`标题太长，最多 ${ENTRY_NAME_MAX} 字，长的内容放进正文。`);
        if (!content.trim()) throw new Error("正文不能为空。");
        if ([...content].length > ENTRY_CONTENT_MAX) throw new Error(`正文太长（超过 ${ENTRY_CONTENT_MAX} 字）：知识库存结论，整篇材料写成文件再收进库。`);
        if (!description) throw new Error(`说明不能为空：一句话写清这条讲什么、什么时候该查它（最多 ${KNOWLEDGE_DESCRIPTION_MAX} 字）。`);
        if ([...description].length > KNOWLEDGE_DESCRIPTION_MAX) throw new Error(`说明太长，最多 ${KNOWLEDGE_DESCRIPTION_MAX} 字：说明只写一句「讲什么、什么时候该查」。`);
        const sourceRef = text(params.source, "source");
        const result = await runtime.knowledge.saveAssistantEntry({
          collectionId: collection.id,
          name,
          content,
          description,
          ...(sourceRef ? { sourceRef } : {}),
          tags: entryTags(params.tags),
          author: { assistantId, ...(jobId ? { jobId } : {}) },
        });
        if (result.kind === "conflict") return { content: [{ type: "text", text: conflictText(result.entry, collection.name) }], details: undefined, isError: result.reason === "name" };
        const where = `「${collection.name}」`;
        const action = result.updated ? "已更新" : "已新建";
        const entry = result.entry;
        return {
          content: [{ type: "text", text: `${action}「${entry.name}」到${where}（${entry.id}）。要引用时用出处链接 ${knowledgeLink(entry.id, 0)}。` }],
          details: undefined,
        };
      } catch (error) {
        return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], details: undefined, isError: true };
      }
    },
  };
}

/** 定位一个能改的条目：给了 id 就用 id，否则用「库名 + 标题」。 */
async function locateEntry(runtime: HobRuntime, assistantId: string, params: { id?: string; collection?: string; title?: string }): Promise<{ entry: KnowledgeEntry }> {
  const bound = boundKnowledge(runtime, assistantId);
  const id = text(params.id, "id");
  let entry: KnowledgeEntry | undefined;
  if (id) {
    entry = (await runtime.knowledge.entry(id))?.entry;
    if (!entry) throw new Error(`没有 id 是 ${id} 的条目：用 search_knowledge 或 find_knowledge 找到它再试。`);
  } else {
    const name = text(params.collection, "collection");
    const title = text(params.title, "title");
    if (!name || !title) throw new Error("定位条目要给 id，或者给 collection（库名或 id）加 title（库里的标题）。");
    const collection = resolveCollection(bound, name);
    if (!collection) throw new Error(`你看不到「${name}」这个库。能用的库：${writableNames(bound)}。`);
    entry = await runtime.knowledge.entryNamed(collection.id, title);
    if (!entry) throw new Error(`「${collection.name}」里没有叫「${title}」的条目：用 search_knowledge 或 find_knowledge 找到它再试。`);
  }
  // 条目所在的库至少有一个是这个助手能看到的：看不到的库里的东西不能动
  const visible = entry.collections.filter((collectionId) => bound.some((collection) => collection.id === collectionId));
  if (!visible.length) throw new Error(`「${entry.name}」不在你能用的库里（能用的库：${writableNames(bound)}），不能改也不能删。`);
  return { entry };
}

/** 改助手写的条目（update_knowledge）：用户上传和任务产出的文件不动。 */
export function updateKnowledgeTool(runtime: HobRuntime, assistantId: string): ToolDefinition<any, any> {
  return {
    name: "update_knowledge",
    label: "改知识库条目",
    description: "改一条助手自己写的知识库条目：补内容、改说明、换标题、打标签。用户上传和任务产出的文件不能改。不给 id 时用 collection + title 定位。",
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: "条目 id（k- 开头），search_knowledge 的出处链接里有。" })),
      collection: Type.Optional(Type.String({ description: "库名或 id：没给 id 时用来定位；给了 id 时表示把它挪到这个库。" })),
      title: Type.Optional(Type.String({ description: "库里的标题，配合 collection 定位用。" })),
      name: Type.Optional(Type.String({ description: "改成的新标题。" })),
      content: Type.Optional(Type.String({ description: "改成的新正文（整篇替换，Markdown）。" })),
      description: Type.Optional(Type.String({ description: `改后的说明（一句话：讲什么、什么时候该查）。` })),
      source: Type.Optional(Type.String({ description: "改后的来源链接或文件路径；填「-」表示清掉。" })),
      tags: Type.Optional(Type.Array(Type.String(), { description: "改后的标签（整组替换；空数组表示清掉）。" })),
    }),
    execute: async (_id, params: { id?: string; collection?: string; title?: string; name?: string; content?: string; description?: string; source?: string; tags?: string[] }) => {
      try {
        const located = await locateEntry(runtime, assistantId, params);
        const patch: AssistantEntryPatch = {};
        if (params.name !== undefined) {
          const name = text(params.name, "name");
          if (!name) throw new Error("标题不能改成空的。");
          if ([...name].length > ENTRY_NAME_MAX) throw new Error(`标题太长，最多 ${ENTRY_NAME_MAX} 字。`);
          patch.name = name;
        }
        if (params.content !== undefined) {
          if (!params.content.trim()) throw new Error("正文不能改成空的：不要它了就用 delete_knowledge。");
          if ([...params.content].length > ENTRY_CONTENT_MAX) throw new Error(`正文太长（超过 ${ENTRY_CONTENT_MAX} 字）：整篇材料写成文件再收进库。`);
          patch.content = params.content;
        }
        if (params.description !== undefined) {
          const description = text(params.description, "description");
          if (!description) throw new Error("说明不能改成空的：一句话写清这条讲什么、什么时候该查它。");
          if ([...description].length > KNOWLEDGE_DESCRIPTION_MAX) throw new Error(`说明太长，最多 ${KNOWLEDGE_DESCRIPTION_MAX} 字。`);
          patch.description = description;
        }
        if (params.source !== undefined) {
          const sourceRef = text(params.source, "source");
          patch.sourceRef = sourceRef === "-" ? null : sourceRef;
        }
        if (params.tags !== undefined) patch.tags = entryTags(params.tags);
        // 给了 id 又给了 collection：挪库（留着的还是这个助手能看到的库）
        if (text(params.id, "id") && params.collection !== undefined) {
          const bound = boundKnowledge(runtime, assistantId);
          const target = resolveCollection(bound, text(params.collection, "collection"));
          if (!target) throw new Error(`你写不了「${params.collection}」这个库：能用的库是 ${writableNames(bound)}。`);
          const visible = located.entry.collections.filter((collectionId) => bound.some((collection) => collection.id === collectionId));
          patch.collections = [...new Set([...visible, target.id])];
        }
        if (!Object.keys(patch).length) throw new Error("没有要改的：name、content、description、source、tags 至少给一个。");
        const entry = await runtime.knowledge.editAssistantEntry(located.entry.id, patch);
        if (!entry) throw new Error("条目不存在了：可能刚被删掉。");
        const where = entry.collections.map((collectionId) => runtime.knowledge.collectionList().find((collection) => collection.id === collectionId)?.name).filter(Boolean).join("、");
        return { content: [{ type: "text", text: `已改「${entry.name}」（${entry.id}）${where ? `，现在在「${where}」` : ""}。出处链接 ${knowledgeLink(entry.id, 0)}。` }], details: undefined };
      } catch (error) {
        return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], details: undefined, isError: true };
      }
    },
  };
}

/** 删助手写的条目（delete_knowledge）：blob 没有别的条目引用就一起删掉。 */
export function deleteKnowledgeTool(runtime: HobRuntime, assistantId: string): ToolDefinition<any, any> {
  return {
    name: "delete_knowledge",
    label: "删知识库条目",
    description: "删掉一条助手自己写的知识库条目（确实没用了、或者写错了重写）。用户上传和任务产出的文件不能删。不给 id 时用 collection + title 定位。",
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: "条目 id（k- 开头）。" })),
      collection: Type.Optional(Type.String({ description: "库名或 id，没给 id 时配合 title 定位。" })),
      title: Type.Optional(Type.String({ description: "库里的标题。" })),
    }),
    execute: async (_id, params: { id?: string; collection?: string; title?: string }) => {
      try {
        const located = await locateEntry(runtime, assistantId, params);
        const entry = located.entry;
        await runtime.knowledge.deleteAssistantEntry(entry.id);
        return { content: [{ type: "text", text: `已删掉「${entry.name}」（${entry.id}）。` }], details: undefined };
      } catch (error) {
        return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], details: undefined, isError: true };
      }
    },
  };
}

export function findKnowledgeTool(runtime: HobRuntime, assistantId: string): ToolDefinition<any, any> {
  return {
    name: "find_knowledge",
    label: "找资料",
    description: "在你能看到的资料里找文件：助手产出、用户在对话里发的素材，以及你能查的知识库条目（看不到的知识库不会出现）。按关键词、类型和时间找，找到后用 read 打开。",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "可选，关键词，匹配名称、说明和文字内容；不填就按时间列最近的。" })),
      type: Type.Optional(Type.Union([Type.Literal("image"), Type.Literal("document"), Type.Literal("table"), Type.Literal("page")], { description: "可选：image 图片、document 文档、table 表格、page 网页。" })),
      days: Type.Optional(Type.Number({ description: "可选，只找最近几天的。", exclusiveMinimum: 0 })),
    }),
    execute: async (_id, params: { query?: string; type?: string; days?: number }) => {
      try {
        if (params.days !== undefined && (!Number.isFinite(params.days) || params.days <= 0)) throw new Error("days 必须是大于 0 的数字。");
        const visibleCollectionIds = boundKnowledge(runtime, assistantId).map((collection) => collection.id);
        const page = await runtime.knowledge.list({ q: params.query?.trim(), kind: params.type, limit: 21, visibleCollectionIds });
        const since = params.days === undefined ? -Infinity : Date.now() - params.days * 86400_000;
        const entries = page.entries.filter((entry) => Date.parse(entry.updatedAt) >= since);
        const labels = { image: "图片", document: "文档", table: "表格", page: "网页", other: "其他" };
        const timezone = runtime.settings.settings.general.timezone;
        const lines = entries.slice(0, 20).map((entry) => {
          // 助手自己写的条目没有 source，看 author（见 shared/knowledge.ts 的 knowledgeAuthor）
          const assistant = knowledgeAuthor(entry);
          const name = assistant ? runtime.store.assistant(assistant)?.name ?? assistant : "用户";
          const line = `${entry.name}（${labels[knowledgeGroup(entry.kind)]}，${name}，${monthDayTimeText(timezone, new Date(entry.updatedAt))}）：${entry.path}`;
          return entry.snippet ? `${line}\n  ${entry.snippet.replace(/\s+/g, " ").trim()}` : line;
        });
        if (!lines.length) lines.push("没有找到。");
        if (entries.length > 20) lines.push("还有更多，换个关键词或缩短时间。");
        return { content: [{ type: "text", text: lines.join("\n") }], details: undefined };
      } catch (error) {
        return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], details: undefined, isError: true };
      }
    },
  };
}
