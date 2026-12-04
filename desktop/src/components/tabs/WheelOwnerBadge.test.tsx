// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { StatusbarSkin } from "../../lib/terminalStatusbar";
import { WheelOwnerBadge } from "./WheelOwnerBadge";
import { WheelOwnerPopover } from "./WheelOwnerPopover";

const skin = { seg: {}, solid: true, text: "black" } as StatusbarSkin;

it("普通历史与未确认状态不展示常驻滚轮提示", () => {
  for (const owner of ["local", "unknown"] as const) {
    expect(renderToStaticMarkup(<WheelOwnerBadge skin={skin} owner={owner}/>)).toBe("");
  }
});

it("程序接收滚轮时统一说明用途，不要求用户理解或选择协议", () => {
  for (const owner of ["forward", "forwardMain", "arrows"] as const) {
    const html = renderToStaticMarkup(<WheelOwnerBadge skin={skin} owner={owner}/>);
    expect(html).toContain("滚轮交给程序");
    expect(html).not.toMatch(/程序鼠标|方向键模拟|路径待确认/);
  }
  const help = renderToStaticMarkup(<WheelOwnerPopover onClose={() => {}}/>);
  expect(help).not.toMatch(/输入已暂停|退出选择模式|fullscreen/);
});
