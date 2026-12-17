// 设置 → 备份与恢复的界面词条。
import type { TranslationEntry } from "../../../../shared/i18n-en.ts";

export const backupsEn: Record<string, TranslationEntry> = {
  "备份与恢复": "Backups & restore",
  "备份助手档案、群、技能、记忆、知识库和系统设置；缓存、日志、客户端文件、任务工作树和临时工作目录会排除。": "Backs up assistant profiles, groups, skills, memory, knowledge and system settings. Cache, logs, client files, job worktrees and temporary work folders are left out.",
  "每日自动备份时间：{time}（本地时区 {timezone}），默认保留 7 份。": "Daily automatic backup at {time} ({timezone}); 7 copies are kept by default.",
  "保留份数": "Copies to keep",
  "保留份数必须是 1 到 365 的整数。": "Copies to keep must be a whole number from 1 to 365.",
  "立即备份": "Back up now",
  "备份已创建": "Backup created",
  "恢复前安全备份": "Safety backup before restore",
  "每日自动备份": "Daily automatic backup",
  "手动备份": "Manual backup",
  "恢复": "Restore",
  "还没有备份": "No backups yet",
  "确认恢复": "Confirm restore",
  "恢复会覆盖当前数据（覆盖前会自动留一份当前状态的安全备份）并重启 Hob。": "Restoring overwrites the current data (a safety backup of the current state is saved first) and restarts Hob.",
  "恢复完成，正在重启，页面稍后会自动重新连接。": "Restore complete. Restarting; the page will reconnect automatically.",
  "恢复完成，请手动重启 Hob。": "Restore complete. Restart Hob manually.",
  "恢复已完成，请手动重启 Hob。重启前写入会被拒绝。": "Restore complete. Restart Hob manually; changes are rejected until then.",
  "正在恢复数据，请稍候…": "Restoring data…",
  "上次恢复没有完成，数据可能处于恢复前或恢复后的状态，请检查后再继续使用。": "The last restore did not finish. Data may be in its pre-restore or post-restore state; check it before continuing.",
};
