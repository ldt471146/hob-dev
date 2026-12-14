// 分享包的清单与包内 JSON 校验：严格对象模式，拒绝重复键、未声明字段、
// __proto__/constructor/prototype，以及超长、超深、非 NFC 的文本。
import { HOBPACK_MAX_JSON_BYTES, HOBPACK_MAX_JSON_DEPTH, HOBPACK_MAX_RULE_CHARS, HOBPACK_MAX_RULES, HOBPACK_MAX_MEMBERS, HOBPACK_MAX_TOPICS, HOBPACK_REF_RE, HOBPACK_SCHEMA_VERSION, HOBPACK_SCHEMA_SUPPORTED, HOBPACK_ASSET_RE, HOBPACK_MAX_ATTACHMENT_BYTES, HOBPACK_MAX_ATTACHMENTS, HOBPACK_MAX_IMAGE_BYTES, HOBPACK_MAX_SKILL_BODY_CHARS, HOBPACK_MAX_SKILL_MD_BYTES, HOBPACK_MAX_SKILLS, HOBPACK_ERROR_CODES, HOBPACK_SKILL_NAME_RE, HOBPACK_MAX_MEMORY_BYTES, HOBPACK_MAX_MEMORY_ENTRIES, HOBPACK_MAX_MEMORY_ENTRY_CHARS, HOBPACK_MAX_KNOWLEDGE_ENTRIES, HOBPACK_MAX_KNOWLEDGE_ENTRIES_BYTES, HOBPACK_MAX_KNOWLEDGE_BLOBS, HOBPACK_MAX_KNOWLEDGE_BYTES, HOBPACK_MAX_KNOWLEDGE_COLLECTIONS, HOBPACK_MAX_KNOWLEDGE_COLLECTIONS_BYTES, packPathAllowed, type HobpackGroupFile, type HobpackIssue, type HobpackManifest, type HobpackModelUse, type HobpackProfile, type HobpackRule, type HobpackTopicFile, type HobpackKnowledgeCollection, type HobpackKnowledgeEntry } from "../../shared/hobpack.ts";
import { isSemver, newerPluginVersion } from "../../shared/plugin-version.ts";
import { parsePetDirect } from "../../shared/pet.ts";
import { WORKING_NOTES_MAX_CHARS } from "../../shared/persona.ts";
import type { GroupReplyMode, ModelPick, ThinkingLevel } from "../../shared/types.ts";

/** 带稳定 code 和可定位问题的包错误；HTTP 层直接按它回 {code,error,issues}。 */
export class HobpackError extends Error {
  status: number;
  code: string;
  issues: HobpackIssue[];
  constructor(status: number, code: string, message: string, issues: HobpackIssue[] = []) {
    super(message);
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

export function issue(severity: HobpackIssue["severity"], code: string, message: string, extra: Partial<HobpackIssue> = {}): HobpackIssue {
  return { severity, code, message, ...extra };
}

function fail(code: string, message: string, extra: Partial<HobpackIssue> = {}): never {
  throw new HobpackError(422, code, message, [issue("block", code, message, extra)]);
}

// ---------- 严格 JSON ----------

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * 自己解析 JSON：JSON.parse 会静默接受重复键，也没法限制深度，
 * 所以这里逐个 token 走一遍，遇到重复键、禁用键、超深直接报错。
 */
export function parseStrictJson(text: string, options: { path?: string; maxBytes?: number; maxDepth?: number } = {}): unknown {
  const maxBytes = options.maxBytes ?? HOBPACK_MAX_JSON_BYTES;
  const maxDepth = options.maxDepth ?? HOBPACK_MAX_JSON_DEPTH;
  const path = options.path;
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > maxBytes) fail(HOBPACK_ERROR_CODES.contentRejected, `JSON 文件超过 ${Math.round(maxBytes / 1024)} KiB`, { path });
  let at = 0;
  const failAt = (message: string): never => {
    const line = text.slice(0, at).split("\n").length;
    fail(HOBPACK_ERROR_CODES.contentRejected, `${message}（第 ${line} 行）`, { path, line });
  };
  const skip = () => {
    while (at < text.length && /[ \t\r\n]/.test(text[at])) at += 1;
  };
  const parseString = (): string => {
    if (text[at] !== '"') failAt("这里应该是字符串");
    let cursor = at + 1;
    let escaped = false;
    while (cursor < text.length) {
      const char = text[cursor];
      if (escaped) { escaped = false; cursor += 1; continue; }
      if (char === "\\") { escaped = true; cursor += 1; continue; }
      if (char === '"') break;
      if (char === "\n") failAt("字符串里有换行");
      cursor += 1;
    }
    if (cursor >= text.length) failAt("字符串没有结束");
    const raw = text.slice(at, cursor + 1);
    at = cursor + 1;
    try { return JSON.parse(raw) as string; }
    catch { return failAt("字符串转义无效"); }
  };
  const parseValue = (depth: number): unknown => {
    if (depth > maxDepth) failAt(`JSON 嵌套超过 ${maxDepth} 层`);
    skip();
    if (at >= text.length) return failAt("JSON 意外结束");
    const char = text[at];
    if (char === "{") {
      at += 1;
      const out: Record<string, unknown> = {};
      const keys = new Set<string>();
      skip();
      if (text[at] === "}") { at += 1; return out; }
      while (true) {
        skip();
        const key = parseString();
        if (keys.has(key)) failAt(`重复的键「${key.slice(0, 40)}」`);
        if (FORBIDDEN_KEYS.has(key)) failAt(`不允许的键「${key}」`);
        keys.add(key);
        skip();
        if (text[at] !== ":") failAt("键后面应该是冒号");
        at += 1;
        Object.defineProperty(out, key, { value: parseValue(depth + 1), enumerable: true, writable: true, configurable: true });
        skip();
        if (text[at] === ",") { at += 1; continue; }
        if (text[at] === "}") { at += 1; return out; }
        failAt("对象里应该是逗号或右花括号");
      }
    }
    if (char === "[") {
      at += 1;
      const out: unknown[] = [];
      skip();
      if (text[at] === "]") { at += 1; return out; }
      while (true) {
        out.push(parseValue(depth + 1));
        skip();
        if (text[at] === ",") { at += 1; continue; }
        if (text[at] === "]") { at += 1; return out; }
        failAt("数组里应该是逗号或右方括号");
      }
    }
    if (char === '"') return parseString();
    const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(at, at + 64));
    if (!match) failAt("无法识别的 JSON 值");
    at += match![0].length;
    return JSON.parse(match![0]) as unknown;
  };
  const value = parseValue(0);
  skip();
  if (at !== text.length) failAt("JSON 结尾有多余内容");
  return value;
}

