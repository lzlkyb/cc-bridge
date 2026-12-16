import { useRef, useState, type ReactNode } from "react";
import { sendNowHint, setSendKey, useSendKey, type SendKey } from "../../lib/ccSendKey";
import { Icon } from "../ui/icon";
import { ChatPopover } from "./ChatPopover";
import type { CcInputMode } from "../../lib/ccInput";

export function describeSend(delivery: CcInputMode, running: boolean, steering: boolean, paused: boolean) {
  if (running && delivery === "steer") {
    return { label: "补充发送", verb: "补充", detail: "工具结束后读取", placeholder: "补充当前任务，工具结束后读取…" };
  }
  if (running && delivery === "now") {
    return steering
      ? { label: "立即调整", verb: "立即调整", detail: "可能中断当前任务", placeholder: "调整当前任务方向，可能中断当前执行…" }
      : { label: "停止后发送", verb: "停止后发送", detail: "旧队列暂停", placeholder: "停止当前任务后发送，排队消息会保留…" };
  }
  if (running || paused) {
    const detail = paused ? "恢复队列后发送" : "本轮结束后发送";
    return { label: "排队发送", verb: "排队", detail, placeholder: `写下下一条消息，${detail}…` };
  }
  return { label: "发送", verb: "发送" };
}

/** 高频输入操作与发送状态；阅读偏好留在对话顶栏。 */
export function ComposerTools({
  controls, delivery = "queue", onDeliveryChange, steeringEnabled, polishing, onPolish, running, stopping, onInterrupt, canSend, sending,
  imagesBusy, action, onSend, onAttach, onMention, onCommand,
}: {
  controls?: ReactNode; delivery?: CcInputMode; onDeliveryChange?: (value: CcInputMode) => void; steeringEnabled?: boolean;
  polishing: boolean;
  onPolish?: () => void;
  running?: boolean;
  stopping?: boolean;
  onInterrupt?: () => void;
  canSend: boolean;
  sending: boolean;
  imagesBusy: boolean;
  action: ReturnType<typeof describeSend>;
  onSend: () => void;
  onAttach: () => void;
  onMention: () => void;
  onCommand: () => void;
}) {
  const [extrasOpen, setExtrasOpen] = useState(false);
  const extrasAnchor = useRef<HTMLButtonElement>(null);
  const [sendOptionsOpen, setSendOptionsOpen] = useState(false);
  const sendAnchor = useRef<HTMLButtonElement>(null);
  const canChoose = running && onDeliveryChange;
  if (!canChoose && sendOptionsOpen) setSendOptionsOpen(false);
  const label = sending ? "发送中" : imagesBusy ? "处理图片" : action.label;
  return (
    <div className="cc-composer-tools">
      <div className="cc-composer-input-tools">
        <button ref={extrasAnchor} type="button" className="cc-composer-add" aria-label="添加内容" aria-expanded={extrasOpen} onClick={() => setExtrasOpen(!extrasOpen)}><Icon name="plus" size={16} /><span>添加内容</span></button>
        {extrasOpen && <ChatPopover anchorRef={extrasAnchor} label="添加内容" onClose={() => setExtrasOpen(false)} width={240}>
          <button type="button" className="cc-chat-menu-item" onClick={() => { setExtrasOpen(false); onAttach(); }}><Icon name="image" size={16} />添加图片</button>
          {onPolish && <button type="button" className="cc-chat-menu-item" disabled={polishing || !canSend || sending} onClick={() => { setExtrasOpen(false); onPolish(); }}><Icon name={polishing ? "spinner" : "paintbrush"} size={16} />{polishing ? "正在润色草稿" : "润色草稿"}</button>}
        </ChatPopover>}
        <button type="button" className="cc-composer-direct" aria-label="引用文件" onClick={onMention}><span aria-hidden="true">@</span><span className="cc-composer-direct-label">文件</span></button>
        <button type="button" className="cc-composer-direct" aria-label="查看命令" onClick={onCommand}><Icon name="terminal" size={14} /><span className="cc-composer-direct-label">命令</span></button>
      </div>
      {controls && <div className="cc-composer-config">{controls}</div>}
      <div className="cc-composer-send-tools">
        {running && onInterrupt && <button type="button" className="cc-composer-stop" aria-label={stopping ? "正在停止本轮" : "停止本轮"} disabled={stopping} onClick={onInterrupt} title="停止本轮并暂停发送队列，排队内容保留"><Icon name="pause" size={14} /><span>{stopping ? "停止中" : "停止本轮"}</span></button>}
        <div className="cc-send-group">
          <button type="button" data-cc-send className="cc-composer-send" disabled={!canSend || sending || imagesBusy || stopping} onClick={onSend} aria-label={label} title={action.detail}><span>{label}</span><Icon name={sending || imagesBusy ? "spinner" : "arrowUp"} size={16} className={sending || imagesBusy ? "animate-spin" : undefined} /></button>
          {canChoose && <button ref={sendAnchor} className="cc-send-options" type="button" aria-label="选择发送方式" title="选择发送方式" disabled={sending || stopping} aria-expanded={sendOptionsOpen} onClick={() => setSendOptionsOpen(!sendOptionsOpen)}><Icon name="chevronDown" size={13}/></button>}
        </div>
        {canChoose && sendOptionsOpen && <ChatPopover anchorRef={sendAnchor} label="发送方式" width={320} onClose={() => setSendOptionsOpen(false)}>
          {(steeringEnabled ? [
            ["steer", "补充当前任务", "默认方式 · 工具完成后读取，延续当前工作"],
            ["now", "立即调整方向", "优先转后台；否则中断当前执行后补充"],
            ["queue", "下一轮发送", "当前任务结束后，按队列顺序发送"],
          ] : [["queue", "排队发送", "本轮结束后发送"], ["now", "停止后发送", "确认停止后发送，旧队列暂停"]]).map(([mode, title, hint]) => <button key={mode} type="button" className="cc-chat-menu-item" aria-pressed={delivery === mode} onClick={() => { onDeliveryChange?.(mode as CcInputMode); setSendOptionsOpen(false); }}><Icon name="check" size={14} className={delivery === mode ? "text-primary" : "opacity-0"} /><span>{title}<small className="block text-muted-foreground">{hint}</small></span></button>)}
          <p className="cc-chat-note">{steeringEnabled ? "立即调整不会撤销已完成的操作；发送后可查看接收与处理回执。" : "停止不会撤销已完成的操作。"}</p>
        </ChatPopover>}
      </div>
    </div>
  );
}

