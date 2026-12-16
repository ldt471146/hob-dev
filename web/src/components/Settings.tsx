// 设置整页：桌面左侧分栏导航 + 右侧内容，手机先列表再进入。
import { Select } from "./Select.tsx";
import { DelayedText, Empty } from "./Empty.tsx";
import { SaveMessage, useSaveMessage } from "./SaveMessage.tsx";
import { copyText } from "../clipboard.ts";
import { Avatar } from "../sprites.tsx";
import { Fragment, Suspense, lazy, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  AboutInfo,
  DesktopView,
  EmbeddingSettings,
  ImageKeyView,
  ImageSettings,
  LoreTestResult,
  MemoryConfig,
  MemoryProvider,
  ModelInfo,
  ModelsView,
  ProviderSettings,
  ProviderView,
  ProvidersView,
  PushEvents,
  PushStatusView,
  PushSubscriptionView,
  RosterEntry,
  Rule,
  SettingsFile,
  SettingsPatch,
  ThinkingLevel,
} from "../../../shared/types.ts";
import {
  DEFAULT_OPENAI_SEARCH_BASE_URL,
  DEFAULT_OPENAI_SEARCH_MODEL,
  type SearchProviderName,
  type SearchProviderSetting,
  type SearchProviderView,
  type SearchView,
} from "../../../shared/search.ts";
import type { Palette } from "../palette.ts";
import type { SkillImportSource, SkillImportView, SkillsView, SkillView } from "../../../shared/skills.ts";
import { Markdown } from "./Markdown.tsx";
import { SkillStatsPanel } from "./StatsPanel.tsx";
import { Disclosure } from "./Disclosure.tsx";
const DesktopScreen = lazy(() => import("./DesktopView.tsx").then((module) => ({ default: module.DesktopView })) );
import { SCORE_STAGES, contextText, guessModelScores, scoreLabel, scoreSummary } from "../../../shared/model-note.ts";
import { currentLocale, t } from "../../../shared/i18n.ts";
import type { BackupListResult, BackupView } from "../../../shared/backups.ts";
import { thinkingText } from "../../../shared/thinking.ts";
import { Icon, type IconName } from "../icons.tsx";
import { BrandIcon, brandForRef } from "../brand-icons.tsx";
import { fitThinking, modelLabel, thinkingLevels } from "../model-list.ts";
import { PUSH_EVENT_KEYS, currentSubscription, permissionState, pushDeviceTitle, pushEventLabel, pushSupportIssue, pushTestIssue } from "../push.ts";
import { fmtBytes, fmtWhen } from "../util.ts";
import { skillOriginText } from "../skill-origin.ts";
import {
  changePassword,
  closeSettings,
  connectPush,
  disconnectPush,
  fileUrl,
  getState,
  loadAbout,
  loadImageKey,
  loadEmbeddingKey,
  saveEmbedding,
  testEmbedding,
  loadSearch,
  loadRules,
  saveRules,
  loadSkills,
  loadBackups,
  createBackupNow,
  restoreBackupNow,
  setBackupRetention,
  loadSkillImports,
  importSelectedSkills,
  deleteSkill,
  rollbackGeneralSkill,
  loadDesktop,
  saveDesktop,
  testDesktop,
  saveSearch,
  testSearch,
  loadMemory,
  loadProviders,
  loadLoreImport,
  loadPushStatus,
  importLore,
  openJobs,
  removePushDeviceById,
  saveImage,
  saveMemoryLore,
  saveMemoryProvider,
  savePushConfig,
  saveProvider,
  saveSettings,
  sendTestPushToDevice,
  setComposerModelPicker,
  setPalette,
  setSection,
  setUpdateMuted,
  openSub,
  closeSub,
  testImage,
  testMemoryLore,
  useApp,
  type SettingsSection,
  type Theme,
  getCacheUsage,
  clearCacheFiles,
} from "../store.ts";
import { DialogShell } from "./DialogShell.tsx";
import { DesktopGeneralCard, DesktopUpdaterCard } from "./DesktopSettingsCards.tsx";
import { desktopBridge, desktopUpdateBridge } from "../desktop-bridge.ts";
import { useDesktopEnvironment } from "../desktop-state.ts";
import { PageHead, Group, PalettePicker, Seg, LinkRow, SetNavHead, UpdateDot, useUpdateVersion, paletteItems, themeItems } from "./SettingsParts.tsx";
import { AppearanceSection } from "./AppearanceSection.tsx";
import { PairSection } from "./PairPhone.tsx";
import { UsageSection } from "./Usage.tsx";
import { MemoryInspector } from "./MemoryInspector.tsx";
import { AccountSection } from "./AccountSection.tsx";
import { ModelConfigDialog } from "./providers/ModelConfigDialog.tsx";
import { ModelServicesWorkbench, type DefaultModelsRenderProps } from "./providers/ProvidersWorkbench.tsx";

/** 保存行的提示：成功和失败跟按钮同一行，各页一个样子。 */
/** 保存行。lead 放在最左边（测试连接这类），和保存按钮同一行。 */
function SaveRow({
  saved,
  error,
  children,
  lead,
}: {
  saved: boolean;
  error: string | null;
  children: ReactNode;
  lead?: ReactNode;
}) {
  return (
    <div className="sfoot">
      {lead}
      {saved && !error ? <span className="okline">{t("已保存")}</span> : null}
      {error ? <span className="badline">{error}</span> : null}
      <span className="sp" />
      {children}
    </div>
  );
}

function useSaveFeedback() {
  const [message, setMessage] = useSaveMessage();
  const [busy, setBusy] = useState(false);
  const save = async (patch: SettingsPatch | ((settings: SettingsFile["settings"]) => SettingsPatch)) => {
    setBusy(true);
    const ok = await saveSettings(patch);
    setBusy(false);
    setMessage(ok ? t("已保存") : getState().notice ?? t("保存失败，请重试。"));
    return ok;
  };
  return { save, busy, message };
}

/** toast：整页级的保存提示浮在右上角，出现和消失都不把页面内容顶下去。 */
function SaveFeedback({ message, toast = false }: { message: string | null; toast?: boolean }) {
  return message ? <SaveMessage message={message} toast={toast} /> : null;
}

function AutoField({ value, placeholder, multiline, onSave }: { value: string; placeholder?: string; multiline?: boolean; onSave: (value: string) => Promise<boolean> }) {
  const [text, setText] = useState(value);
  const [busy, setBusy] = useState(false);
  useEffect(() => setText(value), [value]);
  const commit = async () => {
    if (busy || text === value) return;
    setBusy(true);
    const ok = await onSave(text);
    setBusy(false);
    if (!ok) setText(value);
  };
  const props = { value: text, placeholder, disabled: busy, onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setText(e.target.value), onBlur: () => void commit(), onKeyDown: (e: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); e.currentTarget.blur(); } } };
  return <div className="field">{multiline ? <textarea {...props} rows={3} /> : <input {...props} />}</div>;
}

const SECTION_GROUPS: { id: "basics" | "capabilities" | "workspace" | "usage"; items: SettingsSection[] }[] = [
  { id: "basics", items: ["general", "appearance", "rules", "push", "pair", "backups"] },
  { id: "capabilities", items: ["providers", "memory", "image", "knowledge", "search"] },
  { id: "workspace", items: ["skills", "desktop", "work"] },
  { id: "usage", items: ["usage", "about"] },
];

function sectionGroupLabel(id: (typeof SECTION_GROUPS)[number]["id"]): string {
  switch (id) {
    case "basics": return t("基础");
    case "capabilities": return t("模型与能力");
    case "workspace": return t("工作空间");
    case "usage": return t("用量与关于");
  }
}

function sectionLabel(id: SettingsSection): string {
  switch (id) {
    case "general": return t("通用设置");
    case "appearance": return t("外观");
    case "rules": return t("规则");
    case "providers":
    case "models": return t("模型服务");
    case "memory": return t("记忆");
    case "image": return t("图像生成");
    case "knowledge": return t("知识库");
    case "search": return t("联网搜索");
    case "skills": return t("技能");
    case "desktop": return t("云桌面");
    case "work": return t("任务");
    case "usage": return t("消耗");
    case "push": return t("通知");
    case "pair": return t("连接手机");
    case "backups": return t("备份与恢复");
    case "about": return t("关于");
  }
}

function sectionIcon(id: SettingsSection): IconName {
  switch (id) {
    case "general": return "gear";
    case "appearance": return "image";
    case "rules": return "rule";
    case "push": return "bell";
    case "providers":
    case "models": return "layers";
    case "memory": return "mem";
    case "image": return "image";
    case "knowledge": return "archive";
    case "search": return "globe";
    case "skills": return "book";
    case "desktop": return "monitor";
    case "work": return "tasks";
    case "usage": return "chart";
    case "pair": return "phone";
    case "backups": return "archive";
    case "about": return "info";
  }
}

function sectionGroups(): { id: string; label: string; items: { id: SettingsSection; label: string; icon: IconName }[] }[] {
  return SECTION_GROUPS.map((group) => ({
    id: group.id,
    label: sectionGroupLabel(group.id),
    items: group.items.map((id) => ({ id, label: sectionLabel(id), icon: sectionIcon(id) })),
  }));
}

function timezones(): string[] {
  const list = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone");
  return list ?? [];
}

function maskProxy(value: string): string {
  if (!value) return "";
  try {
    const parsed = new URL(value);
    if (!parsed.username && !parsed.password) return value;
    parsed.username = parsed.username ? "***" : "";
    parsed.password = parsed.password ? "***" : "";
    return parsed.toString();
  } catch {
    return value;
  }
}

