import { afterEach, describe, expect, it } from "vitest";
import type { AboutInfo } from "../../shared/types.ts";
import { setLocale } from "../../shared/i18n.ts";
import { createApp } from "../src/http.ts";
import { isUnderOneDrive, oneDriveWarning } from "../src/home-warning.ts";
import { makeHob } from "./helpers.ts";

afterEach(() => setLocale("zh-CN"));

describe("OneDrive 数据目录提示", () => {
  it("按路径分段和 OneDrive 环境变量识别同步目录", () => {
    expect(isUnderOneDrive("C:\\Users\\me\\OneDrive\\hob", {})).toBe(true);
    expect(isUnderOneDrive("C:\\Users\\me\\OneDrive - Personal\\hob", {})).toBe(true);
    expect(isUnderOneDrive("C:\\Users\\me\\.hob", {})).toBe(false);
    // 不能把 OneDriveBackup 这类前缀相同的目录当成 OneDrive
    expect(isUnderOneDrive("C:\\Users\\me\\OneDriveBackup\\.hob", {})).toBe(false);
    expect(isUnderOneDrive("C:\\Users\\me\\sync\\hob", { OneDrive: "C:\\Users\\me\\sync" })).toBe(true);
    expect(isUnderOneDrive("C:\\Users\\me\\sync2\\hob", { OneDrive: "C:\\Users\\me\\sync" })).toBe(false);
  });

  it("提示文案按界面语言", () => {
    expect(oneDriveWarning("C:\\Users\\me\\.hob")).toBeUndefined();
    expect(oneDriveWarning("C:\\Users\\me\\OneDrive\\hob")).toContain("OneDrive");
    setLocale("en");
    const english = oneDriveWarning("C:\\Users\\me\\OneDrive\\hob");
    expect(english).toContain("OneDrive");
    expect(english).not.toContain("数据目录");
  });

  it("/api/about 在数据目录位于 OneDrive 时带上 homeWarning", async () => {
    const hob = makeHob();
    try {
      const app = createApp(hob.runtime, { home: "C:\\Users\\me\\OneDrive\\hob" });
      const login = await app.request("/api/login", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "test" }),
      });
      const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
      const about = await (await app.request("/api/about", { headers: { cookie } })).json() as AboutInfo;
      expect(about.homeWarning).toContain("OneDrive");

      const normal = createApp(hob.runtime, { home: "C:\\Users\\me\\.hob" });
      const plain = await (await normal.request("/api/about", { headers: { cookie } })).json() as AboutInfo;
      expect(plain.homeWarning).toBeUndefined();
    } finally { hob.close(); }
  });
});
