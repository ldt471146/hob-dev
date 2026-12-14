// 社区索引：拉取远程 index.json（带 ETag / Last-Modified 条件请求）、缓存到 HOB_HOME、
// 断网时回退到上一次成功的目录，并在内存快照上做列表 / 详情 / 包的下载与校验。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { renameSyncWithRetry } from "./fs-retry.ts";
import { join } from "node:path";
import {
  COMMUNITY_BRANCH_DEFAULT,
  COMMUNITY_CONTENT_MAX_BYTES,
  COMMUNITY_ERROR_CODES,
  COMMUNITY_INDEX_MAX_BYTES,
  COMMUNITY_INDEX_URL_DEFAULT,
  COMMUNITY_PACKAGE_MAX_BYTES,
  COMMUNITY_REPO_DEFAULT,
  COMMUNITY_TOKEN_SECRET,
  communityVersionCompatible,
  normalizeCommunityIndex,
  pickCommunityLatest,
  queryCommunityIndex,
  sortCommunityVersions,
  type CommunityDetailResult,
  type CommunityInspection,
  type CommunityListQuery,
  type CommunityListResult,
  type CommunityPackageItem,
  type CommunityPackageVersion,
  type CommunityPackContent,
  type CommunitySettingsPatch,
  type CommunitySnapshot,
} from "../../shared/community.ts";
import { t } from "../../shared/i18n.ts";
import { communityCacheDir, communitySettingsFile } from "./config.ts";
import { CommunityError } from "./community-errors.ts";
import { BlockedAddressError, createSafeFetch, isBlockedHostLiteral, resolveHostAddresses } from "./community-net.ts";
import { summarizePack } from "./community-package.ts";
import { HOBPACK_MAX_ENTRIES, HOBPACK_MAX_UNPACKED_BYTES, packPathAllowed, packPathError } from "../../shared/hobpack.ts";
import { decodeUtf8Text } from "./hobpack-skills.ts";
import { readZip } from "./hobpack-zip.ts";
import { readSecrets } from "./secrets.ts";
import { readCurrentVersion } from "./update-check.ts";

const SETTINGS_VERSION = 1;
const CACHE_VERSION = 1;
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/;
/** 索引多久内不重复打网络（详情 / 列表共用这份内存快照）。 */
const DEFAULT_TTL_MS = 60_000;
/** 详情摘要按包哈希缓存多久。 */
const DEFAULT_INSPECTION_TTL_MS = 24 * 3600 * 1000;
const DEFAULT_TIMEOUT_MS = 20_000;
/** 包文件缓存：最多留多少个 / 多少字节（LRU 按修改时间）。 */
const ARTIFACT_CACHE_FILES = 40;
const ARTIFACT_CACHE_BYTES = 100 * 1024 * 1024;

export interface CommunitySettings {
  indexUrl: string;
  repo: string;
  branch: string;
  /** 显式允许 http:// 索引（默认 false；明文索引可被链路上的人篡改）。 */
  allowInsecureIndex: boolean;
}

interface CacheRecord {
  cacheVersion: number;
  indexUrl: string;
  etag: string;
  lastModified: string;
  fetchedAt: string;
  name: string;
  updatedAt: string;
  packages: CommunityPackageVersion[];
}

interface SnapshotState {
  record: CacheRecord;
  at: number;
  stale: boolean;
  error?: string;
}

export interface CommunityIndexOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  ttlMs?: number;
  inspectionTtlMs?: number;
  /** 允许 http://127.0.0.1 这类本机包地址（只给自测用，默认关）。 */
  allowLoopbackHttp?: boolean;
  /** 测试注入的 DNS 解析器；默认走系统 DNS。 */
  resolveHost?: (hostname: string) => Promise<string[]>;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function communityIndexUrlFor(repo: string, branch: string): string {
  return `https://raw.githubusercontent.com/${repo}/${branch}/index.json`;
}

/**
 * 索引地址校验：默认只认 https；http 需要显式打开 allowInsecureIndex。
 * 内网 / 回环地址在这里先拦字面量，域名解析结果在每次真正发请求时再核对（见 community-net.ts）。
 */
