// 我安装的：读服务端安装账本（HOB_HOME/system/community-installs.json）——版本、来源、本地对象状态、技能启用状态、卸载。
// 卸载走 POST /api/community/installs/:id/uninstall：服务端按「先校验 → 再归档 → 最后删」执行，失败会报已经做完哪几步。
import { useCallback, useEffect, useMemo, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { CommunityInstallSkillView, CommunityInstallView, CommunityRollbackResult, CommunityUninstallResult } from "../../../shared/community.ts";
import { ApiError, community, realApi } from "../api.ts";
import { Icon } from "../icons.tsx";
import { fmtBytes, fmtWhen } from "../util.ts";
import { setNotice } from "../store.ts";
import { DialogShell } from "./DialogShell.tsx";
import { HobpackIcon } from "./HobpackIcon.tsx";
import { CommunitySkillActivate } from "./CommunitySkillActivate.tsx";
import { CommunityErrorBlock } from "./CommunityErrorBlock.tsx";
import { communityErrorText, communityKindLabel, communityNewer } from "./community-meta.ts";
import { cachedCommunityInstalls, refreshCommunityInstalls } from "./community-store.ts";
import "./hobpack.css";
import "./community.css";

type Update = { version: string; error?: string; /** 装的这一版或整个包在社区里已下架（或找不到了）。 */ withdrawn?: boolean };

/** 技能属于哪个本地对象：助手按包内 ref 对上，群技能属于群。 */
function localOwnerOf(record: CommunityInstallView, skill: CommunityInstallSkillView): { assistantId?: string; groupId?: string } {
  if (skill.owner === "group") return record.target.group ? { groupId: record.target.group.id } : {};
  const ref = skill.owner.startsWith("assistant:") ? skill.owner.slice("assistant:".length) : "";
  const assistant = record.target.assistants.find((item) => item.ref === ref) ?? (record.target.assistants.length === 1 ? record.target.assistants[0] : undefined);
  return assistant ? { assistantId: assistant.id } : {};
}

export function CommunityInstalled({ onOpenDetail, onUpgrade, onDiscover, onChanged }: { onOpenDetail: (id: string) => void; onUpgrade: (id: string) => void; onDiscover: () => void; onChanged: () => void }) {
  const [records, setRecords] = useState<CommunityInstallView[]>(() => cachedCommunityInstalls());
  const [loading, setLoading] = useState(!cachedCommunityInstalls().length);
  const [updates, setUpdates] = useState<Record<string, Update>>({});
  const [checking, setChecking] = useState(false);
  const [target, setTarget] = useState<CommunityInstallView | null>(null);
  const [dropSkills, setDropSkills] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [steps, setSteps] = useState<CommunityUninstallResult["steps"]>([]);
  const [activating, setActivating] = useState<{ record: CommunityInstallView; skill: CommunityInstallSkillView } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [rollbackBusy, setRollbackBusy] = useState(false);
  const [rollbackNotice, setRollbackNotice] = useState<{ communityId: string; result: CommunityRollbackResult } | null>(null);

  const reload = useCallback(async () => {
    try {
      const next = await refreshCommunityInstalls();
      setRecords(next);
      setError(null);
    } catch (failure) {
      setError(failure);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void reload(); }, [reload, attempt]);

  // 有更新的去社区查一遍最新版本；查不到的（下架、断网）只记原因，不挡列表
  useEffect(() => {
    if (!records.length) return;
    let live = true;
    setChecking(true);
    void (async () => {
      const found: Record<string, Update> = {};
      await Promise.all(records.map(async (record) => {
        try {
          const detail = await community.detail(record.communityId);
          const installedEntry = detail.versions.find((entry) => entry.version === record.installedVersion);
          // 装的这一版被下架、或者整个包已经没有已发布版本：列表里给出提示，本地副本不受影响
          const withdrawn = installedEntry ? installedEntry.status !== "published" : detail.item.status !== "published";
          found[record.communityId] = { version: detail.item.version, ...(withdrawn ? { withdrawn: true } : {}) };
        } catch (failure) {
          const gone = failure instanceof ApiError && failure.code === "COMMUNITY_NOT_FOUND";
          found[record.communityId] = { version: record.installedVersion, error: communityErrorText(failure), ...(gone ? { withdrawn: true } : {}) };
        }
      }));
      if (!live) return;
      setUpdates(found);
      setChecking(false);
    })();
    return () => { live = false; };
  }, [records, attempt]);

  const rows = useMemo(() => {
    // 需要处理的排在前面：有更新 > 本地对象没了/归档了 > 还有技能没启用 > 正常
    const rank = (record: CommunityInstallView) => {
      const update = updates[record.communityId];
      const gone = record.target.assistants.some((item) => item.state === "missing" || item.state === "archived") || record.target.group?.state === "archived" || record.target.group?.state === "missing";
      const pending = record.skills.some((skill) => skill.state === "quarantined");
      if (update && !update.error && communityNewer(update.version, record.installedVersion)) return 0;
      if (gone) return 1;
      if (pending) return 2;
      return 3;
    };
    return [...records].sort((a, b) => rank(a) - rank(b));
  }, [records, updates]);

  const uninstall = async (record: CommunityInstallView) => {
    setBusy(true);
    setError(null);
    setSteps([]);
    try {
      const result = await community.uninstall(record.communityId, { deleteSkills: dropSkills });
      setSteps(result.steps);
      if (!result.ok) {
        // 中途失败：服务端已经停了，把做完到哪步告诉用户
        setError(new Error(result.error ?? t("卸载没有做完。")));
        await reload();
        onChanged();
        return;
      }
      setTarget(null);
      setDropSkills(false);
      setSteps([]);
      await reload();
      onChanged();
      setNotice(t("已卸载「{name}」", { name: record.name }));
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const forget = async (record: CommunityInstallView) => {
    setBusy(true);
    setError(null);
    try {
      await community.forgetInstall(record.communityId);
      setTarget(null);
      setSteps([]);
      await reload();
      onChanged();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const runRollback = async (record: CommunityInstallView, snapshotId: string) => {
    setRollbackBusy(true);
    setError(null);
    try {
      const result = await community.rollback(record.communityId, { snapshotId });
      setRollbackNotice({ communityId: record.communityId, result });
      setNotice(t("已回滚到快照 {snapshot}", { snapshot: result.restoredSnapshot }));
      await reload();
      onChanged();
    } catch (failure) {
      setError(failure);
    } finally {
      setRollbackBusy(false);
    }
  };

  const mergeMemory = async (record: CommunityInstallView, entryId: string) => {
    try {
      await community.mergeMemory(record.communityId, entryId);
      await reload();
      onChanged();
    } catch (failure) {
      setError(failure);
    }
  };

  const toggleSkill = async (record: CommunityInstallView, skill: CommunityInstallSkillView, enabled: boolean) => {
    const owner = localOwnerOf(record, skill);
    const name = skill.localName ?? skill.name;
    try {
      if (owner.groupId) await realApi.patchGroupSkill(owner.groupId, name, enabled);
      else if (owner.assistantId) await realApi.patchAssistantSkill(owner.assistantId, name, enabled);
      await reload();
      onChanged();
    } catch (failure) {
      setError(failure);
    }
  };

  /** 错误块动作：重试 = 重新拉安装账本 / 重新检查更新。 */
  const onErrorAction = (kind: string) => {
    if (kind === "retry" || kind === "refresh-index") setAttempt((n) => n + 1);
  };

  if (!records.length) {
    return (
      <div className="community-empty large">
        <div className="community-empty-icon"><Icon name="archive" size={26} /></div>
        <div className="community-empty-title">{loading ? t("正在读取安装记录…") : t("还没有从社区装过东西")}</div>
        {loading ? null : <div className="community-empty-desc">{t("在市场里找一个助手或群试试；装完会出现在这里，能看版本、启用技能和卸载。")}</div>}
        {loading ? null : (
          <div className="community-empty-actions">
            <button type="button" className="hob-btn hob-btn-primary" onClick={onDiscover}>{t("去发现")}</button>
          </div>
        )}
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
      {!target ? <CommunityErrorBlock error={error} onAction={onErrorAction} /> : null}
      <div className="plugin-list community-installed-list">
        {rows.map((record) => {
          const update = updates[record.communityId];
          const fresh = update && !update.error && communityNewer(update.version, record.installedVersion);
          const targets = [...record.target.assistants.map((item) => ({ name: item.name, state: item.state })), ...(record.target.group ? [{ name: record.target.group.name, state: record.target.group.state }] : [])];
          const archived = targets.filter((item) => item.state === "archived" || item.state === "missing");
          const renamed = targets.filter((item) => item.state === "renamed");
          const withdrawn = Boolean(update?.withdrawn);
          return (
            <div className={`plugin-list-row community-installed-row${withdrawn ? " withdrawn" : ""}`} key={record.communityId}>
              <div className="community-installed-main" role="button" tabIndex={0} onClick={() => onOpenDetail(record.communityId)} onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onOpenDetail(record.communityId); } }}>
                <HobpackIcon kind={record.kind} size={40} />
                <div className="info">
                  <div className="name">
                    {record.name}
                    <span className="hobpack-kind community-row-kind">{communityKindLabel(record.kind)}</span>
                    {withdrawn ? <span className="community-withdrawn-badge">{t("已下架")}</span> : null}
                  </div>
                  <div className="desc">
                    {t("v{version} · 来自{source} · {time}导入", {
                      version: record.installedVersion,
                      source: record.sourceName ? t("「{name}」", { name: record.sourceName }) : t("社区"),
                      time: fmtWhen(record.installedAt),
                    })}
                  </div>
                  {archived.length ? <div className="plugin-note">{t("本地已经找不到 {names} 了（可能被归档或删除）。", { names: archived.map((item) => `「${item.name}」`).join("、") })}</div> : null}
                  {renamed.length ? <div className="plugin-note">{t("本地已改名：{names}。", { names: renamed.map((item) => `「${item.name}」`).join("、") })}</div> : null}
                  {record.baselineUnknown ? <div className="plugin-note">{t("这是从旧版本迁移来的记录，没有基线哈希；升级时会按「本地改过」处理。")}</div> : null}
                  {withdrawn ? <div className="plugin-note community-withdrawn-note">{t("这一版已从社区下架（或整个包已下架）：本地已安装的副本不受影响，但不能再升级或重装。")}</div> : null}
                  {update?.error && !withdrawn ? <div className="plugin-note">{t("查不到最新版本：{error}", { error: update.error })}</div> : null}
                </div>
              </div>
              {record.memory.entries?.length ? (
                <details className="community-installed-memory">
                  <summary>{t("导入的记忆：{n} 条，已并入 {m} 条", { n: record.memory.count, m: record.memory.merged })}</summary>
                  <div className="community-installed-memory-list">
                    {record.memory.entries.map((entry) => (
                      <div className="community-installed-skill" key={entry.id}>
                        <span className="community-installed-memory-text">{entry.text}</span>
                        {entry.merged ? <span className="plugin-note">{t("已并入")}</span> : (
                          <button type="button" className="hob-btn small" onClick={(event) => { event.stopPropagation(); void mergeMemory(record, entry.id); }}>{t("并入全局记忆")}</button>
                        )}
                      </div>
                    ))}
                  </div>
                </details>
              ) : null}
              {record.snapshots.length ? (
                <details className="community-installed-memory">
                  <summary>{t("快照：{n} 份", { n: record.snapshots.length })}</summary>
                  <div className="community-installed-memory-list">
                    {record.snapshots.map((snap) => (
                      <div className="community-installed-skill" key={snap.id}>
                        <span className="community-installed-memory-text">
                          v{snap.version} · {fmtWhen(snap.at)} · {fmtBytes(snap.bytes)}
                          {snap.truncated ? ` · ${t("知识库没有完整备份")}` : ""}
                        </span>
                        <button
                          type="button"
                          className="hob-btn small"
                          disabled={rollbackBusy}
                          onClick={(event) => { event.stopPropagation(); void runRollback(record, snap.id); }}
                        >
                          {t("回滚到这一版")}
                        </button>
                      </div>
                    ))}
                    {rollbackNotice?.communityId === record.communityId ? (
                      <div className="community-inline-note" role="note">
                        <Icon name="info" size={14} />
                        <span>{t("已回滚到快照 {snapshot}。", { snapshot: rollbackNotice.result.restoredSnapshot })}</span>
                        <button
                          type="button"
                          className="hob-btn small"
                          disabled={rollbackBusy}
                          onClick={(event) => { event.stopPropagation(); void runRollback(record, rollbackNotice.result.undoSnapshot); }}
                        >
                          {t("撤销回滚")}
                        </button>
                      </div>
                    ) : null}
                  </div>
                </details>
              ) : null}
              <div className="community-installed-skills">
                {record.skills.map((skill) => {
                  const owner = localOwnerOf(record, skill);
                  const ownerGone = (owner.assistantId && record.target.assistants.find((item) => item.id === owner.assistantId)?.state !== "ok" && record.target.assistants.find((item) => item.id === owner.assistantId)?.state !== "renamed")
                    || (owner.groupId && record.target.group?.state !== "ok" && record.target.group?.state !== "renamed");
                  const key = `${skill.owner}/${skill.name}`;
                  return (
                    <div className="community-installed-skill" key={key}>
                      <Icon name="archive" size={13} />
                      <span className="community-installed-skill-name">{skill.name}</span>
                      {skill.state === "quarantined" ? (
                        <>
                          <span className="plugin-note">{skill.scripts.length ? t("隔离区 · 停用 · {n} 个脚本", { n: skill.scripts.length }) : t("隔离区 · 停用")}</span>
                          <button
                            type="button"
                            className="hob-btn small"
                            disabled={Boolean(ownerGone)}
                            title={ownerGone ? t("助手/群已经不在了，先恢复再启用") : undefined}
                            onClick={(event) => { event.stopPropagation(); setActivating({ record, skill }); }}
                          >
                            {t("启用技能")}
                          </button>
                        </>
                      ) : null}
                      {skill.state === "active" ? (
                        <>
                          <span className="plugin-note">{skill.enabled ? t("已启用") : t("已停用")}{skill.localName && skill.localName !== skill.name ? t("（本地名 {name}）", { name: skill.localName }) : ""}</span>
                          <button
                            type="button"
                            className="hob-btn small"
                            disabled={Boolean(ownerGone)}
                            onClick={(event) => { event.stopPropagation(); void toggleSkill(record, skill, !skill.enabled); }}
                          >
                            {skill.enabled ? t("停用") : t("启用")}
                          </button>
                        </>
                      ) : null}
                      {skill.state === "deleted" ? <span className="plugin-note">{t("已删除")}</span> : null}
                      {skill.state === "skipped" ? <span className="plugin-note">{t("导入时跳过了")}</span> : null}
                    </div>
                  );
                })}
              </div>
              <span className="plugin-row-end">
                {fresh ? <span className="community-update-badge">{t("v{version}", { version: update.version })}</span> : null}
                {fresh ? (
                  <button
                    type="button"
                    className="hob-btn plugin-install"
                    onClick={(event) => { event.stopPropagation(); onUpgrade(record.communityId); }}
                  >
                    {t("更新")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="hob-icon-btn community-trash"
                  title={t("卸载")}
                  aria-label={t("卸载")}
                  onClick={(event) => { event.stopPropagation(); setError(null); setSteps([]); setDropSkills(false); setTarget(record); }}
                >
                  <Icon name="trash" size={16} />
                </button>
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
          onClose={() => { if (!busy) { setTarget(null); setError(null); setSteps([]); } }}
          onSubmit={(event) => { event.preventDefault(); void uninstall(target); }}
          actions={
            <>
              <button type="button" className="hob-btn" disabled={busy} onClick={() => { setTarget(null); setError(null); setSteps([]); }}>{t("取消")}</button>
              <button type="button" className="hob-btn" disabled={busy} onClick={() => { void forget(target); }}>{t("只清除记录")}</button>
              <button type="submit" className="hob-btn danger-solid" disabled={busy}>
                {busy ? <Icon name="spin" size={14} className="spin" /> : null}
                {t("卸载")}
              </button>
            </>
          }
        >
          <div className="community-uninstall-text">
            {target.target.group
              ? t("会把「{name}」这个群归档（从列表移出），并清掉安装记录。", { name: target.target.group.name })
              : t("会把这次导入的 {n} 个助手归档（从列表移出），并清掉安装记录。", { n: target.target.assistants.length })}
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
          <CommunityErrorBlock error={error} onAction={onErrorAction} />
          {steps.length ? (
            <ul className="community-uninstall-steps">
              {steps.map((step, index) => (
                <li key={index} className={step.status}>
                  <span>{step.step} · {step.target}</span>
                  <span className="plugin-note">{step.status === "done" ? t("已完成") : step.status === "skipped" ? t("跳过") : t("失败")}{step.detail ? `：${step.detail}` : ""}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </DialogShell>
      ) : null}

      {activating ? (
        <CommunitySkillActivate
          communityId={activating.record.communityId}
          skill={activating.skill}
          onClose={() => setActivating(null)}
          onDone={() => {
            setActivating(null);
            setNotice(t("技能已启用"));
            void reload();
            onChanged();
          }}
        />
      ) : null}
    </div>
  );
}
