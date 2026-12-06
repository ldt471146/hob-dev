// 换头像的「上传图片」入口：选文件 → 本地预览（Object URL，不发出去）→ 保存时上传并显示进度。
// 服务端负责按字节判格式、重编码成 ≤512px 的静态 WebP；这里只做文件大小/类型的提前提示。
// 新建助手弹窗也用这里的选图和 Tab：那时助手还没有 id，只挑文件，创建成功后再上传。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import type { Assistant } from "../../../shared/types.ts";
import { AVATAR_INPUT_ACCEPT, AVATAR_MAX_INPUT_BYTES, avatarImageIdOf } from "../avatar-image.ts";
import { setAssistantAvatarSprite, uploadAssistantAvatar } from "../store.ts";

const ACCEPTED_TYPES = AVATAR_INPUT_ACCEPT.split(",");
const MIB = 1024 * 1024;

export type AvatarMode = "sprite" | "image";
export type PickedAvatarImage = { file: File; url: string };

function sizeText(bytes: number): string {
  return `${Math.round((bytes / MIB) * 10) / 10} MiB`;
}

/** 换头像的两个入口：内置造型 / 上传图片。档案面板和新建助手弹窗共用。 */
export function AvatarModeTabs({ mode, onChange }: { mode: AvatarMode; onChange: (mode: AvatarMode) => void }) {
  return (
    <div className="avatar-tabs" role="tablist" aria-label={t("更换头像")}>
      <button
        type="button"
        role="tab"
        aria-selected={mode === "sprite"}
        className={`avatar-tab${mode === "sprite" ? " on" : ""}`}
        onClick={() => onChange("sprite")}
      >
        {t("内置造型")}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === "image"}
        className={`avatar-tab${mode === "image" ? " on" : ""}`}
        onClick={() => onChange("image")}
      >
        {t("上传图片")}
      </button>
    </div>
  );
}

/**
 * 选图 + 本地预览。只挑文件和做提前校验，不上传：档案面板保存时才传，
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
    if (file.type && !ACCEPTED_TYPES.includes(file.type)) {
      setError(t("只能上传 PNG、JPEG 或 WebP 图片。"));
      return;
    }
    if (file.size > AVATAR_MAX_INPUT_BYTES) {
      setError(t("图片不能超过 {limit}，这张是 {size}。", { limit: sizeText(AVATAR_MAX_INPUT_BYTES), size: sizeText(file.size) }));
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
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      {picked ? <img className="avatar-image-preview" src={picked.url} alt={t("头像预览")} /> : null}
      <input
        ref={inputRef}
        className="sr-only"
        type="file"
        accept={AVATAR_INPUT_ACCEPT}
        aria-label={t("选择图片")}
        onChange={(event) => {
          onPick(event.target.files?.[0]);
          // 清空，选同一张还能再触发 onChange
          event.target.value = "";
        }}
      />
      <div className="avatar-image-actions">
        <button type="button" className="hob-btn" disabled={disabled} onClick={() => inputRef.current?.click()}>
          {picked ? t("重新选择") : t("选择图片")}
        </button>
        {children}
      </div>
    </>
  );
}

type Phase = "idle" | "uploading" | "processing";

/**
 * 档案里的「上传图片」面板。选图后只显示本地预览，点「保存」才上传；
 * 失败保留已经保存的头像和本地预览，面板给出原因，可以直接重试。
 */
export function AvatarImagePicker({ assistant }: { assistant: Assistant }) {
  const { picked, error: pickError, pick, clear } = usePickedAvatarImage();
  const [phase, setPhase] = useState<Phase>("idle");
  const [percent, setPercent] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const hasImage = Boolean(avatarImageIdOf(assistant));

  // 换助手：中止在途请求，清掉选图
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    clear();
    setPhase("idle");
    setPercent(0);
    setError(null);
    setMessage(null);
    // clear 只动 ref 和 state setter，不用进依赖
  }, [assistant.id]);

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
      const reason = t("上传失败：{error}", { error: result.error });
      setError(result.conflict ? `${reason} ${t("头像已在别处改过，已刷新当前头像，请确认后再上传。")}` : reason);
      return;
    }
    clear();
    setPercent(100);
    setMessage(t("头像已保存"));
  };

  const cancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    clear();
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
  const shownError = pickError ?? error;
  return (
    <div className="avatar-image">
      <AvatarImageInput picked={picked} onPick={pick} disabled={busy}>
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
      </AvatarImageInput>
      {phase === "uploading" ? (
        <>
          <div className="avatar-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label={t("上传进度")}>
            <span style={{ width: `${percent}%` }} />
          </div>
          <div className="avatar-image-note" role="status">{t("正在上传… {percent}%", { percent })}</div>
        </>
      ) : null}
      {phase === "processing" ? <div className="avatar-image-note" role="status">{t("正在处理图片…")}</div> : null}
      {shownError ? <div className="avatar-image-error" role="alert">{shownError}</div> : null}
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
