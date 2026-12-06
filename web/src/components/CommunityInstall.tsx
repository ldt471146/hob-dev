// 从社区装一个包：下载 + 校验（服务端一次做完）→ 复用 HobpackReview 预览与逐项确认 → 完成。
// 「默认停用」在预览页和完成页各写一遍，用户不会只看到「导入成功」。
import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { CommunityInstallResult } from "../../../shared/community.ts";
import type { HobpackImportResult } from "../../../shared/hobpack.ts";
import { community } from "../api.ts";
import { Icon } from "../icons.tsx";
import { openGroup, select } from "../store.ts";
import { HobpackReview } from "./HobpackReview.tsx";
import { communityErrorText, communityKindLabel } from "./community-meta.ts";
import { installedCommunityVersion, rememberCommunityInstall } from "./community-store.ts";
import "./hobpack.css";
import "./community.css";

type Phase = "loading" | "review" | "done" | "error";

export function CommunityInstall({ id, sourceName, onBack, onInstalled }: { id: string; sourceName?: string; onBack: () => void; onInstalled: () => void }) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [inspect, setInspect] = useState<CommunityInstallResult | null>(null);
  const [result, setResult] = useState<HobpackImportResult | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const busy = useRef(false);
  const previous = installedCommunityVersion(id);

  const download = useCallback(async (): Promise<CommunityInstallResult | null> => {
    if (busy.current) return null;
    busy.current = true;
    try {
      const next = await community.install(id);
      setInspect(next);
      setError("");
      return next;
    } catch (failure) {
      setError(communityErrorText(failure));
      return null;
    } finally {
      busy.current = false;
    }
  }, [id]);

  useEffect(() => {
    let live = true;
    setPhase("loading");
    void (async () => {
      const next = await download();
      if (!live) return;
      setPhase(next ? "review" : "error");
    })();
    return () => { live = false; };
  }, [download, attempt]);

  const retry = () => setAttempt((n) => n + 1);

  /** 计划过期（服务端重启 / 30 分钟）时重新下载校验一次，选择保留。 */
  const restart = async () => {
    const next = await download();
    if (next) setPhase("review");
    return next;
  };

  const finish = (imported: HobpackImportResult, source: CommunityInstallResult) => {
    rememberCommunityInstall({
      id: source.community.id,
      version: source.community.version,
      name: source.preview.name,
      kind: source.preview.kind,
      importedAt: new Date().toISOString(),
      ...(sourceName ? { sourceName } : {}),
      assistants: imported.assistants.filter((item) => item.mode !== "reuse").map((item) => ({ ref: item.ref, id: item.id, name: item.name })),
      ...(imported.group ? { group: imported.group } : {}),
      skills: imported.skills.filter((skill) => skill.status === "quarantined").map((skill) => ({ owner: skill.owner, name: skill.name })),
    });
    setResult(imported);
    setPhase("done");
  };

  const goView = () => {
    if (result?.group) { void openGroup(result.group.id); return; }
    const first = result?.assistants[0];
    if (first) { void select(first.id); return; }
    onInstalled();
  };

  if (phase === "done" && result) {
    return (
      <div className="hobpack-page">
        <div className="hobpack-done" role="status"><Icon name="check" size={16} />{t("已导入")}</div>
        <ul className="hobpack-created">
          {result.assistants.map((assistant) => (
            <li key={assistant.id}>
              <Icon name="user" size={15} />
              {assistant.mode === "reuse"
                ? t("复用助手「{name}」", { name: assistant.name })
                : t("新建助手「{name}」", { name: assistant.name })}
            </li>
          ))}
          {result.group ? <li><Icon name="users" size={15} />{t("新建群「{name}」", { name: result.group.name })}</li> : null}
          {result.topics.map((topic) => <li key={topic.id}><Icon name="layers" size={15} />{t("空话题「{name}」", { name: topic.name })}</li>)}
          {result.skills.map((skill) => (
            <li key={`${skill.owner}/${skill.name}`}>
              <Icon name="archive" size={15} />
              {skill.status === "skipped"
                ? t("技能「{name}」跳过了", { name: skill.name })
                : t("技能「{name}」放进隔离区：{n} 个文件，停用", { name: skill.name, n: skill.files })}
            </li>
          ))}
        </ul>
        <div className="hobpack-warn">
          <Icon name="lock" size={15} />
          <span>{t("技能都在隔离区、处于停用状态，技能列表里看不到；助手的三项能力是关的。确认过内容后再启用。")}</span>
        </div>
        <div className="plugin-actions">
          <button className="hob-btn hob-btn-primary" onClick={goView}>{t("去查看")}</button>
          <button className="hob-btn" onClick={onInstalled}>{t("我安装的")}</button>
        </div>
      </div>
    );
  }

  if (phase === "error" || !inspect) {
    return (
      <div className="hobpack-page">
        <button type="button" className="plugin-back-link" onClick={onBack}><Icon name="left" size={15} />{t("返回社区")}</button>
        <div className="plugin-connection bad" role="alert">
          <div className="plugin-connection-top">
            <Icon name="alert" size={16} />
            <span className="plugin-warn-head">{t("安装没有开始")}</span>
          </div>
          <div className="plugin-connection-detail">{error || t("下载这个包时出错了。")}</div>
        </div>
        <div className="plugin-actions">
          <button className="hob-btn" onClick={onBack}>{t("返回")}</button>
          <button className="hob-btn hob-btn-primary" onClick={retry}>{t("重试")}</button>
        </div>
      </div>
    );
  }

  if (phase === "loading") {
    return (
      <div className="hobpack-page">
        <button type="button" className="plugin-back-link" onClick={onBack}><Icon name="left" size={15} />{t("返回社区")}</button>
        <div className="community-steps" aria-live="polite">
          <div className="community-step">
            <span className="plugin-step-ic active"><Icon name="spin" size={15} className="spin" /></span>
            <span className="plugin-step-body">
              <span className="plugin-step-top">{t("下载并校验")}</span>
              <span className="plugin-step-sub">{t("按索引里记录的 SHA-256 核对，对不上就不装。")}</span>
            </span>
          </div>
          <div className="community-step muted">
            <span className="plugin-step-ic"><Icon name="ring" size={15} /></span>
            <span className="plugin-step-body"><span className="plugin-step-top">{t("检查包结构")}</span></span>
          </div>
          <div className="community-step muted">
            <span className="plugin-step-ic"><Icon name="ring" size={15} /></span>
            <span className="plugin-step-body"><span className="plugin-step-top">{t("等你逐项确认")}</span></span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="hobpack-page">
      <button type="button" className="plugin-back-link" onClick={onBack}><Icon name="left" size={15} />{t("返回社区")}</button>
      <HobpackReview
        inspect={inspect}
        restart={restart}
        onCancel={onBack}
        cancelLabel={t("取消安装")}
        onDone={(imported) => finish(imported, inspect)}
        hero={
          <>
            <div className="community-origin">
              <Icon name="globe" size={14} />
              {t("来自社区 · {kind} · v{version}", { kind: communityKindLabel(inspect.preview.kind), version: inspect.community.version })}
            </div>
            {inspect.warnings?.length ? (
              <div className="community-inline-warn" role="note">
                <Icon name="info" size={14} />
                <span>{inspect.warnings.join(" ")}</span>
              </div>
            ) : null}
          </>
        }
        notice={previous ? (
          <div className="hobpack-warn">
            <Icon name="info" size={15} />
            <span>{t("你已经装过 v{old}：这次会作为新的助手/群导入，原来的不会被改动。", { old: previous })}</span>
          </div>
        ) : null}
        submitLabel={t("确认导入")}
      />
    </div>
  );
}
