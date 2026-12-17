import { Select } from "./Select.tsx";
import { Empty } from "./Empty.tsx";
import { useEffect, useRef, useState } from "react";
import { useMenu } from "./use-menu.ts";
import { createPortal } from "react-dom";
import { knowledgeAuthor, knowledgeGroup, type KnowledgeCollection, type KnowledgeEntry, type KnowledgeGroup } from "../../../shared/knowledge.ts";
import type { AssistantSummary, GroupSummary } from "../../../shared/types.ts";
import { SetNavHead } from "./SettingsParts.tsx";
import { Icon } from "../icons.tsx";
import {
  closeKnowledge, createKnowledgeCollection, deleteKnowledgeEntry,
  fileUrl, jumpToItem, loadKnowledge, openFilePreview, openJob, patchKnowledgeEntry,
  photoUrl, setKnowledgeFilter, uploadKnowledge, useApp, type State,
  reindexKnowledge, openSettings, setSection, setNotice,
} from "../store.ts";
import { fmtBytes, fmtWhen } from "../util.ts";
import { FilePreviewOverlay } from "./FilePreview.tsx";
import { KnowledgeCollectionDialog } from "./KnowledgeCollectionForm.tsx";
import { t } from "../../../shared/i18n.ts";
import {
  COLLECTIONS_VIEW, STATS_VIEW, collectionDescription, collectionUnreachable, domainGroups, scopeBadge, scopeDetail, scopeOf,
} from "../knowledge-collections.ts";
import { KnowledgeStatsPanel } from "./StatsPanel.tsx";

export { collectionDeleteText } from "../knowledge-collections.ts";

const groupKinds: [KnowledgeGroup | "", string][] = [
  ["", "all"], ["image", "image"], ["document", "document"],
  ["table", "table"], ["page", "page"], ["other", "other"],
];
function knowledgeKindLabel(kind: string): string {
  switch (kind) {
    case "all": return t("全部类型");
    case "image": return t("图片");
    case "document": return t("文档");
    case "table": return t("表格");
    case "page": return t("网页");
    case "other": return t("其他");
    default: return kind;
  }
}
function categoryLabel(category: string): string {
  switch (category) {
    case "all": return t("全部资料");
    case "output": return t("助手产出");
    case "chat": return t("对话上传");
    case COLLECTIONS_VIEW: return t("所有知识库");
    case STATS_VIEW: return t("使用统计");
    default: return category;
  }
}
type KnowledgeState = State["knowledge"];

function NameInput({ initial = "", label, save, cancel }: { initial?: string; label: string; save: (name: string) => Promise<boolean>; cancel: () => void }) {
  const [name, setName] = useState(initial);
  const [saving, setSaving] = useState(false);
  return (
    <form className="knowledge-name" onSubmit={(e) => {
      e.preventDefault();
      if (!name.trim() || saving) return;
      setSaving(true);
      void save(name.trim()).then((ok) => { if (ok) cancel(); else setSaving(false); });
    }}>
      <input
        autoFocus
        aria-label={label}
        value={name}
        disabled={saving}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); cancel(); } }}
      />
    </form>
  );
}

