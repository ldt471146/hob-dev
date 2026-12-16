import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t } from "../../shared/i18n.ts";
import { desktopBridge, desktopPrefsBridge, desktopTrayBridge } from "./desktop-bridge.ts";
import { useDesktopPrefs, useManualDesktopOnboarding, watchDesktopState } from "./desktop-state.ts";
import { AssistantMenu } from "./components/AssistantMenu.tsx";

import { CommandPaletteHost } from "./components/CommandPaletteHost.tsx";
import { DropFiles } from "./components/DropFiles.tsx";

import { LazyPageBoundary } from "./components/LazyPageBoundary.tsx";
import { Login } from "./components/Login.tsx";
import { MobileList, Sheet } from "./components/Mobile.tsx";
import { PushPrompt } from "./components/PushPrompt.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { Home } from "./components/Home.tsx";
import { assistantSidebarFor, groupSidebarFor } from "./topics.ts";
import { useLeave } from "./motion.ts";
import { gonePages, layerList, pageKey, panelAssistant, panelDesk, type GonePage } from "./panel-stack.ts";
import { backPanel, answer, clearNotice, closeLoginDesktop, closePanelPages, collapsePanel, getState, goHome, leaveChat, leaveTopicList, loadDesktopWidth, loadPanelWidth, loadSideWidth, openAssistant, openAssistantMain, openDesktopTarget, openGroup, openSettings, reconnectOnResume, saveDesktopWidth, savePanelWidth, saveSideWidth, setAssistantCreateOpen, setSection, shallow, start, tick, togglePanel, toggleSideCollapsed, useAppSelect, type PanelPage, type State } from "./store.ts";
import { conversations, pinList } from "./home.ts";
import { isEditableElement, resolveDesktopShortcut } from "./shortcuts.ts";
import { clampSideWidth, SIDE_WIDTH_DEFAULT, SIDE_WIDTH_MAX, SIDE_WIDTH_MIN, sideWidthForKey } from "./sidebar-resize.ts";
import { isNarrow, updateStatusColor } from "./theme.ts";
import { pageTitle, pickTitle } from "./title.ts";
import { useDesktopScreens } from "./desktop-screens.ts";
import { Avatar } from "./sprites.tsx";

// Home and sidebar remain synchronous for the first screen; large or conditional pages load on demand.
// Vitest resolves these imports before evaluating App so its static markup tests retain their synchronous fixtures.
const eagerChat = import.meta.env.MODE === "test" ? await import("./components/Chat.tsx") : null;
const eagerKnowledge = import.meta.env.MODE === "test" ? await import("./components/Knowledge.tsx") : null;
const eagerJob = import.meta.env.MODE === "test" ? await import("./components/JobDetail.tsx") : null;
const eagerFile = import.meta.env.MODE === "test" ? await import("./components/FilePreview.tsx") : null;
const eagerTopics = import.meta.env.MODE === "test" ? await import("./components/Topics.tsx") : null;
const eagerAssistantCreate = import.meta.env.MODE === "test" ? await import("./components/AssistantCreate.tsx") : null;
const eagerHobpack = import.meta.env.MODE === "test" ? await import("./components/HobpackExport.tsx") : null;
const eagerShareInbox = import.meta.env.MODE === "test" ? await import("./components/ShareInboxDialog.tsx") : null;
const eagerPanel = import.meta.env.MODE === "test" ? await import("./components/Panel.tsx") : null;
const Chat = eagerChat ? eagerChat.Chat : lazy(() => import("./components/Chat.tsx").then((module) => ({ default: module.Chat })));
const ChatPage = eagerChat ? eagerChat.ChatPage : lazy(() => import("./components/Chat.tsx").then((module) => ({ default: module.ChatPage })));
const Knowledge = eagerKnowledge ? eagerKnowledge.Knowledge : lazy(() => import("./components/Knowledge.tsx").then((module) => ({ default: module.Knowledge })));
const JobOverlay = eagerJob ? eagerJob.JobOverlay : lazy(() => import("./components/JobDetail.tsx").then((module) => ({ default: module.JobOverlay })));
const FilePreviewOverlay = eagerFile ? eagerFile.FilePreviewOverlay : lazy(() => import("./components/FilePreview.tsx").then((module) => ({ default: module.FilePreviewOverlay })));
const AssistantSidebar = eagerTopics ? eagerTopics.AssistantSidebar : lazy(() => import("./components/Topics.tsx").then((module) => ({ default: module.AssistantSidebar })));
const GroupSidebar = eagerTopics ? eagerTopics.GroupSidebar : lazy(() => import("./components/Topics.tsx").then((module) => ({ default: module.GroupSidebar })));
const MobileAssistantTopics = eagerTopics ? eagerTopics.MobileAssistantTopics : lazy(() => import("./components/Topics.tsx").then((module) => ({ default: module.MobileAssistantTopics })));
const MobileTopics = eagerTopics ? eagerTopics.MobileTopics : lazy(() => import("./components/Topics.tsx").then((module) => ({ default: module.MobileTopics })));
const NewAssistantDialog = eagerAssistantCreate ? eagerAssistantCreate.NewAssistantDialog : lazy(() => import("./components/AssistantCreate.tsx").then((module) => ({ default: module.NewAssistantDialog })));
const LazyPackExportDialog = eagerHobpack ? eagerHobpack.HobpackExportDialog : lazy(() => import("./components/HobpackExport.tsx").then((module) => ({ default: module.HobpackExportDialog })));
const LazyShareInboxDialog = eagerShareInbox ? eagerShareInbox.ShareInboxDialog : lazy(() => import("./components/ShareInboxDialog.tsx").then((module) => ({ default: module.ShareInboxDialog })));
const Panel = eagerPanel ? eagerPanel.Panel : lazy(() => import("./components/Panel.tsx").then((module) => ({ default: module.Panel })));
const ImageViewerHost = lazy(() => import("./components/ImageViewerHost.tsx").then((module) => ({ default: module.ImageViewerHost })));

