import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  state: { assistants: [] as Array<{ busy?: boolean }>, assistantTopics: [] as Array<{ busy?: boolean }>, groups: [] as Array<{ busy?: string[] }> },
  listeners: [] as Array<() => void>,
}));

vi.mock("../src/store.ts", () => ({
  getState: () => store.state,
  subscribe: (fn: () => void) => { store.listeners.push(fn); return () => undefined; },
}));

/** 每个用例拿一份全新的 pwa 模块：它自己记着「等刷新 / 正在刷 / 刷过了」。 */
async function pwa() {
  vi.resetModules();
  return await import("../src/pwa.ts");
}

const tick = () => new Promise((r) => setTimeout(r, 0));

type Field = { tagName: string; value?: string; type?: string; isContentEditable?: boolean; textContent?: string };

/** 一份最小的页面环境：文档、window、navigator.serviceWorker、location、fetch 都自己造，不跑浏览器。 */
function fakePage(opts: { controller?: boolean; fields?: Field[]; active?: Field | null; visibility?: string; entry?: string; html?: string } = {}) {
  const docListeners = new Map<string, Set<() => void>>();
  const fields = opts.fields ?? [];
  const doc = {
    visibilityState: opts.visibility ?? "visible",
    activeElement: (opts.active ?? null) as Field | null,
    querySelectorAll: () => fields,
    querySelector: () => ({ getAttribute: () => opts.entry ?? "/assets/index-A.js" }),
    addEventListener: (type: string, fn: () => void) => {
      const set = docListeners.get(type) ?? new Set<() => void>();
      set.add(fn);
      docListeners.set(type, set);
    },
  };
  const loadListeners = new Set<() => void>();
  const windowObj = {
    addEventListener: (type: string, fn: () => void) => { if (type === "load") loadListeners.add(fn); },
  };
  const stateListeners = new Set<() => void>();
  const worker = {
    state: "installing",
    addEventListener: (type: string, fn: () => void) => { if (type === "statechange") stateListeners.add(fn); },
  };
  const controllerChange = new Set<() => void>();
  const updateFound = new Set<() => void>();
  const postMessage = vi.fn();
  const registration = {
    installing: worker,
    waiting: { postMessage },
    addEventListener: (type: string, fn: () => void) => { if (type === "updatefound") updateFound.add(fn); },
  };
  const unregister = vi.fn(async () => true);
  const sw = {
    controller: (opts.controller === false ? null : {}) as unknown,
    register: vi.fn(async () => registration),
    getRegistration: vi.fn(async () => registration),
    getRegistrations: vi.fn(async () => [{ unregister }]),
    addEventListener: (type: string, fn: () => void) => { if (type === "controllerchange") controllerChange.add(fn); },
  };
  const reload = vi.fn();
  const fetchMock = vi.fn(async () => ({ ok: true, text: async () => opts.html ?? "" }));
  return {
    doc, windowObj, sw, registration, postMessage, reload, fetchMock, unregister,
    /** 挂成全局：pwa 读的是 document / window / navigator / location / fetch。 */
    install() {
      vi.stubGlobal("window", windowObj);
      vi.stubGlobal("document", doc);
      vi.stubGlobal("navigator", { serviceWorker: sw });
      vi.stubGlobal("location", { reload });
      vi.stubGlobal("fetch", fetchMock);
    },
    load() { loadListeners.forEach((fn) => fn()); },
    fireDoc(type: string, event?: unknown) { docListeners.get(type)?.forEach((fn) => fn(event)); },
    /** 新 SW 装好了。 */
    installed() { worker.state = "installed"; stateListeners.forEach((fn) => fn()); },
    /** 新 SW 接管了页面。 */
    takeover() { controllerChange.forEach((fn) => fn()); },
  };
}

