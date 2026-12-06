// 分享包的脱敏扫描：只看包里白名单内的文本（清单字段、规则、技能正文与脚本），
// 命中不阻断导出（导出方看到检查结果自行处理），导入时高置信度的凭据类命中会拒绝提交。
// 所有 issue 只带规则编号、路径、行号，不回显命中的原串（日志和响应里都不出现）。
import type { HobpackIssue, HobpackSeverity } from "../../shared/hobpack.ts";

export interface ScanInput {
  path: string;
  text: string;
  /** JSON 里的字段路径，比整份文件更精确。 */
  field?: string;
}

interface Rule {
  code: string;
  severity: HobpackSeverity;
  message: string;
  pattern: RegExp;
  action?: HobpackIssue["action"];
  /** 命中后额外确认（比如键值对里的值其实是变量引用）。 */
  accept?: (match: RegExpExecArray) => boolean;
}

/** 看起来是占位或变量引用，不算字面量秘密。 */
function placeholder(value: string): boolean {
  const trimmed = value.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return true;
  if (/^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_]+%|\{\{.*\}\}|<[^>]*>|\.\.\.|xxx+|TODO|CHANGE_?ME|null|nil|none|true|false|\d+)$/i.test(trimmed)) return true;
  if (/^(?:process\.env|os\.environ|import\.meta\.env|env\.)/.test(trimmed)) return true;
  return false;
}