// ---------- 基础字段 ----------

function object(value: unknown, what: string, allowed: string[], path?: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(HOBPACK_ERROR_CODES.manifest, `${what} 必须是对象`, { path });
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) fail(HOBPACK_ERROR_CODES.manifest, `${what} 里有未声明的字段「${key.slice(0, 40)}」`, { path });
  }
  return record;
}

function text(value: unknown, what: string, max: number, options: { path?: string; min?: number } = {}): string {
  if (typeof value !== "string") fail(HOBPACK_ERROR_CODES.manifest, `${what} 必须是文字`, { path: options.path });
  const trimmed = value;
  if (trimmed.normalize("NFC") !== trimmed) fail(HOBPACK_ERROR_CODES.manifest, `${what} 必须是 NFC`, { path: options.path });
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) fail(HOBPACK_ERROR_CODES.contentRejected, `${what} 里有控制字符`, { path: options.path });
  const length = [...trimmed].length;
  if (length > max) fail(HOBPACK_ERROR_CODES.manifest, `${what} 超过 ${max} 个字`, { path: options.path });
  if (options.min !== undefined && length < options.min) fail(HOBPACK_ERROR_CODES.manifest, `${what} 不能为空`, { path: options.path });
  return trimmed;
}

function hex64(value: unknown, what: string, path?: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) fail(HOBPACK_ERROR_CODES.manifest, `${what} 必须是 64 位小写十六进制`, { path });
  return value;
}

const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const MODEL_USES: HobpackModelUse[] = ["conversation", "work", "allowed"];

export function modelPick(value: unknown, what: string, path?: string): ModelPick {
  const record = object(value, what, ["ref", "thinking"], path);
  const ref = text(record.ref, `${what}.ref`, 200, { path, min: 1 });
  if (typeof record.thinking !== "string" || !THINKING_LEVELS.includes(record.thinking as ThinkingLevel)) {
    fail(HOBPACK_ERROR_CODES.manifest, `${what}.thinking 不是有效的思考档`, { path });
  }
  return { ref, thinking: record.thinking as ThinkingLevel };
}

/** 模型配置：conversation / work / allowed，别的键不要。 */
function models(value: unknown, what: string, path?: string): { conversation?: ModelPick; work?: ModelPick; allowed?: string[] } {
  const record = object(value, what, ["conversation", "work", "allowed"], path);
  const out: { conversation?: ModelPick; work?: ModelPick; allowed?: string[] } = {};
  if (record.conversation !== undefined) out.conversation = modelPick(record.conversation, `${what}.conversation`, path);
  if (record.work !== undefined) out.work = modelPick(record.work, `${what}.work`, path);
  if (record.allowed !== undefined) {
    if (!Array.isArray(record.allowed)) fail(HOBPACK_ERROR_CODES.manifest, `${what}.allowed 必须是数组`, { path });
    const refs = record.allowed.map((ref, index) => text(ref, `${what}.allowed[${index}]`, 200, { path, min: 1 }));
    out.allowed = [...new Set(refs)];
  }
  return out;
}

