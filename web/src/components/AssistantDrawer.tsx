// 助手抽屉：从右侧滑出（手机从底部弹上来），改名字、职责、分类、模型、技能、知识库、头像。
// 保存后立刻生效并提示；技能开关是单独的接口，点了就生效，不等保存。
// 打开：总览页点一行 / 行菜单「编辑资料」；地址不变，关掉回到原处。
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t } from "../../../shared/i18n.ts";
import { assistantNameError, DUTY_LIMIT } from "../../../shared/assistant-create.ts";
import type { Assistant, ModelsView } from "../../../shared/types.ts";
import type { KnowledgeCollection } from "../../../shared/knowledge.ts";
import {
  archiveAssistant, changeAssistantSkill, closeAssistantEdit, closeAssistants, loadAssistantSkills, loadKnowledge, loadModels,
  moveToCategory, openSidebarPage, patchAssistant, select, setNotice, shallow, useAppSelect, useAssistantSprite,
  type State,
} from "../store.ts";
import { candidateCollections } from "../knowledge-collections.ts";
import { fitThinking, modelName, rosterOptions } from "../model-list.ts";
import { assistantStatus } from "../sidebar-data.ts";
import { AssistantAvatar } from "../sprites.tsx";
import { Icon } from "../icons.tsx";
import { Select } from "./Select.tsx";
import { useLeave } from "../motion.ts";
import { AvatarModeTabs, AssistantAvatarImageEditor } from "./AssistantAvatarPicker.tsx";
import { PetPicker } from "./PetPicker.tsx";
import { SaveMessage } from "./SaveMessage.tsx";
import { fmtWhen } from "../util.ts";

const pickDrawer = (s: State) => ({
  id: s.assistantEdit,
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
});

