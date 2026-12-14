// 「我安装的」：事实来源已经搬到服务端账本（HOB_HOME/system/community-installs.json，GET /api/community/installs）。
// 这个文件只做两件事：
// 1) 读服务端账本 + 一份进程内缓存（同步给导航角标用）；
// 2) 把老版本存在 localStorage 里的记录一次性迁移过去（只写目标 id 和版本，baseline 标 unknown，R17）。
import type { CommunityInstallView, CommunityLocalInstallRecordV1 } from "../../../shared/community.ts";
import { community } from "../api.ts";

/** 老版本 localStorage 的键；迁移成功后清掉，避免下次重复提交。 */
const KEY = "hob.community.installed";
/** 迁移过的标记：即使 localStorage 里已经空了也记一下。 */
const MIGRATED = "hob.community.installed.migrated";

function readLocal(): CommunityLocalInstallRecordV1[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is CommunityLocalInstallRecordV1 => Boolean(item) && typeof item === "object" && typeof (item as CommunityLocalInstallRecordV1).id === "string");
  } catch {
    return [];
  }
}

function clearLocal(): void {
  try {
    localStorage.removeItem(KEY);
    localStorage.setItem(MIGRATED, new Date().toISOString());
  } catch { /* 浏览器不让写就算了：下次还会再提交一遍，服务端按 id 去重 */ }
}

/** 有没有还没迁移的老记录（界面提示用）。 */
export function hasLocalInstalls(): boolean {
  return readLocal().length > 0;
}

/**
 * 一次性迁移：把 localStorage 里的老记录交给服务端账本。
 * 服务端按 id 去重（已有的跳过），所以重复提交是安全的；失败时保留 localStorage，下次再试。
 */
export async function migrateLocalInstalls(): Promise<{ imported: number; skipped: number } | null> {
  const records = readLocal();
  if (!records.length) return null;
  const result = await community.importLocal(records);
  clearLocal();
  return result;
}

let cache: CommunityInstallView[] = [];

/** 同步读缓存（导航角标、已安装标记）：先调用 refreshCommunityInstalls 才有值。 */
export function cachedCommunityInstalls(): CommunityInstallView[] {
  return cache;
}

/** 拉服务端账本；顺带先做一次 localStorage 迁移。 */
export async function refreshCommunityInstalls(): Promise<CommunityInstallView[]> {
  try {
    await migrateLocalInstalls();
  } catch (error) {
    // 迁移失败不挡列表：账本里已有的照样显示，老记录下次再迁
    console.error("migrate local installs failed:", error);
  }
  const result = await community.installs();
  cache = result.installs;
  return cache;
}

/** 某个社区包装过没有、装的是哪个版本（多个版本时取第一条）。 */
export function installedVersionOf(installs: CommunityInstallView[], id: string): string | null {
  return installs.find((item) => item.communityId === id)?.installedVersion ?? null;
}
