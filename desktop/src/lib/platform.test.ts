import { describe, expect, it } from "vitest";

import {
  aboutCopy,
  dangerousCommandExample,
  isMac,
  isMacRuntime,
  isWindows,
  modKeyLabel,
  notifyCommandCompleteSub,
  shellTypeCopy,
  shortcutLabel,
  terminalClipboardHint,
} from "./platform";

describe("平台判定", () => {
  it("首帧（platform 为 undefined）两个判定都返回 false", () => {
    // 这是有意的取舍：宁可当成非 mac，也不要让 Windows 专属 UI 首帧闪现。
    expect(isWindows(undefined)).toBe(false);
    expect(isMac(undefined)).toBe(false);
  });

  it("只认 Rust std::env::consts::OS 的原值", () => {
    expect(isWindows("windows")).toBe(true);
    expect(isMac("macos")).toBe(true);
    // 常见写错：mac / darwin 都不是 Rust 的取值
    expect(isMac("mac")).toBe(false);
    expect(isMac("darwin")).toBe(false);
  });

  it("快捷键标签：mac 不带加号", () => {
    expect(modKeyLabel("macos")).toBe("⌘");
    expect(modKeyLabel("windows")).toBe("Ctrl");
    expect(shortcutLabel("macos", "K")).toBe("⌘K");
    expect(shortcutLabel("windows", "K")).toBe("Ctrl+K");
  });
});

describe("shellTypeCopy", () => {
  it("Windows 上默认项显示为 cmd、提 Git for Windows", () => {
    const c = shellTypeCopy("windows");
    expect(c.defaultLabel).toBe("cmd");
    expect(c.altNote).toContain("Git for Windows");
    expect(c.unavailableToast).toContain("Git for Windows");
  });

  it("mac 上默认项显示为 sh，且**不得出现 Git for Windows**", () => {
    // 这正是清单 N16 要修的问题：mac 用户看到「需本机已装 Git for Windows」。
    const c = shellTypeCopy("macos");
    expect(c.defaultLabel).toBe("sh");
    expect(c.altNote).not.toContain("Git for Windows");
    expect(c.unavailableToast).not.toContain("Git for Windows");
    expect(c.unavailableWarn).not.toContain("Git for Windows");
    expect(c.stillUnavailableToast).not.toContain("Git for Windows");
  });

  it("首帧（undefined）走非 Windows 分支，不会泄露 Windows 专属文案", () => {
    expect(shellTypeCopy(undefined).altNote).not.toContain("Git for Windows");
  });

  it("备选项显示名两平台都是 bash", () => {
    expect(shellTypeCopy("windows").altLabel).toBe("bash");
    expect(shellTypeCopy("macos").altLabel).toBe("bash");
  });
});

describe("notifyCommandCompleteSub", () => {
  it("Windows 说 toast，mac 说通知中心", () => {
    expect(notifyCommandCompleteSub("windows")).toContain("Windows toast");
    const mac = notifyCommandCompleteSub("macos");
    expect(mac).toContain("通知中心");
    expect(mac).not.toContain("Windows toast");
  });
});

describe("dangerousCommandExample", () => {
  it("举例必须是本平台真存在的路径", () => {
    expect(dangerousCommandExample("windows")).toBe("rm -rf C:\\Windows");
    // mac 上不能出现盘符路径，否则用户完全对不上号
    const mac = dangerousCommandExample("macos");
    expect(mac).not.toContain("C:\\");
    expect(mac).toContain("/");
  });
});

describe("aboutCopy", () => {
  it("Windows 保留 NSIS 安装包体积与 Job Object 口径", () => {
    const a = aboutCopy("windows");
    expect(a.stats.map((s) => s.val)).toContain("3.4 MB");
    expect(a.lightweight).toContain("3.4MB");
    expect(a.sandbox).toContain("Job Object");
  });

  it("mac 不得出现 3.4MB / <20MB / Job Object 这三个 Windows 口径", () => {
    // mac 没有安装程序（发布物是 .app.tar.gz），照搬这些数字就是编；
    // Job Object 更是 Windows 专属 API，mac 上是 POSIX 进程组。
    const a = aboutCopy("macos");
    const all = [a.lightweight, a.sandbox, ...a.stats.map((s) => `${s.val}${s.label}`)].join("|");
    expect(all).not.toContain("3.4");
    expect(all).not.toContain("20 MB");
    expect(all).not.toContain("Job Object");
    expect(a.sandbox).toContain("进程组");
  });

  it("首帧（undefined）落 Windows 文案，避免闪一下「免安装」这种错数字", () => {
    expect(aboutCopy(undefined).lightweight).toBe(aboutCopy("windows").lightweight);
  });

  it("统计格固定三个，MCP 工具数两平台一致", () => {
    expect(aboutCopy("windows").stats).toHaveLength(3);
    expect(aboutCopy("macos").stats).toHaveLength(3);
    expect(aboutCopy("macos").stats[2]).toEqual(aboutCopy("windows").stats[2]);
  });
});

describe("isMacRuntime（渲染进程内的 UA 判定）", () => {
  it("WKWebView 的 UA 认得出 mac", () => {
    expect(
      isMacRuntime(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)",
      ),
    ).toBe(true);
    // Apple Silicon 的 UA 仍然写 Intel Mac OS X
    expect(
      isMacRuntime(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko)",
      ),
    ).toBe(true);
  });

  it("Windows / Linux / iOS 的 UA 不误判", () => {
    expect(
      isMacRuntime("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)"),
    ).toBe(false);
    expect(isMacRuntime("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36")).toBe(false);
    // iOS 的 UA 含 "like Mac OS X"，但它不是 macOS——后续若上 iPad 版本要留意
    expect(
      isMacRuntime(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
      ),
    ).toBe(false);
  });

  it("undefined / 空串不抛错", () => {
    expect(isMacRuntime(undefined)).toBe(false);
    expect(isMacRuntime("")).toBe(false);
  });
});

describe("terminalClipboardHint", () => {
  const MAC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
  const WIN_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";

  it("mac 上写 ⌘，不再教用户按 Control+V", () => {
    // 这条是本次修复的核心：Control+V 在 shell 里是 quoted-insert，
    // 用户照着「Ctrl+V」按下去会以为粘贴坏了。
    expect(terminalClipboardHint("copy", MAC_UA)).toBe("⌘C");
    expect(terminalClipboardHint("paste", MAC_UA)).toBe("⌘V");
    expect(terminalClipboardHint("selectAll", MAC_UA)).toBe("⌘⇧A");
  });

  it("Windows 上复制必须带 Shift（裸 Ctrl+C 是 SIGINT）", () => {
    expect(terminalClipboardHint("copy", WIN_UA)).toBe("Ctrl+Shift+C");
    expect(terminalClipboardHint("paste", WIN_UA)).toBe("Ctrl+V");
    expect(terminalClipboardHint("selectAll", WIN_UA)).toBe("Ctrl+Shift+A");
  });

  it("复制与粘贴的组合规则确实不同（不能用一个模板拼）", () => {
    // 防止有人「简化」成 `Ctrl+Shift+${key}`：那样 Windows 粘贴会写成 Ctrl+Shift+V，
    // 而真实键位是 Ctrl+V。
    expect(terminalClipboardHint("copy", WIN_UA)).not.toBe(
      terminalClipboardHint("paste", WIN_UA),
    );
  });
});
