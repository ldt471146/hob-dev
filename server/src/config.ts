import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { renameSyncWithRetry } from "./fs-retry.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SESSION_ID, isValidSessionId } from "../../shared/sessions.ts";
import { isValidTopicId } from "./place.ts";
import { hashPassword, isPasswordHash } from "./password.ts";
import type { ThinkingLevel } from "../../shared/types.ts";

export type { ThinkingLevel };

/**
 * 启动用的配置（HOB_HOME/config.json）。界面能改的东西都在 settings.json，
 * 这里只留启动项：端口、host、密码哈希和 cookie 签名密钥。模型在设置 → 模型里。
 */
export interface HobConfig {
  host: string;
  port: number;
  /** scrypt 哈希，见 password.ts；明文密码在首次启动时转成它 */
  passwordHash: string;
  cookieSecret: string;
  /**
   * 是否信任反代头（X-Forwarded-For / X-Real-IP / X-Forwarded-Host/Proto）。
   * 默认关闭：只认这次连接的对端地址，客户端自带的反代头一律不看。
   * 只有 Hob 前面确实挂了一层反代（Caddy/nginx）时才打开，打开后取 XFF 的最后一跳。
   * 开关来自环境变量 HOB_TRUST_PROXY（优先）或 config.json 的 trustProxy。
   */
  trustProxy?: boolean;
}

export const DEFAULT_CONFIG: Omit<HobConfig, "passwordHash" | "cookieSecret"> = {
  host: "127.0.0.1",
  port: 30148,
  trustProxy: false,
};

export function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  return expandHome(env.HOB_HOME?.trim() || join(homedir(), ".hob"));
}

/** HOB_HOME 的布局版本；layout.json 里有它说明已经是 v2 布局。 */
export const LAYOUT_VERSION = 2;

/** 配置、凭据和引擎内部状态：/api/files 和读文件工具整个挡住。 */
export function systemDir(home: string): string {
  return join(home, "system");
}

/** 删了能重建的东西（缩略图、GitHub 抓取缓存、模型单价表）。 */
export function cacheDir(home: string): string {
  return join(home, "cache");
}

/** 分享包导入的暂存目录：解压后的待审字节放这里，提交或过期后删掉（在 system/ 下，页面和工具都读不到）。 */
export function hobpackStagingDir(home: string): string {
  return join(home, "system", "hobpack-staging");
}

/** 导入后未启用的技能隔离区：不是技能加载路径，也不写技能索引。 */
export function hobpackQuarantineDir(home: string): string {
  return join(home, "system", "hobpack-quarantine");
}

/** 导入记录：哪些包进来过、技能在隔离区的哪一份、有没有启用。 */
export function hobpackImportsFile(home: string): string {
  return join(home, "system", "hobpack-imports.json");
}

/** 社区市场的配置：索引地址、投稿仓库和分支（不含令牌，令牌在 secrets.json）。 */
export function communitySettingsFile(home: string): string {
  return join(home, "system", "community.json");
}

/** 安装账本：从市场装了什么、基线哈希、技能启用状态、快照列表（设计 §2.2）。 */
export function communityInstallsFile(home: string): string {
  return join(home, "system", "community-installs.json");
}

/** 安装账本的写锁：升级 / 启用 / 卸载期间独占（§2.2 约束）。 */
export function communityInstallsLockFile(home: string): string {
  return join(home, "system", "community-installs.lock");
}

/** 发布账本：本机发布过的包 id / 版本 / 仓库 / 时间 / 包哈希（设计 §2.6）。作者身份以它为准。 */
export function communityPublishedFile(home: string): string {
  return join(home, "system", "community-published.json");
}

/** 升级前快照目录（§2.3；快照本身由升级流程写，见 community-snapshots.ts）。 */
export function communitySnapshotsDir(home: string): string {
  return join(home, "system", "community-snapshots");
}

/** 社区索引和包文件的缓存：删了能重建。 */
export function communityCacheDir(home: string): string {
  return join(home, "cache", "community");
}

