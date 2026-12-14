// 一键投稿：把本地导出的 .hobpack 传到用户自己的索引仓库（Release 附件）并更新 index.json；
// 下架则把索引里对应条目的 status 改成 withdrawn。令牌只从 secrets.json 读，不进日志和返回体。
import { createHash } from "node:crypto";
import {
  COMMUNITY_CATEGORIES,
  COMMUNITY_ERROR_CODES,
  COMMUNITY_LICENSES,
  COMMUNITY_PACKAGE_MAX_BYTES,
  communityCategoryOf,
  communityIdFromName,
  communityIdValid,
  communityLicenseAllowed,
  communityScanAck,
  communityTagsOf,
  normalizeCommunityIndex,
  type CommunityInspection,
  type CommunityMineEditResult,
  type CommunityMinePatch,
  type CommunityPackageVersion,
  type CommunityPublishMetadata,
  type CommunityPublishPreview,
  type CommunityPublishPreviewRequest,
  type CommunityPublishRequest,
  type CommunityPublishResult,
  type CommunityScanHit,
  type CommunityVersionWithdrawResult,
  type CommunityWithdrawResult,
} from "../../shared/community.ts";
import { t } from "../../shared/i18n.ts";
import { isSemver } from "../../shared/plugin-version.ts";
import {
  markPublishedVersionStatus,
  normalizeMinePatch,
  recordPublished,
  requirePublishedRecord,
  updatePublishedMeta,
} from "./community-author.ts";
import { CommunityError } from "./community-errors.ts";
import { communityToken, type CommunityIndex } from "./community-index.ts";
import { summarizePack } from "./community-package.ts";
import { publicTextSections, scanPackForPublish } from "./community-publish-scan.ts";
import { takeExport } from "./hobpack-export.ts";

const API_BASE_DEFAULT = "https://api.github.com";
const UPLOAD_BASE_DEFAULT = "https://uploads.github.com";
const INDEX_PATH = "index.json";
/** 索引写入撞上并发（409）时最多重试几次；退避毫秒数（每次加一点抖动）。 */
const INDEX_RETRY_MAX = 3;
const INDEX_RETRY_DELAYS_MS = [300, 900, 2000];
const DEFAULT_TIMEOUT_MS = 20_000;
const UPLOAD_TIMEOUT_MS = 120_000;
const DEFAULT_INDEX_NAME = "Hob 社区";
/** 发布预览发出的 ackToken 在服务端保留多久。 */
const ACK_TTL_MS = 30 * 60 * 1000;
const MAX_ACKS = 64;

interface PendingAck {
  packageSha256: string;
  codes: string[];
  expiresAt: number;
}

interface GitHubOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  uploadTimeoutMs?: number;
  /** 本机助手名字：用于发布前扫描「提到了其他助手」（scope: publish）。 */
  localAssistantNames?: () => string[];
  /** GitHub API / 上传地址：默认走真 GitHub，自测时指到本地 mock。 */
  apiBase?: string;
  uploadBase?: string;
  /** 409 重试的退避毫秒数（测试里可以调小）。 */
  retryDelaysMs?: number[];
}

interface RemoteIndex {
  /** 仓库里 index.json 的 blob sha（新建文件时是空串）。 */
  sha: string;
  /** 原样保留的顶层文档，写回时不丢未知字段。 */
  doc: Record<string, unknown>;
  /** 原样的 packages 数组。 */
  rawPackages: unknown[];
  /** 规范化后的记录，只用来做判断。 */
  packages: CommunityPackageVersion[];
}

interface GitHubRelease {
  id: number;
  html_url: string;
  tag_name: string;
}

interface GitHubAsset {
  id: number;
  name: string;
  browser_download_url: string;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

export class CommunityPublisher {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly uploadTimeoutMs: number;
  private readonly localAssistantNames?: () => string[];
  private readonly apiBase: string;
  private readonly uploadBase: string;
  private readonly retryDelaysMs: number[];
  /** 服务端记的 ackToken（短期过期）：只有本机预览发出的令牌才能通过。 */
  private readonly acks = new Map<string, PendingAck>();
  /** 进程内互斥：publish / withdraw / edit / 单版本下架共用一条 Promise 链，避免本机并发自己踩自己。 */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly home: string, private readonly index: CommunityIndex, options: GitHubOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS;
    this.localAssistantNames = options.localAssistantNames;
    this.apiBase = (options.apiBase ?? process.env.HOB_COMMUNITY_GITHUB_API ?? API_BASE_DEFAULT).replace(/\/+$/, "");
    this.uploadBase = (options.uploadBase ?? process.env.HOB_COMMUNITY_GITHUB_UPLOAD ?? UPLOAD_BASE_DEFAULT).replace(/\/+$/, "");
    this.retryDelaysMs = options.retryDelaysMs ?? INDEX_RETRY_DELAYS_MS;
  }