export function ComposerFooter({ sendHint, children, action, quickAdjust }: { sendHint: string; children?: ReactNode; action: ReturnType<typeof describeSend>; quickAdjust?: boolean }) {
  const sendKey = useSendKey();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  // 修饰符标签从 `sendHint`（"Ctrl+Enter" / "⌘Enter"）里剥出来，避免再开一个 platform 通道。
  const mod = sendHint.replace(/\s*Enter$/, "").replace(/\+$/, "");
  const nowHint = sendNowHint(sendKey, mod);
  const sendKeyLabel = sendKey === "enter" ? "Enter" : sendHint;
  const newline = sendKey === "enter" ? "Shift+Enter 换行" : "Enter 换行";
  return (
    <div className="cc-composer-footer">
      <button type="button" ref={anchorRef} onClick={() => setOpen(!open)} aria-expanded={open} aria-label="设置发送快捷键" className="rounded text-left hover:text-foreground">
        {sendKeyLabel} {action.verb} · {action.detail ?? newline}
      </button>
      {children}
      {open && <ChatPopover anchorRef={anchorRef} onClose={() => setOpen(false)} label="输入偏好" width={290}>
        <div className="cc-chat-section"><strong>发送快捷键</strong></div>
        {(["enter", "ctrlEnter"] as SendKey[]).map(value => <button type="button" className="cc-chat-menu-item" key={value} aria-pressed={value === sendKey} onClick={() => { setSendKey(value); setOpen(false); }}><Icon name="check" size={15} className={value === sendKey ? "text-primary" : "opacity-0"} /><span>{value === "enter" ? "Enter 发送" : `${sendHint} 发送`}<small className="block text-muted-foreground">{value === "enter" ? "Shift + Enter 换行" : "Enter 换行"}</small></span></button>)}
        {quickAdjust && <p className="cc-chat-section cc-chat-note">{nowHint} 立即调整当前任务</p>}
      </ChatPopover>}
    </div>
  );
}
