// 分享包（.hobpack）的 v1 契约：ZIP 结构、清单、上限、导入计划与逐项确认的请求/响应类型。
// 前后端共用；服务端的校验实现分别在 server/src/hobpack-*.ts，这里的都是纯函数，方便测试。
import type { GroupReplyMode, ModelPick } from "./types.ts";

/** 写出的清单格式版本；读取同时兼容 v1。 */
export const HOBPACK_SCHEMA_VERSION = 2;
export const HOBPACK_SCHEMA_SUPPORTED = [1, 2] as const;

/** 上传的 ZIP 本体上限（按实际读入字节统计）。 */
export const HOBPACK_MAX_BYTES = 10 * 1024 * 1024;
/** 解压后累计上限。 */
export const HOBPACK_MAX_UNPACKED_BYTES = 30 * 1024 * 1024;
/** 常规文件条目上限。 */
export const HOBPACK_MAX_ENTRIES = 512;
/** 单个路径最多多少个 UTF-8 字节、多少段。 */
export const HOBPACK_MAX_PATH_BYTES = 240;
export const HOBPACK_MAX_PATH_SEGMENTS = 10;
/** 每份 JSON 文件的上限和嵌套深度上限。 */
export const HOBPACK_MAX_JSON_BYTES = 256 * 1024;
export const HOBPACK_MAX_JSON_DEPTH = 16;
/** 规则条数和每条长度。 */
export const HOBPACK_MAX_RULES = 100;
export const HOBPACK_MAX_RULE_CHARS = 1000;
/** 技能数量、SKILL.md 大小与正文长度、附件数量与单项大小。 */
export const HOBPACK_MAX_SKILLS = 100;
export const HOBPACK_MAX_SKILL_MD_BYTES = 96 * 1024;
export const HOBPACK_MAX_SKILL_BODY_CHARS = 20_000;
export const HOBPACK_MAX_ATTACHMENTS = 20;
export const HOBPACK_MAX_ATTACHMENT_BYTES = 200 * 1024;
/** 单张图片上限（规范化 WebP，长边 ≤512）。 */
export const HOBPACK_MAX_IMAGE_BYTES = 512 * 1024;
/** v2 记忆与知识库的包内预算。 */
export const HOBPACK_MAX_MEMORY_BYTES = 256 * 1024;
export const HOBPACK_MAX_MEMORY_ENTRIES = 200;
export const HOBPACK_MAX_MEMORY_ENTRY_CHARS = 20_000;
export const HOBPACK_MAX_KNOWLEDGE_ENTRIES = 50;
export const HOBPACK_MAX_KNOWLEDGE_ENTRIES_BYTES = 64 * 1024;
export const HOBPACK_MAX_KNOWLEDGE_BLOBS = 512 * 1024;
export const HOBPACK_MAX_KNOWLEDGE_BYTES = 5 * 1024 * 1024;
export const HOBPACK_MAX_KNOWLEDGE_COLLECTIONS = 10;
export const HOBPACK_MAX_KNOWLEDGE_COLLECTIONS_BYTES = 16 * 1024;
/** 单群成员数和话题模板数。 */
export const HOBPACK_MAX_MEMBERS = 32;
export const HOBPACK_MAX_TOPICS = 32;
/** 导出快照与导入暂存的存活时间。 */
export const HOBPACK_STAGE_TTL_MS = 30 * 60 * 1000;
/** 写请求要带的请求头：跨站表单发不出来，配合 Cookie 一起用。 */
export const HOBPACK_WRITE_HEADER = "X-Hob-Pack-Request";
export const HOBPACK_WRITE_HEADER_VALUE = "1";

/** 包内 ID 的语法：assistantRef / ruleRef / topicRef。 */
export const HOBPACK_REF_RE = /^[a-z][a-z0-9-]{0,47}$/;
/** 技能目录名。 */
export const HOBPACK_SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
/** 头像资源名：assets/<sha256>.webp。 */
export const HOBPACK_ASSET_RE = /^assets\/([0-9a-f]{64})\.webp$/;

/** 技能里允许的脚本扩展名（纯文本，逐文件确认）。 */
export const HOBPACK_SCRIPT_EXTENSIONS = [".sh", ".bash", ".py", ".js", ".mjs", ".cjs", ".ts", ".ps1", ".rb"] as const;
/** 技能里允许的参考资料扩展名。 */
export const HOBPACK_REFERENCE_EXTENSIONS = [".md", ".txt", ".json", ".csv", ".yaml", ".yml"] as const;

export type HobpackKind = "assistant" | "group";
export type HobpackSeverity = "block" | "warn" | "info";
export type HobpackModelUse = "conversation" | "work" | "allowed";

export interface HobpackFileRef {
  /** 解压后的字节数。 */
  size: number;
  /** 64 位小写十六进制。 */
  sha256: string;
}

