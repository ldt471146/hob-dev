import { currentLocale, t } from "../../shared/i18n.ts";
import type { Approval, AssistantSummary, Delegation, InheritedGroupModel, Job } from "../../shared/types.ts";
import type { KnowledgeEntry } from "../../shared/knowledge.ts";

export function followingModel(source: InheritedGroupModel["source"], name: string) {
  const label =
    source === "group" || source === "member"
      ? t("本群")
      : source === "topic"
        ? t("本话题默认")
        : source === "global"
          ? t("全局")
          : t("助手");
  return { text: t("跟随{label} · {name}", { label, name }), option: t("跟随{label}（{name}）", { label, name }) };
}

export function assistantStatus(assistant: Pick<AssistantSummary, "id" | "busy">, jobs: Job[], approvals: Approval[], delegations: Delegation[]) {
  const own = jobs.filter((job) => job.assistantId === assistant.id);
  // 只有真等用户答的提问才算「等你确认」；任务提了问在等助手回（waiting），对用户来说还是在办
  // 群和话题里出的问题卡挂在那个群的行上，不再算到助手自己头上（不然首页同一件事出现两行）
  if (approvals.some((approval) => approval.status === "pending" && !approval.groupId && approval.assistantId === assistant.id && approval.source !== "job")) return "等你确认";
  // 转交出去的活算在收到转交的那个助手头上：交出去的一方这一轮已经说完了，等结果时是空闲的
  if (assistant.busy || own.some((job) => job.status === "running" || job.status === "waiting") || delegations.some((d) => d.status === "running" && d.to === assistant.id)) return "执行中";
  if (own.some((job) => job.status === "queued")) return "排队中";
  return "空闲";
}

export function sidebarJobs(jobs: Job[], assistantId: string) {
  const own = jobs.filter((job) => job.assistantId === assistantId);
  const last = own.filter((job) => !["running", "queued", "waiting"].includes(job.status) && job.endedAt).sort((a, b) => b.endedAt!.localeCompare(a.endedAt!))[0];
  const running = own.filter((job) => job.status === "running").sort((a, b) => (b.startedAt ?? b.createdAt).localeCompare(a.startedAt ?? a.createdAt))[0];
  return { running, last };
}

export function sidebarInfoValues(skillCount: number, knowledge: string, ruleCount: number) {
  return { skills: skillCount ? `${skillCount} ${t("个")}` : t("没有"), knowledge: knowledge || t("没有"), rules: ruleCount ? `${ruleCount} ${t("条")}` : t("没有") };
}

export function groupSidebarFiles(entries: KnowledgeEntry[], now = new Date()) {
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  monday.setDate(monday.getDate() - (monday.getDay() + 6) % 7);
  return { week: entries.filter((entry) => new Date(entry.updatedAt) >= monday), older: entries.filter((entry) => new Date(entry.updatedAt) < monday) };
}