  /** 串行执行写操作（本机并发：第二个等第一个做完）。 */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // ---------- 投稿 ----------

  /** 发布前预览：对将要发布的同一份字节跑摘要 + 扫描，返回「别人会看到什么」和 ackToken。 */
  async preview(request: CommunityPublishPreviewRequest): Promise<CommunityPublishPreview> {
    const { bytes } = this.resolveBytes(request);
    if (bytes.byteLength > COMMUNITY_PACKAGE_MAX_BYTES) throw new CommunityError(413, COMMUNITY_ERROR_CODES.tooLarge, t("包太大了，最多 10 MiB。"));
    const packageSha256 = sha256Hex(bytes);
    let inspection: CommunityInspection;
    try {
      inspection = summarizePack(bytes);
    } catch (error) {
      throw new CommunityError(422, COMMUNITY_ERROR_CODES.metadata, t("这个包不能投稿：{error}", { error: reason(error) }));
    }
    const kind = inspection.kind;
    if (kind !== "assistant" && kind !== "group") throw new CommunityError(422, COMMUNITY_ERROR_CODES.metadata, t("这个包的类型不对。"));
    const { hits, counts } = scanPackForPublish(bytes, { foreignNames: this.foreignNames(inspection) });
    const codes = [...new Set(hits.map((hit) => hit.code))].sort();
    const ackToken = communityScanAck(packageSha256, codes);
    const expiresAt = this.now() + ACK_TTL_MS;
    this.sweepAcks();
    while (this.acks.size >= MAX_ACKS) {
      const oldest = [...this.acks.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt)[0];
      if (!oldest) break;
      this.acks.delete(oldest[0]);
    }
    this.acks.set(ackToken, { packageSha256, codes, expiresAt });
    const { sections, truncated } = publicTextSections(bytes, inspection);
    return {
      packageSha256,
      size: bytes.byteLength,
      kind,
      inspection,
      hits,
      counts,
      ackToken,
      blocked: counts.block > 0,
      publicText: sections,
      publicTextTruncated: truncated,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  async publish(request: CommunityPublishRequest): Promise<CommunityPublishResult> {
    return this.enqueue(() => this.publishNow(request));
  }

  private async publishNow(request: CommunityPublishRequest): Promise<CommunityPublishResult> {
    const settings = this.index.settings();
    const token = this.requireToken();
    const { bytes, source } = this.resolveBytes(request);
    if (bytes.byteLength > COMMUNITY_PACKAGE_MAX_BYTES) throw new CommunityError(413, COMMUNITY_ERROR_CODES.tooLarge, t("包太大了，最多 10 MiB。"));
    const sha256 = sha256Hex(bytes);
    let pack;
    try {
      pack = summarizePack(bytes);
    } catch (error) {
      throw new CommunityError(422, COMMUNITY_ERROR_CODES.metadata, t("这个包不能投稿：{error}", { error: reason(error) }));
    }
    const kind = pack.kind;
    if (kind !== "assistant" && kind !== "group") throw new CommunityError(422, COMMUNITY_ERROR_CODES.metadata, t("这个包的类型不对。"));
    const meta = this.normalizeMetadata(request.metadata, {
      name: pack.name ?? "",
      summary: pack.description ?? "",
      author: pack.author ?? "",
      version: pack.version ?? "",
    });
    const id = meta.id ?? communityIdFromName(meta.name);
    if (!communityIdValid(id)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("包标识只能用字母、数字、点、横线和下划线，最多 64 个字符。"));

    // 扫描闸门：不信客户端，自己把这份字节重扫一遍，再核对逐条确认令牌。
    const scan = scanPackForPublish(bytes, { foreignNames: this.foreignNames(pack) });
    this.verifyScanAck(sha256, scan.hits, scan.counts, request.metadata?.scanAck);

    const ledgerVersionBase = {
      version: meta.version,
      sha256,
      size: bytes.byteLength,
      releaseTag: `${id}-v${meta.version}`,
      publishedAt: new Date(this.now()).toISOString(),
      lastSeenStatus: "published" as const,
    };
    const ledgerMeta = {
      summary: meta.summary,
      tags: meta.tags,
      author: meta.author,
      category: meta.category,
      license: meta.license,
      ...(meta.sourceUrl ? { sourceUrl: meta.sourceUrl } : {}),
    };

    // 预检查（只为幂等和快速失败，不作为并发下的最终判断——最终判断在 updateIndex 的 mutate 里）
    const remote = await this.readIndex(token, settings.repo, settings.branch);
    const sameId = remote.packages.filter((entry) => entry.id.toLowerCase() === id.toLowerCase());
    if (sameId.length && sameId[0]!.kind !== kind) {
      throw new CommunityError(409, COMMUNITY_ERROR_CODES.idConflict, t("这个包标识已经被另一类包占用了。"));
    }
    const sameVersion = sameId.find((entry) => entry.version === meta.version);
    if (sameVersion) {
      if (sameVersion.status !== "published") {
        throw new CommunityError(409, COMMUNITY_ERROR_CODES.versionConflict, t("版本 {version} 已经下架，同一个版本号不能再发布；请把版本号改大。", { version: meta.version }));
      }
      if (sameVersion.sha256 === sha256) {
        recordPublished(this.home, { id, name: meta.name, kind, ...(source ? { source } : {}), repo: settings.repo, version: ledgerVersionBase, meta: ledgerMeta });
        return {
          id,
          version: meta.version,
          kind,
          sha256,
          size: bytes.byteLength,
          downloadUrl: sameVersion.downloadUrl,
          alreadyPublished: true,
          entry: sameVersion,
        };
      }
      throw new CommunityError(409, COMMUNITY_ERROR_CODES.versionConflict, t("版本 {version} 已经发布过了，同一个版本号不能换包内容；请把版本号改大。", { version: meta.version }));
    }

    const nowIso = ledgerVersionBase.publishedAt;
    const tag = ledgerVersionBase.releaseTag;
    const release = await this.ensureRelease(token, settings.repo, tag, `${meta.name} ${meta.version}`, meta.releaseNotes ?? "");
    const asset = await this.uploadAsset(token, settings.repo, release.id, `${id}-${meta.version}.hobpack`, bytes);

    const entry: CommunityPackageVersion = {
      id,
      kind,
      name: meta.name,
      summary: meta.summary,
      author: { name: meta.author || "未署名" },
      version: meta.version,
      category: meta.category,
      tags: meta.tags,
      downloadUrl: asset.browser_download_url,
      size: bytes.byteLength,
      sha256,
      minHobVersion: pack.minHobVersion ?? "",
      license: meta.license,
      status: "published",
      publishedAt: nowIso,
      updatedAt: nowIso,
      installs: null,
      ...(meta.sourceUrl ? { sourceUrl: meta.sourceUrl } : {}),
      ...(meta.releaseNotes ? { releaseNotes: meta.releaseNotes } : {}),
    };

    // 校验在 mutate 里、对刚读到的索引做：409 重读后再判断一次，同 (id, version) 不会写进两条不同哈希的记录
    const outcome = await this.updateIndex<{ alreadyPublished: boolean; entry: CommunityPackageVersion }>(
      token,
      settings.repo,
      settings.branch,
      (packages, _doc, fresh) => {
        const freshSameId = fresh.packages.filter((item) => item.id.toLowerCase() === id.toLowerCase());
        if (freshSameId.length && freshSameId[0]!.kind !== kind) {
          throw new CommunityError(409, COMMUNITY_ERROR_CODES.idConflict, t("这个包标识已经被另一类包占用了。"));
        }
        const conflict = freshSameId.find((item) => item.version === meta.version);
        if (conflict) {
          if (conflict.status !== "published") {
            throw new CommunityError(409, COMMUNITY_ERROR_CODES.versionConflict, t("版本 {version} 已经下架，同一个版本号不能再发布；请把版本号改大。", { version: meta.version }));
          }
          if (conflict.sha256 === sha256) return { packages, result: { alreadyPublished: true, entry: conflict }, skipWrite: true };
          throw new CommunityError(409, COMMUNITY_ERROR_CODES.versionConflict, t("版本 {version} 已经发布过了，同一个版本号不能换包内容；请把版本号改大。", { version: meta.version }));
        }
        const kept = packages.filter((item) => !(isObject(item) && typeof item.id === "string" && item.id.toLowerCase() === id.toLowerCase() && item.version === meta.version));
        return {
          packages: [...kept, entry],
          result: { alreadyPublished: false, entry },
          verify: (after) => {
            const written = after.packages.filter((item) => item.id.toLowerCase() === id.toLowerCase() && item.version === meta.version);
            if (written.length !== 1 || written[0]!.sha256 !== sha256) {
              throw new CommunityError(409, COMMUNITY_ERROR_CODES.indexConflict, t("索引写完后校验没通过：这个版本没有唯一写入，请刷新索引后再试。"));
            }
          },
        };
      },
      `community: publish ${id} ${meta.version}`,
    );

    recordPublished(this.home, {
      id,
      name: meta.name,
      kind,
      ...(source ? { source } : {}),
      repo: settings.repo,
      version: { ...ledgerVersionBase, releaseId: release.id, assetId: asset.id, releaseUrl: release.html_url },
      meta: ledgerMeta,
    });

    this.index.invalidate();
    const snapshot = await this.index.snapshot({ force: true }).then(() => this.index.currentSnapshot()).catch(() => null);
    return {
      id,
      version: meta.version,
      kind,
      sha256,
      size: bytes.byteLength,
      downloadUrl: outcome.entry.downloadUrl,
      releaseUrl: release.html_url,
      alreadyPublished: outcome.alreadyPublished,
      entry: outcome.entry,
      ...(snapshot ? { snapshot } : {}),
    };
  }

  // ---------- 下架 ----------

  async withdraw(id: string): Promise<CommunityWithdrawResult> {
    return this.enqueue(() => this.withdrawNow(id));
  }

  private async withdrawNow(id: string): Promise<CommunityWithdrawResult> {
    const settings = this.index.settings();
    const token = this.requireToken();
    if (!communityIdValid(id)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("包标识不合法。"));
    const remote = await this.readIndex(token, settings.repo, settings.branch);
    const matches = remote.rawPackages.filter((item) => isObject(item) && typeof item.id === "string" && item.id.toLowerCase() === id.toLowerCase());
    if (!matches.length) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, t("索引里没有这个包。"));
    const versions = matches.flatMap((item) => (isObject(item) && typeof item.version === "string" ? [item.version] : []));
    const pending = matches.some((item) => isObject(item) && item.status !== "withdrawn");
    if (!pending) return { id, status: "withdrawn", versions, alreadyWithdrawn: true };
    const nowIso = new Date(this.now()).toISOString();
    await this.updateIndex<{ updated: number }>(token, settings.repo, settings.branch, (packages) => {
      let updated = 0;
      const next = packages.map((item) => {
        if (!(isObject(item) && typeof item.id === "string" && item.id.toLowerCase() === id.toLowerCase())) return item;
        updated += 1;
        return { ...item, status: "withdrawn", updatedAt: nowIso };
      });
      return {
        packages: next,
        result: { updated },
        verify: (after) => {
          const written = after.packages.filter((item) => item.id.toLowerCase() === id.toLowerCase());
          if (!written.length || written.some((item) => item.status === "published")) {
            throw new CommunityError(409, COMMUNITY_ERROR_CODES.indexConflict, t("索引写完后校验没通过：下架状态没有写进去，请刷新索引后再试。"));
          }
        },
      };
    }, `community: withdraw ${id}`);
    for (const version of versions) markPublishedVersionStatus(this.home, id, version, "withdrawn");
    this.index.invalidate();
    return { id, status: "withdrawn", versions, alreadyWithdrawn: false };
  }

  // ---------- 作者管理（设计 §3.6） ----------

  /** 改元数据：只改所有版本共有的字段，版本号 / 哈希 / 状态 / 发布时间原样保留。 */
  async editMetadata(id: string, rawPatch: unknown): Promise<CommunityMineEditResult> {
    return this.enqueue(() => this.editMetadataNow(id, rawPatch));
  }

  private async editMetadataNow(id: string, rawPatch: unknown): Promise<CommunityMineEditResult> {
    if (!communityIdValid(id)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("包标识不合法。"));
    requirePublishedRecord(this.home, id);
    const patch = normalizeMinePatch(rawPatch);
    const settings = this.index.settings();
    const token = this.requireToken();
    const nowIso = new Date(this.now()).toISOString();
    const ledgerId = requirePublishedRecord(this.home, id).id;

    const fields: Record<string, unknown> = {};
    if (patch.name !== undefined) fields.name = patch.name;
    if (patch.summary !== undefined) fields.summary = patch.summary;
    if (patch.category !== undefined) fields.category = patch.category;
    if (patch.tags !== undefined) fields.tags = patch.tags;
    if (patch.license !== undefined) fields.license = patch.license;
    if (patch.author !== undefined) fields.author = { name: patch.author };
    if (patch.sourceUrl !== undefined) fields.sourceUrl = patch.sourceUrl || undefined;

    const outcome = await this.updateIndex<{ updated: number }>(token, settings.repo, settings.branch, (packages) => {
      let updated = 0;
      const next = packages.map((item) => {
        if (!(isObject(item) && typeof item.id === "string" && item.id.toLowerCase() === id.toLowerCase())) return item;
        updated += 1;
        const merged: Record<string, unknown> = { ...item, updatedAt: nowIso };
        for (const [key, value] of Object.entries(fields)) {
          if (value === undefined) delete merged[key];
          else merged[key] = value;
        }
        return merged;
      });
      if (!updated) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, t("索引里没有这个包。"));
      return {
        packages: next,
        result: { updated },
        verify: (after) => {
          const written = after.packages.filter((item) => item.id.toLowerCase() === id.toLowerCase());
          if (written.length !== updated) {
            throw new CommunityError(409, COMMUNITY_ERROR_CODES.indexConflict, t("索引写完后校验没通过：改动的条目数对不上，请刷新索引后再试。"));
          }
          const mismatch = written.some((item) => (
            (patch.name !== undefined && item.name !== patch.name)
            || (patch.summary !== undefined && item.summary !== patch.summary)
            || (patch.category !== undefined && item.category !== patch.category)
            || (patch.license !== undefined && item.license !== patch.license)
            || (patch.tags !== undefined && item.tags.join("\u0000") !== patch.tags.join("\u0000"))
            || (patch.author !== undefined && item.author.name !== patch.author)
            || (patch.sourceUrl !== undefined && (item.sourceUrl ?? "") !== patch.sourceUrl)
          ));
          if (mismatch) throw new CommunityError(409, COMMUNITY_ERROR_CODES.indexConflict, t("索引写完后校验没通过：元数据没有写进去，请刷新索引后再试。"));
        },
      };
    }, `community: edit ${id}`);

    updatePublishedMeta(this.home, ledgerId, patch, nowIso);
    this.index.invalidate();
    const snapshot = await this.index.snapshot({ force: true }).then(() => this.index.currentSnapshot()).catch(() => null);
    return { updated: outcome.updated, ...(snapshot ? { snapshot } : {}) };
  }