const LoginDesktop = lazy(() => import("./components/DesktopView.tsx").then((module) => ({ default: module.DesktopView })));
const Plugins = lazy(() => import("./components/Plugins.tsx").then((module) => ({ default: module.Plugins })));
const SettingsPage = lazy(() => import("./components/Settings.tsx").then((module) => ({ default: module.SettingsPage })));
const Stars = lazy(() => import("./components/Stars.tsx").then((module) => ({ default: module.Stars })));
const DesktopOnboarding = lazy(() => import("./components/DesktopOnboarding.tsx").then((module) => ({ default: module.DesktopOnboarding })));
const AssistantOverview = lazy(() => import("./components/AssistantOverview.tsx").then((module) => ({ default: module.AssistantOverview })));
const AssistantDrawer = lazy(() => import("./components/AssistantDrawer.tsx").then((module) => ({ default: module.AssistantDrawer })));

/** 背景层：挂在 body 下、z-index 为负，铺在所有页面外壳下面。没开背景时不渲染。 */
function BackgroundLayer() {
  const on = useAppSelect((s: State) => s.appearance?.background?.kind !== "none" && Boolean(s.appearance), (a, b) => a === b);
  return on ? createPortal(<div className="hob-bg" aria-hidden="true" />, document.body) : null;
}

/** 右栏的页一层层盖上去：新页从右边滑进来，下面的页不动也不隐藏；退掉的页滑出去以后再卸。换了助手直接换，不滑。 */
function useLayers(stack: PanelPage[], owner: string | null) {
  const [shown, setShown] = useState({ stack, owner });
  const [gone, setGone] = useState<GonePage[]>([]);
  if (shown.stack !== stack || shown.owner !== owner) {
    const keys = new Set(stack.map(pageKey));
    setGone(shown.owner !== owner ? [] : [...gone.filter((g) => !keys.has(pageKey(g.page))), ...gonePages(shown.stack, stack)]);
    setShown({ stack, owner });
  }
  useEffect(() => {
    if (!gone.length) return;
    const timer = setTimeout(() => setGone([]), 240);
    return () => clearTimeout(timer);
  }, [gone]);
  return layerList(stack, gone);
}

