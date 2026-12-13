import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, createReadStream, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { lstat, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { computeShellCompat, RUNTIME_BUNDLE_PATHS, runtimeBundleName } from "./runtime-compat.mjs";
import { zipDirectory } from "./zip-dir.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const out = fileURLToPath(new URL("../out/", import.meta.url));
const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const { values } = parseArgs({ options: { platform: { type: "string" } } });
const platform = values.platform === undefined ? process.platform : { mac: "darwin", win: "win32" }[values.platform];
if (platform !== "darwin" && platform !== "win32") throw new Error("Expected --platform mac or win");
const shellCompat = computeShellCompat(root, platform);
const runtimeZip = runtimeBundleName(version, shellCompat, platform);

// 顺带打包 ~2.5MB 的纯业务轻包（供壳与依赖未变时应用内秒更）。
const scratch = mkdtempSync(join(tmpdir(), "hob-runtime-pack-"));
try {
  for (const rel of RUNTIME_BUNDLE_PATHS) {
    mkdirSync(dirname(join(scratch, rel)), { recursive: true });
    cpSync(join(root, rel), join(scratch, rel), { recursive: true });
  }
  const dest = join(out, runtimeZip);
  rmSync(dest, { force: true });
  if (platform === "win32") {
    // 纯 node 打包：Windows 本机和在 Linux 上交叉打包都能用（以前只认 powershell.exe）。
    const { files, bytes } = zipDirectory(scratch, dest);
    console.log(`已打包 ${runtimeZip}：${files} 个文件，${bytes} B`);
  } else {
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--norsrc", scratch, dest], { stdio: "inherit" });
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

const names = platform === "win32"
  ? [`Hob-${version}-win-x64-setup.exe`, runtimeZip]
  : [`Hob-${version}-arm64-mac.zip`, `Hob-${version}-arm64.dmg`, runtimeZip];

const lines = [];
for (const name of names) {
  const path = join(out, name);
  const info = await lstat(path);
  if (!info.isFile() || !info.size) throw new Error(`Expected a non-empty release file: ${name}`);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  lines.push(`${hash.digest("hex")}  ${name}\n`);
}
const manifest = join(out, "SHA256SUMS.txt");
await writeFile(manifest + ".tmp", lines.join(""));
await rename(manifest + ".tmp", manifest);
