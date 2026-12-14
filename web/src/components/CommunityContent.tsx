// 装前内容清单（设计 §5.2）：详情页的「这个包会带来什么」区块。
// 只展示标题、计数和摘要；正文默认收起，点开某一项才走 /content 接口按需读（单次 ≤ 32 KiB）。
import { useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { CommunityInspection } from "../../../shared/community.ts";
import { community } from "../api.ts";
import { fmtBytes } from "../util.ts";
import { CommunityErrorBlock } from "./CommunityErrorBlock.tsx";

type Load = { state: "idle" } | { state: "loading" } | { state: "ok"; text: string; truncated: boolean } | { state: "error"; error: unknown };

function extractPersona(text: string): string {
  try {
    const parsed = JSON.parse(text) as { persona?: unknown; instructions?: unknown };
    if (typeof parsed.persona === "string") return parsed.persona;
    if (typeof parsed.instructions === "string") return parsed.instructions;
  } catch { /* 不是 JSON 就原样显示 */ }
  return text;
}

function ReadableRow({ id, version, path, title, meta, extract }: {
  id: string;
  version: string;
  path: string;
  title: string;
  meta?: string;
  extract?: (text: string) => string;
}) {
  const [open, setOpen] = useState(false);
  const [load, setLoad] = useState<Load>({ state: "idle" });
  const fetchText = () => {
    setLoad({ state: "loading" });
    void community.content(id, path, version).then((result) => {
      setLoad({ state: "ok", text: extract ? extract(result.text) : result.text, truncated: result.truncated });
    }).catch((failure) => {
      setLoad({ state: "error", error: failure });
    });
  };
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (!next || load.state !== "idle") return;
    fetchText();
  };
  return (
    <div className={`community-content-item${open ? " open" : ""}`}>
      <button type="button" className="community-content-toggle" aria-expanded={open} onClick={toggle}>
        <span className="community-content-title">{title}</span>
        {meta ? <span className="community-content-meta">{meta}</span> : null}
        <span className="community-content-read">{open ? t("收起") : t("读全文")}</span>
      </button>
      {open ? (
        <div className="community-content-body">
          {load.state === "loading" ? <div className="plugin-note">{t("正在读取…")}</div> : null}
          {load.state === "error" ? <CommunityErrorBlock error={load.error} compact onAction={(kind) => { if (kind === "retry") fetchText(); }} /> : null}
          {load.state === "ok" ? (
            <>
              <pre className="community-content-text">{load.text}</pre>
              {load.truncated ? <div className="plugin-note">{t("内容较长，只显示前 32 KiB。")}</div> : null}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function CommunityContent({ id, version, inspection }: {
  id: string;
  version: string;
  inspection: CommunityInspection;
}) {
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const schemaVersion = inspection.schemaVersion ?? 1;
  const legacy = schemaVersion < 2;
  const members = inspection.members ?? [];
  const primary = members.find((member) => member.isOwner) ?? members[0];
  const memory = inspection.memory;
  const knowledge = inspection.knowledge;
  const group = inspection.group;
  const rules = inspection.rules;
  const persona = inspection.persona;
  const workingNotes = inspection.workingNotes;
  const abilities = inspection.abilities;
  const showMembers = members.length > 0 && (inspection.kind === "group" || members.length > 1);
  const memoryShown = memoryOpen ? (memory?.entries ?? []) : (memory?.entries ?? []).slice(0, 5);
  const ruleItems = rules ? (rulesOpen ? rules.items : rules.items.slice(0, 5)) : [];
  const memberName = (ref: string): string => members.find((member) => member.ref === ref)?.name ?? ref;
  const ownerLabel = (owner: string): string => {
    if (owner === "group") return t("群");
    if (owner.startsWith("assistant:")) return memberName(owner.slice("assistant:".length));
    if (owner.startsWith("topic:")) return t("话题 {name}", { name: owner.slice("topic:".length) });
    return owner;
  };

  return (
    <section className="plugin-section community-section community-content">
      <h2>{t("这个包会带来什么")}</h2>
      {legacy ? (
        <div className="plugin-note">{t("这个包是旧格式，不含记忆与知识库。")}</div>
      ) : (
        <>
          {persona || workingNotes || primary?.duty ? (
            <div className="community-content-group">
              <h3 className="community-content-group-title">
                {t("人格与提示词")}
                {persona ? <span className="community-count">{t("{n} 字", { n: persona.chars })}</span> : null}
              </h3>
              {primary?.duty ? <div className="community-content-line">{t("职责：{duty}", { duty: primary.duty })}</div> : null}
              {persona ? (
                <ReadableRow
                  id={id}
                  version={version}
                  path={persona.path ?? (primary ? `assistants/${primary.ref}/profile.json` : "")}
                  title={persona.headline || t("（没有首行）")}
                  meta={t("{n} 字 · 安装时不覆盖本地人格", { n: persona.chars })}
                  extract={extractPersona}
                />
              ) : <div className="plugin-note">{t("作者没有写人格。")}</div>}
              {workingNotes ? (
                <div className="community-content-line">{t("工作笔记：{n} 字", { n: workingNotes.chars })}</div>
              ) : null}
            </div>
          ) : null}

          {memory && memory.count > 0 ? (
            <div className="community-content-group">
              <h3 className="community-content-group-title">
                {t("记忆")}
                <span className="community-count">{t("{n} 条 · 共 {m} 字", { n: memory.count, m: memory.chars })}</span>
              </h3>
              <div className="community-content-list">
                {memoryShown.map((entry, index) => (
                  <ReadableRow
                    key={`${entry.path ?? "memory"}-${index}-${entry.title}`}
                    id={id}
                    version={version}
                    path={entry.path ?? ""}
                    title={entry.title}
                    meta={[entry.updatedAt, t("{n} 字", { n: entry.chars })].filter(Boolean).join(" · ")}
                  />
                ))}
              </div>
              {memory.entries.length < memory.count ? (
                <div className="plugin-note">{t("列表只显示前 {n} 条，共 {total} 条。", { n: memory.entries.length, total: memory.count })}</div>
              ) : null}
              {memory.unattributed > 0 ? (
                <div className="plugin-note">{t("另有 {n} 条归属不到助手的记忆没有打包。", { n: memory.unattributed })}</div>
              ) : null}
              {memory.entries.length > 5 ? (
                <button type="button" className="community-more" onClick={() => setMemoryOpen((value) => !value)}>
                  {memoryOpen ? t("收起") : t("展开全部（{n}）", { n: memory.entries.length })}
                </button>
              ) : null}
            </div>
          ) : null}

          {knowledge && knowledge.count > 0 ? (
            <div className="community-content-group">
              <h3 className="community-content-group-title">
                {t("知识库")}
                <span className="community-count">{t("{n} 篇 · 共 {size}", { n: knowledge.count, size: fmtBytes(knowledge.bytes) })}</span>
              </h3>
              {knowledge.collections.map((collection) => {
                const docs = knowledge.documents.filter((doc) => doc.collection === collection.name);
                if (!docs.length) return null;
                return (
                  <div className="community-content-collection" key={collection.name}>
                    <div className="community-content-collection-name">
                      {collection.name}
                      <span className="community-count">{t("{n} 篇", { n: collection.count })}</span>
                      {collection.description ? <span className="community-content-collection-desc">{collection.description}</span> : null}
                    </div>
                    <div className="community-content-list">
                      {docs.map((doc, index) => (
                        <ReadableRow
                          key={`${doc.path ?? doc.name}-${index}`}
                          id={id}
                          version={version}
                          path={doc.path ?? ""}
                          title={doc.name}
                          meta={[doc.kind, fmtBytes(doc.size)].join(" · ")}
                        />
                      ))}
                    </div>
                  </div>
                );
              })}
              {knowledge.documents.length < knowledge.count ? (
                <div className="plugin-note">{t("列表只显示前 {n} 条，共 {total} 条。", { n: knowledge.documents.length, total: knowledge.count })}</div>
              ) : null}
              {knowledge.skipped > 0 ? (
                <div className="plugin-note">{t("另有 {n} 篇非文本资料没有打包。", { n: knowledge.skipped })}</div>
              ) : null}
            </div>
          ) : null}

          {showMembers ? (
            <div className="community-content-group">
              <h3 className="community-content-group-title">
                {t("成员")}
                <span className="community-count">{t("{n} 个", { n: members.length })}</span>
              </h3>
              {group ? <div className="community-content-line">{t("群名：{name} · {purpose}", { name: group.name, purpose: group.purpose })}</div> : null}
              <div className="community-content-list">
                {members.map((member) => (
                  <div className="community-content-member" key={member.ref}>
                    <div className="community-content-title">{member.name}{member.isOwner ? <span className="community-chip">{t("群主")}</span> : null}</div>
                    {member.duty ? <div className="community-content-meta">{member.duty}</div> : null}
                    <div className="community-content-member-tags">
                      {member.skills ? <span className="community-chip">{t("{n} 个技能", { n: member.skills })}</span> : null}
                      {member.memoryCount ? <span className="community-chip">{t("{n} 条记忆", { n: member.memoryCount })}</span> : null}
                      {member.knowledgeCount ? <span className="community-chip">{t("{n} 篇知识", { n: member.knowledgeCount })}</span> : null}
                      {member.hasPersona ? <span className="community-chip">{t("人格 {n} 字", { n: member.personaChars })}</span> : null}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {group && group.topics.length ? (
            <div className="community-content-group">
              <h3 className="community-content-group-title">
                {t("话题模板")}
                <span className="community-count">{t("{n} 个", { n: group.topics.length })}</span>
              </h3>
              <div className="community-content-tags">
                {group.topics.map((topic) => <span className="community-chip" key={topic.name}>{topic.name}</span>)}
              </div>
            </div>
          ) : null}

          {rules && rules.count > 0 ? (
            <div className="community-content-group">
              <h3 className="community-content-group-title">
                {t("规则")}
                <span className="community-count">{t("{n} 条", { n: rules.count })}</span>
              </h3>
              <div className="community-content-list">
                {ruleItems.map((rule, index) => (
                  <div className="community-content-rule" key={`${rule.owner}-${index}`}>
                    <span className="community-chip">{ownerLabel(rule.owner)}</span>
                    <span className="community-content-rule-text">{rule.headline}</span>
                  </div>
                ))}
              </div>
              {rules.items.length > 5 ? (
                <button type="button" className="community-more" onClick={() => setRulesOpen((value) => !value)}>
                  {rulesOpen ? t("收起") : t("展开全部（{n}）", { n: rules.items.length })}
                </button>
              ) : null}
              {rules.items.length < rules.count ? (
                <div className="plugin-note">{t("列表只显示前 {n} 条，共 {total} 条。", { n: rules.items.length, total: rules.count })}</div>
              ) : null}
            </div>
          ) : null}

          {abilities ? (
            <div className="community-content-group">
              <h3 className="community-content-group-title">{t("作者声明的能力")}</h3>
              <div className="community-content-tags">
                {abilities.exec ? <span className="community-chip">{t("执行命令")}</span> : null}
                {abilities.write ? <span className="community-chip">{t("写文件")}</span> : null}
                {abilities.image ? <span className="community-chip">{t("生成图片")}</span> : null}
                {!abilities.exec && !abilities.write && !abilities.image ? <span className="plugin-note">{t("不需要额外能力。")}</span> : null}
              </div>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
