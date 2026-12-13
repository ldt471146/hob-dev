// 统一的「模型服务」工作台：顶部 [ 服务商与模型 | 默认模型与分派 ] 双标签；桌面端左栏服务商列表 + 右栏连接与模型工作区。
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { currentLocale, t } from "../../../../shared/i18n.ts";
import { scoreSummary } from "../../../../shared/model-note.ts";
import type {
  ModelInfo,
  ModelThinkingView,
  ModelsView,
  PluginProviderSummary,
  ProviderView,
  ProvidersView,
  RosterEntry,
  SettingsFile,
} from "../../../../shared/types.ts";
import { BrandIcon, brandForRef, providerBrand } from "../../brand-icons.tsx";
import { Icon } from "../../icons.tsx";
import { fitThinking } from "../../model-list.ts";
import {
  MOCK,
  loadModels,
  loadProviders,
  openPlugins,
  setSection,
  testProviderConnection,
  useApp,
} from "../../store.ts";
import { Empty } from "../Empty.tsx";
import { Group, PageHead, Seg } from "../SettingsParts.tsx";
import { AddProviderDialog } from "./AddProviderDialog.tsx";
import { ImportProvidersDialog } from "./ImportProvidersDialog.tsx";
import { ProviderEditor, type ProviderConn } from "./ProviderEditor.tsx";
import { ModelsErrorNotice } from "./ModelsErrorNotice.tsx";
import { ModelsOverview } from "./ModelsOverview.tsx";
import { ProviderModelsPanel } from "./ProviderModelsPanel.tsx";
import { providerApiShortLabel } from "./protocol-presets.ts";

const PROVIDER_CHECK_CONCURRENCY = 3;
let cachedProviderConns: Record<string, ProviderConn> = {};
let providerCheckRunning = false;
const providerConnListeners = new Set<() => void>();

function notifyProviderConns() {
  for (const listener of providerConnListeners) listener();
}

function updateCachedProviderConns(updater: (current: Record<string, ProviderConn>) => Record<string, ProviderConn>) {
  cachedProviderConns = updater(cachedProviderConns);
  notifyProviderConns();
}

function providerFingerprint(provider: ProviderView): string {
  if (provider.kind === "builtin") {
    return `builtin:${provider.id}:${provider.baseUrl ?? ""}:${provider.keyConfigured ? "1" : "0"}`;
  }
  return `custom:${provider.id}:${provider.api}:${provider.baseUrl}:${provider.keyConfigured ? "1" : "0"}`;
}

function reconcileProviderConns(
  current: Record<string, ProviderConn>,
  providers: readonly ProviderView[],
  invalidatedIds: readonly string[] = [],
): Record<string, ProviderConn> {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  const invalidated = new Set(invalidatedIds);
  const next: Record<string, ProviderConn> = {};
  for (const [id, entry] of Object.entries(current)) {
    const provider = byId.get(id);
    if (invalidated.has(id) || !provider || entry.fingerprint !== providerFingerprint(provider)) continue;
    next[id] = entry;
  }
  return next;
}

function PluginProviderIcon({ provider, models, size = 28 }: { provider: PluginProviderSummary; models?: readonly { id: string; name?: string }[]; size?: number }) {
  const [failed, setFailed] = useState(false);
  const lower = `${provider.pluginId} ${provider.name}`.toLowerCase();
  if (!MOCK && !failed) {
    return (
      <span className="brand-icon" style={{ width: size, height: size }}>
        <img alt="" src={`/api/plugins/${encodeURIComponent(provider.pluginId)}/icon`} onError={() => setFailed(true)} />
      </span>
    );
  }
  if (lower.includes("copilot") || lower.includes("github")) {
    return <span className="brand-icon" style={{ width: size, height: size }}><Icon name="github" size={Math.round(size * 0.58)} /></span>;
  }
  return <BrandIcon size={size} brand={providerBrand(provider.id, provider.name, models)} />;
}

