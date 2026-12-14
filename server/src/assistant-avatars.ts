// 助手自定义图片头像：按真实字节识别格式、限尺寸和像素、剥 EXIF、重编码成静态 WebP，
// 按内容哈希存进 HOB_HOME/assistants/<id>/files/avatars/<sha256>.webp，再把引用写进档案。
//
// 解码和重编码用 sharp（预编译二进制，N-API 免 rebuild；Docker 和 Electron 的 npm ci 直接可用）：
// 格式白名单、像素上限、动画判断都先问 metadata()，因为 sharp 会把 SVG 正常解码成位图，不能指望它拒。
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeSync, constants as fsConstants } from "node:fs";
import { linkSyncWithRetry } from "./fs-retry.ts";
import { join } from "node:path";
import {
  AVATAR_CONCURRENCY,
  AVATAR_ID_RE,
  AVATAR_MAX_BYTES,
  AVATAR_MAX_EDGE,
  AVATAR_MAX_FILES,
  AVATAR_MAX_INPUT_EDGE,
  AVATAR_MAX_INPUT_PIXELS,
  AVATAR_MAX_OUTPUT_BYTES,
  avatarRevisionOf,
  isAssistantIdFormat,
} from "../../shared/assistant-avatar.ts";
import { t } from "../../shared/i18n.ts";
import { parsePetDirect } from "../../shared/pet.ts";
import sharp, { type Metadata } from "sharp";
import type { Assistant } from "../../shared/types.ts";
import { assistantAvatarsDir } from "./config.ts";
import type { HobRuntime } from "./runtime.ts";
import type { ActionResult } from "./actions.ts";

export type AvatarFormat = "png" | "jpeg" | "webp";

/** 头像链路自己的错误：HTTP 层按 code/status 回给前端，消息里不带内部路径和堆栈。 */
export class AvatarError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const be32 = (bytes: Uint8Array, at: number) => ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
const le32 = (bytes: Uint8Array, at: number) => (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
const ascii = (bytes: Uint8Array, at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));

/** 只看文件头：是 PNG、JPEG 还是 WebP。别的一律不认识（SVG、GIF、BMP……）。 */
export function magicFormat(bytes: Uint8Array): AvatarFormat | null {
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((byte, index) => bytes[index] === byte)) return "png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "webp";
  return null;
}

/** 解码并发上限：超了直接回 429，不排队攒内存。sharp 自己也只用一个线程。 */
let decoding = 0;
sharp.concurrency(1);
sharp.cache(false);

const ACCEPTED_FORMATS = new Set<string>(["png", "jpeg", "webp"]);

/** 文件头里有明确的动画标记（APNG 的 acTL、WebP 的 VP8X 动画位 / ANIM / ANMF）。 */
function looksAnimated(bytes: Uint8Array): boolean {
  if (magicFormat(bytes) === "png") {
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const length = be32(bytes, offset);
      const type = ascii(bytes, offset + 4, 4);
      if (type === "acTL") return true;
      if (type === "IEND" || offset + 12 + length > bytes.length) return false;
      offset += 12 + length;
    }
    return false;
  }
  if (magicFormat(bytes) === "webp") {
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const id = ascii(bytes, offset, 4);
      const size = le32(bytes, offset + 4);
      const start = offset + 8;
      if (start + size > bytes.length) return false;
      if (id === "ANIM" || id === "ANMF") return true;
      if (id === "VP8X" && size >= 1 && (bytes[start] & 0x02) !== 0) return true;
      offset = start + size + (size & 1);
    }
  }
  return false;
}

export interface NormalizedAvatar {
  data: Uint8Array;
  id: string;
  width: number;
  height: number;
  format: AvatarFormat;
}

/**
 * 校验并规范化一张上传的图片：格式白名单、动画、像素、EXIF 方向、长边 ≤512、静态 WebP、≤512 KiB。
 * 失败抛 AvatarError（415/422/429/500），不落盘。
 */
export async function normalizeAvatar(bytes: Uint8Array): Promise<NormalizedAvatar> {
  const magic = magicFormat(bytes);
  if (!magic) throw new AvatarError(415, "AVATAR_UNSUPPORTED_TYPE", t("只支持 PNG、JPEG、WebP 图片；SVG、GIF 和其他格式不支持。"));
  if (looksAnimated(bytes)) throw new AvatarError(415, "AVATAR_UNSUPPORTED_TYPE", t("不支持动图，请上传静态图片。"));
  if (decoding >= AVATAR_CONCURRENCY) throw new AvatarError(429, "AVATAR_BUSY", t("正在处理别的图片，请稍后再试。"));
  decoding += 1;
  try {
    const result = await withTimeout(decodeAndEncode(bytes, magic), 20_000);
    if (!result) throw new AvatarError(422, "AVATAR_INVALID_IMAGE", t("这张图片读不出来，换一张试试。"));
    return result;
  } finally {
    decoding -= 1;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(null); },
    );
  });
}