/** 归档根目录的 manifest.json。 */
export interface HobpackManifest {
  schemaVersion: number;
  kind: HobpackKind;
  name: string;
  description: string;
  author: { name: string };
  version: string;
  createdAt: string;
  sourceUrl?: string;
  minHobVersion: string;
  models: { ref: string; uses: HobpackModelUse[] }[];
  /** 只有助手包有：入口档案所在目录名。 */
  assistantRef?: string;
  /** 可选图标，只能引用 assets/<sha256>.webp。 */
  icon?: { path: string };
  /** 除 manifest.json 外的全部文件。 */
  files: Record<string, HobpackFileRef>;
}

/** assistants/<ref>/profile.json。 */
export interface HobpackProfile {
  name: string;
  duty?: string;
  dutyLong?: string;
  /** 人格；v2 导出使用此字段。 */
  persona?: string;
  /** 工作笔记，最多 2000 字。 */
  workingNotes?: string;
  /** @deprecated v1 兼容字段。 */
  instructions?: string;
  sprite?: string;
  avatarImage?: { path: string };
  /** 包请求的能力；目标侧一律先给 false，等用户激活时逐项批准。 */
  abilities?: { exec: boolean; write: boolean; image: boolean };
  /** 多话题模式请求。 */
  topics?: true;
  models?: { conversation?: ModelPick; work?: ModelPick; allowed?: string[] };
}

export interface HobpackRule {
  ref: string;
  text: string;
}

export interface HobpackMemoryEntry {
  raw: string;
  chars: number;
}

export interface HobpackKnowledgeEntry {
  id: string;
  name: string;
  description?: string;
  kind: string;
  collection: string;
  tags?: string[];
  sourceRef?: string;
  hash: string;
  size: number;
}

export interface HobpackKnowledgeCollection {
  id: string;
  name: string;
  description?: string;
  domain?: string;
}

/** group/group.json。 */
export interface HobpackGroupFile {
  name: string;
  purpose: string;
  ownerRef: string;
  members: string[];
  replyMode?: GroupReplyMode;
  models?: { conversation?: ModelPick; work?: ModelPick };
  memberModels?: Record<string, { work?: ModelPick }>;
}

/** group/topics.json 里的一项：只带配置，不带任何消息、卡片、成果。 */
export interface HobpackTopicFile {
  ref: string;
  name: string;
  overrides?: {
    models?: { conversation?: ModelPick; work?: ModelPick };
    memberModels?: Record<string, { work?: ModelPick }>;
    replyMode?: GroupReplyMode;
  };
  ruleOverrides?: {
    own: HobpackRule[];
    changed: Record<string, string>;
    hidden: string[];
  };
}

/** 扫描、校验和导出预检共用的一条问题。message 里绝不回显命中的原串。 */
export interface HobpackIssue {
  severity: HobpackSeverity;
  /** 稳定的规则编号，前端按它分类，不做文案匹配。 */
  code: string;
  message: string;
  /** 归档内相对路径。 */
  path?: string;
  /** JSON 里的字段路径（如 profile.instructions）。 */
  field?: string;
  line?: number;
  /** 建议的处理方式。 */
  action?: "removed" | "skipped" | "replaced" | "review" | "blocked";
  /** 汇总类问题（如「47 篇知识库文档未打包」）的明细清单，点开能看。 */
  items?: string[];
  /** 掩码后的命中片段（只在发布前预览里返回；导出/导入的 issue 不带）。 */
  masked?: string;
  /** 命中作用域：pack 会展示给安装者，publish 只在本机发布前提示。 */
  scope?: "pack" | "publish";
}

export interface HobpackExportSummary {
  kind: HobpackKind;
  name: string;
  description: string;
  author: string;
  version: string;
  assistantCount: number;
  ruleCount: number;
  skillCount: number;
  scriptFileCount: number;
  topicCount: number;
  hasAvatar: boolean;
  sizeBytes: number;
  entryCount: number;
  models: string[];
  memoryCount?: number;
  knowledgeCount?: number;
  skippedKnowledgeCount?: number;
  memoryItems?: { title: string; chars: number }[];
  knowledgeItems?: { name: string; collection: string; chars: number }[];
}

/** POST /api/packs/export/preview 的返回。 */
export interface HobpackExportPreview {
  /** 有它才能下载同一份字节；硬失败时没有。 */
  exportId?: string;
  packageSha256: string;
  filename: string;
  summary: HobpackExportSummary;
  issues: HobpackIssue[];
  /** 有 block 级问题时 true：不能下载。 */
  blocked: boolean;
  expiresAt?: string;
}

