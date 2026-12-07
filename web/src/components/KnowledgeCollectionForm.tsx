// 新建 / 编辑知识库的对话框：名称、说明、领域、范围、群 / 助手名单。
// 范围换成「所有人可查」时名单自动不传，服务端也会把用不上的名单清掉（shared/knowledge.ts）。
import { useState } from "react";
import { DialogShell } from "./DialogShell.tsx";
import { Select } from "./Select.tsx";
import { Icon } from "../icons.tsx";
import { t } from "../../../shared/i18n.ts";
import { KNOWLEDGE_DESCRIPTION_MAX, type KnowledgeCollection, type KnowledgeDomain, type KnowledgeScope } from "../../../shared/knowledge.ts";
import type { AssistantSummary, GroupSummary } from "../../../shared/types.ts";
import { createKnowledgeCollection, deleteKnowledgeCollection, patchKnowledgeCollection } from "../store.ts";
import { collectionDeleteText, domainLabel, draftBody, draftError, draftOf, emptyDraft, scopeBadge, toggleId, type CollectionDraft } from "../knowledge-collections.ts";

const domains: KnowledgeDomain[] = ["project", "personal", "material"];
const scopes: KnowledgeScope[] = ["global", "group", "restricted"];

/** 范围下拉里那句解释：选之前就知道这个范围是什么意思。 */
function scopeHint(scope: KnowledgeScope): string {
  if (scope === "group") return t("只有选中那几个群的成员能查。");
  if (scope === "restricted") return t("只有选中的助手能查，其余助手查不到。");
  return t("所有助手都能查（助手那边也可以单独排除）。");
}

export function KnowledgeCollectionDialog({ collection, groups, assistants, onClose }: { collection?: KnowledgeCollection; groups: GroupSummary[]; assistants: AssistantSummary[]; onClose: () => void }) {
  const [draft, setDraft] = useState<CollectionDraft>(() => (collection ? draftOf(collection) : emptyDraft()));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const editing = Boolean(collection);
  const descriptionChars = [...draft.description.trim()].length;

  const patch = (next: Partial<CollectionDraft>) => setDraft((current) => ({ ...current, ...next }));

  const submit = async () => {
    if (busy) return;
    const problem = draftError(draft);
    if (problem) { setError(problem); return; }
    setBusy(true);
    setError(null);
    const body = draftBody(draft);
    if (collection) {
      const failure = await patchKnowledgeCollection(collection.id, body);
      setBusy(false);
      if (failure) setError(failure);
      else onClose();
      return;
    }
    const result = await createKnowledgeCollection(body, false);
    setBusy(false);
    if ("error" in result) setError(result.error);
    else onClose();
  };

  const remove = () => {
    if (!collection) return;
    if (!window.confirm(collectionDeleteText(collection.name))) return;
    setBusy(true);
    void deleteKnowledgeCollection(collection.id).finally(() => { setBusy(false); onClose(); });
  };

  return (
    <DialogShell
      label={editing ? t("编辑知识库") : t("新建知识库")}
      title={editing ? t("编辑知识库") : t("新建知识库")}
      className="knowledge-form"
      onClose={() => { if (!busy) onClose(); }}
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
      actions={
        <>
          {editing ? <button type="button" className="hob-btn hob-btn-danger knowledge-form-del" disabled={busy} onClick={remove}>{t("删除")}</button> : null}
          <button type="button" className="hob-btn" disabled={busy} onClick={onClose}>{t("取消")}</button>
          <button type="submit" className="hob-btn hob-btn-primary" disabled={busy}>{busy ? t("正在保存…") : editing ? t("保存") : t("创建")}</button>
        </>
      }
    >
      <label className="gcreate-field">
        <span>{t("名称")}</span>
        <input autoFocus value={draft.name} placeholder={t("例如「Hob 项目手册」")} onChange={(event) => patch({ name: event.target.value })} />
      </label>

      <label className="gcreate-field">
        <span>{t("说明")}</span>
        <textarea
          rows={3}
          value={draft.description}
          maxLength={KNOWLEDGE_DESCRIPTION_MAX}
          placeholder={t("例如：Hob 的架构、部署方式和开发约定；问这个项目怎么跑、怎么改的时候查")}
          onChange={(event) => patch({ description: event.target.value })}
        />
      </label>
      <div className="knowledge-form-note">
        {draft.description.trim()
          ? t("助手按这句话判断什么时候该查这个库，尽量写「存什么 + 什么时候查」。")
          : t("还没写说明。助手只知道库名，不知道该在什么时候查它。")}
        <span className="knowledge-form-count">{descriptionChars} / {KNOWLEDGE_DESCRIPTION_MAX}</span>
      </div>

      <div className="gcreate-field">
        <span>{t("领域")}</span>
        <Select aria-label={t("领域")} value={draft.domain} onChange={(value) => patch({ domain: value as KnowledgeDomain })} options={domains.map((domain) => ({ value: domain, label: domainLabel(domain) }))} />
      </div>

      <div className="gcreate-field">
        <span>{t("范围")}</span>
        <Select aria-label={t("范围")} value={draft.scope} onChange={(value) => patch({ scope: value as KnowledgeScope })} options={scopes.map((scope) => ({ value: scope, label: scopeBadge({ scope }) }))} />
      </div>
      <div className="knowledge-form-note">{scopeHint(draft.scope)}</div>

      {draft.scope === "group" ? (
        <>
          <div className="gcreate-label">{t("哪些群能查")}</div>
          {groups.length ? (
            <div className="kpick-list">
              {groups.map((group) => (
                <label className="kpick" key={group.id}>
                  <input type="checkbox" checked={draft.groups.includes(group.id)} onChange={() => patch({ groups: toggleId(draft.groups, group.id) })} />
                  <span>{group.name}</span>
                  {group.parentId ? <small>{t("话题")}</small> : null}
                </label>
              ))}
            </div>
          ) : <div className="gcreate-note">{t("还没有群。先建群，再把库限定到群里。")}</div>}
        </>
      ) : null}

      {draft.scope === "restricted" ? (
        <>
          <div className="gcreate-label">{t("哪些助手能查")}</div>
          {assistants.length ? (
            <div className="kpick-list">
              {assistants.map((assistant) => (
                <label className="kpick" key={assistant.id}>
                  <input type="checkbox" checked={draft.assistants.includes(assistant.id)} onChange={() => patch({ assistants: toggleId(draft.assistants, assistant.id) })} />
                  <span>{assistant.name}</span>
                  {assistant.duty ? <small>{assistant.duty}</small> : null}
                </label>
              ))}
            </div>
          ) : <div className="gcreate-note">{t("还没有助手。")}</div>}
        </>
      ) : null}

      {error ? <div className="gcreate-error">{error}</div> : null}
      {editing ? null : <div className="gcreate-note"><Icon name="info" size={13} /> {t("建好后可以在库里上传文件，助手产出的文件和对话里上传的文件也可以加进来。")}</div>}
    </DialogShell>
  );
}
