// 分享包检查结果（脱敏扫描命中、计划冲突）的列表：按严重程度分组，逐条给定位和处理方式。
// 导出预览、导入预览共用；文案里不出现命中的原文（服务端只给规则和位置）。
import { t } from "../../../shared/i18n.ts";
import type { HobpackIssue, HobpackSeverity } from "../../../shared/hobpack.ts";
import { Icon } from "../icons.tsx";
import { issueActionLabel, issueWhere } from "./hobpack-meta.ts";

const ORDER: HobpackSeverity[] = ["block", "warn", "info"];

function severityTitle(severity: HobpackSeverity, count: number, exportMode: boolean): string {
  // 导出时 block 只是「强烈建议处理」（包还能生成）；导入时是真的挡住提交
  if (severity === "block") return exportMode ? t("{n} 条强烈建议处理", { n: count }) : t("{n} 条必须处理", { n: count });
  if (severity === "warn") return t("{n} 条建议处理", { n: count });
  return t("{n} 条说明", { n: count });
}

/** 一条问题的图标：必须处理用警告三角，其余用小圆点。 */
function IssueMark({ severity }: { severity: HobpackSeverity }) {
  if (severity === "block") return <Icon name="alert" size={14} className="hobpack-issue-ic block" />;
  return <span className={`hobpack-issue-dot ${severity}`} aria-hidden="true" />;
}

export function HobpackIssues({ issues, compact = false, exportMode = false }: { issues: HobpackIssue[]; compact?: boolean; exportMode?: boolean }) {
  if (!issues.length) return null;
  return (
    <div className={`hobpack-issues${compact ? " compact" : ""}`}>
      {ORDER.map((severity) => {
        const list = issues.filter((issue) => issue.severity === severity);
        if (!list.length) return null;
        return (
          <section className={`hobpack-issue-group ${severity}`} key={severity}>
            <div className="hobpack-issue-head">{severityTitle(severity, list.length, exportMode)}</div>
            <ul>
              {list.map((issue, index) => {
                const where = issueWhere(issue);
                const action = issueActionLabel(issue.action);
                return (
                  <li key={`${issue.code}:${where}:${index}`}>
                    <IssueMark severity={severity} />
                    <span className="hobpack-issue-text">
                      {issue.message}
                      {where ? <span className="hobpack-issue-where">{where}</span> : null}
                      {issue.items?.length ? (
                        <details className="hobpack-issue-items">
                          <summary>{t("查看清单（{n}）", { n: issue.items.length })}</summary>
                          <ul>
                            {issue.items.map((item, itemIndex) => <li key={itemIndex}>{item}</li>)}
                          </ul>
                        </details>
                      ) : null}
                    </span>
                    {action ? <span className="hobpack-issue-action">{action}</span> : null}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