export function validateRules(raw: unknown, path?: string): HobpackRule[] {
  if (!Array.isArray(raw)) fail(HOBPACK_ERROR_CODES.manifest, "规则必须是数组", { path });
  if (raw.length > HOBPACK_MAX_RULES) fail(HOBPACK_ERROR_CODES.manifest, `规则超过 ${HOBPACK_MAX_RULES} 条`, { path });
  const refs = new Set<string>();
  return raw.map((entry, index) => {
    const record = object(entry, `规则[${index}]`, ["ref", "text"], path);
    const ref = text(record.ref, `规则[${index}].ref`, 48, { path, min: 1 });
    if (!HOBPACK_REF_RE.test(ref)) fail(HOBPACK_ERROR_CODES.manifest, "规则 ref 语法不对", { path });
    if (refs.has(ref)) fail(HOBPACK_ERROR_CODES.manifest, "规则 ref 重复", { path });
    refs.add(ref);
    const body = text(record.text, `规则[${index}].text`, HOBPACK_MAX_RULE_CHARS, { path, min: 1 });
    if (body.includes("\n")) fail(HOBPACK_ERROR_CODES.manifest, "规则必须是一行", { path });
    return { ref, text: body.trim() };
  });
}

export function validateProfile(raw: unknown, path: string): { profile: HobpackProfile; issues: HobpackIssue[] } {
  const record = object(raw, "profile.json", ["name", "duty", "dutyLong", "persona", "workingNotes", "instructions", "sprite", "avatarImage", "abilities", "topics", "models"], path);
  const issues: HobpackIssue[] = [];
  const profile: HobpackProfile = { name: text(record.name, "profile.name", 40, { path, min: 1 }) };
  if (record.duty !== undefined) profile.duty = text(record.duty, "profile.duty", 8, { path });
  if (record.dutyLong !== undefined) profile.dutyLong = text(record.dutyLong, "profile.dutyLong", 4000, { path });
  if (record.persona !== undefined) profile.persona = text(record.persona, "profile.persona", 20_000, { path });
  if (record.workingNotes !== undefined) profile.workingNotes = text(record.workingNotes, "profile.workingNotes", WORKING_NOTES_MAX_CHARS, { path });
  if (record.instructions !== undefined) profile.instructions = text(record.instructions, "profile.instructions", 20_000, { path });
  if (record.sprite !== undefined) {
    if (typeof record.sprite === "string" && parsePetDirect(record.sprite)) profile.sprite = record.sprite;
    else issues.push(issue("warn", "pack.sprite.unknown", "内置造型无法识别，导入时使用默认造型", { path, field: "profile.sprite", action: "replaced" }));
  }
  if (record.avatarImage !== undefined) {
    const image = object(record.avatarImage, "profile.avatarImage", ["path"], path);
    const imagePath = text(image.path, "profile.avatarImage.path", 120, { path, min: 1 });
    if (!HOBPACK_ASSET_RE.test(imagePath)) fail(HOBPACK_ERROR_CODES.manifest, "头像只能引用 assets/<sha256>.webp", { path });
    profile.avatarImage = { path: imagePath };
  }
  if (record.abilities !== undefined) {
    const abilities = object(record.abilities, "profile.abilities", ["exec", "write", "image"], path);
    for (const key of ["exec", "write", "image"] as const) {
      if (typeof abilities[key] !== "boolean") fail(HOBPACK_ERROR_CODES.manifest, "profile.abilities 必须是布尔值", { path });
    }
    profile.abilities = { exec: abilities.exec as boolean, write: abilities.write as boolean, image: abilities.image as boolean };
  }
  if (record.topics !== undefined) {
    if (record.topics !== true) fail(HOBPACK_ERROR_CODES.manifest, "profile.topics 只能是 true", { path });
    profile.topics = true;
  }
  if (record.models !== undefined) profile.models = models(record.models, "profile.models", path);
  return { profile, issues };
}

const REPLY_MODES: GroupReplyMode[] = ["owner", "all", "auto"];

export function validateGroupFile(raw: unknown, path: string): HobpackGroupFile {
  const record = object(raw, "group.json", ["name", "purpose", "ownerRef", "members", "replyMode", "models", "memberModels"], path);
  const name = text(record.name, "group.name", 40, { path, min: 1 });
  const purpose = text(record.purpose, "group.purpose", 200, { path });
  if (!Array.isArray(record.members)) fail(HOBPACK_ERROR_CODES.manifest, "group.members 必须是数组", { path });
  if (record.members.length < 1) fail(HOBPACK_ERROR_CODES.manifest, "群里至少要有一个成员", { path });
  if (record.members.length > HOBPACK_MAX_MEMBERS) fail(HOBPACK_ERROR_CODES.manifest, `群成员超过 ${HOBPACK_MAX_MEMBERS} 个`, { path });
  const members = record.members.map((ref, index) => {
    const value = text(ref, `group.members[${index}]`, 48, { path, min: 1 });
    if (!HOBPACK_REF_RE.test(value)) fail(HOBPACK_ERROR_CODES.manifest, "成员引用语法不对", { path });
    return value;
  });
  if (new Set(members).size !== members.length) fail(HOBPACK_ERROR_CODES.manifest, "群成员重复", { path });
  const ownerRef = text(record.ownerRef, "group.ownerRef", 48, { path, min: 1 });
  if (!members.includes(ownerRef)) fail(HOBPACK_ERROR_CODES.manifest, "群主必须是群成员", { path });
  const out: HobpackGroupFile = { name, purpose, ownerRef, members };
  if (record.replyMode !== undefined) {
    if (typeof record.replyMode !== "string" || !REPLY_MODES.includes(record.replyMode as GroupReplyMode)) {
      fail(HOBPACK_ERROR_CODES.manifest, "group.replyMode 无效", { path });
    }
    out.replyMode = record.replyMode as GroupReplyMode;
  }
  if (record.models !== undefined) {
    const parsed = models(record.models, "group.models", path);
    out.models = { ...(parsed.conversation ? { conversation: parsed.conversation } : {}), ...(parsed.work ? { work: parsed.work } : {}) };
  }
  if (record.memberModels !== undefined) {
    const map = object(record.memberModels, "group.memberModels", members, path);
    const outMap: Record<string, { work?: ModelPick }> = {};
    for (const [ref, value] of Object.entries(map)) {
      const entry = object(value, `group.memberModels.${ref}`, ["work"], path);
      outMap[ref] = { ...(entry.work !== undefined ? { work: modelPick(entry.work, `group.memberModels.${ref}.work`, path) } : {}) };
    }
    out.memberModels = outMap;
  }
  return out;
}

