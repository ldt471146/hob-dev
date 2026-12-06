// 导入本地 .hobpack：选文件 / 拖进来 → 检查（dry-run）→ 逐项确认 → 写入 → 完成。
// 界面照 /root/hob-community-ui.md 的安装流程第 2–4 步；文件在本机，所以没有「下载」那一步。
// 两条硬规则写在最显眼的位置：技能默认一个都不导入、导入后一律停用。
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from "react";
import { t } from "../../../shared/i18n.ts";
import { HOBPACK_MAX_BYTES, type HobpackChoices, type HobpackConfigDecisions, type HobpackImportPreview, type HobpackImportResult, type HobpackInspectResult, type HobpackScriptDecision, type HobpackSkillPlan } from "../../../shared/hobpack.ts";
import { ApiError, hobpack } from "../api.ts";
import { Icon } from "../icons.tsx";
import { fmtBytes, fmtWhen } from "../util.ts";
import { openGroup, select } from "../store.ts";
import { Disclosure } from "./Disclosure.tsx";
import { HobpackIssues } from "./HobpackIssues.tsx";
import { Select } from "./Select.tsx";
import { ownerLabel, packErrorText, packKindLabel, skillFilePath, skillKey } from "./hobpack-meta.ts";
import "./hobpack.css";

type Stage = "pick" | "reading" | "preview" | "done";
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

