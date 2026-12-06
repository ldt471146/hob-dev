// 「我安装的」的本地记录：服务端的导入记录还不带来源（见 COMMUNITY-API.md 第 5 节），
// 所以社区包装完以后在这里记一份 —— 只记 id、版本、名字和它建出来的对象，不存包内容。
// 换浏览器/清缓存会丢，丢了也只是少了「我安装的」这一页，不影响已经导入的助手和群。
import type { CommunityKind } from "../../../shared/community.ts";

export interface CommunityInstallRecord {
  /** 社区里的包标识（索引里的 id）。 */
  id: string;
  version: string;
  name: string;
  kind: CommunityKind;
  /** 导入完成的时间（ISO）。 */
  importedAt: string;
  /** 当时索引叫什么名字，用来显示「来自 …」。 */
  sourceName?: string;
  /** 这次导入建出来的助手（群里是成员）；ref 是包里的引用，用来对上技能归属。 */
  assistants: { ref?: string; id: string; name: string }[];
  group?: { id: string; name: string };
  /** 这次导入放进隔离区的技能，卸载时可以选择一并删掉。 */
  skills: { owner: string; name: string }[];
}

const KEY = "hob.community.installed";
const MAX = 60;

function read(): CommunityInstallRecord[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is CommunityInstallRecord => Boolean(item) && typeof item === "object" && typeof (item as CommunityInstallRecord).id === "string");
  } catch {
    return [];
  }
}

function write(list: CommunityInstallRecord[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(-MAX)));
  } catch {
    /* 浏览器不让存就只是少了这一页的记录 */
  }
}

/** 新的在前。 */
export function loadCommunityInstalls(): CommunityInstallRecord[] {
  return read().reverse();
}

/** 装完记一笔：同一个包同一版本只留一条（重复导入会覆盖成最新那次建出来的对象）。 */
export function rememberCommunityInstall(record: CommunityInstallRecord): void {
  const rest = read().filter((item) => !(item.id === record.id && item.version === record.version));
  write([...rest, record]);
}

/** 卸载后把这一条去掉；版本不给就删这个包的全部记录。 */
export function forgetCommunityInstall(id: string, version?: string): void {
  write(read().filter((item) => item.id !== id || (version !== undefined && item.version !== version)));
}

/** 某个社区包装过没有、装的是哪个版本（多个版本时取最后一条）。 */
export function installedCommunityVersion(id: string): string | null {
  const hit = loadCommunityInstalls().find((item) => item.id === id);
  return hit?.version ?? null;
}
