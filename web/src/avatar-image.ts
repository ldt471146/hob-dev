// 助手自定义图片头像：前端这一侧的引用类型、上限常量和读取地址。
//
// 服务端分支会把同样的内容放进 shared/assistant-avatar.ts（并给 shared/types.ts 的 Assistant 加上
// avatarImage / avatarRevision）。这里先放一份名字和取值都对齐的局部实现，前端不碰 shared/types.ts。
// 合并服务端分支后：删掉这个文件，把各处的 import 换成 "../../shared/assistant-avatar.ts"，
// 并删掉 AvatarFields（shared/types.ts 里已有这两个字段），调用处不用改。
import type { SpriteId } from "../../shared/types.ts";

/** 图片引用：规范化后 WebP 字节的 SHA-256，小写十六进制。 */
export type AvatarImageRef = { id: string };

/** 档案里的头像字段。服务端在 shared/types.ts 里加上这两个可选字段后就不再需要它。 */
export type AvatarFields = { avatarImage?: AvatarImageRef; avatarRevision?: number };

/** 头像三元组：实时事件、档案响应和上传响应都按它整体更新。 */
export type AssistantAvatarRef = { id: string; name: string; sprite: SpriteId } & AvatarFields;

/** 上传文件最多 2 MiB（含边界值 2,097,152 字节）。 */
export const AVATAR_MAX_INPUT_BYTES = 2 * 1024 * 1024;

/** 文件选择器接受的文件类型；真实格式由服务端按字节判定，这里只是提示。 */
export const AVATAR_INPUT_ACCEPT = "image/png,image/jpeg,image/webp";

/** 写头像必须带的请求头：跨站表单发不出来，配合 Cookie 一起用。 */
export const AVATAR_WRITE_HEADER = "X-Hob-Avatar-Request";
export const AVATAR_WRITE_HEADER_VALUE = "1";

const AVATAR_ID_RE = /^[0-9a-f]{64}$/;

export function isAvatarId(value: unknown): value is string {
  return typeof value === "string" && AVATAR_ID_RE.test(value);
}

// 这三个读取函数收 unknown：合并前 shared/types.ts 的 Assistant 还没有这两个字段，
// 合并后直接换成 shared/assistant-avatar.ts 的同名函数即可（签名更窄，调用处一样能过）。

/** 档案里的头像版本：旧档案没有就是 0。 */
export function avatarRevisionOf(assistant: unknown): number {
  const value = (assistant as AvatarFields | undefined)?.avatarRevision;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

/** 档案里的图片引用原样取出（不校验格式）；没有就 undefined。 */
export function avatarImageOf(assistant: unknown): AvatarImageRef | undefined {
  const ref = (assistant as AvatarFields | undefined)?.avatarImage;
  return ref && typeof ref.id === "string" ? ref : undefined;
}

/** 档案里有效的图片引用；引用格式不对就当没有图片，回落果冻。 */
export function avatarImageIdOf(assistant: unknown): string | undefined {
  const id = avatarImageOf(assistant)?.id;
  return isAvatarId(id) ? id : undefined;
}

/** 图片的读取地址：同源相对路径，浏览器自己带上 Cookie。 */
export function avatarImageUrl(assistantId: string, imageId: string): string {
  return `/api/assistants/${encodeURIComponent(assistantId)}/avatar/${imageId}.webp`;
}

// mock 模式（?mock=1）没有真服务端：上传后把对象 URL 登记在这里，图片照样能显示。
// 真实模式永远查不到，直接走同源 API 地址。
const localSources = new Map<string, string>();

export function registerLocalAvatarSource(assistantId: string, imageId: string, src: string): void {
  localSources.set(`${assistantId}/${imageId}`, src);
}

/** <img> 的 src：本地登记的优先，否则拼同源 API 地址。 */
export function avatarImageSrc(assistantId: string, imageId: string): string {
  return localSources.get(`${assistantId}/${imageId}`) ?? avatarImageUrl(assistantId, imageId);
}
