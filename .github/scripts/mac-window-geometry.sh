#!/usr/bin/env bash
# 在真实 macOS 上验证窗口几何自愈（`window_guard`）的行为契约。
#
# 为什么能在 CI 里做：`smoke-macos` 已经证明 GitHub 的 mac runner 有自动登录的
# Aqua 会话，且 AX 能穿进 WKWebView 点到自绘标题栏的按钮（见 mac-ax-click.sh 注释）。
# 所以「点最大化 → 窗口被系统摆歪 → 切走再切回」这条链路可以用 AX 复现，断言
# 窗口 frame 的数值变化，不需要人眼看。
#
# 验的是 2026-12-03 「方案 A」的四条契约：
#   R1 点「最大化」→ 尺寸变大（真铺满，不是只改图标）
#   R2 人为摆偏 + 两次同尺寸 Resized → **位置不动**（Resize 路径不许摆位）
#   R3 切到 Finder 再切回来 → 位置摆回工作区原点（Focus 路径负责摆位）
#      这条就是用户报的「点最大化 → 切应用回来 → 右上角三个按钮点不到」
#   R4 尺寸撑到超大 → 被收回工作区，且右下角压回屏内
#
# 验不了的（必须在真机手动做，别把 CI 绿当全绿）：
#   · Dock 显隐 / 台前调度 / 多显示器切换导致的 visibleFrame 变化
#   · 真实鼠标拖边框的手感（这里只能靠 AX set size 模拟）
#   · 菜单栏托盘图标的观感
#
# 坐标系：AX 的 position/size 是**屏幕坐标、逻辑像素、原点在主屏左上、y 向下**，
# 而 NSScreen.visibleFrame 是左下原点。本脚本只用 AX 读数做相对比较（不读
# NSScreen），所以不涉及两套坐标系换算 —— 铺满态的原点由「点最大化」实测得到。
#
# 用法：mac-window-geometry.sh <unix_pid>
set +e

PID="$1"
if [ -z "$PID" ]; then
  echo "usage: mac-window-geometry.sh <unix_pid>"
  exit 2
fi

FAILS=0
SKIPS=0

pass() { echo "PASS[$1] $2"; }
warn() { echo "WARN[$1] $2"; }
skip() { echo "SKIP[$1] $2"; SKIPS=$((SKIPS + 1)); }
fail() { echo "FAIL[$1] $2"; FAILS=$((FAILS + 1)); }

# 读窗口几何：成功输出 "x y w h"（AX 口径，逻辑像素），失败输出 "ERR: ..."。
#
# 为何用 try 把错误变成**返回值**而不是放 stderr：上一轮 `2>/dev/null` 让「读不到」
# 只剩一句无信息量的 FAIL，白跑一轮。现在错误文本会进 `is_geom` 判失败的分支并
# 被打印出来，能区分「没有窗口」与「取 position 失败」。
geom() {
  osascript 2>&1 <<APPLESCRIPT
tell application "System Events"
  try
    tell (first process whose unix id is $PID)
      set ws to windows
      if (count of ws) = 0 then return "ERR: no windows"
      set w to item 1 of ws
      set p to position of w
      set s to size of w
      return ((item 1 of p) as integer) & " " & ((item 2 of p) as integer) & " " & ((item 1 of s) as integer) & " " & ((item 2 of s) as integer)
    end tell
  on error errm number errn
    return "ERR: " & errm & " (" & errn & ")"
  end try
end tell
APPLESCRIPT
}

# 校验几何串格式：`x y w h`，前两个允许负号（副屏在主屏左侧时原点为负）。
# 不校验的话，格式异常会让下面的整数比较退化成 "integer expression expected"，
# 断言照样"跑完"，结论却毫无意义。
is_geom() {
  printf '%s' "$1" | grep -Eq '^-?[0-9]+ -?[0-9]+ [0-9]+ [0-9]+$'
}

# 设置位置 / 尺寸，成功输出 "OK"，失败输出 "ERR: ..."。
#
# 为什么要把结果打出来：无边框窗口的 AXPosition / AXSize 可能**不可写**，那种
# 情况下 R2 / R4 测不到东西。静默失败会让脚本把「没移动」当成「Resize 没摆位」
# 而误判 PASS —— 这是最坏的一种假绿。
set_pos() {
  osascript 2>&1 <<APPLESCRIPT
tell application "System Events"
  try
    tell (first process whose unix id is $PID) to set position of window 1 to {$1, $2}
    return "OK"
  on error errm number errn
    return "ERR: " & errm & " (" & errn & ")"
  end try
end tell
APPLESCRIPT
}

set_size() {
  osascript 2>&1 <<APPLESCRIPT
tell application "System Events"
  try
    tell (first process whose unix id is $PID) to set size of window 1 to {$1, $2}
    return "OK"
  on error errm number errn
    return "ERR: " & errm & " (" & errn & ")"
  end try
end tell
APPLESCRIPT
}