/** 抽屉里改的东西先放草稿，点「保存」一次提交；技能开关和头像走各自的接口，点了就生效。 */
export function AssistantDrawer({ narrow }: { narrow: boolean }) {
  const s = useAppSelect(pickDrawer, shallow);
  const open = Boolean(s.id);
  const leave = useLeave(open, 220);
  const last = useRef<{ id: string } | null>(null);
  if (s.id) last.current = { id: s.id };
  const id = s.id ?? (leave.mounted ? last.current?.id ?? null : null);
  const a = id ? s.assistants.find((item) => item.id === id) : undefined;

  const [name, setName] = useState("");
  const [duty, setDuty] = useState("");
  const [dutyLong, setDutyLong] = useState("");
  const [category, setCategory] = useState<string | null>(null);
  const [model, setModel] = useState("");
  const [exclude, setExclude] = useState<string[]>([]);
  const [modelsView, setModelsView] = useState<ModelsView | null>(null);
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [avatarMode, setAvatarMode] = useState<"sprite" | "image">("sprite");
  const [busy, setBusy] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [imageError, setImageError] = useState<string | null>(null);

  // 每次打开都从当前档案重新起草；没保存就关掉，改动丢掉
  useEffect(() => {
    if (!a) return;
    setName(a.name);
    setDuty(a.duty);
    setDutyLong(a.dutyLong ?? "");
    setCategory(a.category ?? null);
    setModel(a.models?.conversation?.ref ?? "");
    setExclude(a.knowledgeExclude ?? []);
    setError(null);
    setAvatarOpen(false);
    setAvatarMode(a.avatarImage ? "image" : "sprite");
    setImageError(null);
  }, [a?.id, open]);
  // 打开就把焦点放进名字框，Tab 不跑到抽屉后面去
  useEffect(() => {
    if (!open) return;
    bodyRef.current?.querySelector<HTMLInputElement>("input")?.focus();
  }, [open, a?.id]);
  useEffect(() => {
    if (!open) return;
    void loadModels().then(setModelsView);
    if (a) void loadAssistantSkills(a.id);
    if (!s.collectionsLoaded) void loadKnowledge();
  }, [open, a?.id]);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector('[role="listbox"].select-popup:not(.leaving)')) return;
      closeAssistantEdit();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!a) return null;
  const skills = s.assistantSkills[a.id]?.skills ?? [];
  const status = assistantStatus(a, Object.values(s.jobs), Object.values(s.approvals), Object.values(s.delegations));
  const nameOf = (ref: string) => modelName(ref, modelsView?.models);
  const globalRef = s.settings.settings.models.conversation.ref;
  const candidates = s.collections.length ? candidateCollections(s.collections, s.groups, a.id) : [];
  const changed = name.trim() !== a.name || duty !== a.duty || dutyLong !== (a.dutyLong ?? "") || (a.category ?? null) !== category || (a.models?.conversation?.ref ?? "") !== model || JSON.stringify(exclude) !== JSON.stringify(a.knowledgeExclude ?? []);

  const toggleSkill = (skillName: string, enabled: boolean) => {
    void changeAssistantSkill(a.id, skillName, enabled ? "disable" : "enable");
  };
  const toggleKnowledge = (collection: KnowledgeCollection) => {
    setExclude((prev) => (prev.includes(collection.id) ? prev.filter((item) => item !== collection.id) : [...prev, collection.id]));
  };

  const save = async () => {
    if (busy) return;
    const trimmed = name.trim();
    const problem = assistantNameError(trimmed);
    if (problem) { setError(problem); return; }
    setBusy(true);
    setError(null);
    const models = { ...(a.models ?? {}) };
    if (model) {
      const info = modelsView?.models.find((item) => item.ref === model);
      const entry = s.settings.settings.models.roster.find((item) => item.ref === model);
      models.conversation = { ref: model, thinking: fitThinking(info, entry?.thinking ?? s.settings.settings.models.conversation.thinking) };
    } else {
      delete models.conversation;
    }
    const failure = await patchAssistant(a.id, {
      name: trimmed,
      duty,
      dutyLong,
      models: models as Assistant["models"],
      knowledgeExclude: exclude,
    });
    if (failure) { setBusy(false); setError(failure); return; }
    if ((a.category ?? null) !== category) await moveToCategory("assistant", a.id, category);
    setBusy(false);
    setNotice(t("已保存"));
    closeAssistantEdit();
  };

  const archive = async () => {
    setBusy(true);
    await archiveAssistant(a.id);
    setBusy(false);
    closeAssistantEdit();
  };

  const removeImage = async () => {
    setImageError(null);
    const failure = await useAssistantSprite(a.id, {});
    if (failure) setImageError(failure);
    else setAvatarMode("sprite");
  };

  const sheet = (
    <div className={`drwrap${narrow ? " narrow" : ""}${leave.leaving ? " leaving" : ""}`}>
      <div className="dr-scrim" aria-hidden="true" onClick={closeAssistantEdit} />
      <aside
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-label={t("编辑 {name}", { name: a.name })}
        onKeyDown={(event) => {
          if (event.key !== "Tab" || event.defaultPrevented) return;
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button, input, textarea, select, a[href], [tabindex]"))
            .filter((el) => el.tabIndex >= 0 && !el.matches(":disabled") && !el.closest("[inert]") && el.getClientRects().length);
          const first = controls[0];
          const last = controls.at(-1);
          if (event.target !== (event.shiftKey ? first : last)) return;
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }}
      >
        <div className="dr-top">
          <span className="dr-avwrap">
            <AssistantAvatar assistant={a} size={52} live interactive={false} draggable={false} />
            <button type="button" className="dr-cam" title={t("换头像")} aria-label={t("换头像")} onClick={() => setAvatarOpen((v) => !v)}>
              <Icon name="image" size={12} />
            </button>
          </span>
          <div className="dr-id">
            <div className="dr-name">{a.name}</div>
            <div className="dr-sub">
              <i className={`ov-dot${status === "执行中" ? " busy" : status === "等你确认" ? " warn" : " ok"}`} />
              {t(status)}{a.last ? ` · ${t("上次活跃 {when}", { when: fmtWhen(a.last.at) })}` : ""}
            </div>
          </div>
          <button type="button" className="hob-icon-btn" title={t("关闭")} aria-label={t("关闭")} onClick={closeAssistantEdit}>
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="dr-body" ref={bodyRef}>
          <label className="dr-fld">
            <span className="lbl">{t("名字")}</span>
            <input value={name} maxLength={40} onChange={(event) => { setName(event.target.value); setError(null); }} />
          </label>
          <label className="dr-fld">
            <span className="lbl">{t("职责")}</span>
            <input value={duty} maxLength={DUTY_LIMIT} placeholder={t("一句话，左栏名字下面显示。")} onChange={(event) => setDuty(event.target.value)} />
          </label>
          <label className="dr-fld">
            <span className="lbl">{t("详细职责")}</span>
            <textarea rows={2} value={dutyLong} placeholder={t("具体管哪些事，什么情况下找它。")} onChange={(event) => setDutyLong(event.target.value)} />
          </label>
          <div className="dr-2">
            <label className="dr-fld">
              <span className="lbl">{t("分类")}</span>
              <Select
                aria-label={t("分类")}
                value={category ?? ""}
                onChange={(value) => setCategory(value || null)}
                options={[{ value: "", label: t("未分类") }, ...s.categories.assistants.map((item) => ({ value: item.id, label: item.name }))]}
              />
            </label>
            <label className="dr-fld">
              <span className="lbl">{t("模型")}</span>
              <Select
                aria-label={t("模型")}
                value={model}
                onChange={setModel}
                options={[{ value: "", label: t("跟随全局（{name}）", { name: nameOf(globalRef) }) }, ...rosterOptions(s.settings.settings.models.roster.filter((entry) => !(entry as { unavailable?: boolean }).unavailable), model, nameOf)]}
              />
            </label>
          </div>

          <section className="dr-sec">
            <div className="dr-sec-h">
              <span>{t("技能")}</span>
              <b>{t("{n} 个", { n: skills.length })}</b>
              <span className="dr-grow" />
              <button
                type="button"
                className="hob-btn hob-btn-compact"
                onClick={() => { closeAssistantEdit(); closeAssistants(); void select(a.id, false); openSidebarPage("skills"); }}
              >
                {t("管理")}
              </button>
            </div>
            {skills.length ? (
              <div className="dr-skills">
                {skills.map((skill) => (
                  <div className={`dr-skill${skill.enabled ? "" : " off"}`} key={skill.name}>
                    <span className="dr-skill-name" title={skill.description}>{skill.title}</span>
                    <button
                      type="button"
                      className={`tog${skill.enabled ? "" : " off"}`}
                      aria-label={t("启用「{name}」", { name: skill.title })}
                      aria-pressed={skill.enabled}
                      onClick={() => toggleSkill(skill.name, skill.enabled)}
                    />
                  </div>
                ))}
              </div>
            ) : <div className="dr-empty">{t("还没有技能。助手会把完成的任务沉淀成技能。")}</div>}
          </section>

          <section className="dr-sec">
            <div className="dr-sec-h">
              <span>{t("知识库")}</span>
              <b>{t("可查 {n} 个", { n: candidates.filter((collection) => !exclude.includes(collection.id)).length })}</b>
              <span className="dr-grow" />
              <button
                type="button"
                className="hob-btn hob-btn-compact"
                onClick={() => { closeAssistantEdit(); closeAssistants(); void select(a.id, false); openSidebarPage("knowledge"); }}
              >
                {t("管理")}
              </button>
            </div>
            {candidates.length ? (
              <div className="dr-know">
                {candidates.map((collection) => {
                  const on = !exclude.includes(collection.id);
                  return (
                    <button type="button" className="dr-kb" key={collection.id} aria-pressed={on} onClick={() => toggleKnowledge(collection)}>
                      <span className={`ov-cb${on ? " on" : ""}`}>{on ? <Icon name="check" size={11} /> : null}</span>
                      <span className="dr-kb-name">{collection.name}</span>
                      <small>{t("{n} 条", { n: collection.count })}</small>
                    </button>
                  );
                })}
              </div>
            ) : <div className="dr-empty">{t("还没有知识库")}</div>}
            <div className="dr-note">{t("默认全部可查。关掉哪个，助手就查不到哪个。")}</div>
          </section>

          <section className="dr-sec">
            <div className="dr-sec-h">
              <span>{t("头像")}</span>
              <b>{a.avatarImage ? t("上传的图片") : t("内置造型")}</b>
              <span className="dr-grow" />
              <button type="button" className="hob-btn hob-btn-compact" onClick={() => setAvatarOpen((v) => !v)}>{t("换一张")}</button>
              {a.avatarImage ? <button type="button" className="hob-btn hob-btn-compact" onClick={() => void removeImage()}>{t("移除")}</button> : null}
            </div>
            {avatarOpen ? (
              <div className="dr-avatar">
                <AvatarModeTabs mode={avatarMode} onChange={setAvatarMode} />
                {avatarMode === "sprite" ? (
                  <PetPicker
                    sprite={a.sprite}
                    onChange={(sprite) => { void patchAssistant(a.id, { sprite }); }}
                  />
                ) : (
                  <AssistantAvatarImageEditor assistant={a} onPreview={() => {}} />
                )}
                <SaveMessage message={imageError} />
              </div>
            ) : null}
          </section>

          {error ? <div className="dr-error" role="alert">{error}</div> : null}
        </div>

        <div className="dr-foot">
          <button type="button" className="hob-btn hob-btn-primary" disabled={busy || !changed} onClick={() => void save()}>
            {busy ? t("正在保存…") : t("保存")}
          </button>
          <button type="button" className="hob-btn" disabled={busy} onClick={closeAssistantEdit}>{t("取消")}</button>
          <span className="dr-grow" />
          {!a.primary ? (
            <button type="button" className="hob-btn hob-btn-compact dr-danger" disabled={busy} onClick={() => void archive()}>
              <Icon name="archive" size={13} /> {t("归档")}
            </button>
          ) : null}
        </div>
      </aside>
    </div>
  );
  return createPortal(sheet, document.body);
}