/** 解码 → 按 EXIF 摆正 → 缩到 512 以内（不放大）→ 静态 WebP；返回 null 表示这张图读不出来。 */
async function decodeAndEncode(bytes: Uint8Array, magic: AvatarFormat): Promise<NormalizedAvatar | null> {
  let meta: Metadata;
  try {
    meta = await sharp(bytes, { limitInputPixels: AVATAR_MAX_INPUT_PIXELS, animated: false }).metadata();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // 像素上限在解码前就拦住：这个算尺寸超限（422），其余按读不出来处理
    if (/pixel limit/i.test(message)) {
      throw new AvatarError(422, "AVATAR_INVALID_IMAGE", t("图片尺寸太大：单边最多 {edge} px，总像素最多 1600 万。", { edge: AVATAR_MAX_INPUT_EDGE }));
    }
    return null;
  }
  // sharp 会把 SVG 正常解码成位图：格式白名单必须自己看，不能指望它拒
  if (!meta.format || !ACCEPTED_FORMATS.has(meta.format)) {
    throw new AvatarError(415, "AVATAR_UNSUPPORTED_TYPE", t("只支持 PNG、JPEG、WebP 图片；SVG、GIF 和其他格式不支持。"));
  }
  if ((meta.pages ?? 1) > 1) throw new AvatarError(415, "AVATAR_UNSUPPORTED_TYPE", t("不支持动图，请上传静态图片。"));
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (!width || !height) return null;
  if (width > AVATAR_MAX_INPUT_EDGE || height > AVATAR_MAX_INPUT_EDGE || width * height > AVATAR_MAX_INPUT_PIXELS) {
    throw new AvatarError(422, "AVATAR_INVALID_IMAGE", t("图片尺寸太大：单边最多 {edge} px，总像素最多 1600 万。", { edge: AVATAR_MAX_INPUT_EDGE }));
  }
  // 长边 ≤512、不放大。宽高都给 edge 再 fit: inside：转正之后（EXIF 方向）也照样落在框里
  let edge = AVATAR_MAX_EDGE;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    let data: Buffer;
    try {
      data = await sharp(bytes, { limitInputPixels: AVATAR_MAX_INPUT_PIXELS, animated: false })
        // rotate() 按 EXIF 方向摆正；不带 withMetadata 就一并剥掉 EXIF/GPS/ICC 等元数据
        .rotate()
        .resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true })
        .webp({ quality: 82, effort: 4 })
        .toBuffer();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/pixel limit/i.test(message)) {
        throw new AvatarError(422, "AVATAR_INVALID_IMAGE", t("图片尺寸太大：单边最多 {edge} px，总像素最多 1600 万。", { edge: AVATAR_MAX_INPUT_EDGE }));
      }
      return null;
    }
    if (data.byteLength && data.byteLength <= AVATAR_MAX_OUTPUT_BYTES) {
      const output = new Uint8Array(data);
      const outMeta = await sharp(data).metadata();
      return {
        data: output,
        id: createHash("sha256").update(output).digest("hex"),
        width: outMeta.width ?? width,
        height: outMeta.height ?? height,
        format: magic,
      };
    }
    if (edge <= 64) break;
    edge = Math.max(64, Math.round(edge * 0.8));
  }
  return null;
}

// ---------- 文件 ----------

export function avatarDirOf(home: string, assistantId: string): string {
  return assistantAvatarsDir(home, assistantId);
}

/** 头像目录的真实路径必须在 HOB_HOME/assistants/<id>/files/avatars 上（助手目录以下不许有软链）。 */
function safeAvatarDir(home: string, assistantId: string): string | null {
  const expected = join(realpathSync(home), "assistants", assistantId, "files", "avatars");
  try {
    if (realpathSync(avatarDirOf(home, assistantId)) !== expected) return null;
  } catch {
    return null;
  }
  return expected;
}

export interface AvatarFileInfo {
  id: string;
  size: number;
}

