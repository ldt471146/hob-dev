// 左栏：搜索和回首页 + 置顶助手和群 + 首页各组（待确认 / 进行中 / 对话 / 最近任务 / 定时任务）+ 底部潜伏胶囊。
// 置顶跟着整栏一起滚，底部胶囊半潜伏在底边，鼠标划到底边时纯 GPU 合成平滑滑升，定宽不漂移。
import { memo, useMemo, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import { conversations, pinList } from "../home.ts";
import { Icon } from "../icons.tsx";
import { rowId, useRows } from "../motion.ts";
import { goHome, openAssistants, openKnowledge, openPlugins, openSettings, openStars, shallow, toggleSideCollapsed, useAppSelect, type State } from "../store.ts";
import { cmdkShortcut, triggerCommandPalette } from "./CommandPalette.tsx";
import { HomeSections, pinLayout, Pin } from "./HomeSections.tsx";
import { GroupPin } from "./Groups.tsx";
import { PlusButton } from "./GroupCreate.tsx";
import { usePinDrag } from "./PinDrag.ts";
import { UpdateDot, useUpdateVersion } from "./SettingsParts.tsx";

type DockId = "stars" | "plugins" | "knowledge" | "settings";

const DOCK_INDEX: Record<DockId, number> = {
  stars: 0,
  plugins: 1,
  knowledge: 2,
  settings: 3,
};

const pickFooter = (s: State) => ({
  update: s.update,
  updateMuted: s.updateMuted,
  pluginUpdates: s.pluginUpdates,
});

function DockIcon({ id }: { id: DockId }) {
  if (id === "stars") {
    return (
      <svg className="i dock-svg dock-svg-stars" width={16.5} height={16.5} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path className="star-shape" d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z" />
      </svg>
    );
  }
  if (id === "plugins") {
    return (
      <svg className="i dock-svg dock-svg-plugins" width={16.5} height={16.5} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <g className="plug-head">
          <path d="M8 3v5M16 3v5M5 8h14v3a7 7 0 0 1-14 0z" />
        </g>
        <path className="plug-cord" d="M12 18v3" />
      </svg>
    );
  }
  if (id === "knowledge") {
    return (
      <svg className="i dock-svg dock-svg-knowledge" width={16.5} height={16.5} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect className="arch-lid" x="3" y="4" width="18" height="4" rx="1" />
        <rect x="4" y="8" width="16" height="12" rx="2" />
        <path className="arch-handle" d="M10 12.5h4" />
      </svg>
    );
  }
  return (
    <svg className="i dock-svg dock-svg-settings" width={16.5} height={16.5} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 6h16M4 12h16M4 18h16" />
      <circle className="knob-1" cx="15" cy="6" r="2.2" />
      <circle className="knob-2" cx="9" cy="12" r="2.2" />
      <circle className="knob-3" cx="16" cy="18" r="2.2" />
    </svg>
  );
}

export const SidebarFooter = memo(function SidebarFooter() {
  const s = useAppSelect(pickFooter, shallow);
  const updateVersion = useUpdateVersion(s.update, s.updateMuted);
  const pluginUpdateCount = (s.pluginUpdates ?? []).length;
  const hasAnyUpdate = Boolean(updateVersion) || pluginUpdateCount > 0;
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState<{ id: DockId | null; idx: number; sliding: boolean }>({
    id: null,
    idx: 0,
    sliding: false,
  });
  const footRef = useRef<HTMLDivElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const lastTipRef = useRef("");
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    const foot = footRef.current;
    const side = foot?.closest(".side") as HTMLElement | null;
    if (!side) return;

    let closeTimer = 0;
    let sideBottom = side.getBoundingClientRect().bottom;
    const measure = () => {
      sideBottom = side.getBoundingClientRect().bottom;
    };
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(side);

    const clearClose = () => {
      if (closeTimer) {
        window.clearTimeout(closeTimer);
        closeTimer = 0;
      }
    };

    const scheduleClose = () => {
      if (closeTimer) return;
      closeTimer = window.setTimeout(() => {
        closeTimer = 0;
        setHover((h) => (h.id === null ? h : { ...h, id: null, sliding: false }));
        setOpen(false);
      }, 150);
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const dist = sideBottom - e.clientY;
      const insideDock = Boolean(dockRef.current?.contains(e.target as Node | null));

      if (insideDock || dist <= 32) {
        clearClose();
        if (!openRef.current) setOpen(true);
      } else if (openRef.current) {
        if (dist <= 78) clearClose();
        else scheduleClose();
      }
    };

    const onLeave = () => {
      clearClose();
      if (openRef.current) scheduleClose();
    };

    side.addEventListener("pointerenter", measure, { passive: true });
    side.addEventListener("pointermove", onMove, { passive: true });
    side.addEventListener("pointerleave", onLeave);
    window.addEventListener("resize", measure, { passive: true });
    return () => {
      clearClose();
      ro?.disconnect();
      side.removeEventListener("pointerenter", measure);
      side.removeEventListener("pointermove", onMove);
      side.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("resize", measure);
    };
  }, []);

  const items: Array<{
    id: DockId;
    label: string;
    tip: string;
    wideTip: boolean;
    onClick: () => void;
    dot: ReactNode;
  }> = [
    {
      id: "stars",
      label: t("收藏"),
      tip: t("收藏"),
      wideTip: false,
      onClick: openStars,
      dot: null,
    },
    {
      id: "plugins",
      label: t("插件"),
      tip: pluginUpdateCount > 0 ? `${t("插件")} · ${t("{n} 个插件有新版本", { n: pluginUpdateCount })}` : t("插件"),
      wideTip: pluginUpdateCount > 0,
      onClick: () => openPlugins(),
      dot: pluginUpdateCount > 0 ? <UpdateDot label={t("{n} 个插件有新版本", { n: pluginUpdateCount })} /> : null,
    },
    {
      id: "knowledge",
      label: t("知识库"),
      tip: t("知识库"),
      wideTip: false,
      onClick: openKnowledge,
      dot: null,
    },
    {
      id: "settings",
      label: t("设置"),
      tip: updateVersion ? `${t("设置")} · ${t("有新版本 {version}", { version: updateVersion })}` : t("设置"),
      wideTip: Boolean(updateVersion),
      onClick: openSettings,
      dot: updateVersion ? <UpdateDot version={updateVersion} /> : null,
    },
  ];

  const activeItem = open && hover.id ? items[DOCK_INDEX[hover.id]] : null;
  const activeTip = activeItem?.tip ?? "";
  const tipText = activeTip || lastTipRef.current;

  useEffect(() => {
    if (activeTip) lastTipRef.current = activeTip;
  }, [activeTip]);

  const enterItem = (id: DockId) => {
    if (!openRef.current) setOpen(true);
    const nextIdx = DOCK_INDEX[id];
    setHover((prev) => {
      if (prev.id === id) return prev;
      return { id, idx: nextIdx, sliding: prev.id !== null };
    });
  };

  // 长更新文案自动居中于底座，短文案精准对准当前图标中心（4 + idx * 40 + 19 = 23 + idx * 40）
  const tipX = activeItem?.wideTip ? 83 : 23 + hover.idx * 40;
  const dockStyle = {
    "--dock-idx": hover.idx,
    "--tip-x": `${tipX}px`,
  } as CSSProperties;

  return (
    <div
      ref={footRef}
      className={`side-foot${open ? " open" : ""}`}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setHover((h) => ({ ...h, id: null, sliding: false }));
          setOpen(false);
        }
      }}
    >
      <div
        ref={dockRef}
        style={dockStyle}
        className={`side-foot-dock${hasAnyUpdate ? " has-update" : ""}${activeItem ? " has-hover" : ""}${hover.sliding ? " sliding" : ""}`}
        onPointerLeave={() => setHover((h) => (h.id === null ? h : { ...h, id: null, sliding: false }))}
      >
        <span className="side-foot-tip" aria-hidden="true">
          {tipText}
        </span>
        <span className="side-foot-pill" aria-hidden="true" />
        {items.map((item) => {
          const isOn = Boolean(activeItem && activeItem.id === item.id);
          return (
            <button
              key={item.id}
              type="button"
              className={`frow frow-${item.id}${isOn ? " active" : ""}`}
              aria-label={item.label}
              onPointerEnter={(e) => {
                if (e.pointerType === "touch") return;
                enterItem(item.id);
              }}
              onPointerMove={(e) => {
                if (e.pointerType === "touch") return;
                if (hover.id !== item.id) enterItem(item.id);
              }}
              onFocus={() => enterItem(item.id)}
              onClick={() => {
                setHover((h) => ({ ...h, id: null, sliding: false }));
                setOpen(false);
                item.onClick();
              }}
            >
              <span className="frow-ic">
                <DockIcon id={item.id} />
                {item.dot}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
});

const pickSidebar = (s: State) => ({
  assistants: s.assistants, groups: s.groups, groupPrefs: s.groupPrefs, approvals: s.approvals,
  assistantTopics: s.assistantTopics, sel: s.sel, gsel: s.gsel, locale: s.locale, page: s.page,
});

export const Sidebar = memo(function Sidebar() {
  const s = useAppSelect(pickSidebar, shallow);
  const pins = useMemo(() => pinList(conversations(s.assistants, s.groups, s.groupPrefs, s.approvals, s.assistantTopics), ""),
    [s.assistants, s.groups, s.groupPrefs, s.approvals, s.assistantTopics]);
  const drag = usePinDrag(pins);
  const pinRows = useRows(drag.order, rowId);
  const layout = pinLayout(pins.length);

  return (
    <aside className="side">
      <div className="side-top">
        <button
          type="button"
          className="search"
          title={t("搜索对话和消息")}
          aria-label={t("搜索对话和消息")}
          onClick={triggerCommandPalette}
        >
          <Icon name="search" size={15} />
          <span className="search-text">{t("搜索")}</span>
          <kbd className="search-kbd">{cmdkShortcut()}</kbd>
        </button>
        {s.sel || s.gsel ? <button className="hob-icon-btn" title={t("收起左栏")} aria-label={t("收起左栏")} onClick={toggleSideCollapsed}><Icon name="panel" size={18} style={{ transform: "scaleX(-1)" }} /></button> : null}
        <button className={`hob-icon-btn side-home${!s.sel && !s.gsel && s.page !== "assistants" ? " on" : ""}`} title={t("首页")} onClick={goHome}>
          <Icon name="home" size={18} />
        </button>
        <button
          className={`hob-icon-btn side-all-btn${s.page === "assistants" ? " on" : ""}`}
          title={t("助手总览")}
          aria-label={t("助手总览")}
          onClick={openAssistants}
        >
          <Icon name="table" size={18} />
        </button>
        <PlusButton />
      </div>
      <div className="side-scroll">
        <div className={`pins${layout.cls}${drag.locked ? " locked" : ""}`} ref={drag.grid}>
          {pinRows.map((row) => (
            <div
              className={["srow", row.state === "still" ? "" : row.state, drag.className(row.item.id)].filter(Boolean).join(" ")}
              key={row.key}
              data-pin={row.key}
            >
              <div className="srowclip">
                {row.item.kind === "assistant" ? (
                  <Pin a={row.item.a} sel={row.item.id === s.sel} size={layout.size} drag={drag.target(row.item.id)} />
                ) : (
                  <GroupPin g={row.item.g} sel={row.item.id === s.gsel} size={layout.size} drag={drag.target(row.item.id)} />
                )}
                {drag.unpin && drag.lifted === row.item.id ? <span className="pin-unpin-tag">{t("松手取消置顶")}</span> : null}
              </div>
            </div>
          ))}
        </div>
        <button type="button" className="side-all" onClick={openAssistants}>
          <Icon name="table" size={15} />
          <span>{t("全部助手")}</span>
          <span className="cnt">{s.assistants.filter((a) => !a.hidden).length}</span>
        </button>
        <HomeSections size={42} markSel />
      </div>
      <SidebarFooter />
    </aside>
  );
});
