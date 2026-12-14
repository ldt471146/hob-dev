// 社区市场：发现（卡片 + 搜索 + 筛选 + 排序 + 加载更多）和「我安装的」两个列表页，
// 以及点进去以后的详情 / 安装 / 投稿三个子页（子页接管内容区，和插件安装页的做法一致）。
import { useEffect, useMemo, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { CommunityErrorAction, CommunityKind, CommunityListResult, CommunitySort } from "../../../shared/community.ts";
import { community } from "../api.ts";
import { Icon } from "../icons.tsx";
import { closeCommunityShare, useAppSelect, type State } from "../store.ts";
import { Select } from "./Select.tsx";
import { CommunityAuthor } from "./CommunityAuthor.tsx";
import { CommunityDetail } from "./CommunityDetail.tsx";
import { CommunityErrorBlock } from "./CommunityErrorBlock.tsx";
import { CommunityInstall } from "./CommunityInstall.tsx";
import { CommunityInstalled } from "./CommunityInstalled.tsx";
import { CommunityShare } from "./CommunityShare.tsx";
import { CommunityUpgrade } from "./CommunityUpgrade.tsx";
import { HobpackIcon } from "./HobpackIcon.tsx";
import { communityInstalls, communityKindLabel, communityNewer, communityStatusLabel, communityTagSplit, communityWhen } from "./community-meta.ts";
import { cachedCommunityInstalls, refreshCommunityInstalls } from "./community-store.ts";
import "./hobpack.css";
import "./community.css";

export type CommunityPage = "community" | "communityInstalled";

type KindFilter = "all" | CommunityKind;

/** 菜单里点了「分享到社区」时，市场页直接把投稿页打开。 */
const pickShare = (s: State) => s.communityShare;

/** 发现页上一次的结果（筛选条件 + 列表）：面板被切走再切回来时先拿它铺满，不会先闪一下骨架。 */
type DiscoverCache = {
  query: string;
  words: string;
  kind: KindFilter;
  category: string;
  sort: CommunitySort;
  items: CommunityListResult["items"];
  data: CommunityListResult;
};
let lastDiscover: DiscoverCache | null = null;

export function Community({ page, active = true, onSub, onNavigate }: {
  page: CommunityPage;
  /** 面板现在是不是在台前；切到「插件」那边时退回列表页，但列表本身留着。 */
  active?: boolean;
  /** 手机标题栏要知道现在进到哪一层（详情 / 安装 / 投稿），以及返回时回到哪。 */
  onSub: (sub: { title: string; back: () => void } | null) => void;
  onNavigate: (page: CommunityPage) => void;
}) {
  const [detailId, setDetailId] = useState<string | null>(null);
  const [installId, setInstallId] = useState<string | null>(null);
  const [upgradeId, setUpgradeId] = useState<string | null>(null);
  const [shareTarget, setShareTarget] = useState<{ kind: "assistant" | "group"; id: string; communityId?: string } | null>(null);
  const [sharing, setSharing] = useState(false);
  const [authorOpen, setAuthorOpen] = useState(false);
  const [installTick, setInstallTick] = useState(0);
  const [sourceName, setSourceName] = useState<string | undefined>(undefined);
  const shareRequest = useAppSelect(pickShare);

  useEffect(() => {
    if (!shareRequest) return;
    setShareTarget(shareRequest === "pick" ? null : shareRequest);
    setSharing(true);
    closeCommunityShare();
  }, [shareRequest]);

  // 面板被切到背后（点了「插件」）时回到列表页，和以前一样；列表数据留在 Discover 里，切回来不用重新拉
  useEffect(() => {
    if (active) return;
    setDetailId(null);
    setInstallId(null);
    setUpgradeId(null);
    setSharing(false);
    setShareTarget(null);
    setAuthorOpen(false);
  }, [active]);

  // 左侧切到「发现 / 我安装的」时关掉详情、投稿、作者管理这些子页，否则 URL 变了页面还停在子页
  useEffect(() => {
    setDetailId(null);
    setInstallId(null);
    setUpgradeId(null);
    setSharing(false);
    setShareTarget(null);
    setAuthorOpen(false);
  }, [page]);

  useEffect(() => {
    if (upgradeId) onSub({ title: t("升级"), back: () => setUpgradeId(null) });
    else if (installId) onSub({ title: t("安装"), back: () => setInstallId(null) });
    else if (detailId) onSub({ title: t("包详情"), back: () => setDetailId(null) });
    else if (authorOpen) onSub({ title: t("我发布的"), back: () => setAuthorOpen(false) });
    else if (sharing) onSub({ title: t("分享到社区"), back: () => setSharing(false) });
    else onSub(null);
  }, [upgradeId, installId, detailId, sharing, authorOpen, onSub]);

  // 已安装标记：服务端账本（先做一次 localStorage 迁移）
  const [installs, setInstalls] = useState(() => cachedCommunityInstalls());
  useEffect(() => {
    let live = true;
    void refreshCommunityInstalls().then((list) => { if (live) setInstalls(list); }).catch(() => {});
    return () => { live = false; };
  }, [installTick]);
  const installed = useMemo(() => {
    const map = new Map<string, string>();
    for (const record of installs) if (!map.has(record.communityId)) map.set(record.communityId, record.installedVersion);
    return map;
  }, [installs]);

  if (sharing) {
    return <CommunityShare target={shareTarget} onClose={() => { setSharing(false); setShareTarget(null); }} onAuthor={() => { setSharing(false); setShareTarget(null); setAuthorOpen(true); }} />;
  }
  if (authorOpen) {
    return (
      <CommunityAuthor
        onBack={() => setAuthorOpen(false)}
        onOpenDetail={(id) => { setAuthorOpen(false); setDetailId(id); }}
        onShare={(target) => { setAuthorOpen(false); setShareTarget(target); setSharing(true); }}
        onOpenInstalled={() => { setAuthorOpen(false); onNavigate("communityInstalled"); }}
      />
    );
  }
  if (upgradeId) {
    return (
      <CommunityUpgrade
        id={upgradeId}
        onBack={() => setUpgradeId(null)}
        onOpenInstalled={() => { setUpgradeId(null); setDetailId(null); setInstallTick((n) => n + 1); onNavigate("communityInstalled"); }}
      />
    );
  }
  if (installId) {
    return (
      <CommunityInstall
        id={installId}
        sourceName={sourceName}
        onBack={() => setInstallId(null)}
        onInstalled={() => { setInstallId(null); setDetailId(null); setInstallTick((n) => n + 1); onNavigate("communityInstalled"); }}
      />
    );
  }
  if (detailId) {
    return (
      <CommunityDetail
        id={detailId}
        installedVersion={installed.get(detailId) ?? null}
        onBack={() => setDetailId(null)}
        onInstall={(id) => setInstallId(id)}
        onUpgrade={(id) => setUpgradeId(id)}
        onInstalledList={() => { setDetailId(null); onNavigate("communityInstalled"); }}
      />
    );
  }
  if (page === "communityInstalled") {
    return (
      <CommunityInstalled
        onOpenDetail={(id) => setDetailId(id)}
        onUpgrade={(id) => setUpgradeId(id)}
        onDiscover={() => onNavigate("community")}
        onChanged={() => setInstallTick((n) => n + 1)}
      />
    );
  }
  return (
    <Discover
      installed={installed}
      onOpen={(id) => setDetailId(id)}
      onShare={() => { setShareTarget(null); setSharing(true); }}
      onAuthor={() => setAuthorOpen(true)}
      onInstalled={() => onNavigate("communityInstalled")}
      onSnapshot={(name) => setSourceName((current) => (current === name ? current : name))}
    />
  );
}

function Discover({ installed, onOpen, onShare, onAuthor, onInstalled, onSnapshot }: {
  installed: Map<string, string>;
  onOpen: (id: string) => void;
  onShare: () => void;
  onAuthor: () => void;
  onInstalled: () => void;
  /** 索引叫什么名字：「我安装的」里显示「来自 …」。 */
  onSnapshot: (name: string) => void;
}) {
  const [items, setItems] = useState<CommunityListResult["items"]>(lastDiscover?.items ?? []);
  const [data, setData] = useState<CommunityListResult | null>(lastDiscover?.data ?? null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [query, setQuery] = useState(lastDiscover?.query ?? "");
  const [words, setWords] = useState(lastDiscover?.words ?? "");
  const [kind, setKind] = useState<KindFilter>(lastDiscover?.kind ?? "all");
  const [category, setCategory] = useState(lastDiscover?.category ?? "all");
  const [sort, setSort] = useState<CommunitySort>(lastDiscover?.sort ?? "updated");
  const [page, setPage] = useState(1);
  const [tick, setTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setWords(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  // 换了筛选条件就回到第一页；旧列表先留着，新数据到了再换 —— 不然每点一下筛选都先闪一遍骨架
  useEffect(() => {
    setPage(1);
  }, [kind, category, sort, words]);

  useEffect(() => {
    let live = true;
    setLoading(true);
    void (async () => {
      try {
        const result = await community.list({
          ...(kind === "all" ? {} : { kind }),
          ...(category === "all" ? {} : { category }),
          ...(words ? { q: words } : {}),
          sort,
          page,
          pageSize: 24,
          // 下架的条目也拉回来：列表里灰显「已下架」，而不是直接消失
          includeWithdrawn: true,
        });
        if (!live) return;
        setData(result);
        if (result.snapshot?.name) onSnapshot(result.snapshot.name);
        setItems((prev) => (page === 1 ? result.items : [...prev, ...result.items]));
        setError(null);
        // 第一页的结果存一份：面板被卸载（进详情、导入助手或群、手机「我安装的」）再回来时直接铺出来
        if (page === 1) lastDiscover = { query: words, words, kind, category, sort, items: result.items, data: result };
      } catch (failure) {
        if (live) setError(failure);
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => { live = false; };
  }, [kind, category, sort, words, page, tick]);

  const refresh = async () => {
    setRefreshing(true);
    try {
      await community.refresh();
      setTick((n) => n + 1);
    } catch (failure) {
      setError(failure);
    } finally {
      setRefreshing(false);
    }
  };

  const onErrorAction = (action: CommunityErrorAction) => {
    if (action === "refresh-index") void refresh();
    else setTick((n) => n + 1);
  };

  const filtered = Boolean(words) || kind !== "all" || category !== "all";
  const empty = !loading && !error && items.length === 0;
  const categories = data?.facets.categories ?? [];
  const kinds = data?.facets.kinds;
  // 空社区里不显示 0/0/0，省得看着像坏了
  const showCounts = Boolean(kinds && kinds.assistant + kinds.group > 0);
  const snapshot = data?.snapshot;

  return (
    <div className="community-page">
      <div className="community-head">
        <label className="knowledge-search community-search">
          <Icon name="search" size={16} />
          <input value={query} placeholder={t("搜索助手、群、作者")} onChange={(event) => setQuery(event.target.value)} aria-label={t("搜索助手、群、作者")} />
          {query ? <button type="button" className="community-search-clear" aria-label={t("清空搜索")} onClick={() => setQuery("")}><Icon name="close" size={13} /></button> : null}
        </label>
        <div className="community-head-actions">
          <Select
            className="community-sort"
            aria-label={t("排序")}
            value={sort}
            onChange={(value) => setSort(value as CommunitySort)}
            options={[
              { value: "published", label: t("最新发布") },
              { value: "updated", label: t("最近更新") },
              { value: "popular", label: t("最多安装") },
            ]}
          />
          <button type="button" className="hob-icon-btn" title={t("刷新社区索引")} aria-label={t("刷新社区索引")} disabled={refreshing} onClick={() => void refresh()}>
            <Icon name={refreshing ? "spin" : "retry"} size={18} className={refreshing ? "spin" : undefined} />
          </button>
          <button type="button" className="hob-btn community-author-btn" onClick={onAuthor}>
            <Icon name="edit" size={14} />{t("我的发布")}
          </button>
          <button type="button" className="hob-btn hob-btn-primary community-share-btn" onClick={onShare}>
            <Icon name="plus" size={15} />{t("投稿")}
          </button>
        </div>
      </div>

      <div className="home-filters community-kind-filter" role="group" aria-label={t("类型")}>
        <button className={`home-filter${kind === "all" ? " on" : ""}`} aria-pressed={kind === "all"} onClick={() => setKind("all")}>{t("全部")}{showCounts && kinds ? <span className="community-filter-n">{kinds.assistant + kinds.group}</span> : null}</button>
        <button className={`home-filter${kind === "assistant" ? " on" : ""}`} aria-pressed={kind === "assistant"} onClick={() => setKind("assistant")}>{t("助手")}{showCounts && kinds ? <span className="community-filter-n">{kinds.assistant}</span> : null}</button>
        <button className={`home-filter${kind === "group" ? " on" : ""}`} aria-pressed={kind === "group"} onClick={() => setKind("group")}>{t("群")}{showCounts && kinds ? <span className="community-filter-n">{kinds.group}</span> : null}</button>
      </div>

      {categories.length ? (
        <div className="home-filters community-cat-filter" role="group" aria-label={t("分类")}>
          <button className={`home-filter${category === "all" ? " on" : ""}`} aria-pressed={category === "all"} onClick={() => setCategory("all")}>{t("全部分类")}</button>
          {categories.map((item) => (
            <button key={item.id} className={`home-filter${category === item.id ? " on" : ""}`} aria-pressed={category === item.id} onClick={() => setCategory(item.id)}>
              {item.label}<span className="community-filter-n">{item.count}</span>
            </button>
          ))}
        </div>
      ) : null}

      {snapshot?.stale ? (
        <div className="badline" role="alert">
          {t("这次没拉到社区索引，先显示 {time} 的缓存。", { time: communityWhen(snapshot.fetchedAt) })}
          {snapshot.error ? ` ${snapshot.error}` : ""}
        </div>
      ) : null}
      <CommunityErrorBlock error={error} onAction={onErrorAction} />

      {loading && !items.length ? (
        <div className="community-grid" aria-busy="true">
          {[0, 1, 2].map((index) => (
            <div className="community-card community-card-skeleton" key={index}>
              <div className="community-card-top">
                <span className="community-skel-avatar" />
                <div className="community-skel-lines">
                  <span className="hobpack-skel-line w60" />
                  <span className="hobpack-skel-line w40" />
                </div>
              </div>
              <span className="hobpack-skel-line w90" />
              <span className="hobpack-skel-line w75" />
            </div>
          ))}
        </div>
      ) : null}

      {empty && !filtered ? (
        <div className="community-empty large">
          <div className="community-empty-icon"><Icon name="layers" size={26} /></div>
          <div className="community-empty-title">{t("社区还是空的")}</div>
          <div className="community-empty-desc">
            {t("有人把助手或群分享出来之后，就会出现在这里。你可以当第一个：选中一个助手，打包、预检、填几项信息就发出去了。")}
          </div>
          <div className="community-empty-actions">
            <button type="button" className="hob-btn hob-btn-primary" onClick={onShare}>{t("投稿第一个")}</button>
            <button type="button" className="hob-btn" onClick={onInstalled}>{t("我安装的")}</button>
          </div>
          <div className="community-empty-hint">{t("投稿需要一个有仓库写权限的 GitHub 令牌，第一次会引导你填。")}</div>
          {snapshot ? <div className="community-empty-foot">{t("索引 {name} · {time}同步", { name: snapshot.name, time: communityWhen(snapshot.fetchedAt) })}</div> : null}
        </div>
      ) : null}

      {empty && filtered ? (
        <div className="community-empty">
          <div className="community-empty-title">{words ? t("没有找到「{query}」相关的助手或群。", { query: words }) : t("这个分类还没有内容。")}</div>
          <div className="community-empty-actions">
            <button type="button" className="hob-btn" onClick={() => { setQuery(""); setKind("all"); setCategory("all"); }}>{t("清除筛选")}</button>
          </div>
        </div>
      ) : null}

      {items.length ? (
        <div className="community-grid">
          {items.map((item) => {
            const mine = installed.get(item.id);
            const newer = mine ? communityNewer(item.version, mine) : false;
            const tags = communityTagSplit(item.tags);
            const installs = communityInstalls(item.installs);
            const withdrawn = item.status !== "published";
            return (
              <div
                className={`community-card${withdrawn ? " withdrawn" : ""}`}
                key={item.id}
                role="button"
                tabIndex={0}
                onClick={() => onOpen(item.id)}
                onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onOpen(item.id); } }}
              >
                <div className="community-card-top">
                  <HobpackIcon kind={item.kind} size={40} />
                  <div className="community-card-title">
                    <div className="community-card-name">{item.name}</div>
                    <div className="community-card-meta">{item.author.name} · v{item.version}</div>
                  </div>
                  <span className="hobpack-kind community-card-kind">{communityKindLabel(item.kind)}</span>
                  {withdrawn ? <span className="community-withdrawn-badge">{communityStatusLabel(item.status)}</span> : null}
                </div>
                <div className="community-card-desc">{item.summary || "\u00a0"}</div>
                <div className="community-card-foot">
                  <span className="community-card-tags">
                    {tags.shown.map((tag) => <span className="community-tag" key={tag}>{tag}</span>)}
                    {tags.rest ? <span className="community-tag more">+{tags.rest}</span> : null}
                  </span>
                  <span className="community-card-stats">
                    {mine ? <span className={`community-mine${newer ? " newer" : ""}`}>{newer ? t("有更新") : t("已安装")}</span> : null}
                    {installs ? <span className="community-stat"><Icon name="dl" size={12} />{installs}</span> : null}
                    <span className="community-stat">{communityWhen(item.updatedAt || item.publishedAt)}</span>
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {data?.hasMore ? (
        <div className="community-more-row">
          <button type="button" className="hob-btn" disabled={loading} onClick={() => setPage((n) => n + 1)}>
            {loading ? <Icon name="spin" size={14} className="spin" /> : null}
            {t("加载更多")}
          </button>
        </div>
      ) : null}

      {items.length && !data?.hasMore ? <div className="plugin-note community-tail">{t("到底了，共 {n} 个包。", { n: data?.total ?? items.length })}</div> : null}
    </div>
  );
}