function startHorizontalResize(
  event: React.PointerEvent<HTMLDivElement>,
  el: HTMLElement | null,
  cssTarget: HTMLElement | null,
  prop: string,
  calc: (startWidth: number, deltaX: number) => number,
  onDone: (finalWidth: number) => void,
) {
  if (!el || !cssTarget || event.button !== 0 || !event.isPrimary) return;
  event.preventDefault();
  const handle = event.currentTarget;
  handle.setPointerCapture(event.pointerId);
  const startX = event.clientX;
  const startWidth = el.getBoundingClientRect().width;
  el.classList.add("resizing");
  const move = (e: PointerEvent) => {
    cssTarget.style.setProperty(prop, `${calc(startWidth, e.clientX - startX)}px`);
  };
  const up = () => {
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", up);
    handle.removeEventListener("pointercancel", up);
    handle.removeEventListener("lostpointercapture", up);
    onDone(el.getBoundingClientRect().width);
    el.classList.remove("resizing");
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", up);
  handle.addEventListener("pointercancel", up);
  handle.addEventListener("lostpointercapture", up);
}

function PanelResize({ property, label, onSave, side }: {
  property: string; label: string; onSave: (width: number | null) => void; side: React.RefObject<HTMLDivElement | null>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const handle = ref.current!;
    const panel = handle.parentElement!;
    // 向读屏器报告 CSS 实际应用的范围，包括窗口缩放和左栏宽度变化。
    const sync = () => {
      const style = getComputedStyle(panel);
      handle.setAttribute("aria-valuemin", String(parseFloat(style.minWidth)));
      handle.setAttribute("aria-valuemax", String(Math.round(parseFloat(style.maxWidth))));
      handle.setAttribute("aria-valuenow", String(panel.offsetWidth));
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(panel);
    if (side.current) observer.observe(side.current);
    window.addEventListener("resize", sync);
    return () => { observer.disconnect(); window.removeEventListener("resize", sync); };
  }, [property, side]);

  function commit(panel: HTMLElement, width: number | null) {
    if (width === null) panel.style.removeProperty(property);
    else panel.style.setProperty(property, `${width}px`);
    onSave(width);
  }
  return <div ref={ref} className="panel-resize" role="separator" tabIndex={0} aria-orientation="vertical" aria-label={label} aria-controls="right-panel"
    onPointerDown={event => {
      const panel = event.currentTarget.parentElement!;
      startHorizontalResize(event, panel, panel, property, (start, dx) => Math.max(0, start - dx),
        width => commit(panel, Math.round(width)));
    }}
    onKeyDown={event => {
      const panel = event.currentTarget.parentElement!;
      if (event.key === "Home" || event.key === "Enter") commit(panel, null);
      else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        const { minWidth, maxWidth } = getComputedStyle(panel);
        const next = panel.offsetWidth + (event.key === "ArrowLeft" ? 16 : -16);
        commit(panel, Math.round(Math.max(parseFloat(minWidth), Math.min(next, parseFloat(maxWidth)))));
      } else return;
      event.preventDefault();
    }}
    onDoubleClick={event => commit(event.currentTarget.parentElement!, null)}
  />;
}

/** 页面已经写了「无法连接 Hob」，原始错误里重复的前缀去掉。 */
function rawError(text: string): string {
  return text.replace(/^无法连接 Hob：/, "");
}

export function watchVisibleTicks() {
  let timer = document.visibilityState === "visible" ? window.setInterval(tick, 30_000) : undefined;
  const onVisibility = () => {
    if (document.visibilityState !== "visible") {
      window.clearInterval(timer);
      timer = undefined;
    } else if (timer === undefined) {
      tick();
      timer = window.setInterval(tick, 30_000);
    }
  };
  document.addEventListener("visibilitychange", onVisibility);
  return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", onVisibility); };
}

const pickShell = (s: State) => ({
  phase: s.phase, page: s.page, mobile: s.mobile, sheet: s.sheet, panelStack: s.panelStack,
  sel: s.sel, gsel: s.gsel, tsel: s.tsel, sideHome: s.sideHome, sideCollapsed: s.sideCollapsed,
  collapsed: s.collapsed, nowWide: s.nowWide, viewer: s.viewer, desktopLogin: s.desktopLogin,
  assistants: s.assistants, assistantTopics: s.assistantTopics, groups: s.groups,
  groupPrefs: s.groupPrefs, approvals: s.approvals, jobs: s.jobs, sharedInbox: s.sharedInbox,
  assistantCreateOpen: s.assistantCreateOpen, assistantEdit: s.assistantEdit, packExport: s.packExport, locale: s.locale, theme: s.theme,
  error: s.error, notice: s.notice, offline: s.offline,
});

