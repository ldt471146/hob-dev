// 原地升级页（设计 §5.4）：v旧 → v新、变更摘要、冲突逐项选择、人格单独一块、
// 确认执行（写清会先拍快照）；完成后显示快照保留信息与「回滚」入口，回滚后可撤销回滚。
import { useCallback, useEffect, useMemo, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type {
  CommunityErrorAction,
  CommunityInstallView,
  CommunityRollbackResult,
  CommunityUpgradeDecision,
  CommunityUpgradeItem,
  CommunityUpgradePlan,
  CommunityUpgradeResult,
} from "../../../shared/community.ts";
import { community } from "../api.ts";
import { Icon } from "../icons.tsx";
import { fmtBytes, fmtWhen } from "../util.ts";
import { setNotice } from "../store.ts";
import { CommunityErrorBlock } from "./CommunityErrorBlock.tsx";
import { refreshCommunityInstalls } from "./community-store.ts";
import "./hobpack.css";
import "./community.css";

function decisionLabel(decision: CommunityUpgradeDecision): string {
  if (decision === "takeTheirs") return t("用作者的");
  if (decision === "keepMine") return t("保留我的");
  if (decision === "addBoth") return t("两边都留（追加）");
  return t("跳过");
}

function changeLabel(change: CommunityUpgradeItem["change"]): string {
  if (change === "added") return t("新增");
  if (change === "updated") return t("更新");
  if (change === "conflict") return t("冲突");
  return t("作者已移除");
}

function shortHash(hash?: string): string {
  return hash ? hash.slice(0, 8) : "";
}

export function CommunityUpgrade({ id, onBack, onOpenInstalled }: {
  id: string;
  onBack: () => void;
  onOpenInstalled: () => void;
}) {
  const [load, setLoad] = useState<{ state: "loading" } | { state: "ok"; plan: CommunityUpgradePlan } | { state: "error"; error: unknown }>({ state: "loading" });
  const [decisions, setDecisions] = useState<Record<string, CommunityUpgradeDecision>>({});
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<CommunityUpgradeResult | null>(null);
  const [installs, setInstalls] = useState<CommunityInstallView[]>([]);
  const [rolling, setRolling] = useState(false);
  const [rollbackResult, setRollbackResult] = useState<CommunityRollbackResult | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setLoad({ state: "loading" });
    setResult(null);
    setError(null);
    setConfirming(false);
    setRollbackResult(null);
    void (async () => {
      try {
        const plan = await community.upgradePlan(id);
        if (!live) return;
        setLoad({ state: "ok", plan });
        const next: Record<string, CommunityUpgradeDecision> = {};
        for (const item of plan.items) next[item.id] = item.defaultDecision;
        setDecisions(next);
      } catch (failure) {
        if (live) setLoad({ state: "error", error: failure });
      }
    })();
    return () => { live = false; };
  }, [id, attempt]);

  const plan = load.state === "ok" ? load.plan : null;

  const reloadInstalls = useCallback(async () => {
    try { setInstalls(await refreshCommunityInstalls()); } catch { /* 列表刷新失败不影响升级结果展示 */ }
  }, []);

  useEffect(() => {
    if (result?.ok) void reloadInstalls();
  }, [result, reloadInstalls]);

  const persona = useMemo(() => plan?.items.find((item) => item.area === "persona"), [plan]);
  const otherItems = useMemo(() => plan?.items.filter((item) => item.area !== "persona") ?? [], [plan]);
  const blocked = Boolean(plan?.blocked?.length);
  const snapshotRecord = result?.ok ? installs.find((item) => item.communityId === id)?.snapshots.find((snap) => snap.id === result.snapshotId) : undefined;

  const runUpgrade = async () => {
    if (!plan || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await community.upgrade(id, {
        packageSha256: plan.packageSha256,
        planRevision: plan.planRevision,
        decisions,
        snapshotAck: true,
      });
      setResult(res);
      setConfirming(false);
      if (res.ok) setNotice(t("已升级到 v{version}", { version: plan.to }));
      else setError(new Error(res.error?.message ?? t("升级没有完成。")));
      await reloadInstalls();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const runRollback = async (snapshotId: string) => {
    if (rolling) return;
    setRolling(true);
    setError(null);
    try {
      const res = await community.rollback(id, { snapshotId });
      setRollbackResult(res);
      setNotice(t("已回滚"));
      await reloadInstalls();
    } catch (failure) {
      setError(failure);
    } finally {
      setRolling(false);
    }
  };

  /** 错误块动作（设计 §5.6）：按当前页把动作落到重试计划 / 重试升级 / 刷新索引 / 跳「我安装的」。 */
  const onErrorAction = (kind: CommunityErrorAction) => {
    if (kind === "retry") {
      if (load.state === "error") setAttempt((n) => n + 1);
      else if (plan) void runUpgrade();
      return;
    }
    if (kind === "refresh-index") {
      void community.refresh().catch(() => {}).then(() => setAttempt((n) => n + 1));
      return;
    }
    if (kind === "open-installed") { onOpenInstalled(); return; }
    if (kind === "start-over") { onBack(); return; }
    if (kind === "upgrade-hob") { setNotice(t("在「设置 → 关于」里检查更新并升级 Hob。")); return; }
    if (kind === "restore-target") { setNotice(t("归档的助手/群可以先恢复回来，再重新升级。")); }
  };

  const back = <button type="button" className="plugin-back-link" onClick={onBack}><Icon name="left" size={15} />{t("返回")}</button>;

  if (load.state === "loading") {
    return (
      <div className="hobpack-page">
        {back}
        <div className="community-skeleton-detail" aria-busy="true">
          <div className="community-skel-lines"><span className="hobpack-skel-line w60" /><span className="hobpack-skel-line w40" /></div>
        </div>
      </div>
    );
  }
  if (load.state === "error") {
    return (
      <div className="hobpack-page">
        {back}
        <div className="plugin-connection bad" role="alert">
          <div className="plugin-connection-top"><Icon name="alert" size={16} /><span className="plugin-warn-head">{t("读不到升级计划")}</span></div>
          <CommunityErrorBlock error={load.error} compact onAction={onErrorAction} />
        </div>
        <div className="plugin-actions">
          <button className="hob-btn" onClick={onBack}>{t("返回")}</button>
          <button className="hob-btn hob-btn-primary" onClick={() => setAttempt((n) => n + 1)}>{t("重试")}</button>
        </div>
      </div>
    );
  }
  if (!plan) return null;

  // 升级完成：显示快照保留信息与回滚 / 撤销回滚入口
  if (result?.ok) {
    return (
      <div className="hobpack-page community-upgrade">
        {back}
        <div className="hobpack-done" role="status"><Icon name="check" size={16} />{t("已升级到 v{version}", { version: result.to })}</div>
        <div className="plugin-note">{t("从 v{from} 原地升级到 v{to}。", { from: result.from, to: result.to })}</div>
        <section className="plugin-section community-section">
          <h2>{t("升级前快照")}</h2>
          <div className="community-kv">
            <div className="plugin-kv"><span className="k">{t("快照编号")}</span><span className="v mono">{result.snapshotId}</span></div>
            {snapshotRecord ? (
              <>
                <div className="plugin-kv"><span className="k">{t("版本")}</span><span className="v">v{snapshotRecord.version}</span></div>
                <div className="plugin-kv"><span className="k">{t("大小")}</span><span className="v">{fmtBytes(snapshotRecord.bytes)}</span></div>
                <div className="plugin-kv"><span className="k">{t("时间")}</span><span className="v">{fmtWhen(snapshotRecord.at)}</span></div>
              </>
            ) : null}
          </div>
          {snapshotRecord?.truncated ? (
            <div className="hobpack-warn"><Icon name="alert" size={15} /><span>{t("这张快照截断了知识库（知识库没有完整备份）。")}</span></div>
          ) : null}
          <div className="plugin-note">{t("快照默认每个包保留最近 3 份（单份上限 20 MiB，全机 200 MiB），超出会先清最旧的。")}</div>
          {rollbackResult ? (
            <div className="community-inline-note" role="note">
              <Icon name="info" size={14} />
              <span>{t("已回滚到 v{version}（快照 {snapshot}）。回滚前自动拍了 {undo}，可以撤销这次回滚。", {
                version: installs.find((item) => item.communityId === id)?.installedVersion ?? result.from,
                snapshot: rollbackResult.restoredSnapshot,
                undo: rollbackResult.undoSnapshot,
              })}</span>
              <button type="button" className="hob-btn small" disabled={rolling} onClick={() => void runRollback(rollbackResult.undoSnapshot)}>
                {rolling ? <Icon name="spin" size={13} className="spin" /> : null}{t("撤销回滚")}
              </button>
            </div>
          ) : (
            <div className="plugin-actions">
              <button type="button" className="hob-btn" disabled={rolling} onClick={() => void runRollback(result.snapshotId)}>
                {rolling ? <Icon name="spin" size={14} className="spin" /> : null}{t("回滚到升级前")}
              </button>
              <button type="button" className="hob-btn" onClick={onOpenInstalled}>{t("查看我安装的")}</button>
            </div>
          )}
          {rollbackResult && rollbackResult.skipped.length ? (
            <div className="plugin-note">{t("快照里没有、本地新增的 {n} 项保留未动。", { n: rollbackResult.skipped.length })}</div>
          ) : null}
          <CommunityErrorBlock error={error} onAction={onErrorAction} />
        </section>
      </div>
    );
  }

  return (
    <div className="hobpack-page community-upgrade">
      {back}
      <header className="community-hero">
        <div className="community-hero-main">
          <h1 className="community-hero-name">{t("原地升级")}</h1>
          <div className="community-hero-sub">{t("v{from} → v{to}", { from: plan.from, to: plan.to })}</div>
          <div className="community-hero-desc">{t("会先拍一张快照，随时可以回滚；中途失败会自动用快照恢复。")}</div>
        </div>
      </header>

      {blocked ? (
        <div className="badline" role="alert">
          {plan.blocked!.map((item, index) => <div key={index}>{item.message}</div>)}
        </div>
      ) : null}

      {plan.warnings?.length ? (
        <div className="community-inline-note" role="note">
          <Icon name="info" size={14} />
          <span>{plan.warnings.join(" ")}</span>
        </div>
      ) : null}

      <div className="community-upgrade-summary">
        <div className="community-upgrade-stat"><span className="n">{plan.summary.added}</span><span className="k">{t("新增")}</span></div>
        <div className="community-upgrade-stat"><span className="n">{plan.summary.updated}</span><span className="k">{t("更新")}</span></div>
        <div className={`community-upgrade-stat${plan.summary.conflicts ? " conflict" : ""}`}><span className="n">{plan.summary.conflicts}</span><span className="k">{t("冲突")}</span></div>
        <div className="community-upgrade-stat"><span className="n">{plan.summary.removed}</span><span className="k">{t("作者已移除")}</span></div>
      </div>

      {persona ? (
        <section className="plugin-section community-section community-upgrade-persona">
          <h2>{t("人格")}</h2>
          <div className="community-inline-note" role="note">
            <Icon name="lock" size={14} />
            <span>{t("作者改了人格。人格是你的设定，默认不动；只有你明确选择才会采用作者的。")}</span>
          </div>
          <div className="community-upgrade-item">
            <div className="community-upgrade-item-main">
              <div className="community-row-name">{persona.label}</div>
              <div className="community-row-sub">
                {persona.preview?.title ? t("作者版本：{text}", { text: persona.preview.title }) : null}
                {persona.preview?.chars ? ` · ${t("{n} 字", { n: persona.preview.chars })}` : ""}
              </div>
            </div>
            <div className="community-upgrade-choices" role="group" aria-label={t("人格决策")}>
              {persona.decisions.map((decision) => (
                <button
                  key={decision}
                  type="button"
                  className={`hob-btn small${decisions[persona.id] === decision ? " hob-btn-primary" : ""}`}
                  onClick={() => setDecisions((current) => ({ ...current, [persona.id]: decision }))}
                >
                  {decision === "keepMine" ? t("保留我的人格") : decision === "takeTheirs" ? t("用作者的人格") : decisionLabel(decision)}
                </button>
              ))}
            </div>
          </div>
        </section>
      ) : null}

      <section className="plugin-section community-section">
        <h2>{t("变更与冲突")}<span className="community-count">{t("共 {n} 项", { n: otherItems.length })}</span></h2>
        {otherItems.length ? (
          <div className="community-upgrade-list">
            {otherItems.map((item) => {
              const current = decisions[item.id] ?? item.defaultDecision;
              const locked = item.change === "removedByAuthor" || item.decisions.length === 1;
              return (
                <div className={`community-upgrade-item${item.change === "conflict" ? " conflict" : ""}`} key={item.id}>
                  <div className="community-upgrade-item-main">
                    <div className="community-row-name">
                      {item.label}
                      <span className={`community-upgrade-tag ${item.change}`}>{changeLabel(item.change)}</span>
                    </div>
                    <div className="community-row-sub">
                      {item.preview?.title ? item.preview.title : null}
                      {item.preview?.chars ? ` · ${t("{n} 字", { n: item.preview.chars })}` : ""}
                      {item.area === "skills" && item.preview?.hash ? (
                        <span className="mono"> · {item.preview.oldHash ? `${shortHash(item.preview.oldHash)} → ` : ""}{shortHash(item.preview.hash)}</span>
                      ) : null}
                      {item.area === "skills" && item.change !== "added" && item.change !== "removedByAuthor" ? ` · ${t("内容有变，启用状态保留")}` : null}
                    </div>
                  </div>
                  <div className="community-upgrade-choices" role="group" aria-label={item.label}>
                    {item.decisions.map((decision) => (
                      <button
                        key={decision}
                        type="button"
                        disabled={locked || busy}
                        className={`hob-btn small${current === decision ? " hob-btn-primary" : ""}`}
                        onClick={() => setDecisions((existing) => ({ ...existing, [item.id]: decision }))}
                      >
                        {decisionLabel(decision)}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        ) : <div className="plugin-note">{t("没有需要你决定的变化。")}</div>}
      </section>

      <div className="hobpack-warn">
        <Icon name="archive" size={15} />
        <span>
          {t("升级前会拍一张快照（约 {size}）。", { size: fmtBytes(plan.snapshot.estimatedBytes) })}
          {plan.snapshot.willTruncateKnowledge ? ` ${t("知识库超过快照预算，快照里不会包含知识库完整备份（会标记 truncated）。")}` : ""}
        </span>
      </div>

      <CommunityErrorBlock error={error} onAction={onErrorAction} />
      {result && !result.ok ? (
        <div className="badline" role="alert">
          <div>{result.error?.message ?? t("升级没有完成。")}</div>
          {result.snapshotPath ? <div className="mono">{t("快照目录：{path}", { path: result.snapshotPath })}</div> : null}
        </div>
      ) : null}

      {confirming ? (
        <div className="community-upgrade-confirm" role="alertdialog" aria-label={t("确认升级")}>
          <div className="community-uninstall-text">
            {t("确认从 v{from} 升级到 v{to}？升级前会先拍一张快照；如果中途失败，会自动用快照恢复。", { from: plan.from, to: plan.to })}
          </div>
          <div className="plugin-note">{t("升级期间如果失败自动恢复，这几秒里你对助手做的修改也会被恢复回快照。")}</div>
          <div className="plugin-actions">
            <button type="button" className="hob-btn" disabled={busy} onClick={() => setConfirming(false)}>{t("取消")}</button>
            <button type="button" className="hob-btn hob-btn-primary" disabled={busy || blocked} onClick={() => void runUpgrade()}>
              {busy ? <Icon name="spin" size={14} className="spin" /> : null}{t("确认升级（先拍快照）")}
            </button>
          </div>
        </div>
      ) : (
        <div className="plugin-actions">
          <button type="button" className="hob-btn" onClick={onBack} disabled={busy}>{t("取消")}</button>
          <button type="button" className="hob-btn hob-btn-primary" disabled={busy || blocked} onClick={() => setConfirming(true)}>
            {t("升级到 v{version}", { version: plan.to })}
          </button>
        </div>
      )}
    </div>
  );
}
