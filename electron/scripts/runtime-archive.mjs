// 把 resources/runtime 打成一个可复现的 .tar.zst 单文件归档。
// 只用 Node 自带 zlib 的 zstd（Node >=22.15）与手写 ustar，Windows 交叉打包也能用。
// 归档里的路径是 posix 相对路径，按字节序排序，时间戳固定为 0，同样输入产生同样字节。
import { createHash } from "node:crypto";
import { closeSync, createWriteStream, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { constants, createZstdCompress } from "node:zlib";

export const RUNTIME_ARCHIVE_NAME = "runtime.tar.zst";
export const RUNTIME_ARCHIVE_LEVEL = 19;

function listFiles(root) {
  const files = [];
  const realRoot = realpathSync(root);
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (entry.isFile() || entry.isSymbolicLink()) {
        const stat = statSync(path);
        if (!stat.isFile()) throw new Error(`运行时归档不打包特殊文件：${relative(root, path)}`);
        // 嵌套 node_modules/.bin 里的 bin 链接按目标文件内容打包，和 1.24.3 安装包里的形态一致。
        const real = realpathSync(path);
        if (!real.startsWith(realRoot + sep)) throw new Error(`运行时归档包含指向目录外的符号链接：${relative(root, path)}`);
        const rel = relative(root, path).split(sep).join("/");
        if (!rel || rel.startsWith("/") || rel.split("/").includes("..") || rel.includes("\0")) {
          throw new Error(`运行时归档包含不安全的路径：${rel}`);
        }
        files.push({ path, rel, size: stat.size, mode: stat.mode });
      } else {
        throw new Error(`运行时归档不打包符号链接或特殊文件：${relative(root, path)}`);
      }
    }
  };
  walk(root);
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  if (!files.length) throw new Error(`运行时目录是空的：${root}`);
  return files;
}

function splitUstarPath(rel) {
  if (Buffer.byteLength(rel, "utf8") <= 100) return { name: rel, prefix: "" };
  for (let i = rel.length - 1; i > 0; i--) {
    if (rel[i] !== "/") continue;
    const prefix = rel.slice(0, i);
    const name = rel.slice(i + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      return { name, prefix };
    }
  }
  throw new Error(`运行时文件路径超过 ustar 255 字节限制：${rel}`);
}

function octal(value, length) {
  const text = value.toString(8);
  if (text.length > length - 1) throw new Error(`tar 字段溢出：${value}`);
  return text.padStart(length - 1, "0") + "\0";
}

function tarHeader(rel, size, mode) {
  const { name, prefix } = splitUstarPath(rel);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write(octal(mode & 0o7777, 8), 100, 8, "ascii");
  header.write(octal(0, 8), 108, 8, "ascii"); // uid
  header.write(octal(0, 8), 116, 8, "ascii"); // gid
  header.write(octal(size, 12), 124, 12, "ascii");
  header.write(octal(0, 12), 136, 12, "ascii"); // mtime
  header.fill(0x20, 148, 156); // checksum placeholder
  header.write("0", 156, 1, "ascii"); // regular file
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write(octal(0, 8), 329, 8, "ascii"); // devmajor
  header.write(octal(0, 8), 337, 8, "ascii"); // devminor
  if (prefix) header.write(prefix, 345, 155, "utf8");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return header;
}

async function* tarChunks(files) {
  for (const file of files) {
    // bin/node 在 Windows 构建机上是 0644，但解压到 macOS/Linux 后必须可执行。
    const executable = file.rel === "bin/node" || (file.mode & 0o111) !== 0;
    yield tarHeader(file.rel, file.size, executable ? 0o755 : 0o644);
    if (file.size > 0) {
      const fd = openSync(file.path, "r");
      try {
        const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, file.size)));
        let remaining = file.size;
        while (remaining > 0) {
          const read = readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
          if (read <= 0) throw new Error(`读取运行时文件失败：${file.rel}`);
          remaining -= read;
          yield Buffer.from(buffer.subarray(0, read));
        }
      } finally {
        closeSync(fd);
      }
      const padding = (512 - (file.size % 512)) % 512;
      if (padding) yield Buffer.alloc(padding);
    }
  }
  yield Buffer.alloc(1024); // tar 结束块
}

/**
 * @param {string} sourceDir
 * @param {string} destFile
 * @param {{ level?: number, onProgress?: (done: number, total: number) => void }} [options]
 */
export async function createRuntimeArchive(sourceDir, destFile, options = {}) {
  const level = options.level ?? RUNTIME_ARCHIVE_LEVEL;
  const files = listFiles(sourceDir);
  const bytes = files.reduce((sum, file) => sum + file.size, 0);
  const tmp = `${destFile}.tmp`;
  const compressor = createZstdCompress({ params: { [constants.ZSTD_c_compressionLevel]: level } });
  await pipeline(Readable.from(tarChunks(files)), compressor, createWriteStream(tmp, { mode: 0o644 }));
  renameSync(tmp, destFile);
  const archiveSha256 = createHash("sha256").update(readFileSync(destFile)).digest("hex");
  const archiveBytes = statSync(destFile).size;
  return { files: files.length, bytes, archiveBytes, archiveSha256, level };
}

export { listFiles };
