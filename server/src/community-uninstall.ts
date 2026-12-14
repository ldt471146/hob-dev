// 卸载（R9）：先校验所有要删的东西存在 → 再归档 → 最后删；任何一步失败就停，并把已完成到哪步报回去。
// 现在的 bug（设计 §1.3）：先归档助手、再调 deleteSkill 删技能，技能跟着助手目录进了归档，
// deleteSkill 找不到就报 400，卸载半路失败。所以顺序和口径都按 R9 重排：
// 1) 校验：目标助手/群在不在、能不能归档（主助手 / 有任务在跑）、隔离区那份在不在、要删的启用技能在不在；
// 2) 归档：先群后助手（助手是群主时，群里最后一个成员走了群会被一起归档，先归档群就不会互相打架）；
// 3) 删除：删隔离区目录；已启用的技能跟着它的助手/群一起进归档（就是 deleteSkill 的效果），
//    只有「技能属于一个不会被归档的助手」（导入时选了复用）时才单独走 deleteSkill。
import { existsSync, rmSync } from "node:fs";
import {
  COMMUNITY_ERROR_CODES,
  type CommunityUninstallResult,
  type CommunityUninstallStep,
} from "../../shared/community.ts";
import { archiveAssistant } from "./actions.ts";
import { assistantSkillsDir, listSkills } from "./assistant-skills.ts";
import { CommunityError } from "./community-errors.ts";
import {
  groupTargetState,
  assistantTargetState,
  installRecord,
  mutateInstalls,
  quarantineDirOf,
  type CommunityInstallRecord,
} from "./community-installs.ts";
import { deleteSkill } from "./delete-skill.ts";
import type { HobRuntime } from "./runtime.ts";

interface Preflight {
  group?: { id: string; name: string };
  assistants: { id: string; name: string }[];
  /** 要被删的隔离区目录（HOB_HOME 相对路径）。 */
  quarantine: { skill: string; path: string }[];
  /** 需要单独走 deleteSkill 的启用技能（所有者不会被归档）。 */
  live: { ownerId: string; name: string; skill: string }[];
  /** 不用动、但要说明原因的东西。 */
  notes: { step: CommunityUninstallStep["step"]; target: string; detail: string }[];
  problems: string[];
}

function preflight(runtime: HobRuntime, record: CommunityInstallRecord, deleteSkills: boolean): Preflight {
  const plan: Preflight = { assistants: [], quarantine: [], live: [], notes: [], problems: [] };
  if (record.target.group) {
    const group = runtime.store.group(record.target.group.id);
    const state = groupTargetState(runtime, record.target.group.id, record.target.group.name);
    if (group) {
      if (group.parentId) plan.problems.push(`「${group.name}」是话题，不能单独归档`);
      else plan.group = { id: group.id, name: group.name };
    } else {
      plan.notes.push({ step: "group", target: state.name, detail: state.state === "archived" ? "已归档" : "已经不在了" });
    }
  }
  const archivedIds = new Set<string>();
  for (const target of record.target.assistants) {
    const assistant = runtime.store.assistant(target.id);
    const state = assistantTargetState(runtime, target.id, target.name);
    if (!assistant) {
      plan.notes.push({ step: "assistant", target: state.name, detail: state.state === "archived" ? "已归档" : "已经不在了" });
      archivedIds.add(target.id);
      continue;
    }
    if (assistant.primary) plan.problems.push(`「${assistant.name}」是主助手，不能归档`);
    if (runtime.jobs.archiving.has(target.id)) plan.problems.push(`「${assistant.name}」正在归档，等它结束`);
    const busyJob = runtime.jobs.jobsFor(target.id).find((job) => ["queued", "running", "waiting"].includes(job.status) || (job.worktree && runtime.jobs.worktreeBusy(job.id)));
    if (busyJob) plan.problems.push(`「${assistant.name}」还有任务在跑（${busyJob.id}），等任务结束再卸载`);
    plan.assistants.push({ id: target.id, name: assistant.name });
  }
  const willArchive = new Set(plan.assistants.map((item) => item.id));
  if (!deleteSkills) return plan;
  for (const skill of record.skills) {
    const label = `${skill.owner}/${skill.name}`;
    if (skill.state === "deleted") {
      plan.notes.push({ step: "skill", target: label, detail: "已经删过了" });
      continue;
    }
    if (skill.state === "skipped") {
      plan.notes.push({ step: "skill", target: label, detail: "导入时就没导进来，没有要删的" });
      continue;
    }
    if (!skill.quarantinePath) {
      plan.notes.push({ step: "skill", target: label, detail: "迁移来的旧记录，没有隔离区路径" });
    } else if (!existsSync(quarantineDirOf(runtime.home, skill.quarantinePath))) {
      plan.notes.push({ step: "skill", target: label, detail: "隔离区目录已经不在了" });
    } else {
      plan.quarantine.push({ skill: label, path: skill.quarantinePath });
    }
    if (skill.state !== "active") continue;
    if (skill.owner === "group") {
      // 群会被归档，启用中的那份跟着群目录一起进归档
      if (!plan.group) plan.notes.push({ step: "skill", target: label, detail: "群不会被归档，启用的那份留在技能页" });
      continue;
    }
    const ownerId = skill.localOwnerId ?? record.target.assistants.find((assistant) => `assistant:${assistant.ref}` === skill.owner)?.id;
    if (!ownerId) {
      plan.notes.push({ step: "skill", target: label, detail: "找不到属于哪个助手，启用的那份留在技能页" });
      continue;
    }
    if (willArchive.has(ownerId)) continue;
    // 所有者不会被归档（导入时选了复用，或已经归档）：启用的那份要单独删
    const localName = skill.localName ?? skill.name;
    const dir = assistantSkillsDir(runtime.home, ownerId);
    if (!archivedIds.has(ownerId) && !listSkills(dir).some((item) => item.name === localName)) {
      plan.notes.push({ step: "skill", target: label, detail: "助手技能里已经找不到了" });
      continue;
    }
    if (archivedIds.has(ownerId)) {
      plan.notes.push({ step: "skill", target: label, detail: "助手已归档，启用的那份跟着归档了" });
      continue;
    }
    plan.live.push({ ownerId, name: localName, skill: label });
  }
  return plan;
}

