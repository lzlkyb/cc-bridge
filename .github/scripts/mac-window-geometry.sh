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
#   R2 人为摆偏 + 多次 Resized 后静置 → **位置不动**（Resize 路径不许摆位）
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

# 自检：heredoc 正文里出现反引号 = bash 会把它当命令替换**真去执行**。
# 2026-12-03 白跑两轮 CI 就是栽在这（详见 geom 的注释）。这里在跑之前先拦下来，
# 免得又花 20 分钟才发现是自己脚本的语法坑。
#
# 开头的匹配写成 [<][<] 而不是直接写两个小于号：直接写的话，awk 源码里这一行
# 自己就会被匹配到，状态位从第 1 行起就是 1，于是文件里所有 bash 注释都被当成
# heredoc 正文，满屏假报（变异验证时第一次就踩了）。
BAD=$(awk '
  /[<][<]APPLESCRIPT/ { h = 1; next }
  /^APPLESCRIPT$/ { h = 0; next }
  h && /`/ { printf "第 %d 行：%s\n", NR, $0; bad = 1 }
  END { exit bad ? 1 : 0 }
' "$0")
if [ -n "$BAD" ]; then
  echo "❌ heredoc 正文里出现了反引号，bash 会把它当命令替换执行："
  echo "$BAD"
  exit 9
fi

pass() { echo "PASS[$1] $2"; }
warn() { echo "WARN[$1] $2"; }
skip() { echo "SKIP[$1] $2"; SKIPS=$((SKIPS + 1)); }
fail() { echo "FAIL[$1] $2"; FAILS=$((FAILS + 1)); }

# 读窗口几何：成功输出 "x y w h"（AX 口径，逻辑像素），失败输出 "ERR: ..."。
#
# 为何用 try 把错误变成返回值：`2>/dev/null` 会让「读不到」只剩一句无信息量的
# FAIL。现在错误文本会进 `is_geom` 判失败的分支并被打印出来。
#
# 🔴 heredoc 正文里**禁止出现反引号**。定界符不带引号 ⇒ bash 会对正文做 `$` 和
# 反引号展开。2026-12-03 实测：正文注释里写了一句 `as text` / `&` / `-128, ...`，
# bash 真的去执行了这三个「命令」——mac 上 `as` 是汇编器，于是 stderr 冒出
# `clang: error: no such file or directory: 'text'`，那串报错又被吞进返回值，
# 后面每条断言都在拿 "clang:" 当数字比大小，白跑两轮 CI。
# 想写变量名就用普通引号或中文引号，绝不用反引号。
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
      -- 必须逐个转 text 再拼：AppleScript 的取串运算符在「数字 + 字符串」时返回
      -- 列表，osascript 会打印 "-128,  , -52,  , 1280,  , 840" 这种 7 元素列表。
      set px to (item 1 of p) as integer
      set py to (item 2 of p) as integer
      set sw to (item 1 of s) as integer
      set sh to (item 2 of s) as integer
      return (px as text) & " " & (py as text) & " " & (sw as text) & " " & (sh as text)
    end tell
  on error errm number errn
    return "ERR: " & errm & " (" & (errn as text) & ")"
  end try
end tell
APPLESCRIPT
}

# 校验几何串格式：**单行** `x y w h`，前两个允许负号（副屏在主屏左侧时原点为负）。
#
# 🔴 必须显式拒绝多行：`grep` 是逐行匹配的，返回值里一旦混进 stderr（比如 osascript
# 的报错），只要其中有一行长得像几何就会判通过 —— 2026-12-03 实测正是这样把
# "clang: error: no such file or directory: 'text'" 当成了几何读进去，后面每条
# 断言都在拿 "clang:" 和整数比大小。不校验格式的话，整数比较会退化成
# "integer expression expected" 而「跑完」，结论毫无意义。
is_geom() {
  case "$1" in
    *$'\n'*) return 1 ;;
  esac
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
    return "ERR: " & errm & " (" & (errn as text) & ")"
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
    return "ERR: " & errm & " (" & (errn as text) & ")"
  end try
end tell
APPLESCRIPT
}

activate_app() {
  osascript >/dev/null 2>&1 -e "tell application \"System Events\" to set frontmost of (first process whose unix id is $PID) to true"
}

# 把尺寸设成同一个值 N 次，制造「静置后仍是同一尺寸」的 Resized 序列。
#
# 为什么要 N 次而不是 1 次：window_guard 现在是 400ms 静置判定——连续事件会不断
# 重置计时器，必须等一整个静默窗口没有新事件才动手（为的是不打断全屏/拖拽动画）。
# AX 写一次尺寸产生几个 Resized 事件并不确定（macOS 可能按 frame 发一次、按
# content 再发一次），写 4 次并在每次之间 sleep 0.6s，能保证至少有一段 400ms 的
# 静默窗口让 guard 有机会复核。只写一次时事件间隔不稳定，R4 会变成「永远测不到」
# 而不是「测到没修」。
resize_repeat() {
  local w="$1" h="$2" n="${3:-4}" i
  for i in $(seq 1 "$n"); do
    echo "set size[$i/$n] → $(set_size "$w" "$h")"
    sleep 0.6
  done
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
echo "== 1 取工作区口径的铺满原点（起点可能已铺满）=="
# 🔴 不能无条件点「最大化」：按钮名由「尺寸是否铺满工作区」决定（无边框窗口的
# isMaximized 不可信，见 TitleBarControls.tsx）。首次启动若被夹到恰好铺满，
# 按钮就叫「还原」，点它会**缩小**，脚本便拿不到工作区口径。
# 2026-12-04 main 上那条红就是这么来的：首次启动夹取上线后按钮变「还原」，
# 脚本固定找「最大化」→ NOTFOUND → FAIL[M1]，但产品界面本身完全正常。
# 这里先看 AX 树里的按钮名；已铺满就直接用当前几何，不点任何按钮。
BTNS=$(bash "$(dirname "$0")/mac-ax-buttons.sh" "$PID" "诊断 · 取铺满原点前的按钮名" 2>&1)
echo "$BTNS"
ALREADY_MAX=0
if printf '%s' "$BTNS" | grep -Fq "AXButton | 还原"; then
  ALREADY_MAX=1
fi

if [ "$ALREADY_MAX" = "1" ]; then
  echo "起点已铺满（按钮为「还原」），直接以当前几何作为工作区口径，不点任何按钮"
else
  # 复用已有脚本：它用 entire contents 扫，能点到 webview 深层的按钮。
  CLICK_LOG=$(bash "$(dirname "$0")/mac-ax-click.sh" "$PID" "最大化" 2>&1)
  echo "$CLICK_LOG"
  if ! printf '%s' "$CLICK_LOG" | grep -q "OK clicked"; then
    echo "FAIL[M1] 既不是「还原」起点，也点不到「最大化」（检查 TitleBarControls.tsx 的 aria-label）"
    exit 1
  fi
  sleep 2.5
fi

M=$(geom)
if ! is_geom "$M"; then
  echo "FAIL[M2] 取铺满几何时读不到"
  exit 1
fi
read -r mx my mw mh <<<"$M"
echo "铺满几何: x=$mx y=$my w=$mw h=$mh"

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
  # 制造多次同尺寸的 Resized（见 resize_repeat 的注释）。
  resize_repeat "$p2w" "$p2h" 4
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
echo "== 4a 能力探针：AX 到底能不能改窗口尺寸 =="
# 先改成一个**合法**尺寸，guard 绝不会碰它，所以读回来必须精确等于写入值。这一步
# 是为了给 R4 去假绿：
#   「撑大后尺寸 ≤ 工作区」有两种完全不同的原因 —— ① guard 收回了；② AX 压根没
#   写进去、尺寸还留在最大化那一档。不先证明写尺寸有效，② 会被读成 ①。
#
# 🔴 探针值必须落在 tauri.conf 的 minWidth/minHeight（560x600）之内，且小于工作区。
# 第一版写成 (mw-300, mh-300) = 724x377，高度被最小高度夹成 600，探针「读回不等」
# 于是把 R4 判成 SKIP —— 明明是尺子的问题，却被记成「AX 写不了尺寸」。
# 这里只改宽度、不动高度，彻底避开上下限。
PROBE_W=$((mw - 200))
PROBE_H="$mh"
resize_repeat "$PROBE_W" "$PROBE_H" 2
sleep 1.2
P4=$(geom)
if ! is_geom "$P4"; then
  echo "FAIL[P4] 探针后读不到几何"
  exit 1
fi
read -r p4x p4y p4w p4h <<<"$P4"
echo "探针后: w=$p4w h=$p4h（期望 $PROBE_W $PROBE_H）"
SIZE_WRITABLE=0
if [ "$p4w" -eq "$PROBE_W" ] && [ "$p4h" -eq "$PROBE_H" ]; then
  SIZE_WRITABLE=1
  echo "→ AX 可写尺寸，后面的 R4 结论可信"
else
  skip R4 "AX 写尺寸无效（写入 ${PROBE_W}x${PROBE_H}，读回 ${p4w}x${p4h}）—— 「撑大后没变大」只能是写入失败，不能当成 guard 收回。若读回值偏小，先查 tauri.conf 的 minWidth/minHeight（560x600）是否夹住了探针值"
fi

if [ "$SIZE_WRITABLE" = "1" ]; then
  echo
  echo "== 4b 撑到超工作区，只发 Resize：必须收回 =="
  BIG_W=$((mw + 240))
  BIG_H=$((mh + 240))
  echo "目标尺寸 ${BIG_W}x${BIG_H}（超工作区 ${mw}x${mh} 各 240）"
  resize_repeat "$BIG_W" "$BIG_H" 4
  sleep 2.5
  R4=$(geom)
  if ! is_geom "$R4"; then
    echo "FAIL[R4b1] 撑大后读不到几何"
    exit 1
  fi
  read -r r4x r4y r4w r4h <<<"$R4"
  echo "撑大后（仅 Resize）: x=$r4x y=$r4y w=$r4w h=$r4h"

  if [ "$r4w" -le "$mw" ] && [ "$r4h" -le "$mh" ]; then
    pass R4b "Resize 路径收回了超尺寸：${r4w}x${r4h} ≤ ${mw}x${mh}"
    FINAL4=("$r4x" "$r4y" "$r4w" "$r4h")
  else
    # 这一条红说明 Resize 路径没有把超尺寸收回：要么静置判定没等到静默窗口，
    # 要么 clamp_rect 没把尺寸夹回工作区。下面的 4c 切一次焦点做对照——
    # Focus 能收回而 Resize 不能，问题就在 Resize 的触发/计时，不在几何算法。
    fail R4b "Resize 路径没收回超尺寸：${r4w}x${r4h} > ${mw}x${mh}（静置判定 / clamp_rect 可能没生效）"
    echo
    echo "== 4c 同一状态下切一次焦点：Focus 路径必须收回 =="
    osascript >/dev/null 2>&1 -e 'tell application "Finder" to activate'
    sleep 2
    activate_app
    sleep 3
    R4C=$(geom)
    if ! is_geom "$R4C"; then
      echo "FAIL[R4c1] 切焦点后读不到几何"
      exit 1
    fi
    read -r r4x r4y r4w r4h <<<"$R4C"
    echo "切焦点后: x=$r4x y=$r4y w=$r4w h=$r4h"
    if [ "$r4w" -le "$mw" ] && [ "$r4h" -le "$mh" ]; then
      echo "→ 对照结论：Focus 能收回、Resize 不能 —— 问题在稳定判定，不在几何算法"
    else
      fail R4c "Focus 路径也没收回：${r4w}x${r4h} > ${mw}x${mh}"
    fi
    FINAL4=("$r4x" "$r4y" "$r4w" "$r4h")
  fi

  # 右下角必须落在铺满区之内 —— 这是「右上角按钮被推出屏幕」的直接原因。
  if [ $((FINAL4[0] + FINAL4[2])) -le $((mx + mw)) ] && [ $((FINAL4[1] + FINAL4[3])) -le $((my + mh)) ]; then
    pass R4d "右下角在铺满区之内（${FINAL4[0]}+${FINAL4[2]} ≤ $((mx + mw))，${FINAL4[1]}+${FINAL4[3]} ≤ $((my + mh))）"
  else
    fail R4d "右下角越界：${FINAL4[0]}+${FINAL4[2]} vs $((mx + mw))，${FINAL4[1]}+${FINAL4[3]} vs $((my + mh))"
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
  # 🔴 跳过**必须**是非零退出：这套脚本存在的唯一价值就是「跑绿 = 真的验过了」。
  # 一旦允许 SKIP 也返回 0，CI 上那个绿勾就退化成了「脚本没崩」，而「AX 写不了
  # 尺寸」这类「什么都没测到」的结果会被当成通过 —— 那比没有这个 workflow 更糟。
  # 用 3 而不是 1 是为了和「断言不成立」区分开：一个要改代码，一个要改验证手法。
  echo "⚠️ 没有失败断言，但有 $SKIPS 条被跳过 —— 这次**不算验过**（退出码 3）"
  exit 3
fi
echo "❌ 有 $FAILS 条断言不成立（跳过 $SKIPS 条）"
exit 1
