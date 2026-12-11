#!/usr/bin/env bash
set -euo pipefail

PID="$1"
APP_BIN="$2"
SHOTS="$3"
APP="$(dirname "$(dirname "$(dirname "$APP_BIN")")")"
CLICK="$(dirname "$0")/mac-ax-click.sh"
TMP="$(mktemp -d)"
trap 'rm -f "$TMP/state.swift" "$TMP/state"; rmdir "$TMP"' EXIT

# AX retains the hidden NSWindow in the app's window list. Use WindowServer visibility
# as well, and keep checking AXFullScreen so a hidden fullscreen window cannot pass.
cat > "$TMP/state.swift" <<'SWIFT'
import ApplicationServices
import CoreGraphics
import Foundation

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success ? value : nil
}

let pid = pid_t(CommandLine.arguments[1])!
let app = AXUIElementCreateApplication(pid)
guard let windows = attribute(app, "AXWindows") as? [AXUIElement], let window = windows.first else {
    print("missing-window")
    exit(0)
}
if attribute(window, "AXFullScreen") as? Bool == true {
    print("fullscreen")
    exit(0)
}
if attribute(window, "AXMinimized") as? Bool == true {
    print("minimized")
    exit(0)
}
guard let screenWindows = CGWindowListCopyWindowInfo(
    [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
) as? [[String: Any]] else {
    print("window-list-unavailable")
    exit(0)
}
let visible = screenWindows.contains {
    ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid
        && ($0[kCGWindowLayer as String] as? NSNumber)?.intValue == 0
}
if !visible {
    print("hidden")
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
    click "进入全屏"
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
