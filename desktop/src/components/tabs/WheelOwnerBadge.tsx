import type { CSSProperties } from "react";
import type { StatusbarSkin } from "../../lib/terminalStatusbar";
import type { WheelOwner } from "../../lib/terminalScroll";

interface Props {
  skin: StatusbarSkin;
  owner: WheelOwner;
  deadBadgeExpanded?: boolean;
  onDeadClick?: () => void;
  guideHint?: boolean;
  onGuideHintClick?: () => void;
}

/** 普通历史无需提示；程序接收滚轮时只说明归属，不展示内部协议。 */
export function WheelOwnerBadge({ skin, owner, deadBadgeExpanded, onDeadClick }: Props) {
  if (owner === "local" || owner === "unknown") return null;
  const style: CSSProperties = { ...skin.seg, cursor: "pointer", color: skin.solid ? skin.text : skin.colors.muted };
  return <button type="button" onClick={onDeadClick} title="滚轮交给当前程序处理，点击查看说明" aria-label="滚轮交给程序" aria-haspopup="dialog" aria-expanded={deadBadgeExpanded} className="shrink-0 whitespace-nowrap rounded px-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2" style={style}>
    滚轮交给程序
  </button>;
}
