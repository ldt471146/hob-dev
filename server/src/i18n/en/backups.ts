// 备份与恢复接口（server/src/backups.ts、router-backups.ts）的错误词条。
import type { TranslationEntry } from "../../../../shared/i18n-en.ts";

export const backupsEn: Record<string, TranslationEntry> = {
  "缺少备份写入标记，请求被拒绝。": "The backup write marker is missing — request refused.",
  "备份操作失败：{error}": "Backup failed: {error}",
  "恢复已完成，重启 Hob 前不能继续写入。": "Restore is complete. Changes are rejected until Hob is restarted.",
  "有任务或助手正在运行，请等它们结束后再备份。": "Jobs or assistants are still running. Wait for them to finish before backing up.",
  "保留份数必须是 1 到 365 的整数。": "Copies to keep must be a whole number from 1 to 365.",
  "每日备份时间必须是 HH:mm 格式的本地时间。": "The daily backup time must be local time in HH:mm format.",
  "已有恢复正在进行，或恢复后等待重启。": "A restore is already running, or Hob is waiting for a restart after a restore.",
  "恢复前必须确认：body 里写 confirm: \"restore\"。": "Confirm the restore first: send confirm: \"restore\" in the body.",
  "备份编号无效。": "Invalid backup id.",
  "备份不存在或无效。": "Backup not found or invalid.",
  "备份目录是符号链接，已拒绝。": "The backup folder is a symbolic link; refused.",
  "备份清单缺失或损坏。": "The backup manifest is missing or damaged.",
  "备份数据目录缺失或无效。": "The backup data folder is missing or invalid.",
  "备份文件与清单不一致。": "The backup files do not match the manifest.",
  "备份含有不安全的符号链接。": "The backup contains an unsafe symbolic link.",
  "备份数据包含符号链接，已拒绝：{path}": "Backup data contains a symbolic link; refused: {path}",
  "恢复目标是符号链接，拒绝覆盖：{path}": "The restore target is a symbolic link; refusing to overwrite: {path}",
  "已有恢复正在进行。": "A restore is already in progress.",
  "有任务正在运行、排队或等待回复，请全部结束后再恢复。": "Jobs are running, queued or waiting for a reply. Wait until all finish before restoring.",
  "有助手正在回复，请等这一轮结束后再恢复。": "An assistant is replying. Wait for the turn to finish before restoring.",
  "群里有助手正在回复，请等这一轮结束后再恢复。": "An assistant in a group is replying. Wait for the turn to finish before restoring.",
  "有写入操作正在完成，请稍后再恢复。": "A write is still finishing. Try restoring again shortly.",
};
