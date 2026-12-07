// 任务详情「变更」区的纯逻辑：文件状态、路径省略、unified patch 拆行与截断。
// 接口和字段见 server/src/job-diff.ts（GET /api/jobs/:id/diff，只读）。
import { t } from "../../shared/i18n.ts";
import type { JobStatus } from "../../shared/types.ts";

/** 一个文件相对基线的改动类型：新增、修改、删除、重命名。 */
export type DiffStatus = "A" | "M" | "D" | "R";

export interface DiffFile {
  path: string;
  status: DiffStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  /** 重命名前的路径（status 为 R 时才有） */
  oldPath?: string;
}

/** `GET /api/jobs/:id/diff` 的响应。 */
export interface JobDiff {
  jobId: string;
  /** 基线提交的短 sha */
  base: string;
  stat: { files: number; additions: number; deletions: number };
  files: DiffFile[];
  /** 文件太多，files 只给了前一部分（stat.files 是真实条数） */
  truncated?: true;
}

/** 单个文件 / 整份 patch 的文本：服务端超限时只给前一部分，并带 X-Hob-Diff-Truncated: 1。 */
export interface JobDiffText {
  text: string;
  truncated: boolean;
}

/** `GET /api/jobs/:id/revert/preview` 的响应：撤销会动哪些文件、删掉几个新建的、备份多大。 */
export interface JobRevertPreview {
  jobId: string;
  /** 基线提交的短 sha */
  base: string;
  files: { path: string; status: DiffStatus }[];
  /** 其中任务新建的文件：撤销时会被删掉 */
  removedFiles: number;
  /** 备份 patch 的字节数 */
  patchBytes: number;
  /** 量大小到了上限，patchBytes 只是下限（真实改动更大） */
  patchTruncated?: true;
  /** 任务还在跑：这时不能撤 */
  running: boolean;
}

/** `POST /api/jobs/:id/revert` 的响应：撤销成功，备份的 patch 在 backupPath。 */
export interface JobRevertResult {
  ok: true;
  restored: { files: number; removedFiles: number };
  /** 撤销前备份的 patch 路径（用户之后可以手动恢复）；没有改动可撤时为 null */
  backupPath: string | null;
}

/** 任务结束后才有改动可看：运行中、排队、待确认、受阻都不拉，避免反复请求。 */
export function jobDiffReady(status: JobStatus): boolean {
  return status === "done" || status === "failed" || status === "stopped";
}

/** 撤销按钮为什么不能点：任务还没结束。能撤时给空串。 */
export function revertBlockedText(status: JobStatus): string {
  return jobDiffReady(status) ? "" : t("任务运行中，结束后可以撤销");
}

/** 搜索框和筛选条从第几个文件开始出现：少的时候一眼看得完，不用给控件。 */
export const DIFF_FILTER_MIN_FILES = 8;

/** 文件超过这么多先折起来（只给一行「改了 N 个文件，展开」），展开后才有搜索和筛选。 */
export const DIFF_FOLD_MIN_FILES = 20;

/** 文件筛选：全部、只看新增、只看删除、只看修改。 */
export type DiffFilter = "all" | "A" | "D" | "M";

/**
 * 按路径和状态过滤文件。路径不分大小写、重命名的旧路径也算命中；
 * 「只看修改」把重命名（R）算进来——改名也是改，否则它只在「全部」里看得到。
 */
export function filterDiffFiles(files: DiffFile[], query: string, filter: DiffFilter): DiffFile[] {
  const needle = query.trim().toLowerCase();
  return files.filter((file) => {
    if (filter === "A" && file.status !== "A") return false;
    if (filter === "D" && file.status !== "D") return false;
    if (filter === "M" && file.status !== "M" && file.status !== "R") return false;
    if (!needle) return true;
    return file.path.toLowerCase().includes(needle) || Boolean(file.oldPath?.toLowerCase().includes(needle));
  });
}

/** 徽标上的字母只有 A/M/D/R，说明文字用这个（悬停和读屏用）。 */
export function diffStatusText(status: DiffStatus): string {
  if (status === "A") return t("新增的文件");
  if (status === "D") return t("删除的文件");
  if (status === "R") return t("重命名的文件");
  return t("修改的文件");
}

/**
 * 列表里的路径：太长的中间省略，头和尾（文件名）都留着。
 * 重命名两边各留一段，箭头不能被省略掉。
 */
export function diffPathLabel(file: DiffFile, max = 52): string {
  if (!file.oldPath) return middleEllipsis(file.path, max);
  const half = Math.max(10, Math.floor((max - 3) / 2));
  return `${middleEllipsis(file.oldPath, half)} → ${middleEllipsis(file.path, half)}`;
}

/** 悬停时看的全路径：重命名写两边。 */
export function diffPathTitle(file: DiffFile): string {
  return file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
}

/** 中间省略：按字符（不是 UTF-16 码元）截，emoji 这类不会被切成两半。 */
export function middleEllipsis(text: string, max = 52): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const keep = Math.max(2, max - 1);
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - tail).join("")}`;
}

/** patch 拆出来的一行：hunk 头、上下文、加、删。 */
export type PatchRowKind = "hunk" | "ctx" | "add" | "del";

export interface PatchRow {
  kind: PatchRowKind;
  /** 这一行在旧文件里的行号（新增的行没有） */
  oldNo?: number;
  /** 这一行在新文件里的行号（删除的行没有） */
  newNo?: number;
  /** 去掉行首标记后的内容（hunk 头是原文） */
  text: string;
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * 把单个文件的 unified patch 拆成一行一行，按行渲染（几千行塞进一个 `<pre>` 会卡）。
 * 文件头（diff --git / index / --- / +++ / mode / Binary files）不显示：文件名和状态上面那行已经写了。
 */
export function parsePatch(patch: string): PatchRow[] {
  const lines = patch.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const rows: PatchRow[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  for (const line of lines) {
    const hunk = HUNK.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      rows.push({ kind: "hunk", text: line });
      continue;
    }
    if (!inHunk) continue;
    // "\ No newline at end of file"：不是内容行，行号也不动
    if (line.startsWith("\\")) continue;
    if (line.startsWith("+")) rows.push({ kind: "add", newNo: newNo++, text: line.slice(1) });
    else if (line.startsWith("-")) rows.push({ kind: "del", oldNo: oldNo++, text: line.slice(1) });
    else if (line.startsWith(" ")) rows.push({ kind: "ctx", oldNo: oldNo++, newNo: newNo++, text: line.slice(1) });
    // 空行：正常 git 会给上下文行留一个前导空格，真遇到空的就按上下文算，行号照常前进
    else rows.push({ kind: "ctx", oldNo: oldNo++, newNo: newNo++, text: line });
  }
  return rows;
}

/** 一次最多渲染这么多行：再多交给下载，页面不至于因为几千个节点卡住。 */
export const PATCH_ROW_LIMIT = 2000;

/** 截到上限，剩下的报个数。 */
export function patchView(rows: PatchRow[], limit = PATCH_ROW_LIMIT): { rows: PatchRow[]; hidden: number } {
  if (rows.length <= limit) return { rows, hidden: 0 };
  return { rows: rows.slice(0, limit), hidden: rows.length - limit };
}
