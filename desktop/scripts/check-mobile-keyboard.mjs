/* global window, document, Event, EventTarget, getComputedStyle, MutationObserver */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Production UI + fixture API; models delayed viewport values, not a native IME.
const require = createRequire(import.meta.url);
const playwright = await import(pathToFileURL(process.env.CCB_PLAYWRIGHT_MODULE || require.resolve('playwright')).href);
// `playwright-core` 是 CJS：ESM 的具名导出解析不到它，`chromium` 只挂在 default 上。
const { chromium } = playwright.chromium ? playwright : playwright.default;
const browser = await chromium.launch({ executablePath: process.env.CCB_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
const checks = [], errors = [];
const output = new URL('../../.impeccable/review/mobile-keypad-collapse/', import.meta.url);
await mkdir(output, { recursive: true });

async function expectKeypadClosed(page, before, label) {
  await page.waitForFunction(() => document.querySelector('.keypad').hidden);
  const after = await page.evaluate(() => window.keypadLayout());
  const atClose = await page.evaluate(() => window.keypadClosedLayouts.at(-1));
  // Observe the hidden mutation itself, before another poll or resize can repair stale spacing.
  for (const layout of [atClose, after]) {
    assert(layout && Math.abs(layout.height - layout.reserved) <= 1, JSON.stringify({ label, before, layout }));
    assert(Math.abs(layout.padding - layout.reserved) <= 1, JSON.stringify({ label, layout }));
  }
  assert(Math.abs(after.height - before.height) <= 1, JSON.stringify({ label, before, after }));
  if (before.terminal !== null) assert(Math.abs(after.terminal - before.terminal) <= 1, JSON.stringify({ label, before, after }));
  assert.equal(await page.locator('.compose-input').inputValue(), before.draft);
  assert.equal(await page.locator('.compose-input').evaluate(node => node === document.activeElement), false);
  return after;
}

async function checkKeypad(width, height, reducedMotion) {
  const context = await browser.newContext({ viewport: { width, height }, hasTouch: true, reducedMotion });
  try {
    const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
    await page.goto((process.env.CCB_REVIEW_URL || 'http://127.0.0.1:59119/') + '?scenario=idle');
    await page.locator('button.session').nth(1).waitFor();
    await page.evaluate(() => {
      // Stop metadata refresh from masking a missing close-time measurement.
      const original = window.fetch;
      window.fetch = (url, init) => String(url).split('?')[0] === '/api/state' ? new Promise(() => {}) : original(url, init);
      window.ccbFixture.screen = { seq: 9, full: true, cols: 400, rows: 2, changed: [0, 1],
        lines: { 0: [[0, '| field | ' + 'wide-value-'.repeat(32) + ' |', -1, -1, 0]], 1: [[0, '    const response = "' + 'value'.repeat(50) + '";', -1, -1, 0]] },
        defaultFg: '#edf1f9', defaultBg: '#111722', cursor: { x: 2, y: 0, visible: true } };
    });
    await page.locator('button.session').nth(1).click();
    const wide = page.locator('.reader-current .term-wide').first(); await wide.waitFor();
    assert.equal(await page.locator('.reader-horizontal,[aria-label="横向位置"]').count(), 0);
    // 默认不折行：横向滚动收在 frame 上，整屏共用一个位置（宽行块自己不再滚）。
    assert.equal(await page.evaluate(() => document.body.classList.contains('mobile-wrap')), false, 'Long-line wrapping must default to off');
    const pan = await page.evaluate(() => {
      const frame = document.querySelector('.terminal-frame');
      const lines = [...document.querySelectorAll('.reader-current .term-line')];
      const before = lines.map(node => node.getBoundingClientRect().left);
      frame.scrollLeft = 80;
      const after = lines.map(node => node.getBoundingClientRect().left);
      return { scrolled: frame.scrollWidth > frame.clientWidth + 1 && frame.scrollLeft > 0,
        moved: before.map((x, i) => Math.round(x - after[i])),
        // `overflow:hidden` 也能程序化滚动，只有 auto/scroll 才是「手指滑得动」。
        overflowX: getComputedStyle(frame).overflowX,
        inner: [...document.querySelectorAll('.reader-current .term-wide')].every(node => node.scrollLeft === 0) };
    });
    assert.equal(['auto', 'scroll'].includes(pan.overflowX), true, 'frame 必须真的可横向滑动，实际 overflow-x: ' + pan.overflowX);
    assert.equal(pan.scrolled, true, 'Horizontal scrolling must live on the frame');
    assert.equal(pan.inner, true, '宽行块自己不该再滚动');
    assert.equal(new Set(pan.moved).size, 1, '同一屏内所有行必须滑走相同像素：' + JSON.stringify(pan.moved));
    // 打开折行后宽内容落进屏幕宽度。
    await page.evaluate(() => document.body.classList.add('mobile-wrap'));
    assert(await wide.evaluate(node => node.scrollWidth <= node.clientWidth + 1), 'Wrapped wide content must fit the frame width');
    await page.locator('.compose-input').fill('保留这份草稿');
    await page.locator('.compose-input').focus();
    await page.evaluate(() => {
      const composer = document.getElementById('compose'), keypad = composer.querySelector('.keypad');
      window.keypadLayout = () => ({ height: composer.offsetHeight,
        reserved: Number.parseFloat(document.documentElement.style.getPropertyValue('--compose-h')),
        padding: Number.parseFloat(getComputedStyle(document.querySelector('.screen')).paddingBottom),
        terminal: document.querySelector('.terminal-frame')?.clientHeight ?? null, draft: composer.querySelector('.compose-input').value });
      window.keypadClosedLayouts = [];
      new MutationObserver(() => { if (keypad.hidden && !composer.hidden) window.keypadClosedLayouts.push(window.keypadLayout()); })
        .observe(keypad, { attributes: true, attributeFilter: ['hidden'] });
    });
    const before = await page.evaluate(() => window.keypadLayout());
    await page.getByRole('button', { name: '按键板', exact: true }).click();
    await page.locator('[data-key="up"]').click(); await page.locator('[data-key="enter"]').click();
    await page.waitForFunction(() => window.ccbFixture.calls.filter(call => call.path.endsWith('/key')).length >= 2);
    if (width === 390 && reducedMotion === 'no-preference') await page.screenshot({ path: fileURLToPath(new URL('phone-expanded.png', output)) });
    await page.getByRole('button', { name: '收起按键板', exact: true }).click();
    const closed = await expectKeypadClosed(page, before, 'normal-close');
    if (width === 390 && reducedMotion === 'no-preference') await page.screenshot({ path: fileURLToPath(new URL('phone-closed.png', output)) });

    // Switch three times in one task to exercise overlapping enter/leave animations.
    await page.evaluate(() => {
      const toggle = document.querySelector('.keytoggle'), close = document.querySelector('.keypad-close');
      toggle.click(); close.click(); toggle.click();
    });
    await page.waitForTimeout(260);
    assert.equal(await page.locator('.keypad').evaluate(node => node.hidden), false, 'An old close must not hide the reopened keypad');
    await page.getByRole('button', { name: '收起按键板', exact: true }).click();
    await expectKeypadClosed(page, before, 'rapid-reopen-close');

    if (reducedMotion === 'no-preference') {
      // No animationend event: the production timeout must perform the same layout cleanup.
      const interruption = await page.addStyleTag({ content: '.keypad[data-motion-state="leaving"]{animation:none!important}' });
      await page.getByRole('button', { name: '按键板', exact: true }).click();
      await page.getByRole('button', { name: '收起按键板', exact: true }).click();
      await expectKeypadClosed(page, before, 'interrupted-animation');
      await interruption.evaluate(node => node.remove());
    }

    await page.getByRole('button', { name: '读取更早画面', exact: true }).click();
    await page.locator('.reader-snapshot').waitFor();
    assert.equal(await page.locator('.reader-horizontal,[aria-label="横向位置"]').count(), 0);
    await page.getByRole('button', { name: '返回实时画面', exact: true }).click();
    // Switch to the pending session through the current list or the tablet sidebar.
    if (width < 1024) await page.getByRole('button', { name: '返回会话列表', exact: true }).click();
    await page.locator('button.session').first().click();
    await page.getByRole('button', { name: '查看待审批操作', exact: true }).click();
    // The approval pane swaps the composer after its state read; measuring before that settles compares two layouts.
    await page.waitForFunction(() => {
      const composer = document.getElementById('compose');
      return composer && composer.classList.contains('approval-compose') && composer.querySelector('.compose-inner').hidden;
    });
    const approvalBefore = await page.evaluate(() => window.keypadLayout());
    await page.getByRole('button', { name: '按键板', exact: true }).click();
    await page.locator('[data-key="up"]').click();
    await page.getByRole('button', { name: '收起按键板', exact: true }).click();
    await expectKeypadClosed(page, approvalBefore, 'approval-close');
    assert.equal(await page.locator('.compose-inner').evaluate(node => node.hidden), true);
    checks.push({ width, height, reducedMotion, keypadClosed: closed, approvalClosed: true, rapidReopen: true, nativeHorizontalScroll: true, sliderRemovedFromLiveAndHistory: true });
  } finally { await context.close(); }
}

try {
  for (const width of [390, 1180]) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true });
    await context.addInitScript(() => {
      const viewport = Object.assign(new EventTarget(), { offsetTop: 0, scale: 1 });
      window.viewportHeight = 844; window.viewportReads = 0;
      Object.defineProperty(viewport, 'height', { get: () => { window.viewportReads++; return window.viewportHeight; } });
      Object.defineProperty(window, 'visualViewport', { value: viewport });
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto((process.env.CCB_REVIEW_URL || 'http://127.0.0.1:59119/') + '?scenario=idle');
    await page.locator('button.session').nth(1).click();
    await page.locator('.compose').waitFor({ state: 'visible' });
    for (const material of ['classic', 'glass']) for (const mode of ['light', 'dark']) {
      await page.evaluate(({ material, mode }) => { document.documentElement.dataset.mobileMaterial = material; document.documentElement.dataset.mobileMode = mode; }, { material, mode });
      await page.locator('.compose-input').focus();
      const original = await page.locator('.compose').boundingBox();
      await page.evaluate(() => { window.viewportHeight = 500; window.visualViewport.dispatchEvent(new Event('resize')); });
      await page.waitForFunction(() => document.documentElement.style.getPropertyValue('--compose-bottom') === '344px');
      const raised = await page.locator('.compose').boundingBox();
      assert(Math.abs(raised.y + raised.height - 500) < 2, JSON.stringify({ width, material, mode, original, raised }));
      // Half the cases keep focus, as Android's keyboard-dismiss button does.
      if (mode === 'light') await page.locator('.compose-input').evaluate(input => input.blur());
      else await page.evaluate(() => window.visualViewport.dispatchEvent(new Event('resize')));
      await page.waitForTimeout(450);
      await page.evaluate(() => { window.viewportHeight = 844; });
      await page.waitForFunction(() => document.documentElement.style.getPropertyValue('--compose-bottom') === '0px');
      const restored = await page.locator('.compose').boundingBox();
      assert(Math.abs(restored.y + restored.height - 844) < 2, JSON.stringify({ width, material, mode, original, restored }));
      assert.equal(await page.locator('.app').evaluate(node => node.getBoundingClientRect().height), 844);
      if (mode === 'dark') assert(await page.locator('.compose-input').evaluate(node => node === document.activeElement));
      checks.push({ width, material, mode, keyboardRestored: true });
      await page.waitForTimeout(800);
      const reads = await page.evaluate(() => window.viewportReads);
      await page.waitForTimeout(250);
      assert.equal(await page.evaluate(() => window.viewportReads), reads, 'Idle page must stop viewport sampling');
    }
    await context.close();
  }
  for (const [width, height] of [[320, 568], [390, 844], [667, 375], [844, 390], [1180, 844]]) {
    for (const reducedMotion of ['no-preference', 'reduce']) await checkKeypad(width, height, reducedMotion);
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, checks }, null, 2));
} finally {
  await writeFile(new URL('report.json', output), JSON.stringify({ checks, errors }, null, 2));
  await browser.close();
}