export async function uninstallInstall(runtime: HobRuntime, communityId: string, options: { deleteSkills?: boolean } = {}): Promise<CommunityUninstallResult> {
  const record = installRecord(runtime.home, communityId);
  if (!record) throw new CommunityError(404, COMMUNITY_ERROR_CODES.notFound, "没有这条安装记录。");
  const plan = preflight(runtime, record, options.deleteSkills === true);
  if (plan.problems.length) {
    // 一步都没做：把缺什么、为什么不能做一起给前端
    throw new CommunityError(409, COMMUNITY_ERROR_CODES.badRequest, `卸载前检查没通过，什么都没动：${plan.problems.join("；")}`, { problems: plan.problems });
  }

  const steps: CommunityUninstallStep[] = [];
  const fail = (step: Pick<CommunityUninstallStep, "step" | "target">, error: string): CommunityUninstallResult => {
    steps.push({ ...step, status: "failed", detail: error });
    return { ok: false, steps, error };
  };
  for (const note of plan.notes) steps.push({ step: note.step, target: note.target, status: "skipped", detail: note.detail });

  // 先处理「所有者不会被归档」的启用技能：它们得在归档之前单独删掉
  for (const live of plan.live) {
    try {
      deleteSkill(runtime, live.ownerId, live.name);
      steps.push({ step: "skill", target: live.skill, status: "done", detail: "已从助手技能里删掉（移进技能归档）" });
    } catch (error) {
      return fail({ step: "skill", target: live.skill }, error instanceof Error ? error.message : String(error));
    }
  }

  if (plan.group) {
    try {
      await runtime.groups.archive(plan.group.id);
      steps.push({ step: "group", target: plan.group.name, status: "done" });
    } catch (error) {
      return fail({ step: "group", target: plan.group.name }, error instanceof Error ? error.message : String(error));
    }
  }
  for (const assistant of plan.assistants) {
    try {
      const result = await archiveAssistant(runtime, assistant.id);
      if (result.status !== 200) {
        const body = result.body as { error?: string };
        return fail({ step: "assistant", target: assistant.name }, body.error ?? `归档失败（HTTP ${result.status}）`);
      }
      steps.push({ step: "assistant", target: assistant.name, status: "done" });
    } catch (error) {
      return fail({ step: "assistant", target: assistant.name }, error instanceof Error ? error.message : String(error));
    }
  }

  for (const item of plan.quarantine) {
    try {
      rmSync(quarantineDirOf(runtime.home, item.path), { recursive: true, force: true });
      steps.push({ step: "skill", target: item.skill, status: "done", detail: "隔离区里的那份已删掉" });
    } catch (error) {
      return fail({ step: "skill", target: item.skill }, error instanceof Error ? error.message : String(error));
    }
  }

  try {
    mutateInstalls(runtime.home, (file) => {
      file.installs = file.installs.filter((item) => item.communityId !== communityId);
    });
    steps.push({ step: "ledger", target: record.name, status: "done", detail: "安装记录已清掉" });
  } catch (error) {
    return fail({ step: "ledger", target: record.name }, error instanceof Error ? error.message : String(error));
  }
  return { ok: true, steps };
}