export interface HobpackMemberPlan {
  ref: string;
  name: string;
  duty: string;
  isOwner: boolean;
  /** 默认新建。 */
  suggestedMode: "create" | "copy" | "reuse" | "skip";
  /** 目标实例已有同名助手。 */
  nameConflict: boolean;
  /** 按当前选择实际会用的名字（重名时自动加后缀）。 */
  suggestedName: string;
  /** 可以复用的现有普通助手（不含主助手）。 */
  reuseCandidates: { id: string; name: string }[];
}

export interface HobpackSkillFilePlan {
  path: string;
  size: number;
  sha256: string;
  kind: "skill" | "script" | "reference";
}

export interface HobpackSkillPlan {
  /** "assistant:<ref>" 或 "group"。 */
  owner: string;
  name: string;
  title: string;
  description: string;
  sizeBytes: number;
  files: HobpackSkillFilePlan[];
  scripts: HobpackSkillFilePlan[];
  /** 导入后一律停用，放在隔离区，不写技能索引。 */
  enabled: false;
  includeByDefault: boolean;
  /** 目标实例里同名技能的情况。 */
  sameName: { general: boolean; assistants: string[]; group: boolean };
}

export interface HobpackImportPreview {
  kind: HobpackKind;
  name: string;
  description: string;
  author: string;
  version: string;
  createdAt: string;
  minHobVersion: string;
  sourceUrl?: string;
  packageSha256: string;
  assistantCount: number;
  groupCount: number;
  topicCount: number;
  ruleCount: number;
  skillCount: number;
  scriptSkillCount: number;
  scriptFileCount: number;
  memoryCount?: number;
  knowledgeCount?: number;
  hasAvatar: boolean;
  models: { ref: string; uses: HobpackModelUse[]; available: boolean }[];
  members: HobpackMemberPlan[];
  groupName?: string;
  topics: { ref: string; name: string }[];
  skills: HobpackSkillPlan[];
  rules: { owner: string; ref: string; text: string }[];
  instructions: { owner: string; text: string }[];
  memory: { owner: string; id: string; text: string; chars: number; source?: string }[];
  /** v2 知识库：只会落在助手自己的知识条目里，不改动已有资料。 */
  knowledge: { name: string; collection: string; chars: number }[];
  /** 预计写入的项（按当前选择重算）。 */
  writeCount: { assistants: number; groups: number; topics: number; skills: number; scriptFiles: number };
  issues: HobpackIssue[];
  activationPending: true;
}

export interface HobpackMemberChoice {
  ref: string;
  mode: "create" | "copy" | "reuse" | "skip";
  name?: string;
  existingAssistantId?: string;
}

export interface HobpackSkillChoice {
  owner: string;
  name: string;
  include: boolean;
}

/** 附录 A 的 choices：只用于本地 API，不进入可分发的清单。 */
export interface HobpackChoices {
  members?: HobpackMemberChoice[];
  groupName?: string;
  /** 包里的模型 ref → 本地 ref；null 表示清掉这条显式偏好、改为继承。 */
  modelMappings?: Record<string, string | null>;
  skillChoices?: HobpackSkillChoice[];
  topicRefs?: string[];
  /** 记忆条目 key → 是否显式并入全局记忆；不选则只保留在助手导入目录。 */
  memory?: Record<string, boolean>;
}

export interface HobpackScriptDecision {
  path: string;
  sha256: string;
  decision: "retainDisabled" | "skip";
}

/** 逐对象审核补充提示词和规则：不写就是全部接受。 */
export interface HobpackConfigDecisions {
  /** owner（"assistant:<ref>" / "group"）→ accept/discard。 */
  instructions?: Record<string, "accept" | "discard">;
  /** "owner/ruleRef" → accept/discard。 */
  rules?: Record<string, "accept" | "discard">;
}

export interface HobpackInspectResult {
  importId: string;
  packageSha256: string;
  planRevision: number;
  expiresAt: string;
  preview: HobpackImportPreview;
  issues: HobpackIssue[];
  choices: HobpackChoices;
}

export interface HobpackPlanResult {
  importId: string;
  planRevision: number;
  preview: HobpackImportPreview;
  issues: HobpackIssue[];
  choices: HobpackChoices;
}

export interface HobpackImportRequest {
  importId: string;
  expectedRevision: number;
  packageSha256: string;
  choices?: HobpackChoices;
  scriptDecisions?: HobpackScriptDecision[];
  configDecisions?: HobpackConfigDecisions;
  /** 市场安装来源；本地文件导入不传。 */
  origin?: { communityId: string; version: string; sha256: string; sourceName?: string };
}

export interface HobpackImportResult {
  assistants: { ref: string; id: string; name: string; mode: "create" | "copy" | "reuse" }[];
  group?: { id: string; name: string };
  topics: { ref: string; id: string; name: string }[];
  skills: { owner: string; name: string; status: "quarantined" | "skipped"; files: number; scripts: number }[];
  activationPending: true;
  importRecord: string;
}

