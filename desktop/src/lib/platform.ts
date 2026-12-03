/**
 * 平台差异的单一判断处。
 *
 * 平台值来自后端 `get_status` 的 `platform` 字段（Rust `std::env::consts::OS`，
 * 编译期常量）——比嗅探 `navigator.userAgent` 可靠，也不需要引入
 * `@tauri-apps/plugin-os` 依赖。
 *
 * 为何全部参数都是 `string | undefined`：`status` 在首帧（首次 get_status 返回前）
 * 为 undefined。此时的取舍是**宁可当成非 mac**：
 * - `isWindows(undefined)` 返回 false → Windows 专属 UI 首帧不闪现（拿到状态后再出现）；
 * - `isMac(undefined)` 返回 false → 快捷键标签首帧先显示 Ctrl，mac 上拿到状态后变 ⌘。
 * 两者都是“错一帧但不会误展示不可用功能”的方向。
 */

/** 是否 Windows。Windows 专属 UI（防火墙卡片/告警）用它门控。 */
export function isWindows(platform: string | undefined): boolean {
  return platform === "windows";
}

/** 是否 macOS。 */
export function isMac(platform: string | undefined): boolean {
  return platform === "macos";
}

/**
 * 渲染进程内直接判断是否 macOS——**不依赖后端 `get_status` 的首帧**。
 *
 * 为什么要另开一个：`isMac` 吃的是后端状态字段，首帧一定是 `undefined`；
 * 而窗口几何修正必须在 React 挂载那一刻就知道平台，等不到 IPC 回来
 * （`useWindowSizePersistence` 的恢复只跑一次，晚了就错过）。
 *
 * 判据用 UA 而不是 `navigator.platform`：WKWebView 的 UA 里必然含
 * `Macintosh`，而 `navigator.platform` 在新版 Safari 已被冻结成
 * `MacIntel`，两者都能用，但 UA 更早可用（`userAgentData` 是异步的）。
 *
 * 🔴 只认 `Macintosh`，**不要**把 `Mac OS X` 也算进去：iOS 的 UA 是
 * `(iPhone; CPU iPhone OS 17_0 like Mac OS X)`，它含后者但不含前者。
 * 将来若做 iPad 版，这段判定不会被误触。
 */
export function isMacRuntime(userAgent: string | undefined): boolean {
  return typeof userAgent === "string" && userAgent.includes("Macintosh");
}

/**
 * 修饰键的**显示标签**：mac 用 `⌘`，其余用 `Ctrl`。
 *
 * 注意：这只影响文案。**快捷键功能本身早已兼容 mac**——键盘监听用的是
 * `e.ctrlKey || e.metaKey`（见 App.tsx），所以 mac 上按 ⌘ 本来就能触发，
 * 只是提示文字一直写着 Ctrl。
 */
export function modKeyLabel(platform: string | undefined): string {
  return isMac(platform) ? "⌘" : "Ctrl";
}

/**
 * 拼快捷键标签，如 `Ctrl+K` / `⌘K`。
 * mac 惯例不写加号（`⌘K` 而非 `⌘+K`），这里跟随惯例。
 */
export function shortcutLabel(platform: string | undefined, key: string): string {
  return isMac(platform) ? `⌘${key}` : `Ctrl+${key}`;
}

/** 终端剪贴板动作。 */
export type TerminalClipboardAction = "copy" | "paste" | "selectAll";

/**
 * 终端「复制 / 粘贴 / 全选」的快捷键提示文案。
 *
 * 为什么不能直接用 [`shortcutLabel`]：Windows 上复制必须是 `Ctrl+Shift+C`（不带 shift 的
 * `Ctrl+C` 是 SIGINT，会打断正在跑的命令），粘贴却是 `Ctrl+V`。两个键的组合规则不同，
 * 拼不出来。
 *
 * 为什么 mac 上这条尤其重要：功能早就支持 ⌘（`terminalKeymap.ts` 用
 * `ctrlKey || metaKey`），但菜单里一直写「Ctrl+V」。而 **Control+V 在 shell 里是
 * quoted-insert**——用户照着提示按下去，看到的是一串 `^V` 或毫无反应，很容易判成
 * 「粘贴坏了」，然后放弃用按钮。
 *
 * `userAgent` 可注入（默认取 `navigator.userAgent`）是为了单测；
 * 平台判据复用 [`isMacRuntime`]，与窗口几何那套保持一致。
 */
