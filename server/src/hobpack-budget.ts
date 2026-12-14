// .hobpack v2 知识文档预算选择：纯函数，导出器和单测共用。
import { createHash } from "node:crypto";
import { HOBPACK_MAX_KNOWLEDGE_BLOBS, HOBPACK_MAX_KNOWLEDGE_BYTES, HOBPACK_MAX_KNOWLEDGE_COLLECTIONS, HOBPACK_MAX_KNOWLEDGE_ENTRIES } from "../../shared/hobpack.ts";

export interface KnowledgeBudgetCandidate {
  name: string;
  collectionId: string;
  content: Uint8Array;
}

export interface KnowledgeBudgetOptions {
  maxBytes?: number;
  maxEntries?: number;
  maxCollections?: number;
  maxBlobBytes?: number;
}

export interface KnowledgeBudgetResult<T extends KnowledgeBudgetCandidate> {
  selected: T[];
  skipped: { candidate: T; reason: string }[];
  bytes: number;
  collections: string[];
}

/** 按输入顺序（调用方应先按最近更新时间排序）选择文档；同 hash 只占一份 blob 预算。 */
export function selectKnowledgeBudget<T extends KnowledgeBudgetCandidate>(candidates: T[], options: KnowledgeBudgetOptions = {}): KnowledgeBudgetResult<T> {
  const maxBytes = options.maxBytes ?? HOBPACK_MAX_KNOWLEDGE_BYTES;
  const maxEntries = options.maxEntries ?? HOBPACK_MAX_KNOWLEDGE_ENTRIES;
  const maxCollections = options.maxCollections ?? HOBPACK_MAX_KNOWLEDGE_COLLECTIONS;
  const maxBlobBytes = options.maxBlobBytes ?? HOBPACK_MAX_KNOWLEDGE_BLOBS;
  const selected: T[] = [];
  const skipped: { candidate: T; reason: string }[] = [];
  const hashes = new Set<string>();
  const collections = new Set<string>();
  let bytes = 0;
  for (const candidate of candidates) {
    if (candidate.content.byteLength > maxBlobBytes) { skipped.push({ candidate, reason: `单篇超过 ${Math.round(maxBlobBytes / 1024)} KiB` }); continue; }
    if (selected.length >= maxEntries) { skipped.push({ candidate, reason: `超过 ${maxEntries} 篇上限` }); continue; }
    const hash = createHash("sha256").update(candidate.content).digest("hex");
    const nextCollection = !collections.has(candidate.collectionId);
    if (nextCollection && collections.size >= maxCollections) { skipped.push({ candidate, reason: `超过 ${maxCollections} 个知识库上限` }); continue; }
    if (!hashes.has(hash) && bytes + candidate.content.byteLength > maxBytes) { skipped.push({ candidate, reason: `超过 ${Math.round(maxBytes / 1024 / 1024)} MiB 预算` }); continue; }
    selected.push(candidate);
    collections.add(candidate.collectionId);
    if (!hashes.has(hash)) { hashes.add(hash); bytes += candidate.content.byteLength; }
  }
  return { selected, skipped, bytes, collections: [...collections] };
}
