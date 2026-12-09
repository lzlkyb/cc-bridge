import { useRef, type HTMLAttributes } from "react";
import { ViewActivityContext, useViewActive } from "../../lib/viewActivity";

/** 默认首次访问才挂载；后台服务页面可提前挂载，离开仅隐藏以保留状态。 */
export function ActivityPanel({ active, eager = false, children, className = "", ...props }: HTMLAttributes<HTMLDivElement> & { active: boolean; eager?: boolean }) {
  const visited = useRef(false);
  const parentActive = useViewActive();
  if (active) visited.current = true;
  if (!eager && !visited.current) return null;
  return (
    <ViewActivityContext.Provider value={active && parentActive}>
      <div {...props} hidden={!active} style={{ ...props.style, display: active ? undefined : "none" }} className={className}>
        {children}
      </div>
    </ViewActivityContext.Provider>
  );
}
