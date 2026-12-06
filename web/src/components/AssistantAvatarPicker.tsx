// 换头像的「上传图片」入口：选文件 → 本地预览（Object URL，不发出去）→ 保存时上传并显示进度。
// 服务端负责按字节判格式、重编码成 ≤512px 的静态 WebP；这里只做文件大小/类型的提前提示。
import { useEffect, useRef, useState } from "react";
import { t } from "../../../shared/i18n.ts";
import type { Assistant } from "../../../shared/types.ts";
import { AVATAR_INPUT_ACCEPT, AVATAR_MAX_INPUT_BYTES, avatarImageIdOf } from "../avatar-image.ts";
import { setAssistantAvatarSprite, uploadAssistantAvatar } from "../store.ts";

const ACCEPTED_TYPES = AVATAR_INPUT_ACCEPT.split(",");
const MIB = 1024 * 1024;

type Phase = "idle" | "uploading" | "processing";

function sizeText(bytes: number): string {
  return `${Math.round((bytes / MIB) * 10) / 10} MiB`;
}

/**
 * 上传图片头像。选图后只显示本地预览，点「保存」才上传；
 * 失败保留已经保存的头像和本地预览，面板给出原因，可以直接重试。
 */
export function AvatarImagePicker({ assistant }: { assistant: Assistant }) {
  const [picked, setPicked] = useState<{ file: File; url: string } | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [percent, setPercent] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const objectUrl = useRef<string | null>(null);
  const hasImage = Boolean(avatarImageIdOf(assistant));

  const releasePreview = () => {
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    objectUrl.current = null;
  };

  // 离开面板或换助手：中止在途请求，释放预览
  useEffect(() => () => {
    abortRef.current?.abort();
    releasePreview();
  }, []);
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    releasePreview();
    setPicked(null);
    setPhase("idle");
    setPercent(0);
    setError(null);
    setMessage(null);
  }, [assistant.id]);

  const pick = (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setMessage(null);
    // 空 MIME 的不拦，交给服务端按真实字节判定
    if (file.type && !ACCEPTED_TYPES.includes(file.type)) {
      setError(t("只能上传 PNG、JPEG 或 WebP 图片。"));
      return;
    }
    if (file.size > AVATAR_MAX_INPUT_BYTES) {
      setError(t("图片不能超过 {limit}，这张是 {size}。", { limit: sizeText(AVATAR_MAX_INPUT_BYTES), size: sizeText(file.size) }));
      return;
    }
    abortRef.current?.abort();
    abortRef.current = null;
    releasePreview();
    const url = URL.createObjectURL(file);
    objectUrl.current = url;
    setPicked({ file, url });
    setPhase("idle");
    setPercent(0);
  };

  const save = async () => {
    if (!picked || phase !== "idle") return;
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase("uploading");
    setPercent(0);
    setError(null);
    setMessage(null);
    const result = await uploadAssistantAvatar(assistant.id, picked.file, {
      signal: controller.signal,
      onProgress: (loaded, total) => setPercent(total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0),
      // 字节传完了但服务端还在解码、写档案
      onSent: () => setPhase("processing"),
    });
    if (abortRef.current === controller) abortRef.current = null;
    if (controller.signal.aborted) {
      setPhase("idle");
      setPercent(0);
      return;
    }
    setPhase("idle");
    if (result.error) {
      setError(result.conflict ? `${result.error} ${t("头像已在别处改过，已刷新当前头像，请确认后再上传。")}` : result.error);
      return;
    }
    setPicked(null);
    releasePreview();
    setPercent(100);
    setMessage(t("头像已保存"));
  };

  const cancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    releasePreview();
    setPicked(null);
    setPhase("idle");
    setPercent(0);
    setError(null);
  };

  const useSprite = async () => {
    setError(null);
    setMessage(null);
    const failure = await setAssistantAvatarSprite(assistant.id);
    if (failure) setError(failure);
    else setMessage(t("已切回内置造型"));
  };

  const busy = phase !== "idle";
  return (
    <div className="avatar-image">
      {picked ? <img className="avatar-image-preview" src={picked.url} alt={t("头像预览")} /> : null}
      <input
        ref={inputRef}
        className="sr-only"
        type="file"
        accept={AVATAR_INPUT_ACCEPT}
        aria-label={t("选择图片")}
        onChange={(event) => {
          pick(event.target.files?.[0]);
          // 清空，选同一张还能再触发 onChange
          event.target.value = "";
        }}
      />
      <div className="avatar-image-actions">
        <button type="button" className="hob-btn" disabled={busy} onClick={() => inputRef.current?.click()}>
          {picked ? t("重新选择") : t("选择图片")}
        </button>
        {picked ? (
          <button type="button" className="hob-btn hob-btn-primary" disabled={busy} onClick={() => void save()}>
            {busy ? t("正在上传…") : t("保存")}
          </button>
        ) : null}
        {picked || busy ? (
          <button type="button" className="hob-btn" onClick={cancel}>
            {busy ? t("取消上传") : t("取消")}
          </button>
        ) : null}
      </div>
      {phase === "uploading" ? (
        <>
          <div className="avatar-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label={t("上传进度")}>
            <span style={{ width: `${percent}%` }} />
          </div>
          <div className="avatar-image-note" role="status">{t("正在上传… {percent}%", { percent })}</div>
        </>
      ) : null}
      {phase === "processing" ? <div className="avatar-image-note" role="status">{t("正在处理图片…")}</div> : null}
      {error ? <div className="avatar-image-error" role="alert">{error}</div> : null}
      {message ? <div className="avatar-image-note" role="status">{message}</div> : null}
      {hasImage ? (
        <button type="button" className="hob-btn" disabled={busy} onClick={() => void useSprite()}>
          {t("使用内置造型")}
        </button>
      ) : null}
      <div className="avatar-image-note">{t("支持 PNG、JPEG、WebP，最大 2 MiB。图片会居中裁成圆形，长边缩到 512 px。")}</div>
    </div>
  );
}
