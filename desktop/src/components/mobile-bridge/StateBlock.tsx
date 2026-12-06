import type { ReactNode } from "react";
import { Button } from "../ui/button";
import { Icon, type IconName } from "../ui/icon";

/** 「图标 + 标题 + 说明 + 至多一个动作」的状态块：没开启、入口起不来、没有可用的入口。 */
export function StateBlock({
  icon,
  title,
  text,
  action,
  className = "",
}: {
  icon: IconName;
  title: string;
  text: ReactNode;
  action?: { label: string; onClick: () => void; loading?: boolean; loadingText?: string };
  className?: string;
}) {
  return (
    <div className={`mb-state-block ${className}`}>
      <Icon name={icon} size={32} />
      <h3>{title}</h3>
      <p>{text}</p>
      {action && (
        <Button onClick={action.onClick} isLoading={action.loading} loadingText={action.loadingText}>
          {action.label}
        </Button>
      )}
    </div>
  );
}
