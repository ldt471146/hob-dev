// 群会话的上下文卡：每个成员一行（头像、名字、用量条、整理 / 清空），底部一行群时间线。
// 群里每个成员各有一份自己的上下文，整理、清空都只影响这个成员在这个群里的那一份对话，
// 不碰它的单聊和别的群，也不碰群时间线。接口契约见 shared/context.ts；
// 写操作要带 X-Hob-Context-Request（见 api.ts 的 contextApi）。
import { useEffect, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { ContextUsage, GroupContextMember, GroupContextTimeline, GroupContextView } from "../../../shared/context.ts";
import type { AssistantSummary } from "../../../shared/types.ts";
import { contextApi } from "../api.ts";
import { contextLevel } from "../context-usage.ts";
import { messagesNote, usageLine } from "../context-text.ts";
import { emptyMemberNote, foldMembers, groupContextError, orderMembers, timelineLine, withUsage, GROUP_CONTEXT_FOLD } from "../group-context.ts";
import { fmtTokens } from "../util.ts";
import { AssistantAvatar } from "../sprites.tsx";
import { Icon } from "../icons.tsx";
import { useAppSelect } from "../store.ts";
import { DelayedText } from "./Empty.tsx";
import { ContextResetDialog } from "./ContextResetDialog.tsx";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 一行：头像 + 名字 + 整理 / 清空，下面是用量条和两行小字。 */
export function GroupContextRow({ member, assistant, compacting, resetting, notice, onCompact, onReset }: {
  member: GroupContextMember;
  /** 头像用；找不到这个助手时退回默认果冻 */
  assistant?: Pick<AssistantSummary, "id" | "name" | "sprite">;
  /** 这一行正在整理（请求在路上，或者服务端正在压） */
  compacting: boolean;
  /** 这一行正在清空 */
  resetting: boolean;
  notice?: { text: string; bad: boolean };
  onCompact: () => void;
  onReset: () => void;
}) {
  const percent = member.percent;
  const level = contextLevel(percent);
  const width = Math.max(0, Math.min(100, percent ?? 0));
  const quiet = member.messages === 0;
  return (
    <div className="gctx-row">
      <div className="gctx-head">
        <span className="gctx-avatar">
          <AssistantAvatar assistant={assistant ?? { id: member.assistantId, name: member.name, sprite: "sphere" }} size={24} />
        </span>
        <span className="gctx-name" title={member.name}>{member.name}</span>
        <span className="gctx-acts">
          <button
            type="button"
            className="ctx-btn gctx-btn"
            aria-label={t("整理 {name} 的上下文", { name: member.name })}
            title={t("把前面的对话压成一条摘要，省出上下文")}
            disabled={compacting || resetting}
            onClick={onCompact}
          >
            <Icon name="shrink" size={13} />
            <span className="gctx-label">{compacting ? t("正在整理…") : t("整理")}</span>
          </button>
          <button
            type="button"
            className="ctx-btn danger gctx-btn"
            aria-label={t("清空 {name} 在这个群里的上下文", { name: member.name })}
            title={t("只清空这个成员在这个群里的对话")}
            disabled={compacting || resetting}
            onClick={onReset}
          >
            <Icon name="trash" size={13} />
            <span className="gctx-label">{t("清空")}</span>
          </button>
        </span>
      </div>
      <div
        className={`ctx-meter${level ? ` ${level}` : ""}`}
        role="progressbar"
        aria-label={t("{name}的上下文用量", { name: member.name })}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent === null ? undefined : Math.round(percent)}
      >
        <span className="ctx-fill" style={{ width: `${width}%` }} />
      </div>
      {quiet ? <div className="ctx-note">{emptyMemberNote(member)}</div> : <>
        <div className="gctx-line">{usageLine(member)}</div>
        <div className="ctx-note">{messagesNote(member)}</div>
      </>}
      {notice ? <div className={notice.bad ? "ctx-error" : "ctx-ok"} role={notice.bad ? "alert" : undefined}>{notice.text}</div> : null}
    </div>
  );
}

/**
 * 成员列表：成员多时先展开前 5 个，其余折成「还有 N 个」；最后一行小字说明群时间线。
 * 不画时间线的用量条：它只是显示用的，不属于任何人的上下文。
 */
