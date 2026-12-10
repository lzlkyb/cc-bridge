import type { ComponentProps } from "react";
import type { useCcSession } from "../../hooks/useCcSession";
import type { CcPermissionMode } from "../../lib/ccGuiTypes";
import { contextBar } from "../../lib/ccContextUsage";
import { Composer } from "./Composer";
import { RunControls } from "./RunControls";
import { ContextMeter } from "./ContextMeter";

/** 将会话状态映射为输入区状态；输入与阅读两部分共享同一条真实会话。 */
export function CcPaneComposer({ session, model, mode, setModel, setMode, loadingSession, ...draft }: {
  session: ReturnType<typeof useCcSession>;
  model: string;
  mode: CcPermissionMode;
  setModel: (value: string) => void;
  setMode: (value: CcPermissionMode) => void;
  loadingSession?: boolean;
} & Pick<ComponentProps<typeof Composer>, "sendHint" | "onPolish" | "mentionSource" | "prefill" | "draftKey" | "onUnsentChange">) {
  const { view } = session;
  return <Composer {...draft}
    controls={<RunControls model={model} mode={mode} activeModel={view.model} activeSettings={session.activeSettings} onModelChange={setModel} onModeChange={setMode} />}
    footer={<ContextMeter bar={contextBar(view.modelUsage)} tokens={view.inputTokens + view.outputTokens} sessionId={view.sessionId} running={view.running} />}
    onSteer={session.steer} onSendNow={session.sendNow} inputs={view.inputs} onSend={loadingSession ? () => false : session.start} sendBlocked={loadingSession} running={view.running || session.busy || session.stopState === "stopping"} stopping={session.stopState === "stopping"}
    onInterrupt={() => void session.interrupt()}
    placeholder={loadingSession ? (session.loadFailed ? "会话加载失败" : "正在打开会话…") : session.pending.length > 0 ? "还有请求等待你处理…" : undefined}
    queueCount={session.queue.length} queuePaused={session.queuePaused}
  />;
}