function checkIndexUrl(value: string, allowInsecureIndex: boolean, allowPrivate = false): string {
  const url = value.trim();
  if (!url) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("索引地址不能为空。"));
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("索引地址不是合法的网址。"));
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && allowInsecureIndex)) {
    throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, allowInsecureIndex
      ? t("索引地址只能是 http:// 或 https://。")
      : t("索引地址必须是 https://（http 明文索引可被中途篡改，确实要用请在设置里打开「允许 http 索引」）。"));
  }
  if (parsed.username || parsed.password) {
    throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("索引地址里不能带账号密码。"));
  }
  if (!allowPrivate && isBlockedHostLiteral(parsed.hostname)) {
    throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("索引地址不能指向内网、回环或保留地址。"));
  }
  return parsed.toString();
}

/** 读配置；文件坏了或字段不对就退回默认值，不让一个坏 JSON 把社区整个挡住。 */
export function readCommunitySettings(home: string, allowPrivate = false): CommunitySettings {
  let raw: Record<string, unknown> = {};
  const path = communitySettingsFile(home);
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
    }
  } catch { /* 用默认值 */ }
  const repo = typeof raw.repo === "string" && REPO_RE.test(raw.repo) ? raw.repo : COMMUNITY_REPO_DEFAULT;
  const branch = typeof raw.branch === "string" && BRANCH_RE.test(raw.branch) && !/^[-/]/.test(raw.branch) ? raw.branch : COMMUNITY_BRANCH_DEFAULT;
  const allowInsecureIndex = raw.allowInsecureIndex === true;
  let indexUrl = COMMUNITY_INDEX_URL_DEFAULT;
  if (typeof raw.indexUrl === "string" && raw.indexUrl.trim()) {
    try { indexUrl = checkIndexUrl(raw.indexUrl, allowInsecureIndex, allowPrivate); } catch { indexUrl = communityIndexUrlFor(repo, branch); }
  } else {
    indexUrl = communityIndexUrlFor(repo, branch);
  }
  return { indexUrl, repo, branch, allowInsecureIndex };
}

