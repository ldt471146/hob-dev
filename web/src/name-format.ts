import { currentLocale } from "../../shared/i18n.ts";

/** 中文句子里的英文人名两侧留空格；英文文案的空格由译文提供。 */
export function sendName(name: string, tail = true): string {
  if (currentLocale() === "en") return name;
  const latin = (c: string | undefined) => Boolean(c && /[A-Za-z0-9]/.test(c));
  return `${latin(name[0]) ? " " : ""}${name}${tail && latin(name.at(-1)) ? " " : ""}`;
}