/** 引擎目录（凭据、资源）：Hob 自己管，放在 HOB_HOME 里。 */
export function engineDir(home: string): string {
  return join(home, "system", "engine");
}

/** 本地记忆插件的目录（插件在模块加载时就读这个环境变量）。 */
export function memoryDir(home: string): string {
  return join(home, "system", "memory");
}

/** Lore 连接的目录：Hob 自己的 config.json 在这里，不碰其他 Lore 客户端的那份。 */
export function loreDir(home: string): string {
  return join(home, "system", "lore");
}

/** 所有助手的根目录。 */
export function assistantsDir(home: string): string {
  return join(home, "assistants");
}

/** 一个助手的目录。 */
export function assistantDir(home: string, id: string): string {
  return join(home, "assistants", id);
}

/** 这个助手的任务目录。 */
export function assistantJobsDir(home: string, id: string): string {
  return join(assistantDir(home, id), "jobs");
}

/** 这个助手自己的上传、生图、页面、截图。 */
export function assistantFilesDir(home: string, id: string, kind?: "uploads" | "images" | "pages" | "screenshots" | "sent"): string {
  return kind ? join(assistantDir(home, id), "files", kind) : join(assistantDir(home, id), "files");
}

/** 安卓客户端分发目录：version.json（发布流程写）+ hob-client.apk（只由 /api/client/* 给）。 */
export function clientDir(home: string): string {
  return join(home, "client");
}

/** 客户端版本信息，发布流程写。 */
export function clientVersionPath(home: string): string {
  return join(clientDir(home), "version.json");
}

/** 客户端安装包。 */
export function clientApkPath(home: string): string {
  return join(clientDir(home), "hob-client.apk");
}

/** 助手的自定义图片头像：跟助手目录一起归档、备份和迁移（不由通用文件接口开放）。 */
export function assistantAvatarsDir(home: string, id: string): string {
  return join(assistantDir(home, id), "files", "avatars");
}

/** 助手自己跨轮保留的工作目录。 */
export function assistantWorkDir(home: string, id: string): string {
  return join(assistantDir(home, id), "work");
}

/** 群数据的根目录：一个群一个目录。 */
export function groupsDir(home: string): string {
  return join(home, "groups");
}

/** 一个群的目录：group.json、timeline.jsonl、state.json、members/、files/。 */
export function groupDir(home: string, gid: string): string {
  return join(groupsDir(home), gid);
}

/** 这个群里的文件（上传、生图这类产出）。 */
export function groupFilesDir(home: string, gid: string, kind?: "uploads" | "images"): string {
  return kind ? join(groupDir(home, gid), "files", kind) : join(groupDir(home, gid), "files");
}

/** 这个助手单聊里的待办：一份 json。 */
export function assistantTodosPath(home: string, id: string): string {
  return join(assistantDir(home, id), "todos.json");
}

/** 这个助手的话题根目录：一个话题一个目录。 */
export function assistantTopicsDir(home: string, id: string): string {
  return join(assistantDir(home, id), "topics");
}

/** 一个助手话题的目录：topic.json、router.jsonl、state.json、todos.json、rule-overrides.json。 */
export function assistantTopicDir(home: string, id: string, tid: string): string {
  if (!isValidTopicId(tid)) throw new Error(`话题 id 无效：${tid}`);
  return join(assistantTopicsDir(home, id), tid);
}

/** 这个助手话题里的待办：一份 json。 */
export function assistantTopicTodosPath(home: string, id: string, tid: string): string {
  return join(assistantTopicDir(home, id, tid), "todos.json");
}

export function assistantTopicFile(home: string, id: string, tid: string): string {
  return join(assistantTopicDir(home, id, tid), "topic.json");
}

export function assistantTopicStatePath(home: string, id: string, tid: string): string {
  return join(assistantTopicDir(home, id, tid), "state.json");
}

export function assistantTopicRuleOverridesPath(home: string, id: string, tid: string): string {
  return join(assistantTopicDir(home, id, tid), "rule-overrides.json");
}

