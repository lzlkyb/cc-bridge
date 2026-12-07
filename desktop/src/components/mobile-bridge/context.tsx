import { createContext, useContext } from "react";
import { errorMessage, type MobileStatus } from "../../lib/mobileBridge";
import { toast } from "../ui/toast";

export type MobileDrawerTab = "pair" | "devices" | "options" | "diagnostics";

/** 手机连接的入口按钮、快捷浮层、管理抽屉共用的一份状态与动作（由 `MobileBridge` 提供）。 */
export interface MobileBridgeUi {
  status: MobileStatus | null;
  error: string | null;
  /** 重新读一次快照。 */
  refresh: () => Promise<void>;
  /** 改状态的命令自己就把最新快照带回来：直接用，不必再读一遍。 */
  setStatus: (next: MobileStatus) => void;
  /** 切到管理抽屉的某个标签页（抽屉没开就打开）。 */
  manage: (tab: MobileDrawerTab) => void;
}

export const MobileBridgeContext = createContext<MobileBridgeUi | null>(null);

export function useMobileBridgeUi(): MobileBridgeUi {
  const value = useContext(MobileBridgeContext);
  if (!value) throw new Error("手机连接的界面必须渲染在 MobileBridge 里");
  return value;
}

/** 跑一个会改状态的动作：失败时弹一句带原因的提示，返回成没成。 */
export async function runMobileAction(
  action: () => Promise<unknown>,
  failText: string
): Promise<boolean> {
  try {
    await action();
    return true;
  } catch (error) {
    toast(`${failText}：${errorMessage(error)}`, "error");
    return false;
  }
}