export function validateTopicsFile(raw: unknown, path: string, memberRefs: string[], ruleRefs: string[]): HobpackTopicFile[] {
  if (!Array.isArray(raw)) fail(HOBPACK_ERROR_CODES.manifest, "topics.json 必须是数组", { path });
  if (raw.length > HOBPACK_MAX_TOPICS) fail(HOBPACK_ERROR_CODES.manifest, `话题模板超过 ${HOBPACK_MAX_TOPICS} 个`, { path });
  const refs = new Set<string>();
  return raw.map((entry, index) => {
    const record = object(entry, `话题[${index}]`, ["ref", "name", "overrides", "ruleOverrides"], path);
    const ref = text(record.ref, `话题[${index}].ref`, 48, { path, min: 1 });
    if (!HOBPACK_REF_RE.test(ref)) fail(HOBPACK_ERROR_CODES.manifest, "话题 ref 语法不对", { path });
    if (refs.has(ref)) fail(HOBPACK_ERROR_CODES.manifest, "话题 ref 重复", { path });
    refs.add(ref);
    const topic: HobpackTopicFile = { ref, name: text(record.name, `话题[${index}].name`, 40, { path, min: 1 }) };
    if (record.overrides !== undefined) {
      const overrides = object(record.overrides, `话题[${index}].overrides`, ["models", "memberModels", "replyMode"], path);
      const out: NonNullable<HobpackTopicFile["overrides"]> = {};
      if (overrides.models !== undefined) {
        const parsed = models(overrides.models, `话题[${index}].overrides.models`, path);
        out.models = { ...(parsed.conversation ? { conversation: parsed.conversation } : {}), ...(parsed.work ? { work: parsed.work } : {}) };
      }
      if (overrides.memberModels !== undefined) {
        const map = object(overrides.memberModels, `话题[${index}].overrides.memberModels`, memberRefs, path);
        const outMap: Record<string, { work?: ModelPick }> = {};
        for (const [ref2, value] of Object.entries(map)) {
          const item = object(value, `话题[${index}].overrides.memberModels.${ref2}`, ["work"], path);
          outMap[ref2] = { ...(item.work !== undefined ? { work: modelPick(item.work, `话题[${index}].overrides.memberModels.${ref2}.work`, path) } : {}) };
        }
        out.memberModels = outMap;
      }
      if (overrides.replyMode !== undefined) {
        if (typeof overrides.replyMode !== "string" || !REPLY_MODES.includes(overrides.replyMode as GroupReplyMode)) {
          fail(HOBPACK_ERROR_CODES.manifest, "话题 replyMode 无效", { path });
        }
        out.replyMode = overrides.replyMode as GroupReplyMode;
      }
      topic.overrides = out;
    }
    if (record.ruleOverrides !== undefined) {
      const overrides = object(record.ruleOverrides, `话题[${index}].ruleOverrides`, ["own", "changed", "hidden"], path);
      const own = overrides.own === undefined ? [] : validateRules(overrides.own, path);
      const changed: Record<string, string> = {};
      if (overrides.changed !== undefined) {
        const map = object(overrides.changed, `话题[${index}].ruleOverrides.changed`, ruleRefs, path);
        for (const [ruleRef, value] of Object.entries(map)) changed[ruleRef] = text(value, `话题[${index}].ruleOverrides.changed.${ruleRef}`, HOBPACK_MAX_RULE_CHARS, { path, min: 1 });
      }
      const hidden: string[] = [];
      if (overrides.hidden !== undefined) {
        if (!Array.isArray(overrides.hidden)) fail(HOBPACK_ERROR_CODES.manifest, "话题 ruleOverrides.hidden 必须是数组", { path });
        for (const value of overrides.hidden) {
          const ruleRef = text(value, `话题[${index}].ruleOverrides.hidden`, 48, { path, min: 1 });
          if (!ruleRefs.includes(ruleRef)) fail(HOBPACK_ERROR_CODES.manifest, "话题规则覆盖引用了不存在的规则", { path });
          hidden.push(ruleRef);
        }
      }
      topic.ruleOverrides = { own, changed, hidden };
    }
    return topic;
  });
}