export function assistantTopicRouterPath(home: string, id: string, tid: string): string {
  return join(assistantTopicDir(home, id, tid), "router.jsonl");
}

/**
 * 助手单聊的多会话目录：sessions/index.json（索引）+ sessions/<sid>.jsonl（每段对话一份）。
 * 迁移前的 router.jsonl 不搬不复制，原地当默认会话（见 server/src/sessions.ts）。
 */
export function assistantSessionsDir(home: string, id: string): string {
  return join(assistantDir(home, id), "sessions");
}

/** 这个助手单聊的会话索引。 */
export function assistantSessionsIndexPath(home: string, id: string): string {
  return join(assistantSessionsDir(home, id), "index.json");
}

/** 这个助手单聊里某一段非默认对话的文件。 */
export function assistantSessionPath(home: string, id: string, sid: string): string {
  if (!isValidSessionId(sid) || sid === DEFAULT_SESSION_ID) throw new Error(`会话 id 无效：${sid}`);
  return join(assistantSessionsDir(home, id), `${sid}.jsonl`);
}

/** 某一段非默认对话的待办：和默认会话的 todos.json 分开，切会话不串清单。 */
export function assistantSessionTodosPath(home: string, id: string, sid: string): string {
  if (!isValidSessionId(sid) || sid === DEFAULT_SESSION_ID) throw new Error(`会话 id 无效：${sid}`);
  return join(assistantSessionsDir(home, id), `${sid}.todos.json`);
}

/** 某一段非默认对话的本地状态（已读位置、表情回应）。 */
export function assistantSessionStatePath(home: string, id: string, sid: string): string {
  if (!isValidSessionId(sid) || sid === DEFAULT_SESSION_ID) throw new Error(`会话 id 无效：${sid}`);
  return join(assistantSessionsDir(home, id), `${sid}.state.json`);
}

/** 群成员的会话根目录：groups/<gid>/members/<aid>/（阶段 3 用，先留好位置）。 */
export function groupMemberDir(home: string, gid: string, assistantId: string): string {
  return join(groupDir(home, gid), "members", assistantId);
}

/** 群成员非默认会话的文件目录。 */
export function groupMemberSessionsDir(home: string, gid: string, assistantId: string): string {
  return join(groupMemberDir(home, gid, assistantId), "sessions");
}

/** 群成员的会话索引（和旧的 members/<aid>.jsonl 并排）。 */
export function groupMemberSessionsIndexPath(home: string, gid: string, assistantId: string): string {
  return join(groupMemberDir(home, gid, assistantId), "sessions.json");
}

/** 群成员某一段非默认对话的文件。 */
export function groupMemberSessionPath(home: string, gid: string, assistantId: string, sid: string): string {
  if (!isValidSessionId(sid) || sid === DEFAULT_SESSION_ID) throw new Error(`会话 id 无效：${sid}`);
  return join(groupMemberSessionsDir(home, gid, assistantId), `${sid}.jsonl`);
}

/** 这个群（话题）的待办：一份 json，群里的人共用。 */
export function groupTodosPath(home: string, gid: string): string {
  return join(groupDir(home, gid), "todos.json");
}

/** 归档群的地方：一个群一个目录，目录名是 <gid>-<归档时间>。 */
export function archiveGroupsDir(home: string): string {
  return join(home, "archive", "groups");
}

/** 归档助手的地方：一个助手一个目录，目录名是 <id>-<归档时间>。 */
export function archiveAssistantsDir(home: string): string {
  return join(home, "archive", "assistants");
}

/** v1 → v2 迁移记下的「旧路径 → 新路径」；会话文件里的老路径靠它解析。 */
export function movesFile(home: string): string {
  return join(systemDir(home), "moves.json");
}

export function layoutFile(home: string): string {
  return join(home, "layout.json");
}

const CONFIG_FILE = "config.json";
/** 搬进 settings.json 之后不再写回去的旧键。 */
export const LEGACY_MODEL_KEYS = ["routerModel", "routerThinking", "workerModel", "workerThinking"];