function loadSw(overrides?: { fetch?: ReturnType<typeof vi.fn>; cacheMatch?: ReturnType<typeof vi.fn>; cachePut?: ReturnType<typeof vi.fn> }) {
  const listeners = new Map<string, (event: any) => void>();
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const existingNotifications: { data?: { url?: string }; close: ReturnType<typeof vi.fn> }[] = [];
  const opened: string[] = [];
  const cacheObj = {
    match: overrides?.cacheMatch ?? vi.fn(async () => undefined),
    put: overrides?.cachePut ?? vi.fn(async () => undefined),
  };
  const fetchMock = overrides?.fetch ?? vi.fn();
  const selfObj = {
    location: { origin: "https://hob.example" },
    addEventListener: (type: string, fn: (event: any) => void) => { listeners.set(type, fn); },
    registration: {
      active: null,
      showNotification: vi.fn(async (title: string, options: Record<string, unknown>) => { shown.push({ title, options }); }),
      getNotifications: vi.fn(async () => existingNotifications),
    },
    clients: {
      claim: vi.fn(async () => undefined),
      matchAll: vi.fn(async () => []),
      openWindow: vi.fn(async (url: string) => { opened.push(url); }),
    },
    skipWaiting: vi.fn(async () => undefined),
  };
  const code = readFileSync(resolve(import.meta.dirname, "../public/sw.js"), "utf8");
  vm.runInNewContext(code, {
    self: selfObj,
    URL,
    Response,
    caches: { open: vi.fn(async () => cacheObj), keys: vi.fn(async () => []), delete: vi.fn() },
    fetch: fetchMock,
  });
  return { listeners, shown, existingNotifications, opened, selfObj, fetchMock, cacheObj };
}