// ---------- manifest ----------

const MANIFEST_KEYS = ["schemaVersion", "kind", "name", "description", "author", "version", "createdAt", "sourceUrl", "minHobVersion", "models", "assistantRef", "icon", "files"];

export interface ParsedManifest {
  manifest: HobpackManifest;
  issues: HobpackIssue[];
}

/** v2 独立记忆文件沿用助手记忆注释格式，但不写入全局 MEMORY.md。 */
export function validateMemoryFile(raw: string, path: string): void {
  if (Buffer.byteLength(raw, "utf8") > HOBPACK_MAX_MEMORY_BYTES) fail(HOBPACK_ERROR_CODES.contentRejected, "memory.md 超过 256 KiB", { path });
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const header = /^<!-- (?:(?:last updated: )?\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}|HANDOFF \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) \[([^\]\r\n]+)\] -->$/;
  let count = 0; let body = ""; let seenHeader = false;
  const flush = () => {
    if (!body.trim()) { body = ""; return; }
    if (!seenHeader) fail(HOBPACK_ERROR_CODES.contentRejected, "memory.md 记忆条目格式无效", { path });
    count += 1;
    if ([...body.trim()].length > HOBPACK_MAX_MEMORY_ENTRY_CHARS) fail(HOBPACK_ERROR_CODES.contentRejected, "memory.md 单条记忆超过 20000 字", { path });
    body = "";
  };
  for (const line of lines) {
    const match = header.exec(line);
    if (match) {
      flush();
      seenHeader = true;
      if (match[1] === "user" || match[1] === "[user]") fail(HOBPACK_ERROR_CODES.contentRejected, "memory.md 不能包含 user 记忆", { path });
      continue;
    }
    body += `${line}\n`;
  }
  flush();
  if (!seenHeader && raw.trim()) fail(HOBPACK_ERROR_CODES.contentRejected, "memory.md 记忆条目格式无效", { path });
  if (count > HOBPACK_MAX_MEMORY_ENTRIES) fail(HOBPACK_ERROR_CODES.contentRejected, `memory.md 超过 ${HOBPACK_MAX_MEMORY_ENTRIES} 条`, { path });
}

const KNOWLEDGE_KINDS = new Set(["markdown", "text", "code", "csv", "json", "html", "xml"]);
const KNOWLEDGE_EXTENSIONS = new Set(["md", "markdown", "txt", "text", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "sh", "bash", "css", "html", "htm", "xml", "json", "csv", "yaml", "yml", "toml", "sql", "rs", "go", "java", "c", "h", "cpp", "hpp", "rb", "php", "swift", "kt", "vue", "svelte"]);

