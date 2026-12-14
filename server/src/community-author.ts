// 作者管理：本地发布账本 system/community-published.json（设计 §2.6 / §3.6）。
// 「本机发布过哪些包」只认这份账本（不以 author.name 匹配，防止重名认错包）；
// 写索引（改元数据 / 单版本下架）在 community-publish.ts 的队列 + updateIndex 里做，这里只提供账本与视图。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  COMMUNITY_CATEGORIES,
  COMMUNITY_ERROR_CODES,
  COMMUNITY_LICENSES,
  communityCategoryOf,
  communityIdValid,
  communityLicenseAllowed,
  communityTagsOf,
  compareCommunityVersions,
  pickCommunityLatest,
  sortCommunityVersions,
  type CommunityKind,
  type CommunityMineItem,
  type CommunityMinePatch,
  type CommunityMineResult,
  type CommunityMineSource,
  type CommunityMineVersion,
  type CommunityPackageVersion,
  type CommunityStatus,
} from "../../shared/community.ts";
import { t } from "../../shared/i18n.ts";
import { communityPublishedFile } from "./config.ts";
import { CommunityError } from "./community-errors.ts";
import { renameSyncWithRetry } from "./fs-retry.ts";
import { hasExportBytes } from "./hobpack-export.ts";
import type { HobRuntime } from "./runtime.ts";

/** 发布账本单文件上限（正常用户远远用不到）。 */
export const COMMUNITY_PUBLISHED_MAX_BYTES = 1024 * 1024;
/** 账本最多记多少个包 id。 */
export const COMMUNITY_PUBLISHED_MAX = 200;

export interface CommunityPublishedVersion {
  version: string;
  sha256: string;
  size: number;
  releaseTag?: string;
  releaseId?: number;
  assetId?: number;
  releaseUrl?: string;
  publishedAt: string;
  lastSeenStatus: CommunityStatus;
}

/** 账本里顺手记一份元数据，索引拉不到时「我的发布」还能显示分类/许可证并支持编辑。 */
export interface CommunityPublishedMeta {
  summary?: string;
  tags?: string[];
  author?: string;
  category?: string;
  license?: string;
  sourceUrl?: string;
}

export interface CommunityPublishedRecord {
  id: string;
  name: string;
  kind: CommunityKind;
  /** 从哪个本地对象导出的（packageBase64 发布时没有）。 */
  source?: { kind: "assistant" | "group"; id: string; name: string };
  repo: string;
  versions: CommunityPublishedVersion[];
  meta?: CommunityPublishedMeta;
  updatedAt?: string;
}

