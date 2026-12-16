/** 本地数据备份接口契约。备份内容只在服务端读写，不提供下载接口。 */
export const BACKUP_WRITE_HEADER = "X-Hob-Backup-Request";
export const BACKUP_WRITE_HEADER_VALUE = "1";
export const BACKUP_RESTORE_CONFIRM = "restore";

export type BackupKind = "manual" | "automatic" | "safety";
export type BackupState = "ready" | "restoring" | "pending-restart" | "error";

export interface BackupView {
  id: string;
  kind: BackupKind;
  state: "ready";
  createdAt: string;
  fileCount: number;
  sizeBytes: number;
}

export interface BackupSettings {
  retentionCount: number;
  dailyTime: string;
  timezone: string;
}

export interface BackupListResult {
  backups: BackupView[];
  settings: BackupSettings;
  restoreState?: { state: Exclude<BackupState, "ready">; updatedAt: string; backupId?: string };
}

export interface BackupCreateResult {
  backup: BackupView;
}

export interface BackupRestoreResult {
  ok: true;
  restored: BackupView;
  safetyBackup: BackupView;
  restartScheduled: boolean;
  pendingRestart: boolean;
}
