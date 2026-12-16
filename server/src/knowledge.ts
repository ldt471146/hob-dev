import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { renameSyncWithRetry } from "./fs-retry.ts";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileKind, isTextKind } from "../../shared/files.ts";
import { knowledgeGroup, normalizeCollection, type KnowledgeCollection, type KnowledgeCollectionPatch, type KnowledgeDomain, type KnowledgeEntry, type KnowledgeEntryView, type KnowledgeGroup, type KnowledgeOrigin, type KnowledgePage, type KnowledgeScope } from "../../shared/knowledge.ts";
import type { Assistant, EmbeddingSettings, FileKind } from "../../shared/types.ts";
import { embed, embeddingKey, embeddingModel } from "./embedding.ts";
import { extractChunks, UnsupportedIndex, type IndexedChunk } from "./knowledge-index.ts";
import type { Bus } from "./bus.ts";
import { looksText, isInPagesDir } from "./files.ts";
import { newId } from "./ids.ts";
import type { StatsStore } from "./stats.ts";
import type { Store } from "./store.ts";

/** 真实路径；解析不了就用原路径（只用来比对是不是同一个文件）。 */
function realpath(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

/** 从数据目录内的相对路径推任务 id：老布局 jobs/<jid>/…，新布局 assistants/<aid>/jobs/<jid>/… */
function jobIdFromPath(rel: string): string | undefined {
  return /^(?:assistants[/\\][^/\\]+[/\\])?jobs[/\\]([^/\\]+)[/\\]/.exec(rel)?.[1];
}

type Entry = KnowledgeEntry & { sourceKey?: string };
/** 对外返回条目时复制一层：entries.json 现在在进程内缓存，不能把缓存对象直接交给调用方改。 */
function cloneEntry(entry: Entry): Entry {
  return {
    ...entry,
    collections: [...entry.collections],
    ...(entry.index ? { index: { ...entry.index } } : {}),
    ...(entry.versions ? { versions: entry.versions.map((version) => ({ ...version })) } : {}),
    ...(entry.tags ? { tags: [...entry.tags] } : {}),
    ...(entry.source ? { source: { ...entry.source } } : {}),
    ...(entry.author ? { author: { ...entry.author } } : {}),
  };
}
export interface KnowledgePackCandidate {
  entry: KnowledgeEntry;
  collection: { id: string; name: string; description?: string; domain?: string };
  content: Uint8Array;
}
type CollectInput = { origin: "output" | "chat"; path: string; name?: string; description?: string; assistantId: string; itemId?: string; jobId?: string; topicId?: string };
/** 助手写一条（save_knowledge）：正文、标题、说明是必填，来源和标签可选。 */
export type AssistantEntryInput = { collectionId: string; name: string; content: string; description: string; sourceRef?: string; tags?: string[]; author: { assistantId: string; jobId?: string } };
/** 改助手写的条目：没给的字段不动；sourceRef / tags 给空值表示清掉。 */
export type AssistantEntryPatch = { name?: string; content?: string; description?: string; sourceRef?: string | null; tags?: string[]; collections?: string[] };
/**
 * 写的结果：saved=新建或更新了；conflict=库里已有同名（name）或同内容（content）的条目，但那条不是助手写的，不能动它。
 */
export type AssistantEntryResult = { kind: "saved"; entry: Entry; updated: boolean } | { kind: "conflict"; entry: Entry; reason: "name" | "content" };
type Query = {
  origin?: string;
  collection?: string;
  kind?: string;
  assistantId?: string;
  groupId?: string;
  topicId?: string;
  exact?: boolean;
  q?: string;
  before?: string;
  limit?: number;
  /** 只保留未归库条目和这些库里的条目（助手可查范围过滤用）；不传时不按库过滤。 */
  visibleCollectionIds?: string[];
};
type Collection = Omit<KnowledgeCollection, "count">;
type CreateCollectionInput = { name: string; description?: string; domain?: KnowledgeDomain; scope?: KnowledgeScope; groups?: string[]; assistants?: string[] };
type IndexFile = { model: string; dims: number; name?: string; chunks: IndexedChunk[] };
type CachedIndex = { mtimeMs: number; size: number; index: IndexFile; tokens: string[][]; vecMtimeMs?: number; vecSize?: number; vectors?: Float32Array; norms?: Float32Array };
type CachedQueryVector = { vector: Float32Array; norm: number };
type SearchResult = { entry: KnowledgeEntry; chunk: IndexedChunk; score: number };
// 评测（knowledge-eval.mjs）：0.55 保留 19/20 相关问题，无关误附 0/8。
// 只有关键词时不自动附：同一组题，覆盖率门槛 0.3 只附对 8/20，附错 7 次，噪音比收益大，交给模型自己调工具。
const VECTOR_GATE = 0.55;
function terms(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9]+|[\u3400-\u9fff]+/g) ?? [];
  return words.flatMap((word) => /^[\u3400-\u9fff]+$/.test(word) && word.length > 1 ? Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2)) : [word]);
}
/** 已排序 token 数组里某个词出现几次：二分定位 + 顺序数重复项。 */
function countToken(sorted: string[], token: string): number {
  let lo = 0; let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < token) lo = mid + 1;
    else hi = mid;
  }
  let count = 0;
  while (lo < sorted.length && sorted[lo] === token) { count += 1; lo += 1; }
  return count;
}

/** .hobpack 知识库导入的结果：条数 + 包内 id → 本地 id（安装账本要记）。 */
export interface HobpackKnowledgeImport {
  imported: number;
  entryIds: Record<string, string>;
  collectionIds: Record<string, string>;
  createdCollections: string[];
}