function Categories({ collections, selected, narrow, onCreate, onEdit }: { collections: KnowledgeCollection[]; selected: string; narrow: boolean; onCreate: () => void; onEdit: (collection: KnowledgeCollection) => void }) {
  const rows = <>
      {[COLLECTIONS_VIEW, STATS_VIEW, "all", "output", "chat"].map((id) => (
        <div key={id}>
          <button className={`navrow${selected === id ? " sel" : ""}`} onClick={() => setKnowledgeFilter({ category: id })}>
            {categoryLabel(id)}
          </button>
        </div>
      ))}
      {!narrow && <div className="knowledge-label">{t("我的知识库")}</div>}
      {collections.map((collection) => (
        <div className={`knowledge-category${selected === collection.id ? " selected" : ""}`} key={collection.id}>
          <button className={`navrow${selected === collection.id ? " sel" : ""}`} onClick={() => setKnowledgeFilter({ category: collection.id })} onDoubleClick={() => onEdit(collection)}>
            <span>{collection.name}</span>
            <span className="knowledge-count">{collection.count}</span>
          </button>
        </div>
      ))}
      <div>
        <button className="navrow knowledge-new" onClick={onCreate}>＋ {t("新建")}</button>
      </div>
  </>;
  return (
    <nav className={narrow ? "knowledge-categories" : "setnav"} aria-label={t("知识库分类")}>
      {narrow ? rows : <><SetNavHead title={t("知识库")} onBack={closeKnowledge} /><div className="setnav-scroll">{rows}</div></>}
    </nav>
  );
}

/** 一张库的卡片：名称、范围徽章、说明（空的标黄提醒）、条目数、谁能查。 */
export function CollectionCard({ collection, groups, assistants, onOpen, onEdit }: { collection: KnowledgeCollection; groups: GroupSummary[]; assistants: AssistantSummary[]; onOpen: () => void; onEdit: () => void }) {
  const description = collectionDescription(collection);
  const unreachable = collectionUnreachable(collection);
  return (
    <div className="knowledge-card">
      <div
        className="knowledge-card-open"
        role="button"
        tabIndex={0}
        onClick={onOpen}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onOpen(); }
        }}
      >
        <span className="knowledge-card-top">
          <strong>{collection.name}</strong>
          <span className={`knowledge-badge ${scopeOf(collection)}`}>{scopeBadge(collection)}</span>
        </span>
        {description
          ? <span className="knowledge-card-desc">{description}</span>
          : <span className="knowledge-card-warn"><Icon name="alert" size={13} />{t("还没写说明，助手不会知道什么时候该查它")}</span>}
        <span className="knowledge-card-meta">
          <span>{t("{n} 条", { n: collection.count })}</span>
          <span className={unreachable ? "knowledge-card-dead" : undefined}>{scopeDetail(collection, groups, assistants)}</span>
        </span>
      </div>
      <button className="knowledge-card-edit" title={t("编辑这个库")} aria-label={t("编辑「{name}」", { name: collection.name })} onClick={onEdit}>
        <Icon name="edit" size={15} />
      </button>
    </div>
  );
}

/** 按领域分三组的卡片墙（项目 / 个人 / 素材）。 */
export function CollectionBoard({ knowledge, groups, assistants, onCreate, onEdit }: { knowledge: KnowledgeState; groups: GroupSummary[]; assistants: AssistantSummary[]; onCreate: () => void; onEdit: (collection: KnowledgeCollection) => void }) {
  const sections = domainGroups(knowledge.collections);
  const missing = knowledge.collections.filter((collection) => !collectionDescription(collection)).length;
  return (
    <div className="knowledge-board">
      <div className="knowledge-board-head">
        <div>
          <h2>{t("所有知识库")}</h2>
          <p>{t("库里的说明决定助手什么时候会来查。没有说明的库，助手只知道名字。")}</p>
        </div>
        <button className="hob-btn hob-btn-primary" onClick={onCreate}>＋ {t("新建知识库")}</button>
      </div>
      {missing ? <div className="knowledge-board-warn"><Icon name="alert" size={14} />{t("有 {n} 个库还没写说明，助手不会知道什么时候该查它。", { n: missing })}</div> : null}
      {knowledge.error ? <Empty large action={{ label: t("重试"), onClick: () => void loadKnowledge() }}>{t("加载失败：{error}", { error: knowledge.error })}</Empty> : null}
      {!knowledge.collections.length && !knowledge.error ? (
        <Empty large action={{ label: t("新建知识库"), onClick: onCreate }}>{t("还没有知识库。把常用的资料放进来，助手就查得到。")}</Empty>
      ) : null}
      {knowledge.collections.length ? sections.map((section) => (
        <section className={`knowledge-group${section.items.length ? "" : " empty"}`} key={section.domain}>
          <div className="knowledge-group-head">
            <span>{section.label}</span>
            <span className="knowledge-group-count">{section.items.length ? t("{n} 个", { n: section.items.length }) : t("还没有")}</span>
          </div>
          {section.items.length ? (
            <div className="knowledge-cards">
              {section.items.map((collection) => (
                <CollectionCard
                  key={collection.id}
                  collection={collection}
                  groups={groups}
                  assistants={assistants}
                  onOpen={() => setKnowledgeFilter({ category: collection.id })}
                  onEdit={() => onEdit(collection)}
                />
              ))}
            </div>
          ) : <div className="knowledge-group-empty">{t("这一组还没有库。")}</div>}
        </section>
      )) : null}
    </div>
  );
}

