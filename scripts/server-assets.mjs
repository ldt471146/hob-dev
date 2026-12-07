// 预编译产物（dist/server）里「不是 TS 编译出来的那部分」：清单 + 校验。
//
// 为什么需要它：server/src 里除了 .ts 还有运行时原样加载的文件——.mjs 脚本、随包带的
// .md 提示词（hacker-instructions.md）。tsc 只产出 .js，这些文件得自己复制进 dist/server，
// 漏一个就是启动/首次建助手时 ENOENT。以前只复制 .mjs，hacker-instructions.md 就漏了
// （dev-team.ts 的 seedHacker 读它）。
//
// 所以这里做两件事：
//   1. assetFiles()：列出 server/src 和 shared 下所有「tsc 不会产出」的文件，build 时整批复制；
//   2. checkRuntimeAssets()：扫源码里所有 `new URL("...", import.meta.url)`，把目标解析出来，
//      确认它要么是 tsc 产出的 .ts（会被编译），要么在复制清单里、并且（给了产物目录时）产物里真的有。
//      以后谁再加一个资源文件忘了处理，build 直接报错，不用等运行时崩。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

/** 放运行时资源的两个目录：产物里保持同样的相对路径。 */
export const ASSET_DIRS = ["server/src", "shared"];

/** tsc 自己会产出的扩展名：这些文件不进复制清单，改成检查产物里有没有 .js。 */
const COMPILED = new Set([".ts", ".tsx", ".js", ".jsx", ".map"]);

/** 源码里相对 import.meta.url 取资源的地方。只认字面量，变量拼的路径扫不出来（现在没有）。 */
const RESOURCE_URL = /new URL\(\s*["'`]([^"'`]+)["'`]\s*,\s*import\.meta\.url\s*\)/g;

/** 仓库里由软链提供、不需要复制的目录（dist/server 里 link() 出来）。 */
const LINKED = ["dist/web", "vendor", "node_modules", "server/mcp"];

function slash(path) {
  return path.split(sep).join("/");
}

function inside(root, target) {
  const rel = relative(root, target);
  return Boolean(rel) && !rel.startsWith("..") && !rel.startsWith("/");
}

/** 一个目录下所有文件（递归，跳过 .git 之类的隐藏项）。 */
function walk(dir, root, out) {
  if (!existsSync(dir)) return out;
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.name.startsWith(".")) continue;
    const path = join(dir, item.name);
    if (item.isDirectory()) walk(path, root, out);
    else if (item.isFile()) out.push(slash(relative(root, path)));
  }
  return out;
}

function extOf(path) {
  const match = /\.[^./]+$/.exec(path);
  return match ? match[0].toLowerCase() : "";
}

/** server/src 和 shared 下所有 tsc 不会产出的文件（相对仓库根，用 / 分隔）。 */
export function assetFiles(root) {
  return ASSET_DIRS.flatMap((dir) => walk(join(root, dir), root, [])).filter((rel) => !COMPILED.has(extOf(rel))).sort();
}

/** 源码里所有 `new URL("…", import.meta.url)` 的目标（绝对路径）和出处。 */
export function resourceUrls(root) {
  const found = [];
  for (const rel of ASSET_DIRS.flatMap((dir) => walk(join(root, dir), root, []))) {
    if (![".ts", ".mjs", ".js"].includes(extOf(rel))) continue;
    const source = readFileSync(join(root, rel), "utf8");
    for (const match of source.matchAll(RESOURCE_URL)) {
      const spec = match[1];
      const target = resolve(dirname(join(root, rel)), spec);
      found.push({ file: rel, spec, target, path: inside(root, target) ? slash(relative(root, target)) : "" });
    }
  }
  return found;
}

/**
 * 检查资源有没有漏：每个 import.meta.url 资源都必须有着落。
 * 给了 outDir（预编译产物目录）时，还要确认产物里真的有这个文件。
 * 返回 { assets, checked, issues, warnings }：issues 非空就该让 build 失败。
 */
export function checkRuntimeAssets(root, outDir) {
  const assets = new Set(assetFiles(root));
  const issues = [];
  const warnings = [];
  const checked = [];
  for (const { file, spec, target, path: rel } of resourceUrls(root)) {
    if (!rel) {
      // 指向仓库根本身（plugin-host.ts 把 root 交给插件用）是正常的；再往外就是写错了
      if (target === resolve(root)) {
        checked.push({ file, spec, path: "." });
        continue;
      }
      issues.push(`${file} 引用的 ${spec} 指到了仓库外面：${target}`);
      continue;
    }
    checked.push({ file, spec, path: rel });
    if (!existsSync(target)) {
      // dist/web 是 vite 的产物，单独跑 build:server 时可能还没构建，只警告
      if (rel.startsWith("dist/web")) warnings.push(`${file} 引用的 ${spec} 还不存在（先跑 vite build）`);
      else issues.push(`${file} 引用的 ${spec} 不存在：${rel}`);
      continue;
    }
    if (LINKED.some((dir) => rel === dir || rel.startsWith(`${dir}/`))) {
      // 软链提供：产物里 link() 出来，不复制
      if (outDir && !existsSync(join(outDir, rel))) issues.push(`产物里没有软链 ${rel}（${file} 要用）`);
      continue;
    }
    if (ASSET_DIRS.some((dir) => rel === dir || rel.startsWith(`${dir}/`))) {
      if (COMPILED.has(extOf(rel))) {
        // tsc 编译出来的模块：产物里对应 .js（或原样复制的 .mjs）
        const built = join(outDir ?? root, rel.replace(/\.(ts|tsx)$/, ".js"));
        if (outDir && !existsSync(built)) issues.push(`${file} 引用的 ${spec} 没有编译进产物：${rel}`);
        continue;
      }
      if (!assets.has(rel)) issues.push(`${file} 引用的 ${spec} 不在资源清单里：${rel}`);
      if (outDir && !existsSync(join(outDir, rel))) issues.push(`产物里缺资源 ${rel}（${file} 要用）`);
      continue;
    }
    // 仓库根上的文件（package.json 之类）：build 里单独复制或本来就该在
    if (outDir && !existsSync(join(outDir, rel))) issues.push(`产物里缺 ${rel}（${file} 要用）`);
  }
  if (outDir) {
    for (const rel of assets) if (!existsSync(join(outDir, rel))) issues.push(`产物里缺资源 ${rel}`);
  }
  return { assets: [...assets], checked, issues, warnings };
}
