import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readlink, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRuntimeArchive } from "../scripts/runtime-archive.mjs";
import {
  ensureBundledRuntime, formatRuntimeError, isRuntimeReady, isSafeRuntimePath, pruneBundledRuntimes,
  readRuntimeArchiveInfo, requiredDiskBytes, runtimeTargetDir, type RuntimeArchiveInfo,
} from "../src/runtime-archive.ts";
import { pruneRuntimeUpdates, repointRuntimeLinks, resolveActiveRuntime } from "../src/runtime-override.ts";

const compat = "a1b2c3d4e5f6";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hob-runtime-archive-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeFixture(root: string) {
  const files: Record<string, string | Buffer> = {
    "package.json": JSON.stringify({ name: "hob-bot", version: "1.24.4" }),
    "electron/dist/backend.mjs": "export {};\n",
    "electron/dist/server-main.mjs": "export {};\n",
    "electron/dist/lore-entry.mjs": "export {};\n",
    "dist/web/index.html": "<!doctype html><title>Hob</title>",
    "server/src/script-tools-preload.mjs": "",
    "server/src/provider-host.mjs": "",
    "server/src/hacker-instructions.md": "",
    "node_modules/fake/index.js": "module.exports = 42;\n",
    [`node_modules/@scope/${"a".repeat(80)}/file.js`]: "export const long = true;\n",
    "binary.bin": Buffer.from(Array.from({ length: 1024 }, (_, i) => i % 256)),
  };
  for (const [rel, content] of Object.entries(files)) {
    const path = join(root, ...rel.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(join(root, "bin/node"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
  chmodSync(join(root, "bin/node"), 0o755);
}

async function buildArchive(resourcesDir: string, sourceDir: string): Promise<RuntimeArchiveInfo> {
  const packed = await createRuntimeArchive(sourceDir, join(resourcesDir, "runtime.tar.zst"), { level: 3 });
  const info: RuntimeArchiveInfo = {
    shellCompat: compat,
    version: "1.24.4",
    archive: "runtime.tar.zst",
    archiveFormat: "tar.zst",
    archiveSha256: packed.archiveSha256,
    archiveSize: packed.archiveBytes,
    archiveFiles: packed.files,
    archiveBytes: packed.bytes,
    archiveLevel: packed.level,
  };
  writeFileSync(join(resourcesDir, "shell-compat.json"), JSON.stringify({ ...info, archiveFormat: "tar.zst" }, null, 2));
  return info;
}

function tarEntry(name: string, content: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(content.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  const pad = (512 - (content.length % 512)) % 512;
  return Buffer.concat([header, content, Buffer.alloc(pad)]);
}

describe("runtime archive extraction", () => {
  it("packs a fixture and extracts it idempotently with a marker", async () => {
    const resources = join(dir, "resources");
    const source = join(dir, "source");
    mkdirSync(resources);
    writeFixture(source);
    const info = await buildArchive(resources, source);
    expect(readRuntimeArchiveInfo(resources)).toEqual(info);

    const userData = join(dir, "userData");
    const first = await ensureBundledRuntime({ resourcesRuntimeDir: resources, userData });
    expect(first.extracted).toBe(true);
    expect(first.root).toBe(runtimeTargetDir(userData, info));
    expect(await isRuntimeReady(first.root, info)).toBe(true);
    expect(existsSync(join(first.root, ".hob-runtime.json"))).toBe(true);
    expect(readFileSync(join(first.root, "binary.bin")).equals(Buffer.from(Array.from({ length: 1024 }, (_, i) => i % 256)))).toBe(true);
    expect(readFileSync(join(first.root, ...`node_modules/@scope/${"a".repeat(80)}/file.js`.split("/")), "utf8")).toContain("long = true");
    expect(statSync(join(first.root, "bin/node")).mode & 0o111).not.toBe(0);

    const mtime = statSync(join(first.root, "package.json")).mtimeMs;
    await new Promise(resolve => setTimeout(resolve, 20));
    const second = await ensureBundledRuntime({ resourcesRuntimeDir: resources, userData });
    expect(second.extracted).toBe(false);
    expect(second.root).toBe(first.root);
    expect(statSync(join(second.root, "package.json")).mtimeMs).toBe(mtime);
  });

  it("rejects a corrupted archive, cleans up, and succeeds on retry", async () => {
    const resources = join(dir, "resources");
    const source = join(dir, "source");
    mkdirSync(resources);
    writeFixture(source);
    const info = await buildArchive(resources, source);
    const archivePath = join(resources, info.archive);
    const good = readFileSync(archivePath);
    const bad = Buffer.from(good);
    bad[bad.length - 1] ^= 0xff;
    writeFileSync(archivePath, bad);
    const userData = join(dir, "userData");
    const target = runtimeTargetDir(userData, info);
    await expect(ensureBundledRuntime({ resourcesRuntimeDir: resources, userData }))
      .rejects.toThrow(/校验失败|归档|损坏/);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(join(target, ".."))).toBe(true);
    const leftovers = (await import("node:fs")).readdirSync(join(target, ".."));
    expect(leftovers.filter(name => name.startsWith(".tmp-"))).toEqual([]);

    writeFileSync(archivePath, good);
    const retried = await ensureBundledRuntime({ resourcesRuntimeDir: resources, userData });
    expect(retried.extracted).toBe(true);
  });

  it("rejects path traversal entries without writing outside the target", async () => {
    const resources = join(dir, "resources");
    mkdirSync(resources);
    const content = Buffer.from("evil");
    const tar = Buffer.concat([tarEntry("../evil.txt", content), Buffer.alloc(1024)]);
    const archive = zstdCompressSync(tar);
    const sha = createHash("sha256").update(archive).digest("hex");
    writeFileSync(join(resources, "runtime.tar.zst"), archive);
    writeFileSync(join(resources, "shell-compat.json"), JSON.stringify({
      shellCompat: compat, version: "1.24.4", archive: "runtime.tar.zst", archiveFormat: "tar.zst",
      archiveSha256: sha, archiveSize: archive.length, archiveFiles: 1, archiveBytes: content.length,
    }));
    const userData = join(dir, "userData");
    await expect(ensureBundledRuntime({ resourcesRuntimeDir: resources, userData })).rejects.toThrow(/不安全的路径/);
    expect(existsSync(join(dir, "evil.txt"))).toBe(false);
  });

  it("validates metadata and maps filesystem errors to readable messages", () => {
    const resources = join(dir, "resources");
    mkdirSync(resources);
    writeFileSync(join(resources, "shell-compat.json"), JSON.stringify({ shellCompat: compat, version: "1.0.0" }));
    expect(readRuntimeArchiveInfo(resources)).toBeNull();
    writeFileSync(join(resources, "shell-compat.json"), JSON.stringify({ shellCompat: compat, version: "1.0.0", archive: "../x.tar.zst" }));
    expect(readRuntimeArchiveInfo(resources)).toBeNull();
    const info: RuntimeArchiveInfo = {
      shellCompat: compat, version: "1.0.0", archive: "runtime.tar.zst", archiveFormat: "tar.zst",
      archiveSha256: "0".repeat(64), archiveSize: 10, archiveFiles: 100, archiveBytes: 1000,
    };
    expect(requiredDiskBytes(info)).toBe(1000 + 100 * 4096);
    const context = { archivePath: "/tmp/a.tar.zst", targetDir: "/tmp/target", info };
    expect(formatRuntimeError(Object.assign(new Error("full"), { code: "ENOSPC" }), context).message).toContain("磁盘空间不足");
    expect(formatRuntimeError(Object.assign(new Error("denied"), { code: "EACCES" }), context).message).toContain("没有权限");
    expect(formatRuntimeError(Object.assign(new Error("missing"), { code: "ENOENT" }), context).message).toContain("找不到运行时归档");
    expect(isSafeRuntimePath("node_modules/a/b.js")).toBe(true);
    for (const bad of ["", "/abs", "C:/x", "a\\b", "a/../b", "./a", "a//b"]) expect(isSafeRuntimePath(bad)).toBe(false);
  });

  it("prunes old bundled runtime directories but keeps the active one", async () => {
    const userData = join(dir, "userData");
    const runtime = join(userData, "runtime");
    const keep = join(runtime, "currenthash", "hash16");
    mkdirSync(keep, { recursive: true });
    mkdirSync(join(runtime, "currenthash", "oldhash"), { recursive: true });
    mkdirSync(join(runtime, "oldcompat", "hash16"), { recursive: true });
    mkdirSync(join(runtime, "currenthash", ".tmp-stale"), { recursive: true });
    await pruneBundledRuntimes(userData, keep);
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(join(runtime, "currenthash", "oldhash"))).toBe(false);
    expect(existsSync(join(runtime, "oldcompat"))).toBe(false);
    expect(existsSync(join(runtime, "currenthash", ".tmp-stale"))).toBe(false);
  });

  it("repoints an active hot runtime's links before its old bundled runtime is removed", async () => {
    const userData = join(dir, "userData");
    const oldBundled = join(userData, "runtime", compat, "oldhash");
    const newBundled = join(userData, "runtime", compat, "newhash");
    const put = (base: string, rel: string, content: string, mode?: number) => {
      const path = join(base, ...rel.split("/"));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content, mode ? { mode } : undefined);
    };
    for (const base of [oldBundled, newBundled]) {
      put(base, "package.json", "{}");
      put(base, "electron/dist/backend.mjs", "");
      put(base, "dist/web/index.html", "");
      for (const file of ["electron/dist/server-main.mjs", "electron/dist/lore-entry.mjs", "server/src/script-tools-preload.mjs", "server/src/provider-host.mjs", "server/src/hacker-instructions.md"]) {
        put(base, file, "");
      }
      put(base, "node_modules/fake/index.js", "module.exports = 1;\n");
      put(base, "bin/node", "#!/bin/sh\n", 0o755);
    }
    const updates = join(userData, "runtime-updates");
    const override = join(updates, "v1.25.0-test");
    mkdirSync(override, { recursive: true });
    await symlink(join(oldBundled, "node_modules"), join(override, "node_modules"), "dir");
    await symlink(join(oldBundled, "bin"), join(override, "bin"), "dir");
    put(override, "package.json", JSON.stringify({ version: "1.25.0" }));
    for (const file of ["electron/dist/backend.mjs", "dist/web/index.html", "electron/dist/server-main.mjs", "electron/dist/lore-entry.mjs", "server/src/script-tools-preload.mjs", "server/src/provider-host.mjs", "server/src/hacker-instructions.md"]) {
      put(override, file, "");
    }
    writeFileSync(join(userData, "active-runtime.json"), JSON.stringify({ version: "1.25.0", root: override, shellCompat: compat }));

    const active = resolveActiveRuntime(userData, newBundled, "1.24.4", compat);
    expect(active).toMatchObject({ root: override, isOverride: true });
    await repointRuntimeLinks(active.root, newBundled);
    expect(await readlink(join(override, "node_modules"))).toBe(join(newBundled, "node_modules"));
    expect(await readlink(join(override, "bin"))).toBe(join(newBundled, "bin"));
    await pruneBundledRuntimes(userData, newBundled);
    expect(existsSync(oldBundled)).toBe(false);
    expect(readFileSync(join(active.root, "node_modules/fake/index.js"), "utf8")).toContain("module.exports = 1");
    await pruneRuntimeUpdates(userData, active.root);
    expect(existsSync(override)).toBe(true);
    await pruneRuntimeUpdates(userData, join(updates, ".none"));
    expect(existsSync(override)).toBe(false);
  });
});
