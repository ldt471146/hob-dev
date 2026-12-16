// 助手总览：一屏看全所有助手（分类、职责、模型、技能、知识库、最近活跃、状态）。
// 名字就地改；勾选多个后底部浮出批量条，能改模型、技能、知识库、分类，也能归档。
// 入口在左栏顶部（侧栏「全部助手」），地址是 #/assistants。
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t } from "../../../shared/i18n.ts";
import { assistantNameError } from "../../../shared/assistant-create.ts";
import type { Assistant, AssistantSummary, ModelsView } from "../../../shared/types.ts";
import type { ArchiveEntry, ArchiveList } from "../../../shared/archive.ts";
import type { KnowledgeCollection } from "../../../shared/knowledge.ts";
import {
  archiveAssistant, changeAssistantSkill, closeAssistants, deleteArchive, loadArchive, loadAssistantSkills, loadKnowledge, loadModels,
  moveToCategory, openAssistant, openAssistantEdit, patchAssistant, restoreArchive, setAssistantCreateOpen, shallow, subscribeEvents, useAppSelect, type State,
} from "../store.ts";
import { candidateCollections } from "../knowledge-collections.ts";
import { fitThinking, modelName, rosterOptions } from "../model-list.ts";
import { assistantStatus } from "../sidebar-data.ts";
import { AssistantAvatar } from "../sprites.tsx";
import { Icon } from "../icons.tsx";
import { Select } from "./Select.tsx";
import { DialogShell } from "./DialogShell.tsx";
import { NewCategoryDialog } from "./Categories.tsx";
import { useMenu } from "./use-menu.ts";
import {
  filterOverviewRows, overviewActiveText, overviewKnowledgeState, overviewKnowledgeToggle, overviewModel,
  overviewSkillChoices, overviewStats, sortOverviewRows, type OverviewRow, type OverviewSort,
} from "../assistant-overview.ts";

const pickOverview = (s: State) => ({
  assistants: s.assistants,
  categories: s.categories,
  groups: s.groups,
  jobs: s.jobs,
  approvals: s.approvals,
  delegations: s.delegations,
  assistantSkills: s.assistantSkills,
  collections: s.knowledge.collections,
  collectionsLoaded: s.knowledge.collectionsLoaded,
  settings: s.settings,
  tick: s.tick,
});

type BatchPane = "model" | "skills" | "knowledge" | "category" | null;

function sortLabel(sort: OverviewSort): string {
  return sort === "name" ? t("按名字") : sort === "category" ? t("按分类") : t("最近活跃");
}

function paneLabel(pane: Exclude<BatchPane, null>): string {
  return pane === "model" ? t("改模型") : pane === "skills" ? t("改技能") : pane === "knowledge" ? t("改知识库") : t("改分类");
}

/** 知识库那一列：全部可查写「全部 N」，关掉几个写「可查 k / N」。 */
function knowledgeText(a: AssistantSummary, collections: KnowledgeCollection[], groups: State["groups"]): string {
  if (!collections.length) return "";
  const reachable = candidateCollections(collections, groups, a.id);
  const exclude = a.knowledgeExclude ?? [];
  const on = reachable.filter((collection) => !exclude.includes(collection.id)).length;
  return on === reachable.length ? t("全部 {n}", { n: reachable.length }) : t("{on} / {all}", { on, all: reachable.length });
}