export function GroupContextList({ members, assistants, timeline, compacting, resetting, notice, onCompact, onReset }: {
  members: readonly GroupContextMember[];
  assistants: readonly AssistantSummary[];
  timeline: GroupContextTimeline;
  /** 正在整理的那个成员 id */
  compacting: string;
  /** 正在清空的那个成员 id */
  resetting: string;
  notice: { id: string; text: string; bad: boolean } | null;
  onCompact: (member: GroupContextMember) => void;
  onReset: (member: GroupContextMember) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { shown, hidden } = foldMembers(members, expanded);
  return (
    <>
      {shown.map((member) => (
        <GroupContextRow
          key={member.assistantId}
          member={member}
          assistant={assistants.find((assistant) => assistant.id === member.assistantId)}
          compacting={compacting === member.assistantId || member.compacting}
          resetting={resetting === member.assistantId}
          notice={notice?.id === member.assistantId ? notice : undefined}
          onCompact={() => onCompact(member)}
          onReset={() => onReset(member)}
        />
      ))}
      {hidden > 0 ? (
        <button type="button" className="gctx-more" onClick={() => setExpanded(true)}>{t("还有 {n} 个", { n: hidden })}</button>
      ) : null}
      {expanded && members.length > GROUP_CONTEXT_FOLD ? (
        <button type="button" className="gctx-more" onClick={() => setExpanded(false)}>{t("收起")}</button>
      ) : null}
      <div className="gctx-timeline">{timelineLine(timeline)}</div>
    </>
  );
}

/**
 * 群会话的上下文卡：数字来自 GET /api/groups/:id/context；
 * 整理 / 清空按成员走，返回的用量直接换到那一行上。
 */
export function GroupContextCard({ groupId }: { groupId: string }) {
  const assistants = useAppSelect((s) => s.assistants);
  const ownerId = useAppSelect((s) => s.groups.find((group) => group.id === groupId)?.ownerId);
  const [view, setView] = useState<GroupContextView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [compacting, setCompacting] = useState("");
  const [resetting, setResetting] = useState("");
  const [notice, setNotice] = useState<{ id: string; text: string; bad: boolean } | null>(null);
  const [target, setTarget] = useState<GroupContextMember | null>(null);
  const [dialogError, setDialogError] = useState("");

  const load = () => {
    setLoading(true);
    setError("");
    contextApi
      .groupView(groupId)
      .then(setView)
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    let live = true;
    setView(null);
    setError("");
    setNotice(null);
    setCompacting("");
    setResetting("");
    setLoading(true);
    contextApi
      .groupView(groupId)
      .then((next) => { if (live) setView(next); })
      .catch((e: unknown) => { if (live) setError(errorText(e)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [groupId]);

  const replaceUsage = (assistantId: string, usage: ContextUsage) => {
    setView((current) => current
      ? { ...current, members: current.members.map((member) => (member.assistantId === assistantId ? withUsage(member, usage) : member)) }
      : current);
  };

  const compact = async (member: GroupContextMember) => {
    if (compacting) return;
    setCompacting(member.assistantId);
    setNotice(null);
    try {
      const result = await contextApi.compact(member.assistantId, undefined, groupId);
      replaceUsage(member.assistantId, result.usage);
      setNotice({
        id: member.assistantId,
        text: t("已压缩，从 {before} 降到 {after}", { before: fmtTokens(result.tokensBefore), after: fmtTokens(result.estimatedTokensAfter) }),
        bad: false,
      });
    } catch (e) {
      setNotice({ id: member.assistantId, text: groupContextError(e, "compact"), bad: true });
    } finally {
      setCompacting("");
    }
  };

  const reset = async (member: GroupContextMember, keepSummary: boolean) => {
    if (resetting) return;
    setResetting(member.assistantId);
    setDialogError("");
    try {
      const result = await contextApi.reset(member.assistantId, { keepSummary, groupId });
      replaceUsage(member.assistantId, result.usage);
      setTarget(null);
      setNotice({
        id: member.assistantId,
        text: result.keptSummary
          ? t("已清空对话，留下了要点摘要（丢掉 {n} 条消息）", { n: result.removedMessages })
          : t("已清空对话（丢掉 {n} 条消息）", { n: result.removedMessages }),
        bad: false,
      });
    } catch (e) {
      setDialogError(groupContextError(e, "reset"));
    } finally {
      setResetting("");
    }
  };

  const members = view ? orderMembers(view.members, ownerId) : [];
  return (
    <>
      <div className="group-card ctx-card gctx">
        <div className="ctx-head">
          <span>{t("上下文")}</span>
          {view && view.members.length > 0 ? <span className="ctx-note">{t("{n} 位成员", { n: view.members.length })}</span> : null}
        </div>
        {!view && loading ? <div className="ctx-note gctx-state"><DelayedText text={t("正在读取…")} /></div> : null}
        {!view && error ? (
          <div className="badline gctx-state">{t("加载失败：{error}", { error })} <button type="button" onClick={load}>{t("重试")}</button></div>
        ) : null}
        {view && !view.members.length ? <div className="ctx-note gctx-state">{t("群里还没有成员。")}</div> : null}
        {view ? (
          <GroupContextList
            key={groupId}
            members={members}
            assistants={assistants}
            timeline={view.timeline}
            compacting={compacting}
            resetting={resetting}
            notice={notice}
            onCompact={(member) => void compact(member)}
            onReset={(member) => { setDialogError(""); setTarget(member); }}
          />
        ) : null}
      </div>

      {target ? (
        <ContextResetDialog
          title={t("清空 {name} 的上下文", { name: target.name })}
          warning={<>
            <div className="ctx-warn">{t("只清空这个成员在这个群里的对话，它的单聊和别的群不受影响。")}</div>
            <div className="ctx-warn">{t("助手档案、技能、记忆和任务不受影响。")}</div>
          </>}
          confirmLabel={t("我确认清空 {name} 在这个群里的对话", { name: target.name })}
          error={dialogError}
          busy={Boolean(resetting)}
          onClose={() => { if (!resetting) setTarget(null); }}
          onConfirm={(keepSummary) => void reset(target, keepSummary)}
        />
      ) : null}
    </>
  );
}
