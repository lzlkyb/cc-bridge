/* global window, document, location, history, Response */
import assert from 'node:assert/strict';

async function sessionActivationDuringPoll({page,open,settle,checks}) {
  await page.setViewportSize({width:1180,height:820});await open('idle');
  const row=page.locator('button.session').nth(1),bounds=await row.boundingBox();
  await page.mouse.move(bounds.x+bounds.width/2,bounds.y+bounds.height/2);await page.mouse.down();
  await settle();await page.mouse.up();await page.locator('.conversation').waitFor({timeout:3000});
  assert.equal(await page.evaluate(()=>history.state.sessionId),'t2');
  checks.push('平板会话按钮在按下与松开之间跨过状态轮询时仍能打开，未变列表不替换交互节点');
}

async function historyAndFiles({page,open,click,settle,fit,capture,checks}) {
  for(const width of [390,1180]) {
    await page.setViewportSize({width,height:844});await open('idle');
    await page.locator('button.session').nth(1).click();await page.locator('.terminal-frame').waitFor();
    assert.equal(await page.evaluate(()=>history.state.depth),1);
    await click('更多会话操作');await click('查看文件');await page.locator('.p1-file-list').waitFor();
    await page.goBack();await page.getByRole('heading',{name:'会话工具',exact:true}).waitFor();
    await page.goBack();await settle();assert.equal(await page.locator('dialog').count(),0);
    await page.goBack();await settle();assert.equal(await page.locator('.conversation').count(),0);
    await page.goForward();await page.locator('.conversation').waitFor();
    await page.goForward();await page.getByRole('heading',{name:'会话工具',exact:true}).waitFor();
    await page.goForward();await page.locator('.p1-file-list').waitFor();
    await page.evaluate(()=>{
      const fetch=window.fetch;
      window.fetch=async(url,init)=>{
        const u=new URL(url,location.href);
        if(u.pathname.endsWith('/files') && u.searchParams.get('path')==='/missing') return new Response(JSON.stringify({error:'file-read',message:'目录不存在'}),{status:404});
        const result=await fetch(url,init);
        if(!u.pathname.endsWith('/files'))return result;
        const body=await result.json();body.entries.push({name:'linked-dir',isDir:false,isSymlink:true,size:8});
        return new Response(JSON.stringify(body),{status:result.status});
      };
    });
    await page.getByRole('textbox',{name:'远端目录',exact:true}).fill('/missing');await click('前往目录');
    await page.getByText('目录不存在',{exact:true}).waitFor();
    assert.equal(await page.getByRole('textbox',{name:'远端目录',exact:true}).inputValue(),'/missing');
    assert(await page.getByRole('button',{name:'上级目录',exact:true}).isEnabled());
    assert(await page.locator('.p1-upload').isDisabled());
    const recovery=await page.getByRole('button',{name:'返回上次目录',exact:true}).boundingBox();
    assert(recovery && recovery.y>=0 && recovery.y+recovery.height<=844,'directory recovery must be visible above a long retained list');
    assert(await page.locator('.p1-file-list').isVisible());await fit('directory-error-recovery-'+width);await capture('directory-error-recovery-'+width);
    await click('返回上次目录');await page.getByRole('button',{name:'链接：linked-dir',exact:true}).waitFor();
    await click('链接：linked-dir');await click('按目录打开');await page.locator('.p1-file-list').waitFor();
    assert((await page.getByRole('textbox',{name:'远端目录',exact:true}).inputValue()).endsWith('/linked-dir'));
    await click('关闭工具面板');await settle();assert.equal(await page.locator('dialog').count(),0);
  }
  checks.push('手机和平板：列表/会话/嵌套工具的后退与前进，目录错误原位恢复，符号链接显式按目录打开');
}

async function transcriptRecovery({page,open,click,checks}) {
  await page.setViewportSize({width:390,height:844});await open('idle');await page.locator('button.session').nth(1).click();
  await page.locator('.terminal-frame').waitFor();
  await page.evaluate(()=>{
    const fetch=window.fetch;
    const ready={status:'ready',rev:'recovery-session:1:1',source:'project-latest',turns:[{prompt:'检查',reply:'NEW_SESSION',images:0,clipped:false}]};
    window.ccbRecovery={mode:'hold',requests:0,release:null};
    window.fetch=async(url,init)=>{
      if(!new URL(url,location.href).pathname.endsWith('/transcript'))return fetch(url,init);
      const test=window.ccbRecovery;test.requests++;
      if(test.mode==='hold')return new Promise(resolve=>{test.release=()=>resolve(new Response(JSON.stringify(ready)));});
      return new Response(JSON.stringify(test.mode==='error'?{error:'unreachable',message:'测试读取失败',detail:'旧错误'}:
        test.mode==='unchanged'?{status:'unchanged'}:test.mode==='ambiguous'?{status:'unavailable',reason:'ambiguous'}:ready),{status:test.mode==='error'?503:200});
    };
  });
  await click('查看会话记录');await click('搜索终端与记录');await page.getByRole('searchbox',{name:'搜索内容'}).fill('NEW_SESSION');await click('搜索');
  await page.waitForTimeout(450);assert.equal(await page.evaluate(()=>window.ccbRecovery.requests),1,'search and polling must join the same pending read');
  await page.evaluate(()=>{window.ccbRecovery.mode='ready';window.ccbRecovery.release();});
  await page.locator('.turn.search-hit').waitFor();assert((await page.locator('.record-panel').textContent()).includes('项目参考记录'));
  await page.evaluate(()=>{window.ccbRecovery.mode='error';});await page.locator('.record-panel .msg.bad').waitFor();
  await page.evaluate(()=>{window.ccbRecovery.mode='unchanged';});await page.waitForFunction(()=>!document.querySelector('.record-panel .msg.bad'));
  assert((await page.locator('.turn').textContent()).includes('NEW_SESSION'));
  await page.evaluate(()=>{window.ccbRecovery.mode='ambiguous';});await page.waitForFunction(()=>!document.querySelector('.turn'));
  assert((await page.locator('.record-panel').textContent()).includes('无法确认记录属于哪个终端'));
  checks.push('生产脚本故障注入：记录搜索与轮询共享在途请求、成功未变清旧错误、歧义来源清除旧记录');
}

