// 给打包后的 resources/runtime 瘦身：删掉运行时用不到的类型声明、源码映射、文档、
// 测试与示例，以及非目标平台的预编译产物。只做「删」，不改任何会被加载的入口。
//
// 判断依据（2026-12 实测 1.24.2 包）：
// - .d.ts/.d.mts/.d.cts 只给 TypeScript 编译器看，Node 运行时不加载；
// - .map 只在调试堆栈时用，缺了不影响运行；
// - 包根目录下的 README/CHANGELOG/docs/examples/test 不会被 require；pi 自己的文档
//   路径会出现在 system prompt 里，按 KEEP_DOCS 例外保留；
// - 注意只删「包根目录」下的这些目录：yaml 的运行时模块就在 dist/doc/ 里，按名字
//   全局删会把 dist/doc/directives.js 一起删掉（2026-12-14 冒烟实测踩到）；
// - sharp 在 win32-x64 上加载 @img/sharp-win32-x64，wasm32 只是兜底；
// - pi-tui 只加载当前平台的 native prebuild；tsx/esbuild 只给 `--import tsx` 兜底用。
import { readdirSync, rmSync, statSync } from "node:fs";
import { join, posix } from "node:path";

const DECLARATION = /\.d\.(ts|mts|cts)$/i;
const SOURCE_MAP = /\.map$/i;
const MARKDOWN = /\.(md|markdown)$/i;
const JUNK_FILES = new Set([
  ".eslintrc", ".eslintrc.js", ".eslintrc.cjs", ".eslintrc.json", ".eslintrc.yml",
  ".nycrc", ".nycrc.json", ".prettierrc", ".prettierrc.json", ".prettierignore",
  ".editorconfig", ".travis.yml", ".gitignore", ".npmignore", ".npmrc", ".babelrc",
  ".flowconfig", "tsconfig.json", ".gitattributes", ".attw.json", ".size-limit.json",
]);
// 只在包根目录下按名字删。
const JUNK_DIRS = new Set([
  "test", "tests", "__tests__", "__snapshots__", "docs", "doc", "examples", "example",
  "benchmark", "benchmarks", "coverage", ".github", ".vscode", ".circleci", ".devcontainer",
]);
// pi 的 system prompt 会告诉模型去这些路径读文档/示例，删了会让模型读到不存在的文件。
const KEEP_DOCS = new Set([
  "node_modules/@earendil-works/pi-coding-agent/docs",
  "node_modules/@earendil-works/pi-coding-agent/examples",
]);
const KEEP_FILES = new Set([
  "node_modules/@earendil-works/pi-coding-agent/README.md",
]);
const PACKAGE_ROOT = /^node_modules\/(?:@[^/]+\/)?[^/]+$/;

export function pruneRuntime(root, { platform = "win32", log = () => {} } = {}) {
  let files = 0;
  let bytes = 0;
  const remove = (path) => {
    let stat;
    try { stat = statSync(path); } catch { return; }
    if (stat.isDirectory()) {
      let size = 0;
      for (const name of readdirSync(path)) {
        const child = join(path, name);
        const childStat = statSync(child);
        size += childStat.isDirectory() ? dirSize(child) : childStat.size;
      }
      files += 1;
      bytes += size;
      rmSync(path, { recursive: true, force: true });
    } else {
      files += 1;
      bytes += stat.size;
      rmSync(path, { force: true });
    }
  };

  const walk = (dir, rel) => {
    const atPackageRoot = PACKAGE_ROOT.test(rel);
    const inNodeModules = rel === "node_modules" || rel.startsWith("node_modules/");
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const childRel = rel ? posix.join(rel, name) : name;
      const stat = statSync(path);
      if (stat.isDirectory()) {
        if (atPackageRoot && JUNK_DIRS.has(name) && !KEEP_DOCS.has(childRel)) { remove(path); continue; }
        walk(path, childRel);
        continue;
      }
      // 只清 node_modules 里的包内杂项；runtime 根下的 server/src/hacker-instructions.md 等是运行时资源。
      if (!inNodeModules) continue;
      if (KEEP_FILES.has(childRel)) continue;
      if (DECLARATION.test(name) || SOURCE_MAP.test(name) || MARKDOWN.test(name) || JUNK_FILES.has(name)) remove(path);
    }
  };

  walk(root, "");

  // 非目标平台的预编译产物 / 可选二进制。
  const platformDrops = [
    "node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe",
    "node_modules/@anthropic-ai/claude-agent-sdk-win32-arm64/claude.exe",
    "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude",
    "node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64/claude",
    "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude",
    "node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64-musl/claude",
    "node_modules/@anthropic-ai/claude-agent-sdk-darwin-x64/claude",
    "node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude",
    "node_modules/@img/sharp-wasm32",
    "node_modules/.bin",
    // 只给类型检查用的包，运行时不会被 require。
    "node_modules/@types",
    // 桌面端只跑预编译好的 backend.mjs / server-main.mjs；`--import tsx` 只给缺
    // server-main.mjs 的旧热运行时兜底，桌面包里用不到（npm 包的 `hob` 命令仍然要 tsx，
    // 所以它保留在 dependencies，只在这里剔掉）。
    "node_modules/tsx",
    "node_modules/esbuild",
    "node_modules/@esbuild",
  ];
  if (platform === "win32") platformDrops.push("node_modules/@earendil-works/pi-tui/native/darwin", "node_modules/@earendil-works/pi-tui/native/linux");
  if (platform === "linux") platformDrops.push("node_modules/@earendil-works/pi-tui/native/darwin", "node_modules/@earendil-works/pi-tui/native/win32");
  if (platform === "darwin") platformDrops.push("node_modules/@earendil-works/pi-tui/native/linux", "node_modules/@earendil-works/pi-tui/native/win32");
  for (const rel of platformDrops) {
    const path = join(root, ...rel.split("/"));
    try { statSync(path); } catch { continue; }
    remove(path);
  }

  // 空目录（npm 为被 --omit=dev 跳过的包留下的壳）一并清掉。
  const pruneEmpty = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (!statSync(path).isDirectory()) continue;
      pruneEmpty(path);
      if (readdirSync(path).length === 0) rmSync(path, { recursive: true, force: true });
    }
  };
  pruneEmpty(join(root, "node_modules"));

  log(`prune-runtime: 删除 ${files} 个文件/目录，约 ${(bytes / 1024 / 1024).toFixed(1)} MB`);
  return { files, bytes };
}

function dirSize(dir) {
  let size = 0;
  for (const name of readdirSync(dir)) {
    const stat = statSync(join(dir, name));
    size += stat.isDirectory() ? dirSize(join(dir, name)) : stat.size;
  }
  return size;
}
