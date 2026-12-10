/* global window, document, getComputedStyle */
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

// Run check-mobile-web.mjs --serve first; all UI resources are production files.
const require = createRequire(import.meta.url);
const runtime = process.env.CCB_PLAYWRIGHT_MODULE || require.resolve('playwright');
const playwright = await import(pathToFileURL(runtime).href);
// `playwright-core` 是 CJS：ESM 的具名导出解析不到它，`chromium` 只挂在 default 上。
const { chromium } = playwright.chromium ? playwright : playwright.default;
// 与其它专项同一口径：由 `check-mobile-all.mjs` 通过 `CCB_REVIEW_URL` 指过来。
const base = process.env.CCB_REVIEW_URL || 'http://127.0.0.1:59117/';
const browser = await chromium.launch({ executablePath: process.env.CCB_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
const output = new URL('../../.impeccable/review/mobile-swipe/', import.meta.url);
await mkdir(output, { recursive: true });
const checks = [], errors = [];
try {
  for (const width of [390, 1180]) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true, reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(new URL('?scenario=idle', base).href);
    await page.locator('button.session').nth(1).click();
    const frame = page.locator('.terminal-frame');
    await frame.waitFor();
    const cdp = await context.newCDPSession(page);
    async function swipe(down) {
      const box = await frame.boundingBox(), x = Math.round(box.x + box.width / 2);
      const y = Math.round(box.y + Math.min(box.height - 150, 180));
      const point = position => [{ x, y: position, id: 1 }];
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(y) });
      for (const delta of [15, 30, 60, 90]) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(y + (down ? delta : -delta)) });
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(150);
    }
    for (const material of ['classic', 'glass']) for (const mode of ['light', 'dark']) {
      await page.evaluate(({ material, mode }) => {
        document.documentElement.dataset.mobileMaterial = material;
        document.documentElement.dataset.mobileMode = mode;
      }, { material, mode });
      assert.equal(await frame.evaluate(node => node.classList.contains('terminal-remote-swipe')), true);
      assert.equal(await frame.evaluate(node => getComputedStyle(node).touchAction), 'pan-x');
      assert.equal(await page.locator('.reader-mode').textContent(), '远端滚轮');
      await swipe(true);
      assert.equal(await page.evaluate(() => window.ccbFixture.wheelCalls.at(-1).body.direction), -1);
      await swipe(false);
      assert.equal(await page.evaluate(() => window.ccbFixture.wheelCalls.at(-1).body.direction), 1);
      assert.equal(await page.evaluate(() => window.ccbFixture.calls.filter(call => call.path.includes('/history')).length), 0);
      assert(await page.locator('.reader-latest').isHidden());
      checks.push({ width, material, mode, remoteSwipe: true });
    }
    await page.getByRole('button', { name: '读取更早画面', exact: true }).click();
    await page.locator('.reader-snapshot').waitFor();
    assert.equal(await frame.evaluate(node => node.classList.contains('terminal-remote-swipe')), false);
    assert.equal(['pan-x pan-y', 'manipulation'].includes(await frame.evaluate(node => getComputedStyle(node).touchAction)), true);
    assert.equal(await page.locator('.reader-mode').textContent(), '本机浏览');
    const before = await page.evaluate(() => window.ccbFixture.wheelCalls.length);
    await swipe(false);
    assert.equal(await page.evaluate(() => window.ccbFixture.wheelCalls.length), before);
    await page.screenshot({ path: fileURLToPath(new URL('history-' + width + '.png', output)) });
    await page.getByRole('button', { name: '返回实时画面', exact: true }).click();
    assert(await page.locator('.reader-snapshot').isHidden());
    await swipe(false);
    assert.equal(await page.evaluate(() => window.ccbFixture.wheelCalls.at(-1).body.direction), 1);
    await page.getByRole('button', { name: '全屏阅读', exact: true }).click();
    assert.equal(await frame.evaluate(node => node.classList.contains('terminal-remote-swipe')), true);
    assert.equal(['pan-x pan-y', 'manipulation'].includes(await frame.evaluate(node => getComputedStyle(node).touchAction)), true);
    const readingBefore = await page.evaluate(() => window.ccbFixture.wheelCalls.length);
    await swipe(false);
    assert.equal(await page.evaluate(() => window.ccbFixture.wheelCalls.length), readingBefore);
    checks.push({ width, historyLocal: true, explicitReadingLocal: true });
    await context.close();
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, checks }, null, 2));
} finally {
  await writeFile(new URL('report.json', output), JSON.stringify({ checks, errors }, null, 2));
  await browser.close();
}