export interface CommunityPublishedLedger {
  version: 1;
  published: CommunityPublishedRecord[];
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const clip = (value: unknown, max: number): string => (typeof value === "string" ? [...value.trim()].slice(0, max).join("") : "");
const SHA256_RE = /^[0-9a-f]{64}$/;

function normalizeStatus(value: unknown): CommunityStatus {
  return value === "withdrawn" || value === "revoked" ? value : "published";
}

function normalizeVersion(raw: unknown): CommunityPublishedVersion | null {
  if (!isObject(raw)) return null;
  const version = clip(raw.version, 32);
  const sha256 = typeof raw.sha256 === "string" ? raw.sha256.trim().toLowerCase() : "";
  if (!version || !SHA256_RE.test(sha256)) return null;
  const size = typeof raw.size === "number" && Number.isFinite(raw.size) && raw.size >= 0 ? Math.floor(raw.size) : 0;
  return {
    version,
    sha256,
    size,
    ...(typeof raw.releaseTag === "string" && raw.releaseTag ? { releaseTag: raw.releaseTag } : {}),
    ...(typeof raw.releaseId === "number" && Number.isFinite(raw.releaseId) ? { releaseId: raw.releaseId } : {}),
    ...(typeof raw.assetId === "number" && Number.isFinite(raw.assetId) ? { assetId: raw.assetId } : {}),
    ...(typeof raw.releaseUrl === "string" && raw.releaseUrl ? { releaseUrl: raw.releaseUrl } : {}),
    publishedAt: typeof raw.publishedAt === "string" ? raw.publishedAt : "",
    lastSeenStatus: normalizeStatus(raw.lastSeenStatus),
  };
}

function normalizeMeta(raw: unknown): CommunityPublishedMeta | undefined {
  if (!isObject(raw)) return undefined;
  const meta: CommunityPublishedMeta = {};
  if (typeof raw.summary === "string") meta.summary = [...raw.summary].slice(0, 500).join("");
  if (Array.isArray(raw.tags)) meta.tags = communityTagsOf(raw.tags);
  if (typeof raw.author === "string" && raw.author.trim()) meta.author = clip(raw.author, 80);
  if (typeof raw.category === "string" && raw.category.trim()) meta.category = communityCategoryOf(raw.category);
  if (typeof raw.license === "string" && raw.license.trim()) meta.license = clip(raw.license, 32);
  if (typeof raw.sourceUrl === "string" && raw.sourceUrl.trim()) meta.sourceUrl = raw.sourceUrl.trim().slice(0, 512);
  return Object.keys(meta).length ? meta : undefined;
}

function normalizeRecord(raw: unknown): CommunityPublishedRecord | null {
  if (!isObject(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!communityIdValid(id)) return null;
  const kind: CommunityKind = raw.kind === "group" ? "group" : "assistant";
  const versions = Array.isArray(raw.versions)
    ? raw.versions.map(normalizeVersion).filter((item): item is CommunityPublishedVersion => Boolean(item))
    : [];
  if (!versions.length) return null;
  const sourceRaw = isObject(raw.source) ? raw.source : undefined;
  const source = sourceRaw && (sourceRaw.kind === "assistant" || sourceRaw.kind === "group") && typeof sourceRaw.id === "string" && sourceRaw.id
    ? { kind: sourceRaw.kind as "assistant" | "group", id: sourceRaw.id, name: clip(sourceRaw.name, 80) || sourceRaw.id }
    : undefined;
  const meta = normalizeMeta(raw.meta);
  return {
    id,
    name: clip(raw.name, 80) || id,
    kind,
    ...(source ? { source } : {}),
    repo: clip(raw.repo, 140),
    versions,
    ...(meta ? { meta } : {}),
    ...(typeof raw.updatedAt === "string" && raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
  };
}

/** 读发布账本：文件缺失或坏了就当空账本，不让一个坏 JSON 把作者管理整个挡住。 */
export function readPublishedLedger(home: string): CommunityPublishedLedger {
  const path = communityPublishedFile(home);
  try {
    if (!existsSync(path)) return { version: 1, published: [] };
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isObject(parsed) || !Array.isArray(parsed.published)) return { version: 1, published: [] };
    const published: CommunityPublishedRecord[] = [];
    const seen = new Set<string>();
    for (const raw of parsed.published) {
      const record = normalizeRecord(raw);
      if (!record) continue;
      const key = record.id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      published.push(record);
    }
    return { version: 1, published };
  } catch {
    return { version: 1, published: [] };
  }
}

/** 原子写发布账本：先写临时文件再 rename，权限 0600。 */
export function writePublishedLedger(home: string, ledger: CommunityPublishedLedger): void {
  const path = communityPublishedFile(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const body = `${JSON.stringify({ version: 1, published: ledger.published.slice(-COMMUNITY_PUBLISHED_MAX) }, null, 2)}\n`;
  if (Buffer.byteLength(body, "utf8") > COMMUNITY_PUBLISHED_MAX_BYTES) {
    throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("发布账本太大了，先清理旧记录。"));
  }
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temp, body, { mode: 0o600 });
    renameSyncWithRetry(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** 按 id（不区分大小写）找本地发布记录。 */
export function publishedRecord(home: string, id: string): CommunityPublishedRecord | undefined {
  const key = id.trim().toLowerCase();
  if (!key) return undefined;
  return readPublishedLedger(home).published.find((record) => record.id.toLowerCase() === key);
}

/** 作者身份以本地账本为准：不在账本里的 id 一律拒绝（不以 author.name 匹配）。 */
export function requirePublishedRecord(home: string, id: string): CommunityPublishedRecord {
  const record = publishedRecord(home, id);
  if (!record) throw new CommunityError(403, COMMUNITY_ERROR_CODES.notOwner, t("这个包不是你的：只能管理本机发布过的包。"));
  return record;
}

export interface RecordPublishInput {
  id: string;
  name: string;
  kind: CommunityKind;
  source?: { kind: "assistant" | "group"; id: string; name: string };
  repo: string;
  version: CommunityPublishedVersion;
  meta?: CommunityPublishedMeta;
}

/** 发布成功后记一笔：同 id 归并，同版本覆盖（重试幂等）。 */
export function recordPublished(home: string, input: RecordPublishInput): void {
  const ledger = readPublishedLedger(home);
  const key = input.id.toLowerCase();
  let record = ledger.published.find((item) => item.id.toLowerCase() === key);
  if (!record) {
    record = {
      id: input.id,
      name: input.name,
      kind: input.kind,
      ...(input.source ? { source: input.source } : {}),
      repo: input.repo,
      versions: [],
    };
    ledger.published.push(record);
  }
  record.name = input.name;
  record.kind = input.kind;
  record.repo = input.repo;
  if (input.source) record.source = input.source;
  if (input.meta) record.meta = { ...(record.meta ?? {}), ...stripEmpty(input.meta) };
  const index = record.versions.findIndex((item) => item.version === input.version.version);
  if (index >= 0) record.versions[index] = input.version;
  else record.versions.push(input.version);
  record.updatedAt = input.version.publishedAt;
  writePublishedLedger(home, ledger);
}

function stripEmpty(meta: CommunityPublishedMeta): CommunityPublishedMeta {
  const out: CommunityPublishedMeta = {};
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined) continue;
    if (typeof value === "string" && !value) continue;
    (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

/** 改元数据成功后同步账本（name / meta / updatedAt）。 */
export function updatePublishedMeta(home: string, id: string, patch: CommunityMinePatch, at: string): void {
  const ledger = readPublishedLedger(home);
  const record = ledger.published.find((item) => item.id.toLowerCase() === id.toLowerCase());
  if (!record) return;
  if (patch.name !== undefined) record.name = patch.name;
  const meta: CommunityPublishedMeta = { ...(record.meta ?? {}) };
  if (patch.summary !== undefined) meta.summary = patch.summary;
  if (patch.tags !== undefined) meta.tags = patch.tags;
  if (patch.author !== undefined) meta.author = patch.author;
  if (patch.category !== undefined) meta.category = patch.category;
  if (patch.license !== undefined) meta.license = patch.license;
  if (patch.sourceUrl !== undefined) {
    if (patch.sourceUrl) meta.sourceUrl = patch.sourceUrl;
    else delete meta.sourceUrl;
  }
  record.meta = meta;
  record.updatedAt = at;
  writePublishedLedger(home, ledger);
}

/** 单版本下架成功后同步账本的 lastSeenStatus。 */
export function markPublishedVersionStatus(home: string, id: string, version: string, status: CommunityStatus): void {
  const ledger = readPublishedLedger(home);
  const record = ledger.published.find((item) => item.id.toLowerCase() === id.toLowerCase());
  if (!record) return;
  const target = record.versions.find((item) => item.version === version);
  if (!target) return;
  target.lastSeenStatus = status;
  writePublishedLedger(home, ledger);
}

/**
 * 校验并规范化 PATCH /api/community/mine/:id 的请求体。
 * 只接受所有版本共有的元数据字段；版本号 / 更新日志按版本各自保留，不在这里改。
 */
export function normalizeMinePatch(raw: unknown): CommunityMinePatch {
  if (!isObject(raw)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("请求体必须是 JSON 对象。"));
  const out: CommunityMinePatch = {};
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(raw, key);
  if (has("name")) {
    const name = clip(raw.name, 40);
    if (!name) throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("名称不能为空。"));
    out.name = name;
  }
  if (has("summary")) out.summary = typeof raw.summary === "string" ? [...raw.summary.trim()].slice(0, 500).join("") : "";
  if (has("author")) out.author = clip(raw.author, 80) || "未署名";
  if (has("category")) {
    const category = communityCategoryOf(raw.category);
    if (!(COMMUNITY_CATEGORIES as readonly string[]).includes(category)) {
      throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("分类只能是：{list}。", { list: COMMUNITY_CATEGORIES.join("、") }));
    }
    out.category = category;
  }
  if (has("tags")) out.tags = communityTagsOf(raw.tags);
  if (has("license")) {
    const license = clip(raw.license, 32);
    if (!license) throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("许可证不能为空。"));
    if (!communityLicenseAllowed(license)) {
      throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("只接受允许再分发的许可证：{list}。", { list: COMMUNITY_LICENSES.join("、") }));
    }
    out.license = license;
  }
  if (has("sourceUrl")) {
    const value = typeof raw.sourceUrl === "string" ? raw.sourceUrl.trim() : "";
    if (!value) {
      out.sourceUrl = "";
    } else {
      let parsed: URL;
      try { parsed = new URL(value); } catch { throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("来源链接不是合法的网址。")); }
      if (parsed.protocol !== "https:") throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("来源链接必须是 https。"));
      out.sourceUrl = parsed.toString().slice(0, 512);
    }
  }
  if (!Object.keys(out).length) throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("没有要改的字段。"));
  return out;
}

