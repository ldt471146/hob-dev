// 撤销任务改动接口（server/src/job-revert.ts、router-job-revert.ts）的界面词条。
import type { TranslationEntry } from "../../../../shared/i18n-en.ts";

export const jobRevertEn: Record<string, TranslationEntry> = {
  "这个任务没有可用的工作树（只读任务，或者工作树已经清理了），没有可以撤销的改动。": "This job has no working tree left (read-only job, or the tree was cleaned up), so there is nothing to revert.",
  "任务还在运行，不能撤销。等这一轮结束再撤。": "The job is still running — wait for this round to finish before reverting.",
  "这个任务的工作树已经不在磁盘上了，没法撤销。": "This job's working tree is no longer on disk, so it can't be reverted.",
  "任务工作树的路径和 Git 仓库对不上，为了不碰主仓库，撤销被拒绝。": "The job's working-tree path doesn't match the Git repository, so the revert was refused to protect the main repository.",
  "撤销超时（{seconds} 秒），仓库太大或磁盘太慢。": "Timed out reverting ({seconds}s): the repository is too large or the disk is too slow.",
  "撤销失败：{error}": "Couldn't revert: {error}",
  "改动超过 {mb} MB，没法完整备份，撤销没有执行。": "The changes are over {mb} MB, so a complete backup isn't possible and nothing was reverted.",
  "撤销失败：{error}。改动已经备份在 {path}，可以手动恢复。": "Couldn't revert: {error}. The changes are backed up at {path} for manual recovery.",
  "缺少撤销写入标记，请求被拒绝。": "The revert write marker is missing — request refused.",
  "撤销要把 confirm 写成 revert。": "Reverting requires confirm to be \"revert\".",
};