export function App() {
  const s = useAppSelect(pickShell, shallow);
  const desktop = useDesktopScreens();
  const desktopPrefs = useDesktopPrefs();
  const manualOnboarding = useManualDesktopOnboarding();
  const [narrow, setNarrow] = useState(isNarrow);
  const chat = useLeave(s.mobile === "chat" && Boolean(s.sel ?? s.gsel), 240);
  const settings = useLeave(s.page === "settings", 180);
  const knowledge = useLeave(s.page === "knowledge", 180);
  const plugins = useLeave(s.page === "plugins", 180);
  const stars = useLeave(s.page === "stars", 180);
  const sheet = useLeave(s.sheet, 180);
  // 抽屉自己用 useLeave 播关闭滑出动画：父层多留一会儿再卸载，别在关闭当帧就把它摘掉
  const assistantDrawer = useLeave(Boolean(s.assistantEdit), 260);
  // 左栏的群/多话题助手二级页（桌面）和手机的话题列表：退场时还要画着刚才那个群或助手，id 先记下来
  const sideGroup = groupSidebarFor(s.gsel, s.sideHome, s.groups);
  const sideAssistant = sideGroup ? undefined : assistantSidebarFor(s.sel, s.sideHome, s.assistants);
  const hasSecondarySide = Boolean(sideGroup || sideAssistant);
  const groupSide = useLeave(hasSecondarySide, 180);
  const sideTarget = useRef<{ kind: "group" | "assistant"; id: string } | undefined>(undefined);
  if (sideGroup) sideTarget.current = { kind: "group", id: sideGroup.id };
  else if (sideAssistant) sideTarget.current = { kind: "assistant", id: sideAssistant.id };
  // 打开页面时就在群或助手二级页：直接在那，不播推入
  const sideStill = useRef(hasSecondarySide);
  if (!groupSide.mounted) sideStill.current = false;
  const mobileAssistant = !s.gsel && s.sel ? s.assistants.find((a) => a.id === s.sel && Boolean(a.topics)) : undefined;
  const topicsPane = useLeave(s.mobile !== "list" && Boolean(s.gsel || mobileAssistant), 180);
  const topicsTarget = useRef<{ kind: "group" | "assistant"; id: string } | undefined>(undefined);
  if (s.mobile !== "list" && s.gsel) topicsTarget.current = { kind: "group", id: s.gsel };
  else if (s.mobile !== "list" && mobileAssistant) topicsTarget.current = { kind: "assistant", id: mobileAssistant.id };
  const top = s.panelStack.at(-1);
  const layers = useLayers(s.panelStack, s.gsel ?? s.sel);
  const mobileLayers = layers.map(({ page, leaving }) => (
    <div key={pageKey(page)} className={`mlayer${leaving ? " leaving" : ""}`}>
      {page.kind === "file" ? <LazyPageBoundary key="FilePreview"><FilePreviewOverlay page={page} /></LazyPageBoundary>
        : page.kind === "job" || page.kind === "jobs" ? <LazyPageBoundary key="JobOverlay"><JobOverlay page={page} /></LazyPageBoundary>
        : <Sheet page={page} leaving={false} />}
    </div>
  ));

  useLayoutEffect(() => {
    updateStatusColor(s, narrow);
  }, [s.phase, s.page, s.mobile, s.sheet, s.panelStack, s.theme, narrow]);

  useEffect(() => {
    void start();
  }, []);
  useEffect(watchDesktopState, []);

  const [quickFocus, setQuickFocus] = useState(false);
  const leavingPage = settings.mounted || knowledge.mounted || plugins.mounted || stars.mounted;
  useLayoutEffect(() => {
    if (!quickFocus || leavingPage) return;
    if (s.phase === "ready" && s.page === "main") {
      document.querySelector<HTMLTextAreaElement>(".comp textarea, .mcomp textarea")?.focus();
    }
    setQuickFocus(false);
  }, [quickFocus, leavingPage, s.phase, s.page]);

  useEffect(() => {
    const bridge = desktopBridge();
    if (!bridge || s.phase !== "ready") return;
    const offSettings = bridge.onOpenSettings(openSettings);
    const offAbout = bridge.onOpenAbout?.(() => {
      openSettings();
      setSection("about");
    });
    const offClick = bridge.onNotificationClick(target => { void openDesktopTarget(target); });
    const offQuickFocus = bridge.onQuickFocus?.(() => {
      const current = getState();
      const field = document.querySelector<HTMLTextAreaElement>(".comp textarea, .mcomp textarea");
      if (current.page === "main" && field?.getClientRects().length && !field.closest("[inert], .mpane.out") && !current.sheet) {
        field.focus();
        return;
      }
      goHome();
      if (isNarrow()) {
        const primary = current.assistants.find((a) => a.primary) ?? current.assistants[0];
        if (primary) void openAssistantMain(primary.id);
      }
      setQuickFocus(true);
    });
    const offResume = bridge.onSystemResume?.(() => {
      reconnectOnResume();
    });
    return () => { offSettings(); offAbout?.(); offClick(); offQuickFocus?.(); offResume?.(); };
  }, [s.phase]);

  const lastTrayJson = useRef("");
  useEffect(() => {
    const tray = desktopTrayBridge();
    if (!tray) return;
    if (s.phase !== "ready") {
      if (lastTrayJson.current) {
        lastTrayJson.current = "";
        void tray.updateTrayStatus({ runningJobs: 0, pendingApprovals: 0, unreadCount: 0, approvals: [], jobs: [] }).catch(() => {});
      }
      return;
    }
    const running = Object.values(s.jobs)
      .filter((job) => job.status === "running" || job.status === "waiting")
      .sort((a, b) => (b.startedAt ?? b.createdAt).localeCompare(a.startedAt ?? a.createdAt));
    const pendingApprovals = Object.values(s.approvals)
      .filter((item) => item.status === "pending" && item.source !== "job")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const unreadCount =
      s.assistants.reduce((sum, a) => sum + a.unread, 0) +
      s.assistantTopics.reduce((sum, topic) => sum + topic.unread, 0) +
      s.groups.reduce((sum, g) => sum + g.unread, 0);
    const assistantNames = new Map(s.assistants.map((a) => [a.id, a.name]));
    const payload = {
      runningJobs: running.length,
      pendingApprovals: pendingApprovals.length,
      unreadCount,
      approvals: pendingApprovals.slice(0, 5).map((item) => ({
        id: item.id,
        title: item.title,
        assistantName: assistantNames.get(item.assistantId) ?? item.assistantId,
      })),
      jobs: running.slice(0, 5).map((job) => ({
        id: job.id,
        title: job.title,
        assistantId: job.assistantId,
      })),
    };
    const serialized = JSON.stringify(payload);
    if (serialized === lastTrayJson.current) return;
    lastTrayJson.current = serialized;
    void tray.updateTrayStatus(payload).catch(() => {});
  }, [s.phase, s.jobs, s.approvals, s.assistants, s.assistantTopics, s.groups]);

  useEffect(() => {
    const login = s.desktopLogin;
    if (!login) return;
    if (s.approvals[login.approvalId]?.status !== "pending") closeLoginDesktop();
  }, [s.desktopLogin, s.approvals]);

  const finishLogin = () => {
    const login = s.desktopLogin;
    closeLoginDesktop();
    if (login && s.approvals[login.approvalId]?.status === "pending") void answer(login.approvalId, { key: "A" });
  };
  const loginApproval = s.desktopLogin ? s.approvals[s.desktopLogin.approvalId] : undefined;
  const loginProfile = s.desktopLogin ? desktop.profiles[s.desktopLogin.assistantId] ?? s.desktopLogin.assistantId : undefined;
  const loginOverlay = s.desktopLogin && loginApproval?.status === "pending" && loginProfile ? (
    <LazyPageBoundary key="LoginDesktop"><LoginDesktop initialScreen={loginProfile} takeOver login onClose={finishLogin} /></LazyPageBoundary>
  ) : null;


  useEffect(() => {
    if (!s.panelStack.length) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) backPanel(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [s.panelStack]);

  useEffect(() => {
    const onResize = () => setNarrow(isNarrow());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(watchVisibleTicks, []);

  // 标签页 / 安卓客户端顶栏的标题：跟着当前这页走（助手名、话题、设置、任务…）
  const titleState = useAppSelect(pickTitle, shallow);
  const title = pageTitle(titleState, narrow);
  useEffect(() => {
    document.title = title;
  }, [title]);

  useEffect(() => {
    if (!s.notice) return;
    const timer = setTimeout(() => clearNotice(), 6000);
    return () => clearTimeout(timer);
  }, [s.notice]);

  // 桌面全局快捷键：⌘\ 切左栏、⌘. 切右栏、⇧⌘H 回首页、Alt+1~9 切置顶对话
  useEffect(() => {
    if (s.phase !== "ready" || narrow) return;
    const onKey = (event: KeyboardEvent) => {
      const action = resolveDesktopShortcut(event, {
        inChat: s.page === "main" && Boolean(s.sel || s.gsel),
        inEditable: isEditableElement(event.target),
        hasModal: Boolean(document.querySelector('[aria-modal="true"], [role="dialog"]')) || Boolean(s.viewer) || Boolean(s.desktopLogin),
      });
      if (!action) return;
      if (action.kind === "toggle-side") {
        event.preventDefault();
        toggleSideCollapsed();
      } else if (action.kind === "toggle-panel") {
        event.preventDefault();
        togglePanel();
      } else if (action.kind === "go-home") {
        event.preventDefault();
        goHome();
      } else if (action.kind === "pin") {
        const pins = pinList(conversations(s.assistants, s.groups, s.groupPrefs, s.approvals, s.assistantTopics), "");
        const picked = pins[action.index];
        if (!picked) return;
        event.preventDefault();
        if (s.page !== "main") goHome();
        if (picked.kind === "assistant") void openAssistant(picked.id);
        else void openGroup(picked.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [s.phase, s.page, s.sel, s.gsel, s.viewer, s.desktopLogin, s.assistants, s.assistantTopics, s.groups, s.groupPrefs, s.approvals, narrow]);

  // 桌面左右栏与云桌面右栏都支持拖拽调宽，双击拖拽线恢复默认
  const sidestack = useRef<HTMLDivElement>(null);
  const [desktopWidth, setDesktopWidth] = useState(loadDesktopWidth);
  const [sideWidth, setSideWidth] = useState(loadSideWidth);
  const [panelWidth, setPanelWidth] = useState(() => loadPanelWidth());
  const [wideWidth, setWideWidth] = useState(() => loadPanelWidth("wide"));
  const [edgeDrag, setEdgeDrag] = useState<{ target: "chat" | "topics"; dx: number } | null>(null);
  const edgeRef = useRef<{ target: "chat" | "topics"; startX: number; startY: number; dx: number; active: boolean; locked: "h" | "v" | null } | null>(null);
  const edgeHandlers = (target: "chat" | "topics", commit: () => void) => ({
    onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "touch" || event.clientX > 28) return;
      edgeRef.current = { target, startX: event.clientX, startY: event.clientY, dx: 0, active: true, locked: null };
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => {
      const st = edgeRef.current;
      if (!st?.active || st.target !== target) return;
      const dx = event.clientX - st.startX;
      const dy = event.clientY - st.startY;
      if (!st.locked && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
        st.locked = dx > 0 && Math.abs(dx) > Math.abs(dy) ? "h" : "v";
      }
      if (st.locked === "h") {
        st.dx = Math.max(0, dx);
        setEdgeDrag({ target, dx: st.dx });
      }
    },
    onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => {
      const st = edgeRef.current;
      if (!st?.active || st.target !== target) return;
      const finalDx = st.dx;
      edgeRef.current = null;
      setEdgeDrag(null);
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      if (finalDx > Math.min(120, window.innerWidth * 0.32)) commit();
    },
    onPointerCancel: (event: React.PointerEvent<HTMLDivElement>) => {
      edgeRef.current = null;
      setEdgeDrag(null);
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    },
  });
  const startSideResize = (event: React.PointerEvent<HTMLDivElement>) =>
    startHorizontalResize(
      event,
      sidestack.current,
      sidestack.current?.parentElement ?? null,
      "--side-width",
      (start, dx) => clampSideWidth(start + dx),
      (raw) => {
        const width = clampSideWidth(raw);
        setSideWidth(width);
        saveSideWidth(width);
      },
    );
  const onSideResizeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const next = sideWidthForKey(sideWidth, event.key);
    if (next === undefined) return;
    event.preventDefault();
    setSideWidth(next ?? undefined);
    saveSideWidth(next);
  };
  if (s.phase === "login") return <Login />;

  if (s.phase === "error") {
    return (
      <div className="boot">
        <div className="boot-card">
          <div className="t">{t("无法连接 Hob")}</div>
          <div className="d">{t("请检查网络，或确认 Hob 服务已启动。")}</div>
          <button className="hob-btn hob-btn-primary" onClick={() => location.reload()}>
            {t("重试")}
          </button>
          {s.error ? <div className="raw">{rawError(s.error)}</div> : null}
        </div>
      </div>
    );
  }

  if (s.phase === "loading") return <div className="boot"><div className="boot-loading"><Avatar sprite="sphere" size={92} motion="think" /><span className="activity-shimmer">{t("正在连接 Hob…")}</span></div></div>;

  const toast = s.notice ? (
    <div className="toast">{s.notice}</div>
  ) : null;

  const offline = s.offline ? (
    <div className={`toast toast-offline${toast ? " stacked" : ""}`} role="status">{s.offline}</div>
  ) : null;

  const pushPrompt = desktopBridge() ? null : <PushPrompt />;
  const dialogs = <>
    <BackgroundLayer />
    <CommandPaletteHost />
    {assistantDrawer.mounted ? <LazyPageBoundary key="AssistantDrawer"><AssistantDrawer narrow={narrow} /></LazyPageBoundary> : null}
    {s.packExport ? <LazyPageBoundary key="HobpackExport"><LazyPackExportDialog /></LazyPageBoundary> : null}
    {s.sharedInbox ? <LazyPageBoundary key="ShareInbox"><LazyShareInboxDialog /></LazyPageBoundary> : null}
    {s.assistantCreateOpen ? <LazyPageBoundary key="AssistantCreate"><NewAssistantDialog onClose={() => setAssistantCreateOpen(false)} /></LazyPageBoundary> : null}
    {desktopPrefsBridge() && (manualOnboarding || (s.phase === "ready" && desktopPrefs?.onboardingDone === false))
      ? <LazyPageBoundary key="DesktopOnboarding"><DesktopOnboarding /></LazyPageBoundary>
      : null}
    {s.viewer ? <Suspense fallback={null}><ImageViewerHost /></Suspense> : null}
  </>;

  // 拖文件进窗口：只在界面里接管，登录页/连不上时不管
  const drop = <DropFiles />;

  if (settings.mounted) {
    return (
      <>
        <LazyPageBoundary key="SettingsPage">
          <SettingsPage narrow={narrow} leaving={settings.leaving} />
        </LazyPageBoundary>
        {/* 设置 → 工作 → 查看全部任务：任务记录直接盖在设置页上 */}
        {narrow ? mobileLayers : <><LazyPageBoundary key="JobOverlay"><JobOverlay /></LazyPageBoundary><LazyPageBoundary key="FilePreview"><FilePreviewOverlay /></LazyPageBoundary></>}
        {drop}
        {offline}
        {toast}
        {pushPrompt}
        {loginOverlay}
        {dialogs}
      </>
    );
  }

  if (stars.mounted) return <><LazyPageBoundary key="Stars"><Stars narrow={narrow} leaving={stars.leaving} /></LazyPageBoundary>{offline}{toast}{pushPrompt}{loginOverlay}{dialogs}</>;
  if (plugins.mounted) return <><LazyPageBoundary key="Plugins"><Plugins narrow={narrow} leaving={plugins.leaving} /></LazyPageBoundary>{offline}{toast}{pushPrompt}{loginOverlay}{dialogs}</>;

  if (knowledge.mounted) {
    return (
      <>
        {/* 知识库自己能拖文件进分类，这里不接管，免得一次拖放传两份 */}
        <LazyPageBoundary key="Knowledge"><Knowledge narrow={narrow} leaving={knowledge.leaving} /></LazyPageBoundary>
        {narrow ? mobileLayers : null}
        {offline}
        {toast}
        {pushPrompt}
        {loginOverlay}
        {dialogs}
      </>
    );
  }

  const fullPage = (top?.kind === "file" || top?.kind === "job") && top.full;
  // 任务、文件、白板文档这类宽页打开时右栏自己变宽，把对话区挤窄，不盖在对话上
  const widePage = top?.kind === "file" || top?.kind === "job" || top?.kind === "jobs" || top?.kind === "artifact";
  // 桌面没打开对话就是首页：右栏收起，点开的任务、文件照样盖上来
  const home = !s.sel && !s.gsel;
  const sideHidden = s.sideCollapsed && !home;
  const desktopFocus = s.nowWide && (!s.gsel || !top || top.kind === "member") && panelDesk(
    s.panelStack,
    s.sel,
    s.gsel,
    s.groups,
    desktop,
    !s.gsel && s.tsel ? { topicId: s.tsel } : undefined,
    Boolean(!s.gsel && !s.tsel && s.assistants.find((a) => a.id === panelAssistant(s.panelStack, s.sel))?.topics),
  ).running;

  // 手机上助手总览是一整页（左栏列表留在下面）；桌面把它放在中间那块，左栏照常显示
  if (narrow && s.page === "assistants") {
    return (
      <>
        <LazyPageBoundary key="AssistantOverview">
          <AssistantOverview narrow />
        </LazyPageBoundary>
        {drop}
        {offline}
        {toast}
        {pushPrompt}
        {loginOverlay}
        {dialogs}
      </>
    );
  }

  if (narrow) {
    const vw = typeof window !== "undefined" ? window.innerWidth || 390 : 390;
    const chatDrag = edgeDrag?.target === "chat" ? edgeDrag.dx : 0;
    const topicsDrag = edgeDrag?.target === "topics" ? edgeDrag.dx : 0;
    const chatProgress = Math.min(1, chatDrag / vw);
    const topicsProgress = Math.min(1, topicsDrag / vw);
    return (
      <>
        <div className="mapp">
          <div
            className={`mpane list${s.mobile === "list" ? "" : " back"}${topicsDrag > 0 || (chatDrag > 0 && !topicsPane.mounted) ? " dragging" : ""}`}
            style={topicsDrag > 0 ? { transform: `translateX(${-30 * (1 - topicsProgress)}%)` } : chatDrag > 0 && !topicsPane.mounted ? { transform: `translateX(${-30 * (1 - chatProgress)}%)` } : undefined}
            inert={s.mobile !== "list"}
          >
            <MobileList />
          </div>
          {topicsPane.mounted && topicsTarget.current ? (
            <div
              className={`mpane topics${topicsPane.leaving ? " out" : s.mobile === "chat" ? " back" : ""}${topicsDrag > 0 || chatDrag > 0 ? " dragging" : ""}`}
              style={topicsDrag > 0 ? { transform: `translateX(${topicsDrag}px)` } : chatDrag > 0 ? { transform: `translateX(${-30 * (1 - chatProgress)}%)` } : undefined}
              inert={s.mobile === "chat" || topicsPane.leaving}
              {...edgeHandlers("topics", leaveTopicList)}
            >
              {topicsTarget.current.kind === "group"
                ? <LazyPageBoundary key="MobileTopics"><MobileTopics groupId={topicsTarget.current.id} /></LazyPageBoundary>
                : <LazyPageBoundary key="MobileAssistantTopics"><MobileAssistantTopics assistantId={topicsTarget.current.id} /></LazyPageBoundary>}
            </div>
          ) : null}
          {chat.mounted ? (
            <div
              className={`mpane chat${chat.leaving ? " out" : ""}${chatDrag > 0 ? " dragging" : ""}`}
              style={chatDrag > 0 ? { transform: `translateX(${chatDrag}px)` } : undefined}
              {...edgeHandlers("chat", leaveChat)}
            >
              <LazyPageBoundary key="ChatPage"><ChatPage /></LazyPageBoundary>
            </div>
          ) : null}
          {sheet.mounted ? <Sheet leaving={sheet.leaving} page={null} /> : null}
          {mobileLayers}
        </div>
        <AssistantMenu />
        {drop}
        {offline}
        {toast}
        {pushPrompt}
        {loginOverlay}
        {dialogs}
      </>
    );
  }

  const panelStyle = {
    "--desk-w": desktopWidth === undefined ? undefined : `${desktopWidth}px`,
    "--panel-w": panelWidth === undefined ? undefined : `${panelWidth}px`,
    "--wide-w": wideWidth === undefined ? undefined : `${wideWidth}px`,
  } as React.CSSProperties;

  return (
    <div
      className={`app${fullPage ? " preview-full" : ""}${sideHidden ? " side-collapsed" : ""}`}
      style={!sideHidden && sideWidth ? { ["--side-width" as string]: `${sideWidth}px` } : undefined}
    >
      <div ref={sidestack} className="sidestack" inert={sideHidden}>
        <div className={`sidepane home${hasSecondarySide ? " away" : ""}`} aria-hidden={hasSecondarySide ? true : undefined}>
          <Sidebar />
        </div>
        {groupSide.mounted && sideTarget.current ? (
          <div className={`sidepane grp${groupSide.leaving ? " out" : ""}${sideStill.current ? " still" : ""}`}>
            <LazyPageBoundary key="TopicsSidebar">{sideTarget.current.kind === "group"
              ? <GroupSidebar groupId={sideTarget.current.id} />
              : <AssistantSidebar assistantId={sideTarget.current.id} />}</LazyPageBoundary>
          </div>
        ) : null}
        {!sideHidden ? (
          <div
            className="side-resize"
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t("拖动调整左栏宽度")}
            aria-valuemin={SIDE_WIDTH_MIN}
            aria-valuemax={SIDE_WIDTH_MAX}
            aria-valuenow={sideWidth ?? SIDE_WIDTH_DEFAULT}
            onPointerDown={startSideResize}
            onKeyDown={onSideResizeKeyDown}
            onDoubleClick={() => {
              sidestack.current?.parentElement?.style.removeProperty("--side-width");
              setSideWidth(undefined);
              saveSideWidth(null);
            }}
          />
        ) : null}
      </div>
      {s.page === "assistants" ? (
        <LazyPageBoundary key="AssistantOverview">
          <AssistantOverview narrow={false} />
        </LazyPageBoundary>
      ) : home ? <Home /> : <LazyPageBoundary key="Chat"><Chat /></LazyPageBoundary>}
      {!fullPage && (widePage || (!home && !s.collapsed)) ? (
        <div
          className="panel-scrim"
          aria-hidden="true"
          onClick={() => {
            if (widePage) closePanelPages();
            else collapsePanel();
          }}
        />
      ) : null}
      {/* 右栏宽度跟根页走（收起、云桌面展开），宽页（任务、文件、文档）打开时变宽、把对话区挤窄；上面的页一层层盖在右栏里 */}
      <div id="right-panel" className={`panelwrap${fullPage ? " full" : widePage ? " wide page" : home || s.collapsed ? " off" : desktopFocus ? " wide focus" : s.nowWide ? " wide" : ""}`} style={panelStyle}>
        {!fullPage && (widePage || (!home && !s.collapsed && (desktopFocus || !s.nowWide))) && (
          <PanelResize
            side={sidestack}
            property={widePage ? "--wide-w" : desktopFocus ? "--desk-w" : "--panel-w"}
            label={desktopFocus && !widePage ? t("拖动调整云桌面宽度") : t("拖动调整右栏宽度")}
            onSave={width => {
              if (widePage) { setWideWidth(width ?? undefined); savePanelWidth(width, "wide"); }
              else if (desktopFocus) { setDesktopWidth(width ?? undefined); saveDesktopWidth(width); }
              else { setPanelWidth(width ?? undefined); savePanelWidth(width); }
            }}
          />
        )}
        {/* 首页右栏是收起的：不渲染根页，免得回首页那一刻在滑出去的面板里重画一遍主助手的资料 */}
        {home ? null : <LazyPageBoundary key="Panel"><Panel page={null} /></LazyPageBoundary>}
        {layers.map(({ page, leaving }) => (
          <div key={pageKey(page)} className={`panel-layer${page.kind === "file" || page.kind === "job" || page.kind === "jobs" || page.kind === "artifact" ? " wide" : ""}${page.kind === "job" && page.instant ? " instant" : ""}${leaving ? " leaving" : ""}`}>
            {page.kind === "file" ? <LazyPageBoundary key="FilePreview"><FilePreviewOverlay embedded page={page} /></LazyPageBoundary>
              : page.kind === "job" || page.kind === "jobs" ? <LazyPageBoundary key="JobOverlay"><JobOverlay embedded page={page} /></LazyPageBoundary>
              : <LazyPageBoundary key="Panel"><Panel page={page} /></LazyPageBoundary>}
          </div>
        ))}
      </div>
      <AssistantMenu />
      {offline}
      {drop}
      {toast}
      {pushPrompt}
      {loginOverlay}
      {dialogs}
    </div>
  );
}