/** 里面有密码哈希和 cookieSecret：只给自己读写（和 secrets.json 一样 0600）。 */
function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSyncWithRetry(tmp, path);
}

/** 布尔环境变量：没设返回 undefined（好让调用方回落到配置文件），设了就按 1/true/yes/on 判定。 */
function envFlag(value: string | undefined): boolean | undefined {
  const text = (value ?? "").trim().toLowerCase();
  if (!text) return undefined;
  return ["1", "true", "yes", "on"].includes(text);
}

/** 读 HOB_HOME/system/config.json；首次启动时创建（cookieSecret 随机生成）。
 * 密码存哈希：文件里还是明文 password，或者用了 HOB_PASSWORD，就转成哈希写回。
 */
export function loadConfig(home: string, env: NodeJS.ProcessEnv = process.env): HobConfig {
  mkdirSync(systemDir(home), { recursive: true });
  // 对话、任务、引擎日志（MCP 服务发来的日志原样落盘）都在这里：只给本人读
  chmodSync(home, 0o700);
  const file = join(systemDir(home), CONFIG_FILE);
  let stored: Record<string, unknown> = {};
  if (existsSync(file)) {
    try { stored = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>; }
    catch (error) { throw new Error(`读取 ${file} 失败：${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
  }
  const plain = typeof stored.password === "string" ? stored.password.trim() : "";
  const fromEnv = (env.HOB_PASSWORD ?? "").trim();
  const storedHash = typeof stored.passwordHash === "string" ? stored.passwordHash.trim() : "";
  const passwordHash = isPasswordHash(storedHash)
    ? storedHash
    : plain || fromEnv
      ? hashPassword(plain || fromEnv)
      : "";
  if (!passwordHash) {
    throw new Error(
      `没有设置密码：请在 ${file} 里填 password（会转成哈希），或启动时设置 HOB_PASSWORD。`,
    );
  }
  const needWrite = !isPasswordHash(storedHash) || !stored.cookieSecret || hasLegacyModelKeys(home);
  const config: HobConfig = {
    host: (env.HOB_HOST ?? (typeof stored.host === "string" ? stored.host : "") ?? "").trim() || DEFAULT_CONFIG.host,
    port: Number(stored.port) > 0 ? Number(stored.port) : DEFAULT_CONFIG.port,
    passwordHash,
    cookieSecret:
      typeof stored.cookieSecret === "string" && stored.cookieSecret ? stored.cookieSecret : randomBytes(32).toString("hex"),
    // 环境变量优先（HOB_TRUST_PROXY=0 能关掉文件里的开关），否则看 config.json，默认不信任
    trustProxy: envFlag(env.HOB_TRUST_PROXY) ?? stored.trustProxy === true,
  };
  if (needWrite) writeConfig(home, config);
  return config;
}

function hasLegacyModelKeys(home: string): boolean {
  try {
    const stored = JSON.parse(readFileSync(join(systemDir(home), CONFIG_FILE), "utf8")) as Record<string, unknown>;
    return LEGACY_MODEL_KEYS.some((key) => key in stored);
  } catch {
    return false;
  }
}

/** 只写已知字段：搬走的旧键（模型、theme、timezone、maxJobs…）不留在文件里。 */
export function writeConfig(home: string, config: HobConfig): void {
  mkdirSync(systemDir(home), { recursive: true });
  const out = {
    host: config.host,
    port: config.port,
    passwordHash: config.passwordHash,
    cookieSecret: config.cookieSecret,
    trustProxy: config.trustProxy === true,
  };
  writeAtomic(join(systemDir(home), CONFIG_FILE), `${JSON.stringify(out, null, 2)}\n`);
}

/** 改密码：写回 config.json。 */
export function setPassword(home: string, config: HobConfig, password: string): HobConfig {
  const next: HobConfig = { ...config, passwordHash: hashPassword(password) };
  writeConfig(home, next);
  return next;
}
