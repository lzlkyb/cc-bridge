/* global document, window, localStorage */
import assert from 'node:assert/strict';

// The caller serves the unmodified production resources with isolated API fixtures.
async function checkTabletLayouts({page,open,session,click,fit,checks,resize}) {
  const sizes=[[768,540],[768,1024],[820,1180],[834,1194],[1024,1366],[1024,768],[1180,820],[1194,834],[1366,1024],[1800,1000]];
  for(const colorScheme of ['light','dark']) {
    await page.emulateMedia({colorScheme});
    for(const [width,height] of sizes) {
      await resize({width,height});await open('long');
      assert.equal(await page.locator('.tablet-sidebar:visible').count(),width>=1024?1:0);
      assert.equal(await page.locator('.session-list').count(),1,'only one list owns search/filter state');
      await fit('tablet-list-'+width+'-'+colorScheme);
      await session();await fit('tablet-terminal-'+width+'-'+colorScheme);
      const bounds=await page.evaluate(()=>{
        const a=document.querySelector('.screen').getBoundingClientRect(),b=document.querySelector('#compose').getBoundingClientRect();
        return {left:Math.abs(a.left-b.left),width:Math.abs(a.width-b.width)};
      });
      assert(bounds.left<=1 && bounds.width<=1,'compose is aligned with the main pane');
      await click('查看待审批操作');await fit('tablet-approval-'+width+'-'+colorScheme);
      await click('查看当前连接');await fit('tablet-connection-'+width+'-'+colorScheme);
      await click('退出此设备');await fit('tablet-exit-'+width+'-'+colorScheme);await click('保留连接');
      await open('pair');await fit('tablet-pair-'+width+'-'+colorScheme);
    }
  }
  checks.push('平板十种短屏/竖屏/横屏/超宽尺寸×深浅色：会话、终端、审批、连接、退出、配对；输入栏与主栏对齐');
}

async function checkTabletState({page,open,click,fit,capture,checks,settle,resize}) {
  await page.emulateMedia({colorScheme:'light'});
  await resize({width:1180,height:820});await open('idle');
  const initial=await page.evaluate(()=>window.ccbFixture.calls.filter(c=>c.path.endsWith('/terminal')).length);
  assert.equal(initial,0,'wide entry must not open a remote terminal automatically');
  await page.locator('button.session').nth(1).tap();
  await page.locator('.terminal-frame .term-line').first().waitFor();await settle();
  await page.locator('.compose-input').fill('第一会话草稿');
  await page.evaluate(()=>{window.ccbTabletInput=document.querySelector('.compose-input');window.ccbTabletFrame=document.querySelector('.terminal-frame');});
  const readsBefore=await page.evaluate(()=>window.ccbFixture.calls.filter(c=>c.path.endsWith('/terminal')).length);
  const resizeStarted=Date.now();
  for(const width of [375,507,639,767,768,820,1023,1024,1180]) {
    await resize({width,height:820});await fit('tablet-split-'+width);
    assert.equal(await page.locator('.compose-input').inputValue(),'第一会话草稿');
    assert(await page.evaluate(()=>document.querySelector('.compose-input')===window.ccbTabletInput && document.querySelector('.terminal-frame')===window.ccbTabletFrame),'resizing preserves connected main controls at '+width);
  }
  const readsAfter=await page.evaluate(()=>window.ccbFixture.calls.filter(c=>c.path.endsWith('/terminal')).length);
  assert(readsAfter-readsBefore<=Math.ceil((Date.now()-resizeStarted)/750)+1,'layout changes stay within the fastest existing polling interval');
  await click('切换会话侧栏');await fit('tablet-sidebar-collapsed');
  assert.equal(await page.locator('.tablet-sidebar:visible').count(),0);
  await click('切换会话侧栏');
  const search=page.getByRole('searchbox',{name:'搜索手机会话'});
  await search.fill('日志');
  await search.evaluate(e=>{window.ccbTabletSearch=e;});
  await page.evaluate(()=>{window.ccbFixture.sessions.push({...window.ccbFixture.sessions[1],id:'t3',label:'另一日志会话'});});await settle();
  assert(await search.evaluate(e=>e===window.ccbTabletSearch && e===document.activeElement));
  assert.equal(await page.locator('button.session').count(),2);
  await search.fill('');await search.blur();
  await page.locator('button.session').first().tap();
  assert.equal(await page.locator('.compose-input').inputValue(),'');
  await page.locator('button.session').nth(1).tap();
  assert.equal(await page.locator('.compose-input').inputValue(),'第一会话草稿');
  await page.locator('.terminal-frame .term-line').first().waitFor();
  await capture('tablet-landscape');
  checks.push('平板触摸切换会话、独立草稿、侧栏搜索轮询保留焦点、收起展开、分屏断点两侧连续变化与轮询数量');
}

