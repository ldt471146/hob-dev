import { t } from "../../shared/i18n.ts";
import { commandSummary } from "../../shared/command.ts";
import type { ActivityLine } from "../../shared/types.ts";

/** 活动行的动词和正文；命令去掉 cd/timeout/ssh 外壳。 */
export function activityParts(line: ActivityLine): [string, string] {
  const labels: Record<string, string> = { 读: t("读取"), 跑: t("运行"), 改: t("修改"), 写: t("写入"), 搜: t("搜索") };
  return [labels[line.verb] ?? line.verb, line.verb === "跑" ? commandSummary(line.text) : line.text];
}