export function HobpackImport() {
  const [stage, setStage] = useState<Stage>("pick");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [planned, setPlanned] = useState(false);
  const [over, setOver] = useState(false);
  const [inspect, setInspect] = useState<HobpackInspectResult | null>(null);
  const [preview, setPreview] = useState<HobpackImportPreview | null>(null);
  const [revision, setRevision] = useState(0);
  const [members, setMembers] = useState<Record<string, MemberPick>>({});
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [scripts, setScripts] = useState<Record<string, "retainDisabled" | "skip">>({});
  const [topics, setTopics] = useState<Record<string, boolean>>({});
  const [ruleKeep, setRuleKeep] = useState<Record<string, boolean>>({});
  const [instructionKeep, setInstructionKeep] = useState<Record<string, boolean>>({});
  const [texts, setTexts] = useState<Record<string, TextState>>(emptyTexts);
  const [openFiles, setOpenFiles] = useState<Record<string, boolean>>({});
  const [result, setResult] = useState<HobpackImportResult | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const fileRef = useRef<File | null>(null);
  const revisionRef = useRef(0);
  const inspectRef = useRef<HobpackInspectResult | null>(null);
  const plannedKey = useRef("");
  const inFlight = useRef(false);

  const apply = (next: HobpackInspectResult, reset: boolean) => {
    inspectRef.current = next;
    revisionRef.current = next.planRevision;
    setInspect(next);
    setPreview(next.preview);
    setRevision(next.planRevision);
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
    setTexts(emptyTexts);
    setOpenFiles({});
  };

  const read = async (file: File) => {
    if (file.size > HOBPACK_MAX_BYTES) {
      setError(t("这个文件 {size}，超过 10 MB 上限。", { size: fmtBytes(file.size) }));
      setStage("pick");
      return;
    }
    fileRef.current = file;
    setError("");
    setStage("reading");
    try {
      const bytes = await file.arrayBuffer();
      apply(await hobpack.inspect(bytes), true);
      setStage("preview");
    } catch (failure) {
      setError(packErrorText(failure));
      setStage("pick");
    }
  };

  /** 计划过期（改过选择 / 服务重启）时把同一个文件再传一次，拿到新的 importId 和版本。 */
  const restart = async (): Promise<boolean> => {
    const file = fileRef.current;
    if (!file) return false;
    try {
      apply(await hobpack.inspect(await file.arrayBuffer()), false);
      return true;
    } catch (failure) {
      setError(packErrorText(failure));
      return false;
    }
  };

  const choices = useMemo<HobpackChoices | null>(() => {
    if (!preview) return null;
    return {
      members: preview.members.map((member) => {
        const pick = members[member.ref] ?? { mode: "create" as MemberMode };
        // 复用还没挑到助手时先按「新建」算：否则预览会多一条「要复用的助手不存在」，吓人
        if (pick.mode === "reuse" && !pick.existingId) return { ref: member.ref, mode: "create" as MemberMode };
        return { ref: member.ref, mode: pick.mode, ...(pick.mode === "reuse" && pick.existingId ? { existingAssistantId: pick.existingId } : {}) };
      }),
      skillChoices: preview.skills.map((skill) => ({ owner: skill.owner, name: skill.name, include: Boolean(picked[skillKey(skill)]) })),
      topicRefs: preview.topics.filter((topic) => topics[topic.ref]).map((topic) => topic.ref),
    };
  }, [preview, members, picked, topics]);
  const choicesKey = choices ? JSON.stringify(choices) : "";
  const choicesRef = useRef<HobpackChoices | null>(null);
  choicesRef.current = choices;

  /** 改过选择就重算一次预览（服务端要按新选择算写入项，版本会加一）。 */
  const flush = useCallback(async () => {
    const record = inspectRef.current;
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
  }, []);

  useEffect(() => {
    if (stage !== "preview" || !inspect) return;
    const timer = window.setTimeout(() => void flush(), 240);
    return () => window.clearTimeout(timer);
  }, [choicesKey, stage, inspect, flush]);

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
      const record = inspectRef.current;
      if (!record) return;
      const file = await hobpack.file(record.importId, full);
      setTexts((now) => ({ ...now, [full]: { state: "ok", text: file.text } }));
    } catch (failure) {
      setTexts((now) => ({ ...now, [full]: { state: "error", error: packErrorText(failure) } }));
    }
  };

  const chosenSkills = useMemo(() => (preview?.skills ?? []).filter((skill) => picked[skillKey(skill)]), [preview, picked]);

  /** 没选完的地方：复用没挑助手、选中的技能里还有脚本没表态、一个助手都不导入。 */
  const problems = useMemo(() => {
    const list: string[] = [];
    const chosen = preview?.members ?? [];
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

  const blocked = Boolean(preview?.issues.some((issue) => issue.severity === "block"));
  const canSubmit = Boolean(preview && !planning && !busy && !blocked && !problems.length);

  const submit = async () => {
    const record = inspectRef.current;
    if (!record || !preview || !choices) return;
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
      });
      rememberSeen(preview.packageSha256, preview.name);
      setResult(imported);
      setStage("done");
    } catch (failure) {
      if (isGone(failure)) {
        const fresh = await restart();
        setError(fresh ? t("计划已经刷新，请再确认一次再导入。") : packErrorText(failure));
      } else {
        setError(packErrorText(failure));
      }
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    fileRef.current = null;
    inspectRef.current = null;
    plannedKey.current = "";
    revisionRef.current = 0;
    setInspect(null);
    setPreview(null);
    setResult(null);
    setError("");
    setStage("pick");
  };

  const goView = () => {
    if (result?.group) { void openGroup(result.group.id); return; }
    const first = result?.assistants[0];
    if (first) { void select(first.id); return; }
    reset();
  };

  if (stage === "done" && result) {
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
          <button className="hob-btn" onClick={reset}>{t("再导入一个")}</button>
        </div>
      </div>
    );
  }

  if (stage === "reading") {
    return (
      <div className="hobpack-page">
        <div className="hobpack-skeleton" aria-busy="true">
          <span className="hobpack-skel-line w60" />
          <span className="hobpack-skel-line w90" />
          <span className="hobpack-skel-line w75" />
        </div>
        <div className="hobpack-note">{t("正在检查这个包：结构、哈希、脚本和敏感内容…")}</div>
      </div>
    );
  }

  if (stage !== "preview" || !preview) {
    const drop = (event: ReactDragEvent) => { event.preventDefault(); dragDepth.current = 0; setOver(false); };
    return (
      <div className="hobpack-page">
        <div
          className={`hobpack-drop${over ? " over" : ""}`}
          onDragEnter={(event) => {
            if (!event.dataTransfer.types.includes("Files")) return;
            dragDepth.current += 1;
            setOver(true);
          }}
          onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setOver(false); }}
          onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; } }}
          onDrop={(event) => {
            drop(event);
            const file = event.dataTransfer.files?.[0];
            if (file) void read(file);
          }}
        >
          <Icon name="dl" size={22} />
          <div className="hobpack-drop-title">{t("把 .hobpack 文件拖到这里")}</div>
          <div className="hobpack-drop-sub">{t("或者点下面的按钮选一个文件，最大 10 MB。")}</div>
          <button type="button" className="hob-btn hob-btn-primary" onClick={() => input.current?.click()}>{t("选择文件")}</button>
          <input
            ref={input}
            type="file"
            accept=".hobpack,application/zip"
            className="hobpack-file"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void read(file);
            }}
          />
        </div>
        {error ? <div className="badline" role="alert">{error}</div> : null}
        <div className="hobpack-note">{t("导入后一律停用：技能进隔离区，助手的能力默认关闭，不会自动运行任何脚本。")}</div>
        <div className="hobpack-note">{t("要导出：助手或群的「⋯」菜单里点「导出为 .hobpack」。")}</div>
      </div>
    );
  }

  const names = Object.fromEntries(preview.members.map((member) => [member.ref, member.name]));
  const seen = loadSeen()[preview.packageSha256];
  // 有脚本选了「不导入」的技能会被整份剔除，计数按剔除后的算，别和完成页对不上
  const keptSkills = chosenSkills.filter((skill) => !skill.scripts.some((script) => scripts[skillFilePath(skill, script.path)] === "skip"));
  const counts = [
    t("{n} 个助手", { n: preview.writeCount.assistants }),
    preview.kind === "group" ? t("{n} 个群", { n: preview.writeCount.groups }) : "",
    t("{n} 个技能", { n: keptSkills.length }),
    t("{n} 个脚本", { n: keptSkills.reduce((sum, skill) => sum + skill.scripts.length, 0) }),
    preview.topics.length ? t("{n} 个空话题", { n: preview.writeCount.topics }) : "",
  ].filter(Boolean);

  return (
    <div className="hobpack-page">
      <button type="button" className="plugin-back-link" onClick={reset}><Icon name="left" size={15} />{t("换一个文件")}</button>

      <div className="hobpack-hero">
        <div className="hobpack-hero-top">
          <span className="hobpack-hero-name">{preview.name}</span>
          <span className="hobpack-kind">{packKindLabel(preview.kind)}</span>
        </div>
        <div className="hobpack-hero-meta">{[preview.author, `v${preview.version}`, t("{time}导出", { time: fmtWhen(preview.createdAt) })].filter(Boolean).join(" · ")}</div>
        {preview.description ? <div className="hobpack-hero-desc">{preview.description}</div> : null}
      </div>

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
        <button type="button" className="hob-btn" onClick={reset}>{t("取消")}</button>
        <button type="button" className="hob-btn hob-btn-primary" disabled={!canSubmit} onClick={() => void submit()}>
          {busy ? <Icon name="spin" size={14} className="spin" /> : null}
          {t("确认导入")}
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