function Filters({ knowledge, assistants, uploading, upload }: { knowledge: KnowledgeState; assistants: AssistantSummary[]; uploading: boolean; upload: (files: File[]) => void }) {
  const [search, setSearch] = useState(knowledge.q);
  const [composing, setComposing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const collection = knowledge.collections.some((c) => c.id === knowledge.category);
  useEffect(() => {
    if (composing || search === knowledge.q) return;
    const timer = window.setTimeout(() => setKnowledgeFilter({ q: search }), 250);
    return () => window.clearTimeout(timer);
  }, [search, composing, knowledge.q]);
  return (
    <div className="knowledge-filters">
      <label className="knowledge-search">
        <Icon name="search" size={16} />
        <input
          placeholder={t("搜索知识库")}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(e) => { setSearch(e.currentTarget.value); setComposing(false); }}
        />
      </label>
      <Select aria-label={t("类型")} value={knowledge.kind} onChange={(value) => setKnowledgeFilter({ kind: value as KnowledgeGroup | "" })} options={groupKinds.map(([value, key]) => ({ value, label: knowledgeKindLabel(key) }))} />
      <Select aria-label={t("助手")} value={knowledge.assistantId} onChange={(value) => setKnowledgeFilter({ assistantId: value })} options={[{ value: "", label: t("全部助手") }, ...assistants.map((assistant) => ({ value: assistant.id, label: assistant.name }))]} />
      {collection && <>
        <input ref={input} type="file" multiple hidden onChange={(e) => { upload(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
        <button className="hob-btn hob-btn-upload" disabled={uploading} onClick={() => input.current?.click()}>
          {uploading ? t("正在上传…") : t("上传")}
        </button>
      </>}
    </div>
  );
}

export function CollectionChoices({ entry, collections }: { entry: KnowledgeEntry; collections: KnowledgeCollection[] }) {
  return <>{collections.map((collection) => (
    <label key={collection.id}>
      <input
        type="checkbox"
        checked={entry.collections.includes(collection.id)}
        onChange={(e) => {
          const ids = e.target.checked ? [...entry.collections, collection.id] : entry.collections.filter((id) => id !== collection.id);
          void patchKnowledgeEntry(entry.id, { collections: ids });
        }}
      />
      {collection.name}
    </label>
  ))}</>;
}

export function EntryMenuActions({ entry, collections, category, join, rename, remove, confirm }: { entry: KnowledgeEntry; collections: KnowledgeCollection[]; category: string; join: () => void; rename: () => void; remove: () => void; confirm: () => void }) {
  return <>
    <button onClick={join}>{t("加入知识库")}</button>
    <button onClick={rename}>{t("改名")}</button>
    <a href={fileUrl(entry.path)} download={entry.name}>{t("下载")}</a>
    {collections.some((c) => c.id === category) && <button onClick={remove}>{t("移出这个知识库")}</button>}
    <button onClick={confirm}>{t("删除")}</button>
  </>;
}

/** 助手自己写进知识库的条目标出「谁写的」；用户上传和任务产出不标。 */
export function EntryAuthor({ entry, assistants }: { entry: KnowledgeEntry; assistants: AssistantSummary[] }) {
  if (entry.origin !== "assistant") return null;
  const id = knowledgeAuthor(entry);
  if (!id) return null;
  const name = assistants.find((item) => item.id === id)?.name ?? id;
  return (
    <span className="knowledge-author" title={t("「{name}」写的 · {when} 更新", { name, when: fmtWhen(entry.updatedAt) })}>
      {t("「{name}」写的", { name })}
    </span>
  );
}

function EntryRow({ entry, collections, assistants, selected, category }: { entry: KnowledgeEntry & { snippet?: string }; collections: KnowledgeCollection[]; assistants: AssistantSummary[]; selected: boolean; category: string }) {
  const menu = useMenu();
  const [joining, setJoining] = useState(false);
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const group = knowledgeGroup(entry.kind);
  const assistant = assistants.find((item) => item.id === entry.source?.assistantId);
  const source = entry.source;
  const index = entry.index?.state === "queued" || entry.index?.state === "indexing" ? t("正在建索引…") : entry.index?.state === "failed" ? t("未能建索引：{error}", { error: entry.index.error || t("未知原因") }) : entry.index?.state === "unsupported" ? t("这类文件还不能建索引") : "";
  // 助手自己写的条目在下面的徽章里标「谁写的」，这里不再重复名字
  const owner = entry.origin === "upload" ? t("上传") : entry.origin === "assistant" ? undefined : assistant?.name;
  const meta = [owner, fmtWhen(entry.updatedAt), fmtBytes(entry.size), entry.versions?.length ? t("第 {n} 版", { n: entry.versions.length + 1 }) : "", index].filter(Boolean).join(" · ");
  return (
    <div className={`knowledge-row${selected ? " selected" : ""}`}>
      <div
        className="knowledge-open"
        role="button"
        tabIndex={0}
        onClick={() => { if (!renaming) openFilePreview(entry.path, entry.name, { knowledgeEntryId: entry.id }); }}
        onKeyDown={(e) => {
          if (!renaming && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openFilePreview(entry.path, entry.name, { knowledgeEntryId: entry.id }); }
        }}
      >
        <span className="knowledge-thumb">
          {group === "image" ? <img src={photoUrl(entry.path)} alt="" /> : <Icon name={group === "table" ? "table" : group === "page" ? "globe" : "doc"} size={24} />}
        </span>
        <div className="knowledge-info">
          {renaming ? (
            <NameInput initial={entry.name} label={t("文件名称")} save={(name) => patchKnowledgeEntry(entry.id, { name })} cancel={() => setRenaming(false)} />
          ) : <strong>{entry.name}</strong>}
          {entry.snippet || entry.description ? <span className="knowledge-description">{entry.snippet || entry.description}</span> : null}
          <span className="knowledge-meta">
            <EntryAuthor entry={entry} assistants={assistants} />
            <span className="knowledge-meta-text">{meta}</span>
            <span className="knowledge-tags">
              {entry.collections.map((id) => {
                const collection = collections.find((item) => item.id === id);
                return collection ? <span key={id}>{collection.name}</span> : null;
              })}
            </span>
          </span>
        </div>
      </div>
      {source && (source.itemId || source.jobId) ? (
        <button className="knowledge-source" onClick={() => {
          if (source.itemId) void jumpToItem(source.assistantId, source.itemId);
          else if (source.jobId) { closeKnowledge(); openJob(source.jobId); }
        }}> {t("出处")}</button>
      ) : null}
      <div className="knowledge-actions">
        <button className="knowledge-dots" aria-label={`${entry.name}${t("的操作")}`} onClick={(e) => { menu.toggle(entry.id, e.currentTarget); setJoining(false); }}>
          <Icon name="more" size={18} />
        </button>
      </div>
      {menu.menu && createPortal(
        <div className="amenu knowledge-popup" ref={menu.box}>
          {joining ? <>
            <div className="knowledge-menu-title">{t("加入知识库")}</div>
            <CollectionChoices entry={entry} collections={collections} />
            {creating ? (
              <NameInput label={t("新知识库名称")} save={async (name) => {
                const created = await createKnowledgeCollection({ name }, false);
                return "collection" in created && await patchKnowledgeEntry(entry.id, { collections: [...entry.collections, created.collection.id] });
              }} cancel={() => setCreating(false)} />
            ) : <button onClick={() => setCreating(true)}>＋ {t("新建知识库")}</button>}
          </> : (
            <EntryMenuActions
              entry={entry}
              collections={collections}
              category={category}
              join={() => setJoining(true)}
              rename={() => { menu.close(); setRenaming(true); }}
              remove={() => { menu.close(); void patchKnowledgeEntry(entry.id, { collections: entry.collections.filter((id) => id !== category) }); }}
              confirm={() => {
                menu.close();
                if (window.confirm(t("删除「{name}」？会从所有知识库里移除，不能恢复。", { name: entry.name }))) void deleteKnowledgeEntry(entry.id);
              }}
            />
          )}
        </div>, document.body,
      )}
    </div>
  );
}

function EntryList({ knowledge, assistants, previewPath, upload }: { knowledge: KnowledgeState; assistants: AssistantSummary[]; previewPath?: string; upload: (files: File[]) => void }) {
  const collection = knowledge.collections.some((c) => c.id === knowledge.category);
  const empty = knowledge.category === "output" && !knowledge.q
    ? t("还没有助手产出。助手交给你的文件、图片和页面会自动收在这里。")
    : knowledge.category === "chat" && !knowledge.q ? t("还没有对话上传的文件。")
      : knowledge.q ? t("没有找到匹配的资料。") : t("这里还没有资料。");
  return (
    <div
      className="knowledge-list"
      onDragOver={(e) => { if (collection) e.preventDefault(); }}
      onDrop={(e) => { if (collection) { e.preventDefault(); upload(Array.from(e.dataTransfer.files)); } }}
      onScroll={(e) => {
        const el = e.currentTarget;
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) void loadKnowledge(true);
      }}
    >
      {knowledge.error ? (
        <Empty large action={{ label: t("重试"), onClick: () => void loadKnowledge() }}>{t("加载失败：{error}", { error: knowledge.error })}</Empty>
      ) : !knowledge.entries.length && !knowledge.loading ? <Empty large>{empty}</Empty> : null}
      {knowledge.entries.map((entry) => (
        <EntryRow key={entry.id} entry={entry} collections={knowledge.collections} assistants={assistants} selected={entry.path === previewPath} category={knowledge.category} />
      ))}
      {knowledge.loading ? <Empty large>{t("正在加载…")}</Empty> : null}
      {knowledge.hasMore && !knowledge.loading ? <button className="knowledge-more" onClick={() => void loadKnowledge(true)}>{t("加载更多")}</button> : null}
    </div>
  );
}

export function IndexRetry({ id, busy, setBusy }: { id: string; busy: boolean; setBusy: (busy: boolean) => void }) {
  return <button disabled={busy} onClick={() => { setBusy(true); void reindexKnowledge(id).then(() => loadKnowledge(false, true)).catch((e: unknown) => setNotice(t("重试失败：{error}", { error: e instanceof Error ? e.message : String(e) }))).finally(() => setBusy(false)); }}>{t("重试")}</button>;
}

/** 进到某个库里时，顶上那两行：谁能查（可点开编辑）+ 索引状态。 */
export function CollectionStatus({ collection, groups, assistants, embedding, onEdit }: { collection: KnowledgeCollection; groups: GroupSummary[]; assistants: AssistantSummary[]; embedding: boolean; onEdit?: () => void }) {
  const [busy, setBusy] = useState(false);
  const unreachable = collectionUnreachable(collection);
  return <div className="knowledge-status">
    <div className="knowledge-status-scope">
      <span className={`knowledge-badge ${scopeOf(collection)}`}>{scopeBadge(collection)}</span>
      <span className={unreachable ? "knowledge-card-dead" : undefined}>{scopeDetail(collection, groups, assistants)}</span>
      {onEdit ? <button onClick={onEdit}>{t("修改")}</button> : null}
    </div>
    <div>{t("已建索引 {indexed}/{total}", { indexed: collection.indexed ?? 0, total: collection.count - (collection.unsupported ?? 0) })}{(collection.failed ?? 0) > 0 ? <> · {t("{n} 个失败", { n: collection.failed ?? 0 })} · <IndexRetry id={collection.id} busy={busy} setBusy={setBusy} /></> : null}{!embedding ? <> · {t("仅按关键词搜索")} · <button onClick={() => { openSettings(); setSection("knowledge"); }}>{t("前往设置向量模型")}</button></> : null}</div>
  </div>;
}

export function Knowledge({ narrow, leaving }: { narrow: boolean; leaving: boolean }) {
  const s = useApp();
  const knowledge = s.knowledge;
  const top = s.panelStack.at(-1);
  const preview = top?.kind === "file" ? top : null;
  const [uploading, setUploading] = useState(false);
  const [editing, setEditing] = useState<KnowledgeCollection | "new" | null>(null);
  const upload = (files: File[]) => {
    if (!files.length || uploading) return;
    setUploading(true);
    void uploadKnowledge(knowledge.category, files).finally(() => setUploading(false));
  };
  useEffect(() => {
    if (s.page !== "knowledge" || preview) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.matches("input, textarea, select, [contenteditable=true]") || target?.closest("[role=dialog], .amenu")) return;
      closeKnowledge();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [s.page, preview]);
  const board = knowledge.category === COLLECTIONS_VIEW;
  const stats = knowledge.category === STATS_VIEW;
  const selected = knowledge.collections.find((c) => c.id === knowledge.category);
  return (
    <main className={`setpage knowledge${narrow ? " narrow" : ""}${preview && !narrow ? " has-preview" : ""}${preview?.full && !narrow ? " preview-full" : ""}${leaving ? " leaving" : ""}`}>
      {narrow ? (
        <div className="sethead">
          <button className="hob-icon-btn" title={t("返回")} onClick={closeKnowledge}><Icon name="left" size={17} /></button>
          <span className="t">{t("知识库")}</span>
        </div>
      ) : null}
      <Categories
        collections={knowledge.collections}
        selected={knowledge.category}
        narrow={narrow}
        onCreate={() => setEditing("new")}
        onEdit={(collection) => setEditing(collection)}
      />
      <section className="knowledge-main">
        {stats ? (
          <KnowledgeStatsPanel />
        ) : board ? (
          <CollectionBoard
            knowledge={knowledge}
            groups={s.groups}
            assistants={s.assistants}
            onCreate={() => setEditing("new")}
            onEdit={(collection) => setEditing(collection)}
          />
        ) : (
          <>
            <Filters knowledge={knowledge} assistants={s.assistants} uploading={uploading} upload={upload} />
            {selected ? <CollectionStatus collection={selected} groups={s.groups} assistants={s.assistants} embedding={s.settings.settings.knowledge?.embedding.source === "openai"} onEdit={() => setEditing(selected)} /> : null}
            <EntryList knowledge={knowledge} assistants={s.assistants} previewPath={preview?.path} upload={upload} />
          </>
        )}
      </section>
      {!narrow && preview ? <aside className="knowledge-preview"><FilePreviewOverlay embedded /></aside> : null}
      {editing ? (
        <KnowledgeCollectionDialog
          collection={editing === "new" ? undefined : editing}
          groups={s.groups}
          assistants={s.assistants}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </main>
  );
}
