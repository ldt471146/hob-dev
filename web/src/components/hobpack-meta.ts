// 分享包界面的小工具：错误码转人话、包内路径拼装、问题条目的分类与文案。
// 只放纯函数，组件在 HobpackIssues.tsx / HobpackExport.tsx / HobpackImport.tsx。
import { t } from "../../../shared/i18n.ts";
import type { HobpackIssue, HobpackKind, HobpackSkillPlan } from "../../../shared/hobpack.ts";
import { ApiError } from "../api.ts";

/** 「助手」还是「群」：导出预览、导入预览的标题旁边都用它。 */
export function packKindLabel(kind: HobpackKind): string {
  return kind === "group" ? t("群") : t("助手");
}

/** 服务端错误码 → 一句人话；认不出来的码回落到服务端给的原文。 */
export function packErrorText(error: unknown): string {
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : String(error);
  switch (error.code) {
    case "HOBPACK_TOO_LARGE": return t("文件太大：一个包最多 10 MB。");
    case "HOBPACK_NOT_ZIP": return t("这不是一个 .hobpack 文件：它不像 ZIP，或者已经损坏。");
    case "HOBPACK_SCHEMA_UNSUPPORTED": return t("这个包的格式版本不认识，先升级 Hob 再导入。");
    case "HOBPACK_MIN_VERSION_UNSUPPORTED": return t("这个包要求更高版本的 Hob。");
    case "HOBPACK_EXPIRED": return t("预览已经过期（30 分钟或 Hob 重启过），请重新选一次文件。");
    case "HOBPACK_PLAN_STALE": return t("计划已经变过了，正在重新预览。");
    case "HOBPACK_APPROVAL_REQUIRED": return t("还有脚本没有逐条确认。");
    case "HOBPACK_HASH_MISMATCH": return t("包的内容和预览时不一致，请重新导入。");
    case "HOBPACK_CONFLICT": return t("目标名字或 ID 已经被占用了。");
    case "HOBPACK_FORBIDDEN": return t("这次请求被拒绝了，刷新页面再试。");
    default: return error.message;
  }
}

/** 服务端建议的处理方式：说清「已经怎么处理了」，别让人以为自己还要动手。 */
export function issueActionLabel(action: HobpackIssue["action"]): string | null {
  switch (action) {
    case "removed": return t("已移除");
    case "skipped": return t("已跳过");
    case "replaced": return t("已替换");
    case "review": return t("请确认");
    case "blocked": return t("已阻断");
    default: return null;
  }
}

/** 一条问题的定位：包内路径（有行号就带上）。 */
export function issueWhere(issue: HobpackIssue): string {
  const where = issue.path ?? issue.field ?? "";
  return issue.line ? t("{where} 第 {line} 行", { where, line: issue.line }) : where;
}

/** 技能在包里的目录：assistants/<ref>/skills/<name> 或 group/skills/<name>。 */
export function skillArchiveDir(skill: Pick<HobpackSkillPlan, "owner" | "name">): string {
  const owner = skill.owner === "group" ? "group" : `assistants/${skill.owner.slice("assistant:".length)}`;
  return `${owner}/skills/${skill.name}`;
}

/** 技能里一个文件在包里的完整路径（读原文、逐条确认脚本都用它）。 */
export function skillFilePath(skill: Pick<HobpackSkillPlan, "owner" | "name">, path: string): string {
  return `${skillArchiveDir(skill)}/${path}`;
}

/** 技能的唯一键：owner + 名字，前后端都用它指一个技能。 */
export function skillKey(skill: Pick<HobpackSkillPlan, "owner" | "name">): string {
  return `${skill.owner}/${skill.name}`;
}

/** 所有者（"assistant:<ref>" / "group" / "topic:<ref>"）在界面上的说法。 */
export function ownerLabel(owner: string, names: Record<string, string>): string {
  if (owner === "group") return t("群");
  if (owner.startsWith("assistant:")) {
    const ref = owner.slice("assistant:".length);
    return names[ref] ?? t("助手 {ref}", { ref });
  }
  if (owner.startsWith("topic:")) {
    const ref = owner.slice("topic:".length);
    return t("话题 {ref}", { ref });
  }
  return owner;
}
