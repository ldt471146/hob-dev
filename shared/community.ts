// 助手与群社区市场：远程索引（index.json）的契约、列表查询、详情与投稿的类型。
// 这里全是纯函数，方便直接测；网络和文件读写分别在 server/src/community-index.ts 与 community-publish.ts。
import { t } from "./i18n.ts";
import type { HobpackInspectResult } from "./hobpack.ts";
import { isSemver, newerPluginVersion } from "./plugin-version.ts";

/** 默认索引：用户自己的公开仓库（包文件放 Release 附件，索引在 main 分支根目录）。 */
export const COMMUNITY_INDEX_URL_DEFAULT = "https://raw.githubusercontent.com/ldt471146/hob-packages/main/index.json";
export const COMMUNITY_REPO_DEFAULT = "ldt471146/hob-packages";
export const COMMUNITY_BRANCH_DEFAULT = "main";
/** 索引文件上限：超过就当拉取失败，继续用缓存。 */
export const COMMUNITY_INDEX_MAX_BYTES = 1024 * 1024;
/** 包文件上限，和 .hobpack 导入的上限一致。 */
export const COMMUNITY_PACKAGE_MAX_BYTES = 10 * 1024 * 1024;
export const COMMUNITY_PAGE_SIZE_DEFAULT = 24;
export const COMMUNITY_PAGE_SIZE_MAX = 48;
export const COMMUNITY_SEARCH_MAX_CHARS = 80;
export const COMMUNITY_SEARCH_MAX_WORDS = 8;
/** 索引里的分类：投稿时必填，前端直接拿这份列表渲染。 */
export const COMMUNITY_CATEGORIES = ["效率", "写作", "学习", "开发", "数据", "设计", "生活", "其他"] as const;
export const COMMUNITY_DEFAULT_CATEGORY = "其他";
/** 允许再分发的许可证，投稿时必填。 */
export const COMMUNITY_LICENSES = ["MIT", "Apache-2.0", "CC-BY-4.0", "CC0-1.0"] as const;
/** 写操作要带的请求头，和分享包路由同一套（跨站表单发不出来）。 */
export const COMMUNITY_WRITE_HEADER = "X-Hob-Pack-Request";
export const COMMUNITY_WRITE_HEADER_VALUE = "1";
/** GitHub 令牌在 HOB_HOME/system/secrets.json 里的键名；只写不读回界面。 */
export const COMMUNITY_TOKEN_SECRET = "communityGithubToken";

export type CommunityKind = "assistant" | "group";
export type CommunityStatus = "published" | "withdrawn" | "revoked";
export type CommunitySort = "updated" | "published" | "popular" | "relevance";

export interface CommunityAuthor {
  name: string;
}

/** 索引里的一条记录 = 一个包的一个版本。 */
export interface CommunityPackageVersion {
  id: string;
  kind: CommunityKind;
  name: string;
  summary: string;
  author: CommunityAuthor;
  version: string;
  category: string;
  tags: string[];
  downloadUrl: string;
  size: number;
  sha256: string;
  minHobVersion: string;
  license: string;
  status: CommunityStatus;
  publishedAt: string;
  updatedAt: string;
  installs: number | null;
  sourceUrl?: string;
  releaseNotes?: string;
}

/** 列表里的一行：同一个 id 取最高的已发布版本。 */
export interface CommunityPackageItem extends CommunityPackageVersion {
  /** 这个 id 一共登记了几个版本。 */
  versionCount: number;
  /** 最低 Hob 版本是否满足（无法解析时按不满足处理）。 */
  compatible: boolean;
}

export interface CommunityFacet {
  id: string;
  label: string;
  count: number;
}

export interface CommunityFacets {
  categories: CommunityFacet[];
  tags: { name: string; count: number }[];
  kinds: { assistant: number; group: number };
  total: number;
}

/** 目录快照的状态：拿的是哪份索引、什么时候拉的、是不是断网回退。 */
export interface CommunitySnapshot {
  indexUrl: string;
  name: string;
  /** 索引自己写的 updatedAt。 */
  updatedAt: string;
  /** 本机最后一次成功拉取的时间。 */
  fetchedAt: string;
  /** true = 这次没拉到，用的是缓存。 */
  stale: boolean;
  error?: string;
  count: number;
}

export interface CommunityListQuery {
  kind?: CommunityKind;
  category?: string;
  q?: string;
  sort?: CommunitySort;
  page?: number;
  pageSize?: number;
  /** 默认 false：下架 / 撤销的条目不进列表。 */
  includeWithdrawn?: boolean;
}