export function validateKnowledgeFiles(
  entriesRaw: unknown,
  collectionsRaw: unknown,
  files: Record<string, { size: number; sha256: string }>,
): { entries: HobpackKnowledgeEntry[]; collections: HobpackKnowledgeCollection[]; blobPaths: string[] } {
  if (!Array.isArray(entriesRaw) || entriesRaw.length > HOBPACK_MAX_KNOWLEDGE_ENTRIES) fail(HOBPACK_ERROR_CODES.contentRejected, `knowledge/entries.json 最多 ${HOBPACK_MAX_KNOWLEDGE_ENTRIES} 篇`);
  if (!Array.isArray(collectionsRaw) || collectionsRaw.length > HOBPACK_MAX_KNOWLEDGE_COLLECTIONS) fail(HOBPACK_ERROR_CODES.contentRejected, `knowledge/collections.json 最多 ${HOBPACK_MAX_KNOWLEDGE_COLLECTIONS} 个库`);
  const collections = collectionsRaw.map((raw, index): HobpackKnowledgeCollection => {
    const item = object(raw, `knowledge.collections[${index}]`, ["id", "name", "description", "domain"], "knowledge/collections.json");
    const id = text(item.id, "collection.id", 8, { min: 3 });
    if (!/^kc[1-9][0-9]*$/.test(id)) fail(HOBPACK_ERROR_CODES.manifest, "知识库包内 id 无效");
    const name = text(item.name, "collection.name", 120, { min: 1 });
    const description = item.description === undefined ? undefined : text(item.description, "collection.description", 300);
    const domain = item.domain === undefined ? undefined : text(item.domain, "collection.domain", 20);
    if (domain !== undefined && !["project", "personal", "material"].includes(domain)) fail(HOBPACK_ERROR_CODES.manifest, "知识库 domain 无效");
    return { id, name, ...(description ? { description } : {}), ...(domain ? { domain } : {}) };
  });
  if (new TextEncoder().encode(JSON.stringify(collectionsRaw)).byteLength > HOBPACK_MAX_KNOWLEDGE_COLLECTIONS_BYTES) fail(HOBPACK_ERROR_CODES.contentRejected, "knowledge/collections.json 超过 16 KiB");
  if (new Set(collections.map((item) => item.id)).size !== collections.length) fail(HOBPACK_ERROR_CODES.manifest, "知识库包内 id 重复");
  const collectionIds = new Set(collections.map((item) => item.id));
  const ids = new Set<string>();
  const blobPaths: string[] = [];
  let totalBytes = 0;
  const entries = entriesRaw.map((raw, index): HobpackKnowledgeEntry => {
    const item = object(raw, `knowledge.entries[${index}]`, ["id", "name", "description", "kind", "collection", "tags", "sourceRef", "hash", "size"], "knowledge/entries.json");
    const id = text(item.id, "entry.id", 8, { min: 2 });
    if (!/^k[1-9][0-9]*$/.test(id) || ids.has(id)) fail(HOBPACK_ERROR_CODES.manifest, "知识文档包内 id 无效或重复");
    ids.add(id);
    const name = text(item.name, "entry.name", 500, { min: 1 });
    const description = item.description === undefined ? undefined : text(item.description, "entry.description", 2000);
    const kind = text(item.kind, "entry.kind", 20, { min: 1 });
    if (!KNOWLEDGE_KINDS.has(kind)) fail(HOBPACK_ERROR_CODES.contentRejected, "知识文档不是支持的文本类型");
    const collection = text(item.collection, "entry.collection", 8, { min: 3 });
    if (!collectionIds.has(collection)) fail(HOBPACK_ERROR_CODES.manifest, "知识文档引用的知识库不存在");
    const tags = item.tags === undefined ? undefined : (() => {
      if (!Array.isArray(item.tags) || item.tags.length > 30) fail(HOBPACK_ERROR_CODES.manifest, "知识文档 tags 无效");
      return item.tags.map((tag, tagIndex) => text(tag, `entry.tags[${tagIndex}]`, 80, { min: 1 }));
    })();
    const sourceRef = item.sourceRef === undefined ? undefined : text(item.sourceRef, "entry.sourceRef", 1000);
    const hash = hex64(item.hash, "entry.hash");
    if (typeof item.size !== "number" || !Number.isInteger(item.size) || item.size < 0 || item.size > HOBPACK_MAX_KNOWLEDGE_BLOBS) fail(HOBPACK_ERROR_CODES.contentRejected, "知识文档超过 512 KiB");
    totalBytes += item.size;
    if (totalBytes > HOBPACK_MAX_KNOWLEDGE_BYTES) fail(HOBPACK_ERROR_CODES.contentRejected, "知识库文档总量超过 5 MiB");
    const path = Object.keys(files).find((candidate) => candidate.startsWith(`knowledge/blobs/${hash}.`));
    if (!path || !KNOWLEDGE_EXTENSIONS.has(path.slice(path.lastIndexOf(".") + 1).toLowerCase()) || files[path]!.size !== item.size || files[path]!.sha256 !== hash) {
      fail(HOBPACK_ERROR_CODES.hashMismatch, "知识文档正文与哈希清单不一致");
    }
    blobPaths.push(path);
    return { id, name, ...(description ? { description } : {}), kind, collection, ...(tags?.length ? { tags } : {}), ...(sourceRef ? { sourceRef } : {}), hash, size: item.size };
  });
  if (new TextEncoder().encode(JSON.stringify(entriesRaw)).byteLength > HOBPACK_MAX_KNOWLEDGE_ENTRIES_BYTES) fail(HOBPACK_ERROR_CODES.contentRejected, "knowledge/entries.json 超过 64 KiB");
  return { entries, collections, blobPaths: [...new Set(blobPaths)] };
}