  /** 单版本下架：只把匹配 (id, version) 的那一条 status 改成 withdrawn，其它版本不动。 */
  async withdrawVersion(id: string, version: string): Promise<CommunityVersionWithdrawResult> {
    return this.enqueue(() => this.withdrawVersionNow(id, version));
  }

  private async withdrawVersionNow(id: string, version: string): Promise<CommunityVersionWithdrawResult> {
    if (!communityIdValid(id)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("包标识不合法。"));
    const target = version.trim();
    if (!target) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("缺少版本号。"));
    requirePublishedRecord(this.home, id);
    const settings = this.index.settings();
    const token = this.requireToken();
    const nowIso = new Date(this.now()).toISOString();

    const outcome = await this.updateIndex<{ alreadyWithdrawn: boolean }>(token, settings.repo, settings.branch, (packages, _doc, fresh) => {
      const matches = fresh.packages.filter((item) => item.id.toLowerCase() === id.toLowerCase() && item.version === target);
      if (!matches.length) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, t("索引里没有这个版本。"));
      if (matches.every((item) => item.status !== "published")) return { packages, result: { alreadyWithdrawn: true }, skipWrite: true };
      const next = packages.map((item) => (
        isObject(item) && typeof item.id === "string" && item.id.toLowerCase() === id.toLowerCase() && item.version === target
          ? { ...item, status: "withdrawn", updatedAt: nowIso }
          : item
      ));
      return {
        packages: next,
        result: { alreadyWithdrawn: false },
        verify: (after) => {
          const written = after.packages.filter((item) => item.id.toLowerCase() === id.toLowerCase() && item.version === target);
          if (written.length !== 1 || written[0]!.status !== "withdrawn") {
            throw new CommunityError(409, COMMUNITY_ERROR_CODES.indexConflict, t("索引写完后校验没通过：下架状态没有写进去，请刷新索引后再试。"));
          }
        },
      };
    }, `community: withdraw ${id} ${target}`);

    if (!outcome.alreadyWithdrawn) markPublishedVersionStatus(this.home, id, target, "withdrawn");
    this.index.invalidate();
    return { id, version: target, status: "withdrawn", alreadyWithdrawn: outcome.alreadyWithdrawn };
  }

  // ---------- 元数据 ----------

  private normalizeMetadata(metadata: CommunityPublishMetadata | undefined, fallback: { name: string; summary: string; author: string; version: string }): {
    id?: string;
    name: string;
    summary: string;
    author: string;
    version: string;
    category: string;
    tags: string[];
    license: string;
    sourceUrl?: string;
    releaseNotes?: string;
  } {
    const raw = metadata && typeof metadata === "object" ? metadata : {};
    const clip = (value: unknown, max: number): string => (typeof value === "string" ? [...value.trim()].slice(0, max).join("") : "");
    const name = clip(raw.name, 40) || [...fallback.name].slice(0, 40).join("");
    if (!name) throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("缺少名称。"));
    const summary = clip(raw.summary, 500) || [...fallback.summary].slice(0, 500).join("");
    const author = clip(raw.author, 80) || [...fallback.author].slice(0, 80).join("") || "未署名";
    const version = clip(raw.version, 32) || fallback.version;
    if (!isSemver(version)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("版本号要是严格的 SemVer（如 1.0.0）。"));
    const category = communityCategoryOf(raw.category);
    if (!(COMMUNITY_CATEGORIES as readonly string[]).includes(category)) {
      throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("分类只能是：{list}。", { list: COMMUNITY_CATEGORIES.join("、") }));
    }
    const license = clip(raw.license, 32);
    if (!license) throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("投稿必须填许可证。"));
    if (!communityLicenseAllowed(license)) {
      throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("只接受允许再分发的许可证：{list}。", { list: COMMUNITY_LICENSES.join("、") }));
    }
    const tags = communityTagsOf(raw.tags);
    let sourceUrl: string | undefined;
    if (typeof raw.sourceUrl === "string" && raw.sourceUrl.trim()) {
      const value = raw.sourceUrl.trim();
      let parsed: URL;
      try { parsed = new URL(value); } catch { throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("来源链接不是合法的网址。")); }
      if (parsed.protocol !== "https:") throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("来源链接必须是 https。"));
      sourceUrl = parsed.toString().slice(0, 512);
    }
    const releaseNotes = clip(raw.releaseNotes, 500) || undefined;
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : undefined;
    if (id && !communityIdValid(id)) throw new CommunityError(400, COMMUNITY_ERROR_CODES.metadata, t("包标识只能用字母、数字、点、横线和下划线，最多 64 个字符。"));
    return { ...(id ? { id } : {}), name, summary, author, version, category, tags, license, ...(sourceUrl ? { sourceUrl } : {}), ...(releaseNotes ? { releaseNotes } : {}) };
  }

  private resolveBytes(request: { exportId?: string; packageBase64?: string }): { bytes: Uint8Array; source?: { kind: "assistant" | "group"; id: string; name: string } } {
    if (request.exportId) {
      const snapshot = takeExport(request.exportId);
      if (!snapshot) throw new CommunityError(410, COMMUNITY_ERROR_CODES.exportExpired, t("导出快照已过期，请重新导出再投稿。"));
      return { bytes: snapshot.bytes, ...(snapshot.source ? { source: snapshot.source } : {}) };
    }
    if (typeof request.packageBase64 === "string" && request.packageBase64.trim()) {
      const bytes = Buffer.from(request.packageBase64, "base64");
      if (!bytes.byteLength) throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("包内容是空的。"));
      if (bytes.byteLength > COMMUNITY_PACKAGE_MAX_BYTES) throw new CommunityError(413, COMMUNITY_ERROR_CODES.tooLarge, t("包太大了，最多 10 MiB。"));
      return { bytes };
    }
    throw new CommunityError(400, COMMUNITY_ERROR_CODES.badRequest, t("缺少 exportId 或包内容。"));
  }

  private foreignNames(inspection: CommunityInspection): string[] {
    const local = this.localAssistantNames?.() ?? [];
    if (!local.length) return [];
    const own = new Set([
      inspection.name ?? "",
      ...(inspection.members?.map((member) => member.name) ?? []),
    ].map((name) => name.trim().toLowerCase()).filter(Boolean));
    return [...new Set(local.map((name) => name.trim()).filter((name) => [...name].length >= 2 && !own.has(name.toLowerCase())))];
  }

  private sweepAcks(): void {
    const now = this.now();
    for (const [token, record] of this.acks) if (record.expiresAt <= now) this.acks.delete(token);
  }

  /** 重算 ackToken 并核对服务端记录；换字节、换命中集合、过期或没确认都会拒绝。 */
  private verifyScanAck(packageSha256: string, hits: CommunityScanHit[], counts: { block: number; warn: number }, ack: unknown): void {
    const codes = [...new Set(hits.map((hit) => hit.code))].sort();
    const expected = communityScanAck(packageSha256, codes);
    const provided = typeof ack === "string" ? ack.trim() : "";
    const record = provided ? this.acks.get(provided) : undefined;
    const recordValid = Boolean(
      record
      && record.expiresAt > this.now()
      && record.packageSha256 === packageSha256
      && record.codes.length === codes.length
      && record.codes.every((code, index) => code === codes[index]),
    );
    if (provided && provided === expected && recordValid) return;
    const extra = { hits, counts };
    if (provided && provided === expected && !recordValid) {
      throw new CommunityError(422, COMMUNITY_ERROR_CODES.scanUnacknowledged, t("敏感内容确认已过期或无效，请重新预检后再发布。"), extra);
    }
    if (counts.block > 0) {
      throw new CommunityError(400, COMMUNITY_ERROR_CODES.scanBlocked, t("包里有必须先处理的内容，逐条确认后才能发布。"), extra);
    }
    throw new CommunityError(422, COMMUNITY_ERROR_CODES.scanUnacknowledged, t("还有敏感内容没有逐条确认，请先完成扫描确认。"), extra);
  }

  private requireToken(): string {
    const token = communityToken(this.home);
    if (!token) throw new CommunityError(400, COMMUNITY_ERROR_CODES.tokenMissing, t("还没有配置 GitHub 令牌：先在设置里填写，再来投稿。"));
    return token;
  }

  // ---------- GitHub ----------

  private async request<T>(token: string, method: string, url: string, body?: unknown, options: { timeoutMs?: number; contentType?: string; raw?: Uint8Array } = {}): Promise<{ status: number; data: T | null; headers: Headers }> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "hob-community",
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (options.contentType) headers["content-type"] = options.contentType;
    const payload: BodyInit | undefined = options.raw ? Buffer.from(options.raw) : body !== undefined ? JSON.stringify(body) : undefined;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
        signal: AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs),
      });
    } catch (error) {
      throw new CommunityError(502, COMMUNITY_ERROR_CODES.githubFailed, t("连不上 GitHub：{error}", { error: reason(error) }));
    }
    const text = response.status === 204 ? "" : await response.text();
    let data: unknown = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    if (response.status === 404) return { status: 404, data: data as T | null, headers: response.headers };
    if (!response.ok) {
      const detail = isObject(data) && typeof data.message === "string" ? data.message : `HTTP ${response.status}`;
      const status = response.status === 401 || response.status === 403 ? 400 : 502;
      const message = t("GitHub 接口失败（HTTP {status}）：{detail}", { status: response.status, detail: detail.slice(0, 300) });
      // 409 = sha 不匹配 / 并发写：带上 githubStatus，updateIndex 据此重读重试
      if (response.status === 409) throw new CommunityError(409, COMMUNITY_ERROR_CODES.githubFailed, message, { githubStatus: 409 });
      throw new CommunityError(status, COMMUNITY_ERROR_CODES.githubFailed, message);
    }
    return { status: response.status, data: data as T | null, headers: response.headers };
  }

  private async readIndex(token: string, repo: string, branch: string): Promise<RemoteIndex> {
    const url = `${this.apiBase}/repos/${repo}/contents/${INDEX_PATH}?ref=${encodeURIComponent(branch)}`;
    const result = await this.request<{ sha?: string; content?: string; encoding?: string }>(token, "GET", url);
    if (result.status === 404) {
      return { sha: "", doc: { name: DEFAULT_INDEX_NAME, version: 1 }, rawPackages: [], packages: [] };
    }
    const data = result.data ?? {};
    if (typeof data.sha !== "string") throw new CommunityError(502, COMMUNITY_ERROR_CODES.githubFailed, t("GitHub 返回的索引信息不完整。"));
    const content = typeof data.content === "string" ? Buffer.from(data.content, "base64").toString("utf8") : "";
    if (!content) throw new CommunityError(502, COMMUNITY_ERROR_CODES.githubFailed, t("仓库里的 index.json 读不出来（可能太大或为空）。"));
    let doc: Record<string, unknown>;
    try {
      const parsed = JSON.parse(content) as unknown;
      doc = isObject(parsed) ? parsed : {};
    } catch {
      throw new CommunityError(502, COMMUNITY_ERROR_CODES.githubFailed, t("仓库里的 index.json 不是合法的 JSON。"));
    }
    const rawPackages = Array.isArray(doc.packages) ? doc.packages : [];
    return { sha: data.sha, doc, rawPackages, packages: normalizeCommunityIndex(doc).packages };
  }

  /**
   * 写回 index.json（设计 §2.6）：
   * - 每次尝试都重新读索引，mutate 对「刚读到的」这份做判断（校验在重试循环内，消除 TOCTOU）；
   * - mutate 抛错（类型冲突 / 版本冲突 / 404）直接透传，不重试；
   * - 409 最多重试 3 次，退避 300/900/2000 ms + 抖动；还冲突就报 COMMUNITY_INDEX_CONFLICT；
   * - PUT 成功后按 verify（若给了）再 GET 一次核对写入结果，不一致报 COMMUNITY_INDEX_CONFLICT。
   */
  private async updateIndex<T>(
    token: string,
    repo: string,
    branch: string,
    mutate: (packages: unknown[], doc: Record<string, unknown>, fresh: RemoteIndex) => { packages: unknown[]; result: T; verify?: (after: RemoteIndex) => void; skipWrite?: boolean },
    message: string,
  ): Promise<T> {
    let attempt = 0;
    while (true) {
      const remote = await this.readIndex(token, repo, branch);
      const mutation = mutate(remote.rawPackages, remote.doc, remote);
      if (mutation.skipWrite) return mutation.result;
      const doc: Record<string, unknown> = {
        ...remote.doc,
        name: typeof remote.doc.name === "string" && remote.doc.name.trim() ? remote.doc.name : DEFAULT_INDEX_NAME,
        version: typeof remote.doc.version === "number" ? remote.doc.version : 1,
        updatedAt: new Date(this.now()).toISOString(),
        packages: mutation.packages,
      };
      const body: Record<string, unknown> = {
        message,
        content: Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, "utf8").toString("base64"),
        branch,
        ...(remote.sha ? { sha: remote.sha } : {}),
      };
      try {
        await this.request(token, "PUT", `${this.apiBase}/repos/${repo}/contents/${INDEX_PATH}`, body);
      } catch (error) {
        const conflict = error instanceof CommunityError && error.extra?.githubStatus === 409;
        if (conflict && attempt < INDEX_RETRY_MAX) {
          const base = this.retryDelaysMs[attempt] ?? INDEX_RETRY_DELAYS_MS[Math.min(attempt, INDEX_RETRY_DELAYS_MS.length - 1)] ?? 0;
          attempt += 1;
          await this.sleep(base > 0 ? base + Math.floor(Math.random() * base * 0.3) : 0);
          continue;
        }
        if (conflict) {
          throw new CommunityError(409, COMMUNITY_ERROR_CODES.indexConflict, t("索引被同时改了，重试 {n} 次也没成功；请刷新索引后再试。", { n: INDEX_RETRY_MAX }));
        }
        throw error;
      }
      if (mutation.verify) {
        const after = await this.readIndex(token, repo, branch);
        mutation.verify(after);
      }
      return mutation.result;
    }
  }

  private async ensureRelease(token: string, repo: string, tag: string, name: string, body: string): Promise<GitHubRelease> {
    const existing = await this.request<GitHubRelease>(token, "GET", `${this.apiBase}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`);
    if (existing.status !== 404 && existing.data && typeof existing.data.id === "number") return existing.data;
    const created = await this.request<GitHubRelease>(token, "POST", `${this.apiBase}/repos/${repo}/releases`, {
      tag_name: tag,
      name,
      body: body || undefined,
      draft: false,
      prerelease: false,
    });
    if (!created.data || typeof created.data.id !== "number" || typeof created.data.html_url !== "string") {
      throw new CommunityError(502, COMMUNITY_ERROR_CODES.githubFailed, t("GitHub 没有返回 Release 信息。"));
    }
    return created.data;
  }

  /** 上传附件：同名附件先删掉再传（重试不会撞名，也不会留两份）。 */
  private async uploadAsset(token: string, repo: string, releaseId: number, name: string, bytes: Uint8Array): Promise<GitHubAsset> {
    const assets = await this.request<GitHubAsset[]>(token, "GET", `${this.apiBase}/repos/${repo}/releases/${releaseId}/assets?per_page=100`);
    if (Array.isArray(assets.data)) {
      for (const asset of assets.data) {
        if (asset && asset.name === name && typeof asset.id === "number") {
          await this.request(token, "DELETE", `${this.apiBase}/repos/${repo}/releases/assets/${asset.id}`);
        }
      }
    }
    const uploaded = await this.request<GitHubAsset>(token, "POST", `${this.uploadBase}/repos/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`, undefined, {
      timeoutMs: this.uploadTimeoutMs,
      contentType: "application/zip",
      raw: bytes,
    });
    if (!uploaded.data || typeof uploaded.data.browser_download_url !== "string") {
      throw new CommunityError(502, COMMUNITY_ERROR_CODES.githubFailed, t("GitHub 没有返回附件的下载地址。"));
    }
    return uploaded.data;
  }
}
