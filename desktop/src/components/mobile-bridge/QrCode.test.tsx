// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { matrixToPath, QrCode } from "./QrCode";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("把模块矩阵拼成一条 path：每行的连续黑格合成一段", () => {
  const path = matrixToPath([
    [true, true, false],
    [false, true, true],
    [false, false, false],
  ]);
  expect(path).toBe("M0 0h2v1h-2zM1 1h2v1h-2z");
  expect(matrixToPath([])).toBe("");
});

it("画出来的是一个带 4 模块静区的 SVG，三个定位角都在", async () => {
  await act(async () => {
    root.render(<QrCode value="http://192.168.31.20:7825/pair/#code=abcdefghijklmnopqrstuvwxyz" />);
  });
  const svg = host.querySelector("svg.mb-qr-svg")!;
  expect(svg.getAttribute("role")).toBe("img");
  expect(svg.getAttribute("aria-label")).toBe("配对二维码");
  expect(svg.getAttribute("shape-rendering")).toBe("crispEdges");
  const size = Number(svg.getAttribute("viewBox")!.split(" ")[2]);
  expect(size).toBeGreaterThan(30);
  const path = svg.querySelector("path")!.getAttribute("d")!;

  const runs = Array.from(path.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)).map((m) => ({
    x: Number(m[1]),
    y: Number(m[2]),
    run: Number(m[3]),
  }));
  expect(runs.length).toBeGreaterThan(50);
  // 静区之外一个黑格都没有：屏幕上的白边够了，相机才认得出码的边界。
  for (const { x, y, run } of runs) {
    expect(x).toBeGreaterThanOrEqual(4);
    expect(x + run).toBeLessThanOrEqual(size - 4);
    expect(y).toBeGreaterThanOrEqual(4);
    expect(y).toBeLessThanOrEqual(size - 5);
  }
  // 三个定位角（7×7 的回字）各自的第一行。
  expect(path).toContain("M4 4h7v1h-7z");
  expect(path).toContain(`M${size - 11} 4h7v1h-7z`);
  expect(path).toContain(`M4 ${size - 11}h7v1h-7z`);
});

it("内容变了矩阵跟着变", async () => {
  await act(async () => {
    root.render(<QrCode value="https://example.test/pair/#code=one" />);
  });
  const first = host.querySelector("path")!.getAttribute("d");
  await act(async () => {
    root.render(<QrCode value="https://example.test/pair/#code=two" />);
  });
  expect(host.querySelector("path")!.getAttribute("d")).not.toBe(first);
});