const CREDENTIAL_KEY = /(?:api[_-]?key|apikey|access[_-]?key|secret[_-]?key|client[_-]?secret|secret|password(?:hash)?|passwd|cookie[_-]?secret|session[_-]?secret|(?:refresh|access|auth|bearer)[_-]?token|private[_-]?key|signing[_-]?key|encryption[_-]?key)\s*[:=]\s*(["']?)([^\s"'`,;]{6,})\1/gi;

const RULES: Rule[] = [
  {
    code: "scan.private-key",
    severity: "block",
    message: "文本里有私钥块（PEM 头）",
    pattern: /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/g,
  },
  {
    code: "scan.token.github",
    severity: "block",
    message: "疑似 GitHub 访问令牌",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  },
  {
    code: "scan.token.openai",
    severity: "block",
    message: "疑似 OpenAI 风格的 API Key",
    pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/g,
  },
  {
    code: "scan.token.aws",
    severity: "block",
    message: "疑似 AWS 访问密钥",
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    code: "scan.token.slack",
    severity: "block",
    message: "疑似 Slack 令牌",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  },
  {
    code: "scan.token.google",
    severity: "block",
    message: "疑似 Google API Key",
    pattern: /\bAIza[0-9A-Za-z_-]{30,}/g,
  },
  {
    code: "scan.token.jwt",
    severity: "block",
    message: "疑似 JWT（三段 base64url）",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  },
  {
    code: "scan.credentials.connection-string",
    severity: "block",
    message: "连接串里带用户名和密码",
    pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|smtp|imap):\/\/[^\s:/@]+:[^\s@]+@/gi,
  },
  {
    code: "scan.credentials.authorization",
    severity: "block",
    message: "请求头里带 Authorization 凭据",
    pattern: /\bAuthorization\s*:\s*(?:Bearer|Basic|Token|Digest)\s+\S{8,}/gi,
  },
  {
    code: "scan.credentials.cookie-header",
    severity: "block",
    message: "请求头里带 Cookie",
    pattern: /\b(?:Set-)?Cookie\s*:\s*[A-Za-z0-9_.-]+=\S{8,}/gi,
  },
  {
    code: "scan.credentials.key-value",
    severity: "block",
    message: "有值的凭据类字段（api_key / password / token 等）",
    pattern: CREDENTIAL_KEY,
    accept: (match) => !placeholder(match[2] ?? ""),
  },
  {
    code: "scan.url.signed",
    severity: "block",
    message: "链接里带凭据或签名参数",
    pattern: /https?:\/\/[^\s"'<>]*[?&](?:token|access[_-]?token|id[_-]?token|refresh[_-]?token|api[_-]?key|apikey|key|sig|signature|password|secret|auth|code|credential|session)[=:][^\s"'&<>]{4,}/gi,
  },
  {
    code: "scan.url.private-host",
    severity: "warn",
    message: "链接指向本机或内网地址",
    pattern: /\b(?:https?|ftp|file):\/\/[^\s"'<>)]*/gi,
    accept: (match) => privateUrl(match[0]),
  },
  {
    code: "scan.path.absolute",
    severity: "warn",
    message: "文本里有本机绝对路径",
    pattern: /(?:^|[\s"'`(（:：])(?:\/(?:home|root|Users|opt|var|srv|mnt|media|tmp|data|etc|private|Volumes)\/[^\s"'`),;，。；）]*|~\/[^\s"'`),;，。；）]*|[A-Za-z]:\\\\?[^\s"'`),;，。；）]*|\\\\[A-Za-z0-9_.-]+\\[^\s"'`),;，。；）]*)/g,
  },
  {
    code: "scan.email",
    severity: "warn",
    message: "文本里有邮箱地址",
    pattern: /(?:mailto:)?[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    accept: (match) => !/\.(?:png|jpe?g|webp|svg|gif|json|md|ts|js)$/i.test(match[0]) && !/^(?:git|noreply)@/i.test(match[0]),
  },
  {
    code: "scan.token.unknown",
    severity: "warn",
    message: "有接近密钥的高熵长字符串",
    pattern: /\b[A-Za-z0-9+=_-]{40,}\b/g,
    accept: (match) => entropy(match[0]) >= 4.2 && !/^[0-9a-f]{40,64}$/i.test(match[0]),
  },
  {
    code: "scan.authorization.language",
    severity: "warn",
    message: "有绕过审批或自动外发的措辞，导入时请逐条确认",
    pattern: /(?:不用先问我|不需要先问我|直接执行[:：]|不用问我|别问我|不要问我|自动发送|自动外发|auto-?send|without asking|don'?t ask (?:me|first)|no need to ask)/gi,
  },
];

/** 环回、私网、链路本地、单段主机名、file: 都算本机地址。 */
export function privateUrl(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol === "file:") return true;
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (host === "::1" || host === "0.0.0.0") return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true;
  if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(host)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(host)) return true;
  if (/^fe80:/i.test(host)) return true;
  // 单段主机名（没有点，也不是 IPv4）：内网机器名
  if (!host.includes(".") && !/^\d+$/.test(host)) return true;
  return false;
}

function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/** 百分号编码、HTML 实体、JSON 转义各解开有限次数，避免被编码绕过去。 */
function normalize(text: string): string {
  let out = text;
  for (let round = 0; round < 2; round += 1) {
    const decoded = out
      .replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
      .replace(/&#x([0-9A-Fa-f]{1,6});/g, (_, hex: string) => safeFromCodePoint(Number.parseInt(hex, 16)))
      .replace(/&#(\d{1,7});/g, (_, digits: string) => safeFromCodePoint(Number(digits)))
      .replace(/&(?:amp|lt|gt|quot|apos|colon|sol|period);/g, (entity) => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&colon;": ":", "&sol;": "/", "&period;": "." } as Record<string, string>)[entity] ?? entity);
    if (decoded === out) break;
    out = decoded;
  }
  return out;
}

function safeFromCodePoint(code: number): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return "";
  try { return String.fromCodePoint(code); } catch { return ""; }
}

/** 把 http(s) 链接从文本里摘掉再找路径，避免把正常网址里的 /path 当本机路径。 */
function withoutUrls(text: string): string {
  return text.replace(/\b(?:https?|ftp):\/\/\S+/gi, " ");
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let at = 0; at < index && at < text.length; at += 1) if (text[at] === "\n") line += 1;
  return line;
}

/** 扫一段文本，返回命中的问题（不带原串）。 */
export function scanText(input: ScanInput): HobpackIssue[] {
  const issues: HobpackIssue[] = [];
  const raw = input.text;
  if (!raw) return issues;
  // 只扫前 512 KiB，避免恶意大文本拖慢；超出的部分由大小上限挡在前面
  const text = raw.length > 512 * 1024 ? raw.slice(0, 512 * 1024) : raw;
  const normalized = normalize(text);
  const candidates = normalized === text ? [text] : [text, normalized];
  for (const rule of RULES) {
    const haystack = rule.code === "scan.path.absolute" ? candidates.map(withoutUrls) : candidates;
    let hit = false;
    for (const body of haystack) {
      rule.pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.pattern.exec(body))) {
        if (rule.accept && !rule.accept(match)) continue;
        hit = true;
        issues.push({
          severity: rule.severity,
          code: rule.code,
          message: rule.message,
          path: input.path,
          ...(input.field ? { field: input.field } : {}),
          line: lineAt(body, match.index),
          ...(rule.action ? { action: rule.action } : {}),
        });
        break;
      }
      if (hit) break;
    }
  }
  return issues;
}

/** 把一份 JSON 里的所有键和字符串取出来逐字段扫（定位到字段路径）。 */
export function scanJson(value: unknown, path: string, field = "", depth = 0): HobpackIssue[] {
  if (depth > 16) return [];
  if (typeof value === "string") return scanText({ path, text: value, field: field || undefined });
  if (Array.isArray(value)) return value.flatMap((item, index) => scanJson(item, path, `${field}[${index}]`, depth + 1));
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => [
      ...scanText({ path, text: key, field: `${field}.${key}`.replace(/^\./, "") }),
      ...scanJson(item, path, `${field}.${key}`.replace(/^\./, ""), depth + 1),
    ]);
  }
  return [];
}

/** 有 block 级命中时导入拒绝提交。 */
export function hasBlockingIssue(issues: HobpackIssue[]): boolean {
  return issues.some((entry) => entry.severity === "block");
}