export class KnowledgeStore {
  private root: string;
  private pending: Promise<unknown> = Promise.resolve();
  private indexing: Promise<unknown> = Promise.resolve();
  private generations = new Map<string, number>();
  private eventTimer?: ReturnType<typeof setTimeout>;
  // 进程内缓存：entries.json 解析结果、索引 JSON、分词、向量、查询向量。
  // 失效靠读前 stat(mtimeMs,size) 兜底 + 写路径主动删除；多进程同时写同一数据目录不是当前部署形态，不支持。
  private entriesCache?: { mtimeMs: number; size: number; entries: Entry[] };
  private indexCache = new Map<string, CachedIndex>();
  private queryVectors = new Map<string, CachedQueryVector>();
  // 索引状态变化合并写：1 秒 debounce，whenIndexed() 时补刷。崩溃/停止最多丢约 1 秒的索引状态；
  // 正文、条目增删、所属库等关键元数据仍各自立即 write()；索引状态丢了启动 refreshIndexes 会按索引文件/模型/queued 重建。
  private entriesDirty = false;
  private entriesFlushTimer?: ReturnType<typeof setTimeout>;
  constructor(private home: string, private bus: Bus, private store: Store, private maxBytes = 100 * 1024 * 1024, private embedding: () => EmbeddingSettings = () => ({ source: "off" }), private stats?: StatsStore) {
    this.root = join(home, "knowledge");
    // 先把老库迁到新模型（scope=global、domain=material），再做索引检查：迁移只写一次，重复启动不会重跑
    this.migrate();
    // 统计文件里可能留着早就删掉的条目：按现有条目收一遍，别让死 id 越积越多
    try { this.stats?.pruneKnowledge(this.entries().map((entry) => entry.id)); }
    catch (error) { console.error("收敛知识库统计失败：", error); }
    queueMicrotask(() => { void this.refreshIndexes().catch((error) => console.error("知识库启动索引检查失败：", error)); });
  }
  private enqueue<T>(fn: () => T | Promise<T>): Promise<T> {
    const next = this.pending.then(fn);
    this.pending = next.catch(() => {});
    return next;
  }
  whenIdle(): Promise<unknown> {
    return this.pending;
  }
  private read<T>(name: string): T[] {
    const path = join(this.root, name);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as T[] : [];
  }
  private write(name: string, data: unknown): void {
    const path = join(this.root, name);
    mkdirSync(this.root, { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    renameSyncWithRetry(tmp, path);
    if (name === "entries.json") {
      // 这次写入已包含内存里的最新状态：同步更新缓存，清掉待刷标记
      if (this.entriesFlushTimer) { clearTimeout(this.entriesFlushTimer); this.entriesFlushTimer = undefined; }
      this.entriesDirty = false;
      try {
        const stat = statSync(path);
        this.entriesCache = { mtimeMs: stat.mtimeMs, size: stat.size, entries: data as Entry[] };
      } catch { this.entriesCache = undefined; }
    }
  }
  private writeEntriesDeferred(): void {
    this.entriesDirty = true;
    if (this.entriesFlushTimer) return;
    this.entriesFlushTimer = setTimeout(() => {
      this.entriesFlushTimer = undefined;
      try { this.flushEntries(); }
      catch (error) { console.error("知识库索引状态落盘失败：", error); this.entriesDirty = true; }
    }, 1000);
    this.entriesFlushTimer.unref?.();
  }
  private flushEntries(): void {
    if (this.entriesFlushTimer) { clearTimeout(this.entriesFlushTimer); this.entriesFlushTimer = undefined; }
    if (!this.entriesDirty) return;
    this.entriesDirty = false;
    this.write("entries.json", this.entries());
  }
  private changed(): void {
    this.bus.emit({ type: "knowledge" });
  }
  private indexChanged(): void {
    if (this.eventTimer) return;
    this.eventTimer = setTimeout(() => { this.eventTimer = undefined; this.changed(); }, 1000);
    this.eventTimer.unref();
  }
  private indexPath(hash: string, ext: "json" | "vec"): string { return join(this.root, "index", `${hash}.${ext}`); }
  private model(): string { return embeddingModel(this.embedding()); }
  private loadIndex(hash: string): CachedIndex | undefined {
    const jsonPath = this.indexPath(hash, "json");
    let stat;
    try { stat = statSync(jsonPath); } catch { this.indexCache.delete(hash); return undefined; }
    let cached = this.indexCache.get(hash);
    if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
      const index = JSON.parse(readFileSync(jsonPath, "utf8")) as IndexFile;
      // 分词跟索引一起只算一次并排序（改名前按存储时的 heading 算，搜索时若条目改过名再单独重算）
      const tokens = index.chunks.map((chunk) => terms(`${chunk.heading} ${chunk.text}`).sort());
      cached = { mtimeMs: stat.mtimeMs, size: stat.size, index, tokens };
      this.indexCache.set(hash, cached);
    }
    const vecPath = this.indexPath(hash, "vec");
    let vstat;
    try { vstat = statSync(vecPath); } catch {
      cached.vectors = undefined;
      cached.norms = undefined;
      cached.vecMtimeMs = undefined;
      cached.vecSize = undefined;
      return cached;
    }
    if (cached.vectors && cached.vecMtimeMs === vstat.mtimeMs && cached.vecSize === vstat.size) return cached;
    cached.vecMtimeMs = vstat.mtimeMs;
    cached.vecSize = vstat.size;
    try {
      const data = readFileSync(vecPath);
      cached.vectors = cached.index.dims && data.length === cached.index.chunks.length * cached.index.dims * 4
        ? new Float32Array(data.buffer, data.byteOffset, data.length / 4)
        : undefined;
      if (cached.vectors) {
        // 每段向量的模长也缓存，查询时只算点积
        const dims = cached.index.dims;
        const norms = new Float32Array(cached.index.chunks.length);
        for (let i = 0; i < norms.length; i += 1) {
          let square = 0;
          for (let j = i * dims; j < (i + 1) * dims; j += 1) square += cached.vectors[j]! ** 2;
          norms[i] = Math.sqrt(square);
        }
        cached.norms = norms;
      } else cached.norms = undefined;
    } catch { cached.vectors = undefined; cached.norms = undefined; }
    return cached;
  }
  private readIndex(hash: string): IndexFile | undefined {
    return this.loadIndex(hash)?.index;
  }
  private removeUnusedIndex(hash: string, entries = this.entries()): void {
    if (entries.some((e) => e.hash === hash && e.collections.length)) return;
    rmSync(this.indexPath(hash, "json"), { force: true });
    rmSync(this.indexPath(hash, "vec"), { force: true });
    this.indexCache.delete(hash);
  }
  private schedule(entry: Entry): void {
    const generation = (this.generations.get(entry.id) ?? 0) + 1;
    this.generations.set(entry.id, generation);
    this.indexing = this.indexing.then(() => this.buildIndex(entry.id, entry.hash, generation)).catch((error) => console.warn("知识库索引失败：", error));
  }
  async whenIndexed(): Promise<void> { await this.whenIdle(); await this.indexing; await this.whenIdle(); this.flushEntries(); }
  async refreshIndexes(force = false): Promise<void> {
    await this.enqueue(() => {
      const entries = this.entries();
      let changed = false;
      for (const entry of entries) {
        if (!entry.collections.length) continue;
        let existing: IndexFile | undefined;
        try { existing = this.readIndex(entry.hash); } catch { /* 损坏的索引重新生成 */ }
        const incomplete = !existing || existing.model !== this.model() || (existing.dims > 0 && !existsSync(this.indexPath(entry.hash, "vec")));
        if (force || (incomplete && entry.index?.state !== "unsupported" && entry.index?.state !== "failed") || entry.index?.state === "queued" || entry.index?.state === "indexing") {
          entry.index = { state: "queued" };
          changed = true;
          // 强制重建 / 模型切换 / 上次没建完：淘汰同 hash 的内存索引，别让重建期间或失败后读到旧内容
          this.indexCache.delete(entry.hash);
          this.schedule(entry);
        } else if (!entry.index && existing) { entry.index = { state: "ready", chunks: existing.chunks.length }; changed = true; }
      }
      if (changed) {
        this.write("entries.json", entries);
        this.indexChanged();
      }
    });
  }
  private async buildIndex(id: string, hash: string, generation: number): Promise<void> {
    let entry: Entry | undefined;
    await this.enqueue(() => {
      const all = this.entries();
      entry = all.find((e) => e.id === id && e.hash === hash && e.collections.length > 0);
      if (!entry || this.generations.get(id) !== generation) { entry = undefined; return; }
      entry.index = { state: "indexing" };
      this.writeEntriesDeferred();
      this.indexChanged();
    });
    if (!entry) return;
    const config = this.embedding();
    const model = this.model();
    const indexedName = entry.name;
    try {
      const chunks = await extractChunks(entry);
      if (!chunks.length) throw new UnsupportedIndex("文件没有可索引的文字");
      const vectors = config.source === "openai" && chunks.length ? await embed(config, embeddingKey(this.home), chunks.map((c) => `${c.heading}\n${c.text}`)) : [];
      await this.enqueue(() => {
        const all = this.entries();
        const current = all.find((e) => e.id === id && e.hash === hash && e.collections.length);
        if (!current || this.generations.get(id) !== generation || model !== this.model()) return;
        const dir = join(this.root, "index");
        mkdirSync(dir, { recursive: true });
        const dims = vectors[0]?.length ?? 0;
        const vector = new Float32Array(vectors.flat());
        if (dims) writeFileSync(this.indexPath(hash, "vec"), Buffer.from(vector.buffer), { mode: 0o600 });
        else rmSync(this.indexPath(hash, "vec"), { force: true });
        const file = this.indexPath(hash, "json");
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify({ model, dims, name: indexedName, chunks } satisfies IndexFile), { mode: 0o600 });
        renameSyncWithRetry(tmp, file);
        this.indexCache.delete(hash);
        current.index = { state: "ready", chunks: chunks.length };
        this.writeEntriesDeferred();
        this.indexChanged();
      });
    } catch (error) {
      await this.enqueue(() => {
        const all = this.entries();
        const current = all.find((e) => e.id === id && e.hash === hash && e.collections.length);
        if (!current || this.generations.get(id) !== generation) return;
        this.indexCache.delete(hash);
        current.index = { state: error instanceof UnsupportedIndex ? "unsupported" : "failed", error: error instanceof Error ? error.message : String(error) };
        this.writeEntriesDeferred();
        this.indexChanged();
      });
    }
  }
  private entries(): Entry[] {
    const path = join(this.root, "entries.json");
    let stat;
    try { stat = statSync(path); } catch { this.entriesCache = undefined; return []; }
    if (this.entriesCache && this.entriesCache.mtimeMs === stat.mtimeMs && this.entriesCache.size === stat.size) return this.entriesCache.entries;
    const entries = JSON.parse(readFileSync(path, "utf8")) as Entry[];
    this.entriesCache = { mtimeMs: stat.mtimeMs, size: stat.size, entries };
    return entries;
  }
  private collections(): Collection[] {
    // 读的时候也归一：手写 / 老版本写进去的库缺 scope、domain 时按默认值当，不报错
    return this.read<Collection>("collections.json").map((item) => normalizeCollection(item as unknown as Record<string, unknown>).value as Collection);
  }
  /**
   * 迁移到「分类 + 默认全开」模型：
   * 1. 库没有 domain / scope 的：domain=material、scope=global；
   * 2. 助手旧的 knowledge（勾选的库）→ knowledgeExclude（其余库都排除），保留原来的可见范围。
   * 幂等：已经迁过的一律 changed=false，不写文件。
   */
  migrate(): void {
    try {
      const raw = this.read<Record<string, unknown>>("collections.json");
      let changed = false;
      const list = raw.map((item) => {
        const normalized = normalizeCollection(item);
        if (normalized.changed) changed = true;
        return normalized.value;
      });
      if (changed) {
        this.write("collections.json", list);
        console.log(`知识库迁移：${list.length} 个库补上 domain / scope`);
      }
      const ids = new Set(list.map((item) => String(item.id)));
      for (const assistant of this.store.assistants()) {
        if (assistant.knowledge === undefined) continue;
        const bound = new Set(assistant.knowledge);
        // 原来勾了库：其余的都排除；一个没勾：就是「全不查」，也都排除
        const exclude = new Set([...(assistant.knowledgeExclude ?? []), ...[...ids].filter((id) => !bound.has(id))]);
        const next = { ...assistant, knowledgeExclude: [...exclude] } as typeof assistant & { knowledge?: string[] };
        delete next.knowledge;
        this.store.saveAssistant(next);
        console.log(`知识库迁移：助手 ${assistant.id} 的 knowledge → knowledgeExclude（${exclude.size} 个排除）`);
      }
    } catch (error) {
      console.error("知识库迁移失败（按未迁移继续跑）：", error);
    }
  }
  /** 所有库（带条目数）。同步读，给提示词、工具和助手资料用，不等索引。 */
  private collectionListOf(all: Entry[]): KnowledgeCollection[] {
    return this.collections().map((collection) => {
      const entries = all.filter((entry) => entry.collections.includes(collection.id));
      return {
        ...collection,
        count: entries.length,
        indexed: entries.filter((entry) => entry.index?.state === "ready").length,
        failed: entries.filter((entry) => entry.index?.state === "failed").length,
        unsupported: entries.filter((entry) => entry.index?.state === "unsupported").length,
      };
    });
  }
  collectionList(): KnowledgeCollection[] {
    return this.collectionListOf(this.entries());
  }
  private timestamp(entries: Entry[]): string {
    return new Date(Math.max(Date.now(), ...entries.map((entry) => Date.parse(entry.updatedAt) + 1))).toISOString();
  }
  private collectFile(input: { origin: KnowledgeOrigin; path: string; name?: string; description?: string; assistantId?: string; itemId?: string; jobId?: string; topicId?: string }, collectionId?: string): Entry | undefined {
    let stat;
    try {
      stat = statSync(input.path);
    } catch (error) {
      console.warn("知识库跳过文件：", input.path, error);
      return;
    }
    if (!stat.isFile() || stat.size > this.maxBytes) {
      console.warn("知识库跳过目录或过大文件：", input.path);
      return;
    }
    // ponytail: 文件上限 100 MB，目前同步读写；需要处理更大文件时改为流式哈希和复制。
    const data = readFileSync(input.path);
    if (data.length > this.maxBytes) {
      console.warn("知识库跳过过大文件：", input.path);
      return;
    }
    const hash = createHash("sha256").update(data).digest("hex");
    const entries = this.entries();
    const duplicate = entries.find((entry) => entry.hash === hash);
    if (duplicate) {
      if (collectionId && !duplicate.collections.includes(collectionId)) {
        duplicate.collections.push(collectionId);
        if (duplicate.collections.length === 1) { duplicate.index = { state: "queued" }; this.schedule(duplicate); }
        this.write("entries.json", entries);
        this.changed();
      }
      return cloneEntry(duplicate);
    }
    const sourceKey = input.origin === "upload" ? undefined : resolve(input.path);
    const previous = sourceKey ? entries.find((entry) => entry.sourceKey === sourceKey) : undefined;
    const originalName = basename(input.path);
    const name = input.name || (input.origin === "chat" ? originalName.replace(/^u-[^-]+-/, "") : originalName);
    const kind = fileKind(originalName) ?? (looksText(data) ? "text" : "other");
    const inPages = isInPagesDir(relative(this.home, resolve(input.path)));
    const ext = extname(originalName).toLowerCase().replace(/[^.a-z0-9]/g, "");
    const path = join(this.root, inPages ? "pages" : "blobs", `${hash}${inPages ? ".html" : ext}`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { mode: 0o600 });
    if (isTextKind(kind)) {
      mkdirSync(join(this.root, "text"), { recursive: true });
      const content = data.toString("utf8");
      const text = kind === "html"
        ? content.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ").replace(/<[^>]*>/g, " ")
        : content;
      writeFileSync(join(this.root, "text", `${hash}.txt`), Buffer.from(text).subarray(0, 64 * 1024), { mode: 0o600 });
    }
    const rel = relative(this.home, resolve(input.path));
    const jobId = input.jobId || jobIdFromPath(rel);
    const topicId = input.topicId || (jobId ? this.store.job(jobId)?.topicId : undefined);
    const description = input.description || (jobId ? this.store.job(jobId)?.title : undefined);
    const now = this.timestamp(entries);
    if (previous) {
      previous.versions = this.pushVersion(previous.versions, { hash: previous.hash, path: previous.path, size: previous.size, at: previous.updatedAt, kind: previous.kind });
      const oldHash = previous.hash;
      Object.assign(previous, { path, hash, size: data.length, kind, updatedAt: now });
      if (previous.collections.length) { previous.index = { state: "queued" }; this.schedule(previous); }
      this.removeUnusedIndex(oldHash, entries);
      if (description) previous.description = description;
      if (topicId && previous.source) previous.source = { ...previous.source, topicId };
      this.write("entries.json", entries);
      this.changed();
      return cloneEntry(previous);
    }
    const entry: Entry = {
      id: newId("k-"),
      origin: input.origin,
      name,
      ...(description ? { description } : {}),
      kind,
      path,
      hash,
      size: data.length,
      createdAt: now,
      updatedAt: now,
      collections: collectionId ? [collectionId] : [],
      ...(sourceKey ? { sourceKey } : {}),
      ...(input.assistantId ? { source: { assistantId: input.assistantId, ...(input.itemId ? { itemId: input.itemId } : {}), ...(jobId ? { jobId } : {}), ...(topicId ? { topicId } : {}) } } : {}),
    };
    entries.push(entry);
    if (entry.collections.length) { entry.index = { state: "queued" }; this.schedule(entry); }
    this.write("entries.json", entries);
    this.changed();
    return cloneEntry(entry);
  }
  collect(input: CollectInput): Promise<Entry | undefined> {
    return this.enqueue(() => this.collectFile(input));
  }
  upload(file: { path: string; name: string }, collectionId: string): Promise<Entry | undefined> {
    return this.enqueue(() => {
      if (!this.collections().some((c) => c.id === collectionId)) throw new Error("知识库不存在");
      return this.collectFile({ origin: "upload", ...file }, collectionId);
    });
  }
  async list(query: Query = {}): Promise<KnowledgePage> {
    await this.whenIdle();
    const all = this.entries();
    const collections = this.collectionListOf(all);
    const q = query.q?.toLocaleLowerCase();
    const limit = Math.max(1, Math.min(200, query.limit || 50));
    const visibleCollections = query.visibleCollectionIds ? new Set(query.visibleCollectionIds) : undefined;
    const candidates = all.filter((e) => (!visibleCollections || e.collections.length === 0 || e.collections.some((id) => visibleCollections.has(id))) && (!query.origin || e.origin === query.origin) && (!query.groupId || (e.origin === "output" && (query.groupId === "none" ? !e.source?.jobId || !this.store.job(e.source.jobId)?.groupId : !!e.source?.jobId && !!this.store.job(e.source.jobId) && this.store.groupMatches(query.groupId, this.store.job(e.source.jobId)?.groupId, query.exact)))) && (!query.topicId || (e.origin === "output" && (e.source?.topicId === query.topicId || (!!e.source?.jobId && this.store.job(e.source.jobId)?.topicId === query.topicId)))) && (!query.collection || e.collections.includes(query.collection)) && (!query.kind || knowledgeGroup(e.kind) === query.kind as KnowledgeGroup) && (!query.assistantId || e.source?.assistantId === query.assistantId) && (!query.before || e.updatedAt < query.before)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    // ponytail: 几千条以内线性扫描，凑够一页（多一条判断 hasMore）就停；后续向量检索时改为索引。
    const entries: (KnowledgeEntry & { snippet?: string })[] = [];
    for (const e of candidates) {
      if (entries.length > limit) break;
      if (!q) { entries.push(cloneEntry(e)); continue; }
      const textPath = join(this.root, "text", `${e.hash}.txt`);
      const body = existsSync(textPath) ? readFileSync(textPath, "utf8") : "";
      const index = body.toLocaleLowerCase().indexOf(q);
      if (index < 0 && !e.name.toLocaleLowerCase().includes(q) && !e.description?.toLocaleLowerCase().includes(q)) continue;
      entries.push({ ...cloneEntry(e), ...(index >= 0 ? { snippet: body.slice(Math.max(0, index - 40), index + q.length + 40) } : {}) });
    }
    return { entries: entries.slice(0, limit), hasMore: entries.length > limit, collections };
  }
  async entry(id: string, chunk?: number): Promise<KnowledgeEntryView | undefined> {
    await this.whenIdle();
    const entry = this.entries().find((e) => e.id === id);
    if (!entry) return;
    const index = entry.index?.state === "ready" ? this.readIndex(entry.hash) : undefined;
    const selected = chunk === undefined ? undefined : index?.chunks.find((c) => c.index === chunk);
    const displayed = selected && index?.name && selected.heading.startsWith(index.name) ? { ...selected, heading: entry.name + selected.heading.slice(index.name.length) } : selected;
    return { entry: cloneEntry(entry), ...(displayed ? { chunk: displayed } : {}) };
  }

  /**
   * read 工具的知识库路径校验：
   * - knowledge/blobs|pages：按条目路径映射（含历史版本），至少一条可见条目引用才放行；
   * - knowledge/text/<hash>.txt、knowledge/index/<hash>.*：按 hash 映射到条目（含 versions[].hash），仅条目可见时放行；
   * - knowledge/ 下的其它内部 / 元数据文件（entries.json、collections.json 等）：一律拒绝；
   * - 不在知识库目录下的路径返回 undefined，交给普通文件规则。
   * collectionIds 延迟到确实命中知识库目录时才取。
   */
  knowledgePathAccess(path: string, collectionIds: () => string[]): "allow" | "hidden" | "internal" | undefined {
    const targets = [resolve(path), realpath(path)];
    const roots = [resolve(this.root), realpath(this.root)];
    let rel: string | undefined;
    for (const root of roots) {
      for (const target of targets) {
        const candidate = relative(root, target);
        if (!candidate || candidate === ".." || candidate.startsWith(`..${sep}`) || isAbsolute(candidate)) continue;
        rel = candidate;
        break;
      }
      if (rel !== undefined) break;
    }
    if (rel === undefined) return undefined;
    const parts = rel.split(sep);
    const top = parts[0] ?? "";
    const visible = (matches: Entry[]): boolean => {
      const allowed = new Set(collectionIds());
      return matches.some((entry) => entry.collections.length === 0 || entry.collections.some((id) => allowed.has(id)));
    };
    if (top === "blobs" || top === "pages") {
      const matches = this.entries().filter((entry) => [entry.path, ...(entry.versions ?? []).map((version) => version.path)].some((candidate) => targets.includes(resolve(candidate)) || targets.includes(realpath(candidate))));
      return visible(matches) ? "allow" : "hidden";
    }
    if (top === "text" && parts.length === 2) {
      const match = /^([0-9a-f]{64})\.txt$/i.exec(parts[1]!);
      if (!match) return "internal";
      const hash = match[1]!.toLowerCase();
      const matches = this.entries().filter((entry) => entry.hash === hash || (entry.versions ?? []).some((version) => version.hash === hash));
      return visible(matches) ? "allow" : "hidden";
    }
    if (top === "index" && parts.length === 2) {
      const match = /^([0-9a-f]{64})\.[A-Za-z0-9]+$/.exec(parts[1]!);
      if (!match) return "internal";
      const hash = match[1]!.toLowerCase();
      const matches = this.entries().filter((entry) => entry.hash === hash || (entry.versions ?? []).some((version) => version.hash === hash));
      return visible(matches) ? "allow" : "hidden";
    }
    return "internal";
  }

  /** 恢复一条历史版本：内容按哈希寻址，恢复不会复制 blob，只会重写对应文本缓存。 */
  restoreEntry(id: string, hash: string): Promise<Entry | undefined> {
    return this.enqueue(() => {
      const entries = this.entries();
      const entry = entries.find((item) => item.id === id);
      if (!entry) return;
      if (entry.hash === hash) return cloneEntry(entry);
      const version = entry.versions?.find((item) => item.hash === hash);
      if (!version) throw new Error("历史版本不存在");
      const root = resolve(this.root);
      const target = resolve(version.path);
      if (target !== root && !target.startsWith(`${root}${sep}`)) throw new Error("历史版本正文路径无效");
      if (!existsSync(target)) throw new Error("历史版本正文不存在");
      const content = readFileSync(target);
      const actualHash = createHash("sha256").update(content).digest("hex");
      if (actualHash !== version.hash) throw new Error("历史版本正文校验失败");
      const kind = version.kind ?? fileKind(version.path) ?? (looksText(content) ? "text" : "other");
      const now = this.timestamp(entries);
      const oldHash = entry.hash;
      entry.versions = this.pushVersion((entry.versions ?? []).filter((item) => item.hash !== hash && item.hash !== oldHash), { hash: oldHash, path: entry.path, size: entry.size, at: entry.updatedAt, kind: entry.kind });
      entry.path = version.path;
      entry.hash = version.hash;
      entry.size = content.length;
      entry.kind = kind;
      entry.updatedAt = now;
      this.removeUnusedIndex(oldHash, entries);
      this.writeTextCache(entry.hash, entry.kind, content);
      if (entry.collections.length) {
        entry.index = { state: "queued" };
        this.schedule(entry);
      } else {
        delete entry.index;
      }
      this.write("entries.json", entries);
      this.changed();
      return cloneEntry(entry);
    });
  }

  /** 导出助手拥有的文本知识；调用方再按 .hobpack 的预算和包内 id 编排。 */
  async exportForAssistants(assistantIds: string[]): Promise<{ candidates: KnowledgePackCandidate[]; skipped: { name: string; reason: string }[] }> {
    const wanted = new Set(assistantIds);
    const collections = new Map(this.collections().map((collection) => [collection.id, collection]));
    const candidates: KnowledgePackCandidate[] = [];
    const skipped: { name: string; reason: string }[] = [];
    for (const entry of this.entries().filter((item) => item.source?.assistantId && wanted.has(item.source.assistantId) || item.author?.assistantId && wanted.has(item.author.assistantId)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
      if (!isTextKind(entry.kind)) { skipped.push({ name: entry.name, reason: "非文本资料" }); continue; }
      const collectionId = entry.collections.find((id) => collections.has(id));
      const collection = collectionId ? collections.get(collectionId) : undefined;
      if (!collection) { skipped.push({ name: entry.name, reason: "没有所属知识库" }); continue; }
      try {
        const data = readFileSync(entry.path);
        candidates.push({ entry: cloneEntry(entry), collection, content: new Uint8Array(data) });
      } catch { skipped.push({ name: entry.name, reason: "正文文件读不出来" }); }
    }
    return { candidates, skipped };
  }

  /**
   * 导入一个经过 .hobpack 白名单/哈希校验的文本资料批次，知识库只落在本地 HOB_HOME。
   * 返回导入条数 + 包内 id → 本地 id 的对应关系（安装账本要记「这条包里的资料落成了哪条」）。
   */
  importHobpack(input: {
    assistantId: string;
    collections: { id: string; name: string; description?: string; domain?: string }[];
    entries: { id: string; name: string; description?: string; kind: string; collection: string; tags?: string[]; sourceRef?: string; hash: string; size: number; content: Uint8Array }[];
  }): Promise<HobpackKnowledgeImport> {
    return this.enqueue(() => {
      const collections = this.collections();
      const collectionMap = new Map<string, string>();
      const createdCollections: string[] = [];
      for (const item of input.collections) {
        const existing = collections.find((value) => value.name === item.name);
        if (existing) { collectionMap.set(item.id, existing.id); continue; }
        const created: Collection = {
          id: newId("kc-"), name: item.name,
          ...(item.description ? { description: item.description } : {}),
          domain: item.domain === "project" || item.domain === "personal" ? item.domain : "material",
          scope: "global", createdAt: new Date().toISOString(),
        };
        collections.push(created);
        collectionMap.set(item.id, created.id);
        createdCollections.push(created.id);
      }
      if (!collectionMap.size) return { imported: 0, entryIds: {}, collectionIds: {}, createdCollections: [] };
      const existingEntries = this.entries();
      const now = this.timestamp(existingEntries);
      let imported = 0;
      const entryIds: Record<string, string> = {};
      for (const item of input.entries) {
        const collectionId = collectionMap.get(item.collection);
        if (!collectionId || createHash("sha256").update(item.content).digest("hex") !== item.hash || item.content.byteLength !== item.size) continue;
        // 同内容同库：只给同一个助手复用自己的条目；别的助手的条目不复用（否则新助手名下查不到、账本也拿不到 entryId）。
        // 正文文件按哈希内容寻址，两边共用同一份 blob，不会重复占盘。
        const hashDuplicate = existingEntries.find((entry) => entry.hash === item.hash && entry.collections.includes(collectionId)
          && (entry.source?.assistantId === input.assistantId || entry.author?.assistantId === input.assistantId));
        if (hashDuplicate) {
          entryIds[item.id] = hashDuplicate.id;
          continue;
        }
        const path = this.writeEntryBlob(item.hash, Buffer.from(item.content).toString("utf8"));
        const entry: Entry = {
          id: newId("k-"), origin: "assistant", name: item.name,
          ...(item.description ? { description: item.description } : {}),
          kind: (item.kind === "markdown" || item.kind === "text" || item.kind === "code" || item.kind === "csv" || item.kind === "json" || item.kind === "html" || item.kind === "xml" ? item.kind : "text") as FileKind,
          path, hash: item.hash, size: item.size, createdAt: now, updatedAt: now, collections: [collectionId],
          author: { assistantId: input.assistantId },
          source: { assistantId: input.assistantId },
          ...(item.sourceRef ? { sourceRef: item.sourceRef } : {}),
          ...(item.tags?.length ? { tags: item.tags.slice(0, 30) } : {}),
        };
        existingEntries.push(entry);
        entry.index = { state: "queued" };
        this.schedule(entry);
        entryIds[item.id] = entry.id;
        imported += 1;
      }
      this.write("collections.json", collections);
      this.write("entries.json", existingEntries);
      if (imported) this.changed();
      return { imported, entryIds, collectionIds: Object.fromEntries(collectionMap), createdCollections };
    });
  }

  /** 给统计用：现在有哪些条目、叫什么、归哪些库。 */
  entryIndex(): { id: string; name: string; collections: string[] }[] {
    return this.entries().map((entry) => ({ id: entry.id, name: entry.name, collections: [...entry.collections] }));
  }

  /** 一个条目被完整读出来一次（界面打开条目、read 读到原文件）。统计坏了不影响读。 */
  noteRead(entryId: string): void {
    try { this.stats?.noteEntryRead(entryId); }
    catch (error) { console.error("记录知识库读取统计失败：", error); }
  }

  /**
   * 读到的是知识库里的某个文件（read 工具）：换算成条目再记一次完整读取。
   * 不在知识库目录下的路径直接跳过，不做任何事。
   */
  noteReadByPath(path: string): void {
    try {
      const target = resolve(path);
      if (target !== this.root && !target.startsWith(`${this.root}${sep}`)) return;
      const entry = this.entries().find((item) => resolve(item.path) === target || realpath(item.path) === realpath(target));
      if (entry) this.stats?.noteEntryRead(entry.id);
    } catch (error) { console.error("记录知识库读取统计失败：", error); }
  }
  /** 不给 collectionId 就重试所有库里失败的（换了 Key 时用）。 */
  reindex(collectionId?: string): Promise<boolean> {
    return this.enqueue(() => {
      if (collectionId && !this.collections().some((c) => c.id === collectionId)) return false;
      const all = this.entries();
      for (const entry of all) if ((collectionId ? entry.collections.includes(collectionId) : entry.collections.length > 0) && entry.index?.state === "failed") {
        entry.index = { state: "queued" };
        this.indexCache.delete(entry.hash);
        this.schedule(entry);
      }
      this.write("entries.json", all);
      this.indexChanged();
      return true;
    });
  }
  async search(query: string, collectionIds: string[], options: { limit?: number; gate?: boolean } = {}): Promise<SearchResult[]> {
    await this.whenIdle();
    const words = [...new Set(terms(query))];
    if (!words.length || !collectionIds.length || (options.gate && this.embedding().source !== "openai")) return [];
    const model = this.model();
    const all = this.entries().filter((e) => e.index?.state === "ready" && e.collections.some((id) => collectionIds.includes(id)));
    const singleChars = words.filter((word) => /^[\u3400-\u9fff]$/.test(word));
    const singleIndex = new Map(singleChars.map((word, i) => [word, i]));
    const candidates: { entry: Entry; chunk: IndexedChunk; words: string[]; vectors?: Float32Array; vectorAt?: number; dims?: number; norm?: number; freqs?: number[]; docLen?: number; bm: number; cosine?: number; score: number }[] = [];
    // ponytail: 几万块以内线性扫描；更大时换 SQLite FTS5 和近似最近邻。
    for (const entry of all) {
      let cached: CachedIndex | undefined;
      try { cached = this.loadIndex(entry.hash); } catch (error) { console.warn("知识库索引读取失败：", error); continue; }
      const index = cached?.index;
      if (!cached || !index || index.model !== model) continue;
      const values = cached.vectors;
      index.chunks.forEach((stored, i) => {
        const renamed = !!(index.name && stored.heading.startsWith(index.name) && entry.name !== index.name);
        const chunk = renamed ? { ...stored, heading: entry.name + stored.heading.slice(index.name!.length) } : stored;
        const tokens = renamed ? terms(`${chunk.heading} ${chunk.text}`).sort() : cached.tokens[i]!;
        candidates.push({
          entry, chunk, words: tokens,
          ...(values ? { vectors: values, vectorAt: i * index.dims, dims: index.dims, norm: cached.norms?.[i] } : {}),
          bm: 0, score: 0,
        });
      });
    }
    if (!candidates.length) return [];
    const dfs = new Array<number>(words.length).fill(0);
    let totalLen = 0;
    for (const c of candidates) {
      let singleLen = 0;
      const singleCounts = singleChars.length ? singleChars.map((word) => {
        let count = 0;
        const text = `${c.chunk.heading} ${c.chunk.text}`;
        for (let k = 0; k < text.length; k += 1) if (text[k] === word) count += 1;
        return count;
      }) : undefined;
      if (singleCounts) for (const count of singleCounts) singleLen += count;
      const freqs = new Array<number>(words.length);
      words.forEach((word, i) => {
        let frequency = countToken(c.words, word);
        const at = singleIndex.get(word);
        if (at !== undefined) frequency += singleCounts![at]!;
        freqs[i] = frequency;
        if (frequency > 0) dfs[i]! += 1;
      });
      c.freqs = freqs;
      c.docLen = c.words.length + singleLen;
      totalLen += c.docLen;
    }
    const avg = totalLen / candidates.length || 1;
    for (const c of candidates) {
      words.forEach((word, i) => {
        const frequency = c.freqs![i]!;
        if (!frequency) return;
        const idf = Math.log(1 + (candidates.length - dfs[i]! + 0.5) / (dfs[i]! + 0.5));
        c.bm += idf * frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * c.docLen! / avg));
      });
    }
    const rankedWords = candidates.filter((c) => c.bm > 0).sort((a, b) => b.bm - a.bm);
    rankedWords.forEach((c, i) => { c.score += 1 / (60 + i + 1); });
    let vectorAvailable = false;
    const config = this.embedding();
    if (config.source === "openai" && candidates.some((c) => c.vectors)) {
      try {
        const cacheKey = `${model}\n${query}`;
        let queryVector = this.queryVectors.get(cacheKey);
        if (queryVector) {
          this.queryVectors.delete(cacheKey);
          this.queryVectors.set(cacheKey, queryVector);
        } else {
          const [q] = await embed(config, embeddingKey(this.home), [query]);
          const norm = Math.hypot(...q!);
          if (!norm) throw new Error("查询向量为零");
          queryVector = { vector: Float32Array.from(q!), norm };
          this.queryVectors.set(cacheKey, queryVector);
          while (this.queryVectors.size > 64) {
            const oldest = this.queryVectors.keys().next().value;
            if (oldest === undefined) break;
            this.queryVectors.delete(oldest);
          }
        }
        const q = queryVector.vector;
        const norm = queryVector.norm;
        for (const c of candidates) {
          if (!c.vectors || !c.norm || c.dims !== q.length) continue;
          const at = c.vectorAt!;
          let dot = 0;
          for (let i = 0; i < q.length; i += 1) dot += q[i]! * c.vectors[at + i]!;
          c.cosine = dot / (norm * c.norm);
        }
        const ranked = candidates.filter((c) => c.cosine !== undefined).sort((a, b) => b.cosine! - a.cosine!);
        vectorAvailable = ranked.length > 0;
        ranked.forEach((c, i) => { c.score += 1 / (60 + i + 1); });
      } catch (error) { console.warn("知识库向量检索失败，退回关键词：", error); }
    }
    if (options.gate && !vectorAvailable) return [];
    const counts = new Map<string, number>();
    return candidates.filter((c) => c.score > 0 && (!options.gate || (c.cosine ?? -1) >= VECTOR_GATE))
      .sort((a, b) => b.score - a.score).filter((c) => {
        const n = counts.get(c.entry.id) ?? 0;
        if (n >= 3) return false;
        counts.set(c.entry.id, n + 1);
        return true;
      }).slice(0, Math.max(0, options.limit ?? 6)).map(({ entry, chunk, score }) => ({ entry: cloneEntry(entry), chunk, score }));
  }
  createCollection(input: CreateCollectionInput | string): Promise<Collection> {
    const value: CreateCollectionInput = typeof input === "string" ? { name: input } : input;
    return this.enqueue(() => {
      const list = this.collections();
      // 新库默认：所有人可查、归到素材组
      const item: Collection = {
        id: newId("kc-"),
        name: value.name,
        ...(value.description ? { description: value.description } : {}),
        domain: value.domain ?? "material",
        scope: value.scope ?? "global",
        ...(value.scope === "group" && value.groups?.length ? { groups: [...new Set(value.groups)] } : {}),
        ...(value.scope === "restricted" && value.assistants?.length ? { assistants: [...new Set(value.assistants)] } : {}),
        createdAt: new Date().toISOString(),
      };
      list.push(item);
      this.write("collections.json", list);
      this.changed();
      return item;
    });
  }
  /** 改库：只改给了的字段（名称、说明、领域、范围、群 / 白名单）。 */
  updateCollection(id: string, patch: KnowledgeCollectionPatch): Promise<Collection | undefined> {
    return this.enqueue(() => {
      const list = this.collections();
      const item = list.find((c) => c.id === id);
      if (!item) return;
      if (patch.name !== undefined) item.name = patch.name;
      if (patch.description !== undefined) {
        if (patch.description) item.description = patch.description;
        else delete item.description;
      }
      if (patch.domain !== undefined) item.domain = patch.domain;
      if (patch.scope !== undefined) item.scope = patch.scope;
      if (patch.groups !== undefined) {
        if (patch.groups.length) item.groups = [...new Set(patch.groups)];
        else delete item.groups;
      }
      if (patch.assistants !== undefined) {
        if (patch.assistants.length) item.assistants = [...new Set(patch.assistants)];
        else delete item.assistants;
      }
      // 换了范围就把用不上的名单去掉：global 谁都能查，group 只认群，restricted 只认助手
      if (item.scope === "global") { delete item.groups; delete item.assistants; }
      else if (item.scope === "group") delete item.assistants;
      else delete item.groups;
      this.write("collections.json", list);
      this.changed();
      return item;
    });
  }
  renameCollection(id: string, name: string): Promise<Collection | undefined> {
    return this.updateCollection(id, { name });
  }
  private cleanup(removed: Entry[], remaining: Entry[]): void {
    const used = new Set(remaining.flatMap((e) => [e.path, ...(e.versions ?? []).map((v) => v.path)]));
    const hashes = new Set(remaining.flatMap((e) => [e.hash, ...(e.versions ?? []).map((v) => v.hash)]));
    for (const e of removed) {
      for (const v of [e, ...(e.versions ?? [])]) {
        if (!used.has(v.path)) rmSync(v.path, { force: true });
        if (!hashes.has(v.hash)) rmSync(join(this.root, "text", `${v.hash}.txt`), { force: true });
      }
      // 条目真删了：统计里也清掉，别留死 id（统计写失败不影响删条目）
      try { this.stats?.forgetEntry(e.id); }
      catch (error) { console.error("清理知识库统计失败：", error); }
    }
  }
  deleteCollection(id: string): Promise<number | undefined> {
    return this.enqueue(() => {
      const collections = this.collections();
      if (!collections.some((c) => c.id === id)) return;
      const all = this.entries();
      const removed: Entry[] = [];
      const kept = all.filter((e) => {
        const had = e.collections.includes(id);
        e.collections = e.collections.filter((c) => c !== id);
        if (had && e.origin === "upload" && !e.collections.length) {
          removed.push(e);
          return false;
        }
        return true;
      });
      this.write("entries.json", kept);
      this.write("collections.json", collections.filter((c) => c.id !== id));
      this.cleanup(removed, kept);
      for (const entry of all) if (!entry.collections.length) { delete entry.index; this.removeUnusedIndex(entry.hash, kept); }
      this.write("entries.json", kept);
      for (const assistant of this.store.assistants()) {
        // 旧字段 knowledge（已迁成 knowledgeExclude）和新字段都清掉这个库，别留死 id
        const legacy = assistant.knowledge ?? [];
        const exclude = assistant.knowledgeExclude ?? [];
        if (!legacy.includes(id) && !exclude.includes(id)) continue;
        const next: Assistant = { ...assistant };
        if (exclude.includes(id)) next.knowledgeExclude = exclude.filter((value) => value !== id);
        if (legacy.includes(id)) next.knowledge = legacy.filter((value) => value !== id);
        this.store.saveAssistant(next);
        this.bus.emit({ type: "profile", assistantId: assistant.id });
      }
      this.changed();
      return removed.length;
    });
  }
  updateEntry(id: string, patch: { name?: string; collections?: string[] }): Promise<Entry | undefined> {
    return this.enqueue(() => {
      const all = this.entries();
      const entry = all.find((e) => e.id === id);
      if (!entry) return;
      if (patch.collections && patch.collections.some((id) => !this.collections().some((c) => c.id === id))) throw new Error("知识库不存在");
      if (patch.name !== undefined) entry.name = patch.name;
      const wasIndexed = entry.collections.length > 0;
      if (patch.collections !== undefined) entry.collections = [...new Set(patch.collections)];
      if (!wasIndexed && entry.collections.length) { entry.index = { state: "queued" }; this.schedule(entry); }
      if (wasIndexed && !entry.collections.length) { delete entry.index; this.removeUnusedIndex(entry.hash, all); }
      // 改名、整理不算更新：updatedAt 只跟内容走，列表顺序和「最近几天」都不受整理影响
      this.write("entries.json", all);
      this.changed();
      return cloneEntry(entry);
    });
  }
  deleteEntry(id: string): Promise<boolean> {
    return this.enqueue(() => {
      const all = this.entries();
      const entry = all.find((e) => e.id === id);
      if (!entry) return false;
      const kept = all.filter((e) => e.id !== id);
      this.write("entries.json", kept);
      this.cleanup([entry], kept);
      this.removeUnusedIndex(entry.hash, kept);
      this.changed();
      return true;
    });
  }

