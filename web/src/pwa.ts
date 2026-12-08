// 生产构建里注册 service worker：发现新版本就自己接管刷新，不让用户点。
import { getState, subscribe } from "./store.ts";
import type { State } from "./store.ts";

/** 发现新版本了，等一个不打断用户的时机再刷。 */
let waiting = false;
/** 正在让新 SW 接管：别重复走一遍。 */
let applying = false;
/** 已经发起过刷新：几个触发点都调 applyUpdate 也只刷一次。 */
let reloaded = false;
/** 「什么时候能刷」的监听已经挂上了。 */
let watching = false;

export function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator)) return;
  // 桌面客户端始终连接本机 127.0.0.1 服务，不需要 PWA 离线壳缓存；
  // 主动清理历史上注册过的 SW 与壳缓存，避免版本升级后继续展示旧界面。
  if (typeof window !== "undefined" && window.hobDesktop) {
    void navigator.serviceWorker
      .getRegistrations()
      .then((list) => Promise.all(list.map((reg) => reg.unregister())))
      .catch(() => undefined);
    if (typeof caches !== "undefined") {
      void caches
        .keys()
        .then((keys) => Promise.all(keys.filter((key) => key.startsWith("hob-shell-")).map((key) => caches.delete(key))))
        .catch(() => undefined);
    }
    return;
  }
  window.addEventListener("load", () => {
    void navigator.serviceWorker
      .register("/sw.js", { updateViaCache: "none" })
      .then((registration) => {
        const watch = (worker: ServiceWorker | null) => {
          if (!worker) return;
          worker.addEventListener("statechange", () => {
            // 已经有 SW 在管页面 = 这次是升级：新版本装好就自己刷
            if (worker.state === "installed" && navigator.serviceWorker.controller) requestUpdate();
          });
        };
        watch(registration.installing);
        registration.addEventListener("updatefound", () => watch(registration.installing));
        // sw.js 每次构建都一样，浏览器查不出「有新版本」；手机主屏应用又能在内存里一挂好几天。
        // 所以回到前台时取一次服务器上的首页，入口脚本换了就自己更新
        const current = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]')?.getAttribute("src") ?? "";
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState !== "visible") return;
          void fetch("/", { cache: "no-store" })
            .then((response) => (response.ok ? response.text() : ""))
            .then((html) => { if (newerBuild(html, current)) requestUpdate(); })
            .catch(() => undefined);
        });
      })
      .catch(() => {
        // 注册失败就当普通网页用，不弹任何东西
      });
  });
}

/** 服务器上的首页引用的入口脚本和正在跑的不一样：有新构建了。 */
export function newerBuild(html: string, current: string): boolean {
  const latest = html.match(/<script[^>]*type="module"[^>]*src="([^"]*\/assets\/[^"]+)"/)?.[1];
  return !!latest && !!current && latest !== current;
}

/** 发现新版本（SW 装好了，或者首页入口脚本换了）：能刷就刷，不能刷就等下一次事件。 */
export function requestUpdate(): void {
  if (reloaded) return;
  waiting = true;
  watchSafeMoments();
  tryUpdate();
}

/**
 * 什么时候可以自己刷新：页面在前台、用户没在输入、也没有回复正在写。
 * 三条有一条不满足就等，等下一次事件（换回前台、焦点离开、输入框清空、回复写完）再试。
 */
export function canAutoUpdate(doc: Document, busy: boolean): boolean {
  if (!doc || doc.visibilityState !== "visible") return false;
  if (busy) return false;
  if (isTextEntry(doc.activeElement)) return false; // 正在这个框里打字
  return !hasUnsentText(doc); // 别的框里还留着没发出去的字
}

/** 有对话正在写（Router 正在回复）：这时候刷新会把正在输出的回答打断。 */
export function replying(s: Pick<State, "assistants" | "assistantTopics" | "groups">): boolean {
  return s.assistants.some((a) => a.busy)
    || s.assistantTopics.some((t) => t.busy)
    || s.groups.some((g) => Boolean(g.busy?.length));
}

/** 让新 SW 立刻接管，接管完刷新页面。只刷一次：几个触发点可能同时调它。 */
export async function applyUpdate(): Promise<void> {
  if (reloaded) return;
  const reload = () => {
    if (reloaded) return;
    reloaded = true;
    location.reload();
  };
  if (!("serviceWorker" in navigator)) {
    reload();
    return;
  }
  navigator.serviceWorker.addEventListener("controllerchange", reload, { once: true });
  // 有的浏览器接管了也不发 controllerchange：不能让刷新没发生。
  // 先挂定时器再去问 waiting：getRegistration 卡住也照样刷。
  setTimeout(reload, 1200);
  const registration = await navigator.serviceWorker.getRegistration();
  registration?.waiting?.postMessage("skip-waiting");
}

/** 挂上「什么时候能刷」的监听，只在真的发现新版本后才挂，平时不占任何事。 */
function watchSafeMoments(): void {
  if (watching) return;
  watching = true;
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", tryUpdate);
    // 焦点落到别的控件上（按钮、链接）先不刷：那一下点击还没走完；落到空处才算这一轮结束
    document.addEventListener("focusout", (event) => {
      if ((event as FocusEvent | undefined)?.relatedTarget) return;
      queueMicrotask(tryUpdate); // 焦点刚离开时 activeElement 还没落定，等这一轮事件跑完再看
    });
    document.addEventListener("input", tryUpdate);
  }
  subscribe(tryUpdate); // 回复写完、发件箱清空这类状态变化也来试一次
}

/** 试一次：能刷就刷，不能刷就什么都不做，等下一次事件。 */
function tryUpdate(): void {
  if (!waiting || applying || reloaded) return;
  if (typeof document === "undefined") return;
  if (!canAutoUpdate(document, replying(getState()))) return;
  applying = true;
  void applyUpdate().finally(() => { applying = false; });
}

/** 能打字的元素：文本框、多行框、可编辑区域。复选框、按钮这类不算。 */
const NOT_TEXT_INPUTS = new Set(["checkbox", "radio", "button", "submit", "reset", "file", "color", "range", "hidden", "image"]);

function isTextEntry(el: Element | null | undefined): boolean {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") return !NOT_TEXT_INPUTS.has((((el as HTMLInputElement).type) || "text").toLowerCase());
  if ((el as HTMLElement).isContentEditable === true) return true;
  const attr = typeof el.getAttribute === "function" ? el.getAttribute("contenteditable") : null;
  return attr === "" || attr === "true" || attr === "plaintext-only";
}

function textOf(el: Element): string {
  if ((el as HTMLElement).isContentEditable === true) return el.textContent ?? "";
  return (el as HTMLInputElement).value ?? "";
}

/** 输入框里还有没发出去的字（失焦了也算）：刷新会把这些字丢掉。 */
function hasUnsentText(doc: Document): boolean {
  return Array.from(doc.querySelectorAll("input, textarea, [contenteditable]"))
    .some((el) => isTextEntry(el) && textOf(el).trim() !== "");
}
