import { t } from "./i18n.ts";
import { distinctPetSprite, parsePetDirect } from "./pet.ts";
import type { Assistant, CreateAssistantBody } from "./types.ts";

export const ASSISTANT_NAME_LIMIT = 40;
export const DUTY_LIMIT = 8;

export function assistantNameError(name: unknown): string | null {
  if (typeof name !== "string" || !name.trim()) return t("请为助手命名。");
  if ([...name.trim()].length > ASSISTANT_NAME_LIMIT) return t("助手名字最多 {n} 个字。", { n: ASSISTANT_NAME_LIMIT });
  return null;
}

export function assistantSlugBase(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function assistantNameTaken(assistants: Pick<Assistant, "id" | "name">[], name: string, id: string): boolean {
  return assistants.some(a => a.id === id || a.name.trim().toLowerCase() === name.toLowerCase());
}

/** 头像下方的一行职责按字符截断，保留完整的 Unicode 字符。 */
export function clampDuty(value: string, max = DUTY_LIMIT): string {
  return [...value.trim().replace(/\s+/g, " ")].slice(0, max).join("").trimEnd();
}

export function assistantDetails(body: CreateAssistantBody) {
  if ([body.duty, body.dutyLong, body.instructions, body.persona].some(value => value !== undefined && typeof value !== "string")) {
    throw new Error(t("职责和人格必须是文字。"));
  }
  // 新界面传 persona，旧界面还传 instructions：两边都认，存下来的助手两个字段都写
  const persona = (body.persona ?? body.instructions)?.trim();
  return {
    name: body.name.trim(),
    duty: clampDuty(body.duty ?? ""),
    dutyLong: body.dutyLong?.trim() ?? "",
    ...(persona ? { persona, instructions: persona } : {}),
  };
}

export function manualAssistantSprite(sprite: unknown, taken: string[]): string {
  if (sprite === undefined) return distinctPetSprite(undefined, taken);
  if (typeof sprite === "string" && parsePetDirect(sprite)) return sprite;
  throw new Error(t("头像无效。"));
}

export function assistantAbilities(raw: unknown): NonNullable<Assistant["abilities"]> {
  const defaults = { exec: true, write: true, image: true };
  if (raw === undefined) return defaults;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(t("能力开关只能是开启或关闭。"));
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(defaults, key) || typeof value !== "boolean") throw new Error(t("能力开关只能是开启或关闭。"));
    defaults[key as keyof typeof defaults] = value;
  }
  return defaults;
}

/**
 * 新建助手默认开多话题：不传（undefined）也是开，只有显式 false 才是单会话。
 * 创建接口、草稿建助手和前端假后端共用这一条规则。
 */
export function assistantTopicsEnabled(choice?: boolean): boolean {
  return choice !== false;
}

export function assistantGreeting(name: string, duty?: string): string {
  return duty ? t("我是{assistant}，负责{duty}。", { assistant: name, duty }) : t("我是{assistant}，有什么想让我帮忙的？", { assistant: name });
}
