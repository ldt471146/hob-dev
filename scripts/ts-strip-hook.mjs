// 给预编译产物（dist/server）用的最小 node 加载钩子：只做一件事——
// 让 node 能 import node_modules 里的 .ts 文件。
//
// 为什么需要它：`@juicesharp/rpiv-web-tools` 的 providers 只发 .ts（`providers/factory.ts` 等），
// server/src/search.ts、deepseek-search.ts 直接 import 它们。node 22 的类型擦除明确拒绝
// node_modules 下的 .ts（ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING），`--experimental-strip-types`
// 和 `--experimental-transform-types` 都不放宽这条。以前是 tsx 的 loader 顺手处理掉的。
//
// 这里不用 tsx，也不用 esbuild：node 自带 module.stripTypeScriptTypes()，十几行就够了。
// 只拦 node_modules 下的 .ts，Hob 自己的代码全部是 tsc 预编译好的 .js，不经过这里。
//
// 用法：node --import ./scripts/ts-strip-hook.mjs dist/server/server/src/boot.js
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

// stripTypeScriptTypes 是实验特性，第一次调用会打一条 ExperimentalWarning。只屏蔽这一条，
// 别的实验特性告警照旧（不靠 --disable-warning=ExperimentalWarning 全局关掉）。
const emitWarning = process.emitWarning;
let muting = false;
process.emitWarning = function patched(warning, ...rest) {
  const text = typeof warning === "string" ? warning : warning?.message ?? "";
  const code = typeof rest[0] === "object" && rest[0] ? rest[0].code : rest[0];
  if (muting && code === "ExperimentalWarning" && text.includes("stripTypeScriptTypes")) return;
  return emitWarning.call(process, warning, ...rest);
};

function strip(source) {
  muting = true;
  try {
    return stripTypeScriptTypes(source, { mode: "transform" });
  } finally {
    muting = false;
  }
}

registerHooks({
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".ts") && fileURLToPath(url).includes("/node_modules/")) {
      return { format: "module", source: strip(readFileSync(fileURLToPath(url), "utf8")), shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
