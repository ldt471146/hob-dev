// 设置 → 模型「总览」：把全局、助手、群、成员、话题上的模型选择摊平成一张表，行内直接改；
// 表上方是一键换站：选从哪个站换到哪个站，先看预览（每处对应哪个模型），确认后一次改完，改前留快照可撤回。
// 全部走现有接口：PUT /api/settings、PATCH /api/assistants/:id、PATCH /api/groups/:id、
// PATCH /api/groups/:id/members/:aid/models、PUT /api/assistants/:id/topics/:tid/config。
import { useEffect, useMemo, useState } from "react";
import { t } from "../../../../shared/i18n.ts";
import { thinkingText } from "../../../../shared/thinking.ts";
import type { Assistant, ModelPick, ModelSettings, ModelsView } from "../../../../shared/types.ts";
import { BrandIcon, brandForRef } from "../../brand-icons.tsx";
import { Icon } from "../../icons.tsx";
import { fitThinking, modelLabel, providerLabel, splitRef, thinkingLevels } from "../../model-list.ts";
import {
  buildOverview,
  planSwitch,
  remapRoster,
  rowPath,
  type ModelRole,
  type ModelTarget,
  type OverviewKind,
  type OverviewRow,
  type SwitchRow,
} from "../../model-overview.ts";
import {
  closeSettings,
  loadModels,
  openAssistant,
  openAssistantTopic,
  openGroup,
  patchAssistant,
  patchAssistantTopicConfig,
  patchGroup,
  patchGroupMemberModels,
  saveSettings,
  setNotice,
  useApp,
} from "../../store.ts";
import { Group, PageHead } from "../SettingsParts.tsx";
import { Select } from "../Select.tsx";

/** 换站前的快照：存在 localStorage，刷新页面后还能撤回。 */
const SNAPSHOT_KEY = "hob.model-switch-snapshot";
const SUGGEST_OFF = "__suggest_off__";

interface SwitchSnapshot {
  at: string;
  from: string;
  to: string;
  models: ModelSettings;
  /** 换之前这些助手的 models（allowed 跟着换过，撤回时要原样写回） */
  assistants: Record<string, Assistant["models"]>;
  entries: { target: ModelTarget; before: ModelPick | null }[];
}

function readSnapshot(): SwitchSnapshot | null {
  try {
    const raw = localStorage.getItem(SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SwitchSnapshot;
    return parsed && parsed.models && Array.isArray(parsed.entries) ? parsed : null;
  } catch {
    return null;
  }
}

function writeSnapshot(snapshot: SwitchSnapshot | null) {
  if (snapshot) localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(snapshot));
  else localStorage.removeItem(SNAPSHOT_KEY);
}

/** 一行写回哪里：用现有接口，串行调用。返回错误文字，成功是 null。 */
async function writeTarget(target: ModelTarget, pick: ModelPick | null, assistants: readonly Assistant[]): Promise<string | null> {
  switch (target.kind) {
    case "global": {
      if (target.role === "suggest") return (await saveSettings({ models: { suggest: pick } })) ? null : t("保存失败");
      if (!pick) return t("全局模型不能为空");
      return (await saveSettings({ models: { [target.role]: pick } })) ? null : t("保存失败");
    }
    case "assistant": {
      const assistant = assistants.find((item) => item.id === target.id);
      const models: NonNullable<Assistant["models"]> = { ...(assistant?.models ?? {}) };
      if (pick) models[target.role] = pick;
      else delete models[target.role];
      return patchAssistant(target.id, { models });
    }
    case "group":
      return patchGroup(target.id, { models: { [target.role]: pick } });
    case "groupMember":
      return patchGroupMemberModels(target.groupId, target.assistantId, { work: pick });
    case "groupTopic":
      return patchGroup(target.topicId, { models: { [target.role]: pick } });
    case "groupTopicMember":
      return patchGroupMemberModels(target.topicId, target.assistantId, { work: pick });
    case "assistantTopic":
      return patchAssistantTopicConfig(target.assistantId, target.topicId, { models: { [target.role]: pick } });
  }
}

