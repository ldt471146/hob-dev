// Keep the npm layout on disk: SDK executables, plugins and Playwright resolve siblings at runtime.
import { execFileSync, execSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { computeShellCompat, RUNTIME_BUNDLE_PATHS } from "./runtime-compat.mjs";
import { pruneRuntime } from "./prune-runtime.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

export function listRuntimeFiles(dir, base = dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listRuntimeFiles(path, base));
    else files.push(relative(base, path).split(sep).join("/"));
  }
  return files.sort();
}

/** 写出 resources/runtime-manifest.json；桌面端启动时按它删掉安装目录里上一版多出来的文件。 */
export function writeRuntimeManifest(resourcesDir, stage, version) {
  const manifestPath = join(resourcesDir, "runtime-manifest.json");
  writeFileSync(manifestPath, JSON.stringify({ version, files: listRuntimeFiles(stage) }, null, 2) + "\n");
  return manifestPath;
}
// electron-builder filters nested node_modules in extraResources. Install directly
// in the final resources directory to preserve all production files and symlinks.
export default function stageRuntime({ appOutDir, packager }) {
  const stage = join(packager.getResourcesDir(appOutDir), "runtime");
  // Cross-building (for example a Windows package on Linux) must stage the target platform's
  // files: `bin/node.cmd` and the win-x64 shell fingerprint, not the build host's.
  const targetPlatform = packager.platform.nodeName;
  mkdirSync(stage, { recursive: true });
  for (const path of [...RUNTIME_BUNDLE_PATHS, "package-lock.json"]) {
    mkdirSync(dirname(join(stage, path)), { recursive: true });
    cpSync(join(root, path), join(stage, path), { recursive: true });
  }
  execSync("npm ci --omit=dev --no-audit --no-fund --prefer-offline", { cwd: stage, stdio: "inherit" });
  pruneRuntime(stage, { platform: targetPlatform, log: message => console.log(message) });

  unlinkSync(join(stage, "package-lock.json"));
  writeFileSync(join(stage, "shell-compat.json"), JSON.stringify({
    shellCompat: computeShellCompat(root, targetPlatform),
    version: packager.appInfo.version,
  }, null, 2) + "\n");

  // Built-in MCP plugins invoke "node" via PATH even when no system Node is installed.
  mkdirSync(join(stage, "bin"), { recursive: true });
  if (targetPlatform === "win32") {
    writeFileSync(join(stage, "bin/node.cmd"), '@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"%~dp0..\\..\\..\\Hob.exe" %*\r\n');
  } else {
    writeFileSync(join(stage, "bin/node"), '#!/bin/sh\nexec env ELECTRON_RUN_AS_NODE=1 "$(dirname "$0")/../../../MacOS/Hob" "$@"\n', { mode: 0o755 });
  }

  // 记下这一版 resources/runtime 应该有哪些文件：覆盖安装不会删掉上一版多出来的文件，
  // 桌面端启动时按这份清单清掉旧文件（如 1.24.3 瘦身删掉的 .d.ts/.map/死依赖）。
  writeRuntimeManifest(packager.getResourcesDir(appOutDir), stage, packager.appInfo.version);

  // Apple Silicon requires valid local signatures after the Electron bundle is repacked.
  if (targetPlatform === "darwin" && packager.platformSpecificBuildOptions.identity === null) {
    const app = join(appOutDir, packager.appInfo.productFilename + ".app");
    execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", "--timestamp=none", app], { stdio: "inherit" });
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
  }
}