export interface DefaultModelsRenderProps {
  providersView: ProvidersView;
  modelsView: ModelsView | null;
  providerNames: Record<string, string>;
  onProvidersView: (next: ProvidersView) => void;
  onThinkingSaved: (providerId: string, thinking: ModelThinkingView, settings: SettingsFile) => void;
  onJumpToProviders: (providerId?: string) => void;
}

export function ModelServicesWorkbench({
  initialTab,
  narrow,
  renderDefaultsTab,
  renderUseEditor,
}: {
  initialTab: "providers" | "defaults" | "overview";
  narrow: boolean;
  renderDefaultsTab: (props: DefaultModelsRenderProps) => ReactNode;
  renderUseEditor: (entry: RosterEntry, info?: ModelInfo) => ReactNode;
}) {
  const app = useApp();
  const [tab, setTab] = useState<"providers" | "defaults" | "overview">(initialTab);
  const [view, setView] = useState<ProvidersView | null>(null);
  const [modelsView, setModelsView] = useState<ModelsView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileShowDetail, setMobileShowDetail] = useState(false);
  const [sidebarQuery, setSidebarQuery] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<Record<string, ProviderConn>>(() => cachedProviderConns);
  const [testingAll, setTestingAll] = useState(() => providerCheckRunning);
  const latestProvidersRef = useRef<ProviderView[]>([]);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    const sync = () => {
      setConnectionStatus(cachedProviderConns);
      setTestingAll(providerCheckRunning);
    };
    providerConnListeners.add(sync);
    sync();
    return () => {
      providerConnListeners.delete(sync);
    };
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 3200);
    return () => clearTimeout(timer);
  }, [notice]);

  const refreshModels = () => {
    void loadModels().then(setModelsView);
  };

  useEffect(() => {
    void loadProviders().then((res) => {
      if (!res.ok) {
        setLoadError(res.error);
        return;
      }
      setView(res.view);
      setSelectedId((cur) => {
        if (cur && res.view.providers.some((p) => p.id === cur)) return cur;
        return res.view.providers[0]?.id ?? null;
      });
    });
    refreshModels();
  }, []);

  useEffect(() => {
    if (!view) return;
    latestProvidersRef.current = view.providers;
    updateCachedProviderConns((cur) => reconcileProviderConns(cur, view.providers));
  }, [view]);

  const connectionSaved = (id: string, status: "connected" | "failed", ms?: number, override?: ProviderView) => {
    const target = override ?? latestProvidersRef.current.find((p) => p.id === id);
    if (!target) return;
    updateCachedProviderConns((cur) => ({
      ...cur,
      [id]: { status, ...(ms !== undefined ? { ms } : {}), fingerprint: providerFingerprint(target) },
    }));
  };

  const testAll = async () => {
    if (!view) return;
    const targets = view.providers.filter((p) => p.keyConfigured);
    if (providerCheckRunning || !targets.length) return;
    providerCheckRunning = true;
    updateCachedProviderConns((cur) => ({
      ...cur,
      ...Object.fromEntries(targets.map((p) => [p.id, { status: "testing" as const, fingerprint: providerFingerprint(p) }])),
    }));
    let cursor = 0;
    try {
      await Promise.all(
        Array.from({ length: Math.min(PROVIDER_CHECK_CONCURRENCY, targets.length) }, async () => {
          while (cursor < targets.length) {
            const p = targets[cursor++]!;
            const fp = providerFingerprint(p);
            const started = performance.now();
            const body = p.kind === "builtin"
              ? { kind: "builtin" as const, id: p.id, ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}) }
              : { kind: "custom" as const, id: p.id, api: p.api, baseUrl: p.baseUrl };
            let err: string | null;
            try {
              err = await testProviderConnection(body);
            } catch (e) {
              err = e instanceof Error ? e.message : String(e);
            }
            const ms = Math.max(1, Math.round(performance.now() - started));
            const latest = latestProvidersRef.current.find((item) => item.id === p.id) ?? p;
            if (providerFingerprint(latest) === fp) {
              connectionSaved(p.id, err ? "failed" : "connected", err ? undefined : ms, latest);
            }
          }
        }),
      );
    } finally {
      providerCheckRunning = false;
      notifyProviderConns();
    }
  };

  const handleThinkingSaved = (providerId: string, thinking: ModelThinkingView, settings: SettingsFile) => {
    setView((cur) =>
      cur
        ? {
            ...cur,
            settings,
            models: {
              ...cur.models,
              [providerId]: (cur.models[providerId] ?? []).map((item) => (item.ref === thinking.ref ? thinking : item)),
            },
          }
        : cur,
    );
    refreshModels();
  };

  const providerNames = useMemo(() => {
    const names: Record<string, string> = {};
    if (!view) return names;
    for (const b of view.builtin) names[b.id] = b.name;
    for (const p of view.providers) if (p.kind === "custom" && p.name) names[p.id] = p.name;
    for (const pp of view.pluginProviders ?? []) names[pp.id] = pp.name;
    return names;
  }, [view]);

  const rosterSet = useMemo(
    () => new Set(app.settings.settings.models.roster.map((e) => e.ref)),
    [app.settings.settings.models.roster],
  );

  if (!view) {
    return (
      <div className="ms-workbench-wrap">
        <PageHead
          title={t("模型服务")}
          desc={t("一站式管理 API 服务商、多协议中转、模型启用及默认分派策略。API Key 仅保存于本机。")}
        />
        {loadError
          ? <div className="badline" role="alert">{t("读取模型服务失败：{error}", { error: loadError })}</div>
          : <Empty>{t("正在读取模型服务…")}</Empty>}
      </div>
    );
  }

  const builtinName = (id: string) => view.builtin.find((b) => b.id === id)?.name ?? id;
  const providerLabel = (p: ProviderView) => (p.kind === "builtin" ? builtinName(p.id) : p.name);
  const pluginProviders = view.pluginProviders ?? [];
  const testableCount = view.providers.filter((p) => p.keyConfigured).length;

  const q = sidebarQuery.trim().toLowerCase();
  const filteredProviders = view.providers.filter((p) => {
    if (!q) return true;
    const label = providerLabel(p).toLowerCase();
    const url = (p.kind === "custom" ? p.baseUrl : p.baseUrl ?? "").toLowerCase();
    return label.includes(q) || p.id.toLowerCase().includes(q) || url.includes(q);
  });

  const activeProvider = view.providers.find((p) => p.id === selectedId) ?? view.providers[0] ?? null;

  // 总览是同一个「模型服务」下的第三个标签，不换设置分栏（回到设置页还是这一页）
  const switchTab = (next: "providers" | "defaults" | "overview") => {
    setTab(next);
    if (next === "overview") {
      refreshModels();
      return;
    }
    setSection(next === "providers" ? "providers" : "models");
    if (next === "defaults") refreshModels();
  };

  return (
    <div className="ms-workbench-wrap">
      <div className="ms-top-header">
        <PageHead
          title={t("模型服务")}
          desc={t("一站式管理 API 服务商、多协议中转、模型启用及默认分派策略。API Key 仅保存于本机。")}
        />
        <div className="ms-top-right">
          <Seg
            value={tab}
            onChange={switchTab}
            items={[
              { key: "providers", label: t("服务商与模型") },
              { key: "defaults", label: t("默认模型与分派") },
              { key: "overview", label: t("总览") },
            ]}
          />
        </div>
      </div>

      {notice ? <div className="okline ms-top-notice" role="status">{notice}</div> : null}

      {[...new Set([view.error, modelsView?.error].filter((item): item is string => Boolean(item)))].map((error) => (
        <ModelsErrorNotice key={error} error={error} />
      ))}

      {tab === "overview" ? (
        <div className="ms-defaults-wrap">
          <ModelsOverview narrow={narrow} />
        </div>
      ) : tab === "defaults" ? (
        <div className="ms-defaults-wrap">
          {renderDefaultsTab({
            providersView: view,
            modelsView,
            providerNames,
            onProvidersView: (next) => {
              setView(next);
              refreshModels();
            },
            onThinkingSaved: handleThinkingSaved,
            onJumpToProviders: (providerId) => {
              if (providerId && view.providers.some((p) => p.id === providerId)) {
                setSelectedId(providerId);
                if (narrow) setMobileShowDetail(true);
              }
              switchTab("providers");
            },
          })}
        </div>
      ) : (
        <div className={`ms-split${narrow ? " narrow" : ""}`}>
          {(!narrow || !mobileShowDetail) ? (
            <aside className="ms-sidebar" aria-label={t("服务商列表")}>
              <div className="ms-sidebar-top">
                <div className="ms-search compact">
                  <Icon name="search" size={13} className="ms-search-ic" />
                  <input
                    value={sidebarQuery}
                    placeholder={t("筛选服务商…")}
                    onChange={(e) => setSidebarQuery(e.target.value)}
                  />
                  {sidebarQuery ? (
                    <button type="button" className="ms-search-clear" onClick={() => setSidebarQuery("")}>
                      <Icon name="close" size={11} />
                    </button>
                  ) : null}
                </div>
                {testableCount ? (
                  <button
                    type="button"
                    className="hob-icon-btn"
                    disabled={testingAll}
                    title={t("检测全部已配置服务商连通性")}
                    aria-label={t("全部检测")}
                    onClick={() => void testAll()}
                  >
                    <Icon name={testingAll ? "spin" : "retry"} size={15} className={testingAll ? "ms-spin" : undefined} />
                  </button>
                ) : null}
              </div>

              <div className="ms-sidebar-list">
                {filteredProviders.length ? (
                  filteredProviders.map((p) => {
                    const models = view.models[p.id] ?? [];
                    const enabled = models.filter((m) => rosterSet.has(`${p.id}/${m.id}`)).length;
                    const conn = connectionStatus[p.id];
                    const dotClass = !p.keyConfigured || conn?.status === "failed"
                      ? "bad"
                      : conn?.status === "connected"
                        ? "ok"
                        : conn?.status === "testing"
                          ? "testing"
                          : "muted";
                    const selected = activeProvider?.id === p.id;
                    return (
                      <button
                        type="button"
                        key={p.id}
                        className={`ms-prov-item${selected ? " sel" : ""}`}
                        onClick={() => {
                          setSelectedId(p.id);
                          if (narrow) setMobileShowDetail(true);
                        }}
                      >
                        <BrandIcon size={28} brand={providerBrand(p.id, providerLabel(p), models)} />
                        <div className="ms-prov-item-main">
                          <div className="ms-prov-item-top">
                            <span className="ms-prov-item-name">{providerLabel(p)}</span>
                            <span className={`ms-dot ${dotClass}`} title={conn?.ms ? `${conn.ms}ms` : undefined} />
                          </div>
                          <div className="ms-prov-item-sub">
                            <span>{p.kind === "builtin" ? t("内置") : providerApiShortLabel(p.api)}</span>
                            <span>·</span>
                            <span>{t("{enabled}/{total} 启用", { enabled, total: models.length })}</span>
                          </div>
                        </div>
                      </button>
                    );
                  })
                ) : (
                  <div className="ms-sidebar-empty">
                    {view.providers.length ? t("没有匹配的服务商") : t("尚未配置服务商")}
                  </div>
                )}

                {pluginProviders.length ? (
                  <>
                    <div className="ms-sidebar-divider">{t("来自插件")}</div>
                    {pluginProviders.map((pp) => (
                      <button
                        type="button"
                        key={pp.id}
                        className="ms-prov-item plugin"
                        onClick={() => openPlugins(pp.pluginId)}
                      >
                        <PluginProviderIcon provider={pp} models={view.models[pp.id]} size={28} />
                        <div className="ms-prov-item-main">
                          <div className="ms-prov-item-top">
                            <span className="ms-prov-item-name">{pp.name}</span>
                            <Icon name="out" size={12} className="ms-plugin-ext" />
                          </div>
                          <div className="ms-prov-item-sub">
                            <span>{pp.pluginName}</span>
                            <span>·</span>
                            <span>{t("{n} 模型", { n: pp.modelCount })}</span>
                          </div>
                        </div>
                      </button>
                    ))}
                  </>
                ) : null}
              </div>

              <div className="ms-sidebar-foot">
                <button type="button" className="hob-btn hob-btn-primary ms-add-btn" onClick={() => setShowAdd(true)}>
                  <Icon name="plus" size={15} />
                  {t("添加服务商")}
                </button>
                <button
                  type="button"
                  className="hob-icon-btn"
                  title={t("从本机其他客户端导入配置")}
                  aria-label={t("从本机导入")}
                  onClick={() => setShowImport(true)}
                >
                  <Icon name="doc" size={16} />
                </button>
              </div>
            </aside>
          ) : null}

          {(!narrow || mobileShowDetail) ? (
            <section className="ms-detail">
              {activeProvider ? (
                <>
                  <ProviderEditor
                    view={view}
                    provider={activeProvider}
                    conn={connectionStatus[activeProvider.id]}
                    narrow={narrow}
                    onBack={() => setMobileShowDetail(false)}
                    onSaved={(next, msg) => {
                      setView(next);
                      setNotice(msg);
                      refreshModels();
                    }}
                    onDeleted={(next) => {
                      setView(next);
                      setSelectedId(next.providers[0]?.id ?? null);
                      setMobileShowDetail(false);
                      setNotice(t("已删除服务商"));
                      refreshModels();
                    }}
                    onConnection={(id, status, ms) => connectionSaved(id, status, ms)}
                  />
                  <ProviderModelsPanel
                    view={view}
                    provider={activeProvider}
                    availableModels={modelsView?.models ?? app.availableModels}
                    onView={(next) => {
                      setView(next);
                      refreshModels();
                    }}
                    onThinkingSaved={handleThinkingSaved}
                    renderUseEditor={renderUseEditor}
                  />
                </>
              ) : (
                <div className="ms-empty-state">
                  <div className="ms-empty-icon"><Icon name="server" size={28} /></div>
                  <div className="ms-empty-title">{t("还没有配置模型服务商")}</div>
                  <div className="note">{t("支持 OpenAI Chat、OpenAI Responses、Anthropic、Google Gemini 协议及 40+ 官方内置目录。")}</div>
                  <div className="ctl" style={{ gap: 8, marginTop: 14 }}>
                    <button type="button" className="hob-btn hob-btn-primary" onClick={() => setShowAdd(true)}>
                      <Icon name="plus" size={15} />
                      {t("添加服务商")}
                    </button>
                    <button type="button" className="hob-btn" onClick={() => setShowImport(true)}>
                      <Icon name="doc" size={15} />
                      {t("从本机导入")}
                    </button>
                  </div>
                </div>
              )}
            </section>
          ) : null}
        </div>
      )}

      {showAdd ? (
        <AddProviderDialog
          view={view}
          onClose={() => setShowAdd(false)}
          onAdded={(next, newId, verified) => {
            setView(next);
            setSelectedId(newId);
            if (narrow) setMobileShowDetail(true);
            if (verified) {
              const target = next.providers.find((p) => p.id === newId);
              if (target) connectionSaved(newId, "connected", undefined, target);
            }
            setNotice(t("已添加服务商"));
            refreshModels();
          }}
        />
      ) : null}

      {showImport ? (
        <ImportProvidersDialog
          onClose={() => setShowImport(false)}
          onImported={(next, count) => {
            updateCachedProviderConns(() => ({}));
            setView(next);
            if (!selectedId && next.providers[0]) setSelectedId(next.providers[0].id);
            setNotice(t("已导入 {n} 个服务商", { n: count }));
            refreshModels();
          }}
        />
      ) : null}
    </div>
  );
}
