// 启用一个市场装来的技能（§4.3）：显示隔离区里的技能、逐个脚本让用户选「保留 / 跳过」、同名冲突时用建议名重试。
// 安装完成页和「我安装的」共用这一个弹窗。
import { useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { CommunityActivateResult, CommunityInstallSkillView } from "../../../shared/community.ts";
import { ApiError, community } from "../api.ts";
import { Icon } from "../icons.tsx";
import { DialogShell } from "./DialogShell.tsx";
import { CommunityErrorBlock } from "./CommunityErrorBlock.tsx";
import "./community.css";

type Decision = "retainDisabled" | "skip";

export function CommunitySkillActivate({ communityId, skill, onDone, onClose }: {
  communityId: string;
  skill: CommunityInstallSkillView;
  onDone: (result: CommunityActivateResult) => void;
  onClose: () => void;
}) {
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const [localName, setLocalName] = useState(skill.localName ?? skill.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [suggested, setSuggested] = useState("");

  const pending = skill.scripts.filter((script) => !decisions[script.path]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    setSuggested("");
    try {
      const result = await community.activate(communityId, {
        owner: skill.owner,
        name: skill.name,
        ...(localName.trim() && localName.trim() !== skill.name ? { localName: localName.trim() } : {}),
        ...(skill.scripts.length
          ? { decisions: skill.scripts.map((script) => ({ path: script.path, sha256: script.sha256, decision: decisions[script.path] ?? "retainDisabled" })) }
          : {}),
      });
      onDone(result);
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === "HOBPACK_CONFLICT" && typeof failure.extra?.suggestedName === "string") {
        setSuggested(failure.extra.suggestedName);
      }
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <DialogShell
      label={t("启用技能「{name}」", { name: skill.name })}
      title={t("启用技能「{name}」", { name: skill.name })}
      dismissible={!busy}
      onClose={() => { if (!busy) onClose(); }}
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
      actions={
        <>
          <button type="button" className="hob-btn" disabled={busy} onClick={onClose}>{t("取消")}</button>
          <button type="submit" className="hob-btn hob-btn-primary" disabled={busy || pending.length > 0} title={pending.length ? t("还有 {n} 个脚本没选", { n: pending.length }) : undefined}>
            {busy ? <Icon name="spin" size={14} className="spin" /> : null}
            {t("启用")}
          </button>
        </>
      }
    >
      <div className="community-uninstall-text">
        {t("会把隔离区里的这份技能复制到助手的技能目录并启用。隔离区那份留着当证据，不删。")}
      </div>
      <label className="community-field">
        <span>{t("本地技能名")}</span>
        <input className="field" value={localName} disabled={busy} onChange={(event) => setLocalName(event.target.value)} />
      </label>
      {suggested ? (
        <div className="community-inline-warn" role="note">
          <Icon name="info" size={14} />
          <span>{t("同名技能已经存在，可以改用建议名：")}</span>
          <button type="button" className="hobpack-link" onClick={() => { setLocalName(suggested); setSuggested(""); }}>{suggested}</button>
        </div>
      ) : null}
      {skill.scripts.length ? (
        <div className="community-skill-scripts">
          <div className="community-uninstall-text">
            {t("这个技能带 {n} 个脚本，逐个选怎么处理（不选不能启用）：", { n: skill.scripts.length })}
          </div>
          {skill.scripts.map((script) => {
            const decision = decisions[script.path];
            return (
              <div className="community-skill-script" key={script.path}>
                <div className="community-skill-script-path">{script.path}</div>
                <div className="community-skill-script-actions">
                  <button
                    type="button"
                    className={`hob-btn small${decision === "retainDisabled" ? " hob-btn-primary" : ""}`}
                    aria-pressed={decision === "retainDisabled"}
                    onClick={() => setDecisions((now) => ({ ...now, [script.path]: "retainDisabled" }))}
                  >
                    {t("保留脚本")}
                  </button>
                  <button
                    type="button"
                    className={`hob-btn small${decision === "skip" ? " hob-btn-primary" : ""}`}
                    aria-pressed={decision === "skip"}
                    onClick={() => setDecisions((now) => ({ ...now, [script.path]: "skip" }))}
                  >
                    {t("跳过这个脚本")}
                  </button>
                </div>
              </div>
            );
          })}
          <div className="plugin-note">{t("「保留脚本」= 复制进启用的技能目录；「跳过」= 不复制，只留在隔离区。")}</div>
        </div>
      ) : null}
      <CommunityErrorBlock error={error} onAction={(kind) => { if (kind === "retry") setError(null); }} />
    </DialogShell>
  );
}
