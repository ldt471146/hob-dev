// 包内容的预览 + 逐项确认 + 提交：本地文件导入和从社区安装共用这一套界面，
// 调用方只负责拿到检查结果（上传字节 / 从社区下载），怎么选、怎么提交都在这里。
// 两条硬规则写在最显眼的位置：技能默认一个都不导入、导入后一律停用。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import type { HobpackChoices, HobpackConfigDecisions, HobpackImportPreview, HobpackImportRequest, HobpackImportResult, HobpackInspectResult, HobpackScriptDecision, HobpackSkillPlan } from "../../../shared/hobpack.ts";
import { ApiError, hobpack } from "../api.ts";
import { Icon } from "../icons.tsx";
import { fmtBytes, fmtWhen } from "../util.ts";
import { Disclosure } from "./Disclosure.tsx";
import { HobpackIssues } from "./HobpackIssues.tsx";
import { Select } from "./Select.tsx";
import { ownerLabel, packErrorText, packKindLabel, skillFilePath, skillKey } from "./hobpack-meta.ts";
import "./hobpack.css";

type MemberMode = "create" | "copy" | "reuse" | "skip";
type MemberPick = { mode: MemberMode; existingId?: string };
type TextState = { state: "loading" } | { state: "ok"; text: string } | { state: "error"; error: string };

const emptyTexts: Record<string, TextState> = {};

/** 本机记住导入过的包（按包哈希），再选同一个文件时提示一下。只存名字和时间，不存包内容。 */
const SEEN_KEY = "hob.hobpack.imported";

function loadSeen(): Record<string, { name: string; at: string }> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, { name: string; at: string }>) : {};
  } catch {
    return {};
  }
}

function rememberSeen(sha256: string, name: string): void {
  try {
    const seen = loadSeen();
    seen[sha256] = { name, at: new Date().toISOString() };
    const trimmed = Object.entries(seen).slice(-20);
    localStorage.setItem(SEEN_KEY, JSON.stringify(Object.fromEntries(trimmed)));
  } catch {
    /* 浏览器不让存就只是少个提示 */
  }
}

function isGone(error: unknown): boolean {
  const code = error instanceof ApiError ? error.code : undefined;
  return code === "HOBPACK_PLAN_STALE" || code === "HOBPACK_EXPIRED";
}

/** 一个文件在包里读出来是不是脚本：预览里带 kind，逐文件确认只针对脚本。 */
function isScript(skill: HobpackSkillPlan, path: string): boolean {
  return skill.scripts.some((script) => script.path === path);
}

/**
 * 预览与逐项确认。
 *
 * - `inspect` 是第一次检查的结果；计划过期（改过选择 / 服务重启）时调 `restart` 重新拿一份。
 * - 提交成功后把导入结果交给 `onDone`，完成页由调用方渲染（两边的「接下来去哪」不一样）。
 * - `hero` 加在标题下面的附加信息（社区来源、更新提示），`notice` 加在预览清单上方。
 */