export interface CommunityListResult {
  items: CommunityPackageItem[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
  hasMore: boolean;
  facets: CommunityFacets;
  snapshot: CommunitySnapshot;
  currentVersion: string;
}

/** 从包里读出来的技能摘要（详情页展示用，只读）。 */
export interface CommunitySkillSummary {
  owner: string;
  name: string;
  title: string;
  description: string;
  files: number;
  scripts: number;
  sizeBytes: number;
}

export interface CommunityInspectionIssue {
  severity: string;
  code: string;
  message: string;
  path?: string;
  field?: string;
  line?: number;
  /** 汇总类问题的明细（如未打包的知识库文档清单）。 */
  items?: string[];
}

/** 装前内容清单：记忆条目的标题与字数，正文只能走按需接口读。 */
export interface CommunityInspectionMemoryEntry {
  title: string;
  chars: number;
  updatedAt?: string;
  /** 条目所在的包内文件（assistants/<ref>/memory.md），供按需读正文用。 */
  path?: string;
}

export interface CommunityInspectionMemory {
  count: number;
  chars: number;
  /** 最多 50 条，title 截 40 字；扫描命中时替换成「（含敏感内容，已隐藏）」。 */
  entries: CommunityInspectionMemoryEntry[];
  /** 归属不到助手的条目数（用户自己写的），不导出，只报数。 */
  unattributed: number;
}

export interface CommunityInspectionKnowledgeDocument {
  name: string;
  kind: string;
  size: number;
  collection: string;
  description?: string;
  /** 文档正文的包内路径（knowledge/blobs/<sha256>.<ext>）。 */
  path?: string;
}

export interface CommunityInspectionKnowledge {
  count: number;
  bytes: number;
  collections: { name: string; description?: string; count: number }[];
  /** 最多 50 条。 */
  documents: CommunityInspectionKnowledgeDocument[];
  /** 非文本资料，没打包。 */
  skipped: number;
}

export interface CommunityInspectionMember {
  ref: string;
  name: string;
  duty: string;
  isOwner: boolean;
  hasPersona: boolean;
  personaChars: number;
  skills: number;
  memoryCount: number;
  knowledgeCount: number;
}

export interface CommunityInspectionRule {
  owner: string;
  headline: string;
}

export interface CommunityInspectionContentFile {
  path: string;
  size: number;
  kind: "text" | "binary";
}

export interface CommunityInspection {
  available: boolean;
  error?: string;
  /** 读包时的校验结果；available 为 false 时没有这些字段。 */
  kind?: CommunityKind;
  name?: string;
  description?: string;
  author?: string;
  version?: string;
  createdAt?: string;
  minHobVersion?: string;
  schemaVersion?: number;
  sizeBytes?: number;
  entryCount?: number;
  skills?: CommunitySkillSummary[];
  models?: { ref: string; uses: string[] }[];
  issues?: CommunityInspectionIssue[];

