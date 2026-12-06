/* global window, document, location, history, localStorage, navigator, URLSearchParams, Response, getComputedStyle, innerHeight, innerWidth */
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Only this review harness supplies fixtures. The HTML/CSS/core/app under test are production sources.
const desktop = fileURLToPath(new URL('../', import.meta.url));
const read = relative => readFile(path.join(desktop, relative), 'utf8');
const icon = 'data:image/png;base64,' + (await readFile(path.join(desktop, 'public/icon.png'))).toString('base64');
const sources = await Promise.all(['index.html', 'app.css', 'core.js', 'app.js'].map(name => read('src-tauri/mobile/web/' + name)));
const production = sources[0].replace('/*__CCB_CSS__*/', sources[1]).replace('/*__CCB_CORE__*/', sources[2]).replace('/*__CCB_APP__*/', sources[3]).replaceAll('__CCB_ICON__', icon);

function fixtureBoot() {
  const scenario = new URLSearchParams(location.search).get('scenario') || 'connected';
  const token = 'mb_' + 'a'.repeat(64);
  const key = 'ccBridge.mobileToken';
  const revision = '6ba7b810-9dad-11d1-80b4-00c04fd430c8:';
  const session = (id, label, state, kind, msg) => ({id, label, server:'公司开发服务器', cwd:'/workspace/nc', connected:true, agent:{state,kind,msg,app:'claude-code',title:null,progress:null}});
  const f = window.ccbFixture = {
    token, key, calls:[], offline:false, stateStatus:200, pairStatus:200,
    permission:'approve', entry:'tunnel', computer:'DESKTOP-7F3K2',
    handoffStatus:409, approvalStatus:200, approvalDelay:0, version:1,
    // 滚轮竞态守卫：wheelHold 时每条 /wheel 都挂起，逐条放行才能构造「在途期间又滑」。
    wheelHold:false, wheelCalls:[], wheelResolvers:[],
    sessions:[session('t1','编译 NC 补丁','blocked','permission','查看本次变更的文件摘要'),session('t2','检查服务日志','working',null,null)],
    turns:[{prompt:'帮我核对这次补丁的改动，确认没有漏掉 SQL。',reply:'已读取本次改动。我会先查看文件摘要，再逐项核对补丁与 SQL 清单。',at:new Date().toISOString(),images:0,clipped:false}]
  };
  if (scenario === 'readonly') f.permission = 'read';
  if (scenario === 'empty') f.sessions = [];
  // 批 B：把第二个会话改成空闲——输入条该能按（第一个仍是「等你确认」，用于置灰对照）。
  if (scenario === 'idle') f.sessions[1].agent = {state:'idle',kind:null,msg:null,app:'claude-code',title:null,progress:null};
  if (scenario === 'revoked') f.stateStatus = 401;
  if (scenario === 'unreachable') f.offline = true;
  if (scenario === 'expired') f.pairStatus = 410;
  if (scenario === 'handofffail') f.handoffStatus = 409;
  if (scenario === 'long') {
    f.computer = '我的开发电脑-项目名称特别长-工作站-服务器';
    f.sessions[0].label = '核对一个名称很长的 NC 业务补丁与数据库迁移脚本';
    f.sessions[0].cwd = '/workspace/' + 'long-project-path/'.repeat(16);
    f.sessions[0].server = '华东地区开发环境与预发布验证服务器';
    f.sessions[0].agent.msg = '请核对本次执行的内容与影响范围。\n'.repeat(100);
  }
  if (scenario === 'many') f.sessions = Array.from({length:25}, (_,i)=>({...f.sessions[i%2],id:'t'+(i+1),label:'开发会话 '+(i+1)}));
  if (scenario === 'messages') f.turns = Array.from({length:18}, (_,i)=>({...f.turns[0],prompt:'第 '+(i+1)+' 轮：'+f.turns[0].prompt,reply:f.turns[0].reply.repeat(3)}));
  if (scenario === 'wheelrace') {
    f.wheelHold = true;
    localStorage.setItem('ccBridge.mobilePanMode','bar');
  }
  if (['pair','expired'].includes(scenario)) { localStorage.removeItem(key); history.replaceState(null,'',location.pathname+location.search+'#code=fixture-pair-code'); }
  else localStorage.setItem(key, token);
  const realSetTimeout = window.setTimeout.bind(window);
  window.setTimeout = (fn,ms,...args)=>realSetTimeout(fn, ms === 5000 ? 180 : ms, ...args);
  window.fetch = async (url, init = {}) => {
    const u = new URL(url,location.href);
    const body = init.body ? JSON.parse(init.body) : undefined;
    f.calls.push({path:u.pathname,query:u.search,auth:init.headers?.Authorization,method:init.method || 'GET',body});
    if (f.offline) throw new TypeError('Fixture network unavailable');
    const response = (status,data)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
    const device = {id:'fixture-device',name:'iPhone · Safari',permission:f.permission,tail:'A7F2',expiresAtMs:Date.now()+7*86400000};
    const data = {computerName:f.computer,device,entry:f.entry,lan:['http://192.168.31.20:7825'],sessions:f.sessions};
    if (u.pathname === '/api/pair/info') return response(200,{computerName:f.computer,defaultPermission:f.permission});
    if (u.pathname === '/api/pair') return f.pairStatus === 200 ? response(200,{...data,token}) : response(f.pairStatus,{error:'expired',message:'二维码已过期，请从电脑重新扫码。'});
    if (init.headers?.Authorization !== 'Bearer '+token) return response(401,{error:'unauthorized',message:'连接已失效'});
    if (u.pathname === '/api/state') return f.stateStatus === 200 ? response(200,data) : response(401,{error:'unauthorized',message:'此设备已断开'});
    if (u.pathname === '/api/device/logout') return response(200,{ok:true});
    if (u.pathname === '/api/handoff') return response(f.handoffStatus,{error:'lan-offline',message:'电脑没有开启同一网络直连，请继续使用外网连接。'});
    if (u.pathname.endsWith('/approval')) {
      if (f.approvalDelay) await new Promise(resolve=>realSetTimeout(resolve,f.approvalDelay));
      if (f.approvalStatus !== 200) return response(f.approvalStatus,{error:'fixture-error',message:f.approvalError || '电脑暂时未能处理，请核对后重试。'});
      f.sessions[0].agent = {...f.sessions[0].agent,state:'working',kind:null,msg:null};
      return response(200,{status:'submitted'});
    }
    if (u.pathname.endsWith('/transcript')) return response(200,u.searchParams.get('known') === revision+f.version ? {status:'unchanged'} : {status:'ready',rev:revision+f.version,turns:f.turns,truncated:false});
    // 批 B：当前一屏。fixture 不给画面内容，只回一句「没变化」——输入条要验的不是渲染。
    if (u.pathname.endsWith('/terminal')) return response(200,{seq:1,unchanged:true});
    if (u.pathname.endsWith('/wheel')) {
      f.wheelCalls.push({path:u.pathname, method:init.method || 'GET', body});
      if (f.wheelHold) return new Promise(resolve=>f.wheelResolvers.push(()=>resolve(response(200,{seq:1,unchanged:true}))));
      return response(200,{seq:1,unchanged:true});
    }
    if (u.pathname.endsWith('/input')) return response(f.inputStatus || 200, f.inputStatus && f.inputStatus !== 200 ? {error:'not-now',message:'它还在干活，等它回到输入框再发'} : {status:'sent'});
    return response(404,{error:'not-found',message:'Fixture route missing'});
  };
}