activate_app() {
  osascript >/dev/null 2>&1 -e "tell application \"System Events\" to set frontmost of (first process whose unix id is $PID) to true"
}

echo "== 0 前置：激活应用并等主窗口的 AX 树就绪 =="
activate_app
# 重试而不是睡固定时长：跳过引导弹窗会销毁一大片 AX 节点，webview 的 AX 树要
# 重建，`window 1` 在这段时间里可能暂时不可读（上一轮就是在这里直接判死的）。
INIT=""
for i in $(seq 1 12); do
  INIT=$(geom)
  if is_geom "$INIT"; then
    echo "[$i] 读到几何：$INIT"
    break
  fi
  echo "[$i] 暂时读不到：$(printf '%s' "$INIT" | tr '\n' ' ')"
  sleep 1.5
done
if ! is_geom "$INIT"; then
  echo "FAIL[P0] 读不到 window 1 的几何 —— AX 不可用或主窗口没显示，后面的断言都不必看"
  echo "::group::诊断 · 读不到几何时的可访问元素"
  bash "$(dirname "$0")/mac-ax-buttons.sh" "$PID" "诊断 · 读不到几何时的可访问元素"
  echo "::endgroup::"
  exit 1
fi
read -r ix iy iw ih <<<"$INIT"
echo "初始几何: x=$ix y=$iy w=$iw h=$ih"

echo
echo "== 1 点「最大化」，取工作区口径的铺满原点 =="
# 复用已有脚本：它用 entire contents 扫，能点到 webview 深层的按钮。
CLICK_LOG=$(bash "$(dirname "$0")/mac-ax-click.sh" "$PID" "最大化" 2>&1)
echo "$CLICK_LOG"
if ! printf '%s' "$CLICK_LOG" | grep -q "OK clicked"; then
  echo "FAIL[M1] 点不到「最大化」按钮（可访问名称可能变了，检查 TitleBarControls.tsx 的 aria-label）"
  exit 1
fi
sleep 2.5
M=$(geom)
if ! is_geom "$M"; then
  echo "FAIL[M2] 最大化后读不到几何"
  exit 1
fi
read -r mx my mw mh <<<"$M"
echo "最大化后: x=$mx y=$my w=$mw h=$mh"

if [ "$mw" -gt "$iw" ] || [ "$mh" -gt "$ih" ]; then
  pass M1 "最大化真的改了尺寸：${iw}x${ih} → ${mw}x${mh}"
else
  # 不判失败：若上次持久化的尺寸本身就接近工作区，点最大化可能看不出差别。
  warn M1 "尺寸没变大（${iw}x${ih} → ${mw}x${mh}），可能初始就已接近铺满"
fi
# 铺满态的原点应当贴着工作区左上：x 很小、y 约等于菜单栏高度（20~40）。
# 这里只做提示，不作为断言 —— 菜单栏/Dock 的具体高度随 runner 的系统版本变。
echo "（参考）铺满原点 x=$mx y=$my —— 后续 R2/R3 都以它为基准"

echo
echo "== 2 人为摆偏 60px，只发 Resize（不许摆位）=="
SETP=$(set_pos $((mx - 60)) "$my")
echo "set position → $SETP"
sleep 0.8
P2=$(geom)
if ! is_geom "$P2"; then
  echo "FAIL[R2a] 摆偏后读不到几何"
  exit 1
fi
read -r p2x p2y p2w p2h <<<"$P2"
echo "摆偏后（Resize 前）: x=$p2x y=$p2y"

# 是否真的构造出了「铺满但偏移」的状态。R3 依赖它 —— 没摆偏时窗口本来就在
# 原点，那时 R3 会「通过」但什么都没验到，必须 SKIP 而不是 PASS。
MOVED=0
if [ "$p2x" -eq "$mx" ] && [ "$p2y" -eq "$my" ]; then
  # AX 没能移动窗口（无边框窗口的 AXPosition 可能不可写），这一轮验不了。
  # 明确 SKIP 而不是 PASS —— 否则就是「什么都没测到却给绿灯」。
  skip R2 "AX 无法移动窗口（position 仍为 $p2x,$p2y），Resize 不摆位这一条只能在真机用鼠标验"
