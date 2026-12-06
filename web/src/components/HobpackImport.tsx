// 导入本地 .hobpack：选文件 / 拖进来 → 检查（dry-run）→ 逐项确认（HobpackReview）→ 完成。
// 文件在本机，所以没有「下载」那一步；从社区安装走 CommunityInstall，确认界面是同一份。
import { useRef, useState, type DragEvent as ReactDragEvent } from "react";
import { t } from "../../../shared/i18n.ts";
import { HOBPACK_MAX_BYTES, type HobpackImportResult, type HobpackInspectResult } from "../../../shared/hobpack.ts";
import { hobpack } from "../api.ts";
import { Icon } from "../icons.tsx";
import { fmtBytes } from "../util.ts";
import { openGroup, select } from "../store.ts";
import { HobpackReview } from "./HobpackReview.tsx";
import { packErrorText } from "./hobpack-meta.ts";
import "./hobpack.css";

type Stage = "pick" | "reading" | "preview" | "done";

export function HobpackImport() {
  const [stage, setStage] = useState<Stage>("pick");
  const [error, setError] = useState("");
  const [inspect, setInspect] = useState<HobpackInspectResult | null>(null);
  const [result, setResult] = useState<HobpackImportResult | null>(null);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const fileRef = useRef<File | null>(null);

  const read = async (file: File) => {
    if (file.size > HOBPACK_MAX_BYTES) {
      setError(t("这个文件 {size}，超过 10 MB 上限。", { size: fmtBytes(file.size) }));
      setStage("pick");
      return;
    }
    fileRef.current = file;
    setError("");
    setStage("reading");
    try {
      const bytes = await file.arrayBuffer();
      setInspect(await hobpack.inspect(bytes));
      setStage("preview");
    } catch (failure) {
      setError(packErrorText(failure));
      setStage("pick");
    }
  };

  /** 计划过期（改过选择 / 服务重启）时把同一个文件再传一次，拿到新的 importId 和版本。 */
  const restart = async (): Promise<HobpackInspectResult | null> => {
    const file = fileRef.current;
    if (!file) return null;
    try {
      const next = await hobpack.inspect(await file.arrayBuffer());
      setInspect(next);
      return next;
    } catch (failure) {
      setError(packErrorText(failure));
      return null;
    }
  };

  const reset = () => {
    fileRef.current = null;
    setInspect(null);
    setResult(null);
    setError("");
    setStage("pick");
  };

  const goView = () => {
    if (result?.group) { void openGroup(result.group.id); return; }
    const first = result?.assistants[0];
    if (first) { void select(first.id); return; }
    reset();
  };

  if (stage === "done" && result) {
    return (
      <div className="hobpack-page">
        <div className="hobpack-done" role="status"><Icon name="check" size={16} />{t("已导入")}</div>
        <ul className="hobpack-created">
          {result.assistants.map((assistant) => (
            <li key={assistant.id}>
              <Icon name="user" size={15} />
              {assistant.mode === "reuse"
                ? t("复用助手「{name}」", { name: assistant.name })
                : t("新建助手「{name}」", { name: assistant.name })}
            </li>
          ))}
          {result.group ? <li><Icon name="users" size={15} />{t("新建群「{name}」", { name: result.group.name })}</li> : null}
          {result.topics.map((topic) => <li key={topic.id}><Icon name="layers" size={15} />{t("空话题「{name}」", { name: topic.name })}</li>)}
          {result.skills.map((skill) => (
            <li key={`${skill.owner}/${skill.name}`}>
              <Icon name="archive" size={15} />
              {skill.status === "skipped"
                ? t("技能「{name}」跳过了", { name: skill.name })
                : t("技能「{name}」放进隔离区：{n} 个文件，停用", { name: skill.name, n: skill.files })}
            </li>
          ))}
        </ul>
        <div className="hobpack-warn">
          <Icon name="lock" size={15} />
          <span>{t("技能都在隔离区、处于停用状态，技能列表里看不到；助手的三项能力是关的。确认过内容后再启用。")}</span>
        </div>
        <div className="plugin-actions">
          <button className="hob-btn hob-btn-primary" onClick={goView}>{t("去查看")}</button>
          <button className="hob-btn" onClick={reset}>{t("再导入一个")}</button>
        </div>
      </div>
    );
  }

  if (stage === "reading") {
    return (
      <div className="hobpack-page">
        <div className="hobpack-skeleton" aria-busy="true">
          <span className="hobpack-skel-line w60" />
          <span className="hobpack-skel-line w90" />
          <span className="hobpack-skel-line w75" />
        </div>
        <div className="hobpack-note">{t("正在检查这个包：结构、哈希、脚本和敏感内容…")}</div>
      </div>
    );
  }

  if (stage !== "preview" || !inspect) {
    const drop = (event: ReactDragEvent) => { event.preventDefault(); dragDepth.current = 0; setOver(false); };
    return (
      <div className="hobpack-page">
        <div
          className={`hobpack-drop${over ? " over" : ""}`}
          onDragEnter={(event) => {
            if (!event.dataTransfer.types.includes("Files")) return;
            dragDepth.current += 1;
            setOver(true);
          }}
          onDragLeave={() => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setOver(false); }}
          onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; } }}
          onDrop={(event) => {
            drop(event);
            const file = event.dataTransfer.files?.[0];
            if (file) void read(file);
          }}
        >
          <Icon name="dl" size={22} />
          <div className="hobpack-drop-title">{t("把 .hobpack 文件拖到这里")}</div>
          <div className="hobpack-drop-sub">{t("或者点下面的按钮选一个文件，最大 10 MB。")}</div>
          <button type="button" className="hob-btn hob-btn-primary" onClick={() => input.current?.click()}>{t("选择文件")}</button>
          <input
            ref={input}
            type="file"
            accept=".hobpack,application/zip"
            className="hobpack-file"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void read(file);
            }}
          />
        </div>
        {error ? <div className="badline" role="alert">{error}</div> : null}
        <div className="hobpack-note">{t("导入后一律停用：技能进隔离区，助手的能力默认关闭，不会自动运行任何脚本。")}</div>
        <div className="hobpack-note">{t("要导出：助手或群的「⋯」菜单里点「导出为 .hobpack」。")}</div>
      </div>
    );
  }

  return (
    <div className="hobpack-page">
      <button type="button" className="plugin-back-link" onClick={reset}><Icon name="left" size={15} />{t("换一个文件")}</button>
      <HobpackReview
        inspect={inspect}
        restart={restart}
        onCancel={reset}
        onDone={(imported) => { setResult(imported); setStage("done"); }}
      />
      {error ? <div className="badline" role="alert">{error}</div> : null}
    </div>
  );
}