/** 本地来源对象现在的状态：还在 / 改过名 / 已归档或删除。 */
function sourceState(runtime: HobRuntime, source: CommunityPublishedRecord["source"]): CommunityMineSource | undefined {
  if (!source) return undefined;
  if (source.kind === "group") {
    const group = runtime.store.group(source.id);
    if (group) return { ...source, state: group.name === source.name ? "ok" : "renamed", currentName: group.name };
    return { ...source, state: "missing" };
  }
  const assistant = runtime.store.assistant(source.id);
  if (assistant) return { ...source, state: assistant.name === source.name ? "ok" : "renamed", currentName: assistant.name };
  const archived = runtime.store.archivedAssistantName(source.id);
  return { ...source, state: "missing", ...(archived ? { currentName: archived } : {}) };
}

function buildMineItem(runtime: HobRuntime, record: CommunityPublishedRecord, packages: CommunityPackageVersion[] | null, stale: boolean): CommunityMineItem {
  const key = record.id.toLowerCase();
  const idx = packages ? sortCommunityVersions(packages.filter((entry) => entry.id.toLowerCase() === key)) : [];
  const latestIdx = idx.length ? pickCommunityLatest(idx) : undefined;
  const idxByVersion = new Map(idx.map((entry) => [entry.version, entry]));
  const ledgerByVersion = new Map(record.versions.map((item) => [item.version, item]));
  const drift: string[] = [];
  const versions: CommunityMineVersion[] = [];

  for (const entry of idx) {
    const local = ledgerByVersion.get(entry.version);
    if (packages) {
      if (!local) drift.push(t("索引里有 v{version}，本地发布账本里没有", { version: entry.version }));
      else if (local.sha256 !== entry.sha256) drift.push(t("v{version} 在索引里的哈希和本地发布账本不一致", { version: entry.version }));
    }
    versions.push({
      version: entry.version,
      status: entry.status,
      size: entry.size,
      sha256: entry.sha256,
      publishedAt: entry.publishedAt || local?.publishedAt || "",
      ...(local?.releaseUrl ? { releaseUrl: local.releaseUrl } : {}),
      republishable: hasExportBytes(entry.sha256),
    });
  }
  for (const local of record.versions) {
    if (idxByVersion.has(local.version)) continue;
    if (packages) drift.push(t("v{version} 在索引里找不到（可能被手工删了）", { version: local.version }));
    versions.push({
      version: local.version,
      status: local.lastSeenStatus,
      size: local.size,
      sha256: local.sha256,
      publishedAt: local.publishedAt,
      ...(local.releaseUrl ? { releaseUrl: local.releaseUrl } : {}),
      republishable: hasExportBytes(local.sha256),
    });
  }
  versions.sort((a, b) => compareCommunityVersions(a.version, b.version));

  const installs = idx.some((entry) => typeof entry.installs === "number")
    ? idx.reduce((sum, entry) => sum + (typeof entry.installs === "number" ? entry.installs : 0), 0)
    : null;

  const source = sourceState(runtime, record.source);
  return {
    id: record.id,
    name: latestIdx?.name ?? record.name,
    kind: latestIdx?.kind ?? record.kind,
    summary: latestIdx?.summary ?? record.meta?.summary ?? "",
    tags: latestIdx?.tags ?? record.meta?.tags ?? [],
    author: latestIdx?.author.name ?? record.meta?.author ?? "",
    category: latestIdx?.category ?? record.meta?.category ?? "",
    license: latestIdx?.license ?? record.meta?.license ?? "",
    ...((latestIdx?.sourceUrl ?? record.meta?.sourceUrl) ? { sourceUrl: latestIdx?.sourceUrl ?? record.meta?.sourceUrl } : {}),
    ...(source ? { source } : {}),
    versions,
    latest: latestIdx?.version ?? versions[0]?.version ?? "",
    installs,
    ...(drift.length ? { drift } : {}),
    ...(stale ? { stale: true } : {}),
  };
}

/** GET /api/community/mine：本地发布账本 ∩ 索引；索引读不到时用账本兜底并标 stale。 */
export async function authorMine(runtime: HobRuntime): Promise<CommunityMineResult> {
  const ledger = readPublishedLedger(runtime.home);
  if (!ledger.published.length) return { items: [], stale: false };
  const snapshot = await runtime.community.snapshotForAuthor();
  const stale = snapshot === null || snapshot.stale;
  const packages = snapshot?.packages ?? null;
  return {
    items: ledger.published.map((record) => buildMineItem(runtime, record, packages, stale)),
    stale,
  };
}
