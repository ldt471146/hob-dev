// 首页助手行里的上下文占用小标记：70% 起才出现，85% 起变红。
// 点它打开对话详情里那张上下文卡（ContextUsage.tsx 的 ContextUsageCard），不另写一套。
// 数据来自 ../context-usage.ts 的缓存：进首页时统一取一次，60 秒内不重复取。
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../../../shared/i18n.ts";
import type { ContextUsage } from "../../../shared/context.ts";
import { contextLevel, contextUsageVersion, loadContextUsage, peekContextUsage, subscribeContextUsage } from "../context-usage.ts";
import { fmtTokens } from "../util.ts";
import { DialogShell } from "./DialogShell.tsx";

// 点开才用到的上下文详情卡：首页行里只显示一个百分比小标记，不把整张卡和群上下文拉进首屏。
const ContextUsageCard = lazy(() => import("./ContextUsage.tsx").then((module) => ({ default: module.ContextUsageCard })));

/** 悬停提示：「上下文已用 72% · 12.3k / 17k · 点开可整理」。 */
function hint(usage: ContextUsage, percent: number): string {
  const used = fmtTokens(usage.estimatedTokens);
  const window = usage.model?.contextWindow;
  return window
    ? t("上下文已用 {percent}% · {used} / {window} · 点开可整理", { percent, used, window: fmtTokens(window) })
    : t("上下文已用 {percent}% · {used} · 点开可整理", { percent, used });
}

/**
 * 一行上的小标记。没取到用量、或者不到 70% 时返回 null：列表保持干净，行高也不变。
 * 它是行按钮里面的一个 span（button 里不能嵌 button），点它、按回车都只开卡片，不打开对话。
 * 桌面悬停看 title；手机没有悬停，按住 420ms 出同一条提示（和行菜单一样，长按后跟的那次点击不算数）。
 */
export function ContextBadge({ assistantId }: { assistantId: string }) {
  useSyncExternalStore(subscribeContextUsage, contextUsageVersion, contextUsageVersion);
  const [open, setOpen] = useState(false);
  const [peek, setPeek] = useState(false);
  const hold = useRef<number | null>(null);
  const held = useRef(false);
  const releaseHold = () => {
    if (hold.current !== null) {
      window.clearTimeout(hold.current);
      hold.current = null;
    }
    setPeek(false);
  };
  useEffect(() => () => { if (hold.current !== null) window.clearTimeout(hold.current); }, []);
  const usage = peekContextUsage(assistantId);
  const percent = usage?.percent ?? null;
  const level = contextLevel(percent);
  if (!usage || percent === null || !level) return null;
  const shown = Math.round(percent);
  const text = hint(usage, shown);
  const openCard = () => setOpen(true);
  return (
    <>
      <span
        className={`ctx-pill ${level}`}
        role="button"
        tabIndex={0}
        title={text}
        aria-label={text}
        onClick={(event) => {
          event.stopPropagation();
          // 长按看过提示之后松开的那一下只关提示，不再顺手把卡片打开
          if (held.current) { held.current = false; return; }
          openCard();
        }}
        onPointerDown={(event) => {
          event.stopPropagation();
          if (event.pointerType === "mouse") return;
          hold.current = window.setTimeout(() => { hold.current = null; held.current = true; setPeek(true); }, 420);
        }}
        onPointerUp={releaseHold}
        onPointerLeave={releaseHold}
        onPointerCancel={releaseHold}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          event.stopPropagation();
          openCard();
        }}
      >
        {shown}%
        {peek ? <span className="ctx-peek">{text}</span> : null}
      </span>
      {open ? (
        <DialogShell
          label={t("上下文用量")}
          title={t("上下文用量")}
          onClose={() => setOpen(false)}
          onSubmit={(event) => event.preventDefault()}
          actions={<button type="button" className="hob-btn" onClick={() => setOpen(false)}>{t("完成")}</button>}
        >
          <Suspense fallback={<div className="lazy-page-loading" role="status">{t("正在加载…")}</div>}>
            <ContextUsageCard assistantId={assistantId} />
          </Suspense>
        </DialogShell>
      ) : null}
    </>
  );
}

/**
 * 首页统一取数：只盯 ids 里这几个助手（最近活跃的几个），名单不变就不重取。
 * 切回这个标签页/窗口时再对一次（60 秒内取过的照样跳过）。返回缓存版本号，调用方拿它当依赖。
 */
export function useContextUsageWatch(ids: readonly string[]): number {
  const version = useSyncExternalStore(subscribeContextUsage, contextUsageVersion, contextUsageVersion);
  const key = ids.join("|");
  useEffect(() => {
    if (!key) return;
    const watched = key.split("|");
    void loadContextUsage(watched);
    const refresh = () => { if (document.visibilityState === "visible") void loadContextUsage(watched); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [key]);
  return version;
}