export function SettingsPage({ narrow, leaving }: { narrow: boolean; leaving: boolean }) {
  const s = useApp();
  const [navQuery, setNavQuery] = useState("");
  const groups = sectionGroups();
  const current = s.section ?? (narrow ? null : "general");
  const updateVersion = useUpdateVersion(s.update, s.updateMuted);
  // 换分栏、进出子页都从顶上看起
  const main = useRef<HTMLDivElement>(null);
  useEffect(() => {
    main.current?.scrollTo(0, 0);
  }, [current, s.sub]);

  const query = navQuery.trim().toLowerCase();
  const visibleGroups = query
    ? groups
        .map((group) => ({
          ...group,
          items: group.items.filter((item) => item.label.toLowerCase().includes(query) || item.id.toLowerCase().includes(query) || group.label.toLowerCase().includes(query)),
        }))
        .filter((group) => group.items.length > 0)
    : groups;
  const searchBox = (
    <div className="setnav-search">
      <Icon name="search" size={14} className="setnav-search-ic" />
      <input
        type="search"
        value={navQuery}
        placeholder={t("搜索设置…")}
        aria-label={t("搜索设置…")}
        onChange={(e) => setNavQuery(e.target.value)}
      />
      {navQuery ? (
        <button
          type="button"
          className="setnav-search-clear"
          title={t("清除搜索")}
          aria-label={t("清除搜索")}
          onClick={() => setNavQuery("")}
        >
          <Icon name="close" size={12} />
        </button>
      ) : null}
    </div>
  );

  if (narrow && current === null) {
    return (
      <div className={`setpage settings-page narrow${leaving ? " leaving" : ""}`}>
        <div className="sethead">
          <button type="button" className="hob-icon-btn" title={t("返回")} onClick={closeSettings}>
            <Icon name="left" size={17} />
          </button>
          <span className="t">{t("设置")}</span>
        </div>
        <div className="setbody">
          <div className="set-msearch">{searchBox}</div>
          {visibleGroups.length ? visibleGroups.map((group) => (
            <section className="set-mgroup" key={group.id}>
              <div className="set-mgroup-title">{group.label}</div>
              <div className="set-mgroup-card">
                {group.items.map((item) => (
                  <button type="button" className="setitem" key={item.id} onClick={() => setSection(item.id)}>
                    <Icon name={item.icon} size={16} className="setitem-ic" />
                    <span className="setitem-label">
                      {item.label}
                      {item.id === "about" && updateVersion ? <UpdateDot version={updateVersion} /> : null}
                    </span>
                    <Icon name="chev" size={15} className="setitem-chev" />
                  </button>
                ))}
              </div>
            </section>
          )) : <div className="setnav-empty">{t("没有匹配的设置项")}</div>}
        </div>
      </div>
    );
  }

  const isNavSelected = (id: SettingsSection) =>
    current === id || (id === "providers" && current === "models");
  const isModelServices = current === "providers" || current === "models";

  return (
    <div className={`setpage settings-page${narrow ? " narrow" : ""}${leaving ? " leaving" : ""}`}>
      {narrow ? (
        <div className="sethead">
          <button type="button" className="hob-icon-btn" title={t("返回")} onClick={s.sub ? closeSub : () => setSection(null)}>
            <Icon name="left" size={17} />
          </button>
          <span className="t">{s.sub?.title ?? (current ? sectionLabel(current) : t("设置"))}</span>
        </div>
      ) : (
        <nav className="setnav" aria-label={t("设置")}>
          <SetNavHead title={t("设置")} onBack={closeSettings} />
          <div className="setnav-search-wrap">{searchBox}</div>
          <div className="setnav-scroll">
            {visibleGroups.length ? visibleGroups.map((group) => (
              <div className="setnav-group" key={group.id}>
                <div className="setnav-group-title">{group.label}</div>
                <div className="setnav-group-list">
                  {group.items.map((item) => {
                    const selected = isNavSelected(item.id);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`navrow${selected ? " sel" : ""}`}
                        aria-current={selected ? "page" : undefined}
                        onClick={() => setSection(item.id)}
                      >
                        {selected ? <span className="setnav-pill" aria-hidden="true" /> : null}
                        <Icon name={item.icon} size={16} className="navrow-ic" />
                        <span className="navrow-label">
                          {item.label}
                          {item.id === "about" && updateVersion ? <UpdateDot version={updateVersion} /> : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )) : <div className="setnav-empty">{t("没有匹配的设置项")}</div>}
          </div>
        </nav>
      )}
      <div className="setmain" ref={main}>
        <div className={`setmain-view${isModelServices ? " wide" : ""}`} key={isModelServices ? "model-services" : `${current}:${s.sub?.kind ?? ""}`}>
          {current === "appearance" ? (
            <AppearanceSection />
          ) : current === "rules" ? (
            <RulesSection />
          ) : isModelServices ? (
            <ModelServicesSection initialTab={current === "models" ? "defaults" : "providers"} narrow={narrow} />
          ) : current === "memory" ? (
            <MemorySection />
          ) : current === "image" ? (
            <ImageSection />
          ) : current === "knowledge" ? (
            <KnowledgeSection />
          ) : current === "search" ? (
            <SearchSection />
          ) : current === "skills" ? (
            <SkillsSection />
          ) : current === "desktop" ? (
            <DesktopSection />
          ) : current === "work" ? (
            <WorkSection />
          ) : current === "usage" ? (
            <UsageSection />
          ) : current === "push" ? (
            <PushSection />
          ) : current === "pair" ? (
            <PairSection />
          ) : current === "backups" ? (
            <BackupsSection />
          ) : current === "about" ? (
            <AboutSection />
          ) : (
            <GeneralSection />
          )}
        </div>
      </div>
    </div>
  );
}

function RulesSection() {
  const { rules, error, busy } = useApp().globalRules;
  useEffect(() => { void loadRules(); }, []);

  const change = (next: { id?: string; text: string }[]) => saveRules(next);
  return <>
    <PageHead title={t("全局规则")} desc={t("所有助手和任务都遵守的规则。每条写清要怎么做、什么情况下先向你确认。每个助手自己的规则在其档案中修改。")} />
    {error ? <div className="badline" role="status">{error}</div> : null}
    {rules === null ? error ? <button className="hob-btn" onClick={() => void loadRules()}>{t("重试")}</button> : <Empty><DelayedText text={t("正在读取全局规则…")} /></Empty> :
      <Group>
        <div className="group-card settings-card rules-card">
          {rules.map((rule) => <GlobalRuleRow key={rule.id} rule={rule} busy={busy} onSave={(text) => change(rules.map((item) => item.id === rule.id ? { ...item, text } : item))} onDelete={() => void change(rules.filter((item) => item.id !== rule.id))} />)}
          <RuleAdd busy={busy} onAdd={(text) => change([...rules, { text }])} />
        </div>
      </Group>}
  </>;
}

function GlobalRuleRow({ rule, busy, onSave, onDelete }: { rule: Rule; busy: boolean; onSave: (text: string) => Promise<boolean>; onDelete: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(rule.text);
  const cancel = useRef(false);
  const commit = () => {
    if (cancel.current) { cancel.current = false; return; }
    const value = text.trim();
    if (!value || value === rule.text) { setEditing(false); return; }
    void onSave(value).then((ok) => { if (ok) setEditing(false); });
  };
  const age = Date.now() - Date.parse(rule.changedAt);
  return <div className="rule">
    {editing ? <input className="rule-input" aria-label={t("编辑规则")} autoFocus maxLength={1000} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => {
      if (e.key === "Enter") e.currentTarget.blur();
      if (e.key === "Escape") { cancel.current = true; setText(rule.text); setEditing(false); }
    }} /> : <button className="rule-text" title={t("编辑规则")} disabled={busy} onClick={() => { cancel.current = false; setText(rule.text); setEditing(true); }}>{rule.text}</button>}
    <span className="v">{age >= 0 && age < 86400000 ? <span className="rule-recent">{t("最近修改")}</span> : null}<button className="del" aria-label={t("删除规则：{rule}", { rule: rule.text })} title={t("删除这条规则")} disabled={busy} onClick={onDelete}><Icon name="close" size={13} /></button></span>
  </div>;
}

function RuleAdd({ busy, onAdd }: { busy: boolean; onAdd: (text: string) => Promise<boolean> }) {
  const [text, setText] = useState("");
  return <form className="rule-add-form" onSubmit={(e) => { e.preventDefault(); const value = text.trim(); if (value && !busy) void onAdd(value).then((ok) => { if (ok) setText(""); }); }}>
    <input className="rule-input" aria-label={t("添加规则")} placeholder={t("＋ 添加规则")} maxLength={1000} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} />
    <button className="hob-btn" type="submit" disabled={busy || !text.trim()}>{t("添加")}</button>
  </form>;
}

function DesktopSection() {
  const [view, setView] = useState<DesktopView | null>(null);
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [showDesktop, setShowDesktop] = useState(false);

  useEffect(() => {
    void loadDesktop()
      .then((v) => {
        setView(v);
        setUrl(v.url);
        setEnabled(v.enabled);
      })
      .catch((e: Error) => setMessage({ ok: false, text: t("无法读取云桌面配置：{error}", { error: e.message }) }));
  }, []);

  const deployed = view?.deployed ?? false;
  /** 开关是本地草稿，点保存才生效；提醒一句，免得以为已经启用 */
  const enabledPending = view !== null && enabled !== view.enabled;

  async function save() {
    if (!view) return;
    setBusy(true);
    setMessage(null);
    try {
      const v = await saveDesktop({ revision: view.revision, url, enabled, ...(token ? { token } : {}) });
      setView(v);
      setToken("");
      setMessage({ ok: true, text: t("已保存") });
    } catch (e) {
      setMessage({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  async function testConnection() {
    setBusy(true);
    setTest(null);
    try {
      const result = await testDesktop();
      if (!result.ok) {
        setTest({ ok: false, text: result.error });
        return;
      }
      const profiles = result.health.screens.filter((item) => item.browserRunning).map((item) => item.id).join(t("、"));
      setTest({ ok: true, text: t("已连接 · {width}×{height} · 浏览器：{profiles}", { width: result.health.display.width, height: result.health.display.height, profiles: profiles || t("无") }) });
    } catch (e) {
      setTest({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  const statusLine = test ? <span className={test.ok ? "okline" : "badline"} style={test.ok ? undefined : { color: "var(--danger)" }} role="status">{test.text}</span> : null;

  return (
    <>
      <PageHead title={t("云桌面")} desc={t("云桌面需要单独部署。登录 Hob 的用户可以观看和接管桌面。")} />
      {deployed ? (
        <Group>
          <div className="note">{t("由部署配置（compose 的 desktop 服务）")}</div>
          <div className="formcard">
            <div className="lbl sub">{t("地址")}</div>
            <div className="sline mono">{view?.url || t("未配置")}</div>
            <div className="lbl sub">{t("令牌")}</div>
            <div className="sline">{view?.tokenConfigured ? t("已设置") : t("未设置")}</div>
            <div className="lbl sub">{t("启用")}</div>
            <div className="sline">{view?.enabled ? t("已启用") : t("未启用")}</div>
            <div className="ctl">
              <button className="hob-btn" disabled={busy || !view} onClick={() => void testConnection()}>{t("测试连接")}</button>
              <button className="hob-btn" disabled={!view?.enabled} onClick={() => setShowDesktop(true)}>{t("打开桌面")}</button>
              {statusLine}
            </div>
          </div>
        </Group>
      ) : (
        <>
          <Group>
            <div className="lbl">{t("启用")}</div>
            <div className="ctl">
              <button className={`tog${enabled ? "" : " off"}`} aria-label={t("启用云桌面")} aria-pressed={enabled} disabled={!view} onClick={() => setEnabled(!enabled)} />
              <span className="note">
                {(enabled ? t("已启用。登录 Hob 的用户可以观看桌面，接管后可以操作。") : t("未启用。界面不打开桌面，任务也不能使用桌面。")) + (enabledPending ? t("（保存后生效）") : "")}
              </span>
            </div>
          </Group>
          <Group>
            <div className="lbl">{t("连接")}</div>
            <div className="formcard">
              <div className="lbl">{t("地址")}</div>
              <div className="field">
                <input value={url} disabled={!view || busy} onChange={(e) => setUrl(e.target.value)} placeholder={t("桌面地址示例")} />
              </div>
              <div className="lbl">{t("令牌")}</div>
              <div className="field">
                <input type="password" value={token} disabled={!view || busy} onChange={(e) => setToken(e.target.value)} placeholder={view?.tokenConfigured ? t("已保存，留空不变") : t("云桌面的访问令牌")} />
              </div>
              <div className="sfoot">
                <button className="hob-btn" disabled={busy || !view} onClick={() => void testConnection()}>{t("测试连接")}</button>
                <button className="hob-btn" disabled={!view?.enabled} onClick={() => setShowDesktop(true)}>{t("打开桌面")}</button>
                {statusLine}
                {message ? <span className={message.ok ? "okline" : "badline"} role="status">{message.text}</span> : null}
                <span className="sp" />
                <button className="hob-btn hob-btn-primary" disabled={busy || !view} onClick={() => void save()}>{t("保存")}</button>
              </div>
            </div>
            <div className="note">{t("部署说明见")} <a href="https://github.com/FFatTiger/hob#云桌面" target="_blank" rel="noreferrer">{t("云桌面文档")}</a>{t("。测试连接会检查地址、令牌和云桌面是否可用。")}</div>
          </Group>
        </>
      )}
      {showDesktop ? <Suspense fallback={null}><DesktopScreen initialScreen="hob" takeOver onClose={() => setShowDesktop(false)} /></Suspense> : null}
    </>
  );
}

function BackupsSection() {
  const [view, setView] = useState<BackupListResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<BackupView | null>(null);
  const [retention, setRetention] = useState("7");
  const refresh = async () => {
    try {
      const next = await loadBackups();
      setView(next);
      setRetention(String(next.settings.retentionCount));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => { void refresh(); }, []);
  const restoreState = view?.restoreState;
  const locked = restoreState?.state === "pending-restart" || restoreState?.state === "restoring";
  const start = () => { setBusy(true); setMessage(null); setError(null); };
  const create = async () => {
    start();
    try {
      await createBackupNow();
      setMessage(t("备份已创建"));
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const saveRetention = async () => {
    const count = Number(retention);
    if (!Number.isInteger(count) || count < 1 || count > 365) {
      setError(t("保留份数必须是 1 到 365 的整数。"));
      return;
    }
    start();
    try {
      await setBackupRetention(count);
      setMessage(t("已保存"));
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  // 恢复成功后后端会延迟退出并由守护重新拉起：轮询 /api/health，连上就刷新页面
  const waitReconnect = () => {
    let stop = 0;
    const timer = window.setInterval(() => {
      void fetch("/api/health", { credentials: "same-origin" }).then((response) => {
        if (!response.ok) return;
        window.clearInterval(timer);
        window.clearTimeout(stop);
        window.location.reload();
      }).catch(() => undefined);
    }, 1500);
    stop = window.setTimeout(() => window.clearInterval(timer), 60_000);
  };
  const restore = async () => {
    if (!confirm) return;
    const id = confirm.id;
    setConfirm(null);
    start();
    try {
      const result = await restoreBackupNow(id);
      setMessage(result.restartScheduled ? t("恢复完成，正在重启，页面稍后会自动重新连接。") : t("恢复完成，请手动重启 Hob。"));
      if (result.restartScheduled) waitReconnect();
      else await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return <>
    <PageHead title={t("备份与恢复")} desc={<>
      {t("备份助手档案、群、技能、记忆、知识库和系统设置；缓存、日志、客户端文件、任务工作树和临时工作目录会排除。")}
      {view ? <> {t("每日自动备份时间：{time}（本地时区 {timezone}），默认保留 7 份。", { time: view.settings.dailyTime, timezone: view.settings.timezone })}</> : null}
    </>} />
    {restoreState?.state === "pending-restart" ? <div className="badline" role="status">{t("恢复已完成，请手动重启 Hob。重启前写入会被拒绝。")}</div> : null}
    {restoreState?.state === "restoring" ? <div className="badline" role="status">{t("正在恢复数据，请稍候…")}</div> : null}
    {restoreState?.state === "error" ? <div className="badline" role="status">{t("上次恢复没有完成，数据可能处于恢复前或恢复后的状态，请检查后再继续使用。")}</div> : null}
    {error ? <div className="badline" role="status">{error}</div> : null}
    {message ? <div className="okline" role="status">{message}</div> : null}
    <Group><div className="group-card settings-card">
      <div className="lbl">{t("保留份数")}</div>
      <div className="field"><input type="number" min="1" max="365" value={retention} disabled={busy || locked} onChange={(e) => setRetention(e.target.value)} /></div>
      <div className="sfoot">
        <button className="hob-btn" disabled={busy || locked} onClick={() => void saveRetention()}>{t("保存")}</button>
        <span className="sp" />
        <button className="hob-btn hob-btn-primary" disabled={busy || locked} onClick={() => void create()}>{t("立即备份")}</button>
      </div>
    </div></Group>
    <Group><div className="group-card settings-card">
      {view?.backups.length ? <div className="kvcard">{view.backups.map((backup) => (
        <div className="kvrow" key={backup.id}>
          <span className="k">{backup.kind === "safety" ? t("恢复前安全备份") : backup.kind === "automatic" ? t("每日自动备份") : t("手动备份")}</span>
          <span className="v">{new Date(backup.createdAt).toLocaleString()} · {backup.fileCount} {t("个文件")} · {(backup.sizeBytes / 1024 / 1024).toFixed(1)} MB <button className="hob-btn" disabled={busy || locked} onClick={() => setConfirm(backup)}>{t("恢复")}</button></span>
        </div>
      ))}</div> : <Empty>{t("还没有备份")}</Empty>}
    </div></Group>
    {confirm ? <DialogShell label={t("确认恢复")} title={t("确认恢复")} onClose={() => setConfirm(null)} onSubmit={(event) => { event.preventDefault(); void restore(); }} actions={<><button type="button" className="hob-btn" onClick={() => setConfirm(null)}>{t("取消")}</button><button type="submit" className="hob-btn hob-btn-primary" disabled={busy}>{t("确认恢复")}</button></>}>
      <p>{t("恢复会覆盖当前数据（覆盖前会自动留一份当前状态的安全备份）并重启 Hob。")}</p>
    </DialogShell> : null}
  </>;
}

function GeneralSection() {
  const s = useApp();
  const themes = themeItems();
  const about = s.settings.settings.general.aboutYou;
  const themeFeedback = useSaveFeedback();
  const languageFeedback = useSaveFeedback();
  const showPageFeedback = useSaveFeedback();
  const timezoneFeedback = useSaveFeedback();
  const proxyFeedback = useSaveFeedback();
  const aboutFeedback = useSaveFeedback();
  const cacheFeedback = useSaveFeedback();
  const [cacheUsage, setCacheUsage] = useState<{ bytes: number; files: number } | null>(null);
  const [cacheBusy, setCacheBusy] = useState(false);
  const [cacheMessage, setCacheMessage] = useState<string | null>(null);
  const [cacheConfirm, setCacheConfirm] = useState(false);
  const cacheLimit = s.settings.settings.general.cacheMaxSizeMiB ?? 512;
  const [cacheLimitDraft, setCacheLimitDraft] = useState(String(cacheLimit));
  useEffect(() => setCacheLimitDraft(String(cacheLimit)), [cacheLimit]);
  const loadCacheUsage = () => getCacheUsage().then((view) => setCacheUsage(view.usage)).catch(() => undefined);
  useEffect(() => { void loadCacheUsage(); }, []);
  const clearCache = async () => {
    setCacheBusy(true); setCacheMessage(null);
    try { await clearCacheFiles(); await loadCacheUsage(); setCacheMessage(t("已清空")); }
    catch (error) { setCacheMessage(error instanceof Error ? error.message : String(error)); }
    finally { setCacheBusy(false); }
  };
  const proxyValue = s.settings.settings.general.proxy;
  const noProxyValue = s.settings.settings.general.noProxy;
  const [proxyInput, setProxyInput] = useState(proxyValue);
  const [proxyFocused, setProxyFocused] = useState(false);
  useEffect(() => setProxyInput(proxyValue), [proxyValue]);
  const saveProxy = async () => {
    if (proxyInput === proxyValue) return true;
    return proxyFeedback.save({ general: { proxy: proxyInput } });
  };
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  return (
    <>
      <PageHead title={t("通用设置")} desc={t("时区、网络代理、个人信息、登录密码和账号。主题和配色在「外观」里。")} />

      <Group>
        <div className="lbl">{t("界面语言")}</div>
        <Seg items={[{ key: "zh-CN", label: t("中文") }, { key: "en", label: "English" }]} value={s.locale} disabled={languageFeedback.busy} onChange={(locale) => void languageFeedback.save({ general: { locale } })} />
        <SaveFeedback message={languageFeedback.message} />
      </Group>

      <Group>
        <div className="lbl">{t("时区")}</div>
        <TimezoneField value={s.settings.settings.general.timezone} onSave={(timezone) => timezoneFeedback.save({ general: { timezone } })} />
        <SaveFeedback message={timezoneFeedback.message} />
        <div className="note">{t("助手的「现在时间」和定时任务都按这个时区算。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("网络代理")}</div>
        <div className="field">
          <input
            value={proxyFocused ? proxyInput : maskProxy(proxyInput)}
            placeholder={t("如 http://用户名:密码@127.0.0.1:7890")}
            disabled={proxyFeedback.busy}
            onFocus={() => setProxyFocused(true)}
            onChange={(e) => setProxyInput(e.target.value)}
            onBlur={() => { setProxyFocused(false); void saveProxy().then((ok) => { if (!ok) setProxyInput(proxyValue); }); }}
          />
        </div>
        <SaveFeedback message={proxyFeedback.message} />
        <div className="lbl sub">{t("不走代理的地址")}</div>
        <AutoField value={noProxyValue} placeholder={t("如 localhost,127.0.0.1,::1")} onSave={(noProxy) => proxyFeedback.save({ general: { noProxy } })} />
        <div className="note">{t("填了以后，Hob 连接模型、插件、网页搜索，以及助手运行的命令，都通过这个代理。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("缓存")}</div>
        <div className="field">
          <input aria-label={t("缓存上限（MiB）")} type="number" min="0" max="65536" step="1" value={cacheLimitDraft} disabled={cacheBusy || cacheFeedback.busy} onChange={(event) => setCacheLimitDraft(event.target.value)} onBlur={() => { const value = cacheLimitDraft.trim() === "" ? Number.NaN : Number(cacheLimitDraft); if (!Number.isSafeInteger(value) || value < 0 || value > 65536) { setCacheLimitDraft(String(cacheLimit)); setCacheMessage(t("请输入 0 到 65536 之间的整数。")); return; } setCacheMessage(null); if (value !== cacheLimit) void cacheFeedback.save({ general: { cacheMaxSizeMiB: value } }).then(() => void loadCacheUsage()); }} />
        </div>
        <div className="note">{cacheUsage ? t("占用 {size}，共 {files} 个文件。上限只管理可再生的缩略图缓存；填 0 不自动清理。", { size: fmtBytes(cacheUsage.bytes), files: cacheUsage.files }) : t("正在读取缓存占用…")}</div>
        <button type="button" className="hob-btn" disabled={cacheBusy || !cacheUsage?.files} onClick={() => setCacheConfirm(true)}>{t("清空缩略图缓存")}</button>
        <SaveFeedback message={cacheFeedback.message ?? cacheMessage} />
      </Group>

      <Group>
        <div className="lbl">{t("展示页面")}</div>
        <button className={`tog${s.settings.settings.general.showPage === false ? " off" : ""}`} aria-label={t("展示页面")} aria-pressed={s.settings.settings.general.showPage !== false} disabled={showPageFeedback.busy} onClick={() => void showPageFeedback.save({ general: { showPage: s.settings.settings.general.showPage === false } })} />
        <SaveFeedback message={showPageFeedback.message} />
        <div className="note">{t("允许助手把适合可视化的内容展示为页面。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("对话框显示模型选择")}</div>
        <button
          type="button"
          className={`tog${s.composerModelPicker ? "" : " off"}`}
          aria-label={t("对话框显示模型选择")}
          aria-pressed={s.composerModelPicker}
          onClick={() => setComposerModelPicker(!s.composerModelPicker)}
        />
        <div className="note">{t("开启后在聊天输入框中直接显示对话模型切换按钮；关闭时仍可在「+」菜单中切换。")}</div>
      </Group>

      <DesktopGeneralCard />

      <Group>
        <div className="lbl">{t("个人信息")}</div>
        <div className="lbl sub">{t("称呼")}</div>
        <AutoField placeholder={t("如「王先生」")} value={about.name} onSave={(name) => aboutFeedback.save({ general: { aboutYou: { name: name.trim() } } })} />
        <div className="lbl sub">{t("语言")}</div>
        <AutoField placeholder={t("如「中文」")} value={about.language} onSave={(language) => aboutFeedback.save({ general: { aboutYou: { language: language.trim() } } })} />
        <div className="lbl sub">{t("其他")}</div>
        <AutoField multiline placeholder={t("如「不要看融资新闻」")} value={about.notes} onSave={(notes) => aboutFeedback.save({ general: { aboutYou: { notes } } })} />
        <SaveFeedback message={aboutFeedback.message} />
        <div className="note">{t("所有助手都会参考这些信息；未填写的项不使用。")}</div>
      </Group>

      <Group>
        <div className="formcard">
          <PasswordSection onDone={setNotice} />
          {notice ? <div className="note">{notice}</div> : null}
        </div>
      </Group>

      <Group>
        <div className="lbl">{t("账号")}</div>
        <AccountSection />
      </Group>
      {cacheConfirm ? <DialogShell label={t("清空缩略图缓存")} title={t("清空缩略图缓存")} onClose={() => setCacheConfirm(false)} onSubmit={(event) => { event.preventDefault(); setCacheConfirm(false); void clearCache(); }} actions={<><button type="button" className="hob-btn" onClick={() => setCacheConfirm(false)}>{t("取消")}</button><button type="submit" className="hob-btn hob-btn-primary" disabled={cacheBusy}>{t("清空")}</button></>}>
        <p>{t("确认清空可再生的缩略图缓存吗？")}</p>
      </DialogShell> : null}
    </>
  );
}

function TimezoneField({ value, onSave }: { value: string; onSave: (zone: string) => Promise<boolean> }) {
  const all = timezones();
  const [query, setQuery] = useState(value);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);

  useEffect(() => setQuery(value), [value]);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const matches = all.filter((zone) => zone.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 40);

  const commit = (zone: string) => {
    setOpen(false);
    setError(null);
    setQuery(zone);
    if (zone !== value) void onSave(zone).then((ok) => { if (!ok) setQuery(value); });
  };

  return (
    <div className="tz" ref={wrap}>
      <label className="field">
        <input
          value={query}
          placeholder={t("搜索时区，如 Berlin")}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onBlur={() => {
            if (query.trim() !== value) {
              if (all.includes(query.trim())) commit(query.trim());
              else { setQuery(value); setError(t("时区无效，请从列表中选择。")); }
            }
          }}
        />
      </label>
      {error ? <div className="badline" role="status">{error}</div> : null}
      {open && matches.length ? (
        <div className="tzlist">
          {matches.map((zone) => (
            <button key={zone} className={zone === value ? "sel" : ""} onMouseDown={(e) => e.preventDefault()} onClick={() => commit(zone)}>
              {zone}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function PasswordSection({ onDone }: { onDone: (text: string) => void }) {
  const [old, setOld] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (busy) return;
    if (!old || !next) {
      onDone(t("请填写旧密码和新密码。"));
      return;
    }
    if (next !== again) {
      onDone(t("两次输入的新密码不一致。"));
      return;
    }
    setBusy(true);
    const error = await changePassword(old, next);
    setBusy(false);
    if (error) {
      onDone(t("修改失败：{error}", { error }));
      return;
    }
    setOld("");
    setNext("");
    setAgain("");
    onDone(t("密码已修改。"));
  };

  return (
    <>
      <div className="lbl">{t("登录密码")}</div>
      <div className="field">
        <input type="password" placeholder={t("旧密码")} value={old} onChange={(e) => setOld(e.target.value)} />
      </div>
      <div className="field">
        <input type="password" placeholder={t("新密码")} value={next} onChange={(e) => setNext(e.target.value)} />
      </div>
      <div className="field">
        <input type="password" placeholder={t("再次输入新密码")} value={again} onChange={(e) => setAgain(e.target.value)} />
      </div>
      <SaveRow saved={false} error={null}>
        {old || next || again ? <span className="note">{t("未保存的修改")}</span> : null}
        <button className="hob-btn" disabled={busy || !(old || next || again)} onClick={() => { setOld(""); setNext(""); setAgain(""); onDone(""); }}>{t("取消")}</button>
        <button className="hob-btn hob-btn-primary" onClick={() => void submit()} disabled={busy || !old || !next || !again}>
          {busy ? t("正在验证…") : t("保存")}
        </button>
      </SaveRow>
    </>
  );
}

/** 行内选择：显示当前值和上下箭头。 */
function ValuePick<V extends string>({
  value,
  options,
  label,
  icon,
  align = "right",
  onChange,
}: {
  value: V;
  options: { value: V; text: string; meta?: string; icon?: ReactNode }[];
  label: string;
  icon?: IconName;
  align?: "left" | "right";
  onChange: (next: V) => void;
}) {
  return (
    <span className="ctl">
      {icon ? <Icon name={icon} size={14} /> : null}
      <Select align={align} aria-label={label} value={value} onChange={(next) => onChange(next as V)} options={options.map((item) => ({ value: item.value, label: item.text, meta: item.meta, icon: item.icon }))} />
    </span>
  );
}

/** 思考强度：灯泡 + 档位（和能力图标里的「推理」同一个灯泡）。不支持推理的模型不显示。 */
function ThinkingPicker({
  value,
  model,
  onChange,
}: {
  value: ThinkingLevel;
  model: ModelInfo | undefined;
  onChange: (next: ThinkingLevel) => void;
}) {
  const levels = thinkingLevels(model);
  if (levels.length === 1) return null;
  return (
    <ValuePick
      value={value}
      label={t("思考强度")}
      icon="bulb"
      options={levels.map((level) => ({ value: level, text: thinkingText(level) }))}
      onChange={onChange}
    />
  );
}

/** 模型能力：图片输入、推理用图标，上下文只写数字；悬停有完整说明。 */
function CapIcons({ info }: { info: ModelInfo }) {
  const context = contextText(info.contextWindow);
  return (
    <span className="caps">
      {info.input.includes("image") ? (
        <span title={t("支持图片输入")} aria-label={t("支持图片输入")}>
          <Icon name="image" size={14} />
        </span>
      ) : null}
      {info.reasoning ? (
        <span title={t("支持推理")} aria-label={t("支持推理")}>
          <Icon name="bulb" size={14} />
        </span>
      ) : null}
      <span className="ctx" title={t("上下文 {context}", { context })}>
        {context}
      </span>
    </span>
  );
}

/** 设置 → 模型服务：统一入口，顶部切换「服务商与模型」和「默认模型与分派」。 */
function ModelServicesSection({ initialTab, narrow }: { initialTab: "providers" | "defaults"; narrow: boolean }) {
  const { update } = useModelSettings();

  return (
    <ModelServicesWorkbench
      initialTab={initialTab}
      narrow={narrow}
      renderUseEditor={(entry, info) => (
        <ModelUseEditor entry={entry} info={info} collapsible update={(patch) => update(entry.ref, patch)} />
      )}
      renderDefaultsTab={(props) => <DefaultModelsTab {...props} />}
    />
  );
}

function modelUseState(entry: RosterEntry, info?: ModelInfo) {
  return {
    scores: entry.scores ?? guessModelScores(info ?? { id: entry.ref.split("/").at(-1) ?? entry.ref, name: "", reasoning: false }),
    unconfirmed: !entry.scores || entry.scoresConfirmed !== true,
  };
}

function ModelUseEditor({ entry, info, update, collapsible = false }: { entry: RosterEntry; info?: ModelInfo; update: (patch: Partial<RosterEntry>) => void; collapsible?: boolean }) {
  const initial = modelUseState(entry, info);
  const [expanded, setExpanded] = useState(!collapsible);
  const [scores, setScores] = useState(initial.scores);
  const [note, setNote] = useState(entry.note);
  const dragging = useRef(false);
  const latest = useRef(scores);
  latest.current = scores;
  useEffect(() => { if (!dragging.current) setScores(modelUseState(entry, info).scores); }, [entry.scores, info]);
  useEffect(() => setNote(entry.note), [entry.note]);
  const save = (next: typeof scores) => update({ scores: next, scoresConfirmed: true });
  const release = () => {
    if (!dragging.current) return;
    dragging.current = false;
    const saved = entry.scores;
    const next = latest.current;
    if (!saved || entry.scoresConfirmed !== true || saved.smart !== next.smart || saved.cost !== next.cost || saved.speed !== next.speed) save(next);
  };
  if (collapsible && !expanded) return <Disclosure className="model-use-disclosure" label={t("用途说明")} count={scoreSummary(entry.scores ?? scores)} open={false} onToggle={() => setExpanded(true)} />;
  const names = { smart: t("智能程度"), cost: t("成本"), speed: t("速度") } as const;
  const content = (
    <div className="group">
      <div className="ms-use-head">
        <span className="note">{t("Hob 按用途选择分派任务的模型。")} {initial.unconfirmed ? t("数值按模型名称推测，请确认。") : ""}</span>
        {initial.unconfirmed ? (
          <button type="button" className="hob-btn ms-confirm-score-btn" onClick={() => save(latest.current)}>
            {t("确认当前评分")}
          </button>
        ) : null}
      </div>
      {(Object.keys(names) as (keyof typeof names)[]).map((kind) => (
        <div className="score-row" key={kind}>
          <div className="score-head">
            <label htmlFor={`${entry.ref}-${kind}`}>{names[kind]}</label>
            <span>{scoreLabel(kind, scores[kind])} · {scores[kind]}%</span>
          </div>
          <input id={`${entry.ref}-${kind}`} className="score-range" type="range" min="0" max="100" step="5" value={scores[kind]}
            onChange={(e) => { dragging.current = true; setScores({ ...latest.current, [kind]: Number(e.target.value) }); }}
            onPointerUp={release} onTouchEnd={release} onKeyUp={release} onBlur={release} />
          <div className="score-ticks">
            {SCORE_STAGES[kind].map((stage) => (
              <button type="button" key={stage.value} style={{ left: `${stage.value}%` }} className={stage.value === 0 ? "first" : stage.value === 100 ? "last" : undefined}
                aria-pressed={t(stage.label) === scoreLabel(kind, scores[kind])}
                onClick={() => { const next = { ...latest.current, [kind]: stage.value }; setScores(next); save(next); }}>{stage.label}</button>
            ))}
          </div>
        </div>
      ))}
      <div className="field"><input value={note} onChange={(e) => setNote(e.target.value)} onBlur={() => { if (note !== entry.note) update({ note }); }} onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} placeholder={t("补充说明（选填），如「中文写作特别好」")} /></div>
    </div>
  );
  return collapsible ? <Disclosure className="model-use-disclosure" label={t("用途说明")} count={scoreSummary(entry.scores ?? scores)} open onToggle={() => setExpanded(false)}>{content}</Disclosure> : content;
}

/** 模型设置的读写：名单（可用模型）和默认角色。 */
function useModelSettings() {
  const s = useApp();
  const models = s.settings.settings.models;
  const feedback = useSaveFeedback();
  const save = (patch: Partial<typeof models>) => void feedback.save({ models: patch });
  const setRoster = (roster: RosterEntry[]) => save({ roster });
  const update = (ref: string, patch: Partial<RosterEntry>) =>
    void feedback.save((current) => ({ models: { roster: current.models.roster.map((entry) => entry.ref === ref ? { ...entry, ...patch } : entry) } }));
  const roles = (ref: string) =>
    [models.conversation.ref === ref ? t("对话") : null, models.work.ref === ref ? t("任务执行") : null, models.suggest?.ref === ref ? t("推荐提问") : null].filter(
      (role): role is string => role !== null,
    );
  return { models, save, setRoster, update, roles, feedback };
}

function roleLabel(key: "conversation" | "work" | "suggest"): string {
  return key === "conversation" ? t("对话") : key === "work" ? t("任务执行") : t("推荐提问");
}

function SubBack({ label }: { label?: string }) {
  const title = label ?? t("返回");
  return (
    <button type="button" className="subback" onClick={closeSub}>
      <Icon name="left" size={15} />
      {title}
    </button>
  );
}

function DefaultModelsTab({
  providersView,
  modelsView,
  providerNames,
  onProvidersView,
  onThinkingSaved,
  onJumpToProviders,
}: DefaultModelsRenderProps) {
  const providers = useApp().settings.settings.providers;
  const { models, save, setRoster, update, roles, feedback } = useModelSettings();
  const [activeRef, setActiveRef] = useState<string | null>(null);
  const [editingSpecRef, setEditingSpecRef] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  if (!modelsView) return <Empty>{t("正在读取模型列表…")}</Empty>;

  const byRef = new Map(modelsView.models.map((model) => [model.ref, model]));
  const providerLabel = (providerId?: string) => (providerId ? providerNames[providerId] ?? providerId : "");
  const suggestOff = "__suggest_off__";
  const pickOptions = (current: string) => [
    ...(models.roster.length ? [] : [{ value: "", text: t("未设置") }]),
    ...models.roster
      .filter((entry) => byRef.has(entry.ref) || entry.ref === current)
      .map((entry) => {
        const info = byRef.get(entry.ref);
        return {
          value: entry.ref,
          // 「站名 · 模型名」：几个中转站有同名模型时才分得清
          text: modelLabel(entry.ref, modelsView.models, providers),
          meta: info ? providerLabel(info.provider) : undefined,
          icon: <BrandIcon size={20} brand={brandForRef(entry.ref, modelsView.models, providers)} />,
        };
      }),
  ];
  const role = (key: "conversation" | "work", label: string, pickLabel: string) => (
    <div className="mline">
      <span className="k">{label}</span>
      <span className="vals">
        <ValuePick
          value={models[key].ref}
          label={pickLabel}
          options={pickOptions(models[key].ref)}
          onChange={(ref) => save({ [key]: { ref, thinking: fitThinking(byRef.get(ref), models[key].thinking) } })}
        />
        <ThinkingPicker
          value={fitThinking(byRef.get(models[key].ref), models[key].thinking)}
          model={byRef.get(models[key].ref)}
          onChange={(thinking) => save({ [key]: { ...models[key], thinking } })}
        />
      </span>
    </div>
  );
  const suggestRef = models.suggest === null ? suggestOff : models.suggest?.ref ?? "";
  const suggestOptions = [
    { value: "", text: t("跟随对话模型") },
    { value: suggestOff, text: currentLocale() === "en" ? t("推荐提问关闭") : t("关闭") },
    ...pickOptions(models.suggest?.ref ?? ""),
  ];

  const unavailableEntries = models.roster.filter((entry) => !byRef.has(entry.ref) && roles(entry.ref).length === 0);
  const q = query.trim().toLowerCase();
  const visibleRoster = q
    ? models.roster.filter((entry) => {
        const info = byRef.get(entry.ref);
        const hay = `${entry.ref} ${info?.name ?? ""} ${providerLabel(info?.provider)}`.toLowerCase();
        return hay.includes(q);
      })
    : models.roster;

  const activeEntry = activeRef ? models.roster.find((e) => e.ref === activeRef) ?? null : null;
  const activeInfo = activeEntry ? byRef.get(activeEntry.ref) : undefined;

  const specTarget = (() => {
    if (!editingSpecRef) return null;
    const slash = editingSpecRef.indexOf("/");
    if (slash < 0) return null;
    const pid = editingSpecRef.slice(0, slash);
    const mid = editingSpecRef.slice(slash + 1);
    const prov = providersView.providers.find((p) => p.id === pid);
    if (!prov) return null;
    const thinking = (providersView.models[pid] ?? []).find((m) => m.id === mid);
    const model = prov.kind === "custom" ? prov.models.find((m) => m.id === mid) : thinking;
    if (!model) return null;
    return { prov, model, thinking, entry: models.roster.find((e) => e.ref === editingSpecRef), info: byRef.get(editingSpecRef) };
  })();

  return (
    <>
      <SaveFeedback message={feedback.message} toast />

      <Group>
        <div className="lbl">{t("默认模型")}</div>
        <div className="group-card settings-card">
          {role("conversation", t("对话"), t("对话模型"))}
          {role("work", t("任务执行"), t("默认任务模型"))}
          <div className="mline">
            <span className="k">{t("推荐提问模型")}</span>
            <span className="vals">
              <ValuePick
                value={suggestRef}
                label={t("推荐提问模型")}
                options={suggestOptions}
                onChange={(ref) => save({ suggest: ref === suggestOff ? null : ref ? { ref, thinking: "off" } : { ref: "", thinking: "off" } })}
              />
            </span>
          </div>
        </div>
        <div className="note">{t("助手每轮做完后，用推荐提问模型在输入框上方推荐你接下来可能说的话；任务分派未指定模型时使用任务执行模型。")}</div>
        <div className="lbl">{t("任务的思考档")}</div>
        <Seg items={[{ key: "auto", label: t("助手按任务选择") }, { key: "fixed", label: t("固定使用默认档") }]} value={models.thinkingChoice ?? "auto"} disabled={feedback.busy} onChange={(thinkingChoice) => save({ thinkingChoice })} />
        <div className="note">{t("按任务选择时，助手会给简单的活用低档、复杂的活用高档；固定时一律使用上面设置的默认档。")}</div>
      </Group>

      <Group>
        <div className="lbl-row">
          <div className="lbl">{t("已启用模型与分派权重 ({n})", { n: models.roster.length })}</div>
          <button type="button" className="more" onClick={() => onJumpToProviders()}>{t("去服务商管理模型 →")}</button>
        </div>

        {unavailableEntries.length ? (
          <div className="ms-stale-banner">
            <span>{t("有 {n} 个已失效模型（所属服务商已移除或未配置 Key）", { n: unavailableEntries.length })}</span>
            <button
              type="button"
              className="hob-btn"
              disabled={feedback.busy}
              onClick={() => setRoster(models.roster.filter((e) => !unavailableEntries.some((u) => u.ref === e.ref)))}
            >
              {t("一键清理")}
            </button>
          </div>
        ) : null}

        {models.roster.length > 5 ? (
          <div className="ms-search">
            <Icon name="search" size={14} className="ms-search-ic" />
            <input value={query} placeholder={t("搜索已启用模型…")} onChange={(e) => setQuery(e.target.value)} />
            {query ? (
              <button type="button" className="ms-search-clear" onClick={() => setQuery("")} aria-label={t("清除搜索")}>
                <Icon name="close" size={12} />
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="group-card settings-card">
          {visibleRoster.length ? visibleRoster.map((entry) => {
            const info = byRef.get(entry.ref);
            const name = info?.name ?? entry.ref;
            const usage = modelUseState(entry, info);
            const entryRoles = roles(entry.ref);
            const canQuickRemove = !info && entryRoles.length === 0;
            return (
              <div className={`ms-roster-row${info ? "" : " gone"}`} key={entry.ref}>
                <button
                  type="button"
                  className="list-row model-row ms-roster-btn"
                  onClick={() => setActiveRef(entry.ref)}
                >
                  <span className="mtop">
                    <BrandIcon size={28} brand={brandForRef(entry.ref, modelsView.models, providers)} />
                    {info ? <span className="mprov">{providerLabel(info.provider)}</span> : null}
                    <span className="mname">{name}</span>
                    <span className="sp" />
                    {info ? <CapIcons info={info} /> : <span className="mbad">{t("不可用")}</span>}
                    <Icon name="chev" size={14} />
                  </span>
                  <span className="mprev">
                    {entryRoles.map((label) => (
                      <span className="mrole" key={label}>
                        {roleLabel(label === t("对话") ? "conversation" : label === t("任务执行") ? "work" : "suggest")}
                      </span>
                    ))}
                    {scoreSummary(usage.scores)}
                    {usage.unconfirmed && info ? <span className="model-use-warning">{t("请确认用途")}</span> : null}
                    {!info ? ` · ${t("该模型的服务商已删除或未配置 Key")}` : null}
                  </span>
                </button>
                {canQuickRemove ? (
                  <button
                    type="button"
                    className="hob-btn ms-quick-remove"
                    disabled={feedback.busy}
                    onClick={() => setRoster(models.roster.filter((item) => item.ref !== entry.ref))}
                  >
                    {t("移除")}
                  </button>
                ) : null}
              </div>
            );
          }) : (
            <Empty>{models.roster.length ? t("没有匹配的模型。") : t("还没有已启用的模型，点击右上角「去服务商管理模型」开启需要的模型。")}</Empty>
          )}
          <button type="button" className="maddrow" onClick={() => onJumpToProviders()}>
            <Icon name="plus" size={16} />
            {t("管理服务商与启用模型")}
          </button>
        </div>
        <div className="note">{t("点击任意模型可快速设为默认角色、调整分派权重与思考强度，或直达模型参数配置。")}</div>
      </Group>

      {activeEntry ? (
        <RosterModelDialog
          entry={activeEntry}
          info={activeInfo}
          models={models}
          providerName={providerLabel(activeInfo?.provider)}
          hasProviderConfig={Boolean(activeInfo && providersView.providers.some((p) => p.id === activeInfo.provider))}
          usedRoles={roles(activeEntry.ref)}
          busy={feedback.busy}
          onClose={() => setActiveRef(null)}
          onSetDefault={(kind) => {
            if (!activeInfo) return;
            if (kind === "suggest") {
              save({ suggest: models.suggest?.ref === activeEntry.ref ? { ref: "", thinking: "off" } : { ref: activeEntry.ref, thinking: "off" } });
            } else {
              save({ [kind]: { ref: activeEntry.ref, thinking: fitThinking(activeInfo, models[kind].thinking) } });
            }
          }}
          onUpdate={(patch) => update(activeEntry.ref, patch)}
          onRemove={() => {
            setRoster(models.roster.filter((item) => item.ref !== activeEntry.ref));
            setActiveRef(null);
          }}
          onEditSpecs={() => {
            const target = activeEntry.ref;
            setActiveRef(null);
            setEditingSpecRef(target);
          }}
          onJumpProvider={() => {
            const pid = activeInfo?.provider;
            setActiveRef(null);
            onJumpToProviders(pid);
          }}
        />
      ) : null}

      {specTarget ? (
        <ModelConfigDialog
          providerId={specTarget.prov.id}
          providerName={providerLabel(specTarget.prov.id) || specTarget.prov.id}
          providerKind={specTarget.prov.kind}
          providerApi={specTarget.prov.kind === "custom" ? specTarget.prov.api : undefined}
          model={specTarget.model}
          thinkingInfo={specTarget.thinking}
          rosterEntry={specTarget.entry}
          modelInfo={specTarget.info}
          defaultRoles={roles(`${specTarget.prov.id}/${specTarget.model.id}`)}
          onClose={() => setEditingSpecRef(null)}
          onSaveModel={specTarget.prov.kind === "custom"
            ? async (patch) => {
                const { id, keyConfigured: _, ...body } = specTarget.prov as Extract<ProviderView, { kind: "custom" }>;
                const nextModels = body.models.map((m) => (m.id === specTarget.model.id ? { ...m, ...patch } : m));
                const res = await saveProvider(id, { ...body, models: nextModels });
                if (!res.ok) return false;
                onProvidersView(res.view);
                return true;
              }
            : undefined}
          onThinkingSaved={(thinking, settings) => onThinkingSaved(specTarget.prov.id, thinking, settings)}
          renderUseEditor={(entry, info) => (
            <ModelUseEditor entry={entry} info={info} collapsible update={(patch) => update(entry.ref, patch)} />
          )}
        />
      ) : null}
    </>
  );
}

function RosterModelDialog({
  entry,
  info,
  models,
  providerName,
  hasProviderConfig,
  usedRoles,
  busy,
  onClose,
  onSetDefault,
  onUpdate,
  onRemove,
  onEditSpecs,
  onJumpProvider,
}: {
  entry: RosterEntry;
  info?: ModelInfo;
  models: SettingsFile["settings"]["models"];
  providerName: string;
  hasProviderConfig: boolean;
  usedRoles: string[];
  busy: boolean;
  onClose: () => void;
  onSetDefault: (kind: "conversation" | "work" | "suggest") => void;
  onUpdate: (patch: Partial<RosterEntry>) => void;
  onRemove: () => void;
  onEditSpecs: () => void;
  onJumpProvider: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const isConv = models.conversation.ref === entry.ref;
  const isWork = models.work.ref === entry.ref;
  const isSuggest = models.suggest?.ref === entry.ref;

  return (
    <DialogShell
      label={t("模型分派与默认设置")}
      title={info?.name ?? entry.ref}
      className="ms-dialog"
      dismissible={!busy}
      onClose={onClose}
      onSubmit={(e) => { e.preventDefault(); onClose(); }}
      actions={
        <>
          {usedRoles.length === 0 ? (
            confirming ? (
              <div className="ms-inline-confirm">
                <span>{t("确定停用？")}</span>
                <button type="button" className="hob-btn" disabled={busy} onClick={() => setConfirming(false)}>{t("取消")}</button>
                <button type="button" className="hob-btn hob-btn-danger" disabled={busy} onClick={onRemove}>{t("确认移除")}</button>
              </div>
            ) : (
              <button type="button" className="hob-btn ms-btn-ghost-danger" disabled={busy} onClick={() => setConfirming(true)}>
                {t("从可用模型中移除")}
              </button>
            )
          ) : null}
          <span className="sp" />
          {hasProviderConfig ? (
            <button type="button" className="hob-btn" disabled={busy} onClick={onEditSpecs}>
              {t("编辑参数与思考档")}
            </button>
          ) : null}
          <button type="submit" className="hob-btn hob-btn-primary">{t("完成")}</button>
        </>
      }
    >
      <div className="ms-mcfg-body">
        <div className="ms-mcfg-ref mono" style={{ marginTop: -4 }}>
          {entry.ref}{providerName ? ` · ${providerName}` : ""}
        </div>

        {info ? (
          <>
            <div className="ms-mcfg-section">
              <div className="lbl">{t("设为默认角色")}</div>
              <div className="ms-role-btns">
                <button type="button" className={`ms-role-btn${isConv ? " on" : ""}`} disabled={busy || isConv} onClick={() => onSetDefault("conversation")}>
                  <Icon name={isConv ? "check" : "plus"} size={13} />
                  {isConv ? t("当前对话默认") : t("设为对话默认")}
                </button>
                <button type="button" className={`ms-role-btn${isWork ? " on" : ""}`} disabled={busy || isWork} onClick={() => onSetDefault("work")}>
                  <Icon name={isWork ? "check" : "plus"} size={13} />
                  {isWork ? t("当前任务默认") : t("设为任务默认")}
                </button>
                <button type="button" className={`ms-role-btn${isSuggest ? " on" : ""}`} disabled={busy} onClick={() => onSetDefault("suggest")}>
                  <Icon name={isSuggest ? "check" : "plus"} size={13} />
                  {isSuggest ? t("取消推荐提问默认") : t("设为推荐提问")}
                </button>
              </div>
            </div>

            {info.reasoning ? (
              <div className="ms-mcfg-section">
                <div className="ms-mcfg-card">
                  <div className="mline">
                    <span className="k">{t("分派时的思考强度")}</span>
                    <ThinkingPicker
                      value={fitThinking(info, entry.thinking ?? models.work.thinking)}
                      model={info}
                      onChange={(thinking) => onUpdate({ thinking })}
                    />
                  </div>
                </div>
                <div className="note">{t("助手把任务分派给这个模型时使用。作为默认模型时，以「默认模型」中的设置为准。")}</div>
              </div>
            ) : null}

            <div className="ms-mcfg-section">
              <div className="lbl">{t("用途说明")}</div>
              <ModelUseEditor entry={entry} info={info} update={onUpdate} />
            </div>

            <div className="ms-mcfg-section">
              <div className="lbl-row">
                <div className="lbl">{t("信息")}</div>
                {hasProviderConfig ? (
                  <button type="button" className="more" onClick={onJumpProvider}>{t("前往所属服务商 →")}</button>
                ) : null}
              </div>
              <div className="kvcard">
                <div className="kvrow">
                  <span className="k">{t("服务商")}</span>
                  <span className="v">{providerName || info.provider}</span>
                </div>
                <div className="kvrow">
                  <span className="k kicon"><Icon name="image" size={14} />{t("图片输入")}</span>
                  <span className="v">{info.input.includes("image") ? t("支持") : t("不支持")}</span>
                </div>
                <div className="kvrow">
                  <span className="k kicon"><Icon name="bulb" size={14} />{t("推理")}</span>
                  <span className="v">{info.reasoning ? t("支持") : t("不支持")}</span>
                </div>
                <div className="kvrow">
                  <span className="k">{t("上下文")}</span>
                  <span className="v">{contextText(info.contextWindow)}</span>
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="ms-mcfg-section">
            <div className="badline">{t("该模型的服务商已删除或未配置 Key，当前不可用，可直接从可用模型中移除。")}</div>
          </div>
        )}

        {usedRoles.length ? (
          <div className="note">{t("这是 {roles} 的默认模型。要移除，请先在「默认模型」中更换。", { roles: usedRoles.join(t("和")) })}</div>
        ) : null}
      </div>
    </DialogShell>
  );
}

function WorkSection() {
  const s = useApp();
  const work = s.settings.settings.work;
  const retry = s.settings.settings.retry ?? { enabled: true, autoContinue: true };
  const feedback = useSaveFeedback();
  const retryFeedback = useSaveFeedback();
  const save = (patch: Partial<typeof work>) => feedback.save({ work: patch });
  const saveRetry = (patch: Partial<typeof retry>) => retryFeedback.save({ retry: patch });

  return (
    <>
      <PageHead title={t("任务")} desc={t("任务并行数、无响应判定时间、模型调用重试，以及全部任务的任务记录。")} />

      <Group>
        <div className="lbl">{t("模型调用自动重试")}</div>
        <button
          type="button"
          className={`tog${retry.enabled ? "" : " off"}`}
          aria-label={t("模型调用自动重试")}
          aria-pressed={retry.enabled}
          disabled={retryFeedback.busy}
          onClick={() => void saveRetry({ enabled: !retry.enabled })}
        />
        <SaveFeedback message={retryFeedback.message} />
        <div className="note">{t("模型调用遇到网络错误、超时、5xx、429 或空响应时自动重试 3 次（1 秒、3 秒、8 秒），重试进度显示在对话里。关掉后失败立即报错。")}</div>
        <div className="lbl sub">{t("重试失败后自动继续")}</div>
        <button
          type="button"
          className={`tog${retry.autoContinue ? "" : " off"}`}
          aria-label={t("重试失败后自动继续")}
          aria-pressed={retry.autoContinue}
          disabled={retryFeedback.busy}
          onClick={() => void saveRetry({ autoContinue: !retry.autoContinue })}
        />
        <div className="note">{t("重试全部失败后，过 30 秒自动接着跑一次；还是失败就停下来等你，不会一直转圈。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("最大并行任务数")}</div>
        <div className="ctl">
          <Select value={String(work.maxJobs)} disabled={feedback.busy} onChange={(value) => void save({ maxJobs: Number(value) })} options={[1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ value: String(n), label: String(n) }))} />
        </div>
        <div className="note">{t("同时运行的最大任务数，超出后排队。")}</div>
        <SaveFeedback message={feedback.message} />
      </Group>

      <Group>
        <div className="lbl">{t("无响应判定时间")}</div>
        <div className="lbl sub">{t("任务")}</div>
        <div className="ctl">
          <AutoField value={String(work.jobStallMinutes)} onSave={(value) => save({ jobStallMinutes: Number(value) })} />
          <span className="note">{t("分钟")}</span>
        </div>

        <div className="lbl sub">{t("助手回复")}</div>
        <div className="ctl">
          <AutoField value={String(work.routerStallMinutes)} onSave={(value) => save({ routerStallMinutes: Number(value) })} />
          <span className="note">{t("分钟")}</span>
        </div>
        <SaveFeedback message={feedback.message} />
        <div className="note">{t("修改后立即生效，无需重启。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("任务记录")}</div>
        <div className="ctl">
          <button className="hob-btn" onClick={() => openJobs()}>
            {t("查看全部任务")}
          </button>
        </div>
        <div className="note">{t("可查看每个任务的完整执行过程。")}</div>
      </Group>
    </>
  );
}

/** 设置 → 通知：总开关、五类事件开关、本机推送的权限、已订阅的设备。 */
function PushSection() {
  const s = useApp();
  const feedback = useSaveFeedback();
  const [view, setView] = useState<PushStatusView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [permission, setPermission] = useState<NotificationPermission | null>(null);
  const [subscribed, setSubscribed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const supportIssue = pushSupportIssue();
  const supported = supportIssue === null;

  /** 这台浏览器自己的状态：通知权限、浏览器里有没有订阅（列表里只有 endpoint 的 host，对不上号）。 */
  const readLocal = async () => {
    setPermission(supported && typeof Notification !== "undefined" ? Notification.permission : null);
    setSubscribed(supported ? Boolean(await currentSubscription().catch(() => null)) : false);
  };

  const refresh = async () => {
    const result = await loadPushStatus();
    if (result.ok) {
      setView(result.view);
      setLoadError(null);
    } else setLoadError(result.error);
    await readLocal();
  };

  useEffect(() => {
    void refresh();
    // 去浏览器的站点设置里改完权限回来，重新读一次
    const onVisible = () => { if (document.visibilityState === "visible") void readLocal(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const reset = () => { setError(null); setDone(null); };

  /** 总开关 / 事件开关：改完用服务端回的视图刷新，不自己猜。 */
  const patch = async (key: string, body: { enabled?: boolean; events?: Partial<PushEvents> }) => {
    if (busy) return;
    setBusy(key);
    reset();
    const result = await savePushConfig(body);
    setBusy(null);
    if (!result.ok) { setError(result.error); return; }
    setView(result.view);
  };

  /** 这台设备：在浏览器里订阅 / 退订（订阅按钮仍旧走旧接口，新接口只做开关和按 id 退订）。 */
  const toggleLocal = async () => {
    if (busy) return;
    setBusy("local");
    reset();
    const result = subscribed ? await disconnectPush() : await connectPush();
    setBusy(null);
    if (!result.ok) { setError(result.error); return; }
    setDone(subscribed ? t("此设备将不再接收推送") : t("此设备将接收推送"));
    await refresh();
  };

  const test = async (device: PushSubscriptionView) => {
    if (busy) return;
    setBusy(`test:${device.id}`);
    reset();
    const result = await sendTestPushToDevice(device.id);
    setBusy(null);
    if (!result.ok) {
      const issue = pushTestIssue(result.status);
      if (issue === "gone") {
        setError(t("这台设备已经不在了，列表已更新。"));
        await refresh();
      } else if (issue === "rejected") setError(t("推送服务拒绝了这条通知：{error}", { error: result.error }));
      else setError(result.error);
      return;
    }
    if (result.sent) setDone(t("测试通知已发送"));
    else if (result.removed) {
      // 推送服务说这台设备已经没了，服务端顺手删掉，列表跟着更新
      setError(t("这台设备的订阅已失效，已自动移除。"));
      await refresh();
    } else setDone(t("未发送：这台设备尚未订阅"));
  };

  const drop = async (device: PushSubscriptionView) => {
    if (busy) return;
    setBusy(`remove:${device.id}`);
    reset();
    const result = await removePushDeviceById(device.id);
    setBusy(null);
    setConfirmId(null);
    if (!result.ok) {
      if (pushTestIssue(result.status) === "gone") {
        setError(t("这台设备已经不在了，列表已更新。"));
        await refresh();
      } else setError(result.error);
      return;
    }
    setView(result.view);
    await readLocal();
  };

  if (loadError) {
    return (
      <>
        <PageHead title={t("通知")} desc={t("本机推送与已订阅的设备。")} />
        <div className="badline" role="status">{loadError}</div>
        <div className="ctl">
          <button className="hob-btn" onClick={() => void refresh()}>{t("重试")}</button>
        </div>
      </>
    );
  }
  if (!view) return <Empty>{t("正在读取推送设置…")}</Empty>;

  const perm = permissionState(permission);

  return (
    <>
      <PageHead title={t("通知")} desc={t("本机推送与已订阅的设备。")} />
      {error ? <div className="badline push-msg" role="status">{error}</div> : done ? <div className="okline push-msg" role="status">{done}</div> : null}

      <Group>
        <div className="lbl">{t("通知总开关")}</div>
        <div className="push-row">
          <span className="n">{t("接收通知")}</span>
          <button
            role="switch"
            aria-checked={view.enabled}
            aria-label={t("接收通知")}
            className={`tog${view.enabled ? "" : " off"}`}
            title={view.enabled ? t("关闭通知") : t("开启通知")}
            disabled={busy !== null}
            onClick={() => void patch("enabled", { enabled: !view.enabled })}
          />
        </div>
        <div className="note">{t("关掉后所有设备都收不到通知。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("通知内容")}</div>
        {PUSH_EVENT_KEYS.map((key) => {
          const label = pushEventLabel(key);
          const on = view.events[key];
          return (
            <Fragment key={key}>
              <div className="push-row">
                <span className="n">{label}</span>
                <button
                  role="switch"
                  aria-checked={on}
                  aria-label={label}
                  className={`tog${on ? "" : " off"}`}
                  title={on ? t("关闭这个通知") : t("开启这个通知")}
                  disabled={busy !== null}
                  onClick={() => void patch(`event:${key}`, { events: { [key]: !on } })}
                />
              </div>
              {key === "routine" ? <div className="note">{t("定时任务的通知可能会比较吵。")}</div> : null}
            </Fragment>
          );
        })}
      </Group>

      <Group>
        <div className="lbl">{t("本机推送")}</div>
        {supported ? (
          <>
            <div className="push-row">
              <span className="n">{t("在这台设备上接收通知")}</span>
              <button
                role="switch"
                aria-checked={subscribed}
                aria-label={t("在这台设备上接收通知")}
                className={`tog${subscribed ? "" : " off"}`}
                title={subscribed ? t("关闭本机推送") : t("开启本机推送")}
                disabled={busy !== null}
                onClick={() => void toggleLocal()}
              />
            </div>
            <div className="push-row">
              <span className="n">{t("浏览器通知权限")}</span>
              <span className={`push-perm${perm.tone ? ` ${perm.tone}` : ""}`}>{perm.text}</span>
            </div>
            {permission === "denied" ? <div className="note">{t("已拒绝。在浏览器的站点设置里允许通知（点地址栏左侧的图标 → 通知 → 允许），改完刷新本页。")}</div> : null}
            {permission === "default" ? <div className="note">{t("还没允许。打开上面的开关时浏览器会问你要不要允许。")}</div> : null}
          </>
        ) : (
          <div className="sline">
            {supportIssue === "insecure-context"
              ? t("推送需要 HTTPS，请使用 HTTPS 访问 Hob。")
              : t("这个浏览器不支持推送：请使用 Chrome、Edge、Safari 16.4+，或在 iPhone 上将 Hob 添加到主屏幕。")}
          </div>
        )}
        <div className="note">{t("页面在前台时不推送，页面不在前台或锁屏时才推送。各助手还需在助手设置中开启「需要我回答或做完时通知我」。")}</div>
        <div className="note">{t("在 iPhone 上需先将 Hob 添加到主屏幕，再从主屏幕打开才能接收推送。")}</div>
      </Group>

      <Group>
        <div className="lbl">{t("已订阅的设备")}</div>
        {view.subscriptions.length ? view.subscriptions.map((device) => (
          <div className="dev" key={device.id}>
            <div className="dev-main">
              <span className="n">{pushDeviceTitle(device)}</span>
              <span className="tm">{device.endpointHost}</span>
              <span className="tm">{device.lastUsedAt ? t("最后使用 {when}", { when: fmtWhen(device.lastUsedAt) }) : t("还没有推送成功过")}</span>
            </div>
            <div className="dev-acts">
              {confirmId === device.id ? (
                <>
                  <span className="note">{t("确认删除？")}</span>
                  <button className="hob-btn" onClick={() => setConfirmId(null)}>{t("取消")}</button>
                  <button className="hob-btn hob-btn-danger" disabled={busy !== null} onClick={() => void drop(device)}>{t("确认删除")}</button>
                </>
              ) : (
                <>
                  <button className="hob-btn" disabled={busy !== null} onClick={() => void test(device)}>
                    {busy === `test:${device.id}` ? t("正在发送…") : t("发测试通知")}
                  </button>
                  <button className="del" title={t("删除这台设备")} disabled={busy !== null} onClick={() => setConfirmId(device.id)}>{t("移除")}</button>
                </>
              )}
            </div>
          </div>
        )) : (
          <>
            <Empty>{t("暂无已订阅的设备")}</Empty>
            <div className="note">{t("在你的浏览器里允许通知才能收到。")}</div>
            <div className="note">{t("手机上的 APK 收不到通知：它是 WebView 外壳，不支持 Web Push。要收到得用浏览器打开 Hob，再「添加到主屏幕」（iOS 需要 16.4 以上，并添加到主屏幕）。")}</div>
          </>
        )}
      </Group>

      <Group>
        <div className="lbl">{t("推送服务联系邮箱（选填）")}</div>
        <AutoField placeholder="name@example.com" value={s.settings.settings.push.email} onSave={(email) => feedback.save({ push: { email: email.trim() } })} />
        <SaveFeedback message={feedback.message} />
        <div className="note">{t("推送服务使用此地址联系你；留空使用 Hob 的项目主页。")}</div>
      </Group>
    </>
  );
}

const LORE_SAAS = "https://api.loremem.com";
/** 注册 / 登录入口：Token 小标题右边那个链接。 */
const LORE_LINKS = { saas: "https://app.loremem.com/login" };

const DEPLOYMENTS: { key: "saas" | "self" }[] = [{ key: "saas" }, { key: "self" }];
function deploymentLabel(key: "saas" | "self"): string {
  return key === "saas" ? t("Lore 云服务") : t("自部署");
}

const PROVIDERS: { key: MemoryProvider }[] = [{ key: "local" }, { key: "lore" }, { key: "off" }];
function memoryProviderLabel(key: MemoryProvider): string {
  if (key === "local") return t("本地记忆");
  if (key === "lore") return "Lore";
  return t("关闭");
}

function loreTestReason(reason: Exclude<LoreTestResult, { ok: true }>["reason"]): string {
  switch (reason) {
    case "invalid_url": return t("服务地址无效。");
    case "insecure_http": return t("公网地址必须使用 https，明文 http 仅允许本机或局域网地址。");
    case "missing_token": return t("缺少 API Token。");
    case "unauthorized": return t("API Token 被拒绝。");
    case "unreachable": return t("无法连接该地址。");
  }
}

const normalizeBase = (value: string) => value.trim().replace(/\/+$/, "");

/** 部署方式：已存的地址等于云服务（或还没配）就是云服务。 */
function deploymentOf(baseUrl: string | null): "saas" | "self" {
  return baseUrl === null || normalizeBase(baseUrl) === LORE_SAAS ? "saas" : "self";
}

function MemorySection() {
  const [config, setConfig] = useState<MemoryConfig | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [provider, setProvider] = useState<MemoryProvider | null>(null);
  const [deployment, setDeployment] = useState<"saas" | "self">("saas");
  const [baseUrl, setBaseUrl] = useState(LORE_SAAS);
  const [token, setToken] = useState("");
  const [connectionDirty, setConnectionDirty] = useState(false);
  const [tested, setTested] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [loreSource, setLoreSource] = useState<{ source: string; found: boolean } | null>(null);
  const [loreImportError, setLoreImportError] = useState<string | null>(null);
  const [loreImported, setLoreImported] = useState(false);
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(false), 3000);
    return () => clearTimeout(timer);
  }, [saved]);

  const reset = (next: MemoryConfig) => {
    setConfig(next);
    setLoadError(null);
    setProvider(null);
    setDeployment(deploymentOf(next.lore.baseUrl));
    setBaseUrl(next.lore.baseUrl ?? LORE_SAAS);
    setToken("");
    setConnectionDirty(false);
    setTested(false);
    setTest(null);
    setError(null);
    setSaved(false);
  };

  useEffect(() => {
    void loadMemory().then((result) => {
      if (result.ok) reset(result.config);
      else setLoadError(result.error);
    });
  }, []);

  if (loadError) return <div className="note">{loadError}</div>;
  if (!config) return <Empty>{t("正在读取记忆设置…")}</Empty>;

  const shown = provider ?? config.provider;
  // 存的 Token 只对存的地址生效：换了地址就要重新填
  const tokenKept = config.lore.tokenConfigured && normalizeBase(baseUrl) === normalizeBase(config.lore.baseUrl ?? "");
  const verified = provider === "lore" && !connectionDirty ? config.lore.configured : tested;
  const dirty = provider !== null || connectionDirty;

  const changeProvider = async (next: MemoryProvider) => {
    if (busy) return;
    if (next === config.provider) { setProvider(null); return; }
    setError(null);
    setSaved(false);
    if (next === "lore" && !config.lore.configured) {
      setProvider("lore");
      return;
    }
    setBusy(true);
    const result = await saveMemoryProvider(config.revision, next);
    setBusy(false);
    if (!result.ok) { setError(result.error); return; }
    reset(result.config);
    setSaved(true);
  };

  const edit = (fn: () => void) => {
    if (busy) return;
    fn();
    setConnectionDirty(true);
    setTested(false);
    setTest(null);
    setError(null);
    setSaved(false);
  };

  const chooseDeployment = (next: "saas" | "self") =>
    edit(() => {
      setDeployment(next);
      setBaseUrl(next === "saas" ? LORE_SAAS : deploymentOf(config.lore.baseUrl) === "self" ? config.lore.baseUrl ?? "" : "");
    });

  /** 从本机导入 Lore 连接：只读本机那份配置，写进 Hob 自己的。 */
  const importFromLocal = async () => {
    if (busy) return;
    setBusy(true);
    setLoreImportError(null);
    setLoreImported(false);
    const listed = await loadLoreImport();
    if (!listed.ok) {
      setBusy(false);
      setLoreImportError(listed.error);
      return;
    }
    setLoreSource({ source: listed.view.source, found: listed.view.found });
    if (!listed.view.found) {
      setBusy(false);
      return;
    }
    const result = await importLore();
    setBusy(false);
    if (!result.ok) {
      setLoreImportError(result.error);
      return;
    }
    reset(result.config);
    setProvider("lore");
    setLoreImported(true);
  };

  const runTest = async () => {
    if (busy) return;
    setBusy(true);
    setTest(null);
    const body = { baseUrl: baseUrl.trim(), ...(token ? { token } : {}) };
    const outcome = await testMemoryLore(body);
    setBusy(false);
    if (!outcome.ok) {
      setTest({ ok: false, text: outcome.error });
      return;
    }
    if (outcome.result.ok) {
      setTested(true);
      setTest({ ok: true, text: t("已连接") });
    } else {
      setTest({ ok: false, text: loreTestReason(outcome.result.reason) });
    }
  };

  const commit = async () => {
    if (busy || !dirty) return;
    setBusy(true);
    setError(null);
    if (shown === "lore" && !verified) {
      const outcome = await testMemoryLore({ baseUrl: baseUrl.trim(), ...(token ? { token } : {}) });
      if (!outcome.ok) {
        setBusy(false);
        setError(outcome.error);
        return;
      }
      if (!outcome.result.ok) {
        setBusy(false);
        setError(loreTestReason(outcome.result.reason));
        return;
      }
      setTested(true);
    }
    let current = config;
    if (shown === "lore" && connectionDirty) {
      const connection = await saveMemoryLore({ baseUrl: baseUrl.trim(), ...(token ? { token } : {}) });
      if (!connection.ok) {
        setBusy(false);
        setError(connection.error);
        return;
      }
      current = connection.config;
    }
    const result = await saveMemoryProvider(current.revision, shown);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      // 被别处改过：重新拉一份，不猜
      if (/已刷新/.test(result.error)) void loadMemory().then((again) => again.ok && reset(again.config));
      return;
    }
    reset(result.config);
    setSaved(true);
  };

  const statusText = config.provider === "lore"
    ? config.lore.configured ? t("Lore · 已连接 · 插件 {plugin}", { plugin: config.lorePlugin }) : t("Lore · 尚未配置完成：请填写服务地址与 API Token 后保存")
    : config.provider === "local" ? t("本地记忆 · 已启用") : t("关闭 · 助手不使用长期记忆");

  return (
    <>
      <PageHead
        title={t("记忆")}
        desc={t("所有助手共用同一份长期记忆。")}
      />

      <Group>
        <div className="lbl">{t("提供者")}</div>
        <Seg items={PROVIDERS.map((item) => ({ ...item, label: memoryProviderLabel(item.key) }))} value={shown} onChange={(next) => void changeProvider(next)} disabled={busy} />
        <div className="sline">{statusText}</div>
        <SaveFeedback message={error ?? (saved ? t("已保存") : null)} />
      </Group>

      {shown === "lore" ? (
        <>
          <Group>
            <div className="formcard">
            <div className="lbl">{t("部署方式")}</div>
            <Seg items={DEPLOYMENTS.map((item) => ({ ...item, label: deploymentLabel(item.key) }))} value={deployment} onChange={chooseDeployment} disabled={busy} />
            <div className="lbl">{t("服务地址")}</div>
            {deployment === "saas" ? (
              <div className="field ro">{LORE_SAAS}</div>
            ) : (
              <div className="field">
                <input
                  value={baseUrl}
                  placeholder={t("自部署地址示例")}
                  onChange={(e) => edit(() => setBaseUrl(e.target.value))}
                  disabled={busy}
                />
              </div>
            )}
            <div className="lblrow">
              <span className="lbl">{t("Token")}</span>
              <a className="link" href={LORE_LINKS.saas} target="_blank" rel="noreferrer">
                {t("注册 / 登录 Lore")}
              </a>
            </div>
            <div className="field">
              <input
                type="password"
                value={token}
                placeholder={tokenKept ? t("已保存，留空不变") : "lm_…"}
                onChange={(e) => edit(() => setToken(e.target.value))}
                disabled={busy}
              />
            </div>
            <SaveRow saved={saved && !dirty} error={error} lead={<>
              <button className="hob-btn" onClick={() => void runTest()} disabled={busy || baseUrl.trim() === ""}>
                {t("测试连接")}
              </button>
              {test ? <span className={test.ok ? "okline" : "badline"}>{test.text}</span> : null}
            </>}>
              {!error && dirty ? <span className="note">{t("未保存的修改")}</span> : null}
              <button className="hob-btn" onClick={() => void loadMemory().then((r) => (r.ok ? reset(r.config) : setLoadError(r.error)))} disabled={busy || !dirty}>{t("取消")}</button>
              <button className="hob-btn hob-btn-primary" onClick={() => void commit()} disabled={busy || !dirty}>{busy ? t("正在验证…") : t("保存")}</button>
            </SaveRow>
            </div>
          </Group>

          <Group>
            <div className="lbl">{t("本机配置")}</div>
            <div className="ctl" style={{ gap: 10, flexWrap: "wrap" }}>
              <button className="hob-btn" onClick={() => void importFromLocal()} disabled={busy}>
                {busy ? t("正在导入…") : t("从本机导入")}
              </button>
              {loreImported ? <span className="okline">{t("已导入本机的连接")}</span> : null}
            </div>
            <div className="note">{t("读取这台电脑上已保存的 Lore 连接，导入后无需重新填写。")}</div>
            {loreSource ? <div className="sline">{t("来源：{source}", { source: loreSource.source })}</div> : null}
            {loreSource && !loreSource.found ? <div className="note">{t("未找到可导入的配置。")}</div> : null}
            {loreImportError ? <div className="badline">{loreImportError}</div> : null}
          </Group>
        </>
      ) : null}

      <MemoryInspector provider={shown} loreUrl={config.lore.baseUrl} />

    </>
  );
}

const IMAGE_SOURCE_KEYS: ImageSettings["source"][] = ["off", "openai"];
function imageSourceLabel(source: ImageSettings["source"]): string {
  return source === "off" ? t("关闭") : t("OpenAI 兼容接口");
}

/** 默认尺寸：不指定就交给服务自己定。 */
const IMAGE_SIZES = ["1024x1024", "1536x1024", "1024x1536", "512x512"];


/** 设置 → 图像生成：关闭或 OpenAI 兼容接口，并提供生成测试图片。 */
function KnowledgeSection() {
  const s = useApp();
  const saved = s.settings.settings.knowledge?.embedding ?? { source: "off" as const };
  const [source, setSource] = useState<EmbeddingSettings["source"]>(saved.source);
  const [baseUrl, setBaseUrl] = useState(saved.source === "openai" ? saved.baseUrl : "");
  const [model, setModel] = useState(saved.source === "openai" ? saved.model : "");
  const [apiKey, setApiKey] = useState("");
  const [configured, setConfigured] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => { void loadEmbeddingKey().then((value) => setConfigured(value.keyConfigured)).catch((e: unknown) => setMessage({ ok: false, text: t("读取设置失败：{error}", { error: e instanceof Error ? e.message : String(e) }) })); }, []);
  const form: EmbeddingSettings = source === "off" ? { source: "off" } : { source: "openai", baseUrl: normalizeBase(baseUrl), model: model.trim() };
  const run = async (save: boolean) => {
    setBusy(true); setMessage(null);
    try {
      if (save) {
        const result = await saveEmbedding(form, apiKey.trim() || undefined);
        setConfigured(result.keyConfigured); setApiKey(""); setMessage({ ok: true, text: t("已保存") });
      } else {
        const result = await testEmbedding({ embedding: form, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) });
        setMessage(result.ok ? { ok: true, text: t("连接成功 · {n} 维", { n: result.dims }) } : { ok: false, text: result.error });
      }
    } catch (e) { setMessage({ ok: false, text: e instanceof Error ? e.message : String(e) }); }
    finally { setBusy(false); }
  };
  return <>
    <PageHead title={t("知识库")} desc={t("配置向量模型，关闭时只按关键词查找。")} />
    <Group><div className="lbl">{t("向量模型")}</div><Seg items={IMAGE_SOURCE_KEYS.map((key) => ({ key, label: imageSourceLabel(key) }))} value={source} onChange={setSource} disabled={busy} /></Group>
    {source === "openai" ? <Group><div className="formcard">
      <div className="lbl">{t("服务地址")}</div><div className="field"><input aria-label={t("服务地址")} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} disabled={busy} placeholder="http://127.0.0.1:8080/v1" /></div>
      <div className="lbl">{t("模型名称")}</div><div className="field"><input aria-label={t("模型名称")} value={model} onChange={(e) => setModel(e.target.value)} disabled={busy} /></div>
      <div className="lbl">{t("API Key")}</div><div className="field"><input aria-label="API Key" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} disabled={busy} placeholder={configured ? t("已保存，留空不变") : t("请输入 API Key")} /></div>
      <SaveRow saved={message?.text === t("已保存")} error={null} lead={<>
        <button className="hob-btn" disabled={busy} onClick={() => void run(false)}>{t("测试连接")}</button>
        {message && message.text !== t("已保存") ? <span className={message.ok ? "okline" : "badline"} role="status">{message.text}</span> : null}
      </>}><button className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void run(true)}>{t("保存")}</button></SaveRow>
    </div><div className="note">{t("建索引和查询时，文件内容和问题会发给这个接口。")}</div></Group> : <SaveRow saved={message?.text === t("已保存")} error={message?.ok === false ? message.text : null}><button className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void run(true)}>{t("保存")}</button></SaveRow>}
  </>;
}

function ImageSection() {
  const s = useApp();
  const saved = s.settings.settings.image;
  const [source, setSource] = useState<ImageSettings["source"]>(saved.source);
  const [baseUrl, setBaseUrl] = useState(saved.source === "openai" ? saved.baseUrl : "");
  const [model, setModel] = useState(saved.source === "openai" ? saved.model : "");
  const [size, setSize] = useState(saved.source === "openai" ? (saved.size ?? "") : "");
  const [apiKey, setApiKey] = useState("");
  const [keyConfigured, setKeyConfigured] = useState(false);
  const [test, setTest] = useState<{ ok: boolean; text: string; path?: string } | null>(null);
  const [testedForm, setTestedForm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [savedNote, setSavedNote] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!savedNote) return;
    const timer = setTimeout(() => setSavedNote(false), 3000);
    return () => clearTimeout(timer);
  }, [savedNote]);
  useEffect(() => {
    void loadImageKey().then((result) => {
      if (result) setKeyConfigured(result.keyConfigured);
    });
  }, []);

  const form: ImageSettings =
    source === "openai"
      ? {
          source: "openai",
          baseUrl: normalizeBase(baseUrl),
          model: model.trim(),
          ...(size ? { size } : {}),
        }
      : { source: "off" };
  const dirty = JSON.stringify(form) !== JSON.stringify(saved) || apiKey.trim() !== "";
  const fingerprint = JSON.stringify({ form, apiKey: apiKey.trim() });
  useEffect(() => {
    setTest(null);
    setTestedForm(null);
  }, [fingerprint]);

  const runTest = async () => {
    if (busy) return;
    setBusy(true);
    setTest(null);
    const outcome = await testImage({
      image: form,
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    });
    setBusy(false);
    if (outcome.ok) {
      setTestedForm(fingerprint);
      setTest({ ok: true, text: t("生成成功"), path: outcome.path });
    } else {
      setTestedForm(null);
      setTest({ ok: false, text: outcome.error });
    }
  };

  const commit = async () => {
    if (busy || !dirty) return;
    setBusy(true);
    setError(null);
    setSavedNote(false);
    if (form.source === "openai" && testedForm !== fingerprint) {
      const tested = await testImage({ image: form, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) });
      if (!tested.ok) {
        setBusy(false);
        setTestedForm(null);
        setError(t("测试连接失败：{error}", { error: tested.error }));
        return;
      }
      setTestedForm(fingerprint);
      setTest({ ok: true, text: t("生成成功"), path: tested.path });
    }
    const result = await saveImage(form, apiKey.trim() || undefined);
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    // 存进去的是去掉空格、去掉尾部斜杠的版本，本地表单跟着对齐，别显示成“还没保存”
    if (form.source === "openai") {
      setBaseUrl(form.baseUrl);
      setModel(form.model);
    }
    setApiKey("");
    setKeyConfigured(result.keyConfigured);
    setTest(null);
    setSavedNote(true);
  };

  return (
    <>
      <PageHead
        title={t("图像生成")}
        desc={t("选择图像生成方式：关闭，或使用 OpenAI 兼容接口。配置完成后，开启了图像生成能力的助手可以在任务中生成图片。")}
      />

      <Group>
        <div className="lbl">{t("生成方式")}</div>
        <Seg
          items={IMAGE_SOURCE_KEYS.map((key) => ({ key, label: imageSourceLabel(key) }))}
          value={source}
          onChange={(key) => {
            setTest(null);
            setError(null);
            setSavedNote(false);
            if (key === "off" && saved.source !== "off") {
              setBusy(true);
              void saveImage({ source: "off" }).then((result) => {
                setBusy(false);
                if (!result.ok) { setError(result.error); return; }
                setSource("off");
                setApiKey("");
                setSavedNote(true);
              });
            } else setSource(key);
          }}
          disabled={busy}
        />
      </Group>

      {source === "openai" ? (
        <Group>
          <div className="formcard">
          <div className="lbl">{t("服务地址")}</div>
          <div className="field">
            <input
              value={baseUrl}
              placeholder="http://127.0.0.1:8080/v1"
              onChange={(e) => setBaseUrl(e.target.value)}
              disabled={busy}
            />
          </div>
          <div className="lbl">{t("模型名称")}</div>
          <div className="field">
            <input
              value={model}
              placeholder="gpt-image-1"
              onChange={(e) => setModel(e.target.value)}
              disabled={busy}
            />
          </div>
          <div className="lbl">{t("默认尺寸")}</div>
          <div className="ctl">
            <Select className="grow" value={size} onChange={setSize} disabled={busy} options={[{ value: "", label: t("不指定，使用接口默认值") }, ...IMAGE_SIZES.map((item) => ({ value: item, label: item }))]} />
          </div>
          <div className="lbl">{t("API Key")}</div>
          <div className="field">
            <input
              type="password"
              value={apiKey}
              placeholder={keyConfigured ? t("已保存，留空不变") : "sk-…"}
              onChange={(e) => setApiKey(e.target.value)}
              disabled={busy}
            />
          </div>
          <div className="note">
            {t("API Key 只保存在本机，保存后不再显示。保存前会生成测试图片，可能产生费用。")}
          </div>
          {test ? (
          <div className="testrow">
            {test ? (
              <div className="testout">
                <span className={test.ok ? "okline" : "badline"}>{test.text}</span>
                {test.ok && test.path ? (
                  <button
                    className="imgcard testshot"
                    onClick={() => window.open(fileUrl(test.path!), "_blank", "noopener")}
                    title={t("查看原图")}
                  >
                    <img src={fileUrl(test.path)} alt={t("生成的图片")} />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          ) : null}
      <SaveRow saved={savedNote && !dirty} error={error} lead={<button className="hob-btn" onClick={() => void runTest()} disabled={busy}>{busy ? t("正在生成…") : t("生成测试图片")}</button>}>
        {!error && dirty ? <span className="note">{t("未保存的修改")}</span> : null}
        <button className="hob-btn" disabled={busy || !dirty} onClick={() => {
          setSource(saved.source);
          setBaseUrl(saved.source === "openai" ? saved.baseUrl : "");
          setModel(saved.source === "openai" ? saved.model : "");
          setSize(saved.source === "openai" ? saved.size ?? "" : "");
          setApiKey("");
          setTest(null);
          setTestedForm(null);
          setError(null);
        }}>{t("取消")}</button>
        <button className="hob-btn hob-btn-primary" onClick={() => void commit()} disabled={busy || !dirty}>
          {busy ? t("正在验证…") : t("保存")}
        </button>
      </SaveRow>
          </div>
        </Group>
      ) : <SaveFeedback message={error ?? (savedNote ? t("已保存") : null)} />}
    </>
  );
}

function skillSourceLabel(source: SkillView["source"]): string {
  if (source === "hob") return t("Hob 的技能");
  if (source === "common") return t("本机技能");
  return t("Lore 技能");
}
const SKILL_IMPORT_SOURCES: { key: SkillImportSource; label: string }[] = [
  { key: "claude", label: "Claude Code" },
  { key: "codex", label: "Codex" },
  { key: "pi", label: "pi" },
];
const skillKey = (skill: SkillView) => `${skill.source}:${skill.id}`;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 技能页：三组列表（Hob / Lore / 本机），整行点进详情，行尾是启用开关；导入和详情是子页。 */
function SkillsSection() {
  const state = useApp();
  const sub = state.sub;
  const [view, setView] = useState<SkillsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const refresh = async () => {
    try { setView(await loadSkills()); setError(null); } catch (e) { setError(errText(e)); }
  };
  useEffect(() => { void refresh(); }, []);
  useEffect(() => { if (sub) setNotice(null); }, [sub]);
  const toggle = async (skill: SkillView) => {
    const key = `${skill.source}:${skill.name}`;
    const saved = await saveSettings((current) => {
      const disabled = current.skills?.disabled ?? [];
      return { skills: { disabled: disabled.includes(key) ? disabled.filter((item) => item !== key) : [...disabled, key] } };
    });
    if (saved) await refresh();
    else setError(getState().notice ?? t("保存失败"));
  };
  const done = (message: string) => { void refresh(); setNotice(message); closeSub(); };

  if (!view) return error ? <div className="badline">{error}</div> : <Empty>{t("正在读取技能…")}</Empty>;
  if (sub?.kind === "skill") return <SkillDetail skill={view.skills.find((skill) => skillKey(skill) === sub.key)} onDeleted={done} onRolledBack={() => void refresh()} />;
  if (sub?.kind === "importSkills") return <ImportSkills onDone={done} />;

  const rows = (skills: SkillView[], empty: string) =>
    skills.length ? skills.map((skill) => (
      <div className={`list-row setting-row${skill.enabled ? "" : " gone"}`} key={skillKey(skill)}>
        <button className="rmain rbtn" onClick={() => openSub({ kind: "skill", key: skillKey(skill), title: skill.title || skill.name })}>
          <div className="rname">
            {skill.title || skill.name}
            {skill.version ? <span className="rtag">{t("第 {version} 版", { version: skill.version })}</span> : null}
            {skill.overridden ? <span className="rtag">{t("被同名技能覆盖")}</span> : null}
          </div>
          <div className="rprov rclamp">
            {skill.updatedAt ? `${fmtWhen(skill.updatedAt)} · ` : ""}
            {skill.name !== (skill.title || skill.name) ? `${skill.name} · ` : ""}
            {skill.description}{skillOriginText(skill, state) ? ` · ${skillOriginText(skill, state)}` : ""}
          </div>
        </button>
        <button className={`tog${skill.enabled ? "" : " off"}`} aria-label={t("{name}启用", { name: skill.name })} aria-pressed={skill.enabled} onClick={() => void toggle(skill)} />
      </div>
    )) : <Empty>{empty}</Empty>;
  const hob = view.skills.filter((x) => x.source === "hob");
  return (
    <>
      <PageHead title={t("技能")} desc={t("这里的技能所有助手都能用，任务按需读取。助手也能改 Hob 的技能；Lore 和本机目录里的只读，去原处改。同名时 Hob 的技能优先，其次是 Lore，最后是本机目录。")} />
      <SkillStatsPanel />
      <Group>
        <div className="lbl">{t("Hob 的技能")}</div>
        <div className="group-card settings-card">
          {rows(hob, t("还没有技能，可以从其他工具导入"))}
          <button className="maddrow" onClick={() => openSub({ kind: "importSkills", title: t("导入技能") })}>
            <Icon name="plus" size={16} />
            {t("从 Claude Code、Codex、pi 导入")}
          </button>
        </div>
        {notice ? <div className="okline">{notice}</div> : null}
      </Group>
      <Group>
        <div className="lbl">{t("Lore 技能")}{view.loreActive && view.loreUrl ? <a className="lbl-aside" href={view.loreUrl} target="_blank" rel="noreferrer">{t("在 Lore 控制台管理")}</a> : null}</div>
        {view.loreError ? <div className="badline" role="alert">{view.loreError} <button onClick={() => void refresh()}>{t("重试")}</button></div>
          : view.loreActive
          ? <div className="group-card settings-card">{rows(view.skills.filter((x) => x.source === "lore"), t("Lore 中没有技能"))}</div>
          : <div className="note">{t("在 设置 → 记忆 中连接 Lore 后，这里会列出 Lore 中的技能。")}</div>}
      </Group>
      <Group>
        <div className="lbl">{t("本机技能")} <span className="lbl-aside">~/.agents/skills</span></div>
        <div className="group-card settings-card">{rows(view.skills.filter((x) => x.source === "common"), t("目录中没有技能"))}</div>
      </Group>
      {error ? <div className="badline" role="alert">{error}</div> : null}
    </>
  );
}

function SkillDetail({ skill, onDeleted, onRolledBack }: { skill: SkillView | undefined; onDeleted: (message: string) => void; onRolledBack: () => void }) {
  const [error, setError] = useState<string | null>(null);
  if (!skill) return <><SubBack label={t("技能")} /><div className="note">{t("技能不存在或已删除。")}</div></>;
  const remove = async () => {
    if (!window.confirm(t("把技能「{name}」移到归档？它将不再出现在技能列表中，文件仍保留在归档目录。", { name: skill.title || skill.name }))) return;
    try { await deleteSkill(skill.name); onDeleted(t("已把「{name}」移到归档", { name: skill.title || skill.name })); } catch (e) { setError(errText(e)); }
  };
  const rollback = async () => {
    if (!window.confirm(t("把技能「{name}」回退到上一版？当前版本将保留在历史记录中。", { name: skill.title || skill.name }))) return;
    try { await rollbackGeneralSkill(skill.name); setError(null); onRolledBack(); } catch (e) { setError(errText(e)); }
  };
  return (
    <>
      <SubBack label={t("技能")} />
      <PageHead title={skill.title || skill.name} desc={skill.description} />
      <div className="sline">{skillSourceLabel(skill.source)}{skill.version ? t(" · 第 {version} 版", { version: skill.version }) : ""}{skill.updatedAt ? t(" · {when} 更新", { when: fmtWhen(skill.updatedAt) }) : ""}{skill.overridden ? t(" · 被优先级更高的同名技能覆盖") : ""}{skill.enabled ? "" : t(" · 已停用")}</div>
      <Markdown className="skill-doc fp-md markdown-body" text={skill.content} />
      {skill.source === "hob" ? (
        <SaveRow saved={false} error={error}>
          {skill.rollbackable ? <button className="hob-btn" onClick={() => void rollback()}>{t("回退到上一版")}</button> : null}
          <button className="hob-btn hob-btn-danger" onClick={() => void remove()}>{t("移到归档")}</button>
        </SaveRow>
      ) : null}
    </>
  );
}

function ImportSkills({ onDone }: { onDone: (message: string) => void }) {
  const [source, setSource] = useState<SkillImportSource>("claude");
  const [view, setView] = useState<SkillImportView | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setView(null); setChosen([]); setError(null);
    void loadSkillImports(source).then((next) => { if (live) setView(next); }).catch((e) => { if (live) setError(errText(e)); });
    return () => { live = false; };
  }, [source]);
  const commit = async () => {
    setBusy(true); setError(null);
    try {
      const result = await importSelectedSkills(source, chosen, overwrite);
      const problems = [...result.skipped, ...result.errors];
      if (problems.length) setError(problems.join(t("；")));
      else onDone(t("已导入 {n} 个技能", { n: result.imported.length }));
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  return (
    <>
      <SubBack label={t("技能")} />
      <PageHead title={t("导入技能")} desc={t("从其他工具的技能目录复制到 Hob，来源只读。")} />
      <Group>
        <Seg items={SKILL_IMPORT_SOURCES} value={source} onChange={setSource} disabled={busy} />
      </Group>
      <Group>
        {view === null ? (error ? null : <Empty>{t("正在读取…")}</Empty>) : !view.found ? (
          <Empty>{t("未找到这个工具的技能目录。")}</Empty>
        ) : (
          <div className="group-card settings-card">
            {view.skills.length ? view.skills.map((skill) => (
              <label className="list-row setting-row" key={skill.id}>
                <input type="checkbox" className="rcheck" checked={chosen.includes(skill.id)} disabled={busy}
                  onChange={(e) => setChosen(e.target.checked ? [...chosen, skill.id] : chosen.filter((id) => id !== skill.id))} />
                <div className="rmain">
                  <div className="rname">{skill.name}{skill.exists ? <span className="rtag">{t("已存在")}</span> : null}</div>
                  <div className="rprov rclamp">{skill.description}</div>
                </div>
              </label>
            )) : <Empty>{t("目录中没有技能")}</Empty>}
          </div>
        )}
        {view?.skipped.map((message) => <div className="note" key={message}>{message}</div>)}
      </Group>
      {view?.skills.some((skill) => skill.exists) ? (
        <label className="ctl skill-overwrite">
          <input type="checkbox" className="rcheck" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
          {t("覆盖已存在的同名技能")}
        </label>
      ) : null}
      <SaveRow saved={false} error={error}>
        <button className="hob-btn" onClick={closeSub} disabled={busy}>{t("取消")}</button>
        <button className="hob-btn hob-btn-primary" disabled={busy || !chosen.length} onClick={() => void commit()}>{busy ? t("正在导入…") : chosen.length ? t("导入 {n} 个", { n: chosen.length }) : t("导入所选")}</button>
      </SaveRow>
    </>
  );
}

/* ---------------- MCP ---------------- */

/** MCP 页：列表 → 详情 / 添加 / 从本机导入（照服务商页的三层结构）。 */
const SEARCH_INFO: Record<SearchProviderName, { label: string; url?: boolean; keyOptional?: boolean }> = {
  searxng: { label: "SearXNG", url: true, keyOptional: true },
  exa: { label: "Exa" },
  tavily: { label: "Tavily" },
  brave: { label: "Brave Search" },
  serper: { label: "Serper" },
  jina: { label: "Jina" },
  firecrawl: { label: "Firecrawl" },
  perplexity: { label: "Perplexity" },
  youcom: { label: "You.com" },
  ollama: { label: "Ollama", url: true },
  openai: { label: "OpenAI", url: true },
  deepseek: { label: "DeepSeek" },
};
function searchDesc(name: SearchProviderName): string {
  switch (name) {
    case "searxng": return t("自建的元搜索服务，填写服务地址即可");
    case "exa": return t("语义搜索，适合查找技术资料");
    case "tavily": return t("面向 AI 的搜索接口");
    case "brave": return t("Brave 的独立网页索引");
    case "serper": return t("Google 搜索结果");
    case "jina": return t("搜索并读取网页正文");
    case "firecrawl": return t("搜索并抓取网页正文");
    case "perplexity": return t("带摘要的搜索结果");
    case "youcom": return t("You.com 搜索接口");
    case "ollama": return t("Ollama 的网页搜索");
    case "openai": return t("使用 OpenAI Responses API 原生联网搜索，可复用已有 OpenAI 服务商");
    case "deepseek": return t("使用 DeepSeek 原生网页搜索与网页抓取（Markdown）");
  }
}

function isReusableOpenAIProvider(p: ProviderSettings): boolean {
  return (p.kind === "builtin" && p.id === "openai") || (p.kind === "custom" && p.api === "openai-responses");
}

/** 联网搜索页：上面是已启用的（按顺序使用，可上下移），下面是其余服务商；整行点进详情配置。 */
function SearchSection() {
  const s = useApp();
  const sub = s.sub;
  const providers = s.settings.settings.search;
  const modelProviders = s.settings.settings.providers;
  const [view, setView] = useState<SearchView | null>(null);
  const [providersView, setProvidersView] = useState<ProvidersView | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = async () => setView(await loadSearch());
  useEffect(() => {
    void refresh().catch((e) => setNotice(errText(e)));
    void loadProviders().then((res) => { if (res.ok) setProvidersView(res.view); });
  }, []);
  useEffect(() => { if (sub) setNotice(null); }, [sub]);
  const reusableOpenAI: ProviderView[] = (
    providersView?.providers ?? modelProviders.map((p) => ({ ...p, keyConfigured: false }))
  ).filter(isReusableOpenAIProvider);
  const viewItem = (name: SearchProviderName) => view?.providers.find((p) => p.name === name);
  const configured = (name: SearchProviderName) => viewItem(name)?.keyConfigured ?? false;
  const persist = async (next: SearchProviderSetting[], keys?: Record<string, string>) => {
    setBusy(true);
    try {
      const error = await saveSearch(next, keys);
      if (error) { setNotice(error); return error; }
      await refresh(); return null;
    } catch (e) { const message = errText(e); setNotice(message); return message; }
    finally { setBusy(false); }
  };
  const enabled = providers.filter((p) => p.enabled);
  const move = (name: SearchProviderName, delta: number) => {
    const order = enabled.map((p) => p.name);
    const index = order.indexOf(name);
    const target = index + delta;
    if (target < 0 || target >= order.length) return;
    [order[index], order[target]] = [order[target], order[index]];
    void persist([...order.map((n) => providers.find((p) => p.name === n)!), ...providers.filter((p) => !p.enabled)]);
  };

  if (sub?.kind === "searchProvider") {
    const provider = providers.find((p) => p.name === sub.name);
    if (!provider) return <><SubBack label={t("联网搜索")} /><div className="note">{t("没有这个服务商。")}</div></>;
    const saveOne = (next: SearchProviderSetting, key?: string) =>
      persist(providers.map((p) => (p.name === next.name ? next : p)), key === undefined ? undefined : { [next.name]: key });
    if (provider.name === "openai") {
      return <OpenAISearchDetail provider={provider} viewItem={viewItem("openai")} reusableProviders={reusableOpenAI} busy={busy} save={saveOne} />;
    }
    return <SearchProviderDetail provider={provider} configured={configured(provider.name)} busy={busy} save={saveOne} />;
  }

  const status = (p: SearchProviderSetting) => {
    if (p.name === "openai") {
      const item = viewItem("openai");
      if (p.providerId) {
        const matched = modelProviders.find((mp) => mp.id === p.providerId && isReusableOpenAIProvider(mp));
        if (!matched || item?.resolvedProviderMissing || !item?.keyConfigured) return t("服务商未就绪");
        const label = matched.kind === "builtin" ? "OpenAI" : matched.name;
        return t("复用 {name}", { name: label });
      }
      return item?.keyConfigured ? t("已配置 Key") : p.baseUrl ? t("已填服务地址") : t("未配置");
    }
    return configured(p.name) ? t("已配置 Key") : p.baseUrl ? t("已填服务地址") : t("未配置");
  };
  return (
    <>
      <PageHead title={t("联网搜索")} desc={t("助手和任务通过这里的服务商搜索网页、读取正文。可以启用多个，按顺序使用，前一个失败时自动换下一个。")} />
      <Group>
        <div className="lbl">{t("已启用")}</div>
        {enabled.length ? (
          <div className="group-card settings-card">
            {enabled.map((p, index) => (
              <div className="list-row setting-row" key={p.name}>
                <span className="rorder">{index + 1}</span>
                <button className="rmain rbtn" onClick={() => openSub({ kind: "searchProvider", name: p.name, title: SEARCH_INFO[p.name].label })}>
                  <div className="rname">{SEARCH_INFO[p.name].label}</div>
                  <div className="rprov">{searchDesc(p.name)}</div>
                </button>
                <button className="hob-icon-btn rmove" title={t("上移")} disabled={busy || index === 0} onClick={() => move(p.name, -1)}><Icon name="down" size={15} className="up" /></button>
                <button className="hob-icon-btn rmove" title={t("下移")} disabled={busy || index === enabled.length - 1} onClick={() => move(p.name, 1)}><Icon name="down" size={15} /></button>
              </div>
            ))}
          </div>
        ) : <div className="note">{t("尚未启用服务商，助手和任务暂时不能联网搜索。")}</div>}
        {notice ? <div className="badline">{notice}</div> : null}
      </Group>
      <Group>
        <div className="lbl">{enabled.length ? t("其他服务商") : t("选择服务商")}</div>
        <div className="group-card settings-card">
          {providers.filter((p) => !p.enabled).map((p) => (
            <button className="list-row setting-row" key={p.name} onClick={() => openSub({ kind: "searchProvider", name: p.name, title: SEARCH_INFO[p.name].label })}>
              <div className="rmain">
                <div className="rname">{SEARCH_INFO[p.name].label}</div>
                <div className="rprov">{searchDesc(p.name)}</div>
              </div>
              <span className="note">{status(p)}</span>
              <Icon name="chev" size={15} className="rgo" />
            </button>
          ))}
        </div>
      </Group>
    </>
  );
}

function OpenAISearchDetail({
  provider,
  viewItem,
  reusableProviders,
  busy,
  save,
}: {
  provider: SearchProviderSetting;
  viewItem?: SearchProviderView;
  reusableProviders: ProviderView[];
  busy: boolean;
  save: (p: SearchProviderSetting, key?: string) => Promise<string | null>;
}) {
  const standaloneConfigured = viewItem?.standaloneKeyConfigured ?? (!provider.providerId && Boolean(viewItem?.keyConfigured));
  const [sourceId, setSourceId] = useState(provider.providerId ?? "");
  const [sourceTouched, setSourceTouched] = useState(false);
  const [model, setModel] = useState(provider.model ?? "");
  const [url, setUrl] = useState(provider.baseUrl ?? "");
  const [key, setKey] = useState("");
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => { setSourceId(provider.providerId ?? ""); setSourceTouched(false); }, [provider.providerId]);
  useEffect(() => setModel(provider.model ?? ""), [provider.model]);
  useEffect(() => setUrl(provider.baseUrl ?? ""), [provider.baseUrl]);
  // 首次尚未配置独立地址/Key 时，若已有可用的 OpenAI 服务商则默认选中复用模式
  useEffect(() => {
    if (sourceTouched || provider.providerId || provider.baseUrl || standaloneConfigured || sourceId) return;
    const preferred = reusableProviders.find((p) => p.keyConfigured);
    if (preferred) setSourceId(preferred.id);
  }, [reusableProviders, sourceTouched, provider.providerId, provider.baseUrl, standaloneConfigured, sourceId]);

  const selectedReusable = sourceId ? reusableProviders.find((p) => p.id === sourceId) : undefined;
  const reuseMissing = Boolean(sourceId && !selectedReusable);
  const reuseNoKey = Boolean(sourceId && selectedReusable && !selectedReusable.keyConfigured);
  const reuseInvalid = reuseMissing || reuseNoKey;

  const sourceOptions = [
    ...reusableProviders.map((p) => ({
      value: p.id,
      label: p.kind === "builtin" ? t("复用：OpenAI（内置）") : t("复用：{name}", { name: p.name }),
      meta: p.keyConfigured ? undefined : t("未配置 Key"),
    })),
    ...(reuseMissing ? [{ value: sourceId, label: t("已移除的服务商（{id}）", { id: sourceId }) }] : []),
    { value: "", label: t("自定义配置（单独填写地址和 Key）") },
  ];

  const dirty = sourceId !== (provider.providerId ?? "")
    || model.trim() !== (provider.model ?? "")
    || (!sourceId && (url.trim() !== (provider.baseUrl ?? "") || !!key.trim()));
  const savedReady = provider.providerId
    ? Boolean(!viewItem?.resolvedProviderMissing && viewItem?.keyConfigured)
    : standaloneConfigured;
  const canToggleEnable = provider.enabled || (savedReady && !dirty);

  const customModels = selectedReusable?.kind === "custom" ? selectedReusable.models.map((m) => m.id) : [];
  const effectiveModel = model.trim() || DEFAULT_OPENAI_SEARCH_MODEL;
  const showCustomModelsHint = customModels.length > 0 && !customModels.includes(effectiveModel);

  const runTest = async () => {
    setTesting(true); setTest(null);
    try {
      const result = await testSearch(
        "openai",
        sourceId ? "" : url.trim(),
        sourceId ? undefined : (key.trim() || undefined),
        { providerId: sourceId, model: model.trim() },
      );
      setTest({ ok: result.ok, text: result.ok ? t("搜索成功，返回 {n} 条结果", { n: result.count ?? 0 }) : result.error ?? t("搜索失败") });
      return result.ok;
    } catch (e) { setTest({ ok: false, text: errText(e) }); return false; }
    finally { setTesting(false); }
  };

  const apply = async (next: SearchProviderSetting, nextKey?: string) => {
    setError(null); setSaved(false);
    const message = await save(next, nextKey);
    if (message) { setError(message); return false; }
    setSaved(true); return true;
  };

  const commit = async () => {
    if (await runTest()) {
      const next: SearchProviderSetting = {
        ...provider,
        providerId: sourceId || undefined,
        model: model.trim() || undefined,
        baseUrl: sourceId ? undefined : (url.trim() || undefined),
      };
      if (await apply(next, !sourceId && key.trim() ? key.trim() : undefined)) setKey("");
    }
  };

  return (
    <>
      <SubBack label={t("联网搜索")} />
      <PageHead title="OpenAI" desc={searchDesc("openai")} />
      <Group>
        <div className="ctl">
          <span style={{ fontSize: 14 }}>{t("启用")}</span>
          <span className="sp" />
          <button
            className={`tog${provider.enabled ? "" : " off"}`}
            aria-label={t("{name}启用", { name: "OpenAI" })}
            aria-pressed={provider.enabled}
            disabled={busy || !canToggleEnable}
            onClick={() => void apply({ ...provider, enabled: !provider.enabled })}
          />
        </div>
        {!provider.enabled && !canToggleEnable ? (
          <div className="note">
            {reusableProviders.length ? t("选择可用服务商或填写 API Key 并保存后即可启用。") : t("填写 API Key 并保存后即可启用。")}
          </div>
        ) : null}
      </Group>
      <Group>
        <div className="formcard">
          <div className="lbl">{t("服务商来源")}</div>
          <div className="field">
            <Select
              className="grow"
              aria-label={t("服务商来源")}
              value={sourceId}
              disabled={busy}
              onChange={(value) => { setSourceId(value); setSourceTouched(true); setTest(null); }}
              options={sourceOptions}
            />
          </div>
          {!reusableProviders.length && !sourceId ? (
            <div className="note">{t("尚未在「设置 → 服务商」配置 OpenAI 或 OpenAI Responses 服务商，可先前往添加，或直接使用下方自定义配置。")}</div>
          ) : null}
          {reuseInvalid ? (
            <div className="badline">{t("所选 OpenAI 服务商已移除或未配置 Key，请重新选择或改用自定义配置。")}</div>
          ) : null}

          <div className="lbl">{t("模型名称")}</div>
          <div className="field">
            <input
              value={model}
              onChange={(e) => { setModel(e.target.value); setTest(null); }}
              placeholder={DEFAULT_OPENAI_SEARCH_MODEL}
              disabled={busy}
            />
          </div>
          <div className="note">{t("建议使用轻量模型（如 gpt-4.1-mini、gpt-4o-mini）以控制延迟和费用。")}</div>
          {showCustomModelsHint ? (
            <div className="note">{t("当前服务商配置的模型：{models}。", { models: customModels.slice(0, 6).join(", ") })}</div>
          ) : null}

          {!sourceId ? (
            <>
              <div className="lbl">{t("服务地址")}</div>
              <div className="field">
                <input
                  value={url}
                  onChange={(e) => { setUrl(e.target.value); setTest(null); }}
                  placeholder={DEFAULT_OPENAI_SEARCH_BASE_URL}
                  disabled={busy}
                />
              </div>
              <div className="lbl">{t("API Key")}</div>
              <div className="field">
                <input
                  type="password"
                  value={key}
                  onChange={(e) => { setKey(e.target.value); setTest(null); }}
                  placeholder={standaloneConfigured ? t("已保存，留空不变") : t("填写 API Key")}
                  disabled={busy}
                />
              </div>
              <div className="note">{t("API Key 只保存在本机，保存后不再显示。")}</div>
            </>
          ) : null}

          <div className="testrow">
            <button className="hob-btn" onClick={() => void runTest()} disabled={busy || testing}>{testing ? t("正在搜索…") : t("测试搜索")}</button>
            {test ? <span className={test.ok ? "okline" : "badline"}>{test.text}</span> : null}
          </div>
          <SaveRow saved={saved && !dirty} error={error}>
            {!sourceId && standaloneConfigured ? <button className="hob-btn" disabled={busy} onClick={() => void apply(provider, "")}>{t("删除 Key")}</button> : null}
            <button className="hob-btn hob-btn-primary" disabled={busy || testing || !dirty} onClick={() => void commit()}>{t("保存")}</button>
          </SaveRow>
          <div className="note">{t("按 OpenAI API 用量计费（含模型 token 与联网搜索调用费）；自定义服务地址需支持 Responses API（/v1/responses）。")}</div>
        </div>
      </Group>
    </>
  );
}

function SearchProviderDetail({ provider, configured, busy, save }: { provider: SearchProviderSetting; configured: boolean; busy: boolean; save: (p: SearchProviderSetting, key?: string) => Promise<string | null> }) {
  const info = SEARCH_INFO[provider.name];
  const [url, setUrl] = useState(provider.baseUrl ?? "");
  const [key, setKey] = useState("");
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => setUrl(provider.baseUrl ?? ""), [provider.baseUrl]);
  const dirty = url.trim() !== (provider.baseUrl ?? "") || !!key.trim();
  const ready = configured || !!key.trim() || (info.keyOptional && !!url.trim());
  const runTest = async () => {
    setTesting(true); setTest(null);
    try {
      const result = await testSearch(provider.name, url.trim(), key.trim() || undefined);
      setTest({ ok: result.ok, text: result.ok ? t("搜索成功，返回 {n} 条结果", { n: result.count ?? 0 }) : result.error ?? t("搜索失败") });
      return result.ok;
    } catch (e) { setTest({ ok: false, text: errText(e) }); return false; }
    finally { setTesting(false); }
  };
  const apply = async (next: SearchProviderSetting, nextKey?: string) => {
    setError(null); setSaved(false);
    const message = await save(next, nextKey);
    if (message) { setError(message); return false; }
    setSaved(true); return true;
  };
  const commit = async () => { if (await runTest() && await apply({ ...provider, baseUrl: url.trim() || undefined }, key.trim() || undefined)) setKey(""); };
  return (
    <>
      <SubBack label={t("联网搜索")} />
      <PageHead title={info.label} desc={searchDesc(provider.name)} />
      <Group>
        <div className="ctl">
          <span style={{ fontSize: 14 }}>{t("启用")}</span>
          <span className="sp" />
          <button className={`tog${provider.enabled ? "" : " off"}`} aria-label={t("{name}启用", { name: info.label })} aria-pressed={provider.enabled}
            disabled={busy || (!provider.enabled && !ready)} onClick={() => void apply({ ...provider, enabled: !provider.enabled })} />
        </div>
        {!provider.enabled && !ready ? <div className="note">{info.url ? t("填写服务地址") : t("填写 API Key")}{t("并保存后即可启用。")}</div> : null}
      </Group>
      <Group>
        <div className="formcard">
          {info.url ? (
            <>
              <div className="lbl">{t("服务地址")}</div>
              <div className="field"><input value={url} onChange={(e) => { setUrl(e.target.value); setTest(null); }} placeholder="http://127.0.0.1:8888" disabled={busy} /></div>
            </>
          ) : null}
          <div className="lbl">{t("API Key")}{info.keyOptional ? t("（可选）") : ""}</div>
          <div className="field">
            <input type="password" value={key} onChange={(e) => { setKey(e.target.value); setTest(null); }} placeholder={configured ? t("已保存，留空不变") : t("填写 API Key")} disabled={busy} />
          </div>
          <div className="note">{t("API Key 只保存在本机，保存后不再显示。")}</div>
          <div className="testrow">
            <button className="hob-btn" onClick={() => void runTest()} disabled={busy || testing}>{testing ? t("正在搜索…") : t("测试搜索")}</button>
            {test ? <span className={test.ok ? "okline" : "badline"}>{test.text}</span> : null}
          </div>
          <SaveRow saved={saved && !dirty} error={error}>
            {configured ? <button className="hob-btn" disabled={busy} onClick={() => void apply(provider, "")}>{t("删除 Key")}</button> : null}
            <button className="hob-btn hob-btn-primary" disabled={busy || testing || !dirty} onClick={() => void commit()}>{t("保存")}</button>
          </SaveRow>
        </div>
      </Group>
    </>
  );
}

const REPO_URL = "https://github.com/ldt471146/hob-dev";
const UPSTREAM_REPO_URL = "https://github.com/FFatTiger/hob";

/** 关于页：版本、更新状态、数据目录，以及仓库入口。 */
export function AboutView({
  about,
  updateMuted = true,
  onToggleUpdateMuted,
}: {
  about: AboutInfo | null;
  /** 关掉上游新版本提示；二开分支跟上游版本走会被覆盖，所以默认关（store 里也默认静音）。 */
  updateMuted?: boolean;
  onToggleUpdateMuted?: (muted: boolean) => void;
}) {
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const [env] = useDesktopEnvironment();
  const revealLabel = env?.platform === "win32" ? t("在资源管理器中显示") : t("在 Finder 中显示");
  useEffect(() => () => { if (copyTimer.current !== null) window.clearTimeout(copyTimer.current); }, []);
  if (!about) return <Empty>{t("正在读取版本信息…")}</Empty>;
  const bridge = desktopBridge();
  const updater = desktopUpdateBridge();
  const update = about.update;
  return (
    <>
      <PageHead title={t("关于")} desc={t("Hob 的版本与数据目录。")} />
      <div className="about-hero">
        <Avatar sprite="sphere" size={72} free live interactive follow ambient />
        <div className="about-hero-meta">
          <div className="about-hero-title">
            <span>Hob</span>
            <span className="about-ver-pill">v{about.version}</span>
          </div>
          <div className="about-hero-sub">{t("你的个人 AI 助手工作台")}</div>
        </div>
      </div>
      {updater ? <DesktopUpdaterCard /> : null}
      <div className="kvcard">
        <div className="kvrow">
          <span className="k">{t("Hob 版本")}</span>
          <span className="v">{about.version}</span>
        </div>
        {about.shell ? (
          <div className="kvrow">
            <span className="k">{t("命令环境")}</span>
            <span className="v mono">{about.shell.label}{about.shell.path ? ` · ${about.shell.path}` : ""}</span>
          </div>
        ) : null}
        {about.shell?.hint ? (
          <div className="kvrow">
            <span className="k">{t("装一个 shell")}</span>
            <span className="v">{about.shell.hint}</span>
          </div>
        ) : null}
        {!updater && !updateMuted && update?.status === "available" ? (
          <a className="kvrow linkrow" href={`${UPSTREAM_REPO_URL}/releases/tag/v${update.latest}`} target="_blank" rel="noreferrer">
            <span className="k update-available">{t("有新版本 {version}", { version: update.latest })}</span>
            <span className="v">
              <span className="link">{t("查看更新内容")}</span>
              <Icon name="out" size={13} />
            </span>
          </a>
        ) : !updater && !updateMuted && update?.status === "up-to-date" ? (
          <div className="kvrow">
            <span className="k update-status">{t("已是最新版本")}</span>
          </div>
        ) : !updater && !updateMuted && update?.status === "error" ? (
          <div className="kvrow">
            <span className="k update-status update-error">{t("检查更新失败：{reason}", { reason: update.error })}</span>
          </div>
        ) : null}
        {onToggleUpdateMuted ? (
          <div className="kvrow">
            <span className="k">{t("显示更新提示（默认关闭）")}</span>
            <button
              type="button"
              className={`tog${updateMuted ? " off" : ""}`}
              aria-label={t("显示更新提示（默认关闭）")}
              aria-pressed={!updateMuted}
              onClick={() => onToggleUpdateMuted(!updateMuted)}
            />
          </div>
        ) : null}
        {about.homeWarning ? (
          <div className="kvrow">
            <span className="k">{t("数据目录提示")}</span>
            <span className="v">{about.homeWarning}</span>
          </div>
        ) : null}
        <div className="kvrow kvrow-copy">
          <span className="k">{t("数据目录")}</span>
          <span className="v kv-copy-val">
            <span className="mono">{about.home}</span>
            {bridge ? (
              <button
                type="button"
                className="hob-icon-btn kv-copy-btn"
                title={revealLabel}
                aria-label={revealLabel}
                onClick={() => void bridge.revealPath(about.home)}
              >
                <Icon name="folder" size={14} />
              </button>
            ) : null}
            <button
              type="button"
              className="hob-icon-btn kv-copy-btn"
              title={copied ? t("路径已复制") : t("复制路径")}
              aria-label={copied ? t("路径已复制") : t("复制路径")}
              onClick={() => {
                void copyText(about.home).then((ok) => {
                  if (!ok) return;
                  setCopied(true);
                  if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
                  copyTimer.current = window.setTimeout(() => {
                    copyTimer.current = null;
                    setCopied(false);
                  }, 1800);
                });
              }}
            >
              <Icon name={copied ? "check" : "copy"} size={14} />
            </button>
          </span>
        </div>
        <LinkRow icon="github" label="GitHub" value="ldt471146/hob-dev" href={REPO_URL} />
      </div>
    </>
  );
}

function AboutSection() {
  const s = useApp();
  const [about, setAbout] = useState<AboutInfo | null>(null);
  useEffect(() => {
    void loadAbout().then(setAbout);
  }, []);
  const current = about ? { ...about, ...(s.update ? { update: s.update } : {}) } : null;
  return <AboutView about={current} updateMuted={s.updateMuted} onToggleUpdateMuted={setUpdateMuted} />;
}
