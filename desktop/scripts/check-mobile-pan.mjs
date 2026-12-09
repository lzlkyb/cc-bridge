/* global window, document, getComputedStyle */
// 手机端终端「整屏一起横滑」与「双指缩放字号」的专项验收。
//
// jsdom 量不到 scrollWidth / 滚动位移，所以这两个行为只能在真浏览器里验：
// 1. 两块宽行块之间夹着一行正文时，横滑必须让所有行滑走**完全相同**的像素
//    （改前每块各滑各的，正文原地不动 —— 就是用户报的「分开滑动」）。
// 2. 画面原地重画后横向位置不能被清回最左（2 秒一轮的刷新会清空子节点）。
// 3. 双指从 120px 拉到 240px ⇒ 阅读字号翻倍，且只在抬手时落盘一次。
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const playwright = await import(pathToFileURL(process.env.CCB_PLAYWRIGHT_MODULE || require.resolve('playwright')).href);
const { chromium } = playwright.chromium ? playwright : playwright.default;
const browser = await chromium.launch({ executablePath: process.env.CCB_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
const checks = [], errors = [];
const output = new URL('../../.impeccable/review/mobile-pan/', import.meta.url);
await mkdir(output, { recursive: true });

// 四行：宽 / 正文 / 宽 / 正文 ⇒ 两个独立的宽行块，中间夹着正文档次。
const screen = (seq, tail) => ({ seq, full: true, cols: 120, rows: 4, changed: [0, 1, 2, 3],
  lines: {
    0: [[0, '| ' + 'col-value-'.repeat(14) + '|', -1, -1, 0]],
    1: [[0, '中间这行是正文', -1, -1, 0]],
    2: [[0, '┌' + '─'.repeat(96) + '┐', -1, -1, 0]],
    3: [[0, '收尾的一行普通文字' + (tail || ''), -1, -1, 0]]
  },
  defaultFg: '#edf1f9', defaultBg: '#111722', cursor: { x: 0, y: 3, visible: true } });

try {
  for (const [width, height] of [[390, 844], [667, 375]]) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: true });
    try {
      const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
      await page.goto((process.env.CCB_REVIEW_URL || 'http://127.0.0.1:59119/') + '?scenario=idle');
      await page.locator('button.session').nth(1).waitFor();
      await page.evaluate(fixture => { window.ccbFixture.screen = fixture; }, screen(12));
      await page.locator('button.session').nth(1).click();
      await page.waitForFunction(() => document.querySelectorAll('.reader-current .term-wide').length === 2);

      // 1) 跨块同步：所有行滑走的像素必须一致，宽行块自己不能再滚。
      const pan = await page.evaluate(() => {
        const frame = document.querySelector('.terminal-frame');
        const lines = [...document.querySelectorAll('.reader-current .term-line')];
        const before = lines.map(node => node.getBoundingClientRect().left);
        frame.scrollLeft = 120;
        const after = lines.map(node => node.getBoundingClientRect().left);
        return { scrolled: frame.scrollWidth > frame.clientWidth + 1 && frame.scrollLeft > 0,
          moved: before.map((x, i) => Math.round(x - after[i])),
          blocks: document.querySelectorAll('.reader-current .term-wide').length,
          // `overflow:hidden` 也允许程序化 scrollLeft（规范如此），只有 auto/scroll 才让手指滑得动。
          // 所以这条必须单独断言，否则退回 hidden 时上面那几条照样绿。
          overflowX: getComputedStyle(frame).overflowX,
          inner: [...document.querySelectorAll('.reader-current .term-wide')].every(node => node.scrollLeft === 0) };
      });
      assert.equal(pan.blocks, 2, '夹具应产生两个宽行块');
      assert.equal(['auto', 'scroll'].includes(pan.overflowX), true, 'frame 必须真的可横向滑动，实际 overflow-x: ' + pan.overflowX);
      assert.equal(pan.scrolled, true, '横向滚动必须在 frame 上');
      assert.equal(pan.inner, true, '宽行块不能再有自己的横向滚动');
      assert.equal(new Set(pan.moved).size, 1, '两块宽行和正文的位移必须完全相同：' + JSON.stringify(pan.moved));
      assert.equal(pan.moved[0], 120, '位移应等于 scrollLeft（内容向左移动）：' + pan.moved[0]);

      // 2) 原地重画后位置不丢：换一帧内容触发 repaintTerminal，容器必须是同一个节点。
      await page.evaluate(() => { window.__panFrame = document.querySelector('.terminal-frame'); });
      await page.evaluate(fixture => { window.ccbFixture.screen = fixture; }, screen(13, '（新）'));
      await page.waitForFunction(() => document.querySelector('.reader-current')?.textContent.includes('（新）'), null, { timeout: 15000 });
      const kept = await page.evaluate(() => {
        const frame = document.querySelector('.terminal-frame');
        return { same: window.__panFrame === frame, left: frame.scrollLeft,
          scrolled: frame.scrollWidth > frame.clientWidth + 1 };
      });
      assert.equal(kept.same, true, '画面刷新应当是原地重画，不该换掉滚动容器');
      assert.equal(kept.scrolled, true);
      assert(kept.left > 100, '重画后横向位置必须保留，实际 ' + kept.left);

      // 3) 双指缩放：字号变大、手势中不落盘、抬手落盘一次。
      const zoom = await page.evaluate(() => {
        const frame = document.querySelector('.terminal-frame'), rect = frame.getBoundingClientRect();
        const make = (id, x) => new window.Touch({ identifier: id, target: frame, clientX: x, clientY: rect.top + rect.height / 2 });
        const fire = (type, touches) => frame.dispatchEvent(new window.TouchEvent(type, { bubbles: true, cancelable: true,
          touches, targetTouches: touches, changedTouches: touches }));
        const read = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--mobile-terminal-font'));
        const fontBefore = read();
        fire('touchstart', [make(1, rect.left + 120), make(2, rect.left + 240)]);
        fire('touchmove', [make(1, rect.left + 60), make(2, rect.left + 300)]);
        const fontAfter = read(), pending = window.localStorage.getItem('ccBridge.mobileFontSize');
        fire('touchend', []);
        return { fontBefore, fontAfter, pending, saved: window.localStorage.getItem('ccBridge.mobileFontSize'),
          touchAction: getComputedStyle(frame).touchAction };
      });
      // 只读观察态是 `pan-x`（纵向留给远端滚轮），可写态是 `pan-x pan-y`；
      // 两种都不能带 pinch-zoom，否则浏览器会先接管成整页缩放，双指到不了 JS。
      assert(!/pinch/.test(zoom.touchAction), '双指必须交给 JS 而不是浏览器整页缩放：' + zoom.touchAction);
      assert(/^pan-x/.test(zoom.touchAction), '横向滚动仍要留给浏览器原生 pan：' + zoom.touchAction);
      assert(zoom.fontAfter > zoom.fontBefore, '双指放大必须增大阅读字号：' + JSON.stringify(zoom));
      assert.equal(zoom.pending, null, '手势进行中不得落盘');
      assert.equal(Number(zoom.saved), zoom.fontAfter, '抬手后只落盘一次：' + JSON.stringify(zoom));

      checks.push({ width, moved: pan.moved, font: [zoom.fontBefore, zoom.fontAfter], leftAfterRepaint: kept.left });
      await page.screenshot({ path: fileURLToPath(new URL('pan-' + width + '.png', output)) });
    } finally { await context.close(); }
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, checks }, null, 2));
} finally {
  await writeFile(new URL('report.json', output), JSON.stringify({ checks, errors }, null, 2));
  await browser.close();
}
