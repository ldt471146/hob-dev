import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import { newerPluginVersion } from "../../../shared/plugin-version.ts";
import type { PluginCatalogView, PluginUpdate, PluginsView } from "../../../shared/types.ts";
import { PluginIcon, pluginDescription, pluginName } from "./PluginIcon.tsx";
import { Seg, SetNavHead, UpdateDot } from "./SettingsParts.tsx";
import { Icon } from "../icons.tsx";
import { fmtWhen } from "../util.ts";
import { addCustomPlugin, addPluginSource, setPluginSourceUrl, clearPluginInstallProgress, deletePluginSource, refreshPluginSources, closePlugins, installPlugin, updatePlugin, loadPluginCatalog, loadPlugins, openCommunity, openCommunityShare, openPlugins, useApp, type PluginPage } from "../store.ts";
import { Community } from "./Community.tsx";
import { cachedCommunityInstalls, refreshCommunityInstalls } from "./community-store.ts";
import { DialogShell } from "./DialogShell.tsx";
import { Select } from "./Select.tsx";
import { PluginDetail } from "./PluginDetail.tsx";
import { HobpackImport } from "./HobpackImport.tsx";
import { PluginInstallView, PluginPreInstallDetail, type CatalogPluginItem } from "./PluginMarketViews.tsx";
import { hasProviderContribution, hobExtension, isUnofficialPlugin, pluginOverallStatus, pluginPublisher, pluginSummaryText, pluginUpdateVersion, type PluginBadgeStatus } from "./plugin-meta.ts";
import "./plugins.css";

export function PluginBadge({ badge }: { badge: PluginBadgeStatus }) {
  return <span className={`plugin-state ${badge.tone}`}><span className="plugin-state-dot" />{badge.label}</span>;
}

/** 需要处理的排在前面，停用的排最后。 */
function sortInstalled(plugins: PluginsView["plugins"]) {
  const rank = (item: PluginsView["plugins"][number]) => pluginOverallStatus(item)?.rank ?? 9;
  return [...plugins].sort((a, b) => rank(a) - rank(b));
}

export function PluginNav({ narrow, page, pluginId, view, catalog, pluginUpdates, onSelectMarket, installedCount = 0 }: { narrow: boolean; page: PluginPage; pluginId: string | null; view: PluginsView | null; catalog?: PluginCatalogView | null; pluginUpdates?: PluginUpdate[]; onSelectMarket?: () => void; installedCount?: number }) {
  const choose = (next: PluginPage) => { onSelectMarket?.(); openPlugins(null, next); };
  const community = page === "community" || page === "communityInstalled" || page === "hobpack";
  if (narrow) return <nav className="home-filters plugin-categories" aria-label={t("市场")}>
    <button className={`home-filter${page === "market" ? " on" : ""}`} onClick={() => choose("market")}>{t("市场")}</button>
    <button className={`home-filter${page === "installed" ? " on" : ""}`} onClick={() => choose("installed")}>{t("已安装")}</button>
    <button className={`home-filter${page === "community" ? " on" : ""}`} onClick={() => choose("community")}>{t("助手与群")}</button>
    <button className={`home-filter${page === "communityInstalled" ? " on" : ""}`} onClick={() => choose("communityInstalled")}>{t("我安装的")}</button>
  </nav>;
  // 助手与群：左边换成「发现 / 我安装的」，投稿和本地导入也放在这里
  if (community) return <nav className="setnav" aria-label={t("助手与群")}>
    <SetNavHead title={t("市场")} onBack={closePlugins} />
    <div className="setnav-scroll">
      <button className={`navrow${page === "community" ? " sel" : ""}`} onClick={() => choose("community")}><Icon name="layers" size={18} />{t("发现")}</button>
      <button className={`navrow${page === "communityInstalled" ? " sel" : ""}`} onClick={() => choose("communityInstalled")}><Icon name="archive" size={18} />{t("我安装的")}{installedCount ? <span className="community-nav-count">{installedCount}</span> : null}</button>
      <div className="knowledge-label">{t("分享")}</div>
      <button className="navrow" onClick={() => { onSelectMarket?.(); openCommunityShare("pick"); }}><Icon name="send" size={18} />{t("分享到社区")}</button>
      <button className={`navrow${page === "hobpack" ? " sel" : ""}`} onClick={() => choose("hobpack")}><Icon name="dl" size={18} />{t("导入助手或群")}</button>
    </div>
  </nav>;
  return <nav className="setnav" aria-label={t("插件分类")}>
    <SetNavHead title={t("市场")} onBack={closePlugins} />
    <div className="setnav-scroll">
    <button className={`navrow plugin-market-nav${!pluginId && page !== "new" ? " sel" : ""}`} onClick={() => choose("market")}><Icon name="plugin" size={18} />{t("市场")}</button>
    <div className="knowledge-label">{t("已安装的插件")}</div>
    {sortInstalled(view?.plugins ?? []).map((item) => {
      const name = pluginName(item.manifest, item.plugin.id);
      const badge = pluginOverallStatus(item);
      const updateVersion = pluginUpdateVersion(item, catalog, pluginUpdates);
      return <button className={`navrow plugin-navrow${pluginId === item.plugin.id ? " sel" : ""}`} key={item.plugin.id} onClick={() => { onSelectMarket?.(); openPlugins(item.plugin.id); }}>
        <PluginIcon id={item.plugin.id} manifest={item.manifest} />
        <span className="plugin-nav-text"><span className="plugin-nav-name">{name}</span>{badge ? <PluginBadge badge={badge} /> : null}</span>
        {updateVersion ? <UpdateDot version={updateVersion} /> : null}
      </button>;
    })}
    <button className={`navrow plugin-new${!pluginId && page === "new" ? " sel" : ""}`} onClick={() => choose("new")}>＋ {t("添加自定义 MCP")}</button>
    </div>
  </nav>;
}

