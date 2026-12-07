import type { TranslationEntry } from "../../../../shared/i18n-en.ts";

/** English for 任务详情 → 变更（文件清单、单文件 diff、整份 patch）。 */
export const jobChangesEn: Record<string, TranslationEntry> = {
  // 区头和汇总
  "变更": "Changes",
  "复制 patch": "Copy patch",
  "下载 patch": "Download patch",
  "已复制 patch": "Patch copied",
  "复制失败，请下载 patch": "Couldn't copy it — download the patch instead",
  "已下载 {name}": "Downloaded {name}",
  "读取 patch 失败：{error}": "Couldn't read the patch: {error}",
  "正在读取变更…": "Loading changes…",
  "无法读取变更：{error}": "Couldn't read the changes: {error}",
  "任务结束后可以看变更": "Changes show up once the job finishes",
  "这个任务没有改动文件。": "This job didn't change any files.",
  "改动太多，只列出了前 {n} 个文件。": "So many changes that only the first {n} files are listed.",

  // 文件行
  "新增的文件": "New file",
  "修改的文件": "Modified file",
  "删除的文件": "Deleted file",
  "重命名的文件": "Renamed file",
  "二进制文件，不显示 diff": "Binary file — no diff to show",

  // 展开的 diff
  "正在读取 diff…": "Loading diff…",
  "无法读取这个文件的改动：{error}": "Couldn't read this file's changes: {error}",
  "这个文件没有文本改动。": "No text changes in this file.",
  "还有 {n} 行，下载完整 patch": { one: "{n} more line — download the full patch", other: "{n} more lines — download the full patch" },
  "这个文件太大，只显示了前一部分，下载完整 patch": "This file is too large, so only the first part is shown — download the full patch",

  // 服务端同一块功能的报错（server/src/job-diff.ts、router-job-diff.ts）
  "这个任务没有可用的工作树（只读任务，或者工作树已经清理了），看不到改动。": "This job has no working tree left (read-only job, or the tree was cleaned up), so there are no changes to show.",
  "改动视图的 path 只能是任务工作树里的相对路径（{why}）。": "The path in the changes view must be a relative path inside the job's working tree ({why}).",
  "空路径": "empty path",
  "含空字符": "contains a null character",
  "不能是绝对路径": "must not be absolute",
  "不能含 ..": "must not contain ..",
  "解析后不在工作树内": "resolves outside the working tree",
  "指向了工作树外": "points outside the working tree",
  "读改动超时（{seconds} 秒），仓库太大或磁盘太慢。": "Timed out reading changes ({seconds}s): the repository is too large or the disk is too slow.",
  "读改动失败：{error}": "Couldn't read the changes: {error}",
  "这个文件没有改动：{path}": "No changes in this file: {path}",
  "读取任务改动失败：{error}": "Couldn't read the job's changes: {error}",
};
