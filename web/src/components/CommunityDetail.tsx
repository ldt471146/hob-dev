// 社区包详情：头部（图标 / 名称 / 作者版本 / 元信息 / 主按钮）+ 简介、技能、模型、兼容与体积、更新日志。
// 主按钮按状态变：安装 / 已安装 / 有更新 / 需要更高版本 / 已下架。长内容折叠，点进去信息密度高但不挤。
import { useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { CommunityDetailResult, CommunityErrorAction } from "../../../shared/community.ts";
import { community } from "../api.ts";
import { Icon } from "../icons.tsx";
import { fmtBytes } from "../util.ts";
import { CommunityContent } from "./CommunityContent.tsx";
import { Disclosure } from "./Disclosure.tsx";
import { HobpackIcon } from "./HobpackIcon.tsx";
import { communityCompatible, communityInstalls, communityKindLabel, communityModelUse, communityNewer, communitySourceLabel, communityStatusLabel, communityWhen } from "./community-meta.ts";
import { CommunityErrorBlock } from "./CommunityErrorBlock.tsx";
import "./hobpack.css";
import "./community.css";

type Load = { state: "loading" } | { state: "ok"; detail: CommunityDetailResult } | { state: "error"; error: unknown };

/** 长简介：先夹到 6 行，溢出才给「展开」。 */
function useClamp(text: string) {
  const [open, setOpen] = useState(false);
  const [clipped, setClipped] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setClipped(el.scrollHeight > el.clientHeight + 2);
  }, [text, open]);
  return { open, clipped, ref, toggle: () => setOpen((value) => !value) };
}

export function CommunityDetail({ id, installedVersion, onBack, onInstall, onUpgrade, onInstalledList }: {
  id: string;
  installedVersion: string | null;
  onBack: () => void;
  onInstall: (id: string) => void;
  onUpgrade: (id: string) => void;
  onInstalledList: () => void;
}) {
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setLoad({ state: "loading" });
    void (async () => {
      try {
        const detail = await community.detail(id);
        if (live) setLoad({ state: "ok", detail });
      } catch (failure) {
        if (live) setLoad({ state: "error", error: failure });
      }
    })();
    return () => { live = false; };
  }, [id, attempt]);

  const back = <button type="button" className="plugin-back-link" onClick={onBack}><Icon name="left" size={15} />{t("返回社区")}</button>;

  if (load.state === "loading") {
    return (
      <div className="hobpack-page">
        {back}
        <div className="community-skeleton-detail" aria-busy="true">
          <span className="community-skel-avatar" />
          <div className="community-skel-lines">
            <span className="hobpack-skel-line w60" />
            <span className="hobpack-skel-line w40" />
          </div>
        </div>
        <div className="community-skeleton-detail">
          <div className="community-skel-lines">
            <span className="hobpack-skel-line w90" />
            <span className="hobpack-skel-line w75" />
            <span className="hobpack-skel-line w60" />
          </div>
        </div>
      </div>
    );
  }

  if (load.state === "error") {
    return (
      <div className="hobpack-page">
        {back}
        <div className="plugin-connection bad" role="alert">
          <div className="plugin-connection-top"><Icon name="alert" size={16} /><span className="plugin-warn-head">{t("读不到这个包")}</span></div>
          <CommunityErrorBlock error={load.error} compact onAction={(kind) => { if (kind === "retry" || kind === "refresh-index") setAttempt((n) => n + 1); }} />
        </div>
        <div className="plugin-actions">
          <button className="hob-btn" onClick={onBack}>{t("返回")}</button>
          <button className="hob-btn hob-btn-primary" onClick={() => setAttempt((n) => n + 1)}>{t("重试")}</button>
        </div>
      </div>
    );
  }

  return <DetailBody detail={load.detail} installedVersion={installedVersion} onBack={onBack} onInstall={onInstall} onUpgrade={onUpgrade} onInstalledList={onInstalledList} />;
}

