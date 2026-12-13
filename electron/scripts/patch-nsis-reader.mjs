// electron-builder 26 在非 Windows 主机上打 NSIS 包时，会调用 wine 跑一次安装器 stub，从里面生成卸载器
// （app-builder-lib/out/targets/nsis/NsisTarget.js 的 computeScriptAndSignUninstaller）。Linux 上通常没有
// wine，32 位安装器也跑不了；而 electron-builder 自己在 macOS Catalina+ 上用的是纯 JS 的 UninstallerReader
// （直接从安装器数据段里抽出卸载器字节），不需要任何外部程序。
//
// 这个脚本给那份 NsisTarget.js 加一个 `HOB_NSIS_USE_READER=1` 分支，走 UninstallerReader，wine 保留为 fallback。
// 幂等：已打过就跳过；`npm ci --prefix electron` 会把 node_modules 还原成未打补丁的样子，重新打包前再跑一次。
//
// 用法：node scripts/patch-nsis-reader.mjs [--check]
//   --check  只报告状态，不写文件（未打补丁时退出码 1）
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const electronRoot = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(join(electronRoot, "package.json"));
const check = process.argv.includes("--check");
const MARKER = "HOB_NSIS_USE_READER";
const WINE = "const wineVm = new WineVm_1.WineVmManager(";

let file;
try {
  file = require.resolve("app-builder-lib/out/targets/nsis/NsisTarget.js");
} catch {
  console.error("找不到 app-builder-lib：先在 electron/ 里跑 npm ci。");
  process.exit(1);
}

const source = readFileSync(file, "utf8");
if (source.includes(MARKER)) {
  console.log(`已打过补丁：${file}`);
  process.exit(0);
}
if (check) {
  console.error(`未打补丁：${file}（用 node scripts/patch-nsis-reader.mjs 打上）`);
  process.exit(1);
}

const wineAt = source.indexOf(WINE);
if (wineAt < 0) {
  console.error(`补丁失败：${file} 里找不到生成卸载器的 wine 分支，electron-builder 版本可能变了。`);
  process.exit(1);
}
const elseAt = source.lastIndexOf("else {", wineAt);
if (elseAt < 0 || !/^\s*$/.test(source.slice(elseAt + "else {".length, wineAt))) {
  console.error(`补丁失败：${file} 里 wine 分支的形状和预期不一致，没有改动任何文件。`);
  process.exit(1);
}
const lineStart = source.lastIndexOf("\n", elseAt) + 1;
const indent = source.slice(lineStart, elseAt);
if (indent.trim()) {
  console.error(`补丁失败：${file} 里 wine 分支的缩进无法识别，没有改动任何文件。`);
  process.exit(1);
}
const branch = [
  `${indent}else if (process.env.${MARKER} === "1") {`,
  `${indent}    await nsisUtil_1.UninstallerReader.exec(installerPath, uninstallerPath);`,
  `${indent}}`,
  "",
].join("\n");
const patched = source.slice(0, lineStart) + branch + source.slice(lineStart);
if (!patched.includes("nsisUtil_1.UninstallerReader.exec(installerPath, uninstallerPath)")) {
  console.error("补丁失败：写入前自检没有通过，没有改动任何文件。");
  process.exit(1);
}
writeFileSync(file, patched);
const verify = readFileSync(file, "utf8");
if (!verify.includes(MARKER) || verify.length !== source.length + branch.length) {
  console.error("补丁失败：写入后自检没有通过。");
  process.exit(1);
}
console.log(`已打补丁：${file}`);
console.log(`打包时设 ${MARKER}=1 走纯 JS 的 UninstallerReader，不需要 wine；npm ci 会还原这个文件。`);
console.log(`还原：npm ci --prefix ${electronRoot}`);