/** 保存配置：令牌不在这个文件里（见 secrets.json），这里只有地址、仓库和分支。 */
export function saveCommunitySettings(home: string, patch: CommunitySettingsPatch, allowPrivate = false): CommunitySettings {
  const current = readCommunitySettings(home, allowPrivate);
  const next: CommunitySettings = { ...current };
  if (patch.repo !== undefined) {
    const repo = patch.repo.trim();
    if (!REPO_RE.test(repo)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("仓库要写成 主人/仓库名。"));
    next.repo = repo;
  }
  if (patch.branch !== undefined) {
    const branch = patch.branch.trim();
    if (!BRANCH_RE.test(branch) || /^[-/]/.test(branch) || branch.includes("..")) {
      throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("分支名不合法。"));
    }
    next.branch = branch;
  }
  if (patch.allowInsecureIndex !== undefined) next.allowInsecureIndex = patch.allowInsecureIndex === true;
  if (patch.indexUrl !== undefined) next.indexUrl = checkIndexUrl(patch.indexUrl, next.allowInsecureIndex, allowPrivate);
  else if (patch.repo !== undefined || patch.branch !== undefined) next.indexUrl = communityIndexUrlFor(next.repo, next.branch);
  // 关掉开关时现有地址也必须过一遍校验，别留下一个 http 地址继续用
  else next.indexUrl = checkIndexUrl(next.indexUrl, next.allowInsecureIndex, allowPrivate);
  mkdirSync(join(home, "system"), { recursive: true });
  const path = communitySettingsFile(home);
  // 保留手工配的快照保留策略等未知字段（save 只改自己管的几个键）
  let extra: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const { indexUrl: _indexUrl, repo: _repo, branch: _branch, allowInsecureIndex: _allow, settingsVersion: _version, ...rest } = raw as Record<string, unknown>;
      extra = rest;
    }
  } catch { /* 没有或坏了就不保留 */ }
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify({ ...extra, settingsVersion: SETTINGS_VERSION, ...next }, null, 2)}\n`, { mode: 0o600 });
    renameSyncWithRetry(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
  return next;
}

/** 投稿用的 GitHub 令牌：只从 secrets.json 读，不回显、不写日志。 */
export function communityToken(home: string): string {
  try {
    return readSecrets(home)[COMMUNITY_TOKEN_SECRET] ?? "";
  } catch {
    return "";
  }
}

function isLoopback(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "::1" || hostname === "localhost";
}

/** 包地址只接受 https；本机回环的 http 要显式打开开关（自测用）。 */
function checkArtifactUrl(value: string, allowLoopbackHttp: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new CommunityError(502, COMMUNITY_ERROR_CODES.artifactUnavailable, t("包的下载地址无效。"));
  }
  if (parsed.username || parsed.password) throw new CommunityError(502, COMMUNITY_ERROR_CODES.artifactUnavailable, t("包的下载地址里不能带账号密码。"));
  if (parsed.protocol === "https:") return parsed;
  if (parsed.protocol === "http:" && allowLoopbackHttp && isLoopback(parsed.hostname)) return parsed;
  throw new CommunityError(502, COMMUNITY_ERROR_CODES.artifactUnavailable, t("包的下载地址必须是 https。"));
}

/** 按实际读入的字节限量读响应体，超了立刻中止（不信 content-length）。 */
async function readLimitedBody(response: Response, limit: number, what: string): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > limit) {
    throw new CommunityError(413, COMMUNITY_ERROR_CODES.tooLarge, t("{what}超过 {limit} 字节。", { what, limit }));
  }
  if (!response.body) return new Uint8Array(await response.arrayBuffer());
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new CommunityError(413, COMMUNITY_ERROR_CODES.tooLarge, t("{what}超过 {limit} 字节。", { what, limit }));
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

export class CommunityIndex {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly inspectionTtlMs: number;
  private readonly allowLoopbackHttp: boolean;
  private readonly safeFetch: (url: string | URL, request: Parameters<ReturnType<typeof createSafeFetch>>[1]) => Promise<Response>;
  private state?: SnapshotState;
  private pending?: Promise<SnapshotState>;
  private readonly inspections = new Map<string, { at: number; value: CommunityInspection }>();

  constructor(readonly home: string, options: CommunityIndexOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.inspectionTtlMs = options.inspectionTtlMs ?? DEFAULT_INSPECTION_TTL_MS;
    this.allowLoopbackHttp = options.allowLoopbackHttp ?? false;
    this.safeFetch = createSafeFetch({
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      resolveHost: options.resolveHost ?? resolveHostAddresses,
    });
  }

  settings(): CommunitySettings {
    return readCommunitySettings(this.home, this.allowLoopbackHttp);
  }

  saveSettings(patch: CommunitySettingsPatch): CommunitySettings {
    const previous = this.settings();
    const next = saveCommunitySettings(this.home, patch, this.allowLoopbackHttp);
    if (next.indexUrl !== previous.indexUrl) this.invalidate();
    return next;
  }

  /** 丢掉内存快照：下次请求重新拉（投稿 / 下架之后用）。 */
  invalidate(): void {
    this.state = undefined;
  }

  /** 当前内存里那份快照的状态（还没有拉过就是 null）。 */
  currentSnapshot(): CommunitySnapshot | null {
    return this.state ? this.snapshotView(this.state) : null;
  }

  private cacheFile(): string {
    return join(communityCacheDir(this.home), "index-cache.json");
  }

  private artifactsDir(): string {
    return join(communityCacheDir(this.home), "artifacts");
  }

  private artifactPath(sha256: string): string {
    return join(this.artifactsDir(), `${sha256}.hobpack`);
  }

  private readCache(): CacheRecord | null {
    try {
      const raw = JSON.parse(readFileSync(this.cacheFile(), "utf8")) as CacheRecord;
      if (!raw || raw.cacheVersion !== CACHE_VERSION || typeof raw.indexUrl !== "string" || !Array.isArray(raw.packages)) return null;
      return raw;
    } catch {
      return null;
    }
  }

  private writeCache(record: CacheRecord): void {
    const dir = communityCacheDir(this.home);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = this.cacheFile();
    const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
      renameSyncWithRetry(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  private snapshotView(state: SnapshotState): CommunitySnapshot {
    return {
      indexUrl: state.record.indexUrl,
      name: state.record.name,
      updatedAt: state.record.updatedAt,
      fetchedAt: state.record.fetchedAt,
      stale: state.stale,
      ...(state.error ? { error: state.error } : {}),
      count: state.record.packages.length,
    };
  }

  /** 取目录快照：内存 → 缓存（条件请求）→ 远程；远程失败就回退缓存并标 stale。 */
  async snapshot(options: { force?: boolean } = {}): Promise<SnapshotState> {
    const settings = this.settings();
    const at = this.now();
    if (!options.force && this.state && this.state.record.indexUrl === settings.indexUrl && at - this.state.at < this.ttlMs) return this.state;
    if (this.pending) return this.pending;
    this.pending = this.pull(settings, at).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async pull(settings: CommunitySettings, at: number): Promise<SnapshotState> {
    const cached = this.readCache();
    const usable = cached && cached.indexUrl === settings.indexUrl ? cached : null;
    const headers: Record<string, string> = { accept: "application/json" };
    if (usable?.etag) headers["if-none-match"] = usable.etag;
    else if (usable?.lastModified) headers["if-modified-since"] = usable.lastModified;
    try {
      // 逐跳校验（重定向到内网会被拒），并共享一个超时预算
      const response = await this.safeFetch(settings.indexUrl, {
        headers,
        timeoutMs: this.timeoutMs,
        allowInsecure: settings.allowInsecureIndex,
        // 只给自测：HOB_COMMUNITY_ALLOW_LOOPBACK_HTTP=1 时允许回环 / 内网索引
        allowPrivate: this.allowLoopbackHttp,
      });
      if (response.status === 304 && usable) {
        const record: CacheRecord = { ...usable, fetchedAt: new Date(at).toISOString() };
        this.writeCache(record);
        this.state = { record, at, stale: false };
        return this.state;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = await readLimitedBody(response, COMMUNITY_INDEX_MAX_BYTES, t("索引文件"));
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      const normalized = normalizeCommunityIndex(parsed);
      const record: CacheRecord = {
        cacheVersion: CACHE_VERSION,
        indexUrl: settings.indexUrl,
        etag: response.headers.get("etag") ?? "",
        lastModified: response.headers.get("last-modified") ?? "",
        fetchedAt: new Date(at).toISOString(),
        name: normalized.name,
        updatedAt: normalized.updatedAt,
        packages: normalized.packages,
      };
      this.writeCache(record);
      this.state = { record, at, stale: false };
      return this.state;
    } catch (error) {
      // 索引太大、JSON 坏了、网络断了都算这次拉取失败：有缓存就用缓存
      const message = reason(error);
      if (usable) {
        this.state = { record: usable, at, stale: true, error: message };
        return this.state;
      }
      this.state = undefined;
      throw new CommunityError(502, COMMUNITY_ERROR_CODES.indexUnavailable, t("读不到社区索引：{error}", { error: message }));
    }
  }

  /**
   * 作者管理用：拿当前索引快照里的全部版本（索引读不到、也没有缓存时返回 null，由调用方用本地账本兜底）。
   * 不抛错：断网不是作者管理页的致命错误。
   */
  async snapshotForAuthor(): Promise<{ packages: CommunityPackageVersion[]; stale: boolean } | null> {
    try {
      const state = await this.snapshot();
      return { packages: state.record.packages, stale: state.stale };
    } catch {
      return null;
    }
  }

  async list(query: CommunityListQuery): Promise<CommunityListResult> {
    const state = await this.snapshot();
    const currentVersion = readCurrentVersion();
    const result = queryCommunityIndex(state.record.packages, query, {
      currentVersion,
      includeWithdrawn: query.includeWithdrawn === true,
    });
    return { ...result, snapshot: this.snapshotView(state), currentVersion };
  }

  /** 同一个 id 的全部版本（新的在前）；没有就 404。 */
  async versions(id: string): Promise<{ versions: CommunityPackageVersion[]; state: SnapshotState }> {
    const state = await this.snapshot();
    const versions = sortCommunityVersions(state.record.packages.filter((entry) => entry.id.toLowerCase() === id.toLowerCase()));
    if (!versions.length) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, t("社区里没有这个包。"));
    return { versions, state };
  }

  async detail(id: string): Promise<CommunityDetailResult> {
    const { versions, state } = await this.versions(id);
    const currentVersion = readCurrentVersion();
    const latest = pickCommunityLatest(versions)!;
    const item: CommunityPackageItem = {
      ...latest,
      versionCount: versions.length,
      compatible: communityVersionCompatible(latest.minHobVersion, currentVersion),
    };
    const inspection: CommunityInspection = latest.status === "published"
      ? await this.inspect(latest)
      : { available: false, error: t("这个版本已下架，不能再读取包内容。") };
    return { item, versions, inspection, snapshot: this.snapshotView(state), currentVersion };
  }

  /** 详情摘要：按包哈希缓存 24 小时；失败不缓存，也不让整个详情挂掉。 */
  async inspect(entry: CommunityPackageVersion): Promise<CommunityInspection> {
    const cached = this.inspections.get(entry.sha256);
    const at = this.now();
    if (cached && at - cached.at < this.inspectionTtlMs) return cached.value;
    try {
      const bytes = await this.download(entry);
      const value = summarizePack(bytes);
      this.inspections.set(entry.sha256, { at, value });
      return value;
    } catch (error) {
      if (error instanceof CommunityError) return { available: false, error: error.message };
      return { available: false, error: t("读不出包内容：{error}", { error: reason(error) }) };
    }
  }

  /**
   * 按需读包内一个文本文件（设计 §3.4）：只允许白名单里的路径、无 ..，单次最多 32 KiB。
   * 包字节走 download 的磁盘缓存，不重复下载；非文本返回 415。
   */
  async content(entry: CommunityPackageVersion, path: string): Promise<CommunityPackContent> {
    const trimmed = path.trim();
    if (!trimmed) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("缺少 path 参数。"));
    if (trimmed.includes("..") || packPathError(trimmed) || !packPathAllowed(trimmed)) {
      throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("不允许读取这个包内路径。"));
    }
    const bytes = await this.download(entry);
    let entries: ReturnType<typeof readZip>;
    try {
      entries = readZip(bytes, { maxEntries: HOBPACK_MAX_ENTRIES, maxUnpackedBytes: HOBPACK_MAX_UNPACKED_BYTES, maxEntryBytes: HOBPACK_MAX_UNPACKED_BYTES });
    } catch (error) {
      throw new CommunityError(500, COMMUNITY_ERROR_CODES.failed, t("读不出包内容：{error}", { error: reason(error) }));
    }
    const data = entries.find((item) => item.path === trimmed)?.data;
    if (!data) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, t("包里没有这个文件。"));
    const text = decodeUtf8Text(data, trimmed);
    if (text === null) throw new CommunityError(415, COMMUNITY_ERROR_CODES.badRequest, t("这个文件不是文本，不能在线查看。"));
    const full = Buffer.from(text, "utf8");
    if (full.byteLength <= COMMUNITY_CONTENT_MAX_BYTES) {
      return { path: trimmed, sha256: sha256Hex(data), text, truncated: false };
    }
    // 按 UTF-8 字节截断，不切坏多字节字符
    let bytesUsed = 0;
    let cut = "";
    for (const char of text) {
      const size = Buffer.byteLength(char, "utf8");
      if (bytesUsed + size > COMMUNITY_CONTENT_MAX_BYTES) break;
      cut += char;
      bytesUsed += size;
    }
    return { path: trimmed, sha256: sha256Hex(data), text: cut, truncated: true };
  }

  /** 找到要安装的那条记录：默认取最新的已发布版本。 */
  async resolve(id: string, version?: string): Promise<{ entry: CommunityPackageVersion; state: SnapshotState }> {
    const { versions, state } = await this.versions(id);
    if (version) {
      const exact = versions.find((entry) => entry.version === version);
      if (!exact) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, t("社区里没有这个版本。"));
      if (exact.status !== "published") throw new CommunityError(410, COMMUNITY_ERROR_CODES.withdrawn, t("这个版本已下架，不能安装。"));
      return { entry: exact, state };
    }
    const latest = pickCommunityLatest(versions)!;
    if (latest.status !== "published") throw new CommunityError(410, COMMUNITY_ERROR_CODES.withdrawn, t("这个包已下架，不能安装。"));
    return { entry: latest, state };
  }

  /** 下载并校验包字节：先看本地缓存，再下载，大小和 SHA-256 都要和索引一致。 */
  async download(entry: CommunityPackageVersion): Promise<Uint8Array> {
    const path = this.artifactPath(entry.sha256);
    if (existsSync(path)) {
      try {
        const cached = readFileSync(path);
        if ((!entry.size || cached.byteLength === entry.size) && sha256Hex(cached) === entry.sha256) return cached;
      } catch { /* 读不出来就重新下 */ }
      rmSync(path, { force: true });
    }
    if (entry.size > COMMUNITY_PACKAGE_MAX_BYTES) throw new CommunityError(413, COMMUNITY_ERROR_CODES.tooLarge, t("包太大了，最多 10 MiB。"));
    const url = checkArtifactUrl(entry.downloadUrl, this.allowLoopbackHttp);
    let response: Response;
    try {
      response = await this.safeFetch(url.toString(), {
        headers: { accept: "application/zip, application/octet-stream" },
        timeoutMs: this.timeoutMs * 3,
        // 只有显式打开自测开关时才允许回环 http 包地址（与 checkArtifactUrl 同一条件）
        allowInsecure: this.allowLoopbackHttp,
        allowPrivate: this.allowLoopbackHttp,
      });
    } catch (error) {
      if (error instanceof BlockedAddressError) throw new CommunityError(502, COMMUNITY_ERROR_CODES.artifactUnavailable, t("包的下载地址不能指向内网、回环或保留地址。"));
      throw new CommunityError(502, COMMUNITY_ERROR_CODES.artifactUnavailable, t("包下载失败：{error}", { error: reason(error) }));
    }
    if (!response.ok) throw new CommunityError(502, COMMUNITY_ERROR_CODES.artifactUnavailable, t("包下载失败（HTTP {status}）。", { status: response.status }));
    // 跳转后的最终地址也要过一遍协议检查（GitHub Release 附件会跳到 objects.githubusercontent.com）
    if (response.url) checkArtifactUrl(response.url, this.allowLoopbackHttp);
    const limit = Math.min(COMMUNITY_PACKAGE_MAX_BYTES, entry.size || COMMUNITY_PACKAGE_MAX_BYTES);
    const bytes = await readLimitedBody(response, limit, t("包文件"));
    if (entry.size && bytes.byteLength !== entry.size) {
      throw new CommunityError(422, COMMUNITY_ERROR_CODES.hashMismatch, t("包大小和索引不一致（索引 {expected} 字节，实际 {actual} 字节），已拒绝。", { expected: entry.size, actual: bytes.byteLength }));
    }
    const actual = sha256Hex(bytes);
    if (actual !== entry.sha256) {
      throw new CommunityError(422, COMMUNITY_ERROR_CODES.hashMismatch, t("包的 SHA-256 和索引不一致，已拒绝。"));
    }
    mkdirSync(this.artifactsDir(), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, bytes, { mode: 0o600 });
      renameSyncWithRetry(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
    this.pruneArtifacts(entry.sha256);
    return bytes;
  }

  /** 包缓存按修改时间留最近的若干个；正在用的那份不删。 */
  private pruneArtifacts(keep: string): void {
    const dir = this.artifactsDir();
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    const files = names
      .map((name) => {
        const path = join(dir, name);
        try { return { name, path, size: statSync(path).size, mtime: statSync(path).mtimeMs }; } catch { return null; }
      })
      .filter((file): file is { name: string; path: string; size: number; mtime: number } => Boolean(file))
      .sort((a, b) => b.mtime - a.mtime);
    let total = 0;
    for (const [index, file] of files.entries()) {
      total += file.size;
      if (index < ARTIFACT_CACHE_FILES && total <= ARTIFACT_CACHE_BYTES) continue;
      if (file.name === `${keep}.hobpack`) continue;
      rmSync(file.path, { force: true });
    }
  }
}