function DetailBody({ detail, installedVersion, onBack, onInstall, onUpgrade, onInstalledList }: {
  detail: CommunityDetailResult;
  installedVersion: string | null;
  onBack: () => void;
  onInstall: (id: string) => void;
  onUpgrade: (id: string) => void;
  onInstalledList: () => void;
}) {
  const { item, inspection } = detail;
  const description = (inspection.available ? inspection.description : "") || item.summary;
  // 包里的完整简介和索引里的一句话一样时就不重复显示
  const showAbout = Boolean(description && description !== item.summary);
  const clamp = useClamp(description);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);

  const withdrawn = item.status !== "published";
  const compatible = communityCompatible(item.minHobVersion, detail.currentVersion);
  const hasUpdate = Boolean(installedVersion && communityNewer(item.version, installedVersion));
  const skills = inspection.skills ?? [];
  const shownSkills = skillsOpen ? skills : skills.slice(0, 5);
  const scriptSkills = skills.filter((skill) => skill.scripts > 0).length;
  const installs = communityInstalls(item.installs);

  const action = withdrawn
    ? <button className="hob-btn hob-btn-primary" disabled>{t("已下架")}</button>
    : !compatible
      ? <button className="hob-btn hob-btn-primary" disabled>{t("需要 Hob {version}", { version: item.minHobVersion })}</button>
      : installedVersion && !hasUpdate
        ? <>
            <button className="hob-btn" onClick={() => onInstall(item.id)}>{t("重新导入")}</button>
            <button className="hob-btn hob-btn-primary" disabled>{t("已安装")}</button>
          </>
        : <button className="hob-btn hob-btn-primary" onClick={() => (hasUpdate ? onUpgrade(item.id) : onInstall(item.id))}>
            {hasUpdate ? t("更新到 v{version}", { version: item.version }) : t("安装")}
          </button>;

  return (
    <div className="hobpack-page community-detail">
      <button type="button" className="plugin-back-link" onClick={onBack}><Icon name="left" size={15} />{t("返回社区")}</button>

      {withdrawn ? (
        <div className="badline" role="alert">{t("这个包已从来源移除（{status}），本地已安装的副本不受影响。", { status: communityStatusLabel(item.status) })}</div>
      ) : null}
      {!inspection.available && inspection.error ? (
        <div className="badline" role="alert">{t("读不出包内容：{error}", { error: inspection.error })}</div>
      ) : null}

      <header className="community-hero">
        <HobpackIcon kind={item.kind} size={64} />
        <div className="community-hero-main">
          <h1 className="community-hero-name">{item.name}</h1>
          <div className="community-hero-sub">{[item.author.name, communityKindLabel(item.kind), `v${item.version}`].filter(Boolean).join(" · ")}</div>
          {item.summary ? <div className="community-hero-desc">{item.summary}</div> : null}
          <div className="community-hero-meta">
            {installs ? <span><Icon name="dl" size={13} />{t("{n} 次安装", { n: installs })}</span> : null}
            <span><Icon name="archive" size={13} />{fmtBytes(item.size)}</span>
            <span><Icon name="clock" size={13} />{t("{time}更新", { time: communityWhen(item.updatedAt || item.publishedAt) })}</span>
            {item.versionCount > 1 ? <span>{t("共 {n} 个版本", { n: item.versionCount })}</span> : null}
          </div>
        </div>
        <div className="community-hero-actions">{action}</div>
      </header>

      {!compatible ? (
        <div className="badline" role="alert">
          {t("这个包要求 Hob {min} 或更高版本（当前 {current}），先升级 Hob 再安装。", { min: item.minHobVersion, current: detail.currentVersion })}
        </div>
      ) : null}
      {hasUpdate ? (
        <div className="community-inline-note" role="note">
          <Icon name="info" size={14} />
          <span>{t("本地装的是 v{old}；更新会原地升级，升级前自动拍快照，随时可以回滚。", { old: installedVersion ?? "" })}</span>
          <button type="button" className="hobpack-link" onClick={onInstalledList}>{t("查看我安装的")}</button>
        </div>
      ) : null}

      {showAbout ? (
        <section className="plugin-section community-section">
          <h2>{t("简介")}</h2>
          <div ref={clamp.ref} className={`community-desc${clamp.open ? " open" : ""}`}>{description}</div>
          {clamp.clipped || clamp.open ? (
            <button type="button" className="community-more" onClick={clamp.toggle}>{clamp.open ? t("收起") : t("展开")}</button>
          ) : null}
        </section>
      ) : null}

      {inspection.available ? (
        <CommunityContent id={item.id} version={item.version} inspection={inspection} />
      ) : null}

      <section className="plugin-section community-section">
        <h2>
          {t("技能")}
          <span className="community-count">
            {skills.length ? (scriptSkills ? t("{n} 个 · 其中 {k} 个带脚本", { n: skills.length, k: scriptSkills }) : t("{n} 个", { n: skills.length })) : ""}
          </span>
        </h2>
        {skills.length ? (
          <>
            <div className="community-rows">
              {shownSkills.map((skill) => (
                <div className="community-row" key={`${skill.owner}/${skill.name}`}>
                  <div className="community-row-main">
                    <div className="community-row-name">{skill.title || skill.name}</div>
                    <div className="community-row-sub">{skill.description || skill.name}</div>
                  </div>
                  <span className="community-row-tags">
                    {skill.files > 1 ? <span className="community-chip">{t("{n} 个文件", { n: skill.files })}</span> : null}
                    {skill.scripts ? <span className="community-chip script">{t("脚本")}</span> : null}
                  </span>
                </div>
              ))}
            </div>
            {skills.length > 5 ? (
              <button type="button" className="community-more" onClick={() => setSkillsOpen((value) => !value)}>
                {skillsOpen ? t("收起") : t("展开全部（{n}）", { n: skills.length })}
              </button>
            ) : null}
          </>
        ) : <div className="plugin-note">{t("这个包里没有技能。")}</div>}
      </section>

      <section className="plugin-section community-section">
        <h2>{t("需要的模型")}</h2>
        {inspection.models?.length ? (
          <div className="community-rows">
            {inspection.models.map((model) => (
              <div className="community-row" key={model.ref}>
                <div className="community-row-main"><div className="community-row-name mono">{model.ref}</div></div>
                <span className="community-row-tags">
                  {model.uses.map((use) => <span className="community-chip" key={use}>{communityModelUse(use)}</span>)}
                </span>
              </div>
            ))}
          </div>
        ) : <div className="plugin-note">{t("不依赖特定模型，用你当前的默认模型。")}</div>}
      </section>

      <section className="plugin-section community-section">
        <h2>{t("兼容与体积")}</h2>
        <div className="community-kv">
          <div className="plugin-kv"><span className="k">{t("最低 Hob 版本")}</span><span className="v">{item.minHobVersion ? `${item.minHobVersion} ${compatible ? "✓" : "✕"}` : t("没有要求")}</span></div>
          <div className="plugin-kv"><span className="k">{t("包大小")}</span><span className="v">{inspection.entryCount ? t("{size} · {n} 个文件", { size: fmtBytes(item.size), n: inspection.entryCount }) : fmtBytes(item.size)}</span></div>
          <div className="plugin-kv"><span className="k">{t("格式版本")}</span><span className="v">{inspection.schemaVersion ? `schemaVersion ${inspection.schemaVersion}` : t("未声明")}</span></div>
          <div className="plugin-kv"><span className="k">{t("许可证")}</span><span className="v">{item.license || t("未声明")}</span></div>
          {item.sourceUrl ? (
            <div className="plugin-kv">
              <span className="k">{t("来源")}</span>
              <a className="v plugin-source-link" href={item.sourceUrl} target="_blank" rel="noreferrer">{communitySourceLabel(item.sourceUrl)}<Icon name="out" size={12} /></a>
            </div>
          ) : null}
        </div>
      </section>

      {item.releaseNotes ? (
        <section className="plugin-section community-section">
          <Disclosure label={t("更新日志")} count={`v${item.version}`} open={notesOpen} onToggle={() => setNotesOpen((value) => !value)}>
            <div className="community-notes">{item.releaseNotes}</div>
          </Disclosure>
        </section>
      ) : null}

      <div className="plugin-note community-declare">{t("作者名由分享者填写，Hob 只校验来源；安装前请自行判断。导入后一律停用，确认过内容再启用。")}</div>
    </div>
  );
}
