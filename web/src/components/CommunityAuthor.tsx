// 作者管理（设计 §5.5）：我发布的包、各版本状态、编辑元数据、单版本下架、发新版本。
// 作者身份以本地发布账本（system/community-published.json）为准，不按 author.name 匹配。
import { useCallback, useEffect, useMemo, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import {
  COMMUNITY_CATEGORIES,
  COMMUNITY_DEFAULT_CATEGORY,
  COMMUNITY_LICENSES,
  type CommunityErrorAction,
  type CommunityMineItem,
  type CommunityMinePatch,
  type CommunityMineSource,
  type CommunitySettingsView,
} from "../../../shared/community.ts";
import { community } from "../api.ts";
import { Icon } from "../icons.tsx";
import { fmtBytes, fmtWhen } from "../util.ts";
import { DialogShell } from "./DialogShell.tsx";
import { HobpackIcon } from "./HobpackIcon.tsx";
import { Select } from "./Select.tsx";
import { CommunityErrorBlock } from "./CommunityErrorBlock.tsx";
import { communityInstalls, communityKindLabel, communityNewVersionTarget, communityStatusLabel } from "./community-meta.ts";
import "./hobpack.css";
import "./community.css";

const MAX_NAME = 40;
const MAX_SUMMARY = 500;
const MAX_TAGS = 6;
const MAX_TAG_CHARS = 16;

interface EditForm {
  name: string;
  summary: string;
  category: string;
  license: string;
  author: string;
  sourceUrl: string;
  tags: string[];
}

function formOf(item: CommunityMineItem): EditForm {
  return {
    name: item.name,
    summary: item.summary,
    category: item.category || COMMUNITY_DEFAULT_CATEGORY,
    license: item.license || "MIT",
    author: item.author,
    sourceUrl: item.sourceUrl ?? "",
    tags: [...item.tags],
  };
}

function sourceLabel(source: CommunityMineSource | undefined): string {
  if (!source) return t("不是从本地助手/群导出的（直接上传的包）");
  if (source.state === "ok") return t("来源：{kind}「{name}」还在", { kind: source.kind === "group" ? t("群") : t("助手"), name: source.name });
  if (source.state === "renamed") return t("来源：{kind}「{name}」本地已改名为「{current}」", { kind: source.kind === "group" ? t("群") : t("助手"), name: source.name, current: source.currentName ?? source.name });
  return t("来源：{kind}「{name}」本地已找不到（可能已归档或删除）", { kind: source.kind === "group" ? t("群") : t("助手"), name: source.name });
}

export function CommunityAuthor({ onBack, onOpenDetail, onShare, onOpenInstalled }: {
  onBack: () => void;
  onOpenDetail: (id: string) => void;
  /** 打开投稿页（带目标就是发新版本，null 是从选对象开始）。 */
  onShare: (target: { kind: "assistant" | "group"; id: string; communityId?: string } | null) => void;
  onOpenInstalled: () => void;
}) {
  const [items, setItems] = useState<CommunityMineItem[] | null>(null);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const [settings, setSettings] = useState<CommunitySettingsView | null>(null);
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<{ id: string; form: EditForm } | null>(null);
  const [editError, setEditError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  const [withdrawTarget, setWithdrawTarget] = useState<{ id: string; name: string; version: string } | null>(null);
  const [withdrawError, setWithdrawError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const result = await community.mine();
      setItems(result.items);
      setStale(result.stale);
      setError(null);
    } catch (failure) {
      setError(failure);
    }
  }, []);

  useEffect(() => { void load(); }, [load, attempt]);

  useEffect(() => {
    void community.settings().then(setSettings).catch(() => {});
  }, []);

  const act = (kind: CommunityErrorAction) => {
    if (kind === "retry") setAttempt((n) => n + 1);
    else if (kind === "refresh-index") void refreshIndex();
    else if (kind === "fill-token" || kind === "edit-version" || kind === "pick-other-id" || kind === "start-over") onShare(null);
    else if (kind === "open-installed") onOpenInstalled();
    else if (kind === "upgrade-hob") setNotice(t("在「设置 → 关于」里检查更新并升级 Hob。"));
    else if (kind === "restore-target") setNotice(t("归档的助手/群可以先恢复回来，再重新发布。"));
    else if (kind === "contact-author") setNotice(t("来源链接显示在包详情页里。"));
  };

  const refreshIndex = async () => {
    try {
      await community.refresh();
      setAttempt((n) => n + 1);
    } catch (failure) {
      setError(failure);
    }
  };

  const startEdit = (item: CommunityMineItem) => {
    setEditing({ id: item.id, form: formOf(item) });
    setEditError(null);
    setTagDraft("");
    setNotice("");
  };

  const patchForm = (patch: Partial<EditForm>) => {
    setEditing((current) => (current ? { ...current, form: { ...current.form, ...patch } } : current));
  };

  const addTag = () => {
    if (!editing) return;
    const value = tagDraft.trim().replace(/[,，]/g, "");
    setTagDraft("");
    if (!value || editing.form.tags.length >= MAX_TAGS) return;
    if ([...value].length > MAX_TAG_CHARS) return;
    if (editing.form.tags.some((tag) => tag.toLowerCase() === value.toLowerCase())) return;
    patchForm({ tags: [...editing.form.tags, value] });
  };

  const saveEdit = async () => {
    if (!editing) return;
    setSaving(true);
    setEditError(null);
    try {
      const form = editing.form;
      const patch: CommunityMinePatch = {
        name: form.name.trim(),
        summary: form.summary.trim(),
        category: form.category,
        license: form.license,
        tags: form.tags,
        author: form.author.trim(),
        sourceUrl: form.sourceUrl.trim(),
      };
      await community.editMine(editing.id, patch);
      setEditing(null);
      setNotice(t("索引已更新，市场 1 分钟内刷新。"));
      await load();
    } catch (failure) {
      setEditError(failure);
    } finally {
      setSaving(false);
    }
  };

  const confirmWithdraw = async () => {
    if (!withdrawTarget) return;
    setBusy(true);
    setWithdrawError(null);
    try {
      await community.withdrawVersion(withdrawTarget.id, withdrawTarget.version);
      setNotice(t("v{version} 已下架；市场里会灰显「已下架」，别人不能再安装这一版。", { version: withdrawTarget.version }));
      setWithdrawTarget(null);
      await load();
    } catch (failure) {
      setWithdrawError(failure);
    } finally {
      setBusy(false);
    }
  };

  const categoryOptions = useMemo(() => {
    const list = settings?.categories ?? COMMUNITY_CATEGORIES;
    return list.map((value) => ({ value, label: value }));
  }, [settings]);
  const licenseOptions = useMemo(() => {
    const list = settings?.licenses ?? COMMUNITY_LICENSES;
    return list.map((value) => ({ value, label: value }));
  }, [settings]);

  return (
    <div className="hobpack-page community-author">
      <button type="button" className="plugin-back-link" onClick={onBack}><Icon name="left" size={15} />{t("返回社区")}</button>
      <div className="plugin-title">{t("我发布的")}</div>
      <div className="plugin-sub">{t("这里只列本机发布过的包；作者身份以本机发布账本为准，不看作者显示名。")}</div>

      {notice ? (
        <div className="community-inline-note" role="status">
          <Icon name="info" size={14} />
          <span>{notice}</span>
        </div>
      ) : null}

      {stale ? (
        <div className="badline" role="alert">
          {t("这次没拉到社区索引，下面显示的是本地发布记录（状态和安装量可能不是最新的）。")}
        </div>
      ) : null}
      <CommunityErrorBlock error={error} onAction={act} />

      {items === null && !error ? (
        <div className="hobpack-skeleton" aria-busy="true">
          <span className="hobpack-skel-line w60" />
          <span className="hobpack-skel-line w90" />
          <span className="hobpack-skel-line w75" />
        </div>
      ) : null}

      {items !== null && items.length === 0 ? (
        <div className="community-empty">
          <div className="community-empty-title">{t("还没有发布过任何包")}</div>
          <div className="community-empty-desc">{t("从「投稿」发布第一个包之后，就能在这里改简介、发新版本、单版本下架。")}</div>
          <div className="community-empty-actions">
            <button type="button" className="hob-btn hob-btn-primary" onClick={() => onShare(null)}>{t("去投稿")}</button>
            <button type="button" className="hob-btn" onClick={onBack}>{t("返回社区")}</button>
          </div>
        </div>
      ) : null}

      {items?.map((item) => {
        const installs = communityInstalls(item.installs);
        const editingThis = editing?.id === item.id;
        return (
          <section className="community-author-item" key={item.id}>
            <div className="community-author-head">
              <HobpackIcon kind={item.kind} size={40} />
              <div className="community-author-main">
                <div className="community-author-name">
                  {item.name}
                  <span className="hobpack-kind community-row-kind">{communityKindLabel(item.kind)}</span>
                  <code className="community-author-id">{item.id}</code>
                </div>
                <div className="community-author-meta">
                  {[
                    item.latest ? `v${item.latest}` : "",
                    t("{n} 个版本", { n: item.versions.length }),
                    installs ? t("{n} 次安装", { n: installs }) : "",
                    [item.category, item.license].filter(Boolean).join(" · "),
                  ].filter(Boolean).join(" · ")}
                </div>
                <div className="community-author-source">{sourceLabel(item.source)}</div>
              </div>
              <div className="community-author-actions">
                <button type="button" className="hob-btn small" onClick={() => onOpenDetail(item.id)}>{t("看详情")}</button>
                <button type="button" className="hob-btn small" disabled={!item.source || item.source.state === "missing"} title={!item.source || item.source.state === "missing" ? t("来源助手/群已找不到，无法从它发新版本") : undefined} onClick={() => { if (item.source && item.source.state !== "missing") onShare(communityNewVersionTarget(item)); }}>{t("发新版本")}</button>
                <button type="button" className="hob-btn small" onClick={() => (editingThis ? setEditing(null) : startEdit(item))}>
                  <Icon name="edit" size={13} />{editingThis ? t("收起编辑") : t("编辑元数据")}
                </button>
              </div>
            </div>

            {item.summary ? <div className="community-author-summary">{item.summary}</div> : null}
            {item.tags.length ? <div className="community-author-tags">{item.tags.map((tag) => <span className="community-tag" key={tag}>{tag}</span>)}</div> : null}
            {item.drift?.length ? (
              <div className="badline" role="alert">
                <span>{t("索引和本地发布账本对不上：")}</span>
                {item.drift.map((line) => <span className="community-author-drift" key={line}>{line}</span>)}
              </div>
            ) : null}

            <div className="community-author-versions">
              {item.versions.map((version) => (
                <div className={`community-author-version${version.status === "published" ? "" : " withdrawn"}`} key={version.version}>
                  <span className="community-author-version-no">v{version.version}</span>
                  <span className={`community-author-status ${version.status}`}>{communityStatusLabel(version.status)}</span>
                  <span className="community-author-version-meta">
                    {[fmtBytes(version.size), version.publishedAt ? fmtWhen(version.publishedAt) : "", version.republishable ? t("本地仍留着包字节") : ""].filter(Boolean).join(" · ")}
                  </span>
                  <span className="community-author-version-links">
                    {version.releaseUrl ? (
                      <a className="plugin-source-link" href={version.releaseUrl} target="_blank" rel="noreferrer">{t("Release")}<Icon name="out" size={11} /></a>
                    ) : null}
                    {version.status === "published" ? (
                      <button
                        type="button"
                        className="hob-btn small"
                        onClick={() => { setWithdrawError(null); setWithdrawTarget({ id: item.id, name: item.name, version: version.version }); }}
                      >
                        {t("下架这一版")}
                      </button>
                    ) : null}
                  </span>
                </div>
              ))}
            </div>

            {editingThis && editing ? (
              <div className="community-author-edit">
                <div className="hobpack-note">{t("这里只改所有版本共有的字段；版本号和更新日志按版本各自保留。要换内容请发新版本（版本号要改大，同版本不能换内容）。")}</div>
                <div className="community-form">
                  <label className="community-field">
                    <span className="community-label">{t("名称")}<span className="community-count">{editing.form.name.length}/{MAX_NAME}</span></span>
                    <input className="field" value={editing.form.name} maxLength={MAX_NAME} onChange={(event) => patchForm({ name: event.target.value })} />
                  </label>
                  <label className="community-field">
                    <span className="community-label">{t("简介")}<span className="community-count">{editing.form.summary.length}/{MAX_SUMMARY}</span></span>
                    <textarea className="field community-textarea" value={editing.form.summary} maxLength={MAX_SUMMARY} onChange={(event) => patchForm({ summary: event.target.value })} />
                  </label>
                  <div className="community-field-row">
                    <label className="community-field">
                      <span className="community-label">{t("分类")}</span>
                      <Select className="field" aria-label={t("分类")} value={editing.form.category} onChange={(value) => patchForm({ category: value })} options={categoryOptions} />
                    </label>
                    <label className="community-field">
                      <span className="community-label">{t("许可证")}</span>
                      <Select className="field" aria-label={t("许可证")} value={editing.form.license} onChange={(value) => patchForm({ license: value })} options={licenseOptions} />
                    </label>
                  </div>
                  <label className="community-field">
                    <span className="community-label">{t("标签")}<span className="community-count">{t("最多 {n} 个", { n: MAX_TAGS })}</span></span>
                    <div className="share-tags">
                      {editing.form.tags.map((tag) => (
                        <span className="share-tag" key={tag}>
                          {tag}
                          <button type="button" aria-label={t("去掉「{tag}」", { tag })} onClick={() => patchForm({ tags: editing.form.tags.filter((value) => value !== tag) })}>
                            <Icon name="close" size={11} />
                          </button>
                        </span>
                      ))}
                      {editing.form.tags.length < MAX_TAGS ? (
                        <input
                          className="share-tag-input"
                          value={tagDraft}
                          placeholder={editing.form.tags.length ? "" : t("输入后回车添加")}
                          onChange={(event) => setTagDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") { event.preventDefault(); addTag(); }
                            if (event.key === "Backspace" && !tagDraft && editing.form.tags.length) patchForm({ tags: editing.form.tags.slice(0, -1) });
                          }}
                          onBlur={addTag}
                        />
                      ) : null}
                    </div>
                  </label>
                  <div className="community-field-row">
                    <label className="community-field">
                      <span className="community-label">{t("作者显示名")}</span>
                      <input className="field" value={editing.form.author} maxLength={80} onChange={(event) => patchForm({ author: event.target.value })} />
                    </label>
                    <label className="community-field">
                      <span className="community-label">{t("来源链接")}<span className="community-count">{t("可选，必须是 https；清空就是去掉")}</span></span>
                      <input className="field" value={editing.form.sourceUrl} onChange={(event) => patchForm({ sourceUrl: event.target.value })} placeholder="https://" />
                    </label>
                  </div>
                </div>
                <CommunityErrorBlock error={editError} onAction={act} />
                <div className="hobpack-submit">
                  <button type="button" className="hob-btn" disabled={saving} onClick={() => setEditing(null)}>{t("取消")}</button>
                  <button type="button" className="hob-btn hob-btn-primary" disabled={saving || !editing.form.name.trim()} onClick={() => void saveEdit()}>
                    {saving ? <Icon name="spin" size={14} className="spin" /> : null}{t("保存并更新索引")}
                  </button>
                </div>
              </div>
            ) : null}
          </section>
        );
      })}

      {withdrawTarget ? (
        <DialogShell
          label={t("下架 v{version}", { version: withdrawTarget.version })}
          title={t("下架「{name}」的 v{version}？", { name: withdrawTarget.name, version: withdrawTarget.version })}
          dismissible={!busy}
          onClose={() => { if (!busy) { setWithdrawTarget(null); setWithdrawError(null); } }}
          onSubmit={(event) => { event.preventDefault(); void confirmWithdraw(); }}
          actions={
            <>
              <button type="button" className="hob-btn" disabled={busy} onClick={() => { setWithdrawTarget(null); setWithdrawError(null); }}>{t("取消")}</button>
              <button type="submit" className="hob-btn danger-solid" disabled={busy}>
                {busy ? <Icon name="spin" size={14} className="spin" /> : null}{t("下架这一版")}
              </button>
            </>
          }
        >
          <div className="community-uninstall-text">
            {t("下架后市场里这一版会灰显「已下架」，别人不能再安装；同一个版本号也不能再发布。其它版本不受影响。")}
          </div>
          <CommunityErrorBlock error={withdrawError} onAction={act} />
        </DialogShell>
      ) : null}

      <div className="plugin-note">{t("改了元数据或下架之后，市场索引最多 1 分钟内刷新。")}</div>
      {settings ? <div className="plugin-note">{t("投稿仓库：{repo} · 分支 {branch}", { repo: settings.repo, branch: settings.branch })}</div> : null}
    </div>
  );
}
