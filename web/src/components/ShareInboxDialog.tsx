import { useEffect, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import { isImagePath } from "../../../shared/media.ts";
import { fileIcon } from "../file-icons.ts";
import { Icon } from "../icons.tsx";
import { formatSharedText } from "../share-target.ts";
import { clearSharedInbox, sendFromHome, useAppSelect } from "../store.ts";
import { sendName } from "../name-format.ts";
import { DialogShell } from "./DialogShell.tsx";
import { SaveKnowledgeDialog } from "./MessageSaveDialogs.tsx";

export function ShareInboxDialog() {
  const payload = useAppSelect((s) => s.sharedInbox);
  const primary = useAppSelect((s) => s.assistants.find((a) => a.primary) ?? s.assistants[0]);
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<{ file: File; preview?: string }[]>([]);
  const [savingKb, setSavingKb] = useState(false);

  useEffect(() => {
    const list = (payload?.files ?? []).map((file) => ({
      file,
      preview: file.type.startsWith("image/") || isImagePath(file.name) ? URL.createObjectURL(file) : undefined,
    }));
    setText(payload ? formatSharedText(payload) : "");
    setAttachments(list);
    setSavingKb(false);
    return () => { for (const { preview } of list) if (preview) URL.revokeObjectURL(preview); };
  }, [payload]);

  if (!payload || !primary) return null;
  const files = attachments.map(({ file }) => file);
  if (savingKb) {
    return (
      <SaveKnowledgeDialog initialText={text} fallbackName={payload.title || t("分享内容")} files={files}
        onClose={() => setSavingKb(false)} onSaved={clearSharedInbox} />
    );
  }

  const body = text.trim();
  const hasContent = Boolean(body || files.length);
  function send(prefix?: string) {
    if (!hasContent) return;
    clearSharedInbox();
    void sendFromHome([prefix, body].filter(Boolean).join("\n\n"), files);
  }

  const title = t("收到分享");
  return (
    <DialogShell
      label={title}
      title={title}
      onClose={clearSharedInbox}
      onSubmit={(event) => { event.preventDefault(); send(); }}
      actions={<>
        <button type="button" className="hob-btn" onClick={clearSharedInbox}>{t("取消")}</button>
        <button type="submit" className="hob-btn hob-btn-primary" disabled={!hasContent}>
          {t("发给{assistant}", { assistant: sendName(primary.name, false) })}
        </button>
      </>}
    >
      {files.length > 0 && (
        <div className="comp-files share-files">
          {attachments.map(({ file, preview }, i) => (
            <span key={`${file.name}-${i}`} className={preview ? "comp-thumb" : "filechip"}>
              {preview ? <img src={preview} alt={file.name} /> : <>
                <span className="fi"><Icon name={fileIcon(file.name)} size={16} /></span>
                <span className="fn">{file.name}</span>
              </>}
              <button type="button" title={t("移除")} aria-label={t("移除")}
                onClick={() => setAttachments((list) => list.filter((_, index) => index !== i))}>
                <Icon name="close" size={12} />
              </button>
            </span>
          ))}
        </div>
      )}
      <label className="gcreate-field">
        <span>{t("分享内容")}</span>
        <textarea autoFocus rows={4} value={text} onChange={(event) => setText(event.target.value)}
          placeholder={t("补充一句你想让它怎么处理（可选）")} />
      </label>
      <div className="share-presets">
        <button type="button" className="share-preset" disabled={!hasContent} onClick={() => send(t("请帮我总结一下这份内容："))}>
          {t("总结一下")}
        </button>
        <button type="button" className="share-preset" disabled={!hasContent} onClick={() => send(t("帮我看看这个并跟进处理："))}>
          {t("帮我跟进")}
        </button>
        <button type="button" className="share-preset" disabled={!hasContent} onClick={() => setSavingKb(true)}>
          {t("存进知识库")}
        </button>
      </div>
    </DialogShell>
  );
}
