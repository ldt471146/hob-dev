// 社区市场界面的小工具：类型名、安装量、相对时间、版本比较、错误码转人话。
// 只放纯函数，界面在 Community*.tsx / HobpackIcon.tsx。
import { t } from "../../../shared/i18n.ts";
import { newerPluginVersion } from "../../../shared/plugin-version.ts";
import { communityVersionCompatible, type CommunityKind, type CommunityStatus } from "../../../shared/community.ts";
import { ApiError } from "../api.ts";

/** 「助手」还是「群」：卡片、详情、安装预览都用它。 */
export function communityKindLabel(kind: CommunityKind): string {
  return kind === "group" ? t("群") : t("助手");
}

/** 安装量：1200 → 1.2k；没有统计（首版恒为 null）就返回 null，界面直接不显示。 */
export function communityInstalls(value: number | null | undefined): string | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return null;
  if (value < 1000) return String(Math.round(value));
  const k = value / 1000;
  return `${k < 10 ? k.toFixed(1) : Math.round(k)}k`;
}

/** 更新时间：刚刚 / 12 分钟前 / 3 小时前 / 2 天前 / 1 周前 / 4 个月前 / 2 年前。 */
export function communityWhen(iso: string | undefined, now = Date.now()): string {
  if (!iso) return "";
  const time = new Date(iso).getTime();
  if (!Number.isFinite(time)) return "";
  const mins = Math.max(0, Math.round((now - time) / 60000));
  if (mins < 1) return t("刚刚");
  if (mins < 60) return t("{n} 分钟前", { n: mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return t("{n} 小时前", { n: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return t("{n} 天前", { n: days });
  if (days < 30) return t("{n} 周前", { n: Math.floor(days / 7) });
  if (days < 365) return t("{n} 个月前", { n: Math.floor(days / 30) });
  return t("{n} 年前", { n: Math.floor(days / 365) });
}

/** 索引里的版本状态：列表默认只给已发布的，详情里可能看到另外两种。 */
export function communityStatusLabel(status: CommunityStatus): string {
  if (status === "withdrawn") return t("已下架");
  if (status === "revoked") return t("已撤销");
  return t("已发布");
}

/** 包里写的模型用途（manifest 里是 conversation / work / allowed）→ 界面说法。 */
export function communityModelUse(use: string): string {
  if (use === "conversation") return t("对话");
  if (use === "work") return t("工作");
  if (use === "allowed") return t("可选");
  return use;
}

/** 本机版本够不够装这个包（无法解析时按不够算，和「兼容」字段一致）。 */
export function communityCompatible(minHobVersion: string, currentVersion: string): boolean {
  return communityVersionCompatible(minHobVersion, currentVersion);
}

/** a 比 b 新（严格 SemVer；解析不了就是 false）。 */
export function communityNewer(a: string, b: string): boolean {
  return newerPluginVersion(a, b);
}

/** 标签最多显示几个，剩下的折成「+n」。 */
export function communityTagSplit(tags: string[], max = 3): { shown: string[]; rest: number } {
  if (tags.length <= max) return { shown: tags, rest: 0 };
  return { shown: tags.slice(0, max), rest: tags.length - max };
}

/** 来源链接只显示 host + path，不显示协议和查询串。 */
export function communitySourceLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.hostname}${parsed.pathname.replace(/\/$/, "")}`;
  } catch {
    return url;
  }
}

/** 服务端错误码 → 一句人话；认不出来的码回落到服务端给的原文。 */
export function communityErrorText(error: unknown): string {
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : String(error);
  switch (error.code) {
    case "COMMUNITY_NOT_FOUND": return t("社区里没有这个包，可能已经被作者下架了。");
    case "COMMUNITY_WITHDRAWN": return t("这个版本已下架，不能再安装。");
    case "COMMUNITY_TOKEN_MISSING": return t("还没有配置 GitHub 令牌，先把令牌填进投稿设置。");
    case "COMMUNITY_GITHUB_FAILED": return t("GitHub 那边没通过：检查令牌的权限，或者稍后再试。");
    case "COMMUNITY_METADATA_INVALID": return t("投稿信息有问题：{error}", { error: error.message });
    case "COMMUNITY_VERSION_CONFLICT": return t("同一个版本号已经发过别的包，把版本号改大一点。");
    case "COMMUNITY_ID_CONFLICT": return t("这个标识已经被另一种包占用了，换一个标识。");
    case "COMMUNITY_EXPORT_EXPIRED": return t("导出快照过期了（30 分钟），重新预检一次再投稿。");
    case "COMMUNITY_TOO_LARGE": return t("包太大了，社区上限是 10 MB。");
    case "COMMUNITY_HASH_MISMATCH": return t("下载的内容和索引里记录的不一致，已丢弃。可以稍后再试。");
    case "COMMUNITY_MIN_VERSION": return t("这个包要求更高版本的 Hob。");
    case "COMMUNITY_ARTIFACT_UNAVAILABLE": return t("包下载不下来：来源地址失效或者网络不通。");
    case "COMMUNITY_INDEX_UNAVAILABLE": return t("读不到社区索引：可能没联网，或者索引地址写错了。");
    case "COMMUNITY_FORBIDDEN": return t("这次请求被拒绝了，刷新页面再试。");
    case "COMMUNITY_BUSY": return t("另一个安装操作正在进行，等几秒再试。");
    case "COMMUNITY_TARGET_MISSING": return t("本地已经找不到这次导入的助手/群了。");
    case "COMMUNITY_TARGET_ARCHIVED": return t("这次导入的助手/群已经归档了，先恢复回来再操作。");
    case "COMMUNITY_KIND_CHANGED": return t("作者把这个包从助手改成了群（或反之），同一个 id 不能换类型。");
    case "COMMUNITY_UPGRADE_BLOCKED": return t("目标助手还有任务在跑，等任务结束再升级。");
    case "COMMUNITY_SNAPSHOT_UNAVAILABLE": return t("找不到这次升级前的快照，无法安全回滚。");
    case "COMMUNITY_SCAN_BLOCKED": return t("包里有必须先处理的内容，逐条确认后才能发布。");
    case "COMMUNITY_SCAN_UNACKNOWLEDGED": return t("还有敏感内容没有逐条确认，请先完成扫描确认。");
    case "HOBPACK_APPROVAL_REQUIRED": return t("还有脚本没有逐条确认。");
    case "HOBPACK_HASH_MISMATCH": return t("隔离区里的文件内容和导入时不一致，拒绝启用。");
    case "HOBPACK_CONFLICT": return error.message;
    default: return error.message;
  }
}
