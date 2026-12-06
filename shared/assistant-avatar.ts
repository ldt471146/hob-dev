// 助手自定义图片头像：接口地址、上限和引用的校验规则。前后端共用，避免两边各写一份。
import type { Assistant } from "./types.ts";

/** 上传文件最多 2 MiB（含边界值 2,097,152 字节）。 */
export const AVATAR_MAX_INPUT_BYTES = 2 * 1024 * 1024;
/** multipart 外壳（boundary、字段名、expectedRevision）留的余量。 */
export const AVATAR_MULTIPART_OVERHEAD = 16 * 1024;
/** 整个请求体最多 2 MiB + 16 KiB。 */
export const AVATAR_MAX_REQUEST_BYTES = AVATAR_MAX_INPUT_BYTES + AVATAR_MULTIPART_OVERHEAD;
/** 输入图片单边最多 4096 px。 */
export const AVATAR_MAX_INPUT_EDGE = 4096;
/** 输入图片总像素最多 1600 万（挡住解压炸弹）。 */
export const AVATAR_MAX_INPUT_PIXELS = 16_000_000;
/** 输出长边最多 512 px，不放大。 */
export const AVATAR_MAX_EDGE = 512;
/** 输出 WebP 最多 512 KiB。 */
export const AVATAR_MAX_OUTPUT_BYTES = 512 * 1024;
/** 每个助手最多留 64 张图片。 */
export const AVATAR_MAX_FILES = 64;
/** 每个助手最多留 32 MiB 图片。 */
export const AVATAR_MAX_BYTES = 32 * 1024 * 1024;
/** 一次上传最多占用多久（从开始读到写进档案）。 */
export const AVATAR_UPLOAD_TIMEOUT_MS = 30_000;
/** 同时处理的头像数量上限，超了回 429。 */
export const AVATAR_CONCURRENCY = 2;

/** 图片引用：规范化后 WebP 字节的 SHA-256，小写十六进制。 */
export const AVATAR_ID_RE = /^[0-9a-f]{64}$/;
/** 写头像必须带的请求头：跨站表单发不出来，配合 Cookie 一起用。 */
export const AVATAR_WRITE_HEADER = "X-Hob-Avatar-Request";
export const AVATAR_WRITE_HEADER_VALUE = "1";
/** 允许上传的真实格式（按字节判定，不看扩展名和 multipart 的 MIME）。 */
export const AVATAR_INPUT_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export const AVATAR_INPUT_ACCEPT = AVATAR_INPUT_TYPES.join(",");

export function isAvatarId(value: unknown): value is string {
  return typeof value === "string" && AVATAR_ID_RE.test(value);
}

/** 助手 id 的格式（slug）：store 之前先按它挡掉路径穿越。 */
export function isAssistantIdFormat(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64 && /^[a-z0-9][a-z0-9-]*$/.test(value);
}

/** 档案里的头像版本：旧档案没有就是 0。 */
export function avatarRevisionOf(assistant: Pick<Assistant, "avatarRevision"> | undefined): number {
  const value = assistant?.avatarRevision;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

/** 档案里有效的图片引用；引用格式不对就当没有图片，回落果冻。 */
export function avatarImageIdOf(assistant: { avatarImage?: { id?: unknown } } | undefined): string | undefined {
  const id = assistant?.avatarImage?.id;
  return isAvatarId(id) ? id : undefined;
}

/** 图片的读取地址：同源相对路径，浏览器自己带上 Cookie。 */
export function avatarImageUrl(assistantId: string, imageId: string): string {
  return `/api/assistants/${encodeURIComponent(assistantId)}/avatar/${imageId}.webp`;
}

/** 头像三元组：实时事件、档案响应和上传响应都按它整体更新。 */
export type AssistantAvatarRef = Pick<Assistant, "id" | "name" | "sprite"> & Pick<Assistant, "avatarImage" | "avatarRevision">;
