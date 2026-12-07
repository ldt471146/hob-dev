// 把服务端 TypeScript 预编译成 JS，产出可以直接 `node` 跑的 dist/server。
//
// 用法：
//   node scripts/build-server.mjs          # 编译 + 铺好运行时目录
//   node scripts/build-server.mjs --clean  # 只清空 dist/server
//
// 产物结构（dist/server 是「运行时根」，它下面的相对路径和仓库根一一对应）：
//   dist/server/server/src/*.js        server/src 的编译结果（入口 boot.js）
//   dist/server/server/src/*.mjs       原样拷贝的运行时脚本（lore-entry.mjs 等）
//   dist/server/server/src/*.md        随包带的提示词（hacker-instructions.md）
//   dist/server/shared/*.js            shared 的编译结果
//   dist/server/package.json           仓库 package.json 的拷贝（update-check 读版本号）
//   dist/server/dist/web               软链 → 仓库 dist/web（前端产物）
//   dist/server/vendor                 软链 → 仓库 vendor
//   dist/server/node_modules           软链 → 仓库 node_modules
//   dist/server/server/mcp             软链 → 仓库 server/mcp
//
// 为什么保持这个深度：服务端代码里有十几处 `new URL("../../…", import.meta.url)`
// 是相对**仓库根**取路径的（dist/web、package.json、vendor、server/mcp、node_modules）。
// 编译产物的 `../../` 必须仍然指向仓库根，所以 boot.js 落在 dist/server/server/src/
// 与源码 server/src/ 同深度，dist/server 里再摆好这些资源的软链。
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, copyFileSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assetFiles, checkRuntimeAssets } from "./server-assets.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "dist/server");
const entry = join(out, "server/src/boot.js");

function isLink(at) {
  try {
    return lstatSync(at).isSymbolicLink();
  } catch {
    return false;
  }
}

/** 软链（相对目标，跟着仓库搬家也能用）。已经存在就换掉。 */
function link(target, at) {
  const from = dirname(at);
  const rel = relative(from, join(root, target)) || ".";
  mkdirSync(from, { recursive: true });
  if (existsSync(at) || isLink(at)) {
    // 已经是个软链/文件就只删自己，别顺着链接把真目录删了
    if (isLink(at) || !lstatSync(at).isDirectory()) unlinkSync(at);
    else rmSync(at, { recursive: true, force: true });
  }
  symlinkSync(rel, at, "dir");
}

function main() {
  rmSync(out, { recursive: true, force: true });
  if (process.argv.includes("--clean")) {
    console.log(`已清空 ${relative(root, out)}`);
    return;
  }

  const tsc = join(root, "node_modules/typescript/bin/tsc");
  if (!existsSync(tsc)) throw new Error("找不到 node_modules/typescript，先 npm install");
  const started = Date.now();
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.server.json"], { cwd: root, stdio: "inherit" });
  const compiledMs = Date.now() - started;

  if (!existsSync(entry)) throw new Error(`编译没产出入口 ${relative(root, entry)}`);

  // 运行时资源不是 TS，不会被 tsc 带走：.mjs 脚本（lore-entry.mjs 是相对自身目录加载的，必须同目录）、
  // 随包带的 .md 提示词（hacker-instructions.md）。清单由 scripts/server-assets.mjs 算，下面还会校验一遍。
  for (const rel of assetFiles(root)) {
    const to = join(out, rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(root, rel), to);
  }
  copyFileSync(join(root, "package.json"), join(out, "package.json"));

  if (!existsSync(join(root, "dist/web/index.html"))) console.warn("警告：dist/web 还没构建，先跑 vite build，否则 / 打不开");
  link("dist/web", join(out, "dist/web"));
  link("vendor", join(out, "vendor"));
  link("node_modules", join(out, "node_modules"));
  link("server/mcp", join(out, "server/mcp"));

  // 资源校验：源码里每个 `new URL("…", import.meta.url)` 都要在产物里有着落，漏一个就失败
  const { checked, issues, warnings } = checkRuntimeAssets(root, out);
  for (const warning of warnings) console.warn(`警告：${warning}`);
  if (issues.length) {
    for (const issue of issues) console.error(`资源缺失：${issue}`);
    throw new Error(`预编译产物缺少 ${issues.length} 个运行时资源，先补上再启动`);
  }

  let files = 0;
  let bytes = 0;
  const walk = (dir) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) walk(path);
      else { files += 1; bytes += statSync(path).size; }
    }
  };
  walk(out);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  console.log(`服务端已预编译：${relative(root, entry)}（${files} 个文件，${(bytes / 1048576).toFixed(1)} MiB，tsc ${(compiledMs / 1000).toFixed(1)}s）`);
  console.log(`运行时资源：${checked.length} 处 import.meta.url 引用都已在产物里`);
  console.log(`启动：node ${relative(root, entry)}   # v${pkg.version}`);
}

main();
