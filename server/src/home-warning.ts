// Windows 上数据目录如果落在 OneDrive 同步目录里，同步客户端会短暂锁住文件，原子写的 rename 就会偶发 EPERM。
// 这里只负责识别和给一句提示；真正的写入容错在 fs-retry.ts。
import { t } from "../../shared/i18n.ts";

function normalize(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "").toLowerCase();
}

/** 数据目录是否在 OneDrive 同步目录下（按路径分段和环境变量里的 OneDrive 根目录判断）。 */
export function isUnderOneDrive(home: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof home !== "string" || !home.trim()) return false;
  const target = normalize(home);
  const roots = [env.OneDrive, env.OneDriveConsumer, env.OneDriveCommercial]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map(normalize);
  if (roots.some((root) => root.length > 0 && (target === root || target.startsWith(`${root}/`)))) return true;
  return target.split("/").some((part) => part === "onedrive" || part.startsWith("onedrive - ") || part.startsWith("onedrive-"));
}

/** 给日志和「设置 → 关于」用的一句提示；不在 OneDrive 里返回 undefined。 */
export function oneDriveWarning(home: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!isUnderOneDrive(home, env)) return undefined;
  return t("数据目录在 OneDrive 同步目录里：OneDrive 同步时会锁住文件，可能导致写入失败。建议把数据目录移到本地目录（设置环境变量 HOB_HOME）。");
}
