// 任务详情里的「变更」区：改了几个文件、每个文件改了什么、复制 / 下载整份 patch、撤销这次改动。
// 数据来自 GET /api/jobs/:id/diff（只读，见 server/src/router-job-diff.ts）；任务结束后才拉，不轮询。
// 撤销：GET /api/jobs/:id/revert/preview 拿清单，确认后 POST /api/jobs/:id/revert（服务端先备份成 patch）。
import { useEffect, useMemo, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { Job } from "../../../shared/types.ts";
import { ApiError } from "../api.ts";
import { copyText } from "../clipboard.ts";
import { downloadTextFile } from "../download.ts";
import { Icon } from "../icons.tsx";
import {
  DIFF_FILTER_MIN_FILES,
  DIFF_FOLD_MIN_FILES,
  diffPathLabel,
  diffPathTitle,
  diffStatusText,
  filterDiffFiles,
  jobDiffReady,
  parsePatch,
  patchView,
  revertBlockedText,
  type DiffFile,
  type DiffFilter,
  type JobDiff,
  type JobDiffText,
  type JobRevertPreview,
  type PatchRow,
} from "../job-changes.ts";
import { loadJobDiff, loadJobDiffFile, loadJobDiffPatch, loadJobRevertPreview, revertJobChanges, setNotice } from "../store.ts";
import { DialogShell } from "./DialogShell.tsx";

/** 一次读取：读到了、读失败、没得读（没有工作树，整区不显示）。 */
type Loaded<T> = { status: "loading" } | { status: "ok"; value: T } | { status: "error"; message: string } | { status: "none" };

/** 没有文件时给同一个空数组：useMemo 不用每次重算。 */
const NO_FILES: DiffFile[] = [];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 撤销接口的错误码翻成人话；预览失败和撤销失败各用各的前缀。 */
function revertErrorText(error: unknown, action: "preview" | "revert"): string {
  if (error instanceof ApiError) {
    if (error.code === "JOB_RUNNING") return t("任务还在运行，结束后再撤销。");
    if (error.code === "JOB_NO_WORKTREE") return t("这个任务没有可用的工作树，没法撤销。");
    if (error.code === "JOB_REVERT_FORBIDDEN") return t("没有权限撤销这次改动。");
    if (error.code === "JOB_REVERT_CONFIRM_REQUIRED") return t("撤销没有成功：缺少确认标记。");
    // 服务端的失败原因已经写成人话（含备份路径），原样给它
    if (error.code === "JOB_REVERT_FAILED") return error.message;
  }
  return action === "preview"
    ? t("无法读取撤销预览：{error}", { error: errorText(error) })
    : t("撤销改动失败：{error}", { error: errorText(error) });
}

/**
 * 变更区。没有工作树（只读任务、工作树已清理）时整区不出现；
 * 任务还在跑时只留一行灰字和禁用的撤销按钮，等结束再拉。
 */
export function JobChanges({ job }: { job: Job }) {
  const usable = Boolean(job.worktree && !job.worktree.cleanedUp);
  const ready = usable && jobDiffReady(job.status);
  const [summary, setSummary] = useState<Loaded<JobDiff>>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [patches, setPatches] = useState<Record<string, Loaded<JobDiffText>>>({});
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<DiffFilter>("all");
  const [expanded, setExpanded] = useState(false);
  const [preview, setPreview] = useState<JobRevertPreview | null>(null);
  const [reverting, setReverting] = useState(false);
  const [revertError, setRevertError] = useState("");
  // 展开的请求回来时任务可能已经换了：只认当前这个任务
  const current = useRef(job.id);
  current.current = job.id;

  useEffect(() => {
    setOpen(null);
    setPatches({});
    setQuery("");
    setFilter("all");
    setExpanded(false);
    setPreview(null);
    setRevertError("");
    if (!ready) {
      setSummary({ status: "loading" });
      return;
    }
    let live = true;
    setSummary({ status: "loading" });
    void loadJobDiff(job.id).then((value) => {
      if (live) setSummary({ status: "ok", value });
    }).catch((error: unknown) => {
      if (!live) return;
      // 没有工作树：整区不显示，不报错
      if (error instanceof ApiError && error.code === "JOB_NO_WORKTREE") setSummary({ status: "none" });
      else setSummary({ status: "error", message: errorText(error) });
    });
    return () => { live = false; };
  }, [job.id, ready, attempt]);

  const files = summary.status === "ok" ? summary.value.files : NO_FILES;
  const shown = useMemo(() => filterDiffFiles(files, query, filter), [files, query, filter]);
  // 文件多到一眼看不完才给搜索和筛选；再多就先折起来
  const searchable = files.length > DIFF_FILTER_MIN_FILES;
  const foldable = files.length > DIFF_FOLD_MIN_FILES;

  if (!usable) return null;
  if (summary.status === "none") return null;

  const filters: { id: DiffFilter; label: string }[] = [
    { id: "all", label: t("全部") },
    { id: "A", label: t("只看新增") },
    { id: "D", label: t("只看删除") },
    { id: "M", label: t("只看修改") },
  ];

  /** 复制 / 下载整份 patch：都现取一次，失败也说一声。 */
  const patchAction = async (kind: "copy" | "download") => {
    if (busy) return;
    setBusy(true);
    try {
      const patch = await loadJobDiffPatch(job.id);
      const name = `${job.id}.patch`;
      if (kind === "copy") setNotice((await copyText(patch.text)) ? t("已复制 patch") : t("复制失败，请下载 patch"));
      else {
        downloadTextFile(name, patch.text);
        setNotice(t("已下载 {name}", { name }));
      }
    } catch (error) {
      setNotice(t("读取 patch 失败：{error}", { error: errorText(error) }));
    } finally {
      setBusy(false);
    }
  };

  /** 展开一个文件：一次只展开一个，patch 取过就留着（上次读失败的话再点一次重试）。 */
  const toggle = (file: DiffFile) => {
    if (open === file.path) {
      setOpen(null);
      return;
    }
    setOpen(file.path);
    if (patches[file.path] && patches[file.path].status !== "error") return;
    const id = job.id;
    setPatches((all) => ({ ...all, [file.path]: { status: "loading" } }));
    void loadJobDiffFile(id, file.path).then((value) => {
      if (current.current === id) setPatches((all) => ({ ...all, [file.path]: { status: "ok", value } }));
    }).catch((error: unknown) => {
      if (current.current === id) setPatches((all) => ({ ...all, [file.path]: { status: "error", message: errorText(error) } }));
    });
  };

  /** 点撤销：先问服务端要预览，再把清单摆到确认框里；任务在跑就只给原因。 */
  const openRevert = async () => {
    if (reverting) return;
    setReverting(true);
    setRevertError("");
    try {
      const value = await loadJobRevertPreview(job.id);
      if (!value.files.length) {
        setNotice(t("这个任务没有改动文件。"));
        return;
      }
      setPreview(value);
      setRevertError(value.running ? t("任务还在运行，结束后再撤销。") : "");
    } catch (error) {
      setNotice(revertErrorText(error, "preview"));
    } finally {
      setReverting(false);
    }
  };

  /** 确认撤销：成功后重新拉变更区（应该变空态），并告诉用户备份在哪。 */
  const confirmRevert = async () => {
    if (!preview || reverting) return;
    setReverting(true);
    setRevertError("");
    try {
      const result = await revertJobChanges(job.id);
      setPreview(null);
      setNotice(result.backupPath ? t("已撤销，备份在 {path}", { path: result.backupPath }) : t("已撤销，没有改动需要备份"));
      setAttempt((value) => value + 1);
    } catch (error) {
      setRevertError(revertErrorText(error, "revert"));
    } finally {
      setReverting(false);
    }
  };

  // 任务还在跑时也给按钮，只是禁用：用户能看到「结束后可以撤销」
  const showRevert = !ready || (summary.status === "ok" && files.length > 0);

  return (
    <div className="jc">
      {ready ? (
        <>
          <div className="jc-head">
            <strong className="jc-title">{t("变更")}</strong>
            {summary.status === "ok" ? (
              <>
                <span className="jc-count">{t("{n} 个文件", { n: summary.value.stat.files })}</span>
                <span className="jc-add">+{summary.value.stat.additions}</span>
                <span className="jc-del">−{summary.value.stat.deletions}</span>
              </>
            ) : null}
            <span className="sp" />
            <button type="button" className="hob-btn hob-btn-compact" disabled={busy} onClick={() => void patchAction("copy")}>
              {t("复制 patch")}
            </button>
            <button type="button" className="hob-btn hob-btn-compact" disabled={busy} onClick={() => void patchAction("download")}>
              {t("下载 patch")}
            </button>
          </div>
          {summary.status === "loading" ? <div className="jc-note">{t("正在读取变更…")}</div> : null}
          {summary.status === "error" ? (
            <div className="jc-error">
              {t("无法读取变更：{error}", { error: summary.message })}{" "}
              <button type="button" className="jd-more" onClick={() => setAttempt(attempt + 1)}>{t("重试")}</button>
            </div>
          ) : null}
          {summary.status === "ok" && !files.length ? <div className="jc-note">{t("这个任务没有改动文件。")}</div> : null}
          {summary.status === "ok" && files.length ? (
            <>
              {foldable && !expanded ? (
                <button type="button" className="jc-fold" onClick={() => setExpanded(true)}>
                  {t("改了 {n} 个文件，展开", { n: files.length })}
                </button>
              ) : (
                <>
                  {searchable ? (
                    <div className="jc-tools">
                      <input
                        className="jc-search"
                        type="search"
                        value={query}
                        placeholder={t("搜索文件路径")}
                        aria-label={t("搜索文件路径")}
                        onChange={(event) => setQuery(event.target.value)}
                      />
                      <div className="jc-filters" role="group" aria-label={t("筛选文件")}>
                        {filters.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            className={`jc-chip${filter === item.id ? " on" : ""}`}
                            aria-pressed={filter === item.id}
                            onClick={() => setFilter(item.id)}
                          >
                            {item.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  {shown.length ? (
                    <div className="jc-files">
                      {shown.map((file) => {
                        const isOpen = open === file.path;
                        return (
                          <div className={`jc-file${isOpen ? " open" : ""}`} key={`${file.oldPath ?? ""}:${file.path}`}>
                            {file.binary ? (
                              <div className="jc-row">
                                <span className={`jc-badge s-${file.status}`} title={diffStatusText(file.status)}>{file.status}</span>
                                <span className="jc-path" title={diffPathTitle(file)}>{diffPathLabel(file)}</span>
                              </div>
                            ) : (
                              <button type="button" className="jc-row" aria-expanded={isOpen} title={diffPathTitle(file)} onClick={() => toggle(file)}>
                                <span className={`jc-badge s-${file.status}`} title={diffStatusText(file.status)}>{file.status}</span>
                                <span className="jc-path">{diffPathLabel(file)}</span>
                                <span className="jc-num add">+{file.additions}</span>
                                <span className="jc-num del">−{file.deletions}</span>
                                <Icon name="down" size={14} className="jc-arrow" />
                              </button>
                            )}
                            {file.binary ? <div className="jc-bin">{t("二进制文件，不显示 diff")}</div> : null}
                            {isOpen ? <FilePatch load={patches[file.path]} onDownload={() => void patchAction("download")} /> : null}
                          </div>
                        );
                      })}
                    </div>
                  ) : <div className="jc-note">{t("没有匹配的文件")}</div>}
                  {foldable ? <button type="button" className="jc-more" onClick={() => setExpanded(false)}>{t("收起")}</button> : null}
                </>
              )}
              {summary.value.truncated ? <div className="jc-note">{t("改动太多，只列出了前 {n} 个文件。", { n: files.length })}</div> : null}
            </>
          ) : null}
        </>
      ) : <div className="jc-note">{t("任务结束后可以看变更")}</div>}
      {showRevert ? (
        <div className="jc-revert">
          <button
            type="button"
            className="hob-btn hob-btn-compact hob-btn-danger"
            disabled={!ready || !files.length || reverting}
            onClick={() => void openRevert()}
          >
            {t("撤销这次改动")}
          </button>
          {ready ? null : <span className="jc-note">{revertBlockedText(job.status)}</span>}
        </div>
      ) : null}
      {preview ? (
        <RevertDialog
          preview={preview}
          busy={reverting}
          error={revertError}
          onClose={() => { if (!reverting) { setPreview(null); setRevertError(""); } }}
          onConfirm={() => void confirmRevert()}
        />
      ) : null}
    </div>
  );
}

/** 撤销确认框：几个文件、几个新建的会删掉、会先备份；勾选「我确认撤销」才能点确认。 */
function RevertDialog({ preview, busy, error, onClose, onConfirm }: {
  preview: JobRevertPreview;
  busy: boolean;
  error?: string;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  return (
    <DialogShell
      label={t("撤销这次改动")}
      title={t("撤销这次改动")}
      dismissible={!busy}
      onClose={onClose}
      onSubmit={(event) => { event.preventDefault(); if (confirmed && !busy && !preview.running) onConfirm(); }}
      actions={<>
        <button type="button" className="hob-btn" disabled={busy} onClick={onClose}>{t("取消")}</button>
        <button type="submit" className="hob-btn hob-btn-danger" disabled={!confirmed || busy || preview.running}>
          {busy ? t("正在撤销…") : t("撤销这次改动")}
        </button>
      </>}
    >
      <p className="jc-revert-line">{t("会把这 {n} 个文件恢复到任务开始时的状态", { n: preview.files.length })}</p>
      {preview.removedFiles > 0 ? (
        <p className="jc-revert-line danger">{t("其中 {n} 个是任务新建的文件，会被删掉", { n: preview.removedFiles })}</p>
      ) : null}
      <p className="jc-revert-line muted">{t("撤销前会先备份成 patch，撤销后仍可手动恢复")}</p>
      <label className="ctx-check">
        <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
        <span>{t("我确认撤销")}</span>
      </label>
      {error ? <div className="gcreate-error" role="alert">{error}</div> : null}
    </DialogShell>
  );
}

/** 一个文件的 unified diff：按行渲染，几千行也只画前 2000 行。 */
function FilePatch({ load, onDownload }: { load?: Loaded<JobDiffText>; onDownload: () => void }) {
  // 大 patch 只在拿到时拆一次：父组件因为别的原因重画时不重复解析
  const view = useMemo(() => patchView(parsePatch(load?.status === "ok" ? load.value.text : "")), [load]);
  if (!load || load.status === "loading") return <div className="jc-note">{t("正在读取 diff…")}</div>;
  if (load.status === "error") return <div className="jc-error">{t("无法读取这个文件的改动：{error}", { error: load.message })}</div>;
  if (load.status === "none") return null;
  return (
    <div className="jc-patch">
      {view.rows.length ? (
        <div className="jc-lines">
          {view.rows.map((row, index) => <PatchLine key={index} row={row} />)}
        </div>
      ) : <div className="jc-note">{t("这个文件没有文本改动。")}</div>}
      {view.hidden ? (
        <button type="button" className="jc-more" onClick={onDownload}>{t("还有 {n} 行，下载完整 patch", { n: view.hidden })}</button>
      ) : null}
      {load.value.truncated ? (
        <button type="button" className="jc-more" onClick={onDownload}>{t("这个文件太大，只显示了前一部分，下载完整 patch")}</button>
      ) : null}
    </div>
  );
}

/** 一行：新旧两个行号、行首标记、内容。等宽字体，横向滚动，不折行。 */
function PatchLine({ row }: { row: PatchRow }) {
  if (row.kind === "hunk") return <div className="jc-line hunk"><span className="jc-hunk">{row.text}</span></div>;
  return (
    <div className={`jc-line ${row.kind}`}>
      <span className="jc-no">{row.oldNo ?? ""}</span>
      <span className="jc-no">{row.newNo ?? ""}</span>
      <span className="jc-code"><span className="jc-sign">{row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}</span>{row.text || " "}</span>
    </div>
  );
}
