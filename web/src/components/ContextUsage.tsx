// 助手上下文：用量条 +「整理 / 清空」。放在对话详情（PanelRootDetails）里——
// 单聊看的是助手这条对话，话题看的是那个话题，群会话按成员各看各的（见 GroupContext.tsx）。
// 接口契约见 shared/context.ts；写操作要带 X-Hob-Context-Request（见 api.ts 的 contextApi）。
import { useEffect, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { ContextUsage as ContextUsageView } from "../../../shared/context.ts";
import { ApiError, contextApi } from "../api.ts";
import { rememberContextUsage } from "../context-usage.ts";
import { usageLevel, usageLine, usageNote } from "../context-text.ts";
import { fmtTokens } from "../util.ts";
import { ContextResetDialog } from "./ContextResetDialog.tsx";
import { GroupContextCard } from "./GroupContext.tsx";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 409 那几个错误码换成看得懂的原因（英文界面也翻得对），其它错误照服务端的话显示。 */
function errorOf(error: unknown, action: "compact" | "reset"): string {
  const code = error instanceof ApiError ? error.code : undefined;
  if (code === "CONTEXT_BUSY") return action === "compact" ? t("助手正在回复，等这一轮结束再整理。") : t("助手正在回复，等这一轮结束再清空。");
  if (code === "CONTEXT_COMPACTING") return t("正在整理上下文，请稍等。");
  if (code === "CONTEXT_NOTHING_TO_COMPACT") return t("这段对话还很短，没有可以整理的内容。");
  return errorText(error);
}

/** 对话详情里那张上下文卡：群会话按成员列出，单聊和话题是这一条对话的用量。 */
export function ContextUsageCard({ assistantId, topicId, groupId, sessionId }: { assistantId: string; topicId?: string; groupId?: string; sessionId?: string | null }) {
  return groupId ? <GroupContextCard groupId={groupId} /> : <ConversationContextCard assistantId={assistantId} topicId={topicId} sessionId={sessionId} />;
}

function ConversationContextCard({ assistantId, topicId, sessionId }: { assistantId: string; topicId?: string; sessionId?: string | null }) {
  const [usage, setUsage] = useState<ContextUsageView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [compacting, setCompacting] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    let live = true;
    setUsage(null);
    setError("");
    setNotice("");
    setLoading(true);
    contextApi
      .usage(assistantId, topicId, undefined, sessionId ?? undefined)
      .then((next) => { if (live) { setUsage(next); rememberContextUsage(next); } })
      .catch((e: unknown) => { if (live) setError(errorText(e)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [assistantId, topicId, sessionId]);

  const compact = async () => {
    if (compacting) return;
    setCompacting(true);
    setError("");
    setNotice("");
    try {
      const result = await contextApi.compact(assistantId, topicId, undefined, sessionId ?? undefined);
      setUsage(result.usage);
      rememberContextUsage(result.usage);
      setNotice(t("已压缩，从 {before} 降到 {after}", { before: fmtTokens(result.tokensBefore), after: fmtTokens(result.estimatedTokensAfter) }));
    } catch (e) {
      setError(errorOf(e, "compact"));
    } finally {
      setCompacting(false);
    }
  };

  const reset = async (keepSummary: boolean) => {
    if (resetting) return;
    setResetting(true);
    setError("");
    try {
      const result = await contextApi.reset(assistantId, { keepSummary, ...(topicId ? { topicId } : {}), ...(sessionId ? { sessionId } : {}) });
      setUsage(result.usage);
      rememberContextUsage(result.usage);
      setConfirming(false);
      setNotice(result.keptSummary
        ? t("已清空对话，留下了要点摘要（丢掉 {n} 条消息）", { n: result.removedMessages })
        : t("已清空对话（丢掉 {n} 条消息）", { n: result.removedMessages }));
    } catch (e) {
      setError(errorOf(e, "reset"));
    } finally {
      setResetting(false);
    }
  };

  const percent = usage?.percent ?? null;
  const width = Math.max(0, Math.min(100, percent ?? 0));
  const level = usageLevel(percent);
  return (
    <>
      <div className="group-card ctx-card">
        <div className="ctx-head">
          <span>{t("上下文")}</span>
          <span className="ctx-acts">
            <button
              type="button"
              className="ctx-btn"
              disabled={loading || compacting || resetting}
              title={t("把前面的对话压成一条摘要，省出上下文")}
              onClick={() => void compact()}
            >
              {compacting ? t("正在整理…") : t("整理上下文")}
            </button>
            <button
              type="button"
              className="ctx-btn danger"
              disabled={loading || compacting || resetting}
              title={t("清空这段对话的历史")}
              onClick={() => { setError(""); setNotice(""); setConfirming(true); }}
            >
              {t("清空上下文")}
            </button>
          </span>
        </div>
        <div className={`ctx-meter${level}`} role="progressbar" aria-label={t("上下文用量")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent === null ? undefined : Math.round(percent)}>
          <span className="ctx-fill" style={{ width: `${width}%` }} />
        </div>
        <div className="ctx-line">{usage ? usageLine(usage) : loading ? t("正在读取…") : ""}</div>
        {usage ? <div className="ctx-note">{usageNote(usage)}</div> : null}
        {notice ? <div className="ctx-ok">{notice}</div> : null}
        {error ? <div className="ctx-error" role="alert">{error}</div> : null}
      </div>

      {confirming ? (
        <ContextResetDialog
          title={t("清空上下文")}
          warning={<div className="ctx-warn">{t("对话历史会被清空，助手档案、技能、记忆和任务不受影响。")}</div>}
          confirmLabel={t("我确认清空这段对话")}
          error={error}
          busy={resetting}
          onClose={() => setConfirming(false)}
          onConfirm={(keepSummary) => void reset(keepSummary)}
        />
      ) : null}
    </>
  );
}
