/* global window, document, PointerEvent */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Real production resources and browser gestures; the API is an explicitly simulated fixture.
const require = createRequire(import.meta.url);
const imported = await import(pathToFileURL(process.env.CCB_PLAYWRIGHT_MODULE || require.resolve('playwright-core')).href);
const { chromium } = imported.chromium ? imported : imported.default;
const browser = await chromium.launch({ executablePath: process.env.CCB_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
const output = new URL('../../.impeccable/review/mobile-touch/', import.meta.url);
await mkdir(output, { recursive: true });
const checks = [], errors = [];
const base = process.env.CCB_REVIEW_URL || 'http://127.0.0.1:59221/';

async function enable(page) {
  await page.getByRole('button', { name: '更多会话操作', exact: true }).tap();
  await page.getByRole('button', { name: '触控点按', exact: true }).tap();
  await page.locator('.terminal-touch-grid').waitFor();
}
async function cell(page, row = 2, column = 8) {
  return page.locator('.touch-grid-row').nth(row).evaluate((node, col) => {
    const box = node.getBoundingClientRect(), frame = node.closest('.terminal-frame').getBoundingClientRect();
    return { x: box.x + (col + .5) * box.width / 80, y: Math.max(frame.y + 65, box.y + box.height / 2),
      column: col, row: Number(node.dataset.row), box: { x: box.x, y: box.y, width: box.width, height: box.height } };
  }, column);
}
const count = page => page.evaluate(() => window.ccbFixture.calls.filter(call => call.path.endsWith('/mouse')).length);

try {
  for (const [width, height] of [[320, 568], [390, 844], [667, 375], [844, 390], [1180, 844]]) {
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: true, reducedMotion: 'reduce' });
    try {
      const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
      await page.goto(base + '?scenario=idle'); await page.locator('button.session').nth(1).waitFor();
      await page.evaluate(() => {
        const f = window.ccbFixture; f.slowPoll = true;
        const lines = {}, grid = {}, rowTokens = {};
        for (let row = 0; row < 24; row++) {
          const text = row === 2 ? 'Click this menu item' : row === 0 ? 'Terminal live grid' : '';
          lines[row] = text ? [[0, text, -1, -1, 0]] : [];
          grid[row] = [...text].map((letter, col) => [col, letter, 1]);
          rowTokens[row] = row.toString(16).padStart(16, '0');
        }
        lines[1] = [[0, '中😀e\u0301', '#ffdd88', -1, 1]]; grid[1] = [[0, '中', 2], [2, '😀', 2], [4, 'e\u0301', 1]];
        f.screen = { epoch: 'browser-touch', seq: 1, full: true, cols: 80, rows: 24, changed: Array.from({ length: 24 }, (_, i) => i),
          lines, grid, rowTokens, mouse: { supported: true, encoding: 'sgr', tracking: 'vt200', revision: 1, viewport: 0, buffer: 'alternate' },
          defaultFg: '#edf1f9', defaultBg: '#111722', cursor: { x: 7, y: 2, visible: true } };
      });
      await page.locator('button.session').nth(1).tap(); await page.locator('.terminal-frame').waitFor();
      assert.equal(await page.locator('.terminal-touch-grid').count(), 0);
      // 会话页刚挂载时可访问性树比 DOM 落后一拍，`count()` 立刻查会稳定误报 0。
      // 等入口真正可见（`waitFor` 默认 state: visible）再断言唯一，比加固定延时可证。
      await page.getByRole('button', { name: '开启触控点按', exact: true }).waitFor();
      assert.equal(await page.locator('.screen-touch').count(), 1);
      await enable(page);
      await page.locator('.terminal-frame').evaluate(node => { node.scrollTop = 0; });
      const metrics = await page.locator('.terminal-touch-grid').evaluate(node => {
        const row = node.children[1], cells = [...row.querySelectorAll('.touch-grid-cell')].map(cell => cell.getBoundingClientRect());
        const width = node.getBoundingClientRect().width / 80;
        return { width, cjk: cells[0].width, emoji: cells[1].width, combining: cells[2].width, offset: cells[1].x - cells[0].x,
          scrollable: node.closest('.terminal-frame').scrollWidth > node.closest('.terminal-frame').clientWidth,
          frameWidth: node.closest('.terminal-frame').clientWidth, gridWidth: node.getBoundingClientRect().width };
      });
      assert(Math.abs(metrics.cjk - 2 * metrics.width) < 1 && Math.abs(metrics.offset - 2 * metrics.width) < 1);
      assert(Math.abs(metrics.emoji - 2 * metrics.width) < 1 && Math.abs(metrics.combining - metrics.width) < 1);
      const frame = page.locator('.terminal-frame');
      assert.equal(await frame.evaluate(node => node.classList.contains('terminal-remote-swipe')), false);
      // 双指缩放改由 JS 接管字号，所以 touch-action 里不再有 pinch-zoom（Chromium 只在
      // 含 pinch-zoom 时才序列化成 manipulation）；纵向仍必须留给浏览器本地滚动。
      const touchAction = await frame.evaluate(node => window.getComputedStyle(node).touchAction);
      assert(touchAction === 'pan-x pan-y' || touchAction.includes('pan-y'), `touch-action: ${touchAction}`);
      const wheelBefore = await page.evaluate(() => window.ccbFixture.wheelCalls.length);
      await frame.evaluate(node => {
        const send = (type, y) => {
          const event = new window.Event(type, { bubbles: true, cancelable: true });
          Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [{ clientX: 100, clientY: y }] });
          node.dispatchEvent(event);
        };
        send('touchstart', 300); send('touchmove', 220); send('touchend', 220);
      });
      await page.waitForTimeout(150);
      assert.equal(await page.evaluate(() => window.ccbFixture.wheelCalls.length), wheelBefore, 'Touch mode must scroll locally, not forward a remote wheel');
      // 状态条上的滚轮键切换竖滑归属；关闭后恢复本地滚动。
      await page.getByRole('button', { name: '滑动发送远端滚轮', exact: true }).tap();
      assert(await frame.evaluate(node => node.classList.contains('terminal-remote-swipe')));
      await page.getByRole('button', { name: '滑动改为本地滚动', exact: true }).tap();
      assert.equal(await frame.evaluate(node => node.classList.contains('terminal-remote-swipe')), false);
      if (metrics.gridWidth + 24 > metrics.frameWidth) {
        assert(metrics.scrollable, 'An overflowing exact grid retains horizontal browsing');
        assert(await page.locator('.terminal-frame').evaluate(node => { node.scrollLeft = 32; const moved = node.scrollLeft > 0; node.scrollLeft = 0; return moved; }));
      }
      const spot = await cell(page);
      assert(spot.y >= 0 && spot.y < height - 65, JSON.stringify({ width, height, spot }));
      await page.touchscreen.tap(spot.x, spot.y);
      await page.waitForFunction(() => window.ccbFixture.calls.some(call => call.path.endsWith('/mouse')));
      const request = await page.evaluate(() => window.ccbFixture.calls.find(call => call.path.endsWith('/mouse')).body);
      assert.equal(request.target.column, 8); assert.equal(request.target.row, 2);
      assert.equal(request.target.rowToken, '0000000000000002');
      assert.equal(await page.locator('.compose-input').evaluate(node => node === document.activeElement), false);
      await page.getByText('已发送到终端', { exact: true }).waitFor();
      const first = await count(page);
      await page.evaluate(({ x, y }) => {
        const row = document.querySelector('.touch-grid-row[data-row="2"]');
        row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 7, button: 0, clientX: x, clientY: y }));
        row.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 7, button: 0, clientX: x + 30, clientY: y }));
        row.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 7, button: 0, clientX: x + 30, clientY: y }));
      }, spot);
      assert.equal(await count(page), first, 'Horizontal drag cannot click');
      // Hold a mouse receipt: queued Enter must stay behind its ACK.
      await page.evaluate(() => { window.ccbFixture.mouseHold = true; });
      await page.touchscreen.tap(spot.x, spot.y);
      await page.getByText('正在发送点按…', { exact: true }).waitFor();
      const keys = await page.evaluate(() => window.ccbFixture.calls.filter(call => call.path.endsWith('/key')).length);
      await page.locator('.terminal-frame').focus(); await page.keyboard.press('Enter');
      assert.equal(await page.evaluate(() => window.ccbFixture.calls.filter(call => call.path.endsWith('/key')).length), keys);
      await page.evaluate(() => { window.ccbFixture.mouseHold = false; window.ccbFixture.mouseResolvers.shift()(); });
      await page.waitForFunction(n => window.ccbFixture.calls.filter(call => call.path.endsWith('/key')).length > n, keys);
      // 外接键盘：方向键移动网格焦点，回车点按；不能把焦点送回输入框。
      const keyboardBefore = await count(page);
      await page.locator('.touch-grid-row[data-row="0"] .touch-grid-cell').first().focus();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      await page.waitForFunction(n => window.ccbFixture.calls.filter(call => call.path.endsWith('/mouse')).length > n, keyboardBefore);
      const keyboardTarget = await page.evaluate(() => {
        const calls = window.ccbFixture.calls.filter(call => call.path.endsWith('/mouse'));
        return calls[calls.length - 1].body.target;
      });
      assert.equal(keyboardTarget.row, 1); assert.equal(keyboardTarget.column, 0);
      assert.equal(await page.locator('.compose-input').evaluate(node => node === document.activeElement), false);
      if (width === 390 || width === 1180) await page.screenshot({ path: fileURLToPath(new URL(width === 390 ? 'phone.png' : 'tablet.png', output)) });
      // The keyboard hint can appear on focus; the live panel's outer space must remain constant.
      const panelHeight = await page.locator('.live-panel').evaluate(node => node.clientHeight);
      assert.equal(await page.locator('.touch-status').evaluate(node => window.getComputedStyle(node).position), 'absolute');
      await page.getByRole('button', { name: '关闭触控点按', exact: true }).tap();
      assert.equal(await page.locator('.terminal-touch-grid').count(), 0);
      assert.equal(await page.locator('.live-panel').evaluate(node => node.clientHeight), panelHeight);
      assert(await page.locator('.terminal-frame').evaluate(node => node.classList.contains('terminal-remote-swipe')));
      // 同上：关闭触控后这一拍也会重绘，等入口回到可见再断言。
      await page.getByRole('button', { name: '开启触控点按', exact: true }).waitFor();
      assert.equal(await page.locator('.screen-touch').count(), 1);
      await page.getByRole('button', { name: '开启触控点按', exact: true }).tap();
      await page.locator('.terminal-touch-grid').waitFor();
      await page.getByRole('button', { name: '关闭触控点按', exact: true }).tap();
      assert.equal(await page.locator('.terminal-touch-grid').count(), 0);
      assert.equal(await page.locator('[aria-label="横向位置"],.reader-horizontal').count(), 0);
      checks.push({ width, height, exactCellGeometry: true, realTouchClick: true, dragCancelled: true, pendingAndAck: true, enterOrdered: true, closedWithoutReservedRow: true });
    } finally { await context.close(); }
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, checks }, null, 2));
} finally {
  await writeFile(new URL('report.json', output), JSON.stringify({ checks, errors }, null, 2));
  await browser.close();
}
