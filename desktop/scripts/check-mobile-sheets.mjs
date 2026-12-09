/* global document, getComputedStyle, innerWidth, innerHeight */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

// Run check-mobile-web.mjs --serve first. This only drives production resources and its isolated API fixture.
const require = createRequire(import.meta.url);
const runtime = process.env.CCB_PLAYWRIGHT_MODULE || require.resolve('playwright');
const playwright = await import(pathToFileURL(runtime).href);
// `playwright-core` 是 CJS：ESM 的具名导出解析不到它，`chromium` 只挂在 default 上。
const { chromium } = playwright.chromium ? playwright : playwright.default;
const browser = await chromium.launch({ executablePath: process.env.CCB_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
const base = process.env.CCB_REVIEW_URL || 'http://127.0.0.1:59117/';
const output = new URL('../../.impeccable/review/mobile-sheets-production/', import.meta.url);
await mkdir(output, { recursive: true });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, reducedMotion: 'reduce' });
const errors = [], checks = [], requests = [];
page.on('pageerror', error => errors.push(error.message));
page.on('request', request => { if (!request.url().startsWith(base) && !request.url().startsWith('data:')) requests.push(request.url()); });
const click = name => page.getByRole('button', { name, exact: true }).click();
const closed = () => page.locator('.p1-dialog').waitFor({ state: 'detached' });
async function menu() { await click('更多会话操作'); await page.locator('.p1-menu').waitFor(); }
async function open() {
  await page.goto(base + '?scenario=idle');
  await page.locator('button.session').nth(1).click();
  await page.locator('.terminal-frame').waitFor();
}
async function geometry(side, selector = '.p1-dialog') {
  // --app-height / --sheet-half-height are written on rAF; measure only after they match the viewport.
  await page.waitForFunction(() => Math.abs(parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--app-height')) - innerHeight) <= 1);
  const bounds = await page.locator(selector).evaluate(panel => {
    const r = panel.getBoundingClientRect(), body = panel.querySelector('.p1-body,.p2-body');
    return { x: r.x, y: r.y, width: r.width, height: r.height, bottom: r.bottom, right: r.right, w: innerWidth, h: innerHeight,
      halfHeight: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--sheet-half-height")),
      bodyScroll: getComputedStyle(body).overflowY, background: getComputedStyle(panel).backgroundColor };
  });
  assert(bounds.y >= 0 && bounds.x >= 0 && bounds.bottom <= bounds.h + 1 && bounds.right <= bounds.w + 1, JSON.stringify(bounds));
  assert(bounds.bodyScroll === 'auto');
  if (side) { assert(Math.abs(bounds.width - 420) < 1); assert(bounds.right <= bounds.w - 11); }
  else { assert(Math.abs(bounds.bottom - bounds.h) < 1); assert(Math.abs(bounds.height - bounds.halfHeight) < 1, JSON.stringify(bounds)); }
}
try {
  await open();
  for (const material of ['classic', 'glass']) for (const mode of ['light', 'dark']) {
    await page.evaluate(({ material, mode }) => {
      document.documentElement.dataset.mobileMaterial = material; document.documentElement.dataset.mobileMode = mode;
    }, { material, mode });
    for (const [width, height] of [[320, 568], [390, 844], [667, 375], [844, 390], [820, 900], [1180, 820]]) {
      await page.setViewportSize({ width, height }); await menu();
      const side = width >= 768 && height > 500;
      await geometry(side);
      // 会话工具面板只有两个组（当前会话 / 会话管理）。组标题类名随行语言统一成 .ss-gtitle，
      // 并且限定在 .p1-menu 里数：其它面板也有 .ss-gtitle。
      assert.equal(await page.locator('.p1-menu .ss-gtitle').count(), 2);
      if (width === 390 || width === 820) await page.screenshot({ path: fileURLToPath(new URL('menu-' + material + '-' + mode + '-' + width + '.png', output)) });
      await click('查看文件'); await page.locator('.p1-file-list button').last().waitFor(); await geometry(side);
      const header = await page.locator('.p1-header').boundingBox();
      await page.locator('.p1-body').evaluate(node => { node.scrollTop = node.scrollHeight; });
      assert.equal((await page.locator('.p1-header').boundingBox()).y, header.y);
      await click('关闭工具面板'); await closed();
      await menu(); await click('重命名会话'); await page.getByRole('textbox', { name: '会话名称', exact: true }).waitFor();
      await geometry(side); await page.keyboard.press('Escape'); await closed();
      checks.push({ material, mode, width, height, side, fixedHeader: true });
    }
  }
  await page.setViewportSize({ width: 390, height: 844 }); await menu();
  await page.mouse.click(5, 100); await closed(); assert(await page.locator('.terminal-frame').isVisible());
  await menu();
  const cdp = await page.context().newCDPSession(page);
  async function dragHeader(delta) {
    const header = await page.locator('.p1-header').boundingBox(), x = Math.round(header.x + 45), y = Math.round(header.y + 20);
    const points = y => [{ x, y, id: 1 }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(y) });
    for (let step = 1; step <= 6; step++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(y + delta * step / 6) });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  await dragHeader(12); assert(await page.locator('.p1-dialog').isVisible());
  await dragHeader(125); await closed(); assert(await page.locator('.terminal-frame').isVisible());
  await menu();
  const half = await page.locator('.p1-dialog').evaluate(node => node.getBoundingClientRect().height);
  await page.locator('.p1-grab').click();
  await page.waitForFunction(() => document.querySelector('.p1-dialog').classList.contains('sheet-expanded'));
  const expanded = await page.locator('.p1-dialog').evaluate(node => node.getBoundingClientRect().height);
  assert(expanded > half + 100, JSON.stringify({ half, expanded }));
  assert.equal(await page.locator('.p1-grab').getAttribute('aria-expanded'), 'true');
  await page.locator('.p1-grab').click();
  await page.waitForFunction(() => !document.querySelector('.p1-dialog').classList.contains('sheet-expanded'));
  await dragHeader(-180); assert(await page.locator('.p1-dialog').evaluate(node => node.classList.contains('sheet-expanded')));
  await dragHeader(140);
  assert(await page.locator('.p1-dialog').isVisible(), 'drag from expanded keeps the sheet open');
  assert.equal(await page.locator('.p1-dialog').evaluate(node => node.classList.contains('sheet-expanded')), false);
  await dragHeader(140); await closed();
  await menu(); await click('任务提醒'); await page.locator('.p2-dialog').waitFor();
  await geometry(false, '.p2-dialog');
  await page.locator('.p2-dialog .p1-grab').click(); await page.waitForFunction(() => document.querySelector('.p2-dialog').classList.contains('sheet-expanded'));
  await click('关闭提醒'); await closed();
  checks.push({ halfHeight: true, grabExpand: true, dragUpExpand: true, reminderSheet: true });
  await page.goBack(); await page.locator('.session-list').waitFor();
  await click('新建终端会话'); await page.getByRole('searchbox', { name: '搜索已保存连接' }).fill('missing');
  await page.getByText('没有匹配的连接', { exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 420 }); await geometry(false);
  // A focused native search box consumes Escape to clear its query before the dialog can receive it.
  await page.getByRole('button', { name: '关闭工具面板', exact: true }).focus();
  await page.keyboard.press('Escape'); await closed();
  checks.push({ backdrop: true, touchDrag: true, shortDragPreserved: true, backToList: true, keyboardViewport: true });
  await page.setViewportSize({ width: 390, height: 844 }); await open(); await menu();
  await page.emulateMedia({ reducedMotion: 'no-preference' }); await click('关闭工具面板'); await closed(); await menu();
  const animation = await page.locator('.p1-dialog').evaluate(node => getComputedStyle(node).animationName);
  assert.equal(animation, 'p1-sheet-in'); await click('关闭工具面板'); await closed();
  await page.emulateMedia({ reducedMotion: 'reduce', forcedColors: 'active' }); await menu();
  assert.equal(await page.locator('.p1-dialog').evaluate(node => getComputedStyle(node).animationName), 'none');
  assert.equal(await page.locator('.p1-dialog').evaluate(node => getComputedStyle(node).borderTopWidth), '1px');
  checks.push({ entranceMotion: true, reducedMotion: true, forcedColors: true });
  assert.deepEqual(errors, []); assert.deepEqual(requests, []);
  console.log(JSON.stringify({ passed: true, layoutCases: 24, checks, errors, requests }, null, 2));
} finally {
  await writeFile(new URL('report.json', output), JSON.stringify({ checks, errors, requests }, null, 2));
  await browser.close();
}
