import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupUpgradeLeftovers, DEFAULT_KEEP_LOCALES } from "../src/cleanup.ts";

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "hob-cleanup-test-"));
  dirs.push(dir);
  return dir;
}
function put(path: string, content = "x"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("桌面端升级残留清理", () => {
  it("只保留当前热更新 runtime，删旧 runtime、过期下载缓存和临时文件，不碰用户数据", () => {
    const userData = temp();
    const keep = join(userData, "runtime-updates", "v1.24.3-current");
    const oldRuntime = put(join(userData, "runtime-updates", "v1.24.2-old", "package.json"), "old");
    const crashedRuntime = put(join(userData, "runtime-updates", "v1.24.4-crashed", "package.json"), "crashed");
    put(join(keep, "package.json"), "current");
    const oldInstaller = put(join(userData, "updates", "Hob-1.24.2-win-x64-setup.exe"), "installer");
    const part = put(join(userData, "updates", "Hob-1.24.3-win-x64-runtime-abc.zip.part"), "part");
    const staleZip = put(join(userData, "updates", "Hob-1.24.3-win-x64-runtime-abc.zip"), "zip");
    const staging = put(join(userData, "updates", "staging-123", "Hob.app", "Info.plist"), "staging");
    const unrelated = put(join(userData, "updates", "notes.txt"), "keep");
    const tmpActive = put(join(userData, "active-runtime.json.tmp"), "tmp");
    const tmpWindow = put(join(userData, "window-state.json.tmp"), "tmp");

    const userFiles = [
      put(join(userData, "window-state.json"), "{}"),
      put(join(userData, "desktop-prefs.json"), "{}"),
      put(join(userData, "active-runtime.json"), JSON.stringify({ version: "1.24.3", root: keep, shellCompat: "abc" })),
      put(join(userData, "user-file.txt"), "user"),
      put(join(userData, "assistants", "a-1", "profile.json"), "{}"),
      put(join(userData, "logs", "backend.log"), "log"),
      put(join(userData, ".hob", "system", "config.json"), "{}"),
    ];

    const result = cleanupUpgradeLeftovers(userData, { keepRuntimeRoot: keep, platform: "win32" });
    expect(result.errors).toEqual([]);
    expect(existsSync(keep)).toBe(true);
    for (const path of [oldRuntime, crashedRuntime, oldInstaller, part, staleZip, staging, tmpActive, tmpWindow]) {
      expect(existsSync(path), path).toBe(false);
    }
    expect(existsSync(join(userData, "runtime-updates", "v1.24.2-old"))).toBe(false);
    for (const path of [unrelated, ...userFiles]) expect(existsSync(path), path).toBe(true);
    expect(result.removed).toContain(oldInstaller);
    expect(result.freedBytes).toBeGreaterThan(0);
  });

  it("没有正在使用的热更新目录时，runtime-updates 下的目录全部清掉", () => {
    const userData = temp();
    const oldRuntime = put(join(userData, "runtime-updates", "v1.24.2-old", "a"), "x");
    const result = cleanupUpgradeLeftovers(userData);
    expect(result.errors).toEqual([]);
    expect(existsSync(oldRuntime)).toBe(false);
    expect(existsSync(join(userData, "runtime-updates", "v1.24.2-old"))).toBe(false);
  });

  it("按 runtime-manifest.json 删掉安装目录 runtime 里上一版留下的旧文件并清空目录", () => {
    const userData = temp();
    const resources = temp();
    const runtime = join(resources, "runtime");
    const kept = [
      put(join(runtime, "package.json"), "{}"),
      put(join(runtime, "keep", "a.js"), "a"),
      put(join(runtime, "node_modules", "pkg", "index.js"), "pkg"),
    ];
    const stale = [
      put(join(runtime, "old", "b.js"), "old"),
      put(join(runtime, "node_modules", "dead", "index.js"), "dead"),
      put(join(runtime, "node_modules", "pkg", "README.md"), "doc"),
    ];
    const manifestPath = put(join(resources, "runtime-manifest.json"), JSON.stringify({
      version: "1.24.3",
      files: ["package.json", "keep/a.js", "node_modules/pkg/index.js"],
    }));
    const result = cleanupUpgradeLeftovers(userData, { bundledRuntime: { root: runtime, manifestPath } });
    expect(result.errors).toEqual([]);
    for (const path of kept) expect(existsSync(path), path).toBe(true);
    for (const path of stale) expect(existsSync(path), path).toBe(false);
    expect(existsSync(join(runtime, "old"))).toBe(false);
    expect(existsSync(join(runtime, "node_modules", "dead"))).toBe(false);
    // 保留的目录还在
    expect(existsSync(join(runtime, "keep"))).toBe(true);
    expect(readFileSync(join(runtime, "package.json"), "utf8")).toBe("{}");
  });

  it("清单无效时不删任何 runtime 文件，只记一条错误", () => {
    const userData = temp();
    const resources = temp();
    const runtime = join(resources, "runtime");
    const stale = put(join(runtime, "old.js"), "old");
    const manifestPath = put(join(resources, "runtime-manifest.json"), JSON.stringify({ files: ["keep.js"] }));
    const result = cleanupUpgradeLeftovers(userData, { bundledRuntime: { root: runtime, manifestPath } });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("bundled-runtime");
    expect(existsSync(stale)).toBe(true);
  });

  it("Windows 安装目录只留配置的语言包，其他平台不动 locales", () => {
    const userData = temp();
    const installDir = temp();
    const locales = join(installDir, "locales");
    for (const name of [...DEFAULT_KEEP_LOCALES, "fr", "de"]) put(join(locales, `${name}.pak`), name);
    const readme = put(join(locales, "README.txt"), "readme");

    cleanupUpgradeLeftovers(userData, { platform: "darwin", installDir });
    expect(existsSync(join(locales, "fr.pak"))).toBe(true);

    const result = cleanupUpgradeLeftovers(userData, { platform: "win32", installDir });
    expect(result.errors).toEqual([]);
    for (const name of DEFAULT_KEEP_LOCALES) expect(existsSync(join(locales, `${name}.pak`))).toBe(true);
    expect(existsSync(join(locales, "fr.pak"))).toBe(false);
    expect(existsSync(join(locales, "de.pak"))).toBe(false);
    expect(existsSync(readme)).toBe(true);
  });

  it("单项清理失败不影响其他项", () => {
    const userData = temp();
    const stale = put(join(userData, "runtime-updates", "v1.24.2-old", "a"), "x");
    // 清单不存在 → bundled-runtime 报错，但 runtime-updates 照样清理
    const result = cleanupUpgradeLeftovers(userData, { bundledRuntime: { root: temp(), manifestPath: join(temp(), "missing.json") } });
    expect(result.errors.some((line) => line.startsWith("bundled-runtime:"))).toBe(true);
    expect(existsSync(stale)).toBe(false);
  });
});

describe("运行时清单与清理的约定", () => {
  it("stage-runtime 写出的清单能被启动清理直接用来删旧文件", async () => {
    const { writeRuntimeManifest } = await import("../scripts/stage-runtime.mjs");
    const userData = temp();
    const resources = temp();
    const runtime = join(resources, "runtime");
    put(join(runtime, "package.json"), "{}");
    put(join(runtime, "bin", "node.cmd"), "@echo off");
    put(join(runtime, "node_modules", "pkg", "index.js"), "pkg");
    const manifestPath = writeRuntimeManifest(resources, runtime, "1.24.4");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version: string; files: string[] };
    expect(manifest.version).toBe("1.24.4");
    expect(manifest.files).toEqual(["bin/node.cmd", "node_modules/pkg/index.js", "package.json"]);

    // 模拟 1.24.3 覆盖安装后留下的旧文件
    const stale = put(join(runtime, "node_modules", "dead", "index.js"), "dead");
    const result = cleanupUpgradeLeftovers(userData, { bundledRuntime: { root: runtime, manifestPath } });
    expect(result.errors).toEqual([]);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(join(runtime, "node_modules", "pkg", "index.js"))).toBe(true);
  });

  it("1.24.4 归档布局的清单（只有 runtime.tar.zst + shell-compat.json）同样有效", async () => {
    const { writeRuntimeManifest } = await import("../scripts/stage-runtime.mjs");
    const userData = temp();
    const resources = temp();
    const runtime = join(resources, "runtime");
    put(join(runtime, "runtime.tar.zst"), "archive");
    put(join(runtime, "shell-compat.json"), "{}");
    const manifestPath = writeRuntimeManifest(resources, runtime, "1.24.4");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { version: string; files: string[] };
    expect(manifest.files).toEqual(["runtime.tar.zst", "shell-compat.json"]);

    // 安装目录里若残留上一版的旧文件，启动时按清单删掉，归档和元数据保留
    const stale = put(join(runtime, "old", "package.json"), "old");
    const result = cleanupUpgradeLeftovers(userData, { bundledRuntime: { root: runtime, manifestPath } });
    expect(result.errors).toEqual([]);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(join(runtime, "old"))).toBe(false);
    expect(existsSync(join(runtime, "runtime.tar.zst"))).toBe(true);
    expect(existsSync(join(runtime, "shell-compat.json"))).toBe(true);
  });
});