export function HobpackReview({
  inspect,
  restart,
  onDone,
  onCancel,
  cancelLabel,
  hero,
  notice,
  submitLabel,
  origin,
}: {
  inspect: HobpackInspectResult;
  restart: () => Promise<HobpackInspectResult | null>;
  onDone: (result: HobpackImportResult) => void;
  onCancel: () => void;
  cancelLabel?: string;
  hero?: ReactNode;
  notice?: ReactNode;
  submitLabel?: string;
  /** 市场安装来源：带给服务端，在同一个导入事务里写安装账本；本地文件导入不传。 */
  origin?: HobpackImportRequest["origin"];
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [planned, setPlanned] = useState(false);
  const [preview, setPreview] = useState<HobpackImportPreview>(inspect.preview);
  const [revision, setRevision] = useState(inspect.planRevision);
  const [members, setMembers] = useState<Record<string, MemberPick>>(() =>
    Object.fromEntries(inspect.preview.members.map((member) => [member.ref, { mode: member.suggestedMode === "reuse" ? "create" : member.suggestedMode } as MemberPick])),
  );
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [scripts, setScripts] = useState<Record<string, "retainDisabled" | "skip">>({});
  const [topics, setTopics] = useState<Record<string, boolean>>({});
  const [ruleKeep, setRuleKeep] = useState<Record<string, boolean>>({});
  const [instructionKeep, setInstructionKeep] = useState<Record<string, boolean>>({});
  const [memoryMerge, setMemoryMerge] = useState<Record<string, boolean>>({});
  const [texts, setTexts] = useState<Record<string, TextState>>(emptyTexts);
  const [openFiles, setOpenFiles] = useState<Record<string, boolean>>({});
  const revisionRef = useRef(inspect.planRevision);
  const recordRef = useRef<HobpackInspectResult>(inspect);
  const plannedKey = useRef("");
  const inFlight = useRef(false);

  /** 换了一份检查结果（计划过期后重来）：选择保留还是清空由调用场景决定。 */
  const apply = useCallback((next: HobpackInspectResult, reset: boolean) => {
    recordRef.current = next;
    revisionRef.current = next.planRevision;
    setRevision(next.planRevision);
    setPreview(next.preview);
    plannedKey.current = "";
    setPlanned(false);
    if (!reset) return;
    setMembers(Object.fromEntries(next.preview.members.map((member) => [member.ref, { mode: member.suggestedMode === "reuse" ? "create" : member.suggestedMode } as MemberPick])));
    // 技能默认全不选：要哪一个自己勾
    setPicked({});
    setScripts({});
    setTopics({});
    setRuleKeep({});
    setInstructionKeep({});
    setMemoryMerge({});
    setTexts(emptyTexts);
    setOpenFiles({});
  }, []);

  const choices = useMemo<HobpackChoices>(() => {
    return {
      members: preview.members.map((member) => {
        const pick = members[member.ref] ?? { mode: "create" as MemberMode };
        // 复用还没挑到助手时先按「新建」算：否则预览会多一条「要复用的助手不存在」，吓人
        if (pick.mode === "reuse" && !pick.existingId) return { ref: member.ref, mode: "create" as MemberMode };
        return { ref: member.ref, mode: pick.mode, ...(pick.mode === "reuse" && pick.existingId ? { existingAssistantId: pick.existingId } : {}) };
      }),
      skillChoices: preview.skills.map((skill) => ({ owner: skill.owner, name: skill.name, include: Boolean(picked[skillKey(skill)]) })),
      topicRefs: preview.topics.filter((topic) => topics[topic.ref]).map((topic) => topic.ref),
      memory: Object.fromEntries(preview.memory.filter((entry) => memoryMerge[entry.id] === true).map((entry) => [entry.id, true])),
    };
  }, [preview, members, picked, topics, memoryMerge]);
  const choicesKey = JSON.stringify(choices);
  const choicesRef = useRef<HobpackChoices>(choices);
  choicesRef.current = choices;

  /** 改过选择就重算一次预览（服务端要按新选择算写入项，版本会加一）。 */
  const flush = useCallback(async () => {
    const record = recordRef.current;
    const next = choicesRef.current;
    if (!record || !next || inFlight.current) return;
    const key = JSON.stringify(next);
    if (key === plannedKey.current) return;
    inFlight.current = true;
    setPlanning(true);
    try {
      const result = await hobpack.plan(record.importId, revisionRef.current, next);
      plannedKey.current = key;
      revisionRef.current = result.planRevision;
      setRevision(result.planRevision);
      setPreview(result.preview);
      setPlanned(true);
      setError("");
    } catch (failure) {
      if (isGone(failure)) {
        const fresh = await restart();
        if (fresh) apply(fresh, false);
        setError(fresh ? t("预览已经刷新，请再确认一次。") : packErrorText(failure));
      } else {
        setError(packErrorText(failure));
      }
    } finally {
      inFlight.current = false;
      setPlanning(false);
      // 请求期间又改过选择才再算一次；失败时不自动重试，免得一直打服务端
      const latest = choicesRef.current ? JSON.stringify(choicesRef.current) : "";
      if (latest && latest !== plannedKey.current && latest !== key) void flush();
    }
  }, [restart, apply]);

  useEffect(() => {
    const timer = window.setTimeout(() => void flush(), 240);
    return () => window.clearTimeout(timer);
  }, [choicesKey, flush]);

  const loadText = async (skill: HobpackSkillPlan, path: string) => {
    const full = skillFilePath(skill, path);
    if (openFiles[full]) {
      setOpenFiles((now) => ({ ...now, [full]: false }));
      return;
    }
    setOpenFiles((now) => ({ ...now, [full]: true }));
    if (texts[full]?.state === "ok") return;
    setTexts((now) => ({ ...now, [full]: { state: "loading" } }));
    try {
      const record = recordRef.current;
      if (!record) return;
      const file = await hobpack.file(record.importId, full);
      setTexts((now) => ({ ...now, [full]: { state: "ok", text: file.text } }));
    } catch (failure) {
      setTexts((now) => ({ ...now, [full]: { state: "error", error: packErrorText(failure) } }));
    }
  };

  const chosenSkills = useMemo(() => preview.skills.filter((skill) => picked[skillKey(skill)]), [preview, picked]);

  /** 没选完的地方：复用没挑助手、选中的技能里还有脚本没表态、一个助手都不导入。 */
  const problems = useMemo(() => {
    const list: string[] = [];
    const chosen = preview.members;
    if (chosen.length && chosen.every((member) => members[member.ref]?.mode === "skip")) list.push(t("至少要导入一个助手"));
    for (const member of chosen) {
      const pick = members[member.ref];
      if (pick?.mode === "reuse" && !pick.existingId) list.push(t("「{name}」还没选要复用哪个助手", { name: member.name }));
    }
    for (const skill of chosenSkills) {
      for (const script of skill.scripts) {
        if (!scripts[skillFilePath(skill, script.path)]) list.push(t("「{name}」的 {path} 还没选", { name: skill.name, path: script.path }));
      }
    }
    return list;
  }, [preview, members, chosenSkills, scripts]);

  const blocked = preview.issues.some((issue) => issue.severity === "block");
  const canSubmit = !planning && !busy && !blocked && !problems.length;

  const submit = async () => {
    const record = recordRef.current;
    if (!record) return;
    setBusy(true);
    setError("");
    const scriptDecisions: HobpackScriptDecision[] = [];
    for (const skill of chosenSkills) {
      for (const script of skill.scripts) {
        const path = skillFilePath(skill, script.path);
        const decision = scripts[path];
        if (decision) scriptDecisions.push({ path, sha256: script.sha256, decision });
      }
    }
    const decisions: HobpackConfigDecisions = {};
    const discardRules = Object.entries(ruleKeep).filter(([, keep]) => !keep).map(([key]) => key);
    const discardInstructions = Object.entries(instructionKeep).filter(([, keep]) => !keep).map(([key]) => key);
    if (discardRules.length) decisions.rules = Object.fromEntries(discardRules.map((key) => [key, "discard" as const]));
    if (discardInstructions.length) decisions.instructions = Object.fromEntries(discardInstructions.map((key) => [key, "discard" as const]));
    try {
      const imported = await hobpack.commit({
        importId: record.importId,
        expectedRevision: revision,
        packageSha256: preview.packageSha256,
        choices,
        scriptDecisions,
        ...(discardRules.length || discardInstructions.length ? { configDecisions: decisions } : {}),
        ...(origin ? { origin } : {}),
      });
      rememberSeen(preview.packageSha256, preview.name);
      onDone(imported);
    } catch (failure) {
      if (isGone(failure)) {
        const fresh = await restart();
        if (fresh) apply(fresh, false);
        setError(fresh ? t("计划已经刷新，请再确认一次再导入。") : packErrorText(failure));
      } else {
        setError(packErrorText(failure));
      }
    } finally {
      setBusy(false);
    }
  };

  const names = Object.fromEntries(preview.members.map((member) => [member.ref, member.name]));
  const seen = loadSeen()[preview.packageSha256];
  // 有脚本选了「不导入」的技能会被整份剔除，计数按剔除后的算，别和完成页对不上
  const keptSkills = chosenSkills.filter((skill) => !skill.scripts.some((script) => scripts[skillFilePath(skill, script.path)] === "skip"));
  const counts = [
    t("{n} 个助手", { n: preview.writeCount.assistants }),
    preview.kind === "group" ? t("{n} 个群", { n: preview.writeCount.groups }) : "",
    t("{n} 个技能", { n: keptSkills.length }),
    t("{n} 个脚本", { n: keptSkills.reduce((sum, skill) => sum + skill.scripts.length, 0) }),
    preview.memory.length ? t("{n} 条记忆", { n: preview.memory.length }) : "",
    preview.knowledgeCount ? t("{n} 篇知识", { n: preview.knowledgeCount }) : "",
    preview.topics.length ? t("{n} 个空话题", { n: preview.writeCount.topics }) : "",
  ].filter(Boolean);

  return (
    <div className="hobpack-page">
      <div className="hobpack-hero">
        <div className="hobpack-hero-top">
          <span className="hobpack-hero-name">{preview.name}</span>
          <span className="hobpack-kind">{packKindLabel(preview.kind)}</span>
        </div>
        <div className="hobpack-hero-meta">{[preview.author, `v${preview.version}`, t("{time}导出", { time: fmtWhen(preview.createdAt) })].filter(Boolean).join(" · ")}</div>
        {preview.description ? <div className="hobpack-hero-desc">{preview.description}</div> : null}
        {hero}
      </div>

      {notice}

      <div className="hobpack-warn big" role="note">
        <Icon name="lock" size={16} />
        <div>
          <div className="hobpack-warn-title">{t("导入后默认停用")}</div>
          <div>{t("技能放进隔离区、不写技能索引，技能列表里看不到，也不会自动运行任何脚本；助手建出来时「执行 / 写文件 / 生成图片」三项能力都是关的，要用再自己打开。")}</div>
        </div>
      </div>

      <section className="hobpack-section">
        <h2>
          {t("将创建")}
          {planning ? <Icon name="spin" size={13} className="spin" /> : null}
        </h2>
        <div className="hobpack-counts">{planned ? counts.join(" · ") : <span className="hobpack-skel-line w40" />}</div>
      </section>

      {seen ? (
        <div className="hobpack-warn">
          <Icon name="info" size={15} />
          <span>{t("这个包你在 {time} 导入过；再导入会再建一份（同名助手会自动加编号）。", { time: fmtWhen(seen.at) })}</span>
        </div>
      ) : null}

      {preview.memory.length ? (
        <section className="hobpack-section">
          <h2>{t("记忆")} <span className="hobpack-count">{t("默认全部放入助手专属文件；勾选后逐条并入本机全局记忆。")}</span></h2>
          <div className="hobpack-memory">
            {preview.memory.map((entry) => (
              <label className="hobpack-memory-row" key={entry.id}>
                <input type="checkbox" checked={memoryMerge[entry.id] === true} onChange={(event) => setMemoryMerge((now) => ({ ...now, [entry.id]: event.target.checked }))} />
                <span className="hobpack-memory-text">{entry.text.slice(0, 180)}{entry.chars > 180 ? "…" : ""}</span>
                <span className="hobpack-count">{t("{n} 字", { n: entry.chars })}</span>
              </label>
            ))}
          </div>
        </section>
      ) : null}

      {preview.knowledge.length ? (
        <section className="hobpack-section">
          <h2>{t("知识库")} <span className="hobpack-count">{t("{n} 篇知识", { n: preview.knowledge.length })}</span></h2>
          <div className="hobpack-note">{t("这些文本资料会存进本机知识库，归到导入后的助手名下；同名知识库会复用。")}</div>
          <div className="hobpack-memory">
            {preview.knowledge.map((item, index) => (
              <div className="hobpack-memory-row" key={`${index}:${item.name}`}>
                <span className="hobpack-memory-text">{item.name}</span>
                <span className="hobpack-count">{[item.collection, t("{n} 字", { n: item.chars })].filter(Boolean).join(" · ")}</span>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <HobpackIssues issues={preview.issues} />

      <section className="hobpack-section">
        <h2>{preview.kind === "group" ? t("成员") : t("助手")}</h2>
        <div className="hobpack-members">
          {preview.members.map((member) => {
            const pick = members[member.ref] ?? { mode: "create" as MemberMode };
            const modes: { value: MemberMode; label: string; disabled?: boolean }[] = preview.kind === "group"
              ? [
                  { value: "create", label: t("新建") },
                  { value: "copy", label: t("另存为副本") },
                  { value: "reuse", label: t("复用现有助手") },
                  { value: "skip", label: t("跳过"), disabled: member.isOwner },
                ]
              : [
                  { value: "create", label: t("新建") },
                  { value: "copy", label: t("另存为副本") },
                  { value: "skip", label: t("跳过") },
                ];
            return (
              <div className="hobpack-member" key={member.ref}>
                <div className="hobpack-member-main">
                  <div className="hobpack-member-name">
                    {member.name}
                    {member.isOwner && preview.kind === "group" ? <span className="hobpack-tag">{t("群主")}</span> : null}
                  </div>
                  <div className="hobpack-member-sub">
                    {[
                      member.duty,
                      pick.mode !== "skip" && member.suggestedName !== member.name ? t("将创建为「{name}」", { name: member.suggestedName }) : "",
                      member.nameConflict && pick.mode !== "reuse" ? t("与已有助手同名") : "",
                    ].filter(Boolean).join(" · ")}
                  </div>
                </div>
                <Select
                  value={pick.mode}
                  aria-label={t("导入方式")}
                  onChange={(value) => setMembers((now) => ({ ...now, [member.ref]: { ...pick, mode: value as MemberMode } }))}
                  options={modes.map((mode) => ({ value: mode.value, label: mode.label, disabled: mode.disabled }))}
                />
                {pick.mode === "reuse" ? (
                  <Select
                    value={pick.existingId ?? ""}
                    aria-label={t("复用哪个助手")}
                    onChange={(value) => setMembers((now) => ({ ...now, [member.ref]: { mode: "reuse", existingId: value } }))}
                    options={[
                      { value: "", label: t("选一个助手"), disabled: true },
                      ...member.reuseCandidates.map((candidate) => ({ value: candidate.id, label: candidate.name })),
                    ]}
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      </section>

      <section className="hobpack-section">
        <h2>
          {t("技能")}
          <span className="hobpack-count">{t("默认都不导入")}</span>
        </h2>
        {preview.skills.length ? preview.skills.map((skill) => {
          const key = skillKey(skill);
          const included = Boolean(picked[key]);
          const skipped = skill.scripts.some((script) => scripts[skillFilePath(skill, script.path)] === "skip");
          return (
            <div className={`hobpack-skill${included ? " on" : ""}`} key={key}>
              <div className="hobpack-skill-head">
                <label className="hobpack-skill-label">
                  <input
                    type="checkbox"
                    checked={included}
                    onChange={(event) => setPicked((now) => ({ ...now, [key]: event.target.checked }))}
                  />
                  <span className="hobpack-skill-text">
                    <span className="hobpack-skill-name">{skill.title || skill.name}</span>
                    <span className="hobpack-skill-sub">
                      {[skill.name, fmtBytes(skill.sizeBytes), skill.scripts.length ? t("{n} 个脚本", { n: skill.scripts.length }) : "", skill.sameName.general ? t("与本机通用技能同名") : ""].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                </label>
                {included ? null : (
                  <button
                    type="button"
                    className="hobpack-link"
                    onClick={() => setOpenFiles((now) => ({ ...now, [`skill:${key}`]: !now[`skill:${key}`] }))}
                  >
                    {openFiles[`skill:${key}`] ? t("收起文件") : t("看文件")}
                  </button>
                )}
              </div>
              {skill.description ? <div className="hobpack-skill-desc">{skill.description}</div> : null}
              {included || openFiles[`skill:${key}`] ? (
                <div className="hobpack-files">
                  {skipped ? <div className="hobpack-warn">{t("有脚本选了「不导入」：整份技能会被跳过。")}</div> : null}
                  {skill.files.map((file) => {
                    const path = skillFilePath(skill, file.path);
                    const script = isScript(skill, file.path);
                    const decision = scripts[path];
                    const text = texts[path];
                    return (
                      <div className="hobpack-file" key={file.path}>
                        <div className="hobpack-file-row">
                          <span className={`hobpack-file-path${script ? " script" : ""}`}>{file.path}</span>
                          <span className="hobpack-file-size">{fmtBytes(file.size)}</span>
                          <button type="button" className="hobpack-link" onClick={() => void loadText(skill, file.path)}>
                            {openFiles[path] ? t("收起") : t("查看")}
                          </button>
                          {script ? (
                            <span className="hobpack-choice" role="group" aria-label={t("这个脚本怎么处理")}>
                              <button
                                type="button"
                                className={decision === "retainDisabled" ? "on" : ""}
                                aria-pressed={decision === "retainDisabled"}
                                onClick={() => setScripts((now) => ({ ...now, [path]: "retainDisabled" }))}
                              >
                                {t("仅存放，保持禁用")}
                              </button>
                              <button
                                type="button"
                                className={decision === "skip" ? "on" : ""}
                                aria-pressed={decision === "skip"}
                                onClick={() => setScripts((now) => ({ ...now, [path]: "skip" }))}
                              >
                                {t("不导入")}
                              </button>
                            </span>
                          ) : null}
                        </div>
                        {openFiles[path] ? (
                          text?.state === "ok" ? <pre className="hobpack-code">{text.text}</pre>
                            : text?.state === "error" ? <div className="badline" role="alert">{text.error}</div>
                            : <div className="hobpack-note">{t("正在读取…")}</div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        }) : <div className="hobpack-note">{t("这个包里没有技能。")}</div>}
      </section>

      {preview.topics.length ? (
        <section className="hobpack-section">
          <h2>{t("话题模板")}<span className="hobpack-count">{t("默认都不选")}</span></h2>
          <div className="hobpack-topics">
            {preview.topics.map((topic) => (
              <label className="hobpack-topic" key={topic.ref}>
                <input
                  type="checkbox"
                  checked={Boolean(topics[topic.ref])}
                  onChange={(event) => setTopics((now) => ({ ...now, [topic.ref]: event.target.checked }))}
                />
                {topic.name}
              </label>
            ))}
          </div>
          <div className="hobpack-note">{t("勾选后生成空话题，不带原来的消息。")}</div>
        </section>
      ) : null}

      {preview.rules.length || preview.instructions.length ? (
        <section className="hobpack-section">
          <Disclosure
            label={t("规则与提示词")}
            count={t("{n} 条", { n: preview.rules.length + preview.instructions.length })}
            open={Boolean(openFiles["rules"])}
            onToggle={() => setOpenFiles((now) => ({ ...now, rules: !now.rules }))}
          >
            <div className="hobpack-note">{t("默认全部接受；不要的点「舍弃」。")}</div>
            {preview.instructions.map((instruction) => {
              const key = instruction.owner;
              const keep = instructionKeep[key] ?? true;
              return (
                <div className={`hobpack-config${keep ? "" : " off"}`} key={`i-${key}`}>
                  <div className="hobpack-config-head">
                    <span>{t("{owner} · 补充提示词", { owner: ownerLabel(instruction.owner, names) })}</span>
                    <span className="hobpack-choice">
                      <button type="button" className={keep ? "on" : ""} aria-pressed={keep} onClick={() => setInstructionKeep((now) => ({ ...now, [key]: true }))}>{t("接受")}</button>
                      <button type="button" className={keep ? "" : "on"} aria-pressed={!keep} onClick={() => setInstructionKeep((now) => ({ ...now, [key]: false }))}>{t("舍弃")}</button>
                    </span>
                  </div>
                  <div className="hobpack-config-text">{instruction.text}</div>
                </div>
              );
            })}
            {preview.rules.map((rule) => {
              const key = `${rule.owner}/${rule.ref}`;
              const keep = ruleKeep[key] ?? true;
              return (
                <div className={`hobpack-config${keep ? "" : " off"}`} key={key}>
                  <div className="hobpack-config-head">
                    <span>{ownerLabel(rule.owner, names)}</span>
                    <span className="hobpack-choice">
                      <button type="button" className={keep ? "on" : ""} aria-pressed={keep} onClick={() => setRuleKeep((now) => ({ ...now, [key]: true }))}>{t("接受")}</button>
                      <button type="button" className={keep ? "" : "on"} aria-pressed={!keep} onClick={() => setRuleKeep((now) => ({ ...now, [key]: false }))}>{t("舍弃")}</button>
                    </span>
                  </div>
                  <div className="hobpack-config-text">{rule.text}</div>
                </div>
              );
            })}
          </Disclosure>
        </section>
      ) : null}

      {error ? <div className="badline" role="alert">{error}</div> : null}

      <div className="hobpack-submit">
        <button type="button" className="hob-btn" onClick={onCancel}>{cancelLabel ?? t("取消")}</button>
        <button type="button" className="hob-btn hob-btn-primary" disabled={!canSubmit} onClick={() => void submit()}>
          {busy ? <Icon name="spin" size={14} className="spin" /> : null}
          {submitLabel ?? t("确认导入")}
        </button>
      </div>
      {problems.length ? (
        <div className="hobpack-note" role="status">
          <div>{t("还有 {n} 项没有选完", { n: problems.length })}</div>
          <ul className="hobpack-problems">
            {problems.slice(0, 4).map((problem, index) => <li key={`${index}:${problem}`}>{problem}</li>)}
          </ul>
          {problems.length > 4 ? <div>{t("还有 {n} 项", { n: problems.length - 4 })}</div> : null}
        </div>
      ) : null}
    </div>
  );
}
