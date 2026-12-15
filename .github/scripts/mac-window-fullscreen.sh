#!/usr/bin/env bash
set -euo pipefail

PID="$1"
APP_BIN="$2"
SHOTS="$3"
APP="$(dirname "$(dirname "$(dirname "$APP_BIN")")")"
CLICK="$(dirname "$0")/mac-ax-click.sh"
TMP="$(mktemp -d)"
trap 'rm -f "$TMP/state.swift" "$TMP/state"; rmdir "$TMP"' EXIT

# 🔴 判据：**「进程还活着 + 屏幕上没有它的窗口」才是隐藏**，不是「AX 还能列出窗口」。
#
# 2026-12-11 CI 实测：`window.hide()`（AppKit `orderOut`）之后 AX 会把这个 NSWindow
# **从 `AXWindows` 里摘掉**，`AXUIElementCopyAttributeValue` 直接返回空数组。第一版
# 假设「AX 会保留隐藏窗口」，于是 `hide` 被读成 `missing-window`，全屏关闭那条断言
# 永远失败（当时同一份证据：截图里桌面干净、Dock 正常、菜单栏仍是 cc-bridge，
# 即全屏 Space 已退出、进程活着、窗口确实隐藏了 —— 产品行为是对的，错在探针）。
#
# 所以顺序反过来了：先把 AX 能给的窗口信息用掉（全屏/最小化只有 AX 看得见），
# 再看 WindowServer 的屏上窗口列表；屏上没有就判 hidden，但**必须**先确认进程
# 还活着，否则「应用崩了」也会被读成「隐藏成功」—— 那是假绿。
cat > "$TMP/state.swift" <<'SWIFT'
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success ? value : nil
}

/// 进程真的还活着吗。
///
/// `kill(pid, 0)` 对**僵尸**也返回 0（pid 还在，只是已退出没被回收），单靠它会把
/// 崩溃后的应用当成「隐藏成功」。所以补一次 NSRunningApplication：僵尸的
/// `isTerminated` 为 true。
func processAlive(_ pid: pid_t) -> Bool {
    if kill(pid, 0) != 0 { return false }
    if let app = NSRunningApplication(processIdentifier: pid), app.isTerminated { return false }
    return true
}

let pid = pid_t(CommandLine.arguments[1])!
let app = AXUIElementCreateApplication(pid)
let windows = attribute(app, "AXWindows") as? [AXUIElement] ?? []
let window = windows.first

// 标题栏只提供最大化。直接请求当前进程的原生窗口全屏，避免快捷键落在别的应用。
if CommandLine.arguments.dropFirst(2).first == "enter-fullscreen" {
    guard let window = window else {
        print("Cannot enter fullscreen: missing window for pid \(pid)")
        exit(1)
    }
    let result = AXUIElementSetAttributeValue(window, "AXFullScreen" as CFString, kCFBooleanTrue)
    guard result == .success else {
        print("Cannot enter fullscreen: AX error \(result.rawValue)")
        exit(1)
    }
    exit(0)
}

// 全屏 / 最小化这两个状态只有 AX 报得出来，且只在窗口还在 AX 列表里时能读。
// 用显式绑定而不是 `if let window {`：后者要求 Swift 5.7+，本机没有 Swift 工具链
// 能预编译验证，不值得为一个语法糖赌 runner 的 Xcode 版本。
if let window = window {
    if attribute(window, "AXFullScreen") as? Bool == true {
        print("fullscreen")
        exit(0)
    }
    if attribute(window, "AXMinimized") as? Bool == true {
        print("minimized")
        exit(0)
    }
}

guard let screenWindows = CGWindowListCopyWindowInfo(
    [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
) as? [[String: Any]] else {
    print("window-list-unavailable")
    exit(0)
}
let owned = screenWindows.filter {
    ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid
        && ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0
}
if owned.isEmpty {
    // 屏上没有窗口。通过条件是**进程还活着**，不是「AX 还能列出窗口」。
    //
    // 为什么不能再要求 AX 列出窗口：2026-12-11 CI 实测 `window.hide()`
    // （AppKit `orderOut`）之后 AX 直接把它从 `AXWindows` 摘掉，探针读成
    // missing-window —— 而同一时刻截图显示桌面干净、Dock 正常、菜单栏仍是
    // cc-bridge，即全屏 Space 已退出、进程活着、窗口确实隐藏了。产品行为是对的。
    //
    // 判 process-gone 是为了防另一种假绿：「应用崩了」也表现为屏上没有窗口。
    if !processAlive(pid) {
        print("process-gone")
        exit(0)
    }
    // 诊断（不影响判据）：WindowServer 的 `optionAll` 清单是否还持有它的窗口。
    // 有 ⇒ 窗口只是 orderOut 掉；没有 ⇒ 窗口被销毁了。这条口径我没法在非 mac
    // 环境验证，所以只往 stderr 打一行给下次 CI 看，**不参与通过判定**——
    // 拿未验证的 API 语义当断言，正是第一版脚本犯的错。
    let allWindows = CGWindowListCopyWindowInfo(
        [.optionAll, .excludeDesktopElements], kCGNullWindowID
    ) as? [[String: Any]] ?? []
    let stillHeld = allWindows.contains {
        ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid
            && ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0
    }
    FileHandle.standardError.write(
        "diagnostic: offscreen-window-held=\(stillHeld)\n".data(using: .utf8)!
    )
    print("hidden")
    exit(0)
}

// 屏上明明有窗口，AX 却列不出来 —— 这才是真异常（AX 权限掉/进程换了）。
guard let window else {
    print("missing-window")
    exit(0)
}
guard let sizeValue = attribute(window, "AXSize"), CFGetTypeID(sizeValue) == AXValueGetTypeID() else {
    print("missing-size")
    exit(0)
}
var size = CGSize.zero
guard AXValueGetValue(sizeValue as! AXValue, .cgSize, &size) else {
    print("missing-size")
    exit(0)
}
print("windowed \(Int(size.width)) \(Int(size.height))")
SWIFT
swiftc "$TMP/state.swift" -o "$TMP/state"

wait_state() {
    local observed=""
    for _ in $(seq 1 50); do
        observed=$("$TMP/state" "$PID")
        if [[ "$observed" == "$1" || "$observed" == "$1 "* ]]; then
            printf '%s\n' "$observed"
            return 0
        fi
        sleep 0.2
    done
    echo "Expected $1, got $observed" >&2
    return 1
}

click() {
    local output
    output=$(bash "$CLICK" "$PID" "$1")
    echo "$output"
    [[ "$output" == OK* ]]
}

original=$(wait_state windowed)
for action in close minimize; do
    "$TMP/state" "$PID" enter-fullscreen
    wait_state fullscreen
    if [[ "$action" == close ]]; then
        click "关闭窗口"
        wait_state hidden
        mkdir -p "$SHOTS"
        screencapture -x "$SHOTS/after-fullscreen-close.png" || true
    else
        click "最小化"
        wait_state minimized
    fi

    open -a "$APP"
    wait_state "$original"
    echo "Fullscreen $action, reopen and frame size passed"
done
