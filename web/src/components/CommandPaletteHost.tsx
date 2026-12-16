import { lazy, Suspense, useEffect, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { CMDK_EVENT } from "./command-palette-trigger.ts";

const CommandPalette = lazy(() => import("./CommandPalette.tsx").then((module) => ({ default: module.CommandPalette })));

/** Keeps the command palette out of the initial bundle until the user opens it. */
export function CommandPaletteHost() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    const onOpen = () => setMounted(true);
    const onKeyDown = (event: KeyboardEvent) => {
      if (mounted || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      event.stopPropagation();
      setMounted(true);
    };
    window.addEventListener(CMDK_EVENT, onOpen);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener(CMDK_EVENT, onOpen);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [mounted]);
  if (!mounted) return null;
  return <Suspense fallback={<div className="lazy-page-loading" role="status">{t("正在加载…")}</div>}><CommandPalette initiallyOpen /></Suspense>;
}