else
  # 制造两次同尺寸的 Resized：guard 的稳定判定要求连续两次观察一致才动手，
  # 只发一次的话「没动」可能只是因为还没稳定，测不到 allow_snap=false。
  echo "set size（同尺寸再设一次，制造第二次 Resized）→ $(set_size "$p2w" "$p2h")"
  sleep 0.8
  echo "set size（确认）→ $(set_size "$p2w" "$p2h")"
  sleep 1.5
  R2=$(geom)
  if ! is_geom "$R2"; then
    echo "FAIL[R2b] Resize 后读不到几何"
    exit 1
  fi
  read -r r2x r2y r2w r2h <<<"$R2"
  echo "Resize 后: x=$r2x y=$r2y w=$r2w h=$r2h"
  if [ "$r2x" -eq "$p2x" ] && [ "$r2y" -eq "$p2y" ]; then
    MOVED=1
    pass R2 "Resize 路径没有摆位（仍是 x=$r2x y=$r2y）—— 方案 A 的核心行为"
  else
    fail R2 "Resize 路径动了位置：期望 $p2x,$p2y，实际 $r2x,$r2y（allow_snap 没有生效）"
  fi
fi

echo
echo "== 3 切到 Finder 再切回来：Focus 路径必须摆回原点 =="
if [ "$MOVED" != "1" ]; then
  skip R3 "上一段没构造出「铺满但偏移」（窗口没被移动），Focus 摆位这一条无法验证"
else
  osascript >/dev/null 2>&1 -e 'tell application "Finder" to activate'
  sleep 2
  activate_app
  sleep 3
  R3=$(geom)
  if ! is_geom "$R3"; then
    echo "FAIL[R3a] 切回焦点后读不到几何"
    exit 1
  fi
  read -r r3x r3y r3w r3h <<<"$R3"
  echo "切回后: x=$r3x y=$r3y w=$r3w h=$r3h"
  if [ "$r3x" -eq "$mx" ] && [ "$r3y" -eq "$my" ]; then
    pass R3 "Focus 路径把窗口摆回工作区原点（$mx,$my）—— 用户报的「按钮点不到」已修"
  elif [ "$r3x" -eq "$p2x" ] && [ "$r3y" -eq "$p2y" ]; then
    fail R3 "切回焦点后位置仍是摆偏值（$p2x,$p2y），说明 Focus 没触发或 guard 没执行（窗口可能没真的失去/获得焦点）"
  else
    fail R3 "切回焦点后位置是 $r3x,$r3y，既不是工作区原点 $mx,$my 也不是摆偏值 $p2x,$p2y"
  fi
fi

echo
echo "== 4 把尺寸撑到超大：Resize 路径必须收回工作区 =="
BIG_W=$((mw + 240))
BIG_H=$((mh + 240))
echo "set size（撑大）→ $(set_size "$BIG_W" "$BIG_H")"
sleep 0.8
echo "set size（确认）→ $(set_size "$BIG_W" "$BIG_H")"
sleep 2.5
R4=$(geom)
if ! is_geom "$R4"; then
  echo "FAIL[R4a] 撑大后读不到几何"
  exit 1
fi
read -r r4x r4y r4w r4h <<<"$R4"
echo "撑大后: x=$r4x y=$r4y w=$r4w h=$r4h（期望不超过 ${mw}x${mh}）"

if [ "$r4w" -eq "$BIG_W" ] && [ "$r4h" -eq "$BIG_H" ]; then
  skip R4 "AX 无法放大窗口（size 仍为 ${r4w}x${r4h}），尺寸收回这一条只能在真机验"
else
  if [ "$r4w" -le "$mw" ] && [ "$r4h" -le "$mh" ]; then
    pass R4 "超尺寸被收回：${r4w}x${r4h} ≤ ${mw}x${mh}"
  else
    fail R4 "尺寸未收回：${r4w}x${r4h} > ${mw}x${mh}"
  fi
  # 右下角必须落在工作区右下角之内 —— 这是「按钮被推出屏幕」的直接原因。
  if [ $((r4x + r4w)) -le $((mx + mw)) ] && [ $((r4y + r4h)) -le $((my + mh)) ]; then
    pass R4b "右下角在铺满区之内（${r4x}+${r4w} ≤ $((mx + mw))，${r4y}+${r4h} ≤ $((my + mh))）"
  else
    fail R4b "右下角越界"
  fi
fi

echo
echo "== 收尾：还原窗口，避免影响后续步骤 =="
bash "$(dirname "$0")/mac-ax-click.sh" "$PID" "还原" 2>&1 | tail -1
sleep 1
FINAL=$(geom)
echo "最终几何: ${FINAL:-<读不到>}"

echo
if [ "$FAILS" -eq 0 ] && [ "$SKIPS" -eq 0 ]; then
  echo "✅ 窗口几何自愈：4 条契约全部验证通过"
  exit 0
fi
if [ "$FAILS" -eq 0 ]; then
  echo "⚠️ 无失败，但有 $SKIPS 条被跳过 —— 别把这次结果当成全绿"
  exit 0
fi
echo "❌ 有 $FAILS 条断言不成立（跳过 $SKIPS 条）"
exit 1