function CustomPluginForm({ run }: { run: (action: () => Promise<unknown>) => void }) {
  const [id, setId] = useState("");
  const [mode, setMode] = useState<"remote" | "local">("remote");
  const [address, setAddress] = useState("");
  const [args, setArgs] = useState("");
  const [entries, setEntries] = useState("");
  const add = async () => {
    const pairs: Record<string, string> = {};
    for (const line of entries.split("\n").filter(Boolean)) {
      const index = line.indexOf("=");
      if (index < 1) throw new Error(t("每行请填写名称=值"));
      pairs[line.slice(0, index).trim()] = line.slice(index + 1);
    }
    const server = mode === "remote" ? { url: address, headers: pairs } : { command: address, args: args.split("\n").filter(Boolean), env: pairs };
    await addCustomPlugin(id.trim(), server);
    setId(""); setAddress(""); setEntries(""); setArgs("");
    openPlugins();
  };
  return <form className="plugin-section plugin-form" onSubmit={(event) => { event.preventDefault(); run(add); }}>
    <label className="lbl">{t("名称")}<input className="field" value={id} onChange={(event) => setId(event.target.value)} /></label>
    <div className="lbl">{t("连接方式")}<Select className="field" aria-label={t("连接方式")} value={mode} onChange={(value) => setMode(value as "remote" | "local")} options={[{ value: "remote", label: t("远程地址") }, { value: "local", label: t("本机命令") }]} /></div>
    <label className="lbl">{mode === "remote" ? t("远程地址") : t("本机命令")}<input className="field" value={address} onChange={(event) => setAddress(event.target.value)} /></label>
    {mode === "local" && <label className="lbl">{t("参数（每行一个）")}<textarea className="field" value={args} onChange={(event) => setArgs(event.target.value)} /></label>}
    <label className="lbl">{mode === "remote" ? t("请求头（每行名称=值）") : t("环境变量（每行名称=值）")}<textarea className="field" value={entries} onChange={(event) => setEntries(event.target.value)} /></label>
    <div className="plugin-actions"><button className="hob-btn hob-btn-primary">{t("添加")}</button></div>
  </form>;
}