export function AssistantOverview({ narrow }: { narrow: boolean }) {
  const s = useAppSelect(pickOverview, shallow);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string | null>(null);
  const [sort, setSort] = useState<OverviewSort>("recent");
  const [hidden, setHidden] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [renaming, setRenaming] = useState<string | null>(null);
  const [pane, setPane] = useState<BatchPane>(null);
  const [archiving, setArchiving] = useState(false);
  const [newCategory, setNewCategory] = useState(false);
  const [modelsView, setModelsView] = useState<ModelsView | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [archive, setArchive] = useState<ArchiveList | null>(null);
  const archiveRef = useRef<ArchiveList | null>(null);
  const [archiveBusy, setArchiveBusy] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ kind: "assistants" | "groups"; entry: ArchiveEntry } | null>(null);
  const menu = useMenu();

  // 技能数、知识库数量都要先读一遍；技能接口按助手取，这里一次把全部助手的都排进队列（每个只读一个目录）
  useEffect(() => {
    for (const a of s.assistants) {
      const state = s.assistantSkills[a.id];
      if (!state?.loaded && !state?.loading) void loadAssistantSkills(a.id);
    }
  }, [s.assistants, s.assistantSkills]);
  useEffect(() => {
    if (!s.collectionsLoaded) void loadKnowledge();
  }, [s.collectionsLoaded]);
  useEffect(() => {
    void loadModels().then(setModelsView);
    void loadArchive().then(setArchive);
  }, []);
  useEffect(() => { archiveRef.current = archive; }, [archive]);
  // 归档、恢复（可能来自另一个窗口）都靠事件刷新回收站列表；短时间内多个事件合并成一次拉取
  useEffect(() => {
    let timer: number | undefined;
    const refresh = () => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => { void loadArchive().then(setArchive); }, 200);
    };
    const stop = subscribeEvents((ev) => {
      if (ev.type === "assistant_removed" || ev.type === "group_removed") { refresh(); return; }
      if (ev.type === "assistant" && archiveRef.current?.assistants.some((item) => item.id === ev.assistant.id)) { refresh(); return; }
      if (ev.type === "group" && archiveRef.current?.groups.some((item) => item.id === ev.group.id)) refresh();
    });
    return () => { stop(); if (timer !== undefined) window.clearTimeout(timer); };
  }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 3200);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const skillsOf = (id: string) => s.assistantSkills[id]?.skills ?? [];
  const skillTextsOf = (id: string) => skillsOf(id).flatMap((skill) => [skill.title, skill.description]);
  const assistantById = useMemo(() => new Map(s.assistants.map((a) => [a.id, a])), [s.assistants]);
  const categoryOrder = useMemo(() => s.categories.assistants.map((item) => item.id), [s.categories.assistants]);
  const rows = useMemo(
    () => sortOverviewRows(filterOverviewRows(s.assistants, s.categories, { query, category, hidden }, skillTextsOf), sort, categoryOrder),
    [s.assistants, s.categories, s.assistantSkills, query, category, hidden, sort, categoryOrder],
  );
  const stats = useMemo(
    () => overviewStats(s.assistants, s.categories, Object.values(s.jobs), Object.values(s.approvals), Object.values(s.delegations)),
    [s.assistants, s.categories, s.jobs, s.approvals, s.delegations],
  );
  const selectedAssistants = [...selected].map((id) => assistantById.get(id)).filter((a): a is AssistantSummary => Boolean(a));
  const allChecked = rows.length > 0 && rows.every((row) => selected.has(row.a.id));
  const globalConversation = s.settings.settings.models.conversation.ref;
  const nameOf = (ref: string) => modelName(ref, modelsView?.models);

  // 筛选变了，选中的行可能已经看不见了：只留看得见的，免得批量改到屏幕外的助手
  useEffect(() => {
    const visible = new Set(rows.map((row) => row.a.id));
    setSelected((prev) => {
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [rows]);
  useEffect(() => {
    if (!selected.size) setPane(null);
  }, [selected.size]);

  const toggleSelected = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const toggleAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allChecked) for (const row of rows) next.delete(row.a.id);
      else for (const row of rows) next.add(row.a.id);
      return next;
    });
  };

  const batchModel = async (ref: string | null) => {
    const targets = selectedAssistants;
    setPane(null);
    for (const a of targets) {
      const models = { ...(a.models ?? {}) };
      if (ref) {
        const info = modelsView?.models.find((model) => model.ref === ref);
        const entry = s.settings.settings.models.roster.find((item) => item.ref === ref);
        models.conversation = { ref, thinking: fitThinking(info, entry?.thinking ?? s.settings.settings.models.conversation.thinking) };
      } else {
        delete models.conversation;
      }
      await patchAssistant(a.id, { models: models as Assistant["models"] });
    }
    setNotice(ref ? t("已把 {n} 位助手的对话模型改成「{name}」", { n: targets.length, name: nameOf(ref) }) : t("已让 {n} 位助手跟随全局模型", { n: targets.length }));
  };

  const batchSkill = async (name: string, enable: boolean) => {
    const targets = selectedAssistants.filter((a) => skillsOf(a.id).some((skill) => skill.name === name));
    setPane(null);
    for (const a of targets) await changeAssistantSkill(a.id, name, enable ? "enable" : "disable");
    setNotice(enable ? t("已给 {n} 位助手启用「{name}」", { n: targets.length, name }) : t("已给 {n} 位助手停用「{name}」", { n: targets.length, name }));
  };

  const batchKnowledge = async (collection: KnowledgeCollection) => {
    const targets = selectedAssistants;
    const turnOff = overviewKnowledgeState(targets, collection.id) === "all";
    const next = overviewKnowledgeToggle(targets, collection.id);
    for (const a of targets) await patchAssistant(a.id, { knowledgeExclude: next.get(a.id) ?? [] });
    setNotice(turnOff ? t("已让 {n} 位助手查不到「{name}」", { n: targets.length, name: collection.name }) : t("已让 {n} 位助手能查「{name}」", { n: targets.length, name: collection.name }));
  };

  const batchCategory = async (id: string | null) => {
    const targets = selectedAssistants;
    setPane(null);
    for (const a of targets) await moveToCategory("assistant", a.id, id);
    const name = id ? s.categories.assistants.find((item) => item.id === id)?.name : null;
    setNotice(name ? t("已把 {n} 位助手放进「{name}」", { n: targets.length, name }) : t("已把 {n} 位助手移出分类", { n: targets.length }));
  };

  const batchArchive = async () => {
    const targets = selectedAssistants.filter((a) => !a.primary);
    setArchiving(false);
    for (const a of targets) await archiveAssistant(a.id);
    setSelected(new Set());
    setNotice(t("已归档 {n} 位助手", { n: targets.length }));
  };

  const allCategories = s.categories.assistants;
  const uncategorized = s.assistants.filter((a) => !a.hidden && !a.category).length;
  const rowCount = rows.length;
  // 批量改知识库只列选中的助手能查到的库（群库、白名单库不是人人都能查）
  const knowledgeCandidates = useMemo(() => {
    const map = new Map<string, KnowledgeCollection>();
    for (const a of selectedAssistants) for (const collection of candidateCollections(s.collections, s.groups, a.id)) map.set(collection.id, collection);
    return [...map.values()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAssistants.map((a) => a.id).join(","), s.collections, s.groups]);
  const search = (
    <label className="ov-search">
      <Icon name="search" size={15} />
      <input
        type="search"
        value={query}
        placeholder={t("搜名字、职责、技能")}
        aria-label={t("搜名字、职责、技能")}
        onChange={(event) => setQuery(event.target.value)}
      />
    </label>
  );

  return (
    <main className={`ov${narrow ? " narrow" : ""}`} aria-label={t("助手总览")}>
      {narrow ? (
        <div className="sethead">
          <button type="button" className="hob-icon-btn" title={t("返回")} aria-label={t("返回")} onClick={closeAssistants}>
            <Icon name="left" size={17} />
          </button>
          <span className="t">{t("助手总览")}</span>
          <span className="ov-grow" />
          <button type="button" className="hob-icon-btn" title={t("新建助手")} aria-label={t("新建助手")} onClick={() => setAssistantCreateOpen(true)}>
            <Icon name="plus" size={17} />
          </button>
        </div>
      ) : (
        <header className="ov-head">
          <div className="ov-title">
            <h1>{t("助手总览")}</h1>
            <p>{t("{total} 位助手 · {running} 位执行中 · {categories} 个分类 · 一屏看完，勾选可批量改", { total: stats.total, running: stats.running, categories: stats.categories })}</p>
          </div>
          <div className="ov-tools">
            {search}
            <button type="button" className="hob-btn hob-btn-primary" onClick={() => setAssistantCreateOpen(true)}>
              <Icon name="plus" size={15} /> {t("新建助手")}
            </button>
          </div>
        </header>
      )}

      {narrow ? <div className="ov-msearch">{search}</div> : null}

      <div className="ov-filters">
        <button type="button" className={`fchip${category === null && !hidden ? " on" : ""}`} onClick={() => { setCategory(null); setHidden(false); }}>
          {t("全部")} <b>{stats.total}</b>
        </button>
        {allCategories.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`fchip${category === item.id && !hidden ? " on" : ""}`}
            onClick={() => { setCategory(item.id); setHidden(false); }}
          >
            {item.name} <b>{s.assistants.filter((a) => !a.hidden && a.category === item.id).length}</b>
          </button>
        ))}
        {uncategorized ? (
          <button type="button" className={`fchip${category === "" && !hidden ? " on" : ""}`} onClick={() => { setCategory(""); setHidden(false); }}>
            {t("未分类")} <b>{uncategorized}</b>
          </button>
        ) : null}
        {stats.hidden ? (
          <button type="button" className={`fchip${hidden ? " on" : ""}`} onClick={() => { setHidden(true); setCategory(null); }}>
            {t("收起的")} <b>{stats.hidden}</b>
          </button>
        ) : null}
        <button type="button" className="fchip ghost" onClick={() => setNewCategory(true)}>
          <Icon name="plus" size={12} /> {t("分类")}
        </button>
        <span className="ov-grow" />
        <Select
          aria-label={t("排序")}
          value={sort}
          onChange={(value) => setSort(value as OverviewSort)}
          displayLabel={sortLabel(sort)}
          options={[
            { value: "recent", label: t("最近活跃") },
            { value: "name", label: t("按名字") },
            { value: "category", label: t("按分类") },
          ]}
        />
      </div>

      <div className="ov-table">
        <div className="ov-thead" aria-hidden="true">
          <span className="ov-c-check">
            <button
              type="button"
              className={`ov-cb${allChecked ? " on" : ""}`}
              role="checkbox"
              aria-checked={allChecked ? "true" : "false"}
              aria-label={t("全选")}
              disabled={!rowCount}
              onClick={toggleAll}
            >
              {allChecked ? <Icon name="check" size={11} /> : null}
            </button>
          </span>
          <span className="ov-c-name">{t("助手")}</span>
          {!narrow ? <span className="ov-c-cat">{t("分类")}</span> : null}
          <span className="ov-c-duty">{t("职责")}</span>
          <span className="ov-c-model">{t("模型")}</span>
          {!narrow ? <span className="ov-c-skill ov-num">{t("技能")}</span> : null}
          {!narrow ? <span className="ov-c-know">{t("知识库")}</span> : null}
          {/* 窄一点时技能数和知识库并成一列，宽的时候这列不显示 */}
          {!narrow ? <span className="ov-c-skills">{t("技能 / 知识库")}</span> : null}
          <span className="ov-c-time ov-num">{t("最近活跃")}</span>
          <span className="ov-c-state">{t("状态")}</span>
          <span className="ov-c-more" />
        </div>
        <div className="ov-tbody" role="list" aria-label={t("助手")}>
          {rowCount ? rows.map((row) => (
            <OverviewRowView
              key={row.a.id}
              row={row}
              narrow={narrow}
              selected={selected.has(row.a.id)}
              renaming={renaming === row.a.id}
              skillCount={s.assistantSkills[row.a.id]?.loaded ? skillsOf(row.a.id).length : null}
              knowledge={knowledgeText(row.a, s.collections, s.groups)}
              model={overviewModel(row.a, globalConversation)}
              modelName={nameOf}
              status={assistantStatus(row.a, Object.values(s.jobs), Object.values(s.approvals), Object.values(s.delegations))}
              busy={assistantStatus(row.a, Object.values(s.jobs), Object.values(s.approvals), Object.values(s.delegations)) !== "空闲"}
              onToggle={() => toggleSelected(row.a.id)}
              onRename={() => setRenaming(row.a.id)}
              onRenameDone={() => setRenaming(null)}
              onOpen={() => { closeAssistants(); openAssistant(row.a.id); }}
              onEdit={() => openAssistantEdit(row.a.id)}
              menu={menu}
            />
          )) : (
            <div className="ov-empty">{hidden ? t("没有收起的助手") : query ? t("没有匹配的助手") : t("还没有助手")}</div>
          )}
        </div>
      </div>

      <section className="ov-trash" aria-labelledby="ov-trash-title">
        <div className="ov-trash-head">
          <div>
            <h2 id="ov-trash-title">{t("回收站")}</h2>
            <p>{t("已归档的助手和群可以恢复；彻底删除后无法恢复。")}</p>
          </div>
          <button type="button" className="hob-btn" onClick={() => void loadArchive().then(setArchive)}>{t("刷新")}</button>
        </div>
        {archive === null ? (
          <div className="ov-empty">{t("正在读取回收站…")}</div>
        ) : archive.assistants.length + archive.groups.length === 0 ? (
          <div className="ov-empty">{t("回收站是空的")}</div>
        ) : (
          <div className="ov-trash-list">
            {[
              ...archive.assistants.map((entry) => ({ kind: "assistants" as const, entry })),
              ...archive.groups.map((entry) => ({ kind: "groups" as const, entry })),
            ].map(({ kind, entry }) => {
              const key = `${kind}/${entry.name}`;
              return (
                <div className="ov-trash-row" key={key}>
                  <span className="ov-trash-kind">{kind === "assistants" ? t("助手") : t("群")}</span>
                  <span className="ov-trash-name">{entry.displayName ?? entry.id ?? entry.name}</span>
                  <span className="ov-trash-time">{entry.archivedAt ?? entry.name}</span>
                  <button
                    type="button"
                    className="hob-btn"
                    disabled={archiveBusy === key}
                    onClick={async () => {
                      setArchiveBusy(key);
                      if (await restoreArchive(kind, entry.name)) setArchive(await loadArchive());
                      setArchiveBusy(null);
                    }}
                  >{t("恢复")}</button>
                  <button type="button" className="hob-btn danger" disabled={archiveBusy === key} onClick={() => setDeleteTarget({ kind, entry })}>{t("彻底删除")}</button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {deleteTarget ? (
        <DialogShell
          label={t("确认彻底删除")}
          title={t("彻底删除「{name}」？", { name: deleteTarget.entry.displayName ?? deleteTarget.entry.name })}
          onClose={() => setDeleteTarget(null)}
          onSubmit={async (event) => {
            event.preventDefault();
            const key = `${deleteTarget.kind}/${deleteTarget.entry.name}`;
            setArchiveBusy(key);
            if (await deleteArchive(deleteTarget.kind, deleteTarget.entry.name)) {
              setArchive(await loadArchive());
              setDeleteTarget(null);
            }
            setArchiveBusy(null);
          }}
          actions={<>
            <button type="button" className="hob-btn" onClick={() => setDeleteTarget(null)}>{t("取消")}</button>
            <button type="submit" className="hob-btn danger" disabled={archiveBusy === `${deleteTarget.kind}/${deleteTarget.entry.name}`}>{t("彻底删除")}</button>
          </>}
        >
          <p>{t("这会永久删除归档目录，不能恢复。")}</p>
        </DialogShell>
      ) : null}

      {menu.menu && menu.box ? createPortal(
        <div className="amenu ov-menu" ref={menu.box} role="menu">
          {(() => {
            const a = assistantById.get(menu.menu!.id);
            if (!a) return null;
            return (
              <>
                <button role="menuitem" onClick={() => { menu.close(); closeAssistants(); openAssistant(a.id); }}>{t("打开对话")}</button>
                <button role="menuitem" onClick={() => { menu.close(); openAssistantEdit(a.id); }}>{t("编辑资料")}</button>
                <button role="menuitem" onClick={() => { menu.close(); setRenaming(a.id); }}>{t("改名字")}</button>
                <button role="menuitem" onClick={() => { menu.close(); void patchAssistant(a.id, { pinned: !a.pinned }); }}>{a.pinned ? t("取消置顶") : t("放在顶部")}</button>
                {!a.primary ? <button role="menuitem" className="danger" onClick={() => { menu.close(); void patchAssistant(a.id, { hidden: !a.hidden }); }}>{a.hidden ? t("放回列表") : t("收起这个助手")}</button> : null}
              </>
            );
          })()}
        </div>,
        document.body,
      ) : null}

      {selected.size ? (
        <div className="ov-batchwrap">
          {pane ? (
            <div className="ov-pane" role="dialog" aria-label={paneLabel(pane)}>
              <div className="ov-pane-head">
                <strong>{paneLabel(pane)}</strong>
                <span className="ov-pane-note">{t("会应用到选中的 {n} 位助手", { n: selectedAssistants.length })}</span>
                <span className="ov-grow" />
                <button type="button" className="hob-icon-btn" title={t("关闭")} aria-label={t("关闭")} onClick={() => setPane(null)}>
                  <Icon name="close" size={14} />
                </button>
              </div>
              {pane === "model" ? (
                <div className="ov-pane-list">
                  <button type="button" className="ov-pick" onClick={() => void batchModel(null)}>
                    <span className="ov-pick-name">{t("跟随全局（{name}）", { name: nameOf(globalConversation) })}</span>
                  </button>
                  {rosterOptions(s.settings.settings.models.roster.filter((entry) => !(entry as { unavailable?: boolean }).unavailable), undefined, nameOf).map((option) => (
                    <button key={option.value} type="button" className="ov-pick" onClick={() => void batchModel(option.value)}>
                      <span className="ov-pick-name">{option.label}</span>
                    </button>
                  ))}
                </div>
              ) : pane === "skills" ? (
                <SkillPane
                  choices={overviewSkillChoices(Object.fromEntries(selectedAssistants.map((a) => [a.id, skillsOf(a.id)])), selectedAssistants.map((a) => a.id))}
                  onPick={(name, enable) => void batchSkill(name, enable)}
                />
              ) : pane === "knowledge" ? (
                <div className="ov-pane-list">
                  {knowledgeCandidates.length ? knowledgeCandidates.map((collection) => {
                    const state = overviewKnowledgeState(selectedAssistants, collection.id);
                    return (
                      <button key={collection.id} type="button" className={`ov-pick${state === "all" ? " on" : ""}`} onClick={() => void batchKnowledge(collection)}>
                        <span className={`ov-cb${state === "all" ? " on" : ""}${state === "some" ? " half" : ""}`}>
                          {state === "all" ? <Icon name="check" size={11} /> : state === "some" ? <span className="ov-cb-dash" /> : null}
                        </span>
                        <span className="ov-pick-name">{collection.name}</span>
                        <span className="ov-pick-meta">{t("{n} 条", { n: collection.count })}</span>
                      </button>
                    );
                  }) : <div className="ov-pane-empty">{t("还没有知识库")}</div>}
                </div>
              ) : (
                <div className="ov-pane-list">
                  <button type="button" className="ov-pick" onClick={() => void batchCategory(null)}>{t("移出分类")}</button>
                  {allCategories.map((item) => (
                    <button key={item.id} type="button" className="ov-pick" onClick={() => void batchCategory(item.id)}>
                      <span className="ov-pick-name">{item.name}</span>
                      <span className="ov-pick-meta">{t("{n} 位", { n: s.assistants.filter((a) => a.category === item.id).length })}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : null}
          <div className="ov-batch" role="toolbar" aria-label={t("批量操作")}>
          <span className="ov-cnt">{t("已选 {n} 位", { n: selected.size })}</span>
          <button type="button" className="hob-btn hob-btn-compact" onClick={() => setPane("model")}>{t("改模型")}</button>
          <button type="button" className="hob-btn hob-btn-compact" onClick={() => setPane("skills")}>{t("技能")}</button>
          <button type="button" className="hob-btn hob-btn-compact" onClick={() => setPane("knowledge")}>{t("知识库")}</button>
          <button type="button" className="hob-btn hob-btn-compact" onClick={() => setPane("category")}>{t("分类")}</button>
          <span className="ov-sep" />
          <button type="button" className="hob-btn hob-btn-compact danger" onClick={() => setArchiving(true)}>
            <Icon name="archive" size={13} /> {t("归档")}
          </button>
          <button type="button" className="hob-icon-btn" title={t("取消选择")} aria-label={t("取消选择")} onClick={() => setSelected(new Set())}>
            <Icon name="close" size={15} />
          </button>
          </div>
        </div>
      ) : null}

      {notice ? <div className="toast ov-toast" role="status">{notice}</div> : null}

      {archiving ? (
        <DialogShell
          label={t("归档助手")}
          title={t("归档选中的助手？")}
          onClose={() => setArchiving(false)}
          onSubmit={(event) => { event.preventDefault(); void batchArchive(); }}
          actions={
            <>
              <button type="button" className="hob-btn" onClick={() => setArchiving(false)}>{t("取消")}</button>
              <button type="submit" className="hob-btn hob-btn-primary">{t("归档")}</button>
            </>
          }
        >
          <div className="ov-archive-note">
            {t("会从列表和所在的群里移除，对话移进归档。")}
            {selectedAssistants.some((a) => a.primary) ? <div className="note">{t("主助手不能归档，会自动跳过。")}</div> : null}
          </div>
          <ul className="ov-archive-list">
            {selectedAssistants.map((a) => <li key={a.id}>{a.name}{a.primary ? ` · ${t("主助手")}` : ""}</li>)}
          </ul>
        </DialogShell>
      ) : null}

      {newCategory ? <NewCategoryDialog kind="assistant" onClose={() => setNewCategory(false)} /> : null}
    </main>
  );
}

function SkillPane({ choices, onPick }: { choices: ReturnType<typeof overviewSkillChoices>; onPick: (name: string, enable: boolean) => void }) {
  if (!choices.length) return <div className="ov-pane-empty">{t("选中的助手还没有技能")}</div>;
  return (
    <div className="ov-pane-list">
      {choices.map((choice) => (
        <div key={choice.name} className="ov-pick static">
          <span className="ov-pick-name">{choice.title}</span>
          <span className="ov-pick-meta">{t("{n} 位有", { n: choice.assistants })}</span>
          <span className="ov-pick-acts">
            <button type="button" className="hob-btn hob-btn-compact" disabled={choice.enabled === choice.assistants} onClick={() => onPick(choice.name, true)}>{t("启用")}</button>
            <button type="button" className="hob-btn hob-btn-compact" disabled={choice.enabled === 0} onClick={() => onPick(choice.name, false)}>{t("停用")}</button>
          </span>
        </div>
      ))}
    </div>
  );
}

function OverviewRowView({
  row, narrow, selected, renaming, skillCount, knowledge, model, modelName, status, busy, onToggle, onRename, onRenameDone, onOpen, onEdit, menu,
}: {
  row: OverviewRow;
  narrow: boolean;
  selected: boolean;
  renaming: boolean;
  skillCount: number | null;
  knowledge: string;
  model: { ref: string; follow: boolean };
  modelName: (ref: string) => string;
  status: string;
  busy: boolean;
  onToggle: () => void;
  onRename: () => void;
  onRenameDone: () => void;
  onOpen: () => void;
  onEdit: () => void;
  menu: ReturnType<typeof useMenu>;
}) {
  const a = row.a;
  const [draft, setDraft] = useState(a.name);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setDraft(a.name);
    setError(null);
  }, [a.name, renaming]);
  const commit = async () => {
    const name = draft.trim();
    if (name === a.name) { onRenameDone(); return; }
    const problem = assistantNameError(name);
    if (problem) { setError(problem); return; }
    const failure = await patchAssistant(a.id, { name });
    if (failure) { setError(failure); return; }
    onRenameDone();
  };
  return (
    <div
      className={`ov-row${selected ? " is-check" : ""}${a.hidden ? " is-hidden" : ""}`}
      role="listitem"
      onClick={(event) => {
        // 行上的按钮、输入框各管各的；点行本身开抽屉
        if ((event.target as HTMLElement).closest("button, input, textarea, a, [role=checkbox]")) return;
        onEdit();
      }}
    >
      <span className="ov-c-check">
        <button
          type="button"
          className={`ov-cb${selected ? " on" : ""}`}
          role="checkbox"
          aria-checked={selected ? "true" : "false"}
          aria-label={t("选择 {name}", { name: a.name })}
          onClick={onToggle}
        >
          {selected ? <Icon name="check" size={11} /> : null}
        </button>
      </span>
      <span className="ov-c-name">
        <AssistantAvatar assistant={a} size={26} live interactive={false} draggable={false} />
        {renaming ? (
          <span className="ov-rename">
            <input
              autoFocus
              className="ov-name-input"
              value={draft}
              aria-label={t("助手名字")}
              onChange={(event) => { setDraft(event.target.value); setError(null); }}
              onKeyDown={(event) => {
                if (event.key === "Enter") { event.preventDefault(); void commit(); }
                if (event.key === "Escape") { event.preventDefault(); setDraft(a.name); onRenameDone(); }
              }}
              onBlur={() => { if (!error) void commit(); }}
            />
            {error ? <span className="ov-rename-error" role="alert">{error}</span> : null}
          </span>
        ) : (
          <button type="button" className="ov-name" title={t("点一下改名字")} onClick={onRename}>{a.name}</button>
        )}
        {a.primary ? <span className="ov-tag">{t("主助手")}</span> : null}
      </span>
      {!narrow ? <span className="ov-c-cat">{row.category ? <span className="ov-tag">{row.category.name}</span> : <span className="ov-dim">{t("未分类")}</span>}</span> : null}
      <span className="ov-c-duty" title={a.dutyLong || a.duty}>{(a.dutyLong || a.duty) || t("没写职责")}</span>
      <span className="ov-c-model" title={model.follow ? t("跟随全局 · {name}", { name: modelName(model.ref) }) : modelName(model.ref)}>
        <span className="ov-model-name">{modelName(model.ref)}</span>
        {model.follow ? <i className="ov-follow" aria-hidden="true" /> : null}
      </span>
      {!narrow ? <span className="ov-c-skill ov-num">{skillCount === null ? "…" : skillCount}</span> : null}
      {!narrow ? <span className="ov-c-know ov-num" title={knowledge}>{knowledge || "—"}</span> : null}
      {!narrow ? (
        <span className="ov-c-skills ov-num" title={t("技能 {n} 个 · 知识库 {know}", { n: skillCount ?? "…", know: knowledge || "—" })}>
          <span className="ov-skills-n">{skillCount === null ? "…" : skillCount}</span>
          <span className="ov-skills-sep" aria-hidden="true">·</span>
          <span className="ov-skills-know">{knowledge || "—"}</span>
        </span>
      ) : null}
      <span className="ov-c-time ov-num">{overviewActiveText(a, busy)}</span>
      <span className="ov-c-state">
        <span className={`ov-state${busy ? " busy" : ""}`}>
          <i className={`ov-dot${status === "执行中" ? " busy" : status === "等你确认" ? " warn" : " ok"}`} />
          {t(status)}
        </span>
      </span>
      <span className="ov-c-more">
        <button type="button" className="hob-icon-btn" title={t("更多操作")} aria-label={t("更多操作")} onClick={(event) => menu.toggle(a.id, event.currentTarget)}>
          <Icon name="more" size={15} />
        </button>
        <button type="button" className="hob-icon-btn ov-open" title={t("打开对话")} aria-label={t("打开对话")} onClick={onOpen}>
          <Icon name="chev" size={15} />
        </button>
      </span>
    </div>
  );
}
