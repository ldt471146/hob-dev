// 预编译产物的资源清单：server/src、shared 里 tsc 不会产出的文件（.mjs 脚本、随包带的 .md）
// 必须被 build 复制，而且源码里每个 `new URL("…", import.meta.url)` 都要有着落。
// 这里直接拿 scripts/server-assets.mjs 的同一套逻辑跑真实仓库，以后谁加了资源忘了处理，测试先红。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ASSET_DIRS, assetFiles, checkRuntimeAssets, resourceUrls } from "../../scripts/server-assets.mjs";

const root = resolve(fileURLToPath(new URL("../../", import.meta.url)));

describe("预编译产物：运行时资源", () => {
  it("仓库里的 import.meta.url 资源都在清单里、源码里都存在", () => {
    const { assets, checked, issues } = checkRuntimeAssets(root);
    expect(issues).toEqual([]);
    // 至少这两类要覆盖到：随包带的 .md、原样加载的 .mjs
    expect(assets).toContain("server/src/hacker-instructions.md");
    expect(assets).toContain("server/src/lore-entry.mjs");
    expect(checked.map((item) => item.path)).toContain("server/src/hacker-instructions.md");
    // 清单只装 tsc 不会产出的文件：.ts 一个都不该在里面
    expect(assets.filter((rel) => rel.endsWith(".ts"))).toEqual([]);
    // 清单里的都在 server/src 或 shared 下
    for (const rel of assets) expect(ASSET_DIRS.some((dir) => rel.startsWith(`${dir}/`))).toBe(true);
  });

  it("源码里引用了不存在的资源会报出来", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-assets-"));
    try {
      mkdirSync(join(home, "server/src"), { recursive: true });
      mkdirSync(join(home, "shared"), { recursive: true });
      writeFileSync(join(home, "server/src/ok.md"), "# 说明\n");
      writeFileSync(join(home, "server/src/reader.ts"), [
        'const good = new URL("./ok.md", import.meta.url);',
        'const missing = new URL("./missing.md", import.meta.url);',
        'const outside = new URL("../../../outside.md", import.meta.url);',
      ].join("\n"));
      const result = checkRuntimeAssets(home);
      expect(result.assets).toEqual(["server/src/ok.md"]);
      expect(result.checked.map((item) => item.spec).sort()).toEqual(["./missing.md", "./ok.md"]);
      expect(result.checked.map((item) => item.path)).toEqual(["server/src/ok.md", "server/src/missing.md"]);
      expect(result.issues.join("\n")).toContain("server/src/missing.md");
      expect(result.issues.join("\n")).toContain("仓库外面");
      expect(result.issues.join("\n")).not.toContain("server/src/ok.md");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("产物目录缺了资源会报出来", () => {
    const home = mkdtempSync(join(tmpdir(), "hob-assets-"));
    try {
      mkdirSync(join(home, "server/src"), { recursive: true });
      mkdirSync(join(home, "shared"), { recursive: true });
      writeFileSync(join(home, "server/src/notes.md"), "# 笔记\n");
      writeFileSync(join(home, "server/src/reader.ts"), 'new URL("./notes.md", import.meta.url);\n');
      const out = join(home, "dist/server");
      mkdirSync(join(out, "server/src"), { recursive: true });
      expect(checkRuntimeAssets(home, out).issues.join("\n")).toContain("产物里缺资源 server/src/notes.md");
      writeFileSync(join(out, "server/src/notes.md"), "# 笔记\n");
      expect(checkRuntimeAssets(home, out).issues).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("清单覆盖 server/src 和 shared 下所有非 TS 文件", () => {
    const { assets } = checkRuntimeAssets(root);
    expect(assets.length).toBeGreaterThan(0);
    for (const rel of assets) {
      expect([".ts", ".tsx", ".js", ".jsx", ".map"]).not.toContain(rel.slice(rel.lastIndexOf(".")));
    }
    // 清单就是两个目录下所有非 TS 文件（不多不少），源码里引用到的资源自然都在里面
    expect(assetFiles(root)).toEqual(assets);
    const referenced = resourceUrls(root).map((item) => item.path).filter((path) => path.startsWith("server/src/") || path.startsWith("shared/"));
    expect(referenced.filter((path) => !path.endsWith(".ts")).every((path) => assets.includes(path))).toBe(true);
  });
});
