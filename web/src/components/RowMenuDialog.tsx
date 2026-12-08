// 首页行右键 / 长按菜单里的「重命名」和「删除」弹窗。
// 删除走的是面板里同一个归档接口（助手 archiveAssistant、群 archiveGroup），这里只负责二次确认。
import { useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { archiveAssistant, archiveGroup, closeRowDialog, patchAssistant, patchGroup, useApp } from "../store.ts";
import { DialogShell } from "./DialogShell.tsx";

type RowKind = "assistant" | "group";

/** 菜单里点了「重命名」或「删除」之后弹出的对话框（挂在 App 上，两种布局共用）。 */
export function RowMenuDialog() {
  const s = useApp();
  const dialog = s.rowDialog;
  if (!dialog) return null;
  const a = dialog.kind === "assistant" ? s.assistants.find((x) => x.id === dialog.id) : undefined;
  const g = dialog.kind === "group" ? s.groups.find((x) => x.id === dialog.id) : undefined;
  const name = a?.name ?? g?.name;
  // 行已经不在了（别处删掉了）：什么都不显示
  if (name === undefined) return null;
  return dialog.mode === "delete"
    ? <DeleteRowDialog kind={dialog.kind} id={dialog.id} name={name} />
    : <RenameRowDialog kind={dialog.kind} id={dialog.id} name={name} />;
}

/**
 * 删除确认：说清楚删的是哪个、删完会怎样。
 * 助手：从列表和所在的群里移除，定时任务停掉；对话、技能、规则移进归档，历史任务保留。
 * 群：解散（从列表移除），定时任务停掉；话题和时间线移进归档，历史任务保留。
 */
export function deleteRowText(kind: RowKind, name: string): string {
  return kind === "assistant"
    ? t("删除「{name}」？它会从列表和所在的群里移除，定时任务一并停止；对话、技能和规则移进归档，历史任务保留，不会转交给其他助手。", { name })
    : t("解散「{name}」？它会从列表里移除，定时任务一并停止；话题和时间线移进归档，历史任务保留，不会转交给其他助手。", { name });
}

function DeleteRowDialog({ kind, id, name }: { kind: RowKind; id: string; name: string }) {
  const [busy, setBusy] = useState(false);
  const title = kind === "assistant" ? t("删除助手") : t("解散群");
  const close = () => { if (!busy) closeRowDialog(); };
  const confirm = async () => {
    setBusy(true);
    // 两个都会把失败写进 notice，弹窗照样关掉
    await (kind === "assistant" ? archiveAssistant(id) : archiveGroup(id));
    setBusy(false);
    closeRowDialog();
  };
  return (
    <DialogShell
      label={title}
      title={title}
      onClose={close}
      onSubmit={(event) => { event.preventDefault(); void confirm(); }}
      actions={<>
        <button type="button" className="hob-btn" disabled={busy} onClick={close}>{t("取消")}</button>
        <button type="submit" className="hob-btn hob-btn-danger" disabled={busy}>{busy ? t("正在删除…") : t("确认删除")}</button>
      </>}
    >
      <div className="gcreate-note">{deleteRowText(kind, name)}</div>
    </DialogShell>
  );
}

function RenameRowDialog({ kind, id, name }: { kind: RowKind; id: string; name: string }) {
  const [value, setValue] = useState(name);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const title = kind === "assistant" ? t("重命名助手") : t("重命名群");
  const close = () => { if (!busy) closeRowDialog(); };
  const save = async () => {
    const next = value.trim();
    if (!next) return setError(t("名字不能为空。"));
    if (next === name) return closeRowDialog();
    setBusy(true);
    const failure = kind === "assistant" ? await patchAssistant(id, { name: next }) : await patchGroup(id, { name: next });
    setBusy(false);
    if (failure) return setError(failure);
    closeRowDialog();
  };
  return (
    <DialogShell
      label={title}
      title={title}
      onClose={close}
      onSubmit={(event) => { event.preventDefault(); void save(); }}
      actions={<>
        <button type="button" className="hob-btn" disabled={busy} onClick={close}>{t("取消")}</button>
        <button type="submit" className="hob-btn hob-btn-primary" disabled={busy}>{t("保存")}</button>
      </>}
    >
      <label className="gcreate-field">
        <span>{kind === "assistant" ? t("名字") : t("群名")}</span>
        <input autoFocus value={value} onChange={(event) => { setValue(event.target.value); setError(null); }} />
      </label>
      {error ? <div className="gcreate-error">{error}</div> : null}
    </DialogShell>
  );
}