  // ---- 装前内容清单（schemaVersion < 2 时下面几项一律 undefined） ----
  hasMemory?: boolean;
  memory?: CommunityInspectionMemory;
  knowledge?: CommunityInspectionKnowledge;
  /** 人格/提示词：只给有没有、多长、首行 40 字。 */
  persona?: { chars: number; headline: string; locked: true; path?: string };
  workingNotes?: { chars: number; path?: string };
  /** 助手/成员的档案摘要（群包就是成员列表）。 */
  members?: CommunityInspectionMember[];
  group?: {
    name: string;
    purpose: string;
    replyMode?: string;
    memberCount: number;
    topics: { name: string }[];
  };
  /** 规则条数与首句；items 最多 100 条。 */
  rules?: { count: number; items: CommunityInspectionRule[] };
  /** 作者声明要什么能力。 */
  abilities?: { exec: boolean; write: boolean; image: boolean };
  /** 内容清单的「按需读」入口：给前端拼 URL 用，不含正文。 */
  content?: { files: CommunityInspectionContentFile[] };
}

/** GET /api/community/packages/:id/content?path= 的返回。 */
export interface CommunityPackContent {
  path: string;
  sha256: string;
  text: string;
  truncated: boolean;
}

/** 按需读正文单次最多返回 32 KiB，超出截断并标 truncated。 */
export const COMMUNITY_CONTENT_MAX_BYTES = 32 * 1024;

export interface CommunityDetailResult {
  item: CommunityPackageItem;
  versions: CommunityPackageVersion[];
  inspection: CommunityInspection;
  snapshot: CommunitySnapshot;
  currentVersion: string;
}

/**
 * 从社区装一个包：服务端下载 + 校验后把包交给导入流程，返回的仍是导入检查结果，
 * 前端接着走 /api/packs/plan → /api/packs/import（和本地文件导入同一套界面）。
 */
export interface CommunityInstallResult extends HobpackInspectResult {
  community: {
    id: string;
    version: string;
    sha256: string;
    license: string;
    category: string;
    sourceUrl?: string;
  };
  /** 索引和包清单对不上的地方（不拦安装，只提示）。 */
  warnings?: string[];
}

export interface CommunitySettingsView {
  indexUrl: string;
  repo: string;
  branch: string;
  /** 是否显式允许 http:// 索引（默认 false；明文索引可被中途篡改）。 */
  allowInsecureIndex: boolean;
  tokenConfigured: boolean;
  /** 令牌只写不读回；这里只说有没有。 */
  categories: readonly string[];
  licenses: readonly string[];
  pageSizeDefault: number;
  pageSizeMax: number;
  maxPackageBytes: number;
  snapshot: CommunitySnapshot | null;
}

export interface CommunitySettingsPatch {
  indexUrl?: string;
  repo?: string;
  branch?: string;
  /** 打开后允许 http:// 索引；只给自建内网部署用。 */
  allowInsecureIndex?: boolean;
  token?: string;
  clearToken?: boolean;
}

/** 投稿时前端填的元数据；name/version 不填就用包清单里的。 */
export interface CommunityPublishMetadata {
  id?: string;
  name?: string;
  summary?: string;
  category?: string;
  tags?: string[];
  license?: string;
  author?: string;
  version?: string;
  sourceUrl?: string;
  releaseNotes?: string;
  /** 逐条确认后从发布预览拿到的令牌（绑定包哈希 + 命中码集合）。 */
  scanAck?: string;
}

export interface CommunityPublishRequest {
  /** 本地导出（POST /api/packs/export/preview）拿到的 exportId。 */
  exportId?: string;
  /** 没有 exportId 时直接给包字节的 base64（≤10 MiB）。 */
  packageBase64?: string;
  metadata: CommunityPublishMetadata;
}

export interface CommunityPublishPreviewRequest {
  exportId?: string;
  packageBase64?: string;
  metadata?: CommunityPublishMetadata;
}

/** 发布前扫描的一条命中：掩码片段只在本机返回，不进索引。 */
export interface CommunityScanHit {
  code: string;
  severity: "block" | "warn";
  title: string;
  path: string;
  field?: string;
  line?: number;
  /** 前 4 字符 + "…" + 后 2 字符；路径/链接类给截到 80 字的完整片段。 */
  masked?: string;
  /** 本机对应的源文件路径，点「去改」直接定位；仅本机返回，绝不进索引。 */
  localPath?: string;
  /** publish 类（如「提到了别的助手名字」）不展示给安装者。 */
  scope: "pack" | "publish";
}

/** 「别人会看到什么」里的一段公开文本（总量与单段都有上限）。 */
export interface CommunityPublishTextSection {
  path: string;
  title: string;
  text: string;
  /** 完整文本的字符数（不是截断后的）。 */
  chars: number;
  truncated: boolean;
}

export interface CommunityPublishPreview {
  packageSha256: string;
  size: number;
  kind: CommunityKind;
  /** 别人会看到什么：与详情页复用同一套 CommunityInspection 结构。 */
  inspection: CommunityInspection;
  hits: CommunityScanHit[];
  counts: { block: number; warn: number };
  /** 逐条确认令牌：sha256(包哈希 + 排序去重的命中码)。 */
  ackToken: string;
  /** 有 block 命中（需要逐条确认后才能发布）。 */
  blocked: boolean;
  /** 包内会公开的文本节选（仅本机返回，不进索引）。 */
  publicText: CommunityPublishTextSection[];
  publicTextTruncated: boolean;
  /** ackToken 在服务端的有效期。 */
  expiresAt: string;
}

export interface CommunityPublishResult {
  id: string;
  version: string;
  kind: CommunityKind;
  sha256: string;
  size: number;
  downloadUrl: string;
  releaseUrl?: string;
  /** 同一个 id + 版本 + 哈希已经在上游了：没有重复上传。 */
  alreadyPublished: boolean;
  entry: CommunityPackageVersion;
  snapshot?: CommunitySnapshot;
}

export interface CommunityWithdrawResult {
  id: string;
  status: "withdrawn";
  versions: string[];
  alreadyWithdrawn: boolean;
}

// ---------- 作者管理（设计 §3.6） ----------

/** 本地来源对象现在的状态：还在 / 改过名 / 已归档或删除。 */
export interface CommunityMineSource {
  kind: "assistant" | "group";
  id: string;
  name: string;
  state: "ok" | "renamed" | "missing";
  /** 本地现在的名字（state 为 ok / renamed 时）。 */
  currentName?: string;
}

export interface CommunityMineVersion {
  version: string;
  status: CommunityStatus;
  size: number;
  sha256: string;
  publishedAt: string;
  releaseUrl?: string;
  /** 本地还留着这份包字节吗（导出快照 30 分钟，过期就只能改元数据）。 */
  republishable: boolean;
}

export interface CommunityMineItem {
  id: string;
  name: string;
  kind: CommunityKind;
  summary: string;
  tags: string[];
  author: string;
  category: string;
  license: string;
  sourceUrl?: string;
  source?: CommunityMineSource;
  versions: CommunityMineVersion[];
  latest: string;
  installs: number | null;
  /** 索引里这一条和本地账本对不上（别人手工改过索引）。 */
  drift?: string[];
  /** true = 这次没拉到索引，这一条是本地发布账本的兜底数据。 */
  stale?: boolean;
}

export interface CommunityMineResult {
  items: CommunityMineItem[];
  /** true = 这次没拉到社区索引，列表是本地发布账本兜底。 */
  stale: boolean;
}

/** PATCH /api/community/mine/:id：只改所有版本共有的元数据字段；版本号/更新日志按版本各自保留。 */
export interface CommunityMinePatch {
  name?: string;
  summary?: string;
  category?: string;
  tags?: string[];
  license?: string;
  author?: string;
  sourceUrl?: string;
}

export interface CommunityMineEditResult {
  updated: number;
  snapshot?: CommunitySnapshot;
}

export interface CommunityVersionWithdrawResult {
  id: string;
  version: string;
  status: "withdrawn";
  alreadyWithdrawn: boolean;
}

// ---------- 安装账本（设计 §2.2 / §3.1） ----------

/** 账本里一个技能的状态：隔离区里没启用 / 已启用 / 导入时选了不导入 / 已删除。 */
export type CommunityInstallSkillState = "quarantined" | "active" | "skipped" | "deleted";

/** 本地对象现在的状态：id 稳定，名字可能被改过，也可能已归档/删除。 */
export type CommunityInstallTargetState = "ok" | "renamed" | "archived" | "missing";

/** 启用技能时要逐条确认的脚本（包内路径 + 哈希）。 */
export interface CommunityInstallScript {
  path: string;
  sha256: string;
  size: number;
}

export interface CommunityInstallSkillView {
  /** 包内归属："assistant:a1" 或 "group"。 */
  owner: string;
  /** 包里的技能名。 */
  name: string;
  state: CommunityInstallSkillState;
  /** 启用后本地用的名字（同名冲突时用户改了名）。 */
  localName?: string;
  enabled: boolean;
  enabledAt?: string;
  /** 这个技能带的脚本；启用时每个都要给决定，否则 HOBPACK_APPROVAL_REQUIRED。 */
  scripts: CommunityInstallScript[];
}

/** 导入记忆的一条（装在助手自己的 imported-memory 文件里，逐条可选并入全局记忆）。 */
export interface CommunityInstallMemoryEntry {
  id: string;
  text: string;
  merged: boolean;
}

/** GET /api/community/installs 返回的一行（§3.1 的 TS 形状）。 */
export interface CommunityInstallView {
  communityId: string;
  kind: CommunityKind;
  name: string;
  installedVersion: string;
  installedSha256: string;
  installedAt: string;
  updatedAt: string;
  sourceName?: string;
  /** 本地对象现在的状态：id 稳定，名字可能被改过，也可能已归档/删除。 */
  target: {
    assistants: { ref: string; id: string; name: string; state: CommunityInstallTargetState }[];
    group?: { id: string; name: string; state: CommunityInstallTargetState };
  };
  skills: CommunityInstallSkillView[];
  /** 导入的记忆条数 / 已并入全局记忆的条数；entries 给「逐条并入」用（只在本机返回）。 */
  memory: { count: number; merged: number; entries?: CommunityInstallMemoryEntry[] };
  knowledge: { entries: number; collections: number };
  snapshots: { id: string; at: string; version: string; bytes: number; truncated: boolean; reason?: string }[];
  /** 索引里的最新版本（服务端不查索引时是 undefined，由前端按详情页查；见 §3.1 注）。 */
  latestVersion?: string;
  updateError?: string;
  /** true = 从 localStorage 迁移来的老记录，没有基线哈希（第一次升级全部按冲突处理，见 R17）。 */
  baselineUnknown?: boolean;
}

/** 前端 localStorage 里的老记录（一次性迁移的来源，见 community-store.ts）。 */
export interface CommunityLocalInstallRecordV1 {
  id: string;
  version: string;
  name: string;
  kind: CommunityKind;
  importedAt: string;
  sourceName?: string;
  assistants: { ref?: string; id: string; name: string }[];
  group?: { id: string; name: string };
  skills: { owner: string; name: string }[];
}

export interface CommunityImportLocalResult {
  imported: number;
  skipped: number;
}

/** 启用技能：`owner` + `name` 定位账本里的那一条，`localName` 是本地要用的名字（冲突时用户改）。 */
export interface CommunityActivateRequest {
  owner: string;
  name: string;
  localName?: string;
  decisions?: { path: string; sha256: string; decision: "retainDisabled" | "skip" }[];
}

export interface CommunityActivateResult {
  state: "active";
  owner: string;
  name: string;
  localName: string;
  enabledAt: string;
  /** 复制过去的文件数（不含被 skip 的脚本）。 */
  copiedFiles: number;
  /** 按用户决定没复制的脚本（只留在隔离区）。 */
  skippedScripts: string[];
}

/** 把一条导入记忆并进全局记忆（§3.1）。 */
export interface CommunityMemoryMergeResult {
  merged: boolean;
}

// ---------- 原地升级与快照回滚（设计 §2.3 / §2.4 / §3.2 / §3.3） ----------

export type CommunityUpgradeDecision = "takeTheirs" | "keepMine" | "addBoth" | "skip";

export interface CommunityUpgradeItem {
  id: string;
  area: "persona" | "profile" | "rules" | "skills" | "memory" | "knowledge" | "group" | "topics";
  label: string;
  change: "added" | "updated" | "conflict" | "removedByAuthor";
  decisions: CommunityUpgradeDecision[];
  defaultDecision: CommunityUpgradeDecision;
  preview?: { title?: string; chars?: number; hash?: string; oldHash?: string };
}

export interface CommunityUpgradeBlock {
  code: string;
  message: string;
  action?: string;
}

export interface CommunityUpgradePlan {
  communityId: string;
  from: string;
  to: string;
  kind: CommunityKind;
  packageSha256: string;
  planRevision: number;
  expiresAt: string;
  items: CommunityUpgradeItem[];
  summary: { added: number; updated: number; conflicts: number; removed: number; untouched: number };
  /** 不能升级时的硬阻塞（running job / 类型变了 / 目标全没了 / 已归档）。 */
  blocked?: CommunityUpgradeBlock[];
  snapshot: { willCreate: true; estimatedBytes: number; willTruncateKnowledge: boolean };
  warnings?: string[];
}

export interface CommunityUpgradeRequest {
  packageSha256: string;
  planRevision: number;
  decisions: Record<string, CommunityUpgradeDecision>;
  snapshotAck: true;
}

export interface CommunityUpgradeResult {
  communityId: string;
  from: string;
  to: string;
  applied: { itemId: string; decision: CommunityUpgradeDecision; ok: boolean; note?: string }[];
  snapshotId: string;
  /** 失败并已自动回滚时为 false。 */
  ok: boolean;
  error?: { code: string; message: string };
  /** 恢复也失败时给用户手工恢复用的快照目录（HOB_HOME 相对路径）。 */
  snapshotPath?: string;
}

export interface CommunityRollbackRequest {
  snapshotId: string;
}

export interface CommunityRollbackResult {
  communityId: string;
  restoredSnapshot: string;
  /** 回滚前自动拍的那张，用于「撤销这次回滚」。 */
  undoSnapshot: string;
  restored: { item: string; ok: boolean; note?: string }[];
  skipped: { item: string; reason: string }[];
  /** 升级时新增、回滚时删掉的项。 */
  removed?: { item: string; reason: string }[];
}

/** 卸载：先校验 → 再归档 → 最后删（R9）。每一步都报回来，失败就停。 */
export interface CommunityUninstallStep {
  step: "group" | "assistant" | "skill" | "ledger";
  target: string;
  status: "done" | "skipped" | "failed";
  detail?: string;
}

export interface CommunityUninstallResult {
  ok: boolean;
  steps: CommunityUninstallStep[];
  error?: string;
}

/**
 * 技能内容哈希（baseline 口径 hashVersion 1）的**输入串**：按路径排序，`path\0sha256\n` 拼起来。
 * 文件顺序、mtime、目录权限都不进哈希；两边算出来不一致就是「用户改过 / 作者改过」。
 * 这里只给规范串（纯函数，前后端都能测），真正算 sha256 在服务端。
 */
export function communitySkillHashInput(files: { path: string; sha256: string }[]): string {
  return [...files]
    .filter((file) => file.path && file.path !== "pack-meta.json" && /^[0-9a-f]{64}$/.test(file.sha256))
    .map((file) => `${file.path}\u0000${file.sha256}\n`)
    .sort()
    .join("");
}

export const COMMUNITY_ERROR_CODES = {
  badRequest: "COMMUNITY_BAD_REQUEST",
  forbidden: "COMMUNITY_FORBIDDEN",
  notFound: "COMMUNITY_NOT_FOUND",
  tokenMissing: "COMMUNITY_TOKEN_MISSING",
  versionConflict: "COMMUNITY_VERSION_CONFLICT",
  idConflict: "COMMUNITY_ID_CONFLICT",
  withdrawn: "COMMUNITY_WITHDRAWN",
  exportExpired: "COMMUNITY_EXPORT_EXPIRED",
  tooLarge: "COMMUNITY_TOO_LARGE",
  hashMismatch: "COMMUNITY_HASH_MISMATCH",
  minVersion: "COMMUNITY_MIN_VERSION",
  metadata: "COMMUNITY_METADATA_INVALID",
  indexUnavailable: "COMMUNITY_INDEX_UNAVAILABLE",
  artifactUnavailable: "COMMUNITY_ARTIFACT_UNAVAILABLE",
  githubFailed: "COMMUNITY_GITHUB_FAILED",
  failed: "COMMUNITY_FAILED",
  // 安装账本 / 启用 / 卸载（§3.7）
  busy: "COMMUNITY_BUSY",
  targetMissing: "COMMUNITY_TARGET_MISSING",
  targetArchived: "COMMUNITY_TARGET_ARCHIVED",
  kindChanged: "COMMUNITY_KIND_CHANGED",
  approvalRequired: "HOBPACK_APPROVAL_REQUIRED",
  // 原地升级 / 回滚（§3.7）
  upgradeBlocked: "COMMUNITY_UPGRADE_BLOCKED",
  snapshotUnavailable: "COMMUNITY_SNAPSHOT_UNAVAILABLE",
  // 发布前扫描闸门（§3.5）
  scanBlocked: "COMMUNITY_SCAN_BLOCKED",
  scanUnacknowledged: "COMMUNITY_SCAN_UNACKNOWLEDGED",
  // 作者管理 / 索引并发（§2.6 / §3.6）
  indexConflict: "COMMUNITY_INDEX_CONFLICT",
  notOwner: "COMMUNITY_NOT_OWNER",
} as const;

// ---------- 错误码 → 动作表（设计 §3.7） ----------

export type CommunityErrorAction =
  | "retry" | "refresh-index" | "open-settings" | "fill-token" | "edit-version"
  | "pick-other-id" | "upgrade-hob" | "login-github" | "restore-target"
  | "start-over" | "open-installed" | "contact-author" | "none";

export interface CommunityErrorInfo {
  code: string;
  /** 一句话：发生了什么。 */
  title: string;
  /** 一句话：下一步做什么。 */
  hint?: string;
  action?: { kind: CommunityErrorAction; label: string };
  /** 是否需要用户先做点别的（UI 把主按钮禁用）。 */
  blocking?: boolean;
}

/**
 * 错误码 → 人话标题 + 下一步提示 + 可执行动作。
 * 认不出的码回落到 detail（服务端原文）或错误码本身，不编文案。
 */
export function communityErrorInfo(code: string, detail?: string): CommunityErrorInfo {
  const value = typeof code === "string" ? code.trim() : "";
  const extra = typeof detail === "string" ? detail.trim() : "";
  const make = (title: string, hint: string, action?: { kind: CommunityErrorAction; label: string }): CommunityErrorInfo => ({
    code: value,
    title,
    ...(hint || extra ? { hint: [hint, extra ? (hint ? t("（{detail}）", { detail: extra }) : extra) : ""].filter(Boolean).join(" ") } : {}),
    ...(action ? { action } : {}),
  });
  switch (value) {
    case COMMUNITY_ERROR_CODES.tokenMissing:
      return make(t("还没配置 GitHub 令牌"), t("令牌只写不读回，存在本机 secrets.json"), { kind: "fill-token", label: t("去填令牌") });
    case COMMUNITY_ERROR_CODES.githubFailed:
      return make(t("GitHub 没通过"), t("检查令牌权限（需要 repo 写权限），或稍后再试"), { kind: "retry", label: t("重试") });
    case COMMUNITY_ERROR_CODES.forbidden:
      return make(t("请求被拒绝"), t("刷新页面再试（写入标记或来源校验没过）"), { kind: "retry", label: t("重试") });
    case COMMUNITY_ERROR_CODES.notFound:
      return make(t("社区里没有这个包"), t("可能被作者下架了"), { kind: "open-installed", label: t("查看我安装的") });
    case COMMUNITY_ERROR_CODES.withdrawn:
      return make(t("这个版本已下架"), t("换一个版本，或联系作者"), { kind: "contact-author", label: t("联系作者") });
    case COMMUNITY_ERROR_CODES.versionConflict:
      return make(t("这个版本号已经发过别的包"), t("把版本号改大一点"), { kind: "edit-version", label: t("改版本号") });
    case COMMUNITY_ERROR_CODES.idConflict:
      return make(t("这个标识被另一种包占用"), t("换一个标识"), { kind: "pick-other-id", label: t("换一个标识") });
    case COMMUNITY_ERROR_CODES.exportExpired:
      return make(t("导出快照过期（30 分钟）"), t("重新预检一次"), { kind: "start-over", label: t("重新开始") });
    case COMMUNITY_ERROR_CODES.tooLarge:
      return make(t("包太大（上限 10 MB）"), t("减少知识库/技能后再导出"), { kind: "start-over", label: t("重新开始") });
    case COMMUNITY_ERROR_CODES.hashMismatch:
      return make(t("内容和索引记录的不一致"), t("已丢弃，可以重试；反复出现请联系作者"), { kind: "retry", label: t("重试") });
    case COMMUNITY_ERROR_CODES.minVersion:
      return make(t("需要更高版本的 Hob"), t("先升级 Hob"), { kind: "upgrade-hob", label: t("去升级") });
    case COMMUNITY_ERROR_CODES.metadata:
      return make(t("投稿信息有问题"), t("按提示改字段"));
    case COMMUNITY_ERROR_CODES.indexUnavailable:
      return make(t("读不到社区索引"), t("检查网络或索引地址"), { kind: "refresh-index", label: t("刷新索引") });
    case COMMUNITY_ERROR_CODES.artifactUnavailable:
      return make(t("包下载不下来"), t("来源失效或网络不通"), { kind: "retry", label: t("重试") });
    case COMMUNITY_ERROR_CODES.scanBlocked:
      return make(t("包里有必须先处理的内容"), t("按清单逐条处理后重新预检"), { kind: "start-over", label: t("重新开始") });
    case COMMUNITY_ERROR_CODES.scanUnacknowledged:
      return make(t("还有敏感内容没有逐条确认"), t("回到预检页确认"), { kind: "start-over", label: t("重新开始") });
    case COMMUNITY_ERROR_CODES.targetMissing:
      return make(t("本地已经找不到这次导入的助手/群"), t("装成新的一份，或清理这条记录"), { kind: "start-over", label: t("重新开始") });
    case COMMUNITY_ERROR_CODES.targetArchived:
      return make(t("目标助手/群已归档"), t("先从归档恢复，或装成新的一份"), { kind: "restore-target", label: t("查看恢复说明") });
    case COMMUNITY_ERROR_CODES.kindChanged:
      return make(t("作者把这个包从助手改成了群（或反之）"), t("装成新的一份；同一个 id 不能换类型"), { kind: "start-over", label: t("重新开始") });
    case COMMUNITY_ERROR_CODES.upgradeBlocked:
      return make(t("目标助手还有任务在跑"), t("等任务结束再升级"), { kind: "retry", label: t("重试") });
    case COMMUNITY_ERROR_CODES.snapshotUnavailable:
      return make(t("找不到这次升级前的快照"), t("无法安全回滚；可以重新装一份"), { kind: "start-over", label: t("重新开始") });
    case COMMUNITY_ERROR_CODES.indexConflict:
      return make(t("索引被同时改了，重试也没成功"), t("刷新索引后重试"), { kind: "refresh-index", label: t("刷新索引") });
    case COMMUNITY_ERROR_CODES.busy:
      return make(t("另一个升级/发布正在进行"), t("等几秒再试"), { kind: "retry", label: t("重试") });
    case COMMUNITY_ERROR_CODES.notOwner:
      return make(t("这个包不是你的"), t("只能改自己发布的包"));
    case COMMUNITY_ERROR_CODES.badRequest:
      return make(t("请求内容不对"), t("检查输入后再试"));
    case COMMUNITY_ERROR_CODES.failed:
      return make(t("操作没有完成"), t("稍后再试；反复出现请查看服务端日志"), { kind: "retry", label: t("重试") });
    case COMMUNITY_ERROR_CODES.approvalRequired:
      return make(t("带脚本的技能还没逐条确认"), t("回到技能列表，为每个脚本选「仅存放，保持禁用」或「不导入」"), { kind: "start-over", label: t("重新开始") });
    default:
      return { code: value, title: extra || value || t("出了点问题") };
  }
}

// ---------- 发布前扫描确认令牌 ----------

/** 纯 JS SHA-256（小写十六进制）：前后端共用，不依赖 node:crypto 或异步 WebCrypto。 */
function sha256HexText(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLength = bytes.length * 8;
  const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(padded.length - 4, bitLength >>> 0, false);
  const k = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const rotr = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits));
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + k[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((value) => value.toString(16).padStart(8, "0")).join("");
}

