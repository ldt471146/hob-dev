import { t } from "../../../shared/i18n.ts";
import type { Attachment } from "../outbox.ts";
import { localPath } from "../outbox.ts";
import { isImagePath } from "../../../shared/media.ts";
import { fileIcon } from "../file-icons.ts";
import { Icon } from "../icons.tsx";
import { openFilePreview, photoUrl } from "../store.ts";

/** 输入框上方的待办和附件都在这里排成一列。 */
export function ComposerAttachments({ attachments, onRemove }: { attachments: Attachment[]; onRemove: (id: string) => void }) {
  if (!attachments.length) return null;
  return (
    <div className="comp-files">
      {attachments.map((att) => {
        const path = att.path ?? localPath(att);
        const state = att.status === "uploading" ? " uploading" : att.status === "failed" ? " failed" : "";
        return isImagePath(att.name) ? (
          <span className={`comp-thumb${state}`} key={att.id}>
            <img src={photoUrl(path)} alt={att.name} role="button" tabIndex={0} title={t("查看")} onClick={() => openFilePreview(path, att.name)} onKeyDown={(e) => { if (e.key === "Enter") openFilePreview(path, att.name); }} />
            {att.status === "uploading" ? <span className="att-spin"><Icon name="spin" size={18} w={2.2} className="spin" /></span> : null}
            {att.status === "failed" ? <span className="att-bad">!</span> : null}
            <button type="button" onClick={() => onRemove(att.id)} title={t("移除")} aria-label={t("移除")}>
              <Icon name="close" size={11} w={2.2} />
            </button>
          </span>
        ) : (
          <span className={`filechip${state}`} key={att.id}>
            <span className="fi">
              {att.status === "uploading" ? <Icon name="spin" size={16} w={2.2} className="spin" /> : <Icon name={fileIcon(att.name)} size={16} />}
            </span>
            <span className="fn">{att.name}</span>
            <button type="button" onClick={() => onRemove(att.id)} title={t("移除")} aria-label={t("移除")}>
              <Icon name="close" size={12} />
            </button>
          </span>
        );
      })}
    </div>
  );
}
