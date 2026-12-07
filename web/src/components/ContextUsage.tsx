// 助手上下文：用量条 +「整理 / 清空」。放在对话详情（PanelRootDetails）里——
// 单聊看的是助手这条对话，话题看的是那个话题，群聊共享上下文，这里只说明不支持。
// 接口契约见 shared/context.ts；写操作要带 X-Hob-Context-Request（见 api.ts 的 contextApi）。
import { useEffect, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { ContextUsage as ContextUsageView } from "../../../shared/context.ts";
import { ApiError, contextApi } from "../api.ts";
import { contextLevel, rememberContextUsage } from "../context-usage.ts";
import { fmtTokens, fmtWhen } from "../util.ts";
import { DialogShell } from "./DialogShell.tsx";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 409 那几个错误码换成看得懂的原因（英文界面也翻得对），其它错误照服务端的话显示。 */
function errorOf(error: unknown, action: "compact" | "reset"): string {
  const code = error instanceof ApiError ? error.code : undefined;
  if (code === "CONTEXT_BUSY") return action === "compact" ? t("助手正在回复，等这一轮结束再整理。") : t("助手正在回复，等这一轮结束再清空。");
  if (code === "CONTEXT_COMPACTING") return t("正在整理上下文，请稍等。");
  if (code === "CONTEXT_NOTHING_TO_COMPACT") return t("这段对话还很短，没有可以整理的内容。");
  if (code === "CONTEXT_UNSUPPORTED") return t("群聊共享上下文，暂不支持。");
  return errorText(error);
}

/** 用量条的档位：70% 起提醒，85% 起告警（阈值在 ../context-usage.ts，首页那个小标记用的是同一份）。 */
export function usageLevel(percent: number | null): "" | " warn" | " bad" {
  const level = contextLevel(percent);
  return level ? ` ${level}` : "";
}

/** 一行用量：「已用 12k / 200k（6%）」；不知道模型窗口时只说已用多少。 */
function usageLine(usage: ContextUsageView): string {
  const used = fmtTokens(usage.estimatedTokens);
  const window = usage.model?.contextWindow ?? null;
  if (!window || usage.percent === null) return t("已用 {used}（模型窗口未知）", { used });
  return t("已用 {used} / {window}（{percent}%）", { used, window: fmtTokens(window), percent: usage.percent });
}

/** 小字：消息条数、压缩过几次、最近一次压缩什么时候。 */
function usageNote(usage: ContextUsageView): string {
  const parts = [t("{n} 条消息", { n: usage.messages })];
  if (usage.compactionCount > 0) {
    parts.push(t("压缩过 {n} 次", { n: usage.compactionCount }));
    if (usage.lastCompactedAt) parts.push(t("上次压缩 {when}", { when: fmtWhen(usage.lastCompactedAt) }));
  }
  return parts.join(" · ");
}

export function ContextUsageCard({ assistantId, topicId, groupId }: { assistantId: string; topicId?: string; groupId?: string }) {
  const [usage, setUsage] = useState<ContextUsageView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [compacting, setCompacting] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [keepSummary, setKeepSummary] = useState(true);
  const [confirmed, setConfirmed] = useState(false);

  useEffect(() => {
    if (groupId) return;
    let live = true;
    setUsage(null);
    setError("");
    setNotice("");
    setLoading(true);
    contextApi
      .usage(assistantId, topicId)
      .then((next) => { if (live) { setUsage(next); rememberContextUsage(next); } })
      .catch((e: unknown) => { if (live) setError(errorText(e)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [assistantId, topicId, groupId]);

  const compact = async () => {
    if (compacting) return;
    setCompacting(true);
    setError("");
    setNotice("");
    try {
      const result = await contextApi.compact(assistantId, topicId);
      setUsage(result.usage);
      rememberContextUsage(result.usage);
      setNotice(t("已压缩，从 {before} 降到 {after}", { before: fmtTokens(result.tokensBefore), after: fmtTokens(result.estimatedTokensAfter) }));
    } catch (e) {
      setError(errorOf(e, "compact"));
    } finally {
      setCompacting(false);
    }
  };

  const reset = async () => {
    if (resetting) return;
    setResetting(true);
    setError("");
    try {
      const result = await contextApi.reset(assistantId, { keepSummary, ...(topicId ? { topicId } : {}) });
      setUsage(result.usage);
      rememberContextUsage(result.usage);
      setConfirming(false);
      setConfirmed(false);
      setNotice(result.keptSummary
        ? t("已清空对话，留下了要点摘要（丢掉 {n} 条消息）", { n: result.removedMessages })
        : t("已清空对话（丢掉 {n} 条消息）", { n: result.removedMessages }));
    } catch (e) {
      setError(errorOf(e, "reset"));
    } finally {
      setResetting(false);
    }
  };

  // 群会话：上下文按成员分开，服务端不支持；这里只说清楚，不给按钮。
  if (groupId) {
    return (
      <div className="group-card ctx-card">
        <div className="ctx-head"><span>{t("上下文")}</span></div>
        <div className="ctx-note">{t("群聊共享上下文，暂不支持查看和整理。")}</div>
        <div className="ctx-acts">
          <button type="button" className="ctx-btn" disabled>{t("整理上下文")}</button>
          <button type="button" className="ctx-btn danger" disabled>{t("清空上下文")}</button>
        </div>
      </div>
    );
  }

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
              onClick={() => { setError(""); setNotice(""); setConfirmed(false); setKeepSummary(true); setConfirming(true); }}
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
        <DialogShell
          label={t("清空上下文")}
          title={t("清空上下文")}
          dismissible={!resetting}
          onClose={() => setConfirming(false)}
          onSubmit={(event) => { event.preventDefault(); if (confirmed && !resetting) void reset(); }}
          actions={<>
            <button type="button" className="hob-btn" disabled={resetting} onClick={() => setConfirming(false)}>{t("取消")}</button>
            <button type="submit" className="hob-btn hob-btn-danger" disabled={!confirmed || resetting}>{resetting ? t("正在清空…") : t("清空对话")}</button>
          </>}
        >
          <div className="ctx-warn">{t("对话历史会被清空，助手档案、技能、记忆和任务不受影响。")}</div>
          <label className="ctx-check">
            <input type="checkbox" role="switch" className={keepSummary ? "tog" : "tog off"} checked={keepSummary} onChange={(event) => setKeepSummary(event.target.checked)} />
            <span>{t("保留一份要点摘要（推荐）")}</span>
          </label>
          <label className="ctx-check">
            <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            <span>{t("我确认清空这段对话")}</span>
          </label>
          {error ? <div className="gcreate-error" role="alert">{error}</div> : null}
        </DialogShell>
      ) : null}
    </>
  );
}
