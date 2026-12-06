// 包的图标：索引里还没有 icon 字段（COMMUNITY-API.md 第 5 节），先用内置字形，
// 三档尺寸（卡片 40 / 详情 56–64）保持同一套圆角和配色，以后有真图标就换这里。
import type { CSSProperties } from "react";
import type { CommunityKind } from "../../../shared/community.ts";
import { Icon } from "../icons.tsx";

export function HobpackIcon({ kind, size = 40, className }: { kind: CommunityKind; size?: number; className?: string }) {
  return (
    <span
      className={`hobpack-icon k-${kind}${className ? ` ${className}` : ""}`}
      style={{ "--hobpack-icon-size": `${size}px`, borderRadius: Math.round(size * 0.3) } as CSSProperties}
      aria-hidden="true"
    >
      <Icon name={kind === "group" ? "users" : "user"} size={Math.round(size * 0.46)} />
    </span>
  );
}
