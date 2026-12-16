export const CMDK_EVENT = "hob:open-cmdk";

export function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

export function cmdkShortcut(): string {
  return isMacPlatform() ? "⌘K" : "Ctrl K";
}

export function triggerCommandPalette() {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(CMDK_EVENT));
}
