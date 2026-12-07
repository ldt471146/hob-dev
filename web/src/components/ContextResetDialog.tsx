// 清空上下文的确认框：单聊那张卡（ContextUsage.tsx）和群里的成员行（GroupContext.tsx）共用。
// 两件事必须让用户看清：清的是哪一段对话（群里的只清这个成员在这个群里的），以及要不要留一份要点摘要。
import { useState, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import { DialogShell } from "./DialogShell.tsx";

export function ContextResetDialog({ title, warning, confirmLabel, error, busy, onClose, onConfirm }: {
  title: string;
  /** 说明这次清的是什么、什么不受影响 */
  warning: ReactNode;
  /** 二次确认那个勾选框后面的字 */
  confirmLabel: string;
  error?: string;
  busy: boolean;
  onClose: () => void;
  /** keepSummary 默认 true：把之前的要点压成一条摘要留着 */
  onConfirm: (keepSummary: boolean) => void;
}) {
  const [keepSummary, setKeepSummary] = useState(true);
  const [confirmed, setConfirmed] = useState(false);
  return (
    <DialogShell
      label={title}
      title={title}
      dismissible={!busy}
      onClose={onClose}
      onSubmit={(event) => { event.preventDefault(); if (confirmed && !busy) onConfirm(keepSummary); }}
      actions={<>
        <button type="button" className="hob-btn" disabled={busy} onClick={onClose}>{t("取消")}</button>
        <button type="submit" className="hob-btn hob-btn-danger" disabled={!confirmed || busy}>{busy ? t("正在清空…") : t("清空对话")}</button>
      </>}
    >
      {warning}
      <label className="ctx-check">
        <input type="checkbox" role="switch" className={keepSummary ? "tog" : "tog off"} checked={keepSummary} onChange={(event) => setKeepSummary(event.target.checked)} />
        <span>{t("保留一份要点摘要（推荐）")}</span>
      </label>
      <label className="ctx-check">
        <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
        <span>{confirmLabel}</span>
      </label>
      {error ? <div className="gcreate-error" role="alert">{error}</div> : null}
    </DialogShell>
  );
}
