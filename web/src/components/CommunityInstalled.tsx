// 我安装的：本地记录里从社区装过的包 —— 版本、来源、有没有更新、卸载。
// 卸载默认不删技能（技能在隔离区里，删不删由用户在弹窗里勾）；「更新」会打开社区详情重新走一遍安装。
import { useEffect, useMemo, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { community, realApi } from "../api.ts";
import { Icon } from "../icons.tsx";
import { fmtWhen } from "../util.ts";
import { setNotice, useApp } from "../store.ts";
import { DialogShell } from "./DialogShell.tsx";
import { HobpackIcon } from "./HobpackIcon.tsx";
import { communityErrorText, communityKindLabel, communityNewer } from "./community-meta.ts";
import { forgetCommunityInstall, loadCommunityInstalls, type CommunityInstallRecord } from "./community-store.ts";
import "./hobpack.css";
import "./community.css";

type Update = { version: string; error?: string };

export function CommunityInstalled({ onOpenDetail, onDiscover, onChanged }: { onOpenDetail: (id: string) => void; onDiscover: () => void; onChanged: () => void }) {
  const s = useApp();
  const [records, setRecords] = useState<CommunityInstallRecord[]>(() => loadCommunityInstalls());
  const [updates, setUpdates] = useState<Record<string, Update>>({});
  const [checking, setChecking] = useState(false);
  const [target, setTarget] = useState<CommunityInstallRecord | null>(null);
  const [dropSkills, setDropSkills] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  // 有更新的去社区查一遍最新版本；查不到的（下架、断网）只记原因，不挡列表
  useEffect(() => {
    if (!records.length) return;
    let live = true;
    setChecking(true);
    void (async () => {
      const found: Record<string, Update> = {};
      await Promise.all(records.map(async (record) => {
        try {
          const detail = await community.detail(record.id);
          found[record.id] = { version: detail.item.version };
        } catch (failure) {
          found[record.id] = { version: record.version, error: communityErrorText(failure) };
        }
      }));
      if (!live) return;
      setUpdates(found);
      setChecking(false);
    })();
    return () => { live = false; };
  }, [records, attempt]);

  const rows = useMemo(() => {
    // 需要处理的排在前面：有更新 > 本地对象没了 > 正常
    const rank = (record: CommunityInstallRecord) => {
      const update = updates[record.id];
      const gone = !record.group && !record.assistants.some((item) => s.assistants.some((a) => a.id === item.id));
      if (update && communityNewer(update.version, record.version)) return 0;
      if (gone) return 1;
      return 2;
    };
    return [...records].sort((a, b) => rank(a) - rank(b));
  }, [records, updates, s.assistants]);

  const uninstall = async (record: CommunityInstallRecord) => {
    setBusy(true);
    setError("");
    try {
      if (record.group) await realApi.archiveGroup(record.group.id);
      for (const assistant of record.assistants) await realApi.archiveAssistant(assistant.id);
      if (dropSkills) {
        for (const skill of record.skills) {
          if (skill.owner === "group") {
            if (record.group) await realApi.deleteGroupSkill(record.group.id, skill.name);
          } else if (skill.owner.startsWith("assistant:")) {
            const ref = skill.owner.slice("assistant:".length);
            const owner = record.assistants.find((item) => item.ref === ref) ?? record.assistants[0];
            if (owner) await realApi.deleteAssistantSkill(owner.id, skill.name);
          }
        }
      }
      forgetCommunityInstall(record.id, record.version);
      setRecords(loadCommunityInstalls());
      onChanged();
      setTarget(null);
      setDropSkills(false);
      setNotice(t("已卸载「{name}」", { name: record.name }));
    } catch (failure) {
      setError(communityErrorText(failure));
    } finally {
      setBusy(false);
    }
  };

  if (!records.length) {
    return (
      <div className="community-empty large">
        <div className="community-empty-icon"><Icon name="archive" size={26} /></div>
        <div className="community-empty-title">{t("还没有从社区装过东西")}</div>
        <div className="community-empty-desc">{t("在市场里找一个助手或群试试；装完会出现在这里，能看版本、更新和卸载。")}</div>
        <div className="community-empty-actions">
          <button type="button" className="hob-btn hob-btn-primary" onClick={onDiscover}>{t("去发现")}</button>
        </div>
      </div>
    );
  }

  return (
    <div className="community-installed">
      <div className="community-list-head">
        <span className="community-list-title">{t("我安装的 {n}", { n: rows.length })}</span>
        <button type="button" className="hobpack-link" onClick={() => setAttempt((n) => n + 1)} disabled={checking}>
          {checking ? t("检查更新中…") : t("检查更新")}
        </button>
      </div>
      {error && !target ? <div className="badline" role="alert">{error}</div> : null}
      <div className="plugin-list community-installed-list">
        {rows.map((record) => {
          const update = updates[record.id];
          const fresh = update && !update.error && communityNewer(update.version, record.version);
          const gone = !record.group && !record.assistants.some((item) => s.assistants.some((a) => a.id === item.id));
          return (
            <div
              className="plugin-list-row clickable"
              key={`${record.id}@${record.version}`}
              role="button"
              tabIndex={0}
              onClick={() => onOpenDetail(record.id)}
              onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onOpenDetail(record.id); } }}
            >
              <HobpackIcon kind={record.kind} size={40} />
              <div className="info">
                <div className="name">
                  {record.name}
                  <span className="hobpack-kind community-row-kind">{communityKindLabel(record.kind)}</span>
                </div>
                <div className="desc">
                  {t("v{version} · 来自{source} · {time}导入", {
                    version: record.version,
                    source: record.sourceName ? t("「{name}」", { name: record.sourceName }) : t("社区"),
                    time: fmtWhen(record.importedAt),
                  })}
                </div>
                {gone ? <div className="plugin-note">{t("本地已经找不到这次导入的助手/群了（可能被归档了）。")}</div> : null}
                {update?.error ? <div className="plugin-note">{t("查不到最新版本：{error}", { error: update.error })}</div> : null}
              </div>
              <span className="plugin-row-end">
                {fresh ? <span className="community-update-badge">{t("v{version}", { version: update.version })}</span> : null}
                {fresh ? (
                  <button
                    type="button"
                    className="hob-btn plugin-install"
                    onClick={(event) => { event.stopPropagation(); onOpenDetail(record.id); }}
                  >
                    {t("更新")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="hob-icon-btn community-trash"
                  title={t("卸载")}
                  aria-label={t("卸载")}
                  onClick={(event) => { event.stopPropagation(); setError(""); setDropSkills(false); setTarget(record); }}
                >
                  <Icon name="trash" size={16} />
                </button>
                <Icon name="chev" size={15} className="plugin-row-chevron" />
              </span>
            </div>
          );
        })}
      </div>
      <div className="plugin-note">{t("需要处理的排在前面。点一行看详情，或者用右边的垃圾桶卸载。")}</div>

      {target ? (
        <DialogShell
          label={t("卸载「{name}」", { name: target.name })}
          title={t("卸载「{name}」？", { name: target.name })}
          dismissible={!busy}
          onClose={() => { if (!busy) { setTarget(null); setError(""); } }}
          onSubmit={(event) => { event.preventDefault(); void uninstall(target); }}
          actions={
            <>
              <button type="button" className="hob-btn" disabled={busy} onClick={() => { setTarget(null); setError(""); }}>{t("取消")}</button>
              <button type="submit" className="hob-btn danger-solid" disabled={busy}>
                {busy ? <Icon name="spin" size={14} className="spin" /> : null}
                {t("卸载")}
              </button>
            </>
          }
        >
          <div className="community-uninstall-text">
            {target.group
              ? t("会把「{name}」这个群归档（从列表移出），并清掉本地的安装记录。", { name: target.group.name })
              : t("会把这次导入的 {n} 个助手归档（从列表移出），并清掉本地的安装记录。", { n: target.assistants.length })}
          </div>
          <div className="community-uninstall-text muted">
            {t("已经导入的技能默认保留在技能页，需要的话自己删。")}
          </div>
          {target.skills.length ? (
            <label className="community-check">
              <input type="checkbox" checked={dropSkills} onChange={(event) => setDropSkills(event.target.checked)} />
              {t("同时删除这次导入的 {n} 个技能", { n: target.skills.length })}
            </label>
          ) : null}
          {error ? <div className="badline" role="alert">{error}</div> : null}
        </DialogShell>
      ) : null}
    </div>
  );
}