async function checkTabletKeyboard({page,open,click,fit,checks,resize}) {
  for(const [width,height] of [[820,500],[1024,400],[1180,430]]) {
    await resize({width,height:820});await open('idle');await page.locator('button.session').nth(1).tap();
    await page.locator('.compose-input').focus();await resize({width,height});
    assert(await page.locator('body').evaluate(e=>e.classList.contains('tablet-layout')));
    if(width===820) {
      await resize({width:507,height});await resize({width,height});
      assert(await page.locator('body').evaluate(e=>e.classList.contains('tablet-layout')),'widening split view with a keyboard restores tablet mode');
      await fit('tablet-keyboard-split-return');
    }
    assert(await page.locator('#compose').evaluate(e=>Math.abs(e.getBoundingClientRect().bottom-window.visualViewport.height)<2),'input stays at the visible bottom');
    await fit('tablet-keyboard-'+width);
    await click('按键板');await fit('tablet-keypad-'+width);await click('收起按键板');
    await click('更多会话操作');await click('查看文件');
    await page.locator('.p1-file-list').waitFor();await fit('tablet-files-keyboard-'+width);
    await resize({width,height:820});await fit('tablet-files-restored-'+width);await click('关闭工具面板');
  }
  checks.push('平板软键盘短视口与按键板、文件弹层共存，键盘收起恢复高度；不套用手机横屏侧置输入区');
}

async function checkTabletTouch({page,open,checks,settle}) {
  if(page.context().browser().browserType().name()!=='chromium')return;
  await page.evaluate(()=>localStorage.setItem('ccBridge.mobilePanMode','swipe'));await open('many');
  const cdp=await page.context().newCDPSession(page);
  async function swipe(locator) {
    const box=await locator.boundingBox(),x=Math.round(box.x+box.width/2),y=Math.round(box.y+box.height*.75);
    await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
    for(let step=1;step<=6;step++) {
      await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x,y:y-step*24}]});
      await page.waitForTimeout(20);
    }
    await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});await settle();
  }
  try {
    await swipe(page.locator('.session-list'));
    assert(await page.locator('.session-list').evaluate(e=>e.scrollTop>0),'native touch scrolling works in the sidebar');
    assert.equal(await page.evaluate(()=>window.ccbFixture.wheelCalls.length),0,'sidebar scrolling never sends remote wheel actions');
    await page.locator('button.session').first().tap();await page.locator('.terminal-frame').waitFor();await settle();
    await swipe(page.locator('.terminal-frame'));
    await page.waitForFunction(()=>window.ccbFixture.wheelCalls.length>0);
    checks.push('Chromium合成真实触摸拖动：侧栏本地滚动不发远端动作，终端纵向手势完整触发远端翻页');
  } finally { await cdp.detach(); }
}

async function checkTabletPanels({page,open,click,fit,capture,checks,settle,resize}) {
  await resize({width:820,height:1180});await open('idle');await page.locator('button.session').nth(1).tap();
  await page.locator('.terminal-frame .term-line').first().waitFor();
  await capture('tablet-portrait');
  await click('更多会话操作');await click('全屏阅读');await fit('tablet-reading');
  await resize({width:1180,height:820});
  assert.equal(await page.locator('.tablet-sidebar:visible').count(),0);await fit('tablet-reading-rotate');
  await click('退出全屏阅读');assert.equal(await page.locator('.tablet-sidebar:visible').count(),1);
  await click('更多会话操作');await click('查看文件');await page.locator('.p1-file-list').waitFor();
  await fit('tablet-files');await capture('tablet-files');await click('关闭工具面板');
  assert.equal(await page.getByRole('button',{name:'更多会话操作',exact:true}).evaluate(e=>e===document.activeElement),true);
  await page.locator('.p2-trigger').click();await fit('tablet-reminders');await click('关闭提醒');
  await page.evaluate(()=>{window.ccbFixture.stateStatus=401;});await settle();
  assert.equal(await page.locator('.tablet-sidebar').count(),0);assert(await page.locator('#compose').isHidden());
  checks.push('平板全屏阅读旋转与恢复、文件和提醒弹层、关闭恢复焦点、撤权清理双栏及输入');
}

export async function checkTabletWeb(env) {
  // Viewport APIs resolve before resize/visualViewport events have necessarily run.
  const resize = async size => { await env.page.setViewportSize(size); await env.settle(); };
  const context = {...env,resize};
  await checkTabletLayouts(context);
  await checkTabletState(context);
  await checkTabletTouch(context);
  await checkTabletKeyboard(context);
  await checkTabletPanels(context);
}