export function terminalClipboardHint(
  action: TerminalClipboardAction,
  userAgent: string | undefined = typeof navigator === "undefined"
    ? undefined
    : navigator.userAgent,
): string {
  const mac = isMacRuntime(userAgent);
  switch (action) {
    case "copy":
      return mac ? "⌘C" : "Ctrl+Shift+C";
    case "paste":
      return mac ? "⌘V" : "Ctrl+V";
    case "selectAll":
      // 全选在 mac 上没有裸 ⌘A 的处理（会落到 WebView 的页内全选），
      // 真正生效的是带 shift 的这条，所以照实写。
      return mac ? "⌘⇧A" : "Ctrl+Shift+A";
  }
}

/* ─── 设置页的平台相关文案 ──────────────────────────────────────
 *
 * 为何放在这里而不是写在组件里：
 * 1. 本文件已是「平台差异的单一判断处」，文案分叉属于同一类关注点；
 * 2. 文案分叉堆在组件里会把组件撑大——当初的 `SettingsToggles.tsx` 就是这么涨到
 *    690 行的（那个文件已拆成 `tabs/settings/` 下的四张卡）。
 */

/** 「命令执行壳层」一行的全部文案。 */
export interface ShellTypeCopy {
  /** 默认壳层的**显示名**（注意与存储值无关，见下方注释） */
  defaultLabel: string;
  /** 备选壳层的显示名 */
  altLabel: string;
  /** 默认壳层括号里的一句话（如「零依赖」） */
  defaultNote: string;
  /** 备选壳层的说明（接在壳层名之后） */
  altNote: string;
  /** bash 未检测到时的行内警告 */
  unavailableWarn: string;
  /** bash 未检测到时点击它的 toast */
  unavailableToast: string;
  /** 重新检测后仍未找到的 toast */
  stillUnavailableToast: string;
}

/**
 * 根据平台给出壳层选择的文案。
 *
 * ⚠ **存储值永远是 `cmd` / `bash`，不能因为文案变了就改**——后端 `ShellType`
 * 按这两个值反序列化。在 Unix 上它们的实际含义是（见 shell.rs 的
 * `build_invocation_unix`）：
 *   - `cmd`  → `/bin/sh -c`（POSIX sh，系统自带）
 *   - `bash` → 真 bash（探测 `/bin/bash` → `/usr/bin/bash` → `/usr/local/bin/bash`
 *              → `/opt/homebrew/bin/bash`）
 * 所以 mac 上把默认项**显示为 `sh`** 才准确；显示成 `cmd` 是彻底误导。
 */
export function shellTypeCopy(platform: string | undefined): ShellTypeCopy {
  if (isWindows(platform)) {
    return {
      defaultLabel: "cmd",
      altLabel: "bash",
      defaultNote: "零依赖",
      altNote: "走 Git Bash，支持 POSIX 语法 / jq / find / 管道。需本机已装 Git for Windows；切换即时生效，无需重启。",
      unavailableWarn: "⚠ 未检测到 Git for Windows，bash 暂不可用",
      unavailableToast: "未检测到 Git for Windows，bash 不可用，已保持 cmd",
      stillUnavailableToast: "仍未检测到 Git for Windows，请确认已安装",
    };
  }
  // mac / 其他 Unix。注意 mac 自带的 /bin/bash 是 3.2（GPLv2 时代的版本），
  // 想用新特性得自己装（Homebrew 的 /opt/homebrew/bin/bash 也在探测列表里）。
  return {
    defaultLabel: "sh",
    altLabel: "bash",
    defaultNote: "/bin/sh，系统自带",
    altNote: "走系统 bash，支持数组 / 进程替代等 bash 扩展语法。macOS 自带 bash 3.2，如需新版可用 Homebrew 安装；切换即时生效，无需重启。",
    unavailableWarn: "⚠ 本机未检测到 bash，暂不可用",
    unavailableToast: "本机未检测到 bash，已保持 sh",
    stillUnavailableToast: "仍未检测到 bash，请确认已安装",
  };
}

/**
 * 「后台命令完成通知」一行的说明。
 *
 * 原文案写死了「Windows toast」，mac 上它是通知中心横幅。
 * 后端两个平台都走同一个 `tauri-plugin-notification`，只是展现形式不同。
 */
