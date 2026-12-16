import type { Assistant, Group } from "./types.ts";

export const ARCHIVE_WRITE_HEADER = "X-Hob-Archive-Request";
export const ARCHIVE_WRITE_HEADER_VALUE = "1";
export const ARCHIVE_CONFIRM_HEADER = "X-Hob-Archive-Confirm";

/** 已归档助手 / 群回收站接口返回的条目。 */
export interface ArchiveEntry {
  /** 归档目录名，后续恢复或删除时使用。 */
  name: string;
  /** 与 name 同值，供客户端把它当作不透明归档标识使用。 */
  archiveId: string;
  /** 归档前的助手或群 id；档案损坏或缺字段时省略。 */
  id?: string;
  /** 助手名或群名；档案损坏或缺字段时省略。 */
  displayName?: string;
  /** 从归档目录名解析的时间；解析失败时省略。 */
  archivedAt?: string;
  /** 完整快照，便于回收站显示原始名称和职责。 */
  assistant?: Assistant;
  group?: Group;
}

export interface ArchiveList {
  assistants: ArchiveEntry[];
  groups: ArchiveEntry[];
}