const html = production.replace('<script>', '<script>(' + fixtureBoot.toString() + ')();</script><script>');
const server = createServer((_req,res)=>{
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"});
  res.end(html);
});
await new Promise(resolve=>server.listen(process.argv.includes('--serve') ? Number(process.env.PORT || 59117) : 0,'127.0.0.1',resolve));
const base = 'http://127.0.0.1:'+server.address().port+'/';
if (process.argv.includes('--serve')) {
  console.log('Production mobile UI with simulated API (review only): '+base);
} else {
  const require = createRequire(path.join(desktop,'package.json'));
  const runtime = process.env.CCB_PLAYWRIGHT_MODULE || require.resolve('playwright');
  const imported = await import(pathToFileURL(runtime).href);
  const {chromium} = imported.chromium ? imported : imported.default;
  const browser = await chromium.launch({executablePath:process.env.CCB_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
  const context = await browser.newContext({viewport:{width:390,height:844},reducedMotion:'reduce',permissions:['clipboard-read','clipboard-write']});
  const page = await context.newPage();
  const errors=[],checks=[],fitIssues=[],requests=[];
  let layoutCases=0;
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',request=>{if(!request.url().startsWith(base) && !request.url().startsWith('data:'))requests.push(request.url());});
  const output = path.join(desktop,'../.impeccable/review/mobile-production');
  await mkdir(output,{recursive:true});
  const settle = ()=>page.waitForTimeout(230);
  const open = async (scenario='connected')=>{
    await page.goto(base+'?scenario='+scenario);
    await page.locator(scenario === 'pair' || scenario === 'expired' ? '.confirm-page' : ['revoked','unreachable'].includes(scenario) ? '.state-screen' : '.session-list').waitFor();
  };
  const click = name=>page.getByRole('button',{name,exact:true}).click();
  const session = ()=>page.locator('button.session').first().click();
  const approval = ()=>click('查看待审批操作');
  const capture = name=>page.screenshot({path:path.join(output,name+'.png')});
  const fit = async name=>{
    layoutCases++;
    const result = await page.evaluate(()=>{
      const content=document.querySelector('.content'), bounds=content.getBoundingClientRect(), outside=[];
      // `#compose` 是 `position:fixed`、在 `#app` 之外：不把它纳进来，越界与键盘遮挡永远查不出来。
      for (const element of document.querySelectorAll('.top,.top *,.content *,#compose,#compose *,.exit-dialog[open],.exit-dialog[open] *')) {
        if(element.closest('svg') || !element.getClientRects().length)continue;
        // `.quickscroll` 横向滚动、`.device-page` 纵向滚动：容器内部超出可视区由用户滑动查看，不算越界。
        const list=element.closest('.session-list,.message-list,.approval-detail-list,.terminal-frame,.quickscroll,.device-page');
        if(list && element !== list)continue;
        const r=element.getBoundingClientRect();
        if(!r.width || !r.height || getComputedStyle(element).visibility === 'hidden')continue;
        const limit=element.closest('.top,.exit-dialog,#compose') ? {top:0,left:0,bottom:innerHeight,right:innerWidth} : bounds;
        if(r.top<limit.top-1 || r.bottom>limit.bottom+1 || r.left<limit.left-1 || r.right>limit.right+1)outside.push({tag:element.tagName,class:typeof element.className==='string'?element.className:'',text:element.textContent.slice(0,40),rect:{top:r.top,bottom:r.bottom,left:r.left,right:r.right},limit:{top:limit.top,bottom:limit.bottom,left:limit.left,right:limit.right}});
      }
      const scroll=[...document.querySelectorAll('body *')].filter(e=>e.getClientRects().length && !e.closest('.session-list,.message-list,.approval-detail-list,.terminal-frame,.device-page') && /auto|scroll/.test(getComputedStyle(e).overflowY) && e.scrollHeight>e.clientHeight+1).map(e=>e.className);
      return {outside,scroll,body:document.documentElement.scrollHeight<=innerHeight+1,width:document.documentElement.scrollWidth<=innerWidth+1,content:content.scrollHeight<=content.clientHeight+1};
    });
    if(result.outside.length || result.scroll.length || !result.body || !result.width || !result.content)fitIssues.push({name,viewport:page.viewportSize(),...result});
  };
  try {
    await open('pair');
    assert.equal(await page.getByAltText('CC Bridge',{exact:true}).getAttribute('src'),icon);
    await fit('pair');await capture('phone-pair');
    await click('确认连接');await page.locator('.session-list').waitFor();
    assert.equal(await page.evaluate(()=>location.hash),'');
    assert.equal(await page.locator('button.session').count(),2);
    checks.push('正式资源内联、真实品牌图标、扫码确认与令牌鉴权');
    await click('筛选待审批会话');assert.equal(await page.locator('button.session').count(),1);
    await click('筛选进行中会话');assert.equal(await page.locator('button.session').count(),1);
    await click('筛选全部会话');
    const search=page.getByRole('searchbox',{name:'搜索手机会话'});
    await search.fill('/workspace/nc');await search.evaluate(e=>{window.fixtureSearch=e;});
    await page.evaluate(()=>{window.ccbFixture.sessions.push({...window.ccbFixture.sessions[1],id:'t3'});});await settle();
    assert(await search.evaluate(e=>e===window.fixtureSearch && e===document.activeElement));
    assert.equal(await page.locator('button.session').count(),3);
    await page.setViewportSize({width:390,height:420});await fit('keyboard-resized');
    await page.setViewportSize({width:390,height:844});await search.fill('not-a-session');
    await page.getByRole('heading',{name:'没有匹配的会话',exact:true}).waitFor();
    await search.fill('');await search.blur();
    checks.push('筛选、目录搜索、无结果，以及轮询与键盘视口变化时保留输入焦点');
    await open();await capture('phone-overview');await session();await approval();
    assert(await page.locator('#approval-title').evaluate(e=>e===document.activeElement));
    await click('复制操作内容');assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'查看本次变更的文件摘要');
    await fit('approval');await capture('phone-approval-light');
    await page.evaluate(()=>{window.ccbFixture.approvalDelay=350;});await click('允许一次');
    assert(await page.getByRole('button',{name:'拒绝',exact:true}).isDisabled());
    await page.getByRole('heading',{name:'已允许本次操作',exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>window.ccbFixture.calls.filter(c=>c.path.endsWith('/approval')).length),1);
    checks.push('独立审批视图、复制真实操作、提交中禁用以及审批结果');
    await open();await session();await approval();await click('拒绝');
    await page.getByRole('heading',{name:'已拒绝本次操作',exact:true}).waitFor();
    await open('readonly');await session();await approval();assert(await page.getByRole('button',{name:'允许一次',exact:true}).isDisabled());
    checks.push('拒绝结果与只读设备的审批权限');
    await open();await session();await approval();await page.evaluate(()=>{window.ccbFixture.offline=true;});await settle();
    assert(await page.getByRole('button',{name:'允许一次',exact:true}).isDisabled());
    await fit('offline-approval');await page.evaluate(()=>{window.ccbFixture.offline=false;});
    // 🔴 fixture 把 5 秒轮询压成了 180 毫秒，会话页几乎每拍都整块重画，`重试连接` 会在
    // playwright 的「等元素稳定」那两步之间被换掉（element was detached from the DOM）。
    // 这里用脚本触发，等价于用户点它，但不跟重画抢时序。
    await page.evaluate(()=>document.querySelector('.offline-banner button')?.click());
    await page.waitForFunction(()=>!document.querySelector('.approval-actions button').disabled);
    checks.push('离线保留内容、禁止提交，并在审批页恢复连接');
    // 批 B：底部输入条。它在 `#app` 之外（画面每 2 秒重画都不该碰它），所以要单独验。
    await open('idle');
    await page.locator('button.session').nth(1).click();
    await page.locator('#compose').waitFor();
    assert.equal(await page.locator('#compose').isVisible(), true);
    await fit('compose-idle');await capture('phone-compose');
    const composeField = page.locator('#compose input');
    await composeField.fill('看下 lint 报错');
    await page.locator('#compose button.compose-send').click();
    await page.waitForFunction(()=>window.ccbFixture.calls.some(call=>call.path.endsWith('/input')));
    // 整句一次性提交：不是逐字符写入。
    const sent = await page.evaluate(()=>window.ccbFixture.calls.filter(call=>call.path.endsWith('/input'))[0].body);
    assert.equal(sent.text, '看下 lint 报错');
    assert.match(sent.operationId || '', /^[0-9a-f-]{36}$/, '每次提交带一个幂等编号，防重复写入');
    assert.equal(await composeField.inputValue(), '');
    await page.locator('#compose .compose-hint').getByText('已发送').waitFor();
    // 软键盘：视觉视口变矮，输入条要跟着抬起来，不能被盖住、也不能把内容挤出屏幕。
    await page.setViewportSize({width:390,height:420});await fit('compose-keyboard');
    await page.setViewportSize({width:390,height:844});
    // 「等你确认」的会话：置灰，点了也不发。
    await click('返回会话列表');await session();
    assert.equal(await page.locator('#compose input').isDisabled(), true);
    await fit('compose-blocked');await capture('phone-compose-blocked');
    checks.push('底部输入条：整句发送、发完清空、等确认时置灰、键盘视口下不越界');
    await open('messages');await session();
    await page.locator('.turn').nth(17).waitFor();
    await page.locator('.message-list').evaluate(e=>{e.scrollTop=230;});
    await page.evaluate(()=>{window.ccbFixture.turns.push({...window.ccbFixture.turns[0],prompt:'后续新记录'});window.ccbFixture.version++;});
    await page.locator('.new-messages').waitFor();
    assert.equal(await page.locator('.message-list').evaluate(e=>e.scrollTop),230);
    await click('有新记录，点击查看');assert(await page.locator('.message-list').evaluate(e=>e.scrollTop>230));
    await capture('phone-messages');checks.push('真实转录增量更新保持阅读位置，点击提示才跳最新记录');
    await click('查看当前连接');await click('退出此设备');
    assert(await page.getByRole('button',{name:'保留连接',exact:true}).evaluate(e=>e===document.activeElement));
    await page.keyboard.press('Shift+Tab');assert(await page.getByRole('button',{name:'确认退出',exact:true}).evaluate(e=>e===document.activeElement));
    await page.keyboard.press('Tab');await page.keyboard.press('Escape');
    assert.equal(await page.locator('.exit-dialog').count(),0);
    assert(await page.locator('.logout').evaluate(e=>e===document.activeElement));
    await click('退出此设备');await click('确认退出');await page.getByRole('heading',{name:'已退出此设备',exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>localStorage.getItem(window.ccbFixture.key)),null);
    checks.push('退出确认、焦点约束、Esc 取消与注销后清理令牌');
    await open('handofffail');await click('查看当前连接');await click('切换为同一网络直连');
    await page.getByRole('button',{name:'重试直连',exact:true}).waitFor();
    assert(await page.evaluate(()=>!!localStorage.getItem(window.ccbFixture.key)));
    await click('继续使用外网');assert.equal(await page.getByRole('button',{name:'重试直连',exact:true}).count(),0);
    checks.push('直连失败保留原连接，可重试或继续使用外网');
    await open('many');
    const headerBefore=await page.locator('.top').boundingBox();
    assert(await page.locator('.session-list').evaluate(e=>{e.scrollTop=300;return e.scrollTop>0;}));
    assert.deepEqual(await page.locator('.top').boundingBox(),headerBefore);
    checks.push('会话列表独立滚动，顶栏与搜索筛选保持固定');

    const sizes=[[320,568],[360,640],[375,667],[390,844],[430,932],[667,375],[844,390]];
    for(const colorScheme of ['light','dark']) {
      await page.emulateMedia({colorScheme});
      for(const [width,height] of sizes) {
        await page.setViewportSize({width,height});
        await open('pair');await fit('pair-'+colorScheme);
        await open('long');await fit('sessions-'+colorScheme);
        await session();await fit('messages-'+colorScheme);await approval();await fit('long-approval-'+colorScheme);
        if(width===390 && colorScheme==='dark')await capture('phone-approval-dark');
        if(width===667 && colorScheme==='light')await capture('phone-approval-landscape');
        await page.evaluate(()=>{window.ccbFixture.approvalStatus=409;window.ccbFixture.approvalError='审批失败，请在电脑核对状态。'.repeat(100);});
        await click('允许一次');await page.locator('.approval-detail-list [role=alert]').waitFor();await fit('long-error-'+colorScheme);
        await click('查看当前连接');await fit('connection-'+colorScheme);
        if(width===320 && colorScheme==='light')await capture('phone-connection-short');
        await click('退出此设备');await fit('exit-'+colorScheme);await click('保留连接');
        await page.evaluate(()=>{window.ccbFixture.offline=true;});await settle();await fit('offline-connection-'+colorScheme);
        if(width===320 && colorScheme==='light')await capture('phone-offline-short');
      }
    }
    checks.push('7 种屏幕尺寸 × 深浅色，配对/会话/消息/长审批/长错误/连接/退出/离线布局边界');
    await page.setViewportSize({width:320,height:568});
    for(const scenario of ['empty','revoked','unreachable','expired']) {
      await open(scenario);if(scenario==='expired') {await click('确认连接');await page.getByRole('heading',{name:'无法配对',exact:true}).waitFor();}
      await fit(scenario);
    }
    checks.push('空会话、设备撤销、无法连接、配对过期状态');

    // 🔴 跨会话迟到滚轮响应守卫。隧道往返 0.9–3.1s，切会话不取消在途 wheel：
    // 旧响应若回来清掉新会话的 wheelInFlight，在途期间攒下的待发格数会并发第二条，
    // 远端收到一串迟到的跳变。fixture 把每条 /wheel 挂起，手动只放行第一条。
    await open('wheelrace');
    await page.locator('button.session').first().click();
    await click('查看终端画面'); await click('向远端画面上翻');                  // t1：请求 1 挂起
    await click('返回会话列表');
    await page.locator('button.session').nth(1).click();
    await click('查看终端画面'); await click('向远端画面上翻'); await click('向远端画面上翻'); // t2：请求 2 挂起，第二下排队
    const midway = await page.evaluate(()=>({calls:window.ccbFixture.wheelCalls.length,held:window.ccbFixture.wheelResolvers.length}));
    assert.deepEqual(midway,{calls:2,held:2},'两条滚轮请求都应停在在途');
    await page.evaluate(()=>window.ccbFixture.wheelResolvers[0]());               // 放行 t1 的迟到响应
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(()=>window.ccbFixture.wheelCalls.length),2,'旧会话的迟到响应不得触发新会话排队的滚轮');
    checks.push('跨会话迟到滚轮响应不清新会话的在途标志，不并发第二条');

    assert.deepEqual(errors,[],'browser script errors');assert.deepEqual(requests,[],'unexpected external requests');
    assert.deepEqual(fitIssues,[],'layout bounds or scroll ownership errors');
    console.log(JSON.stringify({passed:true,groups:checks.length,checks,layoutCases,output},null,2));
  } finally {
    await writeFile(path.join(output,'report.json'),JSON.stringify({source:'production mobile web with isolated simulated API',checks,layoutCases,errors,requests,fitIssues},null,2));
    await browser.close();await new Promise(resolve=>server.close(resolve));
  }
}