// ---------- 纯校验 ----------

/** 一个归档路径能不能安全地当相对路径用（不管白名单）。 */
export function packPathError(path: string): string | null {
  if (!path) return "路径为空";
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return "不接受绝对路径";
  if (path.includes("\\")) return "不接受反斜杠";
  if (path.endsWith("/")) return "路径不能以斜杠结尾";
  if (/[\u0000-\u001f\u007f]/.test(path)) return "不接受控制字符";
  if (/[\u202a-\u202e\u2066-\u2069]/.test(path)) return "不接受双向控制符";
  if (path.normalize("NFC") !== path) return "路径必须是 NFC";
  if (new TextEncoder().encode(path).length > HOBPACK_MAX_PATH_BYTES) return "路径太长";
  const parts = path.split("/");
  if (parts.length > HOBPACK_MAX_PATH_SEGMENTS) return "路径层级太深";
  for (const part of parts) {
    if (!part || part === "." || part === "..") return "路径里有空段或 . / ..";
    if (/\s$|\.$/.test(part)) return "路径段不能以空格或点结尾";
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(part)) return "路径段是保留文件名";
  }
  return null;
}

const SKILL_FILE_RE = /^(scripts|references)\/(?!.*(?:^|\/)\.\.?(?:\/|$))[^\\\u0000]+$/;

/**
 * 归档路径的白名单：只有清单、入口档案、规则、技能（SKILL.md / scripts / references）、
 * 群配置、话题模板、v2 的记忆/知识库和头像资源。存储目录名、索引、历史、消息都不在这里。
 */
export function packPathAllowed(path: string): boolean {
  if (path === "manifest.json") return true;
  if (HOBPACK_ASSET_RE.test(path)) return true;
  const assistant = /^assistants\/([a-z][a-z0-9-]{0,47})\/(profile\.json|rules\.json|memory\.md)$/.exec(path);
  if (assistant) return true;
  const group = /^group\/(group\.json|rules\.json|topics\.json)$/.test(path);
  if (group) return true;
  const assistantSkill = /^assistants\/([a-z][a-z0-9-]{0,47})\/skills\/([a-z0-9][a-z0-9-]{1,47})\/(SKILL\.md|(?:scripts|references)\/.+)$/.exec(path);
  if (assistantSkill && (assistantSkill[3] === "SKILL.md" || SKILL_FILE_RE.test(assistantSkill[3]))) return true;
  const groupSkill = /^group\/skills\/([a-z0-9][a-z0-9-]{1,47})\/(SKILL\.md|(?:scripts|references)\/.+)$/.exec(path);
  if (groupSkill && (groupSkill[2] === "SKILL.md" || SKILL_FILE_RE.test(groupSkill[2]))) return true;
  if (path === "knowledge/entries.json" || path === "knowledge/collections.json") return true;
  if (/^knowledge\/blobs\/[0-9a-f]{64}\.[a-z0-9]+$/.test(path)) return true;
  return false;
}

export function scriptExtensionAllowed(path: string): boolean {
  return HOBPACK_SCRIPT_EXTENSIONS.some((extension) => path.toLowerCase().endsWith(extension));
}

export function referenceExtensionAllowed(path: string): boolean {
  return HOBPACK_REFERENCE_EXTENSIONS.some((extension) => path.toLowerCase().endsWith(extension));
}

/** 下载文件名：去掉路径分隔符和危险字符，保证带 .hobpack 后缀。 */
export function hobpackFilename(name: string): string {
  const safe = [...name]
    .map((char) => (/[\u0000-\u001f\u007f/\\:*?"<>|]/.test(char) ? "-" : char))
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
  return `${safe || "hobpack"}.hobpack`;
}

/** 稳定错误码：前端按 code 分支，不匹配文案。 */
export const HOBPACK_ERROR_CODES = {
  tooLarge: "HOBPACK_TOO_LARGE",
  notZip: "HOBPACK_NOT_ZIP",
  unsupportedSchema: "HOBPACK_SCHEMA_UNSUPPORTED",
  minVersion: "HOBPACK_MIN_VERSION_UNSUPPORTED",
  manifest: "HOBPACK_MANIFEST_INVALID",
  hashMismatch: "HOBPACK_HASH_MISMATCH",
  pathRejected: "HOBPACK_PATH_REJECTED",
  contentRejected: "HOBPACK_CONTENT_REJECTED",
  approvalRequired: "HOBPACK_APPROVAL_REQUIRED",
  planStale: "HOBPACK_PLAN_STALE",
  expired: "HOBPACK_EXPIRED",
  conflict: "HOBPACK_CONFLICT",
  badRequest: "HOBPACK_BAD_REQUEST",
  notFound: "HOBPACK_NOT_FOUND",
  writeFailed: "HOBPACK_WRITE_FAILED",
} as const;