/** 盘点上这个助手已经留着的图片（只读，不做清理）。 */
export function listAvatarFiles(home: string, assistantId: string): AvatarFileInfo[] {
  const dir = avatarDirOf(home, assistantId);
  if (!existsSync(dir)) return [];
  const out: AvatarFileInfo[] = [];
  for (const name of readdirSync(dir)) {
    const id = name.endsWith(".webp") ? name.slice(0, -5) : "";
    if (!AVATAR_ID_RE.test(id)) continue;
    try {
      const fd = openSync(join(dir, name), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      try {
        const stats = fstatSync(fd);
        if (stats.isFile()) out.push({ id, size: stats.size });
      } finally { closeSync(fd); }
    } catch {
      // 软链、坏文件、权限问题都不算
    }
  }
  return out;
}

/** 发布一张规范化后的图片：同哈希复用一份，原子提交，绝不覆盖别人的文件。 */
export function publishAvatar(home: string, assistantId: string, normalized: NormalizedAvatar): { path: string; created: boolean } {
  const dir = avatarDirOf(home, assistantId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, `${normalized.id}.webp`);
  const existing = readFileSyncIfRegular(target);
  if (existing) {
    // 名字就是内容哈希：核对一遍，坏了就按这份内容重写
    if (createHash("sha256").update(existing).digest("hex") === normalized.id) return { path: target, created: false };
    rmSync(target, { force: true });
  }
  const tmp = join(dir, `.${normalized.id}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
  try {
    writeSync(fd, normalized.data);
  } finally {
    closeSync(fd);
  }
  try {
    // link 是独占发布：目标已存在就 EEXIST，不会盖掉别人刚写好的文件
    linkSyncWithRetry(tmp, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      rmSync(tmp, { force: true });
      throw error;
    }
  } finally {
    rmSync(tmp, { force: true });
  }
  return { path: target, created: !existing };
}

function readFileSyncIfRegular(path: string): Uint8Array | null {
  try {
    const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const stats = fstatSync(fd);
      if (!stats.isFile() || stats.size > AVATAR_MAX_OUTPUT_BYTES) return null;
      return readFileSync(fd);
    } finally { closeSync(fd); }
  } catch {
    return null;
  }
}

/** 读当前引用指向的图片字节；路径不对、软链、非普通文件都当没有。 */
export function readAvatarBytes(home: string, assistantId: string, imageId: string): Uint8Array | null {
  if (!isAssistantIdFormat(assistantId) || !AVATAR_ID_RE.test(imageId)) return null;
  const dir = safeAvatarDir(home, assistantId);
  if (!dir) return null;
  const bytes = readFileSyncIfRegular(join(dir, `${imageId}.webp`));
  if (!bytes?.length) return null;
  return bytes;
}

// ---------- 档案提交 ----------

function avatarSummary(runtime: HobRuntime, assistant: Assistant) {
  return runtime.router.summary(assistant);
}

function notFound(): ActionResult {
  return { status: 404, body: { error: t("助手不存在"), code: "AVATAR_NOT_FOUND" } };
}

/** 写头像前的公共检查：助手 id 格式、档案 id 一致、不在归档中、版本对得上。 */
function guard(runtime: HobRuntime, assistantId: string, expectedRevision: number | undefined): { assistant: Assistant } | { result: ActionResult } {
  if (!isAssistantIdFormat(assistantId)) return { result: notFound() };
  const assistant = runtime.store.assistant(assistantId);
  if (!assistant || assistant.id !== assistantId) return { result: notFound() };
  if (runtime.jobs.archiving.has(assistantId)) {
    return { result: { status: 409, body: { error: t("助手正在归档，不能再改头像。"), code: "AVATAR_CONFLICT" } } };
  }
  if (expectedRevision !== undefined && expectedRevision !== avatarRevisionOf(assistant)) {
    return { result: { status: 409, body: { error: t("头像已经被改过了，请刷新后再试。"), code: "AVATAR_CONFLICT" } } };
  }
  return { assistant };
}

/**
 * 启用一张已经在这个助手目录里的图片。同图且文件完好时幂等返回，不加版本；
 * 文件被删了就把同一份字节补回去，也不加版本。
 */
export function applyAvatarImage(runtime: HobRuntime, assistantId: string, imageId: string, options: { expectedRevision?: number } = {}): ActionResult {
  if (!AVATAR_ID_RE.test(imageId)) return { status: 404, body: { error: t("图片不存在"), code: "AVATAR_NOT_FOUND" } };
  const checked = guard(runtime, assistantId, options.expectedRevision);
  if ("result" in checked) return checked.result;
  const { assistant } = checked;
  const revision = avatarRevisionOf(assistant);
  const file = readAvatarBytes(runtime.home, assistantId, imageId);
  const current = assistant.avatarImage?.id;
  if (current === imageId) {
    if (!file) return { status: 404, body: { error: t("图片文件不见了，请重新上传。"), code: "AVATAR_NOT_FOUND" } };
    return { status: 200, body: { assistant: avatarSummary(runtime, assistant) } };
  }
  if (!file) return { status: 404, body: { error: t("图片不存在，请先上传。"), code: "AVATAR_NOT_FOUND" } };
  // 写档案是同步的短临界区：中间没有 await，不会和别的提交交错
  const latest = runtime.store.assistant(assistantId);
  if (!latest || latest.id !== assistantId) return notFound();
  if (avatarRevisionOf(latest) !== revision) {
    return { status: 409, body: { error: t("头像已经被改过了，请刷新后再试。"), code: "AVATAR_CONFLICT" } };
  }
  const next: Assistant = { ...latest, avatarImage: { id: imageId }, avatarRevision: revision + 1 };
  runtime.store.saveAssistant(next);
  const summary = avatarSummary(runtime, next);
  runtime.bus.emit({ type: "assistant", assistant: summary });
  return { status: 200, body: { assistant: summary } };
}

/** 切回内置果冻造型：清掉图片引用，保留（或换成指定的）sprite，版本加一。 */
export function clearAvatarImage(runtime: HobRuntime, assistantId: string, options: { expectedRevision?: number; sprite?: string } = {}): ActionResult {
  if (options.sprite !== undefined && !parsePetDirect(options.sprite)) {
    return { status: 400, body: { error: t("头像无效。"), code: "AVATAR_BAD_REQUEST" } };
  }
  const checked = guard(runtime, assistantId, options.expectedRevision);
  if ("result" in checked) return checked.result;
  const { assistant } = checked;
  const revision = avatarRevisionOf(assistant);
  const sprite = options.sprite ?? assistant.sprite;
  if (!assistant.avatarImage && sprite === assistant.sprite) {
    return { status: 200, body: { assistant: avatarSummary(runtime, assistant) } };
  }
  const latest = runtime.store.assistant(assistantId);
  if (!latest || latest.id !== assistantId) return notFound();
  if (avatarRevisionOf(latest) !== revision) {
    return { status: 409, body: { error: t("头像已经被改过了，请刷新后再试。"), code: "AVATAR_CONFLICT" } };
  }
  const { avatarImage: _image, ...rest } = latest;
  const next: Assistant = { ...rest, sprite, avatarRevision: revision + 1 };
  runtime.store.saveAssistant(next);
  const summary = avatarSummary(runtime, next);
  runtime.bus.emit({ type: "assistant", assistant: summary });
  return { status: 200, body: { assistant: summary } };
}

/**
 * 上传链路：校验 → 规范化 → 发布文件 → 写档案。
 * 先发布完整文件、再原子写档案；档案失败时文件留着（旧引用还能读）。
 */
export async function saveUploadedAvatar(runtime: HobRuntime, assistantId: string, bytes: Uint8Array, expectedRevision: number): Promise<ActionResult> {
  const checked = guard(runtime, assistantId, expectedRevision);
  if ("result" in checked) return checked.result;
  const normalized = await normalizeAvatar(bytes);
  // 解码期间可能换了图、也可能正在归档：提交前再核对一次
  const latest = guard(runtime, assistantId, expectedRevision);
  if ("result" in latest) return latest.result;
  const files = listAvatarFiles(runtime.home, assistantId);
  const used = files.reduce((sum, file) => sum + file.size, 0);
  if (!files.some((file) => file.id === normalized.id) && (files.length >= AVATAR_MAX_FILES || used + normalized.data.byteLength > AVATAR_MAX_BYTES)) {
    return {
      status: 409,
      body: { error: t("这个助手的头像图片存满了，请先切回内置造型再试。"), code: "AVATAR_QUOTA" },
    };
  }
  try {
    publishAvatar(runtime.home, assistantId, normalized);
  } catch {
    return { status: 500, body: { error: t("保存头像失败，请稍后重试。"), code: "AVATAR_SAVE_FAILED" } };
  }
  return applyAvatarImage(runtime, assistantId, normalized.id, { expectedRevision });
}
