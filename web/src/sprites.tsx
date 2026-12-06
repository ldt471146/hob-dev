// 助手头像：GrokBot 极简矢量果冻宠物（20 种 48 点可 Morph 剪影 + 11 色官方色板 + 自定义 HEX）。
// 双模渲染：列表/缩略图走零开销静态 SVG，首页/顶栏/右栏/思考态/换装台启用共享 60fps 阻尼弹簧活体引擎。
import { useEffect, useRef, useState, type ComponentProps, type CSSProperties } from "react";
import { avatarImageIdOf, avatarImageUrl } from "../../shared/assistant-avatar.ts";
import { t } from "../../shared/i18n.ts";
import { PET_STATES, resolvePet, type PetStateId } from "../../shared/pet.ts";
import type { Assistant, SpriteId } from "../../shared/types.ts";
import { LivePet, StaticPet } from "./pet/PetAvatar.tsx";

export type AvatarMark = "busy" | "ask" | "stuck" | "done";
const MARK_LABEL: Record<AvatarMark, string> = { busy: "正在工作", ask: "等你确认", stuck: "受阻", done: "已完成，未读" };
const MARK_STATE: Record<AvatarMark, PetStateId> = { busy: "thinking", ask: "curious", stuck: "sad", done: "happy" };
const PEEK_GAP_MS = 4000;
const PEEK_TURNS = 7;

type AvatarMotion = "think" | "work" | "home" | "peek";
export type AvatarProps = Partial<Pick<ComponentProps<typeof LivePet>,
  "interactive" | "draggable" | "follow" | "followZone" | "defaultLook" | "focusLook" | "morphBounce" | "ambient" | "action" | "actionSeq"
>> & {
  sprite: SpriteId;
  /** 图片头像的地址；给了就先显示图片，加载失败回落 sprite */
  image?: string;
  size: number;
  title?: string;
  onClick?: () => void;
  motion?: AvatarMotion;
  mark?: AvatarMark;
  free?: boolean;
  slot?: number;
  live?: boolean;
  petState?: PetStateId;
  glow?: boolean;
};

export function Avatar({
  sprite, image, size, title, onClick, motion, mark, free, slot = 0, live, petState,
  interactive = motion === "home", draggable = interactive, follow, followZone, defaultLook, focusLook,
  glow = motion === "think" || motion === "work", morphBounce, ambient, action, actionSeq,
}: AvatarProps) {
  const lastMark = useRef(mark);
  if (mark) lastMark.current = mark;
  // 图片加载失败（401、404、离线、解不了）就回落到果冻；同一个地址本次挂载不再重试，
  // 换地址或重新挂载会重新加载。
  const [failedImage, setFailedImage] = useState<string | null>(null);
  const [loadedImage, setLoadedImage] = useState<string | null>(null);
  useEffect(() => { setFailedImage(null); setLoadedImage(null); }, [image]);
  const showImage = Boolean(image) && failedImage !== image;
  const displayedMark = mark ?? lastMark.current;
  const peekDelay = motion === "peek" ? (slot % PEEK_TURNS) * PEEK_GAP_MS : undefined;
  const pet = resolvePet(sprite);
  const useLive = live ?? (motion !== undefined);
  const state = petState ?? (
    motion === "think" ? "thinking" : motion === "work" ? "listening" : mark ? MARK_STATE[mark] : "idle"
  );
  const style: CSSProperties & Record<`--${string}`, string> = {
    "--av-size": `${size}px`,
    "--av-bg": "transparent",
    "--pet-glow": pet.glow,
  };
  let classes = `av${free ? " av-free" : ""} av-marked ${showImage ? "av-photo" : "av-pet"}`;
  if (motion) classes += ` av-${motion}`;
  if (useLive) classes += " av-live";
  if (!free && (mark === "busy" || motion === "think" || motion === "work" || motion === "peek")) classes += " av-alive";

  const portrait = showImage ? (
    <img
      className={`av-img${loadedImage === image ? " loaded" : ""}`}
      src={image}
      alt=""
      draggable={false}
      decoding="async"
      onLoad={() => setLoadedImage(image ?? null)}
      onError={() => setFailedImage(image ?? null)}
    />
  ) : useLive ? (
    <LivePet
      shape={pet.shape}
      body={pet.body}
      eye={pet.eye}
      glow={pet.glow}
      isDarkBody={pet.isDarkBody}
      state={state}
      interactive={interactive}
      draggable={draggable}
      follow={follow ?? (motion !== "peek")}
      followZone={followZone}
      defaultLook={defaultLook}
      focusLook={focusLook}
      glowEnabled={glow}
      morphBounce={morphBounce}
      ambient={ambient}
      action={action}
      actionSeq={actionSeq}
      peekDelay={peekDelay}
    />
  ) : (
    <StaticPet
      shape={pet.shape}
      body={pet.body}
      eye={pet.eye}
      isDarkBody={pet.isDarkBody}
      expression={PET_STATES[state].expression}
      defaultLook={defaultLook}
    />
  );

  return (
    <div className={classes} title={title} onClick={onClick} style={style}>
      {portrait}
      <span
        className={`av-mark${mark ? " present" : ""}${displayedMark ? ` ${displayedMark}` : ""}`}
        aria-label={mark ? t(MARK_LABEL[mark]) : undefined}
        aria-hidden={!mark}
      >
        <span key={displayedMark} className="av-mark-icon">
          {displayedMark === "busy" ? (
            <svg viewBox="0 0 13 5">
              <circle className="av-dot" cx="2.5" cy="2.5" r="1.5" />
              <circle className="av-dot" cx="6.5" cy="2.5" r="1.5" />
              <circle className="av-dot" cx="10.5" cy="2.5" r="1.5" />
            </svg>
          ) : displayedMark === "done" ? (
            <svg viewBox="0 0 16 16" fill="none">
              <path d="M3 8.5 6.5 12 13 4.5" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          ) : displayedMark === "ask" ? "?" : displayedMark === "stuck" ? "!" : null}
        </span>
      </span>
    </div>
  );
}

/** 真实助手用的头像：有图片就用图片，读不到回落备用果冻。 */
export type AssistantAvatarRef = Pick<Assistant, "id" | "name" | "sprite"> & Pick<Assistant, "avatarImage">;

export function AssistantAvatar({ assistant, ...props }: Omit<AvatarProps, "sprite" | "image"> & { assistant: AssistantAvatarRef }) {
  const imageId = avatarImageIdOf(assistant);
  // 老数据和界面上的假数据可能没写 sprite：兜底成默认果冻，别让一处缺字段把整页弄崩
  return <Avatar {...props} sprite={assistant.sprite || "sphere"} {...(imageId ? { image: avatarImageUrl(assistant.id, imageId) } : {})} />;
}