/** ackToken 的规范串：包哈希 + 排序去重的命中码。 */
export function communityScanAckInput(packageSha256: string, codes: string[]): string {
  return `${packageSha256}:${[...new Set(codes)].sort().join(",")}`;
}

/** 逐条确认令牌：绑定包哈希与命中码集合，换字节或命中集合变了旧令牌就失效。 */
export function communityScanAck(packageSha256: string, codes: string[]): string {
  return sha256HexText(communityScanAckInput(packageSha256, codes));
}

// ---------- 规范化 ----------

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const obj = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max: number): string => (typeof value === "string" ? [...value.trim()].slice(0, max).join("") : "");

export function communityIdValid(id: string): boolean {
  return ID_RE.test(id);
}

/** 名字 → 包 id：ASCII 名压成 slug；中文名没有可用的 slug，用名字哈希兜底（同一个名字稳定得到同一个 id）。 */
export function communityIdFromName(name: string): string {
  const slug = name.toLowerCase().normalize("NFKC").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  if (slug.length >= 2) return slug;
  let hash = 0;
  for (const char of name.normalize("NFKC")) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) % 0xffffffff;
  return `pack-${hash.toString(16).padStart(8, "0")}`;
}

export function communityLicenseAllowed(license: string): boolean {
  return (COMMUNITY_LICENSES as readonly string[]).includes(license);
}

