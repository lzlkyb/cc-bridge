// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActivityPanel } from "../ui/ActivityPanel";
import { TerminalFullscreenDragStrip } from "./TerminalFullscreenDragStrip";

const mock = vi.hoisted(() => ({ height: vi.fn() }));
vi.mock("../../lib/macWindow", () => ({ setMacTitlebarHeight: mock.height }));
vi.mock("../../lib/platform", () => ({ isMacRuntime: () => true }));
vi.mock("../../hooks/useTitlebarDrag", () => ({ useTitlebarDrag: () => () => {} }));

let host: HTMLDivElement;
let root: Root;
function Probe({ active }: { active: boolean }) {
  return (
    <ActivityPanel active={active} eager>
      <TerminalFullscreenDragStrip />
    </ActivityPanel>
  );
}
async function render(active: boolean) {
  await act(async () => root.render(<Probe active={active} />));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mock.height.mockResolvedValue(undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("保活的全屏终端隐藏时恢复 52px，重新显示时切回 48px", async () => {
  await render(true);
  expect(mock.height).toHaveBeenLastCalledWith(48);

  await render(false);
  expect(host.querySelector("[hidden]")).not.toBeNull();
  expect(mock.height).toHaveBeenLastCalledWith(52);

  await render(true);
  expect(mock.height).toHaveBeenLastCalledWith(48);
});
