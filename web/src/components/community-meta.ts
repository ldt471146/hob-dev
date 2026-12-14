// 社区市场界面的小工具：类型名、安装量、相对时间、版本比较、错误码转人话。
// 只放纯函数，界面在 Community*.tsx / HobpackIcon.tsx。
import { t } from "../../../shared/i18n.ts";
import { newerPluginVersion } from "../../../shared/plugin-version.ts";
import { communityErrorInfo, communityVersionCompatible, type CommunityErrorInfo, type CommunityKind, type CommunityStatus } from "../../../shared/community.ts";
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

/** 任意错误 → 错误码对应的标题 / 下一步 / 动作（设计 §3.7）。 */
export function communityErrorOf(error: unknown): CommunityErrorInfo {
  if (error instanceof ApiError) return communityErrorInfo(error.code ?? "", error.message);
  const message = error instanceof Error ? error.message : String(error);
  return communityErrorInfo("", message);
}

/** 服务端错误码 → 一句人话；内部走 communityErrorInfo(code).title，避免两套文案。 */
export function communityErrorText(error: unknown): string {
  return communityErrorOf(error).title;
}