export function communityCategoryOf(value: unknown): string {
  const category = text(value, 24);
  return category || COMMUNITY_DEFAULT_CATEGORY;
}

export function communityTagsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const raw of value) {
    const tag = text(raw, 16);
    if (!tag) continue;
    if (out.some((item) => item.toLowerCase() === tag.toLowerCase())) continue;
    out.push(tag);
    if (out.length >= 6) break;
  }
  return out;
}

function normalizeEntry(raw: unknown): CommunityPackageVersion | string {
  if (!obj(raw)) return "不是对象";
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!communityIdValid(id)) return "id 无效";
  const kind = raw.kind;
  if (kind !== "assistant" && kind !== "group") return "kind 不是 assistant / group";
  const name = text(raw.name, 80);
  if (!name) return "缺少名称";
  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  if (!isSemver(version)) return "version 不是严格的 SemVer";
  const downloadUrl = typeof raw.downloadUrl === "string" ? raw.downloadUrl.trim() : "";
  if (!downloadUrl) return "缺少 downloadUrl";
  const sha256 = typeof raw.sha256 === "string" ? raw.sha256.trim().toLowerCase() : "";
  if (!SHA256_RE.test(sha256)) return "sha256 不是 64 位小写十六进制";
  const size = typeof raw.size === "number" && Number.isInteger(raw.size) ? raw.size : 0;
  if (size < 0 || size > COMMUNITY_PACKAGE_MAX_BYTES) return "size 超出范围";
  const status: CommunityStatus = raw.status === "withdrawn" || raw.status === "revoked" ? raw.status : "published";
  const authorName = obj(raw.author) ? text(raw.author.name, 80) : "";
  const installs = typeof raw.installs === "number" && Number.isFinite(raw.installs) && raw.installs >= 0 ? Math.floor(raw.installs) : null;
  const sourceUrl = typeof raw.sourceUrl === "string" && /^https?:\/\//i.test(raw.sourceUrl.trim()) ? raw.sourceUrl.trim().slice(0, 512) : undefined;
  const releaseNotes = text(raw.releaseNotes, 2000) || undefined;
  return {
    id,
    kind,
    name,
    summary: text(raw.summary ?? raw.description, 1000),
    author: { name: authorName || "未署名" },
    version,
    category: communityCategoryOf(raw.category),
    tags: communityTagsOf(raw.tags),
    downloadUrl,
    size,
    sha256,
    minHobVersion: typeof raw.minHobVersion === "string" ? raw.minHobVersion.trim().slice(0, 32) : "",
    license: typeof raw.license === "string" ? raw.license.trim().slice(0, 32) : "",
    status,
    publishedAt: typeof raw.publishedAt === "string" ? raw.publishedAt.trim().slice(0, 40) : "",
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt.trim().slice(0, 40) : "",
    installs,
    ...(sourceUrl ? { sourceUrl } : {}),
    ...(releaseNotes ? { releaseNotes } : {}),
  };
}