function roleText(role: ModelRole): string {
  return role === "conversation" ? t("对话") : role === "work" ? t("任务") : t("推荐提问");
}

function kindText(kind: OverviewKind): string {
  switch (kind) {
    case "global": return t("全局");
    case "assistant": return t("助手");
    case "group": return t("群");
    case "groupMember": return t("群成员");
    case "groupTopic": return t("群话题");
    case "groupTopicMember": return t("话题成员");
    case "assistantTopic": return t("话题");
  }
}

function jumpTo(row: OverviewRow) {
  closeSettings();
  switch (row.target.kind) {
    case "assistant": openAssistant(row.target.id); break;
    case "group": openGroup(row.target.id); break;
    case "groupMember": openGroup(row.target.groupId); break;
    case "groupTopic": openGroup(row.target.topicId); break;
    case "groupTopicMember": openGroup(row.target.topicId); break;
    case "assistantTopic": openAssistantTopic(row.target.assistantId, row.target.topicId); break;
    case "global": break;
  }
}

export function ModelsOverview({ narrow }: { narrow: boolean }) {
  const s = useApp();
  const settings = s.settings.settings.models;
  const providers = s.settings.settings.providers;
  const [view, setView] = useState<ModelsView | null>(null);
  const [query, setQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState<"" | "own" | "inherit">("");
  const [selected, setSelected] = useState<string[]>([]);
  const [batchRef, setBatchRef] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fromProvider, setFromProvider] = useState("");
  const [toProvider, setToProvider] = useState("");
  const [preview, setPreview] = useState<{ from: string; to: string; rows: SwitchRow[] } | null>(null);
  const [overrides, setOverrides] = useState<Record<string, string | null>>({});
  const [snapshot, setSnapshot] = useState<SwitchSnapshot | null>(() => readSnapshot());

  useEffect(() => {
    void loadModels().then(setView);
  }, []);

  const models = view?.models ?? [];
  const label = (ref: string) => modelLabel(ref, models, providers);
  const infoOf = (ref: string) => models.find((model) => model.ref === ref);

  const rows = useMemo(
    () => buildOverview({ settings, assistants: s.assistants, groups: s.groups, assistantTopics: s.assistantTopics ?? [] }),
    [settings, s.assistants, s.groups, s.assistantTopics],
  );

  /** 站：名单里出现过的服务商，按出现的顺序。 */
  const stations = useMemo(() => {
    const seen: string[] = [];
    for (const entry of settings.roster) {
      const provider = splitRef(entry.ref).provider;
      if (provider && !seen.includes(provider)) seen.push(provider);
    }
    return seen;
  }, [settings.roster]);

  const q = query.trim().toLowerCase();
  const visible = rows.filter((row) => {
    const ref = row.pick?.ref ?? row.inherited?.ref ?? "";
    if (providerFilter && splitRef(ref).provider !== providerFilter) return false;
    if (sourceFilter === "own" && !row.pick) return false;
    if (sourceFilter === "inherit" && row.pick) return false;
    if (!q) return true;
    const hay = `${rowPath(row)} ${kindText(row.kind)} ${roleText(row.role)} ${row.pick?.ref ?? ""} ${row.inherited?.ref ?? ""}`.toLowerCase();
    return hay.includes(q);
  });
  const allVisibleSelected = visible.length > 0 && visible.every((row) => selected.includes(row.key));

  /** 来源这一列只写「从哪来」；实际生效的模型在「模型」那一列。 */
  const sourceText = (row: OverviewRow): string => {
    if (row.pick) return t("自己设的");
    if (row.inheritFrom === "global") return t("跟随全局");
    if (row.inheritFrom === "assistant") return t("跟随助手");
    if (row.inheritFrom === "group") return t("跟随群");
    if (row.inheritFrom === "members") return t("跟随各成员");
    if (row.inheritFrom === "conversation") return t("跟随对话模型");
    return t("跟随上级");
  };

  /** 写一处；suggest 那行 ""=跟随对话、SUGGEST_OFF=关闭。 */
  const save = async (row: OverviewRow, ref: string, thinking?: string) => {
    setError(null);
    setBusy(true);
    try {
      let pick: ModelPick | null;
      if (row.kind === "global" && row.role === "suggest") {
        pick = ref === SUGGEST_OFF ? null : ref ? { ref, thinking: fitThinking(infoOf(ref), (thinking ?? row.pick?.thinking ?? "off") as ModelPick["thinking"]) } : { ref: "", thinking: "off" };
      } else if (!ref) {
        pick = null;
      } else {
        const wants = (thinking ?? row.pick?.thinking ?? row.inherited?.thinking ?? "off") as ModelPick["thinking"];
        pick = { ref, thinking: fitThinking(infoOf(ref), wants) };
      }
      const failure = await writeTarget(row.target, pick, s.assistants);
      if (failure) setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const applyBatch = async () => {
    if (!batchRef || !selected.length) return;
    setBusy(true);
    setError(null);
    const targets = rows.filter((row) => selected.includes(row.key));
    try {
      for (const row of targets) {
        if (row.kind === "global" && row.role === "suggest") continue;
        const wants = (row.pick?.thinking ?? row.inherited?.thinking ?? "off") as ModelPick["thinking"];
        const failure = await writeTarget(row.target, { ref: batchRef, thinking: fitThinking(infoOf(batchRef), wants) }, s.assistants);
        if (failure) {
          setError(failure);
          return;
        }
      }
      setSelected([]);
      setBatchRef("");
      setNotice(t("已把 {n} 处设为同一个模型", { n: targets.length }));
    } finally {
      setBusy(false);
    }
  };

  /** 预览：算一遍每处换到目标站的哪个模型。助手限定了可用模型的，按换过以后的名单再算一遍。 */
  /** 算一遍从 from 换到 to：手选过的（ov）算在里面，按钮数和真正执行的都按这份走。 */
  const planFor = (from: string, to: string, ov: Record<string, string | null>): SwitchRow[] => {
    const candidates = models.filter((model) => model.provider === to);
    const base = planSwitch({ rows, fromProvider: from, candidates, sourceModels: models, overrides: ov });
    const mapping = new Map(base.filter((item) => item.to).map((item) => [item.from.ref, item.to!]));
    // 助手话题里的任务模型只能取这个助手允许的模型：按换过以后的 allowed 再算一遍
    const restrict = (row: OverviewRow) => {
      const target = row.target;
      if (target.kind !== "assistantTopic") return undefined;
      const allowed = s.assistants.find((item) => item.id === target.assistantId)?.models?.allowed;
      if (!allowed?.length) return undefined;
      return allowed.map((ref) => mapping.get(ref) ?? ref);
    };
    return planSwitch({ rows, fromProvider: from, candidates, sourceModels: models, overrides: ov, restrict });
  };

  const buildPreview = () => {
    if (!fromProvider || !toProvider || fromProvider === toProvider) return;
    setPreview({ from: fromProvider, to: toProvider, rows: planFor(fromProvider, toProvider, overrides) });
  };

  /** 预览里手选 / 跳过：重算这一份计划，按钮上的处数和执行时的内容跟着变。 */
  const pickInPreview = (key: string, next: string) => {
    const ov = { ...overrides, [key]: next };
    setOverrides(ov);
    setPreview((current) => (current ? { ...current, rows: planFor(current.from, current.to, ov) } : current));
  };

  const runSwitch = async () => {
    if (!preview) return;
    const plan = preview.rows.filter((item) => item.to);
    if (!plan.length) return;
    const skipped = preview.rows.length - plan.length;
    const mapping = new Map(plan.map((item) => [item.from.ref, item.to!]));
    const before: SwitchSnapshot = {
      at: new Date().toISOString(),
      from: preview.from,
      to: preview.to,
      models: settings,
      assistants: Object.fromEntries(
        s.assistants.filter((assistant) => assistant.models?.allowed?.length).map((assistant) => [assistant.id, assistant.models]),
      ),
      entries: plan.map((item) => ({ target: item.row.target, before: item.from })),
    };
    setBusy(true);
    setError(null);
    writeSnapshot(before);
    setSnapshot(before);
    try {
      // 1. 名单和全局默认：新模型先进名单，后面改助手、群时才过得了校验
      const conv = mapping.get(settings.conversation.ref);
      const work = mapping.get(settings.work.ref);
      const suggest = settings.suggest ? mapping.get(settings.suggest.ref) ?? settings.suggest.ref : undefined;
      const patch: Partial<ModelSettings> = { roster: remapRoster(settings.roster, mapping) };
      if (conv) patch.conversation = { ref: conv, thinking: fitThinking(infoOf(conv), settings.conversation.thinking) };
      if (work) patch.work = { ref: work, thinking: fitThinking(infoOf(work), settings.work.thinking) };
      if (settings.suggest !== undefined) {
        patch.suggest = suggest ? { ref: suggest, thinking: fitThinking(infoOf(suggest), settings.suggest?.thinking ?? "off") } : settings.suggest;
      }
      if (!(await saveSettings({ models: patch })) && !(await saveSettings({ models: patch }))) {
        setError(t("保存名单失败，换站没有执行"));
        writeSnapshot(null);
        setSnapshot(null);
        return;
      }
      // 2. 助手的可用模型跟着换（不然话题里的任务模型过不了校验）
      for (const assistant of s.assistants) {
        const allowed = assistant.models?.allowed;
        if (!allowed?.length) continue;
        const next = allowed.map((ref) => mapping.get(ref) ?? ref);
        if (next.join() === allowed.join()) continue;
        await patchAssistant(assistant.id, { models: { ...assistant.models, allowed: next } });
      }
      // 3. 每一处，串行；失败重试一次
      let failed = 0;
      for (const item of plan) {
        const pick: ModelPick = { ref: item.to!, thinking: fitThinking(infoOf(item.to!), item.from.thinking) };
        let failure = await writeTarget(item.row.target, pick, s.assistants);
        if (failure) failure = await writeTarget(item.row.target, pick, s.assistants);
        if (failure) {
          failed += 1;
          setError(t("「{where}」没换成：{error}", { where: rowPath(item.row), error: failure }));
        }
      }
      setNotice(
        failed
          ? t("换到「{to}」：{n} 处，{failed} 处失败", { to: providerLabel(preview.to, providers), n: plan.length, failed })
          : t("已换到「{to}」：改了 {n} 处，跳过 {k} 处", { to: providerLabel(preview.to, providers), n: plan.length, k: skipped }),
      );
      setPreview(null);
      setOverrides({});
    } finally {
      setBusy(false);
    }
  };

  const undoSwitch = async () => {
    const saved = readSnapshot();
    if (!saved) return;
    setBusy(true);
    setError(null);
    try {
      if (!(await saveSettings({ models: saved.models })) && !(await saveSettings({ models: saved.models }))) {
        setError(t("撤回失败：名单没写回去"));
        return;
      }
      for (const [id, assistantModels] of Object.entries(saved.assistants)) {
        await patchAssistant(id, { models: assistantModels });
      }
      for (const entry of saved.entries) {
        await writeTarget(entry.target, entry.before, s.assistants);
      }
      writeSnapshot(null);
      setSnapshot(null);
      setNotice(t("已撤回上次换站"));
    } finally {
      setBusy(false);
    }
  };

  const rosterOptions = settings.roster.map((entry) => ({
    value: entry.ref,
    label: label(entry.ref),
    icon: <BrandIcon size={20} brand={brandForRef(entry.ref, models, providers)} />,
  }));

  const rowOptions = (row: OverviewRow) => {
    if (row.kind === "global" && row.role === "suggest") {
      return [{ value: "", label: t("跟随对话模型") }, { value: SUGGEST_OFF, label: t("关闭") }, ...rosterOptions];
    }
    if (row.kind === "global") return rosterOptions;
    return [{ value: "", label: sourceText(row) }, ...rosterOptions];
  };

  const rowValue = (row: OverviewRow) => {
    if (row.kind === "global" && row.role === "suggest") {
      if (settings.suggest === null) return SUGGEST_OFF;
      return settings.suggest?.ref ?? "";
    }
    return row.pick?.ref ?? "";
  };

  const targetStations = providers.filter(
    (provider) => provider.kind === "custom" && provider.id !== fromProvider && models.some((model) => model.provider === provider.id),
  );
  const pendingChoice = preview?.rows.filter((item) => !item.to).length ?? 0;

  return (
    <>
      <PageHead
        title={t("模型总览")}
        desc={t("所有会决定「用哪个模型」的地方都在这一张表里：全局默认、每个助手的对话和任务模型、每个群与群成员、话题覆盖。行内直接改，也可以勾选几处一次设成同一个模型。")}
      />

      <Group>
        <div className="lbl-row">
          <div className="lbl">{t("一键换站")}</div>
          {snapshot ? (
            <button type="button" className="more" disabled={busy} onClick={() => void undoSwitch()}>
              {t("撤回上次换站")}
            </button>
          ) : null}
        </div>
        <div className="group-card settings-card">
          <div className={`mo-switch${narrow ? " narrow" : ""}`}>
            <label className="mo-switch-pick">
              <span>{t("从")}</span>
              <Select
                aria-label={t("从哪个站")}
                value={fromProvider}
                onChange={(next) => {
                  setFromProvider(next);
                  setPreview(null);
                  setOverrides({});
                }}
                options={[{ value: "", label: t("选择服务商") }, ...stations.map((provider) => ({ value: provider, label: providerLabel(provider, providers) }))]}
              />
            </label>
            <Icon name="chev" size={14} className="mo-switch-arrow" />
            <label className="mo-switch-pick">
              <span>{t("换到")}</span>
              <Select
                aria-label={t("换到哪个站")}
                value={toProvider}
                onChange={(next) => {
                  setToProvider(next);
                  setPreview(null);
                  setOverrides({});
                }}
                options={[{ value: "", label: t("选择服务商") }, ...targetStations.map((provider) => ({ value: provider.id, label: providerLabel(provider.id, providers) }))]}
              />
            </label>
            <button
              type="button"
              className="hob-btn hob-btn-primary"
              disabled={busy || !fromProvider || !toProvider || fromProvider === toProvider}
              onClick={buildPreview}
            >
              {t("预览")}
            </button>
          </div>
          <div className="note">
            {snapshot
              ? t("上次换站：{from} → {to}（{at}），改了 {n} 处。", {
                  from: providerLabel(snapshot.from, providers),
                  to: providerLabel(snapshot.to, providers),
                  at: new Date(snapshot.at).toLocaleString(),
                  n: snapshot.entries.length,
                })
              : t("按模型 id 或模型名自动对上目标站的同款；对不上的可以手选一个或跳过。改之前会存一份快照，改完能撤回。")}
          </div>

          {preview ? (
            <div className="mo-preview">
              <div className="mo-preview-head">
                <strong>{t("预览：{from} → {to}", { from: providerLabel(preview.from, providers), to: providerLabel(preview.to, providers) })}</strong>
                <span className="note">{t("{n} 处要改，{pending} 处要选", { n: preview.rows.filter((item) => item.to).length, pending: pendingChoice })}</span>
              </div>
              {preview.rows.length ? (
                <div className="mo-preview-list">
                  {preview.rows.map((item) => (
                    <div className="mo-preview-row" key={item.key}>
                      <div className="mo-preview-where">
                        <strong>{rowPath(item.row)}</strong>
                        <small>
                          {kindText(item.row.kind)} · {roleText(item.row.role)}
                        </small>
                      </div>
                      <div className="mo-preview-model">{label(item.from.ref)}</div>
                      <Icon name="chev" size={13} className="mo-switch-arrow" />
                      {item.to ? (
                        <div className={`mo-preview-model to${item.how === "manual" ? " manual" : ""}`}>
                          <span>{label(item.to)}</span>
                          <small>{item.how === "id" ? t("同 id") : item.how === "name" ? t("同名") : t("手选")}</small>
                        </div>
                      ) : (
                        <div className="mo-preview-model none">
                          <Select
                            aria-label={t("换成哪个模型")}
                            value={overrides[item.key] ?? ""}
                            onChange={(next) => pickInPreview(item.key, next)}
                            options={[{ value: "", label: t("跳过（保持原样）") }, ...item.candidates.map((model) => ({ value: model.ref, label: label(model.ref) }))]}
                          />
                          {item.blocked ? <small>{t("这个助手限定了可用模型，换不过去")}</small> : null}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="note">{t("这一站没有自己设过的地方，不用换。")}</div>
              )}
              <div className="mo-preview-acts">
                <button type="button" className="hob-btn" disabled={busy} onClick={() => setPreview(null)}>
                  {t("取消")}
                </button>
                <button
                  type="button"
                  className="hob-btn hob-btn-primary"
                  disabled={busy || !preview.rows.some((item) => item.to)}
                  onClick={() => void runSwitch()}
                >
                  {t("换过去（{n} 处）", { n: preview.rows.filter((item) => item.to).length })}
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </Group>

      <Group>
        <div className="lbl-row">
          <div className="lbl">{t("全部位置（{n}）", { n: rows.length })}</div>
          {selected.length ? (
            <span className="mo-batch">
              <span className="note">{t("已选 {n} 项", { n: selected.length })}</span>
              <Select aria-label={t("批量设为")} value={batchRef} onChange={setBatchRef} options={[{ value: "", label: t("选择模型") }, ...rosterOptions]} />
              <button type="button" className="hob-btn hob-btn-primary" disabled={busy || !batchRef} onClick={() => void applyBatch()}>
                {t("设为这个模型")}
              </button>
              <button type="button" className="hob-btn" onClick={() => setSelected([])}>
                {t("清除选择")}
              </button>
            </span>
          ) : null}
        </div>

        <div className="mo-filters">
          <div className="ms-search">
            <Icon name="search" size={14} className="ms-search-ic" />
            <input value={query} placeholder={t("搜索助手、群、话题或模型…")} onChange={(event) => setQuery(event.target.value)} />
            {query ? (
              <button type="button" className="ms-search-clear" onClick={() => setQuery("")} aria-label={t("清除搜索")}>
                <Icon name="close" size={12} />
              </button>
            ) : null}
          </div>
          <Select
            aria-label={t("按站筛选")}
            value={providerFilter}
            onChange={setProviderFilter}
            options={[{ value: "", label: t("全部服务商") }, ...stations.map((provider) => ({ value: provider, label: providerLabel(provider, providers) }))]}
          />
          <Select
            aria-label={t("按来源筛选")}
            value={sourceFilter}
            onChange={(next) => setSourceFilter(next as "" | "own" | "inherit")}
            options={[
              { value: "", label: t("全部来源") },
              { value: "own", label: t("自己设的") },
              { value: "inherit", label: t("跟随上级") },
            ]}
          />
        </div>

        {error ? <div className="badline">{error}</div> : null}

        <div className="mo-table-wrap">
          <table className="mo-table">
            <thead>
              <tr>
                <th className="mo-col-check">
                  <input
                    type="checkbox"
                    aria-label={t("全选")}
                    checked={allVisibleSelected}
                    onChange={(event) => setSelected(event.target.checked ? visible.map((row) => row.key) : [])}
                  />
                </th>
                <th>{t("对象")}</th>
                <th className="mo-col-role">{t("角色")}</th>
                <th className="mo-col-prov">{t("服务商")}</th>
                <th>{t("模型")}</th>
                <th className="mo-col-think">{t("思考档")}</th>
                <th className="mo-col-source">{t("来源")}</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((row) => {
                const ref = row.pick?.ref ?? "";
                const provider = splitRef(ref || row.inherited?.ref || "").provider;
                const thinking = row.pick?.thinking ?? row.inherited?.thinking ?? "off";
                const levels = thinkingLevels(infoOf(ref || row.inherited?.ref || ""));
                const suggestOff = row.kind === "global" && row.role === "suggest" && settings.suggest === null;
                return (
                  <tr key={row.key} className={row.pick || suggestOff ? undefined : "following"}>
                    <td className="mo-col-check">
                      <input
                        type="checkbox"
                        aria-label={t("选这一处")}
                        checked={selected.includes(row.key)}
                        onChange={(event) =>
                          setSelected((current) => (event.target.checked ? [...current, row.key] : current.filter((key) => key !== row.key)))
                        }
                      />
                    </td>
                    <td className="mo-col-object">
                      {row.kind === "global" ? (
                        <strong className="mo-object-name">{t("全局")}</strong>
                      ) : (
                        <>
                          <button type="button" className="mo-jump" title={t("打开")} onClick={() => jumpTo(row)}>
                            <span className="mo-object-name">{row.object}</span>
                            {row.parent ? <small>{row.parent}</small> : null}
                          </button>
                          <span className="mo-kind">{kindText(row.kind)}</span>
                        </>
                      )}
                    </td>
                    <td className="mo-col-role">{roleText(row.role)}</td>
                    <td className="mo-col-prov">{provider ? <span className="mo-prov">{providerLabel(provider, providers)}</span> : "—"}</td>
                    <td className="mo-col-model">
                      <Select
                        aria-label={t("{name}的{role}", { name: rowPath(row) || t("全局"), role: roleText(row.role) })}
                        value={rowValue(row)}
                        disabled={busy}
                        onChange={(next) => void save(row, next)}
                        options={rowOptions(row)}
                        displayLabel={
                          ref
                            ? label(ref)
                            : suggestOff
                              ? t("关闭")
                              : row.inherited
                                ? label(row.inherited.ref)
                                : sourceText(row)
                        }
                        displayIcon={ref ? <BrandIcon size={20} brand={brandForRef(ref, models, providers)} /> : undefined}
                      />
                    </td>
                    <td className="mo-col-think">
                      {row.pick && levels.length > 1 ? (
                        <Select
                          aria-label={t("思考档")}
                          value={thinking}
                          disabled={busy}
                          onChange={(next) => void save(row, ref, next)}
                          options={levels.map((level) => ({ value: level, label: thinkingText(level) }))}
                        />
                      ) : (
                        <span className="note">{thinkingText(thinking)}</span>
                      )}
                    </td>
                    <td className="mo-col-source">
                      <span className={row.pick || suggestOff ? "mo-source own" : "mo-source"}>
                        {suggestOff ? t("关闭") : sourceText(row)}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {visible.length ? null : <div className="mo-empty">{t("没有匹配的位置。")}</div>}
        </div>
        <div className="note">{t("「跟随上级」的行没有自己设模型，上级换了就跟着变；点对象名字跳到那个助手、群或话题。")}</div>
      </Group>
    </>
  );
}
