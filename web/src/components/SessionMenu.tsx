// 单聊顶部的会话切换器：当前是哪一段对话，点开能新建、切换、改名、归档。
// 桌面是一颗浮在标题下面的胶囊 + 下面弹出的浮层；手机从底部滑上面板（安全区留白），和别的底部面板一个样子。
// 样式跟现有界面走：同一套颜色变量、圆角、磨砂和入场动画，不引入组件库。
import { t } from "../../../shared/i18n.ts";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { DEFAULT_SESSION_ID, type SessionMeta } from "../../../shared/sessions.ts";
import { fmtWhen } from "../util.ts";
import { Icon } from "../icons.tsx";
import {
  archiveAssistantSession,
  createAssistantSession,
  loadAssistantSessions,
  renameAssistantSession,
  shallow,
  switchAssistantSession,
  useAppSelect,
} from "../store.ts";

/** 一条会话的副标题：多少条消息、最后说话是什么时候（正在回复时说正在回复）。 */
function metaText(meta: SessionMeta): string {
  if (meta.busy) return t("正在回复…");
  if (!meta.messageCount) return t("还没有消息");
  return t("{n} 条消息 · {time}", { n: meta.messageCount, time: fmtWhen(meta.updatedAt) });
}

export function SessionMenu({ assistantId, mobile }: { assistantId: string; mobile?: boolean }) {
  const s = useAppSelect((state) => ({ ssel: state.ssel ?? null, list: state.sessions?.[assistantId], locale: state.locale }), shallow);
  const [open, setOpen] = useState(false);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; width: number } | null>(null);

  const sessions = s.list?.sessions ?? [];
  const defaultSessionId = s.list?.defaultSessionId ?? DEFAULT_SESSION_ID;
  const currentId = s.ssel ?? defaultSessionId;
  const current = sessions.find((meta) => meta.id === currentId);
  const active = useMemo(() => sessions.filter((meta) => !meta.archivedAt), [sessions]);
  const archived = useMemo(() => sessions.filter((meta) => meta.archivedAt), [sessions]);

  // 每次打开都重新拉一遍列表：别的标签页可能刚建过、改过名
  useEffect(() => {
    if (!open) return;
    void loadAssistantSessions(assistantId);
  }, [open, assistantId]);

  // 桌面浮层贴着胶囊下沿；窗口滚动、缩放就重新量一次
  useEffect(() => {
    if (!open || mobile) return;
    const place = () => {
      const rect = chip.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(340, Math.max(260, window.innerWidth - 24));
      const left = Math.min(Math.max(12, rect.left + rect.width / 2 - width / 2), window.innerWidth - width - 12);
      setPos({ top: rect.bottom + 8, left, width });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, mobile]);

  // 点外面 / 按 Esc 收起；改名、归档确认这些没提交的就一起丢掉
  useEffect(() => {
    if (!open) return;
    const down = (event: PointerEvent) => {
      const target = event.target as Node;
      if (chip.current?.contains(target) || panel.current?.contains(target)) return;
      close();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        close();
      }
    };
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("keydown", key, true);
    };
  }, [open]);

  const close = () => {
    setOpen(false);
    setEditing(null);
    setConfirming(null);
    setError(null);
  };

  const run = async (work: () => Promise<string | null>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const problem = await work();
    setBusy(false);
    if (problem) setError(problem);
  };

  const create = () => void run(async () => {
    const problem = await createAssistantSession(assistantId);
    if (!problem) close();
    return problem;
  });

  const pick = (meta: SessionMeta) => {
    void switchAssistantSession(assistantId, meta.id === defaultSessionId ? null : meta.id);
    close();
  };

  const saveTitle = (meta: SessionMeta) => void run(async () => {
    const title = draft.trim();
    if (!title) {
      setError(t("会话名不能为空。"));
      return null;
    }
    const problem = await renameAssistantSession(assistantId, meta.id, title);
    if (!problem) setEditing(null);
    return problem;
  });

  const archive = (meta: SessionMeta) => void run(async () => {
    const problem = await archiveAssistantSession(assistantId, meta.id);
    if (!problem) {
      setConfirming(null);
      if (meta.id === currentId) close();
    }
    return problem;
  });

  const row = (meta: SessionMeta) => {
    const isCurrent = meta.id === currentId;
    if (editing === meta.id) {
      return (
        <div className="sess-row editing" key={meta.id}>
          <input
            autoFocus
            className="sess-input"
            aria-label={t("会话名")}
            maxLength={64}
            value={draft}
            disabled={busy}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                saveTitle(meta);
              } else if (event.key === "Escape") {
                event.preventDefault();
                setEditing(null);
              }
            }}
          />
          <button type="button" className="sess-act" disabled={busy} onClick={() => saveTitle(meta)}>{t("保存")}</button>
          <button type="button" className="sess-act" disabled={busy} onClick={() => setEditing(null)}>{t("取消")}</button>
        </div>
      );
    }
    if (confirming === meta.id) {
      return (
        <div className="sess-row confirming" key={meta.id}>
          <span className="sess-confirm-text">{t("归档后只能翻看，不能再发消息。")}</span>
          <button type="button" className="sess-act danger" disabled={busy} onClick={() => archive(meta)}>{t("确认归档")}</button>
          <button type="button" className="sess-act" disabled={busy} onClick={() => setConfirming(null)}>{t("取消")}</button>
        </div>
      );
    }
    return (
      <div className={`sess-row${isCurrent ? " current" : ""}${meta.archivedAt ? " archived" : ""}`} key={meta.id}>
        <button type="button" className="sess-pick" aria-current={isCurrent ? "true" : undefined} onClick={() => pick(meta)}>
          <span className="sess-name">
            {meta.title}
            {meta.id === defaultSessionId ? <span className="sess-tag">{t("默认会话")}</span> : null}
            {meta.archivedAt ? <span className="sess-tag">{t("已归档")}</span> : null}
          </span>
          <span className="sess-meta">{metaText(meta)}</span>
        </button>
        {isCurrent ? <Icon name="check" size={15} className="sess-check" /> : null}
        {!meta.archivedAt ? (
          <span className="sess-row-acts">
            <button
              type="button"
              className="sess-icon"
              title={t("改名")}
              aria-label={t("改名")}
              onClick={() => {
                setDraft(meta.title);
                setEditing(meta.id);
              }}
            >
              <Icon name="edit" size={14} />
            </button>
            <button
              type="button"
              className="sess-icon"
              title={t("归档")}
              aria-label={t("归档")}
              onClick={() => setConfirming(meta.id)}
            >
              <Icon name="trash" size={14} />
            </button>
          </span>
        ) : null}
      </div>
    );
  };

  const body = (
    <>
      <div className="sess-head">
        <span className="sess-title">{t("会话")}</span>
        <button type="button" className="sess-new" disabled={busy} onClick={create}>
          <Icon name="plus" size={14} />
          <span>{t("新建会话")}</span>
        </button>
      </div>
      <div className="sess-list" role="list" aria-label={t("会话列表")}>
        {active.map((meta) => <div role="listitem" key={meta.id}>{row(meta)}</div>)}
        {!active.length && !s.list?.loading ? <div className="sess-empty">{t("还没有会话。")}</div> : null}
      </div>
      {archived.length ? (
        <div className="sess-archived">
          <button type="button" className="sess-archived-toggle" aria-expanded={archivedOpen} onClick={() => setArchivedOpen(!archivedOpen)}>
            <Icon name="chev" size={12} className={archivedOpen ? "open" : undefined} />
            <span>{t("已归档 {n}", { n: archived.length })}</span>
          </button>
          {archivedOpen ? <div className="sess-list" role="list">{archived.map((meta) => <div role="listitem" key={meta.id}>{row(meta)}</div>)}</div> : null}
        </div>
      ) : null}
      {error ? <div className="sess-error" role="alert">{error}</div> : null}
      <div className="sess-hint">{t("新建的会话从空白开始，助手的记忆和技能仍与其他会话共享。")}</div>
    </>
  );

  return (
    <>
      <button
        ref={chip}
        type="button"
        className={`sess-chip${open ? " open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={t("切换会话")}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <Icon name="layers" size={13} />
        <span className="sess-chip-text">{current?.title ?? t("默认会话")}</span>
        <Icon name="chev" size={12} className={open ? "open" : undefined} />
      </button>
      {open
        ? createPortal(
            <>
              {/* 按下时不要让 document 提前收起遮罩，否则抬手后的 click 会点到下面的话题行。 */}
              {mobile ? (
                <div className="sess-scrim" aria-hidden="true" onPointerDown={(event) => event.stopPropagation()} onClick={close} />
              ) : null}
              <div
              ref={panel}
              className={`sess-pop${mobile ? " sheet" : ""}`}
              role="dialog"
              aria-label={t("切换会话")}
              style={!mobile && pos ? { top: pos.top, left: pos.left, width: pos.width } : undefined}
            >
              {mobile ? <div className="sess-grip" aria-hidden="true" /> : null}
              {body}
              </div>
            </>,
            document.body,
          )
        : null}
    </>
  );
}