export function PluginRow({
  id,
  manifest,
  badge,
  installed = false,
  updateVersion,
  onOpen,
  action,
  source,
  sourceLabel,
  problem,
}: {
  id: string;
  manifest: Record<string, unknown>;
  badge?: PluginBadgeStatus | null;
  installed?: boolean;
  updateVersion?: string | null;
  onOpen?: () => void;
  action?: { label: string; onClick: () => void };
  source?: string;
  sourceLabel?: string;
  problem?: string;
}) {
  const name = pluginName(manifest, id);
  const description = pluginSummaryText(manifest, pluginDescription(manifest, id));
  const clickable = Boolean(onOpen);
  return (
    <div
      className={`plugin-list-row${clickable ? " clickable" : ""}`}
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      onClick={onOpen}
      onKeyDown={onOpen ? (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onOpen(); } } : undefined}
    >
      <PluginIcon id={id} manifest={manifest} source={source} />
      <div className="info">
        <div className="name">{name}</div>
        <div className="desc">{description}</div>
        {sourceLabel && <div className="plugin-note">{sourceLabel}</div>}
        {problem && <div className="badline">{problem}</div>}
      </div>
      <span className="plugin-row-end">
        {action ? <button className="hob-btn plugin-install" onClick={(event) => { event.stopPropagation(); action.onClick(); }}>{action.label}</button> : badge ? <PluginBadge badge={badge} /> : installed ? <span className="plugin-state">{t("已安装")}</span> : null}
        {updateVersion ? <UpdateDot version={updateVersion} /> : null}
        {clickable && !action ? <Icon name="chev" size={15} className="plugin-row-chevron" /> : null}
      </span>
    </div>
  );
}

function pluginCategories(manifest: Record<string, unknown>, hasProviders?: boolean): string[] {
  const categories = hobExtension(manifest).categories;
  const list = Array.isArray(categories) ? categories.filter((value): value is string => typeof value === "string" && !!value) : [];
  if (hasProviderContribution(manifest, hasProviders) && !list.includes("providers")) {
    return ["providers", ...list];
  }
  return list;
}
const CATEGORY_ORDER = ["providers", "communication", "productivity", "development", "data", "search", "design", "media", "finance", "home", "other"];
function categoryName(slug: string): string {
  return ({ providers: t("供应商"), communication: t("沟通"), productivity: t("效率"), development: t("开发工具"), data: t("数据"), search: t("搜索"), design: t("设计"), media: t("媒体"), finance: t("财务"), home: t("家居"), other: t("其他") } as Record<string, string>)[slug] ?? slug;
}

function PluginCard({ item, sourceLabel, update, onOpen, onInstall, onUpdate }: { item: CatalogPluginItem; sourceLabel?: string; update: boolean; onOpen?: () => void; onInstall: () => void; onUpdate: () => void }) {
  const name = pluginName(item.manifest, item.id);
  const publisher = pluginPublisher(item.manifest);
  const meta = [publisher, sourceLabel].filter(Boolean).join(" · ");
  const categories = pluginCategories(item.manifest, item.hasProviders).map(categoryName).join(" · ");
  const unofficial = isUnofficialPlugin(item.manifest, item.hasProviders);
  const button = (label: string, onClick: () => void) => <button className="hob-btn plugin-install" onClick={(event) => { event.stopPropagation(); onClick(); }}>{label}</button>;
  return <div className={`plugin-card${onOpen ? " clickable" : ""}`} role={onOpen ? "button" : undefined} tabIndex={onOpen ? 0 : undefined} onClick={onOpen} onKeyDown={onOpen ? (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onOpen(); } } : undefined}>
    <div className="plugin-card-head">
      <PluginIcon id={item.id} manifest={item.manifest} source={item.source} />
      <div className="plugin-card-title"><div className="name">{name}</div>{meta && <div className="plugin-card-meta">{meta}</div>}</div>
      {item.error ? null : update ? button(t("更新"), onUpdate) : item.installed ? <span className="plugin-state">{t("已安装")}</span> : button(t("安装"), onInstall)}
    </div>
    <div className="plugin-card-desc">{pluginSummaryText(item.manifest, pluginDescription(item.manifest, item.id))}</div>
    {item.error && <div className="badline">{item.error}</div>}
    {(categories || unofficial) ? (
      <div className="plugin-card-foot">
        <span className="plugin-card-cats">{categories}</span>
        {unofficial ? <span className="plugin-card-unoff">{t("非官方 · 社区维护")}</span> : null}
      </div>
    ) : null}
  </div>;
}