export interface NormalizedIndex {
  name: string;
  updatedAt: string;
  packages: CommunityPackageVersion[];
  /** 丢弃的条目数和原因（只在服务端日志/调试里用，不含原文）。 */
  dropped: { count: number; reasons: string[] };
}

/**
 * 把远程 index.json 规范化成版本记录列表。
 * 单条坏记录只丢自己，不影响整份索引；同 (id, version) 重复的保留第一条。
 */
export function normalizeCommunityIndex(raw: unknown): NormalizedIndex {
  const root = obj(raw) ? raw : {};
  const name = text(root.name, 80) || "Hob 社区";
  const updatedAt = typeof root.updatedAt === "string" ? root.updatedAt.trim().slice(0, 40) : "";
  const list = Array.isArray(root.packages) ? root.packages : [];
  const packages: CommunityPackageVersion[] = [];
  const reasons: string[] = [];
  const seen = new Map<string, CommunityPackageVersion>();
  const kindOf = new Map<string, CommunityKind>();
  for (const item of list) {
    const entry = normalizeEntry(item);
    if (typeof entry === "string") {
      reasons.push(entry);
      continue;
    }
    const key = `${entry.id.toLowerCase()}@${entry.version}`;
    if (seen.has(key)) {
      reasons.push("重复的 id + version");
      continue;
    }
    const existingKind = kindOf.get(entry.id.toLowerCase());
    if (existingKind && existingKind !== entry.kind) {
      reasons.push("同一个 id 的类型前后不一致");
      continue;
    }
    kindOf.set(entry.id.toLowerCase(), entry.kind);
    seen.set(key, entry);
    packages.push(entry);
  }
  return { name, updatedAt, packages, dropped: { count: reasons.length, reasons } };
}

