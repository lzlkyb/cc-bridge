/**
 * 从终端输出流里剥掉 `CSI 3 J`（Erase Saved Lines）。
 *
 * WHY：Claude Code 是 inline 渲染，每次整屏重绘都发 `ESC[3J`。xterm 6 对它的实现只有五行
 * （`eraseInDisplay` 的 `case 3`）：
 *
 *     const e = lines.length - rows;
 *     e > 0 && (lines.trimStart(e), ybase -= e, ydisp -= e, onScroll.fire(0))
 *
 * 也就是说它**只砍 scrollback**——不动可视区、不动光标、不动渲染状态机，只把
 * `ybase` / `ydisp` 同步下调。所以这一发不是「清屏」，而是「把你往上翻的历史删掉」：
 * 滚上去全是空的，选中的长文本被截短，复制只拿到后半截（实测 91 行 → 10 行）。
 *
 * 拦在这里是安全的：既然它不改画面，剥掉它对渲染零影响，唯一后果是历史留着。
 * 想真清历史走工具栏「清屏」（`term.clear()` 直接操作 buffer，不经过这条管道）。
 *
 * 跨 chunk：`ESC[3J` 只有 4 字节，可能被 PTY 切在任意位置。尾部若是不完整前缀
 * （`ESC` / `ESC[` / `ESC[0` / `ESC[03`）就扣到下一批再判，最多扣 8 字节。
 *
 * 匹配口径：`ESC[0*3J`。CSI 的参数语法允许前导 0（`ESC[03J` 与 `ESC[3J` 等价），
 * 而 `ESC[13J` 这种必须放行——所以不能退化成 `includes("ESC[3J")` 或裸 `3J` 匹配。
 *
 * 为什么手写扫描而不是正则：`\u001b` 写在正则字面量里会触发 `no-control-regex`，
 * 用 `new RegExp` 拼字符串又比这十行更难读。
 */

/** `CSI 3 J` ——「擦掉已保存的行」。Claude Code 每次整屏重绘都带这一段。 */
export const ERASE_SAVED = "\u001b[3J";

const CSI = "\u001b[";

/**
 * 去掉所有 `CSI 0*3 J`，并报告是否出现过。
 *
 * 逐段 `indexOf` 而不是一次性 `replace`：要同时支持前导 0，又必须放过 `ESC[13J`。
 */
function stripEraseSaved(input: string): { text: string; erased: boolean } {
  let out = "";
  let from = 0;
  let search = 0;
  let erased = false;
  for (;;) {
    const at = input.indexOf(CSI, search);
    if (at < 0) break;
    let i = at + CSI.length;
    while (input[i] === "0") i++;
    if (input[i] === "3" && input[i + 1] === "J") {
      out += input.slice(from, at);
      from = i + 2;
      search = from;
      erased = true;
    } else {
      // 不是 3J（`ESC[2J` / `ESC[13J` / `ESC[0m` …）：原样保留，从 ESC 后面继续找。
      search = at + 1;
    }
  }
  out += input.slice(from);
  return { text: out, erased };
}

/** 尾部是否只是 `CSI 3 J` 的前缀？返回要扣住的字节数。 */
function partialTailLength(text: string): number {
  const at = text.lastIndexOf("\u001b");
  if (at < 0) return 0;
  const rest = text.slice(at);
  // 前导 0 理论上可以无限多，超过 8 字节就别再扣（正常终端不会这样写）。
  if (rest.length > 8) return 0;
  if (rest === "\u001b") return rest.length;
  if (!rest.startsWith(CSI)) return 0;
  let i = CSI.length;
  while (rest[i] === "0") i++;
  // `ESC[` / `ESC[0*`：还没有参数
  if (i === rest.length) return rest.length;
  // `ESC[0*3`：只差最后那个 J
  if (i === rest.length - 1 && rest[i] === "3") return rest.length;
  return 0;
}

export interface EraseStripResult {
  /** 剥掉 `3J` 之后、可以写进 xterm 的字节。 */
  text: string;
  /** 这一批（含上批遗留的尾部）里是否出现过完整的 `3J`。跨块也判得准。 */
  erased: boolean;
}

export interface EraseStripper {
  /** 喂一段数据，取回可写的字节与「这批有没有擦历史」。 */
  push(chunk: string): EraseStripResult;
  /** 取回还扣在手里的尾部字节（流结束时调用，否则这几个字节永远不会写进 xterm）。 */
  flush(): string;
}

/**
 * 创建一个有状态的剥离器。状态只有「上批遗留的尾部」，最多 8 字节。
 *
 * 为什么要有状态而不是一个纯 `replace`：`ESC[3J` 被切开时（`…ESC[3` + `J…`），
 * 无状态的字符串替换会漏——这也正是 `hasEraseSaved` 用 `includes` 的既有漏检。
 */
export function createEraseStripper(): EraseStripper {
  let carry = "";
  return {
    push(chunk: string): EraseStripResult {
      const s = carry + chunk;
      carry = "";
      const { text: stripped, erased } = stripEraseSaved(s);
      let text = stripped;
      const tail = partialTailLength(text);
      if (tail > 0) {
        carry = text.slice(-tail);
        text = text.slice(0, -tail);
      }
      return { text, erased };
    },
    flush(): string {
      const tail = carry;
      carry = "";
      return tail;
    },
  };
}
