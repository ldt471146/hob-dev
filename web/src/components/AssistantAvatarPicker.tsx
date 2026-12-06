// 档案里的「上传图片」头像编辑器：选图、本地预览、带进度的上传、切回内置造型。
// 图片只在本机预览（Object URL），离开或重选就释放；上传走同源 XHR，可取消。
// 新建助手弹窗也用这里的 Tab、选图和预览：那时助手还没有 id，只挑文件，创建成功后再上传。
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  AVATAR_INPUT_ACCEPT,
  AVATAR_MAX_EDGE,
  AVATAR_MAX_INPUT_BYTES,
  avatarImageIdOf,
  avatarImageUrl,
} from "../../../shared/assistant-avatar.ts";
import { t } from "../../../shared/i18n.ts";
import type { AssistantSummary } from "../../../shared/types.ts";
import { useAssistantSprite, uploadAssistantAvatar } from "../store.ts";
import { SaveMessage, useSaveMessage } from "./SaveMessage.tsx";

type Phase = "idle" | "uploading" | "processing";

const ACCEPTED = AVATAR_INPUT_ACCEPT.split(",");

function sizeText(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MiB` : `${Math.round(bytes / 1024)} KiB`;
}

export type AvatarMode = "sprite" | "image";
export type PickedAvatarImage = { file: File; url: string };

/** 换头像的两个入口：内置造型 / 上传图片。档案面板和新建助手弹窗共用。 */
export function AvatarModeTabs({ mode, onChange }: { mode: AvatarMode; onChange: (mode: AvatarMode) => void }) {
  return (
    <div className="avatar-tabs" role="tablist" aria-label={t("头像来源")}>
      <button type="button" role="tab" aria-selected={mode === "sprite"} className={mode === "sprite" ? "on" : undefined} onClick={() => onChange("sprite")}>
        {t("内置造型")}
      </button>
      <button type="button" role="tab" aria-selected={mode === "image"} className={mode === "image" ? "on" : undefined} onClick={() => onChange("image")}>
        {t("上传图片")}
      </button>
    </div>
  );
}

/**
 * 选图 + 本地预览。只挑文件和做提前校验，不上传：档案面板点保存时才传，
 * 新建助手弹窗要等创建成功拿到 id 才传。
 */
export function usePickedAvatarImage() {
  const [picked, setPicked] = useState<PickedAvatarImage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const objectUrl = useRef<string | null>(null);

  const release = () => {
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    objectUrl.current = null;
  };
  // 离开面板或换助手：释放预览
  useEffect(() => () => release(), []);

  const pick = (file: File | undefined) => {
    if (!file) return;
    setError(null);
    // 空 MIME 的不拦，交给服务端按真实字节判定
    if (file.type && !ACCEPTED.includes(file.type)) {
      setError(t("只支持 PNG、JPEG、WebP 图片。"));
      return;
    }
    if (file.size > AVATAR_MAX_INPUT_BYTES) {
      setError(t("图片太大了，最多 {size}。", { size: sizeText(AVATAR_MAX_INPUT_BYTES) }));
      return;
    }
    release();
    const url = URL.createObjectURL(file);
    objectUrl.current = url;
    setPicked({ file, url });
  };

  const clear = () => {
    release();
    setPicked(null);
    setError(null);
  };

  return { picked, error, pick, clear };
}

/** 选文件按钮 + 圆形预览；保存/取消这类按钮由调用方放在 children 里。 */
export function AvatarImageInput({ picked, onPick, disabled, children }: {
  picked: PickedAvatarImage | null;
  onPick: (file: File | undefined) => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      {picked ? <img className="avatar-image-preview" src={picked.url} alt={t("头像预览")} /> : null}
      <input
        ref={input}
        className="sr-only"
        type="file"
        accept={AVATAR_INPUT_ACCEPT}
        aria-label={t("选择图片文件")}
        onChange={(event) => {
          onPick(event.target.files?.[0]);
          // 清空，选同一张还能再触发 onChange
          event.target.value = "";
        }}
      />
      <div className="avatar-image-actions">
        <button type="button" className="hob-btn" disabled={disabled} onClick={() => input.current?.click()}>
          {picked ? t("重新选择") : t("选择图片文件")}
        </button>
        {children}
      </div>
    </>
  );
}

export function AssistantAvatarImageEditor({ assistant, onPreview }: {
  assistant: AssistantSummary;
  /** 本地预览地址（选图后给大图用），清空时给 null */
  onPreview: (url: string | null) => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [percent, setPercent] = useState(0);
  const [message, setMessage] = useSaveMessage();
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const imageId = avatarImageIdOf(assistant);
  const imageUrl = imageId ? avatarImageUrl(assistant.id, imageId) : null;

  const release = useCallback((url: string | null) => {
    if (url) URL.revokeObjectURL(url);
  }, []);
  // 预览地址跟着 state 走，卸载和换助手时统一在这里释放
  const previewRef = useRef<string | null>(null);
  const setPreviewUrl = useCallback((url: string | null) => {
    const previous = previewRef.current;
    previewRef.current = url;
    if (previous && previous !== url) release(previous);
    setPreview(url);
    onPreview(url);
  }, [onPreview, release]);

  const clear = useCallback(() => {
    setFile(null);
    setPreviewUrl(null);
    setPercent(0);
    setPhase("idle");
  }, [setPreviewUrl]);

  // 换助手或卸载：取消在途请求并释放预览地址
  useEffect(() => () => {
    abort.current?.abort();
    abort.current = null;
    release(previewRef.current);
    previewRef.current = null;
    onPreview(null);
  }, [assistant.id, onPreview, release]);

  const pick = (next: File | undefined) => {
    if (!next) return;
    setMessage(null);
    if (next.size > AVATAR_MAX_INPUT_BYTES) {
      setMessage(t("图片太大了，最多 {size}。", { size: sizeText(AVATAR_MAX_INPUT_BYTES) }));
      return;
    }
    if (next.type && !ACCEPTED.includes(next.type)) {
      setMessage(t("只支持 PNG、JPEG、WebP 图片。"));
      return;
    }
    setPreviewUrl(URL.createObjectURL(next));
    setFile(next);
    setPercent(0);
    setPhase("idle");
  };

  const save = async () => {
    if (!file || busy) return;
    setBusy(true);
    setMessage(null);
    setPhase("uploading");
    setPercent(0);
    const controller = new AbortController();
    abort.current = controller;
    const error = await uploadAssistantAvatar(assistant.id, file, {
      signal: controller.signal,
      onProgress: (value) => {
        setPercent(value);
        // 字节传完就是「正在处理图片」：服务端在解码、重编码、写档案
        if (value >= 100) setPhase("processing");
      },
    });
    abort.current = null;
    setBusy(false);
    if (error) {
      setPhase("idle");
      setMessage(error);
      return;
    }
    clear();
    setMessage(t("已保存"));
  };

  const cancel = () => {
    abort.current?.abort();
    abort.current = null;
    setBusy(false);
    setPhase("idle");
    setPercent(0);
    setMessage(t("已取消上传"));
  };

  const useSprite = async () => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    const error = await useAssistantSprite(assistant.id);
    setBusy(false);
    setMessage(error ?? t("已切回内置造型"));
  };

  return (
    <div className="avatar-upload">
      <div className="avatar-upload-preview">
        {preview ? (
          <img className="avatar-upload-img" src={preview} alt={t("头像预览")} />
        ) : imageUrl ? (
          <img className="avatar-upload-img" src={imageUrl} alt={t("当前头像")} />
        ) : (
          <div className="avatar-upload-empty">{t("还没上传图片")}</div>
        )}
      </div>
      <p className="avatar-upload-hint">
        {t("PNG、JPEG 或 WebP，最多 {size}；会转成 {edge} px 以内的静态 WebP，去掉 EXIF 等元数据。", {
          size: sizeText(AVATAR_MAX_INPUT_BYTES),
          edge: AVATAR_MAX_EDGE,
        })}
      </p>
      <div className="avatar-upload-actions">
        <input
          ref={input}
          className="avatar-upload-input"
          type="file"
          accept={AVATAR_INPUT_ACCEPT}
          aria-label={t("选择图片文件")}
          disabled={busy}
          onChange={(event) => { pick(event.target.files?.[0]); event.target.value = ""; }}
        />
        {file ? (
          <>
            <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void save()}>
              {busy ? (phase === "processing" ? t("正在处理图片…") : t("正在上传 {percent}%", { percent })) : t("保存图片头像")}
            </button>
            {busy ? (
              <button type="button" className="hob-btn" onClick={cancel}>{t("取消")}</button>
            ) : (
              <button type="button" className="hob-btn" onClick={clear}>{t("重新选择")}</button>
            )}
          </>
        ) : null}
        {imageId && !file ? (
          <button type="button" className="hob-btn" disabled={busy} onClick={() => void useSprite()}>{t("使用内置造型")}</button>
        ) : null}
      </div>
      {busy && phase !== "idle" ? (
        <div className="avatar-upload-progress" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label={t("上传进度")}>
          <span style={{ width: `${phase === "processing" ? 100 : percent}%` }} />
        </div>
      ) : null}
      {imageId ? (
        <p className="avatar-upload-id">
          {t("图片编号")}：<code>{imageId}</code>
        </p>
      ) : null}
      <SaveMessage message={message} />
    </div>
  );
}