// ---------- 查询 ----------

export function communitySearchWords(q: string | undefined): string[] {
  const value = (q ?? "").normalize("NFKC").slice(0, COMMUNITY_SEARCH_MAX_CHARS).trim();
  if (!value) return [];
  return value.toLowerCase().split(/\s+/).filter(Boolean).slice(0, COMMUNITY_SEARCH_MAX_WORDS);
}

const norm = (value: string): string => value.normalize("NFKC").toLowerCase();

function searchText(entry: CommunityPackageVersion): string {
  return [entry.name, entry.summary, entry.author.name, entry.category, entry.id, ...entry.tags].map(norm).join("\n");
}

export function communityMatches(entry: CommunityPackageVersion, words: string[]): boolean {
  if (!words.length) return true;
  const haystack = searchText(entry);
  return words.every((word) => haystack.includes(word));
}

function relevance(entry: CommunityPackageVersion, words: string[]): number {
  const name = norm(entry.name);
  const id = norm(entry.id);
  const tags = entry.tags.map(norm);
  const summary = norm(entry.summary);
  const author = norm(entry.author.name);
  const category = norm(entry.category);
  let score = 0;
  for (const word of words) {
    if (name === word) score += 100;
    else if (name.startsWith(word)) score += 60;
    else if (name.includes(word)) score += 40;
    if (id === word) score += 50;
    else if (id.includes(word)) score += 20;
    if (tags.some((tag) => tag === word)) score += 30;
    else if (tags.some((tag) => tag.includes(word))) score += 12;
    if (author.includes(word)) score += 15;
    if (summary.includes(word)) score += 10;
    if (category.includes(word)) score += 8;
  }
  return score;
}