/** 校验清单本身（不看归档里的实际字节，那一步由导入器做）。 */
export function validateManifest(raw: unknown, options: { currentVersion: string }): ParsedManifest {
  const record = object(raw, "manifest.json", MANIFEST_KEYS, "manifest.json");
  if (!HOBPACK_SCHEMA_SUPPORTED.includes(record.schemaVersion as 1 | 2)) {
    throw new HobpackError(422, HOBPACK_ERROR_CODES.unsupportedSchema, `不认识的包格式版本：${String(record.schemaVersion).slice(0, 20)}`, [
      issue("block", HOBPACK_ERROR_CODES.unsupportedSchema, `只支持 schemaVersion ${HOBPACK_SCHEMA_SUPPORTED.join("、")}`, { path: "manifest.json", field: "schemaVersion" }),
    ]);
  }
  const schemaVersion = record.schemaVersion as 1 | 2;
  if (record.kind !== "assistant" && record.kind !== "group") fail(HOBPACK_ERROR_CODES.manifest, "kind 只能是 assistant 或 group", { path: "manifest.json" });
  const kind = record.kind;
  const name = text(record.name, "name", 40, { path: "manifest.json", min: 1 });
  const description = text(record.description, "description", 500, { path: "manifest.json" });
  const authorRecord = object(record.author, "author", ["name"], "manifest.json");
  const author = { name: text(authorRecord.name, "author.name", 80, { path: "manifest.json", min: 1 }) };
  const version = text(record.version, "version", 120, { path: "manifest.json", min: 1 });
  if (!isSemver(version)) fail(HOBPACK_ERROR_CODES.manifest, "version 不是严格的 SemVer", { path: "manifest.json" });
  const createdAt = text(record.createdAt, "createdAt", 40, { path: "manifest.json", min: 1 });
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(createdAt) || Number.isNaN(Date.parse(createdAt))) {
    fail(HOBPACK_ERROR_CODES.manifest, "createdAt 必须是 UTC 的 RFC 3339 时间", { path: "manifest.json" });
  }
  const minHobVersion = text(record.minHobVersion, "minHobVersion", 120, { path: "manifest.json", min: 1 });
  if (!isSemver(minHobVersion)) fail(HOBPACK_ERROR_CODES.manifest, "minHobVersion 不是严格的 SemVer", { path: "manifest.json" });
  const issues: HobpackIssue[] = [];
  if (newerPluginVersion(minHobVersion, options.currentVersion)) {
    throw new HobpackError(422, HOBPACK_ERROR_CODES.minVersion, `这个包要求 Hob ${minHobVersion} 或更新，本机是 ${options.currentVersion}`, [
      issue("block", HOBPACK_ERROR_CODES.minVersion, `需要 Hob ${minHobVersion}，本机 ${options.currentVersion}`, { path: "manifest.json", field: "minHobVersion" }),
    ]);
  }
  let sourceUrl: string | undefined;
  if (record.sourceUrl !== undefined) {
    const raw = text(record.sourceUrl, "sourceUrl", 500, { path: "manifest.json" });
    let url: URL;
    try { url = new URL(raw); } catch { return fail(HOBPACK_ERROR_CODES.manifest, "sourceUrl 不是有效的网址", { path: "manifest.json" }); }
    if (url.protocol !== "https:") fail(HOBPACK_ERROR_CODES.manifest, "sourceUrl 只接受 https", { path: "manifest.json" });
    if (url.username || url.password) fail(HOBPACK_ERROR_CODES.manifest, "sourceUrl 不能带用户名或密码", { path: "manifest.json" });
    if (url.search || url.hash) fail(HOBPACK_ERROR_CODES.manifest, "sourceUrl 不能带查询或片段", { path: "manifest.json" });
    sourceUrl = url.toString();
  }
  if (!Array.isArray(record.models)) fail(HOBPACK_ERROR_CODES.manifest, "models 必须是数组", { path: "manifest.json" });
  const seenModels = new Set<string>();
  const models: { ref: string; uses: HobpackModelUse[] }[] = record.models.map((entry, index) => {
    const item = object(entry, `models[${index}]`, ["ref", "uses"], "manifest.json");
    const ref = text(item.ref, `models[${index}].ref`, 200, { path: "manifest.json", min: 1 });
    if (seenModels.has(ref)) fail(HOBPACK_ERROR_CODES.manifest, "models 里的 ref 重复", { path: "manifest.json" });
    seenModels.add(ref);
    if (!Array.isArray(item.uses) || !item.uses.length) fail(HOBPACK_ERROR_CODES.manifest, "models.uses 必须是非空数组", { path: "manifest.json" });
    const uses: HobpackModelUse[] = [];
    for (const use of item.uses) {
      if (typeof use !== "string" || !MODEL_USES.includes(use as HobpackModelUse)) fail(HOBPACK_ERROR_CODES.manifest, "models.uses 里有未知用途", { path: "manifest.json" });
      if (!uses.includes(use as HobpackModelUse)) uses.push(use as HobpackModelUse);
    }
    return { ref, uses };
  });
  const sorted = [...models].sort((a, b) => a.ref.localeCompare(b.ref));
  if (sorted.some((entry, index) => entry.ref !== models[index].ref)) fail(HOBPACK_ERROR_CODES.manifest, "models 必须按 ref 排序", { path: "manifest.json" });
  if (!record.files || typeof record.files !== "object" || Array.isArray(record.files)) fail(HOBPACK_ERROR_CODES.manifest, "files 必须是对象", { path: "manifest.json" });
  const files: Record<string, { size: number; sha256: string }> = {};
  for (const [path, value] of Object.entries(record.files as Record<string, unknown>)) {
    if (path === "manifest.json") fail(HOBPACK_ERROR_CODES.manifest, "files 里不能再列 manifest.json", { path: "manifest.json" });
    if (!packPathAllowed(path)) fail(HOBPACK_ERROR_CODES.pathRejected, `不在白名单里的路径：${path.slice(0, 120)}`, { path });
    if (schemaVersion === 1 && (path === "knowledge/entries.json" || path === "knowledge/collections.json" || path === "assistants/" + String(record.assistantRef ?? "") + "/memory.md" || /^knowledge\/blobs\//.test(path) || /^assistants\/[^/]+\/memory\.md$/.test(path))) {
      fail(HOBPACK_ERROR_CODES.pathRejected, "v1 包不能包含 v2 记忆或知识库路径", { path });
    }
    const entry = object(value, `files["${path}"]`, ["size", "sha256"], "manifest.json");
    const size = entry.size;
    if (typeof size !== "number" || !Number.isInteger(size) || size < 0) fail(HOBPACK_ERROR_CODES.manifest, "files.size 必须是非负整数", { path });
    files[path] = { size: size as number, sha256: hex64(entry.sha256, "files.sha256", path) };
  }
  const manifest: HobpackManifest = { schemaVersion, kind, name, description, author, version, createdAt, minHobVersion, models, files, ...(sourceUrl ? { sourceUrl } : {}) };
  if (kind === "assistant") {
    const assistantRef = text(record.assistantRef, "assistantRef", 48, { path: "manifest.json", min: 1 });
    if (!HOBPACK_REF_RE.test(assistantRef)) fail(HOBPACK_ERROR_CODES.manifest, "assistantRef 语法不对", { path: "manifest.json" });
    manifest.assistantRef = assistantRef;
    if (!files[`assistants/${assistantRef}/profile.json`]) fail(HOBPACK_ERROR_CODES.manifest, "助手包缺少入口档案", { path: "manifest.json" });
    if (!Object.keys(files).every((path) => path.startsWith(`assistants/${assistantRef}/`) || HOBPACK_ASSET_RE.test(path) || (schemaVersion === 2 && (path === "knowledge/entries.json" || path === "knowledge/collections.json" || path.startsWith("knowledge/blobs/"))))) {
      fail(HOBPACK_ERROR_CODES.manifest, "助手包里只能有入口助手的文件、v2 知识库和头像资源", { path: "manifest.json" });
    }
  } else {
    if (record.assistantRef !== undefined) fail(HOBPACK_ERROR_CODES.manifest, "群包不能有 assistantRef", { path: "manifest.json" });
    if (!files["group/group.json"]) fail(HOBPACK_ERROR_CODES.manifest, "群包缺少 group/group.json", { path: "manifest.json" });
    if (!Object.keys(files).every((path) => path.startsWith("group/") || path.startsWith("assistants/") || HOBPACK_ASSET_RE.test(path) || (schemaVersion === 2 && (path === "knowledge/entries.json" || path === "knowledge/collections.json" || path.startsWith("knowledge/blobs/"))))) {
      fail(HOBPACK_ERROR_CODES.manifest, "群包里只能有群、成员、v2 知识库和头像资源", { path: "manifest.json" });
    }
  }
  if (record.icon !== undefined) {
    const icon = object(record.icon, "icon", ["path"], "manifest.json");
    const iconPath = text(icon.path, "icon.path", 120, { path: "manifest.json", min: 1 });
    if (!HOBPACK_ASSET_RE.test(iconPath)) fail(HOBPACK_ERROR_CODES.manifest, "icon 只能引用 assets/<sha256>.webp", { path: "manifest.json" });
    if (!files[iconPath]) fail(HOBPACK_ERROR_CODES.manifest, "icon 引用的图片不在 files 里", { path: "manifest.json" });
    manifest.icon = { path: iconPath };
  }
  // 头像和图标要真的是图片大小范围内
  for (const [path, entry] of Object.entries(files)) {
    if (HOBPACK_ASSET_RE.test(path) && entry.size > HOBPACK_MAX_IMAGE_BYTES) {
      fail(HOBPACK_ERROR_CODES.contentRejected, "包里的图片超过 512 KiB", { path });
    }
  }
  // 技能相关上限：条目数与单文件大小
  const skillNames = new Set<string>();
  for (const [path, entry] of Object.entries(files)) {
    const match = /^(?:assistants\/[a-z][a-z0-9-]{0,47}|group)\/skills\/([a-z0-9][a-z0-9-]{1,47})\/(.+)$/.exec(path);
    if (!match) continue;
    const [, skillName, rest] = match;
    if (!HOBPACK_SKILL_NAME_RE.test(skillName)) fail(HOBPACK_ERROR_CODES.pathRejected, "技能目录名不合规", { path });
    skillNames.add(`${path.slice(0, path.indexOf("/skills/"))}/skills/${skillName}`);
    if (rest === "SKILL.md" && entry.size > HOBPACK_MAX_SKILL_MD_BYTES) fail(HOBPACK_ERROR_CODES.contentRejected, "SKILL.md 超过 96 KiB", { path });
    if (rest !== "SKILL.md" && entry.size > HOBPACK_MAX_ATTACHMENT_BYTES) fail(HOBPACK_ERROR_CODES.contentRejected, "技能附件超过 200 KiB", { path });
  }
  if (skillNames.size > HOBPACK_MAX_SKILLS) fail(HOBPACK_ERROR_CODES.contentRejected, `技能超过 ${HOBPACK_MAX_SKILLS} 个`, { path: "manifest.json" });
  for (const owner of skillNames) {
    const prefix = `${owner}/`;
    const attachments = Object.keys(files).filter((path) => path.startsWith(prefix) && !path.endsWith("/SKILL.md"));
    if (attachments.length > HOBPACK_MAX_ATTACHMENTS) fail(HOBPACK_ERROR_CODES.contentRejected, "单个技能的附件超过 20 个", { path: owner });
    if (!files[`${prefix}SKILL.md`]) fail(HOBPACK_ERROR_CODES.manifest, "技能缺少 SKILL.md", { path: owner });
  }
  return { manifest, issues };
}

/** 技能正文长度上限（按码点），供导出和导入共用。 */
export const SKILL_BODY_LIMIT = HOBPACK_MAX_SKILL_BODY_CHARS;
