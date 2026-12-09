/* global window, document, history, navigator, location, Response */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Start check-mobile-web.mjs --serve on CCB_REVIEW_URL first; uses production UI with mocked API.
const require = createRequire(import.meta.url);
const playwright = await import(pathToFileURL(process.env.CCB_PLAYWRIGHT_MODULE || require.resolve('playwright')).href);
// `playwright-core` 是 CJS：ESM 的具名导出解析不到它，`chromium` 只挂在 default 上。
const { chromium } = playwright.chromium ? playwright : playwright.default;
const browser = await chromium.launch({ executablePath: process.env.CCB_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
const output = new URL('../../.impeccable/review/mobile-regression-fixes/', import.meta.url);
await mkdir(output, { recursive: true });
const checks = [], errors = [];
try {
  for (const width of [390, 1180]) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true, reducedMotion: 'reduce' });
    const page = await context.newPage(); page.on('pageerror', err => errors.push(err.message));
    await page.goto((process.env.CCB_REVIEW_URL || 'http://127.0.0.1:59119/') + '?scenario=idle');
    await page.locator('button.session').nth(1).waitFor();
    await page.evaluate(() => {
      const original = window.fetch;
      window.copied = '';
      window.historyRequests = [];
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copied = text; } } });
      window.ccbFixture.screen.cursor = { x: 1, y: 0, visible: true };
      window.fetch = async (url, init) => {
        const u = new URL(url, location.href);
        if (!u.pathname.endsWith('/history')) return original(url, init);
        window.historyRequests.push(u.pathname + u.search);
        const n = Number(u.searchParams.get('n')) || (u.searchParams.has('before') ? Number(u.searchParams.get('before')) - 1 : 100);
        return new Response(JSON.stringify({ snaps: [{ n, cols: 80, rows: 30,
          lines: Object.fromEntries(Array.from({ length: 30 }, (_, row) => [row, [[0, '历史屏' + n + ' 行' + row, -1, -1, 0]]])),
          defaultFg: '#fff', defaultBg: '#111722' }], more: n > 1 }), { status: 200 });
      };
    });
    await page.locator('button.session').nth(1).click();
    const frame = page.locator('.terminal-frame'), wide = page.locator('.reader-current .term-wide');
    await wide.waitFor(); await wide.click(); await page.keyboard.type('x'); await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.ccbFixture.calls.some(c => c.path.endsWith('/input') && c.body.text === 'x') && window.ccbFixture.calls.some(c => c.path.endsWith('/key') && c.body.key === 'enter'));
    await page.keyboard.press('Control+m'); await page.keyboard.press('Tab');
    assert.equal(await wide.evaluate(node => node.contains(document.activeElement)), false);
    checks.push({ width, wideKeyboardAndTab: true });
    for (const material of ['classic', 'glass']) for (const mode of ['light', 'dark']) {
      await page.evaluate(({ material, mode }) => { document.documentElement.dataset.mobileMaterial = material; document.documentElement.dataset.mobileMode = mode; }, { material, mode });
      await page.getByRole('button', { name: '读取更早画面', exact: true }).click();
      // The latest button is disabled while the older request is in flight; pressing Enter then
      // would be dropped and the stack would still show the previous snapshot.
      await page.waitForFunction(() => !document.querySelector('[aria-label="查看最新历史画面"]').disabled);
      await page.getByRole('button', { name: '查看最新历史画面', exact: true }).focus();
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => !document.querySelector('[aria-label="查看最新历史画面"]').disabled);
      await page.locator('[data-snap="100"]').waitFor();
      assert.equal(await page.evaluate(() => history.state.depth), 2);
      await page.getByRole('button', { name: '复制当前画面', exact: true }).click();
      assert((await page.evaluate(() => window.copied)).includes('历史屏100'), JSON.stringify(await page.evaluate(() => {
        const frame = document.querySelector('.terminal-frame'), snap = document.querySelector('.reader-snapshot');
        return { requests: window.historyRequests, copied: window.copied, route: history.state, top: frame.scrollTop, bounds: frame.getBoundingClientRect().toJSON(), snap: snap.getBoundingClientRect().toJSON(), hidden: snap.hidden, live: document.querySelector('.reader-latest').hidden };
      })));
      await page.screenshot({ path: fileURLToPath(new URL(width + '-' + material + '-' + mode + '.png', output)) });
      await page.goBack(); assert(await page.locator('.conversation').count());
      await page.waitForFunction(() => document.querySelector('.reader-latest').hidden);
      await page.goForward(); await page.locator('.reader-navigation').waitFor();
      await page.getByRole('button', { name: '返回实时画面', exact: true }).click();
      await page.waitForFunction(() => history.state.depth === 1 && document.querySelector('.reader-latest').hidden);
      checks.push({ width, material, mode, historyCopyAndBackForward: true });
    }
    await page.getByRole('button', { name: '读取更早画面', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('[aria-label="查看最新历史画面"]').disabled);
    await page.getByRole('button', { name: '查看最新历史画面', exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => !document.querySelector('[aria-label="查看最新历史画面"]').disabled);
    for (let i = 0; i < 20; i++) {
      await page.getByRole('button', { name: '读取更早画面', exact: true }).click();
      await page.waitForFunction(n => !!document.querySelector('[data-snap="' + n + '"]'), 99 - i);
    }
    assert.equal(await page.locator('.reader-snapshot').count(), 20);
    assert.equal(await page.locator('[data-snap="100"]').count(), 0);
    await page.getByRole('button', { name: '查看最新历史画面', exact: true }).focus();
    await page.keyboard.press('Enter');
    await page.locator('[data-snap="100"]').waitFor();
    assert.equal(await page.locator('.reader-snapshot').count(), 1);
    assert.equal(await page.evaluate(() => history.state.depth), 2);
    // The reader clears `__restoring` on the next animation frame; scrolling before that
    // is ignored by the production guard, leaving the "回到实时" button visible forever.
    await page.waitForFunction(() => document.querySelector('.terminal-frame').__restoring === false);
    await frame.evaluate(node => { node.scrollTop = 0; node.scrollTop = node.scrollHeight; });
    await page.waitForFunction(() => document.querySelector('.reader-latest').hidden);
    assert.equal(await page.evaluate(() => history.state.depth), 1);
    checks.push({ width, boundedHistoryLatestAndScrollExit: true });
    await context.close();
  }
  assert.deepEqual(errors, []); console.log(JSON.stringify({ passed: true, checks }, null, 2));
} finally {
  await writeFile(new URL('report.json', output), JSON.stringify({ checks, errors }, null, 2));
  await browser.close();
}
