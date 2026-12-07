// 任务详情里的「变更」区：改了几个文件、每个文件改了什么、复制 / 下载整份 patch。
// 数据来自 GET /api/jobs/:id/diff（只读，见 server/src/router-job-diff.ts）；任务结束后才拉，不轮询。
import { useEffect, useMemo, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { Job } from "../../../shared/types.ts";
import { ApiError } from "../api.ts";
import { copyText } from "../clipboard.ts";
import { downloadTextFile } from "../download.ts";
import { Icon } from "../icons.tsx";
import {
  diffPathLabel,
  diffPathTitle,
  diffStatusText,
  jobDiffReady,
  parsePatch,
  patchView,
  type DiffFile,
  type JobDiff,
  type JobDiffText,
  type PatchRow,
} from "../job-changes.ts";
import { loadJobDiff, loadJobDiffFile, loadJobDiffPatch, setNotice } from "../store.ts";

/** 一次读取：读到了、读失败、没得读（没有工作树，整区不显示）。 */
type Loaded<T> = { status: "loading" } | { status: "ok"; value: T } | { status: "error"; message: string } | { status: "none" };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 变更区。没有工作树（只读任务、工作树已清理）时整区不出现；
 * 任务还在跑时只留一行灰字，等结束再拉。
 */
export function JobChanges({ job }: { job: Job }) {
  const usable = Boolean(job.worktree && !job.worktree.cleanedUp);
  const ready = usable && jobDiffReady(job.status);
  const [summary, setSummary] = useState<Loaded<JobDiff>>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [patches, setPatches] = useState<Record<string, Loaded<JobDiffText>>>({});
  const [busy, setBusy] = useState(false);
  // 展开的请求回来时任务可能已经换了：只认当前这个任务
  const current = useRef(job.id);
  current.current = job.id;

  useEffect(() => {
    setOpen(null);
    setPatches({});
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

  if (!usable) return null;
  if (!ready) return <div className="jc-note">{t("任务结束后可以看变更")}</div>;
  if (summary.status === "none") return null;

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

  return (
    <div className="jc">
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
      {summary.status === "ok" && !summary.value.files.length ? <div className="jc-note">{t("这个任务没有改动文件。")}</div> : null}
      {summary.status === "ok" && summary.value.files.length ? (
        <>
          <div className="jc-files">
            {summary.value.files.map((file) => {
              const expanded = open === file.path;
              return (
                <div className={`jc-file${expanded ? " open" : ""}`} key={`${file.oldPath ?? ""}:${file.path}`}>
                  {file.binary ? (
                    <div className="jc-row">
                      <span className={`jc-badge s-${file.status}`} title={diffStatusText(file.status)}>{file.status}</span>
                      <span className="jc-path" title={diffPathTitle(file)}>{diffPathLabel(file)}</span>
                    </div>
                  ) : (
                    <button type="button" className="jc-row" aria-expanded={expanded} title={diffPathTitle(file)} onClick={() => toggle(file)}>
                      <span className={`jc-badge s-${file.status}`} title={diffStatusText(file.status)}>{file.status}</span>
                      <span className="jc-path">{diffPathLabel(file)}</span>
                      <span className="jc-num add">+{file.additions}</span>
                      <span className="jc-num del">−{file.deletions}</span>
                      <Icon name="down" size={14} className="jc-arrow" />
                    </button>
                  )}
                  {file.binary ? <div className="jc-bin">{t("二进制文件，不显示 diff")}</div> : null}
                  {expanded ? <FilePatch load={patches[file.path]} onDownload={() => void patchAction("download")} /> : null}
                </div>
              );
            })}
          </div>
          {summary.value.truncated ? <div className="jc-note">{t("改动太多，只列出了前 {n} 个文件。", { n: summary.value.files.length })}</div> : null}
        </>
      ) : null}
    </div>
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
