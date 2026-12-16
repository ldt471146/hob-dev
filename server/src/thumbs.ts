// 对话里的图片缩略图：长边 720px 的 JPEG/PNG，按（路径、大小、修改时间）缓存在 HOB_HOME/cache/thumbs。
// 对话列表只拉缩略图，点开预览才拉原图。原图本来就小、GIF（可能是动图）、缩不了的，都直接给原图。
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { renameSyncWithRetry } from "./fs-retry.ts";
import { join } from "node:path";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import { enforceCacheBudget } from "./cache-budget.ts";

const THUMB_EDGE = 720;
const RESIZABLE = new Set(["image/jpeg", "image/png", "image/webp"]);
const inflight = new Map<string, Promise<Thumb | null>>();

export interface Thumb {
  data: Uint8Array;
  mime: string;
}

function safeDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink() && realpathSync(path) === path;
  } catch { return false; }
}
function safeCachedFile(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink() && realpathSync(path) === path;
  } catch { return false; }
}
function ensureThumbDirectory(home: string): string | null {
  const cache = join(home, "cache");
  try { mkdirSync(cache, { recursive: true }); } catch { return null; }
  if (!safeDirectory(cache)) return null;
  const dir = join(cache, "thumbs");
  try { mkdirSync(dir, { recursive: true }); } catch { return null; }
  return safeDirectory(dir) ? dir : null;
}

export async function thumbnail(home: string, file: { path: string; size: number; modifiedAt: string; mime: string }, limitMiB = 512): Promise<Thumb | null> {
  if (!RESIZABLE.has(file.mime)) return null;
  const key = createHash("sha1").update(`${file.path}\0${file.size}\0${file.modifiedAt}`).digest("hex");
  const dir = ensureThumbDirectory(home);
  if (!dir) return null;
  for (const [ext, mime] of [["jpg", "image/jpeg"], ["png", "image/png"]] as const) {
    const cached = join(dir, `${key}.${ext}`);
    if (safeCachedFile(cached)) return { data: readFileSync(cached), mime };
  }
  // 原图大小就不值得缩：记一个空标记，下次直接给原图
  if (safeCachedFile(join(dir, `${key}.orig`))) return null;
  let job = inflight.get(key);
  if (!job) {
    job = make(dir, key, file).then((result) => { enforceCacheBudget(home, limitMiB); return result; }).finally(() => inflight.delete(key));
    inflight.set(key, job);
  }
  return job;
}

async function make(dir: string, key: string, file: { path: string; mime: string }): Promise<Thumb | null> {
  const resized = await resizeImage(readFileSync(file.path), file.mime, { maxWidth: THUMB_EDGE, maxHeight: THUMB_EDGE, maxBytes: 400_000, jpegQuality: 82 }).catch(() => null);
  if (!safeDirectory(join(dir, "..")) || !safeDirectory(dir)) return null;
  if (!resized || !resized.wasResized) {
    const marker = join(dir, `${key}.orig`);
    if (!safeCachedFile(marker) && !existsSync(marker)) writeFileSync(marker, "", { flag: "wx" });
    return null;
  }
  const data = Buffer.from(resized.data, "base64");
  const target = join(dir, `${key}.${resized.mimeType === "image/png" ? "png" : "jpg"}`);
  // 先写临时文件再改名：并发读到的不会是半截图
  const tmp = `${target}.${randomUUID()}.tmp`;
  if (!safeDirectory(join(dir, "..")) || !safeDirectory(dir)) return null;
  writeFileSync(tmp, data, { flag: "wx" });
  renameSyncWithRetry(tmp, target);
  return { data, mime: resized.mimeType };
}
