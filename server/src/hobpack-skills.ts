// 技能文件在分享包里的读写：SKILL.md 只保留白名单 frontmatter（name / description / metadata.title），
// 正文和附件按扩展名白名单逐个读，逐条限大小；不认的扩展名直接跳过并报告。
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { HOBPACK_MAX_ATTACHMENT_BYTES, HOBPACK_MAX_SKILL_MD_BYTES, HOBPACK_MAX_SKILL_BODY_CHARS, HOBPACK_SKILL_NAME_RE, referenceExtensionAllowed, scriptExtensionAllowed, type HobpackIssue } from "../../shared/hobpack.ts";
import { issue } from "./hobpack-schema.ts";

export interface SkillHead {
  name: string;
  description: string;
  title: string;
  body: string;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** 严格的 UTF-8 文本：不认 BOM、NUL 和危险控制字符。 */
export function decodeUtf8Text(bytes: Uint8Array, path: string): string | null {
  let text: string;
  try { text = utf8.decode(bytes); }
  catch { return null; }
  if (text.charCodeAt(0) === 0xfeff) return null;
  if (/[\u0000\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return null;
  return text;
}

/**
 * 解析 SKILL.md：只接受 `name` / `description` / `metadata.title` 三个标量。
 * 自定义 tag、别名、块标量、多行值一律拒绝（返回 null），由调用方把这份技能跳过。
 */
export function parseSkillHead(text: string): SkillHead | null {
  if (!text.startsWith("---\n")) return null;
  const end = text.indexOf("\n---\n", 3);
  if (end < 0) return null;
  const header = text.slice(4, end);
  const body = text.slice(end + 5).replace(/^\n/, "");
  const values: Record<string, string> = {};
  let inMetadata = false;
  for (const rawLine of header.split("\n")) {
    if (!rawLine.trim()) continue;
    const indented = /^\s+/.test(rawLine);
    const line = rawLine.trim();
    const match = /^([A-Za-z][A-Za-z0-9_-]*):(?:\s+(.*))?$/.exec(line);
    if (!match) return null;
    const [, key, rawValue = ""] = match;
    if (rawValue && /^[&*!|>]/.test(rawValue)) return null; // 别名、tag、块标量
    const value = unquote(rawValue);
    if (value === null) return null;
    if (!indented) {
      inMetadata = key === "metadata";
      if (!["name", "description", "metadata"].includes(key)) return null;
      if (key === "metadata") {
        if (value) return null;
        continue;
      }
      values[key] = value;
      continue;
    }
    if (!inMetadata || key !== "title") return null;
    values.title = value;
  }
  const name = (values.name ?? "").trim();
  const description = (values.description ?? "").trim();
  if (!name || !description) return null;
  return { name, description, title: (values.title ?? "").trim(), body };
}

function unquote(raw: string): string | null {
  const value = raw.trim();
  if (!value) return "";
  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) return null;
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === "string" ? parsed : null;
    } catch { return null; }
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) return null;
    const inner = value.slice(1, -1);
    return inner.includes("'") ? null : inner.replace(/''/g, "'");
  }
  if (/[#:]/.test(value)) return null;
  return value;
}

/** 生成 SKILL.md：与 saveSkill() 同一套格式（JSON 引号），正文原样。 */
export function renderSkillMd(head: { name: string; description: string; title?: string }, body: string): string {
  return `---\nname: ${JSON.stringify(head.name)}\ndescription: ${JSON.stringify(head.description)}${head.title ? `\nmetadata:\n  title: ${JSON.stringify(head.title)}` : ""}\n---\n\n${body.replace(/^\n+/, "")}`;
}

export interface CollectedSkillFile {
  /** 相对技能目录的路径：scripts/… 或 references/… */
  path: string;
  data: Uint8Array;
}

export interface CollectedSkill {
  name: string;
  head: SkillHead;
  files: CollectedSkillFile[];
  issues: HobpackIssue[];
}

function safeDir(path: string): boolean {
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink()) return false;
    return stats.isDirectory();
  } catch { return false; }
}

/**
 * 读一个技能目录：SKILL.md + scripts/ + references/。
 * 只读普通文件，软链一律跳过；扩展名、大小不合规的也跳过并报告。
 */
export function collectSkill(dir: string, name: string, ownerPath: string): CollectedSkill | { error: string } {
  if (!HOBPACK_SKILL_NAME_RE.test(name)) return { error: "技能名称不符合分享包规范" };
  const skillDir = join(dir, name);
  if (!safeDir(skillDir)) return { error: "技能目录读不出来" };
  const mdPath = join(skillDir, "SKILL.md");
  let bytes: Uint8Array;
  try {
    const stats = lstatSync(mdPath);
    if (!stats.isFile() || stats.size > HOBPACK_MAX_SKILL_MD_BYTES) return { error: "SKILL.md 太大或不是普通文件" };
    bytes = readFileSync(mdPath);
  } catch { return { error: "读不到 SKILL.md" }; }
  const text = decodeUtf8Text(bytes, mdPath);
  if (text === null) return { error: "SKILL.md 不是合法的 UTF-8 文本" };
  const head = parseSkillHead(text);
  if (!head) return { error: "SKILL.md 的 frontmatter 不合规" };
  if (head.name !== name) return { error: `SKILL.md 里的名字和目录不一致（${head.name}）` };
  if ([...head.body].length > HOBPACK_MAX_SKILL_BODY_CHARS) return { error: "SKILL.md 正文超过 20000 字" };
  const issues: HobpackIssue[] = [];
  const files: CollectedSkillFile[] = [];
  const basePath = `${ownerPath}/skills/${name}`;
  for (const folder of ["scripts", "references"] as const) {
    const folderPath = join(skillDir, folder);
    try {
      const stats = lstatSync(folderPath);
      if (!stats.isDirectory() || stats.isSymbolicLink()) continue;
    } catch { continue; }
    const walk = (current: string, prefix: string, depth: number): void => {
      if (depth > 6) return;
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = join(current, entry.name);
        const relative = `${prefix}/${entry.name}`;
        if (entry.isSymbolicLink()) {
          issues.push(issue("warn", "export.skill.symlink", "技能目录里的符号链接不打包", { path: `${basePath}/${relative}`, action: "skipped" }));
          continue;
        }
        if (entry.isDirectory()) { walk(full, relative, depth + 1); continue; }
        if (!entry.isFile()) continue;
        const allowed = folder === "scripts" ? scriptExtensionAllowed(relative) : referenceExtensionAllowed(relative);
        if (!allowed) {
          issues.push(issue("warn", "export.skill.unsupported", folder === "scripts" ? "脚本扩展名不在允许范围，已跳过" : "参考资料类型不在允许范围，已跳过", { path: `${basePath}/${relative}`, action: "skipped" }));
          continue;
        }
        const stats = statSync(full);
        if (stats.size > HOBPACK_MAX_ATTACHMENT_BYTES) {
          issues.push(issue("warn", "export.skill.too-large", "技能附件超过 200 KiB，已跳过", { path: `${basePath}/${relative}`, action: "skipped" }));
          continue;
        }
        const data = readFileSync(full);
        if (decodeUtf8Text(data, full) === null) {
          issues.push(issue("warn", "export.skill.binary", "技能附件不是合法的 UTF-8 文本，已跳过", { path: `${basePath}/${relative}`, action: "skipped" }));
          continue;
        }
        files.push({ path: relative, data });
      }
    };
    walk(folderPath, folder, 0);
  }
  if (files.length > 20) return { error: "技能附件超过 20 个" };
  return { name, head, files, issues };
}