export function notifyCommandCompleteSub(platform: string | undefined): string {
  const kind = isMac(platform) ? "macOS 通知中心横幅" : "Windows toast";
  return `后台命令（background=true）执行完毕后自动弹出${kind}，告知命令已结束及退出码。默认开启`;
}

/**
 * Layer 1 破坏性拦截的示例命令（用于向用户说明「即使加了白名单也拦得住」）。
 * 举例必须是本平台真存在的路径：mac 用户看到 `C:\\Windows` 只会困惑。
 */
export function dangerousCommandExample(platform: string | undefined): string {
  return isMac(platform) ? "rm -rf /System" : "rm -rf C:\\Windows";
}

/* ─── 「关于」弹框的平台相关文案 ─────────────────────────── */

/** 「关于」弹框里会随平台变的几处文案。 */
export interface AboutCopy {
  /** 底部三个统计格 */
  stats: { val: string; label: string }[];
  /** 「极轻量」那一条的正文 */
  lightweight: string;
  /** 「安全沙箱」那一条的正文 */
  sandbox: string;
}

/**
 * 关于弹框里的数字与卖点按平台分。为何不能共用一份：
 * - 「3.4MB 安装包」是 Windows NSIS 安装包的体积，mac 侧压根没有安装程序
 *   （发布物是 `.app.tar.gz`，装法是拖进 /Applications），照搬就是编数字；
 * - 「启动内存 < 20MB」同样是 Windows 口径，mac 主进程实测约 22MB
 *   （两平台测量口径本就不同，见 `docs/` 下 WebView2 与内存的实测记录）；
 * - 「Job Object 进程隔离」是 Windows 专属 API，mac 上是 POSIX 进程组
 *   （见 stop_command.rs：start_kill 在两个平台上底层完全不同）。
 *
 * 注意这里用 `isMac` 而不是本文件其他处的 `isWindows`：首帧（undefined）应当
 * 落到 Windows 文案，否则 Windows 用户打开弹框时可能先闪一下「免安装」这种错数字。
 */
export function aboutCopy(platform: string | undefined): AboutCopy {
  if (isMac(platform)) {
    return {
      stats: [
        { val: "免安装", label: "拖入即用" },
        { val: "约 22 MB", label: "常驻内存" },
        { val: "17 个", label: "MCP 工具" },
      ],
      lightweight: "无需安装程序，拖进「应用程序」即用；托盘常驻内存约 22MB",
      sandbox: "路径白名单 + 危险命令拦截 + 进程组隔离",
    };
  }
  return {
    stats: [
      { val: "3.4 MB", label: "安装包大小" },
      { val: "< 20 MB", label: "运行时内存" },
      { val: "17 个", label: "MCP 工具" },
    ],
    lightweight: "安装包仅 3.4MB，启动内存 < 20MB",
    sandbox: "路径白名单 + 危险命令拦截 + Job Object 进程隔离",
  };
}

/* ─── 「立即更新」到底会发生什么 ─────────────────────────── */

/**
 * 安装更新在两个平台上**不是同一个动作**，所以这句话不能共用。
 *
 * - **Windows**：`launch_nsis` 之后立刻 `app.exit(0)`（`commands/update.rs`），
 *   `RunEvent::Exit` 统一收掉 MCP / SSH / 隧道 ⇒ **点下去那一秒**终端就断，
 *   装完由 NSIS 自动重开。
 * - **macOS**：`Update::install()` 只是把当前 `.app` 挪到临时目录、再把新包放进去，
 *   进程继续跑、**不退出也不自动重启**（只发 `update:ready`）⇒ 终端要到用户
 *   点「重启」那一刻才断。
 *
 * 写「安装会关闭应用」在 mac 上不成立；写「安装不影响终端」在 Windows 上会让
 * 用户以为连接还在。这条差异是 2026-12-02 那次反馈里查出来的。
 *
 * @param warnings `restartWarnings` 的结论（如「2 个 SSH 终端（prod、test）」）；
 *                 空串表示没有终端与中转请求。
 */
export function installHint(platform: string | undefined, warnings: string): string {
  if (isMac(platform)) {
    return warnings
      ? `安装后需要重启才生效，重启会断开 ${warnings}。`
      : "安装后需要重启才会生效。";
  }
  return warnings
    ? `安装会关闭应用并断开 ${warnings}，装好后需要重新连接。`
    : "安装会关闭应用，请先保存当前工作。";
}