async function completedToolNavigation({page,open,click,settle,checks}) {
  for(const width of [390,1180]) {
    await page.setViewportSize({width,height:844});await open('idle');
    await page.locator('button.session').nth(1).click();await page.locator('.terminal-frame').waitFor();
    await click('更多会话操作');await click('全屏阅读');await settle();
    assert(await page.locator('body').evaluate(node=>node.classList.contains('mobile-reading')));
    await click('调整阅读字号');await click('关闭工具面板');await settle();
    assert(await page.locator('body').evaluate(node=>node.classList.contains('mobile-reading')));await click('退出全屏阅读');
    await click('更多会话操作');await click('查看文件');await click("文件：a' b.txt");await click('填入输入框');await settle();
    assert.equal(await page.locator('dialog').count(),0);assert.equal(await page.evaluate(()=>history.state.depth),1);
    assert((await page.locator('.compose-input').inputValue()).includes("a'"));
    await click('更多会话操作');await click('重命名会话');await page.getByRole('textbox',{name:'会话名称'}).fill('回归会话');await click('保存名称');await settle();
    assert.equal(await page.locator('dialog').count(),0);assert.equal(await page.evaluate(()=>history.state.depth),1);
    await page.evaluate(()=>{const f=window.ccbFixture;f.activity.events.push({id:++f.activity.cursor,at:Date.now(),sessionId:'t1',kind:'approval',label:'回归审批提醒'});});
    await page.locator('.p2-toast').waitFor();
    await click('更多会话操作');await click('任务提醒');await page.locator('#p2-title').waitFor();
    assert.equal(await page.evaluate(()=>history.state.depth),2,'switching from session tools to reminders keeps only one overlay history layer');
    await click('关闭提醒');await settle();
    assert.equal(await page.locator('.p1-dialog').count(),0,'closing reminders must not reopen the replaced session-tools panel');
    assert.equal(await page.evaluate(()=>history.state.depth),1);
    await click('更多会话操作');await click('任务提醒');await page.locator('#p2-title').waitFor();
    await page.locator('.p2-event').filter({hasText:'回归审批提醒'}).click();await page.locator('#approval-title').waitFor();
    await page.goBack();await settle();assert.equal(await page.evaluate(()=>history.state.sessionId),'t2');assert.equal(await page.locator('dialog').count(),0);
    await click('更多会话操作');await click('关闭会话');await click('确认关闭会话');
    await page.waitForFunction(()=>history.state.depth===0);assert.equal(await page.locator('.conversation').count(),0);assert.equal(await page.locator('dialog').count(),0);
    for(let step=0;step<3;step++) {await page.goForward();await settle();assert.equal(await page.locator('dialog').count(),0,'forward history cannot reopen tools belonging to a closed session');}
  }
  checks.push('手机和平板：全屏字号关闭保留阅读、文件填入及重命名不留旧工具路由、提醒导航返回原会话');
}

async function zoomAndNotification({page,checks,capture}) {
  await page.goto(new URL('?scenario=idle&cold=1#session=t2',page.url()).href);await page.locator('.conversation').waitFor();
  assert.equal(await page.evaluate(()=>history.state.sessionId),'t2');assert.equal(await page.evaluate(()=>location.hash),'');
  checks.push('通知仅携带目标ID冷启动，成功鉴权并验证会话后自动进入目标终端');
  if(page.context().browser().browserType().name()!=='chromium')return;
  const cdp=await page.context().newCDPSession(page);
  try {
    const baseline=await page.evaluate(()=>({height:document.documentElement.style.getPropertyValue('--app-height'),bottom:document.documentElement.style.getPropertyValue('--compose-bottom'),terminal:document.querySelector('.terminal-frame').getBoundingClientRect().height}));
    await cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:2});
    await page.waitForFunction(()=>window.visualViewport.scale>1.9);
    const zoomed=await page.evaluate(()=>({height:document.documentElement.style.getPropertyValue('--app-height'),bottom:document.documentElement.style.getPropertyValue('--compose-bottom'),terminal:document.querySelector('.terminal-frame').getBoundingClientRect().height}));
    assert(Math.abs(parseFloat(baseline.height)-parseFloat(zoomed.height))<2);assert.equal(zoomed.bottom,baseline.bottom);
    assert(Math.abs(zoomed.terminal-baseline.terminal)<2);await capture('zoom-2x-recovery');
    await cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:1});
    checks.push('Chromium CDP两倍缩放：布局高度与终端阅读高度保持稳定，未产生虚假键盘位移');
  } finally {await cdp.detach();}
}

export async function checkMobileRecovery(env) {
  await sessionActivationDuringPoll(env);
  await historyAndFiles(env);
  await completedToolNavigation(env);
  await transcriptRecovery(env);
  await zoomAndNotification(env);
}