function sourceName(source: { id: string; name: string }) { return source.id === "official" ? t("Hob 官方") : source.name; }
function sourceAddress(address: string) {
  try {
    const url = new URL(address);
    const parts = url.pathname.replace(/\.git\/?$/, "").split("/").filter(Boolean);
    return !url.pathname.endsWith(".json") && parts.length >= 2 ? parts.slice(-2).join("/") : url.hostname || address;
  } catch { return address; }
}
function SourceDialog({ sources, refresh, onClose }: { sources: NonNullable<PluginCatalogView["sources"]>; refresh: () => Promise<void>; onClose: () => void }) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const official = sources.find(source => source.id === "official");
  const [officialUrl, setOfficialUrl] = useState(official?.url ?? "");
  useEffect(() => { setOfficialUrl(official?.url ?? ""); }, [official?.url]);
  const add = async () => {
    setBusy(true); setError("");
    try { await addPluginSource(url.trim()); await refresh(); onClose(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const saveOfficial = async () => {
    setBusy(true); setError("");
    try {
      const result = await setPluginSourceUrl("official", officialUrl.trim());
      await refresh();
      if (result.error) setError(result.error);
      else onClose();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  const remove = async (source: NonNullable<PluginCatalogView["sources"]>[number]) => {
    if (!window.confirm(t("移除「{name}」？已经装上的插件不受影响。", { name: sourceName(source) }))) return;
    try { await deletePluginSource(source.id); await refresh(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  return <DialogShell label={t("插件源")} title={t("插件源")} onClose={onClose} onSubmit={event => { event.preventDefault(); void add(); }} actions={<button className="hob-btn hob-btn-primary" disabled={busy || !url.trim()}>{busy && <Icon name="spin" size={14} className="spin" />}{t("添加")}</button>}>
    <div className="plugin-source-list">{sources.map(source => <div className="plugin-source-row" key={source.id}><span>{sourceName(source)}</span><span className="plugin-source-meta" title={source.error ?? source.url}>{sourceAddress(source.url)}{source.error ? <> · <span className="plugin-source-error">{source.error}</span></> : source.updatedAt ? ` · ${t("{time} 更新", { time: fmtWhen(source.updatedAt) })}` : ""}</span>{source.id !== "official" && <button type="button" className="hob-icon-btn" title={t("移除")} aria-label={t("移除")} onClick={() => void remove(source)}><Icon name="trash" size={16} /></button>}</div>)}</div>
    <div className="lbl">{t("官方源地址")}</div>
    <div className="plugin-source-edit">
      <input className="field plugin-source-input" placeholder={t("留空恢复默认（GitHub）")} value={officialUrl} onChange={event => { setOfficialUrl(event.target.value); setError(""); }} />
      <button type="button" className="hob-btn" disabled={busy || officialUrl.trim() === (official?.url ?? "")} onClick={() => void saveOfficial()}>{t("保存")}</button>
    </div>
    <div className="plugin-note">{t("连不上 GitHub 时，可以填一个能访问的镜像地址（仓库地址或索引 JSON 地址）；留空恢复默认。")}</div>
    <div className="lbl sub">{t("添加其他插件源")}</div>
    <input className="field plugin-source-input" placeholder={t("仓库地址或索引 JSON 地址")} value={url} onChange={event => { setUrl(event.target.value); setError(""); }} />
    <div className="plugin-note">{t("fork 官方仓库 FFatTiger/hob-plugins 就能建自己的源。")}</div>
    {error && <div className="badline" role="alert">{error}</div>}
  </DialogShell>;
}

function PluginHeading({ title, description }: { title: string; description: string }) {
  return <><div className="plugin-title">{title}</div><div className="plugin-sub">{description}</div></>;
}

export function Plugins({ narrow, leaving }: { narrow: boolean; leaving: boolean }) {
  const s = useApp();
  const [view, setView] = useState<PluginsView | null>(null);
  const [catalog, setCatalog] = useState<PluginCatalogView | null>(null);
  const [error, setError] = useState("");
  const [sourceDialog, setSourceDialog] = useState(false);
  const [sourceFilter, setSourceFilter] = useState("all");
  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const [marketDetail, setMarketDetail] = useState<CatalogPluginItem | null>(null);
  const [installing, setInstalling] = useState<{ item: CatalogPluginItem; done: boolean; error?: string } | null>(null);
  const [installBusy, setInstallBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  /** 社区子页（详情 / 安装 / 投稿）在手机标题栏上叫什么；null = 还在列表页。 */
  const [subTitle, setSubTitle] = useState<string | null>(null);
  const subBack = useRef<() => void>(() => {});
  const onCommunitySub = useCallback((next: { title: string; back: () => void } | null) => {
    subBack.current = next?.back ?? (() => {});
    setSubTitle(next?.title ?? null);
  }, []);
  const communityTab = s.pluginPage === "community" || s.pluginPage === "communityInstalled" || s.pluginPage === "hobpack";
  const [communityInstalledCount, setCommunityInstalledCount] = useState(() => cachedCommunityInstalls().length);
  useEffect(() => {
    let live = true;
    void refreshCommunityInstalls().then((list) => { if (live) setCommunityInstalledCount(list.length); }).catch(() => {});
    return () => { live = false; };
  }, [s.pluginPage]);
  const refresh = async () => { const [nextView, nextCatalog] = await Promise.all([loadPlugins(), loadPluginCatalog()]); setView(nextView); setCatalog(nextCatalog); };
  const run = (action: () => Promise<unknown>) => {
    void (async () => { try { setError(""); await action(); await refresh(); } catch (errorValue) { setError(errorValue instanceof Error ? errorValue.message : String(errorValue)); } })();
  };
  const pluginUpdatesKey = (s.pluginUpdates ?? []).map((u) => `${u.source}:${u.id}:${u.latest}`).join(",");
  useEffect(() => { void refresh().catch((errorValue) => setError(errorValue instanceof Error ? errorValue.message : String(errorValue))); }, [s.pluginProviderTick, pluginUpdatesKey]);
  useEffect(() => {
    if (!catalog?.plugins.length || installing) return;
    const entries = Object.values(s.pluginInstall);
    if (!entries.length) return;
    const active = entries[0];
    const match = catalog.plugins.find((item) => item.id === active.pluginId);
    if (match && !s.pluginId) {
      setInstalling({ item: match, done: active.stage === "done", error: active.error });
    }
  }, [catalog, s.pluginInstall, s.pluginId]);
  useEffect(() => {
    if (!catalog?.sources?.some(source => source.refreshing)) return;
    const timer = window.setTimeout(() => { void refresh().catch(e => setError(e instanceof Error ? e.message : String(e))); }, 1500);
    return () => window.clearTimeout(timer);
  }, [catalog]);
  useEffect(() => {
    if (sourceFilter !== "all" && catalog?.sources && !catalog.sources.some(source => source.id === sourceFilter)) setSourceFilter("all");
  }, [catalog, sourceFilter]);
  useEffect(() => {
    if (s.page !== "plugins") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.matches("input, textarea, select, [contenteditable=true]") || target?.closest("[role=dialog], .amenu")) return;
      // 社区的子页（详情 / 安装 / 投稿）先退回列表，再关市场
      if (subTitle) { subBack.current(); return; }
      closePlugins();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [s.page, subTitle]);
  const startInstall = async (item: CatalogPluginItem) => {
    const providerPlugin = hasProviderContribution(item.manifest, item.hasProviders);
    if (providerPlugin) {
      clearPluginInstallProgress(item.id);
      setMarketDetail(null);
      setInstalling({ item, done: false });
      try {
        setError("");
        await installPlugin(item.id, item.source);
        await refresh();
        setInstalling({ item, done: true });
      } catch (errorValue) {
        setInstalling({ item, done: false, error: errorValue instanceof Error ? errorValue.message : String(errorValue) });
      }
      return;
    }
    setInstallBusy(true);
    try {
      setError("");
      await installPlugin(item.id, item.source);
      await refresh();
      setMarketDetail(null);
      openPlugins(item.id);
    } catch (errorValue) {
      setError(errorValue instanceof Error ? errorValue.message : String(errorValue));
    } finally {
      setInstallBusy(false);
    }
  };
  const installed = sortInstalled(view?.plugins ?? []);
  const available = (catalog?.plugins ?? []).filter(item => !item.installed && !item.error);
  const sources = catalog?.sources ?? [];
  const usable = (catalog?.plugins ?? []).filter(item => !item.error);
  const categories = [...new Set(usable.flatMap(item => pluginCategories(item.manifest, item.hasProviders)))].sort((a, b) => (CATEGORY_ORDER.indexOf(a) + 1 || 99) - (CATEGORY_ORDER.indexOf(b) + 1 || 99));
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (catalog?.plugins ?? []).filter(item => (sourceFilter === "all" || item.source === sourceFilter)
    && (category === "all" || pluginCategories(item.manifest, item.hasProviders).includes(category))
    && words.every(word => [item.id, pluginName(item.manifest, item.id), pluginSummaryText(item.manifest, pluginDescription(item.manifest, item.id)), pluginPublisher(item.manifest), ...pluginCategories(item.manifest, item.hasProviders).map(categoryName)].some(value => value.toLowerCase().includes(word))));
  const hasProviderCards = shown.some((item) => hasProviderContribution(item.manifest, item.hasProviders));
  const check = <button className="hob-icon-btn" title={t("检查更新")} aria-label={t("检查更新")} disabled={checking} onClick={() => { setChecking(true); run(() => refreshPluginSources().finally(() => setChecking(false))); }}><Icon name={checking ? "spin" : "retry"} size={18} className={checking ? "spin" : undefined} /></button>;
  const plus = <span className="plugin-head-actions">{check}<button className="hob-icon-btn" title={t("添加插件源")} aria-label={t("添加插件源")} onClick={() => setSourceDialog(true)}><Icon name="plus" size={18} /></button></span>;
  // 市场页顶部：插件 / 助手与群 两个分段，右边跟着各自的头部动作
  const seg = <div className="market-switch">
    <Seg
      items={[{ key: "plugins", label: t("插件") }, { key: "community", label: t("助手与群") }]}
      value={communityTab ? "community" : "plugins"}
      onChange={(key) => {
        setMarketDetail(null);
        setSubTitle(null);
        if (installing) { clearPluginInstallProgress(installing.item.id); setInstalling(null); }
        if (key === "community") openCommunity("community");
        else openPlugins(null, "market");
      }}
    />
  </div>;
  const head = (title: string, desc: string, extra?: ReactNode) => (
    <div className="market-head">
      <div><PluginHeading title={title} description={desc} /></div>
      <div className="market-head-right">{extra}{seg}</div>
    </div>
  );
  // 插件市场 / 助手与群 两个面板放在同一个内容区里，只切可见性：
  // 以前切分段会把对面整个卸载重建，助手与群每次都要重新拉列表、先画骨架再填数据，高度也从一行撑到好几行 —— 看着就是「一闪」。
  const marketTab = s.pluginPage === "market" || (s.pluginPage === "installed" && !narrow);
  const shellTab = marketTab || communityTab;
  // 只有两边都是宽栅格（880）时才把另一侧也挂着；「我安装的」「导入助手或群」是窄页，不能被对面撑宽
  const keepMarketPanel = marketTab || s.pluginPage === "community";
  const keepCommunityPanel = communityTab || marketTab;
  const marketPanel = <div className="market-panel" hidden={!marketTab}>
    {sources.filter(source => source.error).map(source => <div className="badline" key={source.id}>{source.updatedAt ? t("「{name}」没有更新：{error}（上次更新 {time}）", { name: sourceName(source), error: source.error!, time: fmtWhen(source.updatedAt) }) : t("「{name}」读取失败：{error}", { name: sourceName(source), error: source.error! })}</div>)}
    {error && <div className="badline" role="alert">{error}</div>}{view?.migrationErrors.map((message) => <div className="badline" key={message}>{message}</div>)}
    <label className="knowledge-search plugin-search"><Icon name="search" size={16} /><input value={query} placeholder={t("搜索插件")} onChange={(event) => setQuery(event.target.value)} /></label>
    {categories.length > 1 && <div className="home-filters plugin-category-filter"><button className={`home-filter${category === "all" ? " on" : ""}`} onClick={() => setCategory("all")}>{t("全部")}</button>{categories.map(slug => <button key={slug} className={`home-filter${category === slug ? " on" : ""}`} onClick={() => setCategory(slug)}>{categoryName(slug)}</button>)}</div>}
    {sources.length > 1 && <div className="plugin-filter plugin-source-filter"><button className={sourceFilter === "all" ? "on" : ""} onClick={() => setSourceFilter("all")}>{t("全部来源")}</button>{sources.map(source => <button key={source.id} className={sourceFilter === source.id ? "on" : ""} onClick={() => setSourceFilter(source.id)}>{sourceName(source)}</button>)}</div>}
    <div className="plugin-grid">{shown.map((item, index) => {
      const installedVersion = view?.plugins.find(plugin => plugin.plugin.id === item.id && plugin.plugin.source === item.source)?.plugin.version;
      const update = Boolean(item.installed && !item.error && installedVersion && newerPluginVersion(item.version, installedVersion));
      const sourceLabel = item.source === "builtin" ? t("Hob 自带") : sources.length > 1 ? sourceName({ id: item.source ?? "", name: item.sourceName ?? "" }) : undefined;
      return <PluginCard key={`${item.source}:${item.id}:${index}`} item={item} sourceLabel={sourceLabel} update={update} onOpen={item.error ? undefined : item.installed ? () => openPlugins(item.id) : () => { setError(""); setMarketDetail(item); }} onInstall={() => void startInstall(item)} onUpdate={() => run(() => updatePlugin(item.id))} />;
    })}</div>
    {hasProviderCards ? <div className="plugin-note">{t("带模型的社区插件采用非官方接入方式，可能触发厂商限制；安装前可点击卡片查看审核版本与权限说明。")}</div> : null}
    {catalog && !shown.length && <div className="plugin-note plugin-empty">{query.trim() ? t("没有找到「{query}」相关的插件。", { query: query.trim() }) : t("这个分类还没有插件。")}</div>}
  </div>;
  const communityPanel = <div className="market-panel" hidden={!communityTab}>
    {s.pluginPage === "hobpack" ? <HobpackImport /> : <Community
      page={s.pluginPage === "communityInstalled" ? "communityInstalled" : "community"}
      active={communityTab}
      onSub={onCommunitySub}
      onNavigate={(next) => openCommunity(next)}
    />}
  </div>;
  const landing = shellTab ? <div className="plugin-content">
    {!narrow && (communityTab
      ? s.pluginPage === "hobpack"
        ? head(t("导入助手或群"), t("导入别人分享的助手或群；自己的一键导出后发给他们。"))
        : head(t("助手与群"), t("别人分享的助手和群：先看清单、逐项确认，导入后一律停用。"))
      : head(t("市场"), t("安装插件后，助手可使用它的模型和工具。"), plus))}
    {keepMarketPanel ? marketPanel : null}
    {keepCommunityPanel ? communityPanel : null}
  </div> : s.pluginPage === "new" ? <div className="plugin-content">
    {!narrow && head(t("添加自定义 MCP"), t("连接自定义工具服务。"))}
    {error && <div className="badline" role="alert">{error}</div>}
    <CustomPluginForm run={run} />
  </div> : <div className="plugin-content">
    {!narrow && head(t("插件"), t("连接常用工具，让助手在工作中使用。"))}
    {error && <div className="badline" role="alert">{error}</div>}{view?.migrationErrors.map((message) => <div className="badline" key={message}>{message}</div>)}
    <div className="plugin-list plugin-installed-list">{installed.map((item) => <PluginRow key={item.plugin.id} id={item.plugin.id} manifest={item.manifest} badge={pluginOverallStatus(item)} installed updateVersion={pluginUpdateVersion(item, catalog, s.pluginUpdates)} onOpen={() => openPlugins(item.plugin.id)} />)}</div>
    <div className="plugin-note">{t("需要处理的排在前面。停用的插件显示「已停用」。")}</div>
    {available.length ? <section className="plugin-market-more">
      <div className="plugin-section-head"><span>{t("市场里还有")}</span><button className="plugin-link" onClick={() => openPlugins(null, "market")}>{t("去市场")} <Icon name="chev" size={14} /></button></div>
      <div className="plugin-list">{available.map((item, index) => <PluginRow key={`${item.source}:${item.id}:${index}`} id={item.id} manifest={item.manifest} source={item.source} onOpen={() => { setError(""); setMarketDetail(item); }} action={{ label: t("安装"), onClick: () => void startInstall(item) }} />)}</div>
    </section> : null}
  </div>;
  const inSubView = Boolean(s.pluginId || marketDetail || installing || subTitle);
  const back = () => {
    if (installing) { clearPluginInstallProgress(installing.item.id); setInstalling(null); return; }
    if (marketDetail) { setMarketDetail(null); return; }
    if (s.pluginId) { openPlugins(); return; }
    if (subTitle) { subBack.current(); return; }
    closePlugins();
  };
  const headTitle = subTitle ?? (communityTab ? (s.pluginPage === "hobpack" ? t("导入助手或群") : t("助手与群")) : t("插件"));
  return <main className={`setpage plugins${narrow ? " narrow" : ""}${leaving ? " leaving" : ""}`}>
    {narrow ? <div className="sethead"><button className="hob-icon-btn" title={inSubView ? t("返回市场") : t("返回 Hob")} aria-label={inSubView ? t("返回市场") : t("返回 Hob")} onClick={back}><Icon name="left" size={17} /></button><span className="t">{headTitle}</span>{!inSubView && (s.pluginPage === "market" ? plus : s.pluginPage === "installed" ? <button className="hob-icon-btn" title={t("添加自定义 MCP")} aria-label={t("添加自定义 MCP")} onClick={() => openPlugins(null, "new")}><Icon name="plus" size={18} /></button> : null)}</div> : null}
    {(!narrow || !inSubView) ? <PluginNav narrow={narrow} page={s.pluginPage} pluginId={s.pluginId} view={view} catalog={catalog} pluginUpdates={s.pluginUpdates} installedCount={communityInstalledCount} onSelectMarket={() => { setMarketDetail(null); setSubTitle(null); if (installing) { clearPluginInstallProgress(installing.item.id); setInstalling(null); } }} /> : null}
    <section className="setmain plugin-main">{s.pluginId ? <PluginDetail id={s.pluginId} /> : installing ? <PluginInstallView item={installing.item} progress={s.pluginInstall[installing.item.id]} host={view?.providerHost} done={installing.done} error={installing.error} onBack={() => { clearPluginInstallProgress(installing.item.id); setInstalling(null); }} onOpenPlugin={() => { const id = installing.item.id; clearPluginInstallProgress(id); setInstalling(null); openPlugins(id); }} onRetry={() => void startInstall(installing.item)} /> : marketDetail ? <PluginPreInstallDetail item={marketDetail} sourceLabel={sourceName({ id: marketDetail.source ?? "", name: marketDetail.sourceName ?? "" })} error={error} busy={installBusy} onBack={() => setMarketDetail(null)} onInstall={() => void startInstall(marketDetail)} /> : landing}</section>
    {sourceDialog && <SourceDialog sources={sources} refresh={refresh} onClose={() => setSourceDialog(false)} />}
  </main>;
}