beforeEach(() => {
  store.state = { assistants: [], assistantTopics: [], groups: [] };
  store.listeners = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("newerBuild", () => {
  const page = (src: string) => `<head><script type="module" crossorigin src="${src}"></script></head>`;
  it("服务器上的入口脚本换了才算有新构建", async () => {
    const { newerBuild } = await pwa();
    expect(newerBuild(page("/assets/index-B.js"), "/assets/index-A.js")).toBe(true);
    expect(newerBuild(page("/assets/index-A.js"), "/assets/index-A.js")).toBe(false);
  });
  it("取不到首页或者自己不是构建出来的页面，不算新版本", async () => {
    const { newerBuild } = await pwa();
    expect(newerBuild("", "/assets/index-A.js")).toBe(false);
    expect(newerBuild(page("/assets/index-B.js"), "")).toBe(false);
  });
});

describe("什么时候能自己刷新", () => {
  const doc = (fields: Field[] = [], active: Field | null = null, visibility = "visible") =>
    ({ visibilityState: visibility, activeElement: active, querySelectorAll: () => fields }) as unknown as Document;

  it("页面在前台、没在输入、也没有回复在写：可以刷", async () => {
    const { canAutoUpdate } = await pwa();
    expect(canAutoUpdate(doc(), false)).toBe(true);
    // 复选框、按钮的值是 "on" 之类，不算用户写的字
    expect(canAutoUpdate(doc([{ tagName: "INPUT", type: "checkbox", value: "on" }, { tagName: "BUTTON", value: "提交" }]), false)).toBe(true);
  });

  it("页面在后台不刷", async () => {
    const { canAutoUpdate } = await pwa();
    expect(canAutoUpdate(doc([], null, "hidden"), false)).toBe(false);
  });

  it("焦点在输入框里就不刷，框里空着也不刷", async () => {
    const { canAutoUpdate } = await pwa();
    const empty = { tagName: "TEXTAREA", value: "" };
    expect(canAutoUpdate(doc([empty], empty), false)).toBe(false);
    const editor = { tagName: "DIV", isContentEditable: true, textContent: "" };
    expect(canAutoUpdate(doc([editor], editor), false)).toBe(false);
  });

  it("别的框里还留着没发出去的字就不刷", async () => {
    const { canAutoUpdate } = await pwa();
    expect(canAutoUpdate(doc([{ tagName: "INPUT", type: "text", value: "草稿" }]), false)).toBe(false);
    expect(canAutoUpdate(doc([{ tagName: "DIV", isContentEditable: true, textContent: "草稿" }]), false)).toBe(false);
    expect(canAutoUpdate(doc([{ tagName: "TEXTAREA", value: "   " }]), false)).toBe(true);
  });

  it("回复正在写的时候不刷", async () => {
    const { canAutoUpdate } = await pwa();
    expect(canAutoUpdate(doc(), true)).toBe(false);
  });

  it("单聊、助手话题、群里有人正在说话都算在写", async () => {
    const { replying } = await pwa();
    const empty = { assistants: [], assistantTopics: [], groups: [] };
    expect(replying(empty)).toBe(false);
    expect(replying({ ...empty, assistants: [{ busy: true }] })).toBe(true);
    expect(replying({ ...empty, assistantTopics: [{ busy: true }] })).toBe(true);
    expect(replying({ ...empty, groups: [{ busy: ["hob"] }] })).toBe(true);
    expect(replying({ ...empty, groups: [{ busy: [] }] })).toBe(false);
  });
});

describe("自动更新", () => {
  it("新 SW 装好就自己接管并刷新，不用点任何按钮", async () => {
    const page = fakePage();
    page.install();
    const { registerServiceWorker } = await pwa();
    registerServiceWorker();
    page.load();
    await tick();

    page.installed();
    await vi.waitFor(() => expect(page.postMessage).toHaveBeenCalledWith("skip-waiting"));
    page.takeover();
    expect(page.reload).toHaveBeenCalledTimes(1);
    page.takeover();
    expect(page.reload).toHaveBeenCalledTimes(1); // 只刷一次
  });

  it("首次安装（还没有 SW 在管页面）不刷新", async () => {
    const page = fakePage({ controller: false });
    page.install();
    const { registerServiceWorker } = await pwa();
    registerServiceWorker();
    page.load();
    await tick();

    page.installed();
    await tick();
    expect(page.postMessage).not.toHaveBeenCalled();
    expect(page.reload).not.toHaveBeenCalled();
  });

  it("正在输入的时候不刷新，离开输入框、清空以后才刷新", async () => {
    const draft = { tagName: "TEXTAREA", value: "草稿" };
    const page = fakePage({ fields: [draft], active: draft });
    page.install();
    const { requestUpdate } = await pwa();

    requestUpdate();
    await tick();
    expect(page.postMessage).not.toHaveBeenCalled();

    // 焦点走了但草稿还在：还是不刷，刷新会把草稿丢掉
    page.doc.activeElement = null;
    page.fireDoc("focusout", { relatedTarget: null });
    await tick();
    expect(page.postMessage).not.toHaveBeenCalled();

    // 草稿清空：这一下就刷
    draft.value = "";
    page.fireDoc("input");
    await vi.waitFor(() => expect(page.postMessage).toHaveBeenCalledWith("skip-waiting"));
  });

  it("焦点落到按钮、链接上先不刷，这一下点击走完才轮得到刷新", async () => {
    const field = { tagName: "TEXTAREA", value: "" };
    const page = fakePage({ fields: [field], active: field });
    page.install();
    const { requestUpdate } = await pwa();

    requestUpdate();
    await tick();
    expect(page.postMessage).not.toHaveBeenCalled(); // 光标在输入框里

    // 点按钮：焦点交给按钮，这一下点击还没走完，先不刷
    const button = { tagName: "BUTTON", value: "" };
    page.doc.activeElement = button;
    page.fireDoc("focusout", { relatedTarget: button });
    await tick();
    expect(page.postMessage).not.toHaveBeenCalled();

    // 点到空处：这一轮交互结束了，可以刷
    page.doc.activeElement = null;
    page.fireDoc("focusout", { relatedTarget: null });
    await vi.waitFor(() => expect(page.postMessage).toHaveBeenCalledWith("skip-waiting"));
  });

  it("回复正在写的时候先等，写完再刷", async () => {
    const page = fakePage();
    page.install();
    store.state = { assistants: [{ busy: true }], assistantTopics: [], groups: [] };
    const { requestUpdate } = await pwa();

    requestUpdate();
    await tick();
    expect(page.postMessage).not.toHaveBeenCalled();

    store.state = { assistants: [{ busy: false }], assistantTopics: [], groups: [] };
    store.listeners.forEach((fn) => fn());
    await vi.waitFor(() => expect(page.postMessage).toHaveBeenCalledWith("skip-waiting"));
  });

  it("页面在后台的时候先等，回到前台再刷", async () => {
    const page = fakePage({ visibility: "hidden" });
    page.install();
    const { requestUpdate } = await pwa();

    requestUpdate();
    await tick();
    expect(page.postMessage).not.toHaveBeenCalled();

    page.doc.visibilityState = "visible";
    page.fireDoc("visibilitychange");
    await vi.waitFor(() => expect(page.postMessage).toHaveBeenCalledWith("skip-waiting"));
  });

  it("回到前台发现服务器上是新构建，也自己更新（手机主屏应用挂好几天的情况）", async () => {
    const page = fakePage({ entry: "/assets/index-A.js", html: `<head><script type="module" crossorigin src="/assets/index-B.js"></script></head>` });
    page.install();
    const { registerServiceWorker } = await pwa();
    registerServiceWorker();
    page.load();
    await tick();

    page.fireDoc("visibilitychange");
    await vi.waitFor(() => expect(page.postMessage).toHaveBeenCalledWith("skip-waiting"));
    expect(page.fetchMock).toHaveBeenCalledWith("/", { cache: "no-store" });
  });

  it("服务器上还是同一份构建：什么都不做", async () => {
    const page = fakePage({ entry: "/assets/index-A.js", html: `<head><script type="module" crossorigin src="/assets/index-A.js"></script></head>` });
    page.install();
    const { registerServiceWorker } = await pwa();
    registerServiceWorker();
    page.load();
    await tick();

    page.fireDoc("visibilitychange");
    await tick();
    expect(page.postMessage).not.toHaveBeenCalled();
    expect(page.reload).not.toHaveBeenCalled();
  });
});

describe("sw.js 通知行为", () => {
  it("不加会话级 tag，即使 payload 含未知 tag 字段也忽略", async () => {
    const { listeners, shown } = loadSw();
    const waitPromises: Promise<unknown>[] = [];
    const push = listeners.get("push")!;

    push({
      data: { json: () => ({ title: "话题 A", body: "第一条", url: "/#/group/g1" }) },
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    });
    push({
      data: { json: () => ({ title: "话题 A", body: "第二条", url: "/#/group/g1", tag: "custom-tag" }) },
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    });
    await Promise.all(waitPromises);

    expect(shown).toHaveLength(2);
    expect(shown[0]?.options).not.toHaveProperty("tag");
    expect(shown[0]?.options).toMatchObject({ body: "第一条", data: { url: "/#/group/g1" } });
    expect(shown[1]?.options).not.toHaveProperty("tag");
    expect(shown[1]?.options).not.toHaveProperty("renotify");
    expect(shown[1]?.options).toMatchObject({ body: "第二条", data: { url: "/#/group/g1" } });
  });

  it("点开通知时清理同 url 旧通知，不影响其他会话通知", async () => {
    const { listeners, existingNotifications, opened } = loadSw();
    const same1 = { data: { url: "/#/group/g1" }, close: vi.fn() };
    const same2 = { data: { url: "/#/group/g1" }, close: vi.fn() };
    const other = { data: { url: "/#/group/g2" }, close: vi.fn() };
    existingNotifications.push(same1, same2, other);

    const clickedClose = vi.fn();
    const waitPromises: Promise<unknown>[] = [];
    listeners.get("notificationclick")!({
      notification: { close: clickedClose, data: { url: "/#/group/g1" } },
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    });
    await Promise.all(waitPromises);

    expect(clickedClose).toHaveBeenCalledTimes(1);
    expect(same1.close).toHaveBeenCalledTimes(1);
    expect(same2.close).toHaveBeenCalledTimes(1);
    expect(other.close).not.toHaveBeenCalled();
    expect(opened).toEqual(["https://hob.example/#/group/g1"]);
  });
});

describe("sw.js 导航防旧缓存 & 桌面端清理 SW", () => {
  it("导航请求使用 cache: no-store 绕过启发式 HTTP 缓存", async () => {
    const fresh = new Response("<html>new</html>", { status: 200 });
    const fetchMock = vi.fn(async () => fresh);
    const cachePut = vi.fn(async () => undefined);
    const { listeners } = loadSw({ fetch: fetchMock, cachePut });
    const responses: Promise<Response>[] = [];

    listeners.get("fetch")!({
      request: { method: "GET", mode: "navigate", url: "https://hob.example/" },
      respondWith: (p: Promise<Response>) => responses.push(p),
    });

    const result = await responses[0]!;
    expect(await result.text()).toBe("<html>new</html>");
    expect(fetchMock).toHaveBeenCalledWith("https://hob.example/", { cache: "no-store", credentials: "same-origin" });
    expect(cachePut).toHaveBeenCalledTimes(1);
  });

  it("桌面客户端不注册 SW，且会注销旧 SW 并清理 hob-shell-* 缓存", async () => {
    const unregister = vi.fn(async () => true);
    const register = vi.fn();
    const deleteCache = vi.fn(async () => true);
    vi.stubGlobal("window", { hobDesktop: {}, addEventListener: vi.fn() });
    vi.stubGlobal("navigator", {
      serviceWorker: {
        register,
        getRegistrations: vi.fn(async () => [{ unregister }]),
      },
    });
    vi.stubGlobal("caches", {
      keys: vi.fn(async () => ["hob-shell-v7", "hob-shell-v8", "hob-share-v1"]),
      delete: deleteCache,
    });
    const { registerServiceWorker } = await pwa();
    registerServiceWorker();
    await Promise.resolve();
    await Promise.resolve();
    expect(register).not.toHaveBeenCalled();
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(deleteCache).toHaveBeenCalledWith("hob-shell-v7");
    expect(deleteCache).toHaveBeenCalledWith("hob-shell-v8");
    expect(deleteCache).not.toHaveBeenCalledWith("hob-share-v1");
  });
});
