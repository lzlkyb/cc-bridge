// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MessageText } from "../components/ccgui/MessageText";
import * as markdown from "../lib/ccMarkdown";
import { initialCcView, pendingApprovals, type CcView } from "../lib/ccReducer";
import { ViewActivityContext } from "../lib/viewActivity";
import { useCcConvSearch } from "./useCcConvSearch";
import { useCcFindReveal } from "./useCcFindReveal";
import { useCcStreamScroll } from "./useCcStreamScroll";
import { useCcTranscript } from "./useCcTranscript";

let root: Root, host: HTMLDivElement;
let search: ReturnType<typeof useCcConvSearch>;
const reveal = vi.fn();
const long = "a".repeat(16_000);
function reply(text: string, running = true): CcView {
  return { ...initialCcView, running, messages: [{ kind: "assistant", id: "a", text, at: "" }] };
}
function Harness({ view, active }: { view: CcView; active: boolean }) {
  const { visible, transcript } = useCcTranscript(view, active);
  const ref = useRef<HTMLDivElement>(null);
  useCcStreamScroll(ref, { active: visible, messages: transcript.messages, resolved: transcript.resolved });
  search = useCcConvSearch(transcript.messages, visible, transcript.running);
  useCcFindReveal({ scrollRef: ref, findRequest: 0, search, reveal });
  const answer = transcript.messages[0];
  return <div ref={ref} data-pending={pendingApprovals(view).join()} data-cards={pendingApprovals(transcript).join()}>
    {answer?.kind === "assistant" && <MessageText text={answer.text} streaming={transcript.running} marks={search.marksByMsg?.get(answer.id)} />}
  </div>;
}
function render(view: CcView, active = true, page = true) {
  act(() => root.render(<ViewActivityContext.Provider value={page}><Harness view={view} active={active} /></ViewActivityContext.Provider>));
  return host.firstElementChild as HTMLDivElement;
}
function advance(ms: number) { act(() => { vi.advanceTimersByTime(ms); }); }
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

it("持续流式更新按固定窗口合并，末尾停止时立即显示完整 Markdown 并取消旧定时器", () => {
  const parse = vi.spyOn(markdown, "splitBlocks");
  render(reply(long));
  for (let i = 1; i <= 9; i++) {
    render(reply(long + i));
    advance(60);
  }
  expect(parse).toHaveBeenCalledTimes(4);
  expect(host.textContent).toBe(long + 9);
  render(reply(long + "未完成"));
  render(reply(long + "\n\n**最终**", false));
  expect(host.querySelector("strong")?.textContent).toBe("最终");
  expect(host.querySelector(".cc-caret")).toBeNull();
  advance(500);
  expect(parse).toHaveBeenCalledTimes(5);
});

it.each([[false, true], [true, false]])("隐藏时正文和索引停止，切回立即更新搜索和审批 active=%s page=%s", (active, page) => {
  const parse = vi.spyOn(markdown, "splitBlocks");
  const node = render(reply(long));
  act(() => { search.openSearch(); search.changeQuery("目标"); });
  render(reply(long + "待刷新"));
  const pending = reply(long + "\n\n**目标**");
  pending.messages.push({ kind: "approval", id: "r", toolName: "Read", input: {}, reason: "" });
  render(pending, active, page);
  advance(500);
  expect(node.dataset.pending).toBe("r");
  expect(search.hits).toHaveLength(0);
  expect(parse).toHaveBeenCalledTimes(1);
  expect(render(pending)).toBe(node);
  expect(node.dataset.cards).toBe("r");
  expect(node.querySelector("[data-cc-hit-cur]")?.textContent).toBe("目标");
  expect(parse).toHaveBeenCalledTimes(2);
});

it("切回会话保留当前命中和阅读位置，正文缩短时才回退到有效结果", () => {
  const view = reply("目标1 目标2 目标3", false);
  render(view);
  act(() => { search.openSearch(); search.changeQuery("目标"); });
  act(() => { search.next(); search.next(); });
  expect(search.occ).toBe(2);
  reveal.mockClear();
  render(view, false);
  render(view);
  expect(search.occ).toBe(2);
  expect(reveal).not.toHaveBeenCalled();
  render(view, false);
  render(reply("目标1 目标2", false));
  expect(search.occ).toBe(1);
  expect(reveal).toHaveBeenCalledOnce();
});

it("短回复、审批和裁决立即更新", () => {
  render(reply("短"));
  expect(render(reply("短文")).textContent).toBe("短文");
  const pending = reply(long);
  pending.messages.push({ kind: "approval", id: "r", toolName: "Read", input: {}, reason: "" });
  expect(render(pending).dataset.cards).toBe("r");
  expect(render({ ...pending, resolved: { r: { decision: "deny" } } }).dataset.cards).toBe("");
});

it("隐藏时忽略滚动归零，切回恢复阅读位置，贴底时跟随合并后的正文", () => {
  const node = render(reply(long));
  Object.defineProperty(node, "scrollHeight", { get: () => node.textContent!.length });
  Object.defineProperty(node, "clientHeight", { get: () => 400 });
  render(reply(long + "新"));
  advance(180);
  expect(node.scrollTop).toBe(long.length + 1);
  // Let the scroll hook observe the new content height before simulating a user scroll.
  node.dispatchEvent(new Event("scroll"));
  node.scrollTop = 135;
  node.dispatchEvent(new Event("scroll"));
  expect(node.scrollTop).toBe(135);
  render(reply(long + "更多"), false);
  node.scrollTop = 0;
  node.dispatchEvent(new Event("scroll"));
  render(reply(long + "更多内容"));
  expect(node.scrollTop).toBe(135);
  node.scrollTop = node.scrollHeight - node.clientHeight;
  node.dispatchEvent(new Event("scroll"));
  render(reply(long + "更多内容仍在生成"));
  advance(180);
  expect(node.scrollTop).toBeGreaterThanOrEqual(node.scrollHeight - node.clientHeight);
});
