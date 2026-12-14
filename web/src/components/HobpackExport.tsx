// 导出助手 / 群：菜单点一下先算预览（清单 + 脱敏检查），干净就直接存盘，
// 有扫描命中就先列出来让人确认 —— 整个过程最多两次点击。
import { useEffect, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { HobpackExportPreview } from "../../../shared/hobpack.ts";
import { hobpack } from "../api.ts";
import { Icon } from "../icons.tsx";
import { fmtBytes } from "../util.ts";
import { closePackExport, setNotice, useApp } from "../store.ts";
import { DialogShell } from "./DialogShell.tsx";
import { HobpackIssues } from "./HobpackIssues.tsx";
import { packErrorText, packKindLabel } from "./hobpack-meta.ts";
import "./hobpack.css";

type Phase =
  | { stage: "loading" }
  | { stage: "ready"; preview: HobpackExportPreview }
  | { stage: "saved"; preview: HobpackExportPreview }
  | { stage: "error"; error: string };

/** 拿预览时算过哈希的那份字节，用隐藏的 a 标签存盘（文件名按服务端给的）。 */
async function saveFile(preview: HobpackExportPreview): Promise<void> {
  if (!preview.exportId) throw new Error(t("导出已过期，请重新导出。"));
  const bytes = await hobpack.exportBytes(preview.exportId);
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/zip" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = preview.filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  setNotice(t("已导出「{name}」", { name: preview.filename }));
}

function SummaryRows({ preview }: { preview: HobpackExportPreview }) {
  const { summary } = preview;
  const counts = [
    summary.assistantCount ? t("{n} 个助手", { n: summary.assistantCount }) : "",
    summary.skillCount ? t("{n} 个技能", { n: summary.skillCount }) : "",
    summary.scriptFileCount ? t("{n} 个脚本", { n: summary.scriptFileCount }) : "",
    summary.ruleCount ? t("{n} 条规则", { n: summary.ruleCount }) : "",
    summary.topicCount ? t("{n} 个话题", { n: summary.topicCount }) : "",
    summary.memoryCount ? t("{n} 条记忆", { n: summary.memoryCount }) : "",
    summary.knowledgeCount ? t("{n} 篇知识", { n: summary.knowledgeCount }) : "",
    summary.hasAvatar ? t("头像") : "",
  ].filter(Boolean);
  return (
    <dl className="hobpack-kv">
      <dt>{t("类型")}</dt>
      <dd>{packKindLabel(summary.kind)}</dd>
      <dt>{t("作者")}</dt>
      <dd>{summary.author || t("未填写")}</dd>
      <dt>{t("版本")}</dt>
      <dd>v{summary.version}</dd>
      <dt>{t("内容")}</dt>
      <dd>{counts.join(" · ") || t("只有基本档案")}</dd>
      <dt>{t("体积")}</dt>
      <dd>{t("{size} · {n} 个文件", { size: fmtBytes(summary.sizeBytes), n: summary.entryCount })}</dd>
      <dt>{t("模型")}</dt>
      <dd>{summary.models.length ? summary.models.join("、") : t("不依赖特定模型")}</dd>
      <dt>{t("哈希")}</dt>
      <dd className="hobpack-mono" title={preview.packageSha256}>{preview.packageSha256.slice(0, 16)}…</dd>
    </dl>
  );
}

/** 导出预览弹窗；`s.packExport` 决定导谁，关掉就清空。 */
export function HobpackExportDialog() {
  const s = useApp();
  const target = s.packExport;
  const [phase, setPhase] = useState<Phase>({ stage: "loading" });
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [includeMemory, setIncludeMemory] = useState(true);
  const [includeKnowledge, setIncludeKnowledge] = useState(true);
  const kind = target?.kind ?? "assistant";
  const id = target?.id ?? "";
  const name = target
    ? (kind === "group" ? s.groups.find((group) => group.id === id)?.name : s.assistants.find((assistant) => assistant.id === id)?.name) ?? ""
    : "";

  useEffect(() => {
    if (!target) return;
    let live = true;
    setPhase({ stage: "loading" });
    void (async () => {
      try {
        const preview = await hobpack.exportPreview({ kind: target.kind, id: target.id, selection: { includeMemory, includeKnowledge } });
        if (!live) return;
        // 没有扫描命中就不再多问一次：直接存盘，省掉一次点击
        if (!preview.blocked && !preview.issues.length && includeMemory && includeKnowledge) {
          await saveFile(preview);
          if (live) setPhase({ stage: "saved", preview });
          return;
        }
        setPhase({ stage: "ready", preview });
      } catch (error) {
        if (live) setPhase({ stage: "error", error: packErrorText(error) });
      }
    })();
    return () => { live = false; };
  }, [target, kind, id, attempt, includeMemory, includeKnowledge]);

  if (!target) return null;

  const download = async (preview: HobpackExportPreview) => {
    setBusy(true);
    try {
      await saveFile(preview);
      setPhase({ stage: "saved", preview });
    } catch (error) {
      setPhase({ stage: "error", error: packErrorText(error) });
    } finally {
      setBusy(false);
    }
  };

  const title = name ? t("导出「{name}」", { name }) : kind === "group" ? t("导出群") : t("导出助手");
  const close = () => closePackExport();
  const blocked = phase.stage === "ready" && phase.preview.blocked;
  const actions = phase.stage === "error"
    ? <>
        <button type="button" className="hob-btn" onClick={close}>{t("关闭")}</button>
        <button type="button" className="hob-btn hob-btn-primary" onClick={() => setAttempt((n) => n + 1)}>{t("重试")}</button>
      </>
    : phase.stage === "ready" && !blocked
      ? <>
          <button type="button" className="hob-btn" onClick={close}>{t("取消")}</button>
          <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void download(phase.preview)}>
            {busy ? <Icon name="spin" size={14} className="spin" /> : <Icon name="dl" size={15} />}{t("仍然导出")}
          </button>
        </>
      : <button type="button" className="hob-btn hob-btn-primary" onClick={close}>{phase.stage === "saved" ? t("完成") : t("关闭")}</button>;

  return (
    <DialogShell
      label={title}
      title={title}
      className="hobpack-dialog"
      dismissible={!busy}
      onClose={close}
      onSubmit={(event) => { event.preventDefault(); close(); }}
      actions={actions}
    >
      {phase.stage === "loading" ? (
        <div className="hobpack-skeleton" aria-busy="true">
          <span className="hobpack-skel-line w60" />
          <span className="hobpack-skel-line w90" />
          <span className="hobpack-skel-line w75" />
          <div className="hobpack-note">{t("正在打包并检查里面的内容…")}</div>
        </div>
      ) : phase.stage === "error" ? (
        <div className="badline" role="alert">{phase.error}</div>
      ) : (
        <>
          <div className="hobpack-head">
            <span className="hobpack-kind">{packKindLabel(phase.preview.summary.kind)}</span>
            <span className="hobpack-head-name">{phase.preview.summary.name}</span>
          </div>
          {phase.stage === "saved" ? (
            <div className="hobpack-done" role="status">
              <Icon name="check" size={15} />
              <span>{t("已保存「{name}」", { name: phase.preview.filename })}</span>
            </div>
          ) : blocked ? (
            <div className="badline" role="alert">{t("这个包生成不出来：先按下面的提示处理，再重新导出。")}</div>
          ) : (
            <div className="hobpack-warn">{t("下面几条是脱敏扫描的结果。确认没问题再导出 —— 导出后别人能看到包里的全部内容。")}</div>
          )}
          {phase.stage === "ready" ? (
            <div className="hobpack-note">
              <label><input type="checkbox" checked={includeMemory} onChange={(event) => setIncludeMemory(event.target.checked)} /> {t("包含助手记忆")}</label>
              <label><input type="checkbox" checked={includeKnowledge} onChange={(event) => setIncludeKnowledge(event.target.checked)} /> {t("包含知识库文本")}</label>
            </div>
          ) : null}
          <SummaryRows preview={phase.preview} />
          <HobpackIssues issues={phase.preview.issues} compact exportMode={!phase.preview.blocked} />
          {phase.stage === "saved" ? (
            <div className="hobpack-note">{t("换一台 Hob，在市场页的「助手与群」里选这个文件就能导入；技能一律停用、助手的能力默认关闭，等你确认再打开。")}</div>
          ) : null}
        </>
      )}
    </DialogShell>
  );
}
