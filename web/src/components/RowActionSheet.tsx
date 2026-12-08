// 手机上长按助手 / 群之后从底部滑上来的操作面板（action sheet）。
// 菜单项由 AssistantMenu 按同一份数据算出来：桌面右键弹浮层，手机长按弹这个面板，动作实现是同一套。
import { Fragment, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { t } from "../../../shared/i18n.ts";
import { Icon } from "../icons.tsx";

/** 一行操作：label 是主标题，detail 是第二行小字（面板里说明这一步会怎样）。 */
export interface RowAction {
  key: string;
  label: string;
  detail?: string;
  run: () => void;
  /** 危险动作：红字，排在最后 */
  danger?: boolean;
  /** 二级菜单入口（移动到分类），右边一个箭头 */
  chevron?: boolean;
  /** 分类项：这一组里有几个 */
  count?: number;
  /** 分类项：这一行现在就在这个分类里 */
  checked?: boolean;
  disabled?: boolean;
  /** 紧跟在按钮后面渲染的东西（新建分类的输入框） */
  after?: ReactNode;
}

/** 往下拖超过这么多像素就关掉面板。 */
const CLOSE_DRAG = 84;

/**
 * 底部操作面板：半透明遮罩 + 圆角面板，点遮罩、按 Esc、把面板往下拖都能关。
 * 面板本身只负责「怎么显示」，动作和文案由调用方给。
 */
export function RowActionSheet({
  leaving = false,
  title,
  subtitle,
  back,
  actions,
  onClose,
}: {
  leaving?: boolean;
  title: string;
  subtitle?: string;
  /** 二级菜单的返回行（从「移动到分类」回来） */
  back?: { label: string; onBack: () => void };
  actions: RowAction[];
  onClose: () => void;
}) {
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  const start = useRef<{ y: number; dy: number; active: boolean } | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const onDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    start.current = { y: event.clientY, dy: 0, active: true };
    setDragging(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!start.current?.active) return;
    const dy = Math.max(0, event.clientY - start.current.y);
    start.current.dy = dy;
    setDragY(dy);
  };
  const onEnd = () => {
    if (!start.current?.active) return;
    const dy = start.current.dy;
    start.current = null;
    setDragging(false);
    if (dy > CLOSE_DRAG) onClose();
    else setDragY(0);
  };

  return (
    <>
      <div className={`rsheet-scrim${leaving ? " leaving" : ""}`} aria-hidden="true" onClick={onClose} />
      <div
        className={`rsheet${leaving ? " leaving" : ""}${dragging ? " dragging" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        style={dragY > 0 ? { transform: `translateY(${dragY}px)` } : undefined}
      >
        <div
          className="rsheet-grab"
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onEnd}
          onPointerCancel={onEnd}
        >
          <span className="rsheet-grab-bar" aria-hidden="true" />
        </div>
        <div className="rsheet-head">
          <div className="rsheet-title">{title}</div>
          {subtitle ? <div className="rsheet-sub">{subtitle}</div> : null}
        </div>
        <div className="rsheet-list">
          {back ? (
            <button type="button" className="rsheet-row back" onClick={back.onBack}>
              <Icon name="left" size={17} className="rsheet-back-ic" />
              <span className="rsheet-label">{back.label}</span>
            </button>
          ) : null}
          {actions.map((action) => (
            <Fragment key={action.key}>
              <button
                type="button"
                className={`rsheet-row${action.danger ? " danger" : ""}${action.checked ? " checked" : ""}`}
                disabled={action.disabled}
                onClick={action.run}
              >
                <span className="rsheet-row-text">
                  <span className="rsheet-label">{action.label}</span>
                  {action.detail ? <span className="rsheet-detail">{action.detail}</span> : null}
                </span>
                {action.count !== undefined ? <span className="rsheet-count">{action.count}</span> : null}
                {action.checked ? <Icon name="check" size={16} className="rsheet-check" /> : null}
                {action.chevron ? <Icon name="chev" size={15} className="rsheet-chev" /> : null}
              </button>
              {action.after ?? null}
            </Fragment>
          ))}
        </div>
        <button type="button" className="rsheet-cancel" onClick={onClose}>{t("取消")}</button>
      </div>
    </>
  );
}
