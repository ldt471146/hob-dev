// 用 node 自带的 zlib 打一个标准 ZIP（deflate），不依赖 zip/ditto/powershell。
// Windows 上应用内热更新用 .NET 的 ZipFile.ExtractToDirectory 解包，这个格式它能读。
// 内容与时间戳都固定，同样的输入打出同样的字节。
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { deflateRawSync } from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function listFiles(dir, base = dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(path, base));
    else if (entry.isFile()) files.push(path);
    else throw new Error(`不打包符号链接或特殊文件：${relative(base, path)}`);
  }
  return files;
}

// 固定的 DOS 时间 2020-01-01 00:00:00，让打包结果可复现。
const DOS_TIME = (0 << 11) | (0 << 5) | 0;
const DOS_DATE = ((2020 - 1980) << 9) | (1 << 5) | 1;

export function zipDirectory(sourceDir, destFile) {
  const files = listFiles(sourceDir).sort((a, b) => (relative(sourceDir, a) < relative(sourceDir, b) ? -1 : 1));
  if (!files.length) throw new Error(`目录是空的，不打包：${sourceDir}`);
  const locals = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const name = relative(sourceDir, file).split(sep).join("/");
    const data = readFileSync(file);
    const deflated = deflateRawSync(data, { level: 9 });
    const body = deflated.length < data.length ? deflated : data;
    const method = deflated.length < data.length ? 8 : 0;
    const crc = crc32(data);
    const nameBytes = Buffer.from(name, "utf8");
    const executable = (statSync(file).mode & 0o111) !== 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBytes, body);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE((3 << 8) | 20, 4); // made by: unix
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(method, 10);
    dir.writeUInt16LE(DOS_TIME, 12);
    dir.writeUInt16LE(DOS_DATE, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(body.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(nameBytes.length, 28);
    dir.writeUInt16LE(0, 30);
    dir.writeUInt16LE(0, 32);
    dir.writeUInt16LE(0, 34);
    dir.writeUInt16LE(0, 36);
    dir.writeUInt32LE(((executable ? 0o100755 : 0o100644) << 16) >>> 0, 38);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, nameBytes);

    offset += local.length + nameBytes.length + body.length;
  }
  const centralSize = central.reduce((sum, buffer) => sum + buffer.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  writeFileSync(destFile, Buffer.concat([...locals, ...central, end]));
  return { files: files.length, bytes: offset + centralSize + end.length };
}