  /** 按「库 + 标题」找条目：update_knowledge / delete_knowledge 定位用。 */
  async entryNamed(collectionId: string, name: string): Promise<Entry | undefined> {
    await this.whenIdle();
    const entry = this.entries().find((item) => item.name === name && item.collections.includes(collectionId));
    return entry ? cloneEntry(entry) : undefined;
  }

  /** 助手写的正文落在 blobs/<哈希>.md：同样的内容只存一份，和上传的文件共用这套去重。 */
  private pushVersion(versions: KnowledgeEntry["versions"], version: NonNullable<KnowledgeEntry["versions"]>[number]): NonNullable<KnowledgeEntry["versions"]> {
    return [...(versions ?? []), version];
  }

  private writeTextCache(hash: string, kind: FileKind, data: Uint8Array): void {
    if (!isTextKind(kind)) return;
    const content = Buffer.from(data).toString("utf8");
    const text = kind === "html"
      ? content.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ").replace(/<[^>]*>/g, " ")
      : content;
    mkdirSync(join(this.root, "text"), { recursive: true });
    writeFileSync(join(this.root, "text", `${hash}.txt`), Buffer.from(text).subarray(0, 64 * 1024), { mode: 0o600 });
  }

  private writeEntryBlob(hash: string, content: string): string {
    const path = join(this.root, "blobs", `${hash}.md`);
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path)) writeFileSync(path, content, { mode: 0o600 });
    // 列表里的关键词片段读 text/<哈希>.txt（见 list）；已经在了就不重写
    const textPath = join(this.root, "text", `${hash}.txt`);
    mkdirSync(join(this.root, "text"), { recursive: true });
    if (!existsSync(textPath)) writeFileSync(textPath, Buffer.from(content).subarray(0, 64 * 1024), { mode: 0o600 });
    return path;
  }

  /**
   * 助手往库里写一条（save_knowledge）。
   * 同一个库里同名、或正文哈希相同的助手写的条目：就地更新（保留 id，updatedAt 刷新）。
   * 同名的如果是用户上传 / 任务产出的文件，不动它，返回 conflict 交给调用方说清楚。
   */
  saveAssistantEntry(input: AssistantEntryInput): Promise<AssistantEntryResult> {
    return this.enqueue(() => {
      const collection = this.collections().find((item) => item.id === input.collectionId);
      if (!collection) throw new Error("知识库不存在");
      const data = Buffer.from(input.content, "utf8");
      const hash = createHash("sha256").update(data).digest("hex");
      const entries = this.entries();
      const inside = entries.filter((entry) => entry.collections.includes(collection.id));
      const sameName = inside.find((entry) => entry.name === input.name);
      const sameHash = inside.find((entry) => entry.hash === hash);
      const now = this.timestamp(entries);
      const target = sameName ?? sameHash;
      if (target && target.origin !== "assistant") {
        return { kind: "conflict", entry: cloneEntry(target), reason: target === sameName ? "name" : "content" };
      }
      const path = this.writeEntryBlob(hash, input.content);
      const apply = (entry: Entry): void => {
        entry.name = input.name;
        entry.description = input.description;
        entry.kind = "markdown";
        entry.updatedAt = now;
        // 这次没给来源 / 标签就留着原来的：重写同一条时不会把上次补的丢掉（要清掉用 update_knowledge）
        if (input.sourceRef) entry.sourceRef = input.sourceRef;
        if (input.tags?.length) entry.tags = [...input.tags];
      };
      if (target) {
        const oldHash = target.hash;
        if (oldHash !== hash) {
          target.versions = this.pushVersion(target.versions, { hash: oldHash, path: target.path, size: target.size, at: target.updatedAt, kind: target.kind });
          target.path = path;
          target.hash = hash;
          target.size = data.length;
          target.index = { state: "queued" };
          this.schedule(target);
          this.removeUnusedIndex(oldHash, entries);
        }
        apply(target);
        this.write("entries.json", entries);
        this.changed();
        return { kind: "saved", entry: cloneEntry(target), updated: true };
      }
      const entry: Entry = {
        id: newId("k-"),
        origin: "assistant",
        name: input.name,
        description: input.description,
        kind: "markdown",
        path,
        hash,
        size: data.length,
        createdAt: now,
        updatedAt: now,
        collections: [collection.id],
        author: { ...input.author },
        ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
        ...(input.tags?.length ? { tags: [...input.tags] } : {}),
      };
      entries.push(entry);
      entry.index = { state: "queued" };
      this.schedule(entry);
      this.write("entries.json", entries);
      this.changed();
      return { kind: "saved", entry: cloneEntry(entry), updated: false };
    });
  }

  /** 改助手写的条目（update_knowledge）。别的来源的条目一律不动，越权就报错。 */
  editAssistantEntry(id: string, patch: AssistantEntryPatch): Promise<Entry | undefined> {
    return this.enqueue(() => {
      const all = this.entries();
      const entry = all.find((item) => item.id === id);
      if (!entry) return;
      if (entry.origin !== "assistant") throw new Error("只有助手自己写的条目能改；用户上传和任务产出的文件不动。");
      let contentChanged = false;
      if (patch.content !== undefined) {
        const data = Buffer.from(patch.content, "utf8");
        const hash = createHash("sha256").update(data).digest("hex");
        if (hash !== entry.hash) {
          const oldHash = entry.hash;
          entry.versions = this.pushVersion(entry.versions, { hash: oldHash, path: entry.path, size: entry.size, at: entry.updatedAt, kind: entry.kind });
          entry.path = this.writeEntryBlob(hash, patch.content);
          entry.hash = hash;
          entry.size = data.length;
          entry.kind = "markdown";
          entry.index = { state: "queued" };
          this.schedule(entry);
          this.removeUnusedIndex(oldHash, all);
          contentChanged = true;
        }
      }
      if (patch.name !== undefined) entry.name = patch.name;
      if (patch.description !== undefined) entry.description = patch.description;
      if (patch.sourceRef !== undefined) { if (patch.sourceRef) entry.sourceRef = patch.sourceRef; else delete entry.sourceRef; }
      if (patch.tags !== undefined) { if (patch.tags.length) entry.tags = [...patch.tags]; else delete entry.tags; }
      if (patch.collections !== undefined) {
        const ids = [...new Set(patch.collections)];
        if (ids.some((collectionId) => !this.collections().some((item) => item.id === collectionId))) throw new Error("知识库不存在");
        const wasIndexed = entry.collections.length > 0;
        entry.collections = ids;
        if (!wasIndexed && ids.length) { entry.index = { state: "queued" }; this.schedule(entry); }
        if (wasIndexed && !ids.length) { delete entry.index; this.removeUnusedIndex(entry.hash, all); }
      }
      // 改名、打标签、换库不算更新：updatedAt 跟着内容（和说明）走
      if (contentChanged || patch.description !== undefined) entry.updatedAt = this.timestamp(all);
      this.write("entries.json", all);
      this.changed();
      return cloneEntry(entry);
    });
  }

  /** 快照用：按本地条目 id 读条目和正文（读不出来 / 文件没了就跳过）。 */
  async exportEntriesByIds(ids: string[]): Promise<{ entry: KnowledgeEntry; content: Uint8Array }[]> {
    return this.enqueue(() => {
      const wanted = new Set(ids);
      const out: { entry: KnowledgeEntry; content: Uint8Array }[] = [];
      for (const entry of this.entries()) {
        if (!wanted.has(entry.id)) continue;
        try { out.push({ entry: cloneEntry(entry), content: new Uint8Array(readFileSync(entry.path)) }); } catch { /* 文件不在就跳过 */ }
      }
      return out;
    });
  }

  /**
   * 升级 / 回滚后写知识库（设计 §2.4 knowledge）：按包内 collection 名复用或新建库；
   * replace 且 localEntryId 存在时覆盖那条内容（旧内容进快照），否则新建；同库同内容自动复用。
   */
  async applyPackEntries(input: {
    assistantId: string;
    collections: { id: string; name: string; description?: string; domain?: string }[];
    entries: { id: string; name: string; description?: string; kind: string; collection: string; tags?: string[]; sourceRef?: string; hash: string; size: number; content: Uint8Array; localEntryId?: string; replace?: boolean }[];
  }): Promise<{ entryIds: Record<string, string>; createdEntryIds: string[]; collectionIds: Record<string, string>; createdCollections: string[] }> {
    return this.enqueue(() => {
      const collections = this.collections();
      const collectionMap = new Map<string, string>();
      const createdCollections: string[] = [];
      for (const item of input.collections) {
        const existing = collections.find((value) => value.name === item.name);
        if (existing) { collectionMap.set(item.id, existing.id); continue; }
        const created: Collection = {
          id: newId("kc-"), name: item.name,
          ...(item.description ? { description: item.description } : {}),
          domain: item.domain === "project" || item.domain === "personal" ? item.domain : "material",
          scope: "global", createdAt: new Date().toISOString(),
        };
        collections.push(created);
        collectionMap.set(item.id, created.id);
        createdCollections.push(created.id);
      }
      const entries = this.entries();
      const entryIds: Record<string, string> = {};
      const createdEntryIds: string[] = [];
      let changed = false;
      for (const item of input.entries) {
        const collectionId = collectionMap.get(item.collection);
        if (!collectionId) continue;
        const actualHash = createHash("sha256").update(item.content).digest("hex");
        if (actualHash !== item.hash || item.content.byteLength !== item.size) continue;
        const target = item.replace && item.localEntryId ? entries.find((entry) => entry.id === item.localEntryId) : undefined;
        const now = this.timestamp(entries);
        if (target) {
          const text = Buffer.from(item.content).toString("utf8");
          if (target.hash !== actualHash) {
            const oldHash = target.hash;
            target.versions = this.pushVersion(target.versions, { hash: oldHash, path: target.path, size: target.size, at: target.updatedAt, kind: target.kind });
            target.path = this.writeEntryBlob(actualHash, text);
            target.hash = actualHash;
            target.size = item.size;
            target.index = { state: "queued" };
            this.schedule(target);
            this.removeUnusedIndex(oldHash, entries);
          }
          target.name = item.name;
          if (item.description) target.description = item.description; else delete target.description;
          target.kind = (item.kind === "markdown" || item.kind === "text" || item.kind === "code" || item.kind === "csv" || item.kind === "json" || item.kind === "html" || item.kind === "xml" ? item.kind : "text") as FileKind;
          if (item.tags?.length) target.tags = item.tags.slice(0, 30); else delete target.tags;
          if (item.sourceRef) target.sourceRef = item.sourceRef; else delete target.sourceRef;
          target.author = { assistantId: input.assistantId };
          target.source = { assistantId: input.assistantId };
          target.collections = [...new Set([...target.collections, collectionId])];
          target.updatedAt = now;
          entryIds[item.id] = target.id;
          changed = true;
          continue;
        }
        const duplicate = entries.find((entry) => entry.hash === actualHash && entry.collections.includes(collectionId)
          && (entry.source?.assistantId === input.assistantId || entry.author?.assistantId === input.assistantId));
        if (duplicate) {
          entryIds[item.id] = duplicate.id;
          continue;
        }
        const text = Buffer.from(item.content).toString("utf8");
        const path = this.writeEntryBlob(actualHash, text);
        const entry: Entry = {
          id: newId("k-"), origin: "assistant", name: item.name,
          ...(item.description ? { description: item.description } : {}),
          kind: (item.kind === "markdown" || item.kind === "text" || item.kind === "code" || item.kind === "csv" || item.kind === "json" || item.kind === "html" || item.kind === "xml" ? item.kind : "text") as FileKind,
          path, hash: actualHash, size: item.size, createdAt: now, updatedAt: now, collections: [collectionId],
          author: { assistantId: input.assistantId },
          source: { assistantId: input.assistantId },
          ...(item.sourceRef ? { sourceRef: item.sourceRef } : {}),
          ...(item.tags?.length ? { tags: item.tags.slice(0, 30) } : {}),
          index: { state: "queued" },
        };
        entries.push(entry);
        this.schedule(entry);
        entryIds[item.id] = entry.id;
        createdEntryIds.push(entry.id);
        changed = true;
      }
      if (createdCollections.length) this.write("collections.json", collections);
      if (changed) {
        this.write("entries.json", entries);
        this.changed();
      }
      return { entryIds, createdEntryIds, collectionIds: Object.fromEntries(collectionMap), createdCollections };
    });
  }

  /** 回滚：按快照里保存的条目对象逐条恢复（同 id 覆盖，快照里没有的本地条目不动）。 */
  async restoreEntries(snapshotEntries: { entry: KnowledgeEntry; content: Uint8Array }[]): Promise<string[]> {
    return this.enqueue(() => {
      const collections = this.collections();
      const entries = this.entries();
      const restored: string[] = [];
      let collectionsChanged = false;
      for (const { entry: saved, content } of snapshotEntries) {
        const actualHash = createHash("sha256").update(content).digest("hex");
        const text = Buffer.from(content).toString("utf8");
        const path = this.writeEntryBlob(actualHash, text);
        // 内容寻址文件可能被用户手工改过：恢复时强制把正文写回快照里的那份
        writeFileSync(path, content, { mode: 0o600 });
        const textPath = join(this.root, "text", `${actualHash}.txt`);
        mkdirSync(join(this.root, "text"), { recursive: true });
        writeFileSync(textPath, Buffer.from(text).subarray(0, 64 * 1024), { mode: 0o600 });
        const wantedCollections = [...new Set(saved.collections ?? [])];
        for (const id of wantedCollections) {
          if (collections.some((collection) => collection.id === id)) continue;
          collections.push({ id, name: "恢复的资料", domain: "material", scope: "global", createdAt: new Date().toISOString() });
          collectionsChanged = true;
        }
        const existing = entries.find((entry) => entry.id === saved.id);
        const now = new Date().toISOString();
        if (existing) {
          if (existing.hash !== actualHash) {
            existing.versions = this.pushVersion(existing.versions, { hash: existing.hash, path: existing.path, size: existing.size, at: existing.updatedAt, kind: existing.kind });
          }
          existing.name = saved.name;
          if (saved.description) existing.description = saved.description; else delete existing.description;
          existing.kind = saved.kind;
          existing.path = path;
          existing.hash = actualHash;
          existing.size = content.byteLength;
          existing.collections = wantedCollections;
          if (saved.tags?.length) existing.tags = [...saved.tags]; else delete existing.tags;
          if (saved.sourceRef) existing.sourceRef = saved.sourceRef; else delete existing.sourceRef;
          if (saved.author) existing.author = saved.author;
          if (saved.source) existing.source = saved.source;
          existing.updatedAt = saved.updatedAt ?? now;
          existing.index = { state: "queued" };
          this.schedule(existing);
        } else {
          const created: Entry = {
            id: saved.id,
            origin: saved.origin ?? "assistant",
            name: saved.name,
            ...(saved.description ? { description: saved.description } : {}),
            kind: saved.kind,
            path,
            hash: actualHash,
            size: content.byteLength,
            createdAt: saved.createdAt ?? now,
            updatedAt: saved.updatedAt ?? now,
            collections: wantedCollections,
            ...(saved.sourceRef ? { sourceRef: saved.sourceRef } : {}),
            ...(saved.tags?.length ? { tags: [...saved.tags] } : {}),
            ...(saved.author ? { author: saved.author } : {}),
            ...(saved.source ? { source: saved.source } : {}),
            index: { state: "queued" },
          };
          entries.push(created);
          this.schedule(created);
        }
        restored.push(saved.id);
      }
      if (collectionsChanged) this.write("collections.json", collections);
      if (restored.length) {
        this.write("entries.json", entries);
        this.changed();
      }
      return restored;
    });
  }

  /** 删助手写的条目（delete_knowledge）：blob 没有别的条目引用就一起删掉。 */
  deleteAssistantEntry(id: string): Promise<boolean> {
    return this.enqueue(() => {
      const all = this.entries();
      const entry = all.find((item) => item.id === id);
      if (!entry) return false;
      if (entry.origin !== "assistant") throw new Error("只有助手自己写的条目能删；用户上传和任务产出的文件不动。");
      const kept = all.filter((item) => item.id !== id);
      this.write("entries.json", kept);
      this.cleanup([entry], kept);
      this.removeUnusedIndex(entry.hash, kept);
      this.changed();
      return true;
    });
  }
}
