import { sampleBurst } from "../lib/terminalFrameSink";
import { useEffect, useRef } from "react";
import { getTerminal } from "../lib/terminalRegistry";
import { enqueueMobileWrite } from "../lib/mobileWriteQueue";
import { invoke, listen } from "../lib/tauri";
import {
  MOBILE_KEY_EVENT,
  resolveKey,
  type MobileKeyRequest,
} from "../lib/mobileKeys";
import type { SshSessionRef } from "../components/tabs/TerminalConnectionItem";

/**
 * 手机按下的键，在电脑上真正写进那个终端。
 *
 * 与 `useMobileInput` 同一个形状，差别只有三处：
 *
 * 1. **核对的是另一套闸门**（`resolveKey`）：只看会话在不在、断没断，不看程序状态。
 * 2. **`kind` 传 `"key"`**：唯一执行点按 kind 选表，键登记在第三张表里（`runtime::keys`），
 *    不与正文共用。键的限流额度是正文的好几倍，共用一张表时连按两分钟就会把 256 条占满，
 *    之后正文一律被 `Full` 拒——而正文根本没有「上一条」在等。执行点只有一处，
 *    两张表的差别只是「登记在哪」，writer 与「取到 writer 才领取」都是同一段。
 * 3. **回话走 `mobile_key_result`**：它和 `mobile_input_result` 形状一样、操作各自的表，
 *    分开是为了日志里能看出是哪一类请求来得太晚。
 *
 * 不出界面：收到 → 核对 → 交唯一执行点写 → 回话就结束。
 */
export function useMobileKeys(sessions: SshSessionRef[]) {
  const live = useRef({ sessions });
  live.current = { sessions };

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;

    const reply = (requestId: string, ok: boolean, message?: string) => {
      void invoke<boolean>("mobile_key_result", { requestId, ok, message }).catch(() => {
        /* 手机那头已经超时撤销：这里没有用户可做的事，不弹提示。 */
      });
    };

    const handle = async (request: MobileKeyRequest) => {
      const resolution = resolveKey(request, live.current.sessions);
      if (!resolution.ok) {
        reply(request.requestId, false, resolution.reason);
        return false;
      }
      try {
        const accepted = await invoke<boolean>("mobile_execute", {
          kind: "key",
          requestId: request.requestId,
          sshSessionId: resolution.sshSessionId,
          approvalId: null,
          ...(getTerminal(resolution.sshSessionId)?.modes.applicationCursorKeysMode ? { applicationCursorKeys: true } : {}),
        });
        if (accepted) sampleBurst(resolution.sshSessionId, request.sessionId);
        return accepted;
      } catch (error) {
        reply(
          request.requestId,
          false,
          error instanceof Error ? error.message : String(error)
        );
        return false;
      }
    };

    void listen<MobileKeyRequest>(MOBILE_KEY_EVENT, (payload) => {
      void enqueueMobileWrite(payload.sessionId, () => {
        if (!alive) {
          reply(payload.requestId, false, "前一个按键未确认，后续按键已取消，请核对终端后重试");
          return Promise.resolve(false);
        }
        return handle(payload);
      }, () => reply(payload.requestId, false, "前一个按键或文字未确认，后续操作已取消，请核对终端后重试"));
    })
      .then((off) => {
        if (alive) unlisten = off;
        else off();
      })
      .catch(() => {
        /* 挂不上监听只影响手机按键，终端本身不受影响。 */
      });

    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);
}
