import { describe, expect, it, vi } from "vitest";

// 上游 npm 包 hob-bot 的版本提示默认不出现：没存过值时按已静音算，只有用户显式打开过提示（存 "0"）才显示。
// store 在模块加载时读一次 localStorage，所以每个用例都换一份干净的存储再重新导入。

function stubGlobals(storage: Map<string, string>) {
  vi.stubGlobal("location", { search: "", hash: "" });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener: () => undefined }), innerWidth: 1440 });
  vi.stubGlobal("document", { documentElement: { classList: { toggle: () => undefined }, style: {} } });
}

async function freshStore(storage: Map<string, string>) {
  vi.resetModules();
  stubGlobals(storage);
  return import("./store.ts");
}

describe("显示更新提示默认静音", () => {
  it("没存过值时视为已静音", async () => {
    const store = await freshStore(new Map());
    expect(store.getState().updateMuted).toBe(true);
  });

  it("用户显式打开过提示（存了 0）才显示", async () => {
    const store = await freshStore(new Map([["hob.update.muted", "0"]]));
    expect(store.getState().updateMuted).toBe(false);
  });

  it("存了 1 仍然是静音", async () => {
    const store = await freshStore(new Map([["hob.update.muted", "1"]]));
    expect(store.getState().updateMuted).toBe(true);
  });

  it("开关写回本机存储：打开存 0，关掉存 1", async () => {
    const storage = new Map<string, string>();
    const store = await freshStore(storage);
    expect(store.getState().updateMuted).toBe(true);
    // 「显示更新提示」打开 = updateMuted false = 存 "0"
    store.setUpdateMuted(false);
    expect(storage.get("hob.update.muted")).toBe("0");
    expect(store.getState().updateMuted).toBe(false);
    store.setUpdateMuted(true);
    expect(storage.get("hob.update.muted")).toBe("1");
    expect(store.getState().updateMuted).toBe(true);
  });
});
