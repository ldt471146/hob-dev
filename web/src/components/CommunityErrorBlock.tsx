// 错误 + 动作按钮（设计 §5.6）：错误码 → 标题 / 下一步 / 按钮，统一走 shared/community.ts 的 communityErrorInfo。
// 父组件通过 onAction 接住 action.kind：retry 重跑请求、refresh-index 刷新索引、fill-token 滚到令牌卡片、
// edit-version 聚焦版本输入框、upgrade-hob 打开「关于」、open-installed 跳「我安装的」、restore-target 给恢复说明。
import type { CommunityErrorAction } from "../../../shared/community.ts";
import { Icon } from "../icons.tsx";
import { communityErrorOf } from "./community-meta.ts";

export function CommunityErrorBlock({ error, onAction, compact = false }: {
  error: unknown;
  onAction?: (kind: CommunityErrorAction) => void;
  compact?: boolean;
}) {
  if (error === null || error === undefined || error === "") return null;
  const info = communityErrorOf(error);
  const action = info.action;
  const showAction = Boolean(action && action.kind !== "none" && onAction);
  return (
    <div className={`badline community-error-block${compact ? " compact" : ""}`} role="alert">
      <span className="community-error-ic"><Icon name="alert" size={15} /></span>
      <span className="community-error-main">
        <span className="community-error-title">{info.title}</span>
        {info.hint ? <span className="community-error-hint">{info.hint}</span> : null}
      </span>
      {showAction && action ? (
        <button type="button" className="hob-btn small community-error-action" onClick={() => onAction?.(action.kind)}>
          {action.label}
        </button>
      ) : null}
    </div>
  );
}