/** 版本号从新到旧（严格 SemVer；同优先级的按字符串稳定排序）。 */
export function compareCommunityVersions(a: string, b: string): number {
  if (a === b) return 0;
  if (newerPluginVersion(a, b)) return -1;
  if (newerPluginVersion(b, a)) return 1;
  return b.localeCompare(a);
}

export function sortCommunityVersions<T extends { version: string }>(versions: T[]): T[] {
  return [...versions].sort((a, b) => compareCommunityVersions(a.version, b.version));
}

/** 同一个 id 的多个版本里挑一个当「当前」：优先最新的已发布版本，其次最新的任意版本。 */
export function pickCommunityLatest(versions: CommunityPackageVersion[]): CommunityPackageVersion | undefined {
  const sorted = sortCommunityVersions(versions);
  return sorted.find((entry) => entry.status === "published") ?? sorted[0];
}

export function communityVersionCompatible(minHobVersion: string, currentVersion: string): boolean {
  if (!minHobVersion) return true;
  if (!isSemver(minHobVersion) || !isSemver(currentVersion)) return false;
  if (minHobVersion === currentVersion) return true;
  return !newerPluginVersion(minHobVersion, currentVersion);
}

export interface CommunityQueryOptions {
  currentVersion: string;
  /** 默认只保留已发布；true 时把下架 / 撤销的也算进列表。 */
  includeWithdrawn?: boolean;
}

export interface CommunityQueryResult {
  items: CommunityPackageItem[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
  hasMore: boolean;
  facets: CommunityFacets;
}

/** 在内存快照上做筛选、搜索、排序、分页（先整体排序再切页，不会出现跨页重复/丢失）。 */
export function queryCommunityIndex(packages: CommunityPackageVersion[], query: CommunityListQuery, options: CommunityQueryOptions): CommunityQueryResult {
  const words = communitySearchWords(query.q);
  const kind = query.kind;
  const category = query.category?.trim();
  const includeWithdrawn = query.includeWithdrawn === true;

  // 1) 按 id 归并，挑当前版本
  const byId = new Map<string, CommunityPackageVersion[]>();
  for (const entry of packages) {
    const key = entry.id.toLowerCase();
    const list = byId.get(key);
    if (list) list.push(entry);
    else byId.set(key, [entry]);
  }
  const rows: CommunityPackageItem[] = [];
  for (const versions of byId.values()) {
    const latest = pickCommunityLatest(versions);
    if (!latest) continue;
    if (!includeWithdrawn && latest.status !== "published") continue;
    if (kind && latest.kind !== kind) continue;
    rows.push({
      ...latest,
      versionCount: versions.length,
      compatible: communityVersionCompatible(latest.minHobVersion, options.currentVersion),
    });
  }

  // 2) 分类计数（类型 + 搜索之后、分类筛选之前，这样筛某个分类时还能切到别的分类）
  const searched = words.length ? rows.filter((row) => communityMatches(row, words)) : rows;
  const categoryCount = new Map<string, number>();
  const tagCount = new Map<string, number>();
  const kinds = { assistant: 0, group: 0 };
  for (const row of searched) {
    categoryCount.set(row.category, (categoryCount.get(row.category) ?? 0) + 1);
    for (const tag of row.tags) tagCount.set(tag, (tagCount.get(tag) ?? 0) + 1);
    kinds[row.kind] += 1;
  }
  const categories: CommunityFacet[] = [...categoryCount.entries()]
    .map(([id, count]) => ({ id, label: id, count }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
  const tags = [...tagCount.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, 40);

  // 3) 分类筛选 + 排序
  const filtered = category ? searched.filter((row) => row.category === category) : searched;
  const sort: CommunitySort = query.sort ?? (words.length ? "relevance" : "updated");
  const byUpdated = (a: CommunityPackageItem, b: CommunityPackageItem): number =>
    (b.updatedAt || b.publishedAt).localeCompare(a.updatedAt || a.publishedAt) || a.id.localeCompare(b.id);
  const sorted = [...filtered].sort((a, b) => {
    if (sort === "popular") {
      const left = a.installs ?? -1;
      const right = b.installs ?? -1;
      if (left !== right) return right - left;
      return byUpdated(a, b);
    }
    if (sort === "published") return (b.publishedAt || b.updatedAt).localeCompare(a.publishedAt || a.updatedAt) || a.id.localeCompare(b.id);
    if (sort === "relevance" && words.length) {
      const left = relevance(a, words);
      const right = relevance(b, words);
      if (left !== right) return right - left;
      return byUpdated(a, b);
    }
    return byUpdated(a, b);
  });

  // 4) 分页
  const pageSize = Math.min(COMMUNITY_PAGE_SIZE_MAX, Math.max(1, Math.floor(query.pageSize ?? COMMUNITY_PAGE_SIZE_DEFAULT) || COMMUNITY_PAGE_SIZE_DEFAULT));
  const total = sorted.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(pageCount, Math.max(1, Math.floor(query.page ?? 1) || 1));
  const start = (page - 1) * pageSize;
  return {
    items: sorted.slice(start, start + pageSize),
    total,
    page,
    pageSize,
    pageCount,
    hasMore: start + pageSize < total,
    facets: { categories, tags, kinds, total: searched.length },
  };
}
