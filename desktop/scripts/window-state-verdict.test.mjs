import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { matchesState, stateWord, verdict } from "./window-state-verdict.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");
const fullscreenScript = () =>
  readFileSync(path.join(REPO_ROOT, ".github/scripts/mac-window-fullscreen.sh"), "utf8");

it("关闭和最小化验证通过系统窗口进入全屏，等待切换完成", () => {
  const script = fullscreenScript();
  expect(script).not.toContain('click "进入全屏"');
  expect(script).toContain('AXUIElementSetAttributeValue(window, "AXFullScreen"');
  expect(script).toMatch(/for action in close minimize; do\s+"\$TMP\/state" "\$PID" enter-fullscreen\s+wait_state fullscreen/);
});

/** 造一份观测；默认是「窗口正常显示着」的健康态。 */
const obs = (overrides = {}) => ({
  processAlive: true,
  axListed: true,
  axFullScreen: false,
  axMinimized: false,
  onScreen: true,
  ...overrides,
});

describe("判据：隐藏 / 崩溃 / 异常三者不能混为一谈", () => {
  /**
   * 这条是整个文件的来由。2026-12-11 CI 的实际观测是「进程活着 + AX 列不出窗口 +
   * 屏上没有」—— 第一版脚本判成 missing-window 并让整条 workflow 红掉，而截图
   * 证明产品行为完全正确。若这条断言被改回要求 axListed，就是退回那个假红。
   */
  it("orderOut 之后 AX 摘掉窗口，仍必须判 hidden", () => {
    expect(verdict(obs({ axListed: false, onScreen: false }))).toBe("hidden");
  });

  /** 反向守卫：把「进程崩了」读成 hidden 是最坏的假绿，它会把真崩溃藏起来。 */
  it("进程没了就不能算隐藏成功", () => {
    expect(verdict(obs({ processAlive: false, axListed: false, onScreen: false }))).toBe(
      "process-gone",
    );
  });

  /** 屏上有窗口、AX 却列不出来 = AX 权限或 identity 出了问题，是真异常。 */
  it("屏上可见但 AX 列不出来，判 missing-window 而不是 hidden", () => {
    expect(verdict(obs({ axListed: false, onScreen: true }))).toBe("missing-window");
  });

  /** 全屏与否只有 AX 报得出来，所以 AX 还列着窗口时要优先读它。 */
  it("AX 说全屏就报全屏，哪怕 WindowServer 还没把它列上屏", () => {
    expect(verdict(obs({ axFullScreen: true, onScreen: false }))).toBe("fullscreen");
  });

  it("最小化同理", () => {
    expect(verdict(obs({ axMinimized: true, onScreen: false }))).toBe("minimized");
  });

  it("窗口正常显示时报 windowed", () => {
    expect(verdict(obs())).toBe("windowed");
  });

  /**
   * 顺序守卫：若谁把「屏上可见」的判断挪到「全屏」之前，全屏中的窗口会因为
   * WindowServer 在这个瞬间还没列上屏而被判成 missing-window。
   */
  it("全屏判断必须先于屏上可见判断", () => {
    const fullscreenButNotYetOnScreen = obs({ axFullScreen: true, onScreen: false });
    expect(verdict(fullscreenButNotYetOnScreen)).not.toBe("missing-window");
  });
});

describe("状态词解析", () => {
  it("带尺寸的 windowed 能取到状态词", () => {
    expect(stateWord("windowed 1024 677")).toBe("windowed");
  });

  it("单状态词原样返回", () => {
    expect(stateWord("hidden\n")).toBe("hidden");
  });

  it("空输入不炸", () => {
    expect(stateWord("")).toBe("");
    expect(stateWord(undefined)).toBe("");
  });
});

describe("wait_state 的匹配规则", () => {
  it("精确匹配通过", () => {
    expect(matchesState("hidden", "hidden")).toBe(true);
  });

  /** 原脚本靠这条让 `wait_state windowed` 命中 `windowed 1024 677`。 */
  it("目标词 + 空格前缀通过", () => {
    expect(matchesState("windowed", "windowed 1024 677")).toBe(true);
  });

  /** 松前缀匹配会造成假绿：hidden 不该匹配到 hidden-garbage 之外的状态词。 */
  it("不相关内容不通过", () => {
    expect(matchesState("hidden", "process-gone")).toBe(false);
    expect(matchesState("hidden", "hiddenness")).toBe(false);
  });

  it("空目标不通过", () => {
    expect(matchesState("", "hidden")).toBe(false);
  });
});

describe("真实脚本：判据确实按上面的规则落地了", () => {
  const src = fullscreenScript();

  /**
   * 抓 Swift 探针源码，限定在 heredoc 体内。
   *
   * 只扫正文是有原因的：注释里也会提到 `hidden` / `missing-window` 这些词，
   * 全文 contains 会让守卫自己误判（toolchain-pin 那条守卫就踩过同类坑）。
   */
  const swiftBody = () => {
    const match = /<<'SWIFT'\n([\s\S]*?)\nSWIFT\n/.exec(src);
    expect(match, "找不到 SWIFT heredoc，脚本结构变了，请同步更新本测试").not.toBeNull();
    return match[1];
  };

  it("隐藏判定不再以 AXWindow 非空为前提", () => {
    const body = swiftBody();
    // 第一版就是这里 `guard ... windows.first else { print("missing-window") }`，
    // 把「AX 摘掉了隐藏窗口」读成了「窗口丢了」。
    expect(body).not.toMatch(
      /guard let windows = attribute\(app, "AXWindows"\).*else \{\s*\n\s*print\("missing-window"\)/,
    );
  });

  it("屏上不可见时要先确认进程还活着", () => {
    expect(swiftBody()).toMatch(/processAlive\(/);
    expect(swiftBody()).toContain("process-gone");
  });

  it("仍旧保留全屏与最小化的 AX 读数", () => {
    const body = swiftBody();
    expect(body).toContain("AXFullScreen");
    expect(body).toContain("AXMinimized");
  });
});
