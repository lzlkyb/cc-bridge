/**
 * 守住 `.github/scripts/mac-window-fullscreen.sh` 里「窗口隐藏了吗」的判据。
 *
 * 起因（2026-12-11 CI run 48798083471）：全屏后点「关闭窗口」，脚本断言 `hidden`
 * 却一直读到 `missing-window`，整条 mac 窗口验证红掉。查下来**产品行为是对的**：
 * 同一时刻的截图显示桌面干净、Dock 正常、菜单栏仍是 cc-bridge —— 全屏 Space 已退出、
 * 进程活着、窗口确实收起来了。错在探针：第一版假设「AX 会保留隐藏的 NSWindow」，
 * 而实测 `orderOut` 之后 AX 直接把它从 `AXWindows` 摘掉。
 *
 * 这个模块把「给定若干观测，该判什么状态」抽成纯函数，好在本地逐条构造失败场景，
 * 不必等 8 分钟 mac 机时才看见判据错了。真实取数的部分（Swift 探针）不在这里。
 */

/**
 * 一份观测快照。
 * @typedef {object} Observation
 * @property {boolean} processAlive  进程是否真的活着（不是僵尸）
 * @property {boolean} axListed      AX 的 `AXWindows` 里是否还列着窗口
 * @property {boolean} axFullScreen  AX 说窗口是全屏吗（仅在 axListed 时有意义）
 * @property {boolean} axMinimized   AX 说窗口最小化了吗（仅在 axListed 时有意义）
 * @property {boolean} onScreen      WindowServer 的屏上清单里有它吗（layer 0）
 */

/**
 * 判定当前状态。返回 `fullscreen` / `minimized` / `windowed` / `hidden` /
 * `process-gone` / `missing-window` 之一。
 *
 * 判据顺序是有讲究的，别随手调：
 *
 * 1. **进程会先死**：屏上没有窗口时，「应用崩了」和「窗口藏起来了」长得一模一样。
 *    先判这个，崩溃才不会被读成「隐藏成功」—— 那是假绿，比红更糟。
 * 2. **全屏/最小化只有 AX 报得出来**，所以必须在判断「屏幕上看不看得到」之前读，
 *    而且只在 AX 还列着窗口时才有值。
 * 3. **屏上可见 ⇒ 一定不是 hidden**。此时 AX 却列不出窗口，说明 AX 权限掉了或
 *    进程换了个 identity，是真异常（`missing-window`），不是「隐藏成功」。
 * 4. **屏上不可见 + 进程活着 ⇒ hidden**。这就是本次 CI 的场景：`orderOut` 过的
 *    窗口不在任何 Space 上，AX 也摘掉了它，但进程好好活着。
 *
 * @param {Observation} observation
 * @returns {string}
 */
export function verdict(observation) {
  const { processAlive, axListed, axFullScreen, axMinimized, onScreen } = observation;

  if (axListed) {
    if (axFullScreen) return "fullscreen";
    if (axMinimized) return "minimized";
  }

  if (onScreen) {
    // 屏上明明有窗口，AX 却列不出来：真异常，不能当成 hidden。
    return axListed ? "windowed" : "missing-window";
  }

  // 屏上没有窗口。区分「藏起来了」和「进程没了」——后者绝不能被当成成功。
  return processAlive ? "hidden" : "process-gone";
}

/**
 * 从 Swift 探针的一行输出里取出状态词。
 *
 * 探针输出形如 `hidden` / `windowed 1024 677` / `process-gone`。取第一个词，
 * 这样带尺寸的 `windowed` 也能被 `wait_state windowed` 匹配上（原脚本就靠
 * `"$observed" == "$1 "*` 前缀匹配做这件事，这里保持一致语义）。
 *
 * @param {string} line
 * @returns {string}
 */
export function stateWord(line) {
  return String(line ?? "").trim().split(/\s+/)[0] ?? "";
}

/**
 * `wait_state` 的匹配规则：目标词与观测词相同，或观测以「目标词 + 空格」开头。
 *
 * 单独抽出来是因为「`hidden` 匹配到 `hidden-xxx`」这种松匹配会让错误状态混过去
 * （前缀匹配造成假绿，2026-12 在 Rust 日志白名单上踩过同类坑）。
 *
 * @param {string} target
 * @param {string} observed
 * @returns {boolean}
 */
export function matchesState(target, observed) {
  if (!target) return false;
  if (observed === target) return true;
  return observed.startsWith(`${target} `);
}
