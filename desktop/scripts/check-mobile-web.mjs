/* global window, document, location, history, localStorage, navigator, URLSearchParams, Response, getComputedStyle, innerHeight, innerWidth */
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkTabletWeb } from './check-tablet-web.mjs';
import { checkMobileRecovery } from './check-mobile-recovery.mjs';

// Only this review harness supplies fixtures. The HTML/CSS/core/app under test are production sources.
const desktop = fileURLToPath(new URL('../', import.meta.url));
const read = relative => readFile(path.join(desktop, relative), 'utf8');
const icon = 'data:image/png;base64,' + (await readFile(path.join(desktop, 'public/icon.png'))).toString('base64');
const sources = await Promise.all(['index.html', 'app.css', 'core.js', 'app.js', 'p1.js', 'p2.js'].map(name => read('src-tauri/mobile/web/' + name)));
const production = sources[0].replace('/*__CCB_CSS__*/', sources[1]).replace('/*__CCB_CORE__*/', sources[2]).replace('/*__CCB_APP__*/', sources[3]).replace('/*__CCB_P1__*/', sources[4]).replace('/*__CCB_P2__*/', sources[5]).replaceAll('__CCB_ICON__', icon);
const notificationWorker = await read('src-tauri/mobile/web/notifications-sw.js');

function fixtureBoot() {
  const scenario = new URLSearchParams(location.search).get('scenario') || 'connected';
  const token = 'mb_' + 'a'.repeat(64);
  const key = 'ccBridge.mobileToken';
  const revision = '6ba7b810-9dad-11d1-80b4-00c04fd430c8:';
  const session = (id, label, state, kind, msg) => ({id, label, server:'公司开发服务器', cwd:'/workspace/nc', connected:true, agent:{state,kind,msg,app:'claude-code',title:null,progress:null}});
  const f = window.ccbFixture = {
    token, key, calls:[], offline:false, stateStatus:200, pairStatus:200,
    permission:'approve', entry:'tunnel', computer:'DESKTOP-7F3K2',expiresAtMs:Date.now()+7*86400000,
    handoffStatus:409, handoffHold:false, handoffResolvers:[], approvalStatus:200, approvalDelay:0, version:1,
    connections:[{id:'dev',name:'开发服务器',host:'dev.example',group:'研发'},{id:'prod',name:'生产服务器',host:'prod.example',group:'线上'}],
    uploads:[],sessionActionStatus:200,reconcileStatus:200,activity:{epoch:'fixture-activity',cursor:0,events:[],truncated:false},
    // 置真则不再把 5 秒轮询压成 180ms（见下面 setTimeout 补丁：触摸用例要真实节奏）。
    slowPoll:false,
    // 滚轮竞态守卫：wheelHold 时每条 /wheel 都挂起，逐条放行才能构造「在途期间又滑」。
    wheelHold:false, wheelCalls:[], wheelResolvers:[],
    sessions:[session('t1','编译 NC 补丁','blocked','permission','查看本次变更的文件摘要'),session('t2','检查服务日志','working',null,null)],
    turns:[{prompt:'帮我核对这次补丁的改动，确认没有漏掉 SQL。',reply:'已读取本次改动。我会先查看文件摘要，再逐项核对补丁与 SQL 清单。',at:new Date().toISOString(),images:0,clipped:false}]
  };
  if (scenario === 'readonly') f.permission = 'read';
  if (scenario === 'empty') f.sessions = [];
  // 批 B：把第二个会话改成空闲——输入条该能按（第一个仍是「等你确认」，用于置灰对照）。
  if (scenario === 'idle') f.sessions[1].agent = {state:'idle',kind:null,msg:null,app:'claude-code',title:null,progress:null};
  if (['idle','long'].includes(scenario)) f.screen={seq:8,full:true,cols:40,rows:3,changed:[0,1,2],lines:{0:[[0,'$ systemctl status api',-1,-1,0]],1:[[0,'Active: running',-1,-1,0]],2:[[0,'Ready to accept connections',-1,-1,0]]},defaultFg:'#edf1f9',defaultBg:'#111722'};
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
  let remindersQueued = false;
  // 5 秒轮询压成 180ms 是为了让「等状态变化」的用例快，但代价是列表每 180ms 整块重画。
  // 触摸用例不能开这个：`tap()` 会先 `scrollIntoViewIfNeeded` 把按钮滚回视口，
  // 那次滚动之后的派发常撞上重画，节点被替换就点空了（表现为 `.terminal-frame` 等不到）。
  // 需要真实节奏时把 `slowPoll` 置真，恢复原始 5 秒。
  window.setTimeout = (fn,ms,...args)=>realSetTimeout(fn, ms === 5000 && !f.slowPoll ? 180 : ms, ...args);
  window.fetch = async (url, init = {}) => {
    const u = new URL(url,location.href);
    const binary = init.headers?.['Content-Type'] === 'application/octet-stream';
    const body = init.body ? binary ? {binary:true,size:init.body.size} : JSON.parse(init.body) : undefined;
    f.calls.push({path:u.pathname,query:u.search,auth:init.headers?.Authorization,method:init.method || 'GET',body});
    if (f.offline) throw new TypeError('Fixture network unavailable');
    const response = (status,data)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
    const device = {id:'fixture-device',name:'iPhone · Safari',permission:f.permission,tail:'A7F2',expiresAtMs:f.expiresAtMs};
    const after=u.searchParams.get('activityEpoch')===f.activity.epoch ? Number(u.searchParams.get('activityAfter') || 0) : f.activity.cursor;
    const data = {computerName:f.computer,device,entry:f.entry,lan:['http://192.168.31.20:7825'],sessions:f.sessions,activity:{...f.activity,events:f.activity.events.filter(event=>event.id>after)}};
    if (u.pathname === '/api/pair/info') return response(200,{computerName:f.computer,defaultPermission:f.permission});
    if (u.pathname === '/api/pair') return f.pairStatus === 200 ? response(200,{...data,token}) : response(f.pairStatus,{error:'expired',message:'二维码已过期，请从电脑重新扫码。'});
    if (init.headers?.Authorization !== 'Bearer '+token) return response(401,{error:'unauthorized',message:'连接已失效'});
    if (u.pathname === '/api/state') {
      if (scenario === 'reminders' && !remindersQueued) {
        remindersQueued = true;
        realSetTimeout(()=>{
          for (const [kind,sessionId,label] of [['approval','t1','编译 NC 补丁'],['completed','t2','检查服务日志'],['disconnected','t2','检查服务日志']]) {
            f.activity.events.push({id:++f.activity.cursor,at:Date.now(),kind,sessionId,label});
          }
          f.sessions[1].connected=false;
        },1000);
      }
      return f.stateStatus === 200 ? response(200,data) : response(401,{error:'unauthorized',message:'此设备已断开'});
    }
    if (u.pathname === '/api/connections') return response(200,{connections:f.connections});
    if (u.pathname === '/api/session-actions') {
      if(f.permission !== 'approve')return response(403,{error:'read-only',message:'此设备只可查看'});
      if(body.reconcile)return response(f.reconcileStatus,f.reconcileStatus===200?{status:'reconciled'}:{error:'busy',message:'仍在处理中'});
      if(f.sessionActionStatus!==200)return response(f.sessionActionStatus,{error:'execution-unknown',message:'操作结果未知，请核对后恢复'});
      let target=f.sessions.find(item=>item.id===body.sessionId);
      if(body.action==='create'){target=session('created-'+f.sessions.length,'新建会话','idle',null,null);f.sessions.push(target);}
      if(body.action==='rename')target.label=body.label;
      if(body.action==='reconnect')target.connected=true;
      if(body.action==='close')f.sessions=f.sessions.filter(item=>item.id!==body.sessionId);
      return response(200,{sessionId:target?.id,status:'completed'});
    }
    if (u.pathname.endsWith('/files')) {
      const directory=u.searchParams.get('path') || '/workspace/nc';
      return response(200,{path:directory,entries:[{name:'logs',isDir:true,size:0},{name:"a' b.txt",isDir:false,size:8},...Array.from({length:18},(_,i)=>({name:'服务日志-'+(i+1)+'.txt',isDir:false,size:1024}))],truncated:false});
    }
    if (u.pathname.endsWith('/file')) {
      if(init.method==='POST'){
        if(f.permission !== 'approve')return response(403,{error:'read-only',message:'此设备只可查看'});
        f.uploads.push({path:u.searchParams.get('path'),type:init.body.type,bytes:[...new Uint8Array(await init.body.arrayBuffer())]});
        return response(200,{status:'uploaded'});
      }
      if(u.searchParams.has('preview'))return response(200,{text:('<script>untrusted<'+'/script>\n服务已启动\n').repeat(60),truncated:false});
      return new Response('fixture download',{status:200,headers:{'Content-Type':'application/octet-stream'}});
    }
    if (u.pathname === '/api/device/logout') return response(200,{ok:true});
    if (u.pathname === '/api/handoff') {
      if (f.handoffHold) return new Promise(resolve=>f.handoffResolvers.push(()=>resolve(response(f.handoffStatus,{error:'lan-offline',message:'电脑没有开启同一网络直连，请继续使用外网连接。'}))));
      return response(f.handoffStatus,{error:'lan-offline',message:'电脑没有开启同一网络直连，请继续使用外网连接。'});
    }
    if (u.pathname.endsWith('/approval')) {
      if (f.approvalDelay) await new Promise(resolve=>realSetTimeout(resolve,f.approvalDelay));
      if (f.approvalStatus !== 200) return response(f.approvalStatus,{error:'fixture-error',message:f.approvalError || '电脑暂时未能处理，请核对后重试。'});
      f.sessions[0].agent = {...f.sessions[0].agent,state:'working',kind:null,msg:null};
      return response(200,{status:'submitted'});
    }
    if (u.pathname.endsWith('/transcript')) return response(200,u.searchParams.get('known') === revision+f.version ? {status:'unchanged'} : {status:'ready',rev:revision+f.version,turns:f.turns,truncated:false});
    // 批 B：当前一屏。fixture 不给画面内容，只回一句「没变化」——输入条要验的不是渲染。
    if (u.pathname.endsWith('/terminal')) return response(200,f.screen || {seq:1,unchanged:true});
    if (u.pathname.endsWith('/history')) {
      const n = Number(u.searchParams.get('n')) || (u.searchParams.has('before') ? 2 : 3);
      return response(200,{snaps:[{n,cols:10,rows:2,lines:{'0':[[0,'历史 '+n,-1,-1,0]],'1':[]},defaultFg:'#ffffff',defaultBg:'#000000'}],more:n>2});
    }
    if (u.pathname.endsWith('/search')) return response(200,{matches:[{n:3,row:0,text:'历史 3'}],truncated:false});
    if (u.pathname.endsWith('/mouse')) {
      if (f.permission !== 'approve') return response(403,{error:'read-only',message:'此设备只可查看'});
      if (f.mouseHold) return new Promise(resolve=>{ (f.mouseResolvers ||= []).push(()=>resolve(response(f.mouseStatus || 200,f.mouseStatus ? {error:'execution-unknown',message:'点按结果未知，请核对终端'} : {status:'clicked'}))); });
      return response(f.mouseStatus || 200,f.mouseStatus ? {error:'mouse-stale',message:'画面已变化，点按未发送'} : {status:'clicked'});
    }
    if (u.pathname.endsWith('/key')) return response(200,{status:'keyed'});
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
const server = createServer((req,res)=>{
  // 存活探针：带上父进程给的 nonce。只判「有进程在 200」会把**上一版**还占着端口的
  // 服务当成自己起的那一个，于是整套用例对着旧源码全绿（2026-12-09 审查 §3.13）。
  if(req.url==='/__ccb_ping') {res.writeHead(200,{'Content-Type':'text/plain','Cache-Control':'no-store'});res.end(process.env.CCB_REVIEW_NONCE || 'no-nonce');return;}
  if(req.url==='/mobile-notifications-sw.js') {res.writeHead(200,{'Content-Type':'application/javascript; charset=utf-8','Cache-Control':'no-store'});res.end(notificationWorker);return;}
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; worker-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"});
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
  const engines = imported.chromium ? imported : imported.default;
  const engine = process.env.CCB_ENGINE || 'chromium';
  const browser = await engines[engine].launch({...(engine==='chromium'?{executablePath:process.env.CCB_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'}:{}),headless:true});
  const context = await browser.newContext({viewport:{width:390,height:844},hasTouch:true,reducedMotion:'reduce',...(engine==='chromium'?{permissions:['clipboard-read','clipboard-write']}: {})});
  const page = await context.newPage();
  const errors=[],checks=[],fitIssues=[],requests=[];
  let layoutCases=0;
  page.on('pageerror',error=>errors.push(error.stack || error.message));
  page.on('request',request=>{if(!request.url().startsWith(base) && !request.url().startsWith('data:'))requests.push(request.url());});
  const output = path.join(desktop,'../.impeccable/review/mobile-production'+(engine==='chromium'?'':'-'+engine));
  await mkdir(output,{recursive:true});
  const settle = ()=>page.waitForTimeout(230);
  // 🔴 改视口后必须等 `--app-height` 落定，别只 `setViewportSize` 就往下走。
  // 这个变量由 app.js 在 rAF 里按 `visualViewport` 写，而底部面板（`.p1-sheet`）的
  // `max-height` / `inset` 全依赖它：不等的话面板还按**旧视口**算高度（900 → 844 时高出 32px、
  // 顶部溢到 -32），脚本量到的 header 位置在下一帧就失效——触摸点落到 backdrop 上，
  // `pointerdown` 找不到 `.p1-header`（手势没建立），touchend 合成的 click 被判成「点外部」
  // 直接把面板关掉。2026-12-08 的「短距下滑」偶发红就是这么来的（3 次里 1 次）。
  const resize = async (width,height)=>{
    // `--tablet-only` / `--appearance-only` 跳过首次导航，此时页面还是 about:blank：
    // 没有 `--app-height` 可等，2 秒等待必然超时。先落到整站再改视口。
    if (page.url() === 'about:blank') await open('idle');
    await page.setViewportSize({width,height});
    await page.waitForFunction(
      h=>{
        const px=Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--app-height'));
        return Number.isFinite(px) && Math.abs(px-h)<=1;
      },
      height,
      {timeout:2000},
    );
  };
  /**
   * 等元素连续两帧几何不变，再返回它的 box。
   *
   * 用于「先量坐标、再派发触摸」的场景：`boundingBox()` 只保证取数那一刻的稳定，
   * 取完到派发之间若还有一次重排（面板重建、字体落位），坐标就已经错了。
   * `polling:'raf'` 比 `settle()` 快，且不靠猜时长。
   */
  const stableBox = async locator=>{
    const handle = await locator.elementHandle();
    await page.waitForFunction(el=>{
      const r=el.getBoundingClientRect();
      const sig=[r.x,r.y,r.width,r.height].map(v=>Math.round(v)).join(',');
      if(el.__stableSig===sig) return true;
      el.__stableSig=sig;
      return false;
    }, handle, {polling:'raf',timeout:2000});
    return handle.boundingBox();
  };
  const open = async (scenario='connected')=>{
    await page.goto(base+'?scenario='+scenario);
    await page.locator(scenario === 'pair' || scenario === 'expired' ? '.confirm-page' : ['revoked','unreachable'].includes(scenario) ? '.state-screen' : '.session-list').waitFor();
  };
  const click = async name=>{
    const active=page.locator('dialog[open]');
    const inside=active.getByRole('button',{name,exact:true});
    const target=await inside.count() ? inside : page.getByRole('button',{name,exact:true});
    if (['常用命令','按键板'].includes(name) && !await target.isVisible()) await page.locator('.compose-input').focus();
    await target.click();
  };
  const remoteTools=async()=>{await click('更多会话操作');await click('远端翻页');};
  const session = async ()=>{await page.locator('button.session').first().click();await page.locator('.conversation').waitFor();};
  const approval = ()=>click('查看待审批操作');
  const capture = name=>page.screenshot({path:path.join(output,name+'.png')});
  const fit = async name=>{
    layoutCases++;
    const result = await page.evaluate(()=>{
      const content=document.querySelector('.content'), bounds=content.getBoundingClientRect(), outside=[];
      // `#compose` 是 `position:fixed`、在 `#app` 之外：不把它纳进来，越界与键盘遮挡永远查不出来。
      for (const element of document.querySelectorAll('.top,.top *,.content *,#compose,#compose *,.tablet-sidebar,.tablet-sidebar *,.exit-dialog[open],.exit-dialog[open] *,.p1-dialog[open],.p1-dialog[open] *,.p1-reading-tools,.p1-reading-tools *,.p2-toast,.p2-toast *')) {
        if(element.closest('svg') || !element.getClientRects().length)continue;
        // 列表独立滚动；连接设置的全部控件须同时显示。
        const list=element.closest('.session-list,.message-list,.approval-detail-list,.terminal-frame,.commands-list,.quickscroll,.keypad,.compose-input,.p1-body,.p2-body,.device-details');
        if(list && element !== list)continue;
        const r=element.getBoundingClientRect();
        if(!r.width || !r.height || getComputedStyle(element).visibility === 'hidden')continue;
        const side=element.closest('.tablet-sidebar');
        const limit=side ? side.getBoundingClientRect() : element.closest('.top,.exit-dialog,#compose,.p1-dialog,.p1-reading-tools,.p2-toast') ? {top:0,left:0,bottom:innerHeight,right:innerWidth} : bounds;
        if(r.top<limit.top-1 || r.bottom>limit.bottom+1 || r.left<limit.left-1 || r.right>limit.right+1)outside.push({tag:element.tagName,class:typeof element.className==='string'?element.className:'',text:element.textContent.slice(0,40),rect:{top:r.top,bottom:r.bottom,left:r.left,right:r.right},limit:{top:limit.top,bottom:limit.bottom,left:limit.left,right:limit.right}});
      }
      const scroll=[...document.querySelectorAll('body *')].filter(e=>e.getClientRects().length && !e.closest('.session-list,.message-list,.approval-detail-list,.terminal-frame,.commands-list,.quickscroll,.keypad,.compose-input,.p1-body,.p2-body,.device-details') && /auto|scroll/.test(getComputedStyle(e).overflowY) && e.scrollHeight>e.clientHeight+1).map(e=>e.className);
      const clipped=[...document.querySelectorAll('.device-page')].filter(e=>e.scrollHeight>e.clientHeight+1).map(e=>({height:e.clientHeight,content:e.scrollHeight}));
      const details=[...document.querySelectorAll('.device-details')].filter(e=>getComputedStyle(e).overflowY!=='auto' && e.scrollHeight>e.clientHeight+1).map(e=>({height:e.clientHeight,content:e.scrollHeight}));
      return {outside,scroll,clipped,details,body:document.documentElement.scrollHeight<=innerHeight+1,width:document.documentElement.scrollWidth<=innerWidth+1,content:content.scrollHeight<=content.clientHeight+1};
    });
    if(result.outside.length || result.scroll.length || result.clipped.length || result.details.length || !result.body || !result.width || !result.content)fitIssues.push({name,viewport:page.viewportSize(),...result});
  };
  try {
    if(process.argv.includes('--recovery-only')) {
      await checkMobileRecovery({page,open,click,settle,fit,capture,checks});
    } else {
    if(!process.argv.includes('--appearance-only') && !process.argv.includes('--tablet-only')) {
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
    await resize(390,420);await fit('keyboard-resized');
    await resize(390,844);await search.fill('not-a-session');
    await page.getByRole('heading',{name:'没有匹配的会话',exact:true}).waitFor();
    await search.fill('');await search.blur();
    checks.push('筛选、目录搜索、无结果，以及轮询与键盘视口变化时保留输入焦点');
    await open();await capture('phone-overview');await session();
    assert(await page.locator('.terminal-frame').count()>0,'opening a session starts on the live terminal');
    assert.equal(await page.locator('.screen').count(),1,'reduced motion replaces the page without leaving an exit layer');
    await fit('terminal-default');await capture('phone-terminal');
    checks.push('进入会话默认显示实时终端，终端内容保持在页面内');
    await click('读取更早画面');await page.locator('.reader-snapshot').waitFor();
    await click('读取更早画面');await page.waitForFunction(()=>document.querySelector('.terminal-frame')?.textContent.includes('历史 2'));
    assert.equal(await page.locator('.reader-snapshot').count(),2);
    await fit('history-inline');await capture('phone-history');
    for (const [width,height] of [[320,568],[390,420],[667,375]]) {
      await resize(width,height);await settle();await fit('history-'+width);
    }
    await resize(390,844);
    await click('返回实时画面');assert(await page.locator('.reader-latest').isHidden());
    checks.push('历史保留边界并接入同一本地滚动；返回实时后保留已读快照');
    await approval();
    assert.equal(await page.locator('.compose-inner').isVisible(),false);
    assert.equal(await page.locator('.commands-trigger').isVisible(),false);
    assert.equal(await page.locator('.compose-hint').isVisible(),false);
    await click('按键板');await page.locator('[data-key=up]').click();
    await page.waitForFunction(()=>window.ccbFixture.calls.some(c=>c.path.endsWith('/key')));
    for (const [width,height] of [[320,568],[390,420],[667,375]]) {
      await resize(width,height);await settle();await fit('approval-keypad-'+width);
      assert(await page.locator('.approval-detail-list').evaluate(e=>e.clientHeight>=44),'短屏打开按键板后仍须留出可读的操作内容：'+width+'×'+height);
    }
    await click('收起按键板');
    await resize(390,844);
    // 收起按键板会归还按钮焦点，重新点审批入口核验标题焦点。
    await approval();
    assert(await page.locator('#approval-title').evaluate(e=>e===document.activeElement));
    await click('复制操作内容');assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'查看本次变更的文件摘要');
    await fit('approval');await capture('phone-approval-light');
    await page.evaluate(()=>{window.ccbFixture.approvalDelay=350;});await click('确认当前选项');
    assert(await page.getByRole('button',{name:'拒绝',exact:true}).isDisabled());
    await page.getByRole('heading',{name:'已确认当前选项',exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>window.ccbFixture.calls.filter(c=>c.path.endsWith('/approval')).length),1);
    checks.push('独立审批视图、复制真实操作、提交中禁用以及审批结果');
    await open();await click('筛选待审批会话');await session();
    assert(await page.locator('#approval-title').isVisible());
    assert.equal(await page.locator('.terminal-frame').count(),0);
    checks.push('待审批筛选直达审批，普通列表维持实时入口，审批页收起无效输入并保留按键板');
    await open();await session();await approval();await click('拒绝');
    await page.getByRole('heading',{name:'已拒绝本次操作',exact:true}).waitFor();
    await open('readonly');await session();await approval();assert(await page.getByRole('button',{name:'确认当前选项',exact:true}).isDisabled());
    checks.push('拒绝结果与只读设备的审批权限');
    await open();await session();await approval();await page.evaluate(()=>{window.ccbFixture.offline=true;});await settle();
    assert(await page.getByRole('button',{name:'确认当前选项',exact:true}).isDisabled());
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
    const composeField = page.locator('#compose textarea');
    await click('常用命令');
    const commandSheet=page.locator('.command-sheet[open]');await commandSheet.waitFor();
    assert(await page.locator('.terminal-frame').isVisible(),'the terminal remains visible behind the command sheet');
    // 面板刚 showModal 时高度/位置还要一帧才落定（列表渲染 + `--app-height`），先等稳定再量。
    await stableBox(commandSheet);
    const commandGeometry=await commandSheet.evaluate(node=>{const r=node.getBoundingClientRect(),list=node.querySelector('.commands-list');return{x:r.x,y:r.y,width:r.width,bottom:r.bottom,height:innerHeight,scroll:getComputedStyle(list).overflowY,headerY:node.querySelector('.commands-heading').getBoundingClientRect().y};});
    assert(commandGeometry.x>=0&&commandGeometry.y>=0&&commandGeometry.bottom<=commandGeometry.height+1,JSON.stringify(commandGeometry));
    assert.equal(commandGeometry.x,0);assert.equal(commandGeometry.width,390);assert.equal(commandGeometry.bottom,commandGeometry.height);assert.equal(commandGeometry.scroll,'auto');
    const commandSearch=page.getByRole('searchbox',{name:'搜索常用命令'});
    assert.equal(await page.evaluate(()=>document.activeElement.id),'commands-title');
    await commandSearch.fill('/cost');
    assert.equal(await page.locator('.command-option').count(),1);
    const commandText=await page.locator('.command-option').innerText();
    assert(commandText.includes('/usage')&&commandText.includes('/cost'));
    await fit('commands-search');await capture('phone-commands');
    const commandDepth=await page.evaluate(()=>history.state.depth);
    await commandSearch.evaluate(input=>input.addEventListener('keydown',event=>window.commandEscapePrevented=event.defaultPrevented));
    await page.keyboard.press('Escape');
    await page.waitForFunction(()=>!document.querySelector('.command-sheet'));assert.equal(await page.evaluate(()=>history.state.depth),commandDepth-1);
    assert.equal(await page.evaluate(()=>window.commandEscapePrevented),true,'Escape closes the sheet before the search box can clear its value');
    assert(await page.locator('.terminal-frame').isVisible(),'back closes the command sheet without leaving the session');
    await page.goForward();await page.locator('.command-sheet[open]').waitFor();
    await commandSearch.fill('');
    const assertCommandGeometry=async (width,height,side)=>{
      await stableBox(commandSheet);
      const rect=await commandSheet.evaluate(node=>{const r=node.getBoundingClientRect(),list=node.querySelector('.commands-list'),option=list.querySelector('.command-option'),lr=list.getBoundingClientRect(),or=option.getBoundingClientRect(),root=getComputedStyle(document.documentElement);return{x:r.x,y:r.y,width:r.width,sheetHeight:r.height,bottom:r.bottom,right:r.right,height:innerHeight,scroll:getComputedStyle(list).overflowY,listOverflows:list.scrollHeight>list.clientHeight,listHeight:lr.height,firstFullyVisible:or.top>=lr.top-1&&or.bottom<=lr.bottom+1,compact:node.classList.contains('sheet-compact'),ultra:node.classList.contains('sheet-ultra'),halfHeight:parseFloat(root.getPropertyValue('--sheet-half-height')),compactBelow:parseFloat(root.getPropertyValue('--sheet-compact-height')),ultraBelow:parseFloat(root.getPropertyValue('--sheet-ultra-height'))};});
      assert(rect.x>=0&&rect.y>=0&&rect.bottom<=height+1&&rect.right<=width+1,JSON.stringify(rect));
      assert.equal(rect.scroll,'auto');assert(rect.listOverflows,'only the command list scrolls when the sheet is constrained');
      assert(rect.listHeight>=40&&rect.firstFullyVisible,'compact sheets keep at least one full command row: '+JSON.stringify(rect));
      if(side){assert.equal(rect.width,420);assert(rect.right<=width-11,JSON.stringify(rect));}
      else{const expectedWidth=Math.min(width,600);assert.equal(rect.x,(width-expectedWidth)/2);assert.equal(rect.width,expectedWidth);assert.equal(rect.bottom,height);assert(Math.abs(rect.sheetHeight-rect.halfHeight)<1,'the command sheet keeps the live half-visible height: '+JSON.stringify(rect));assert.equal(rect.compact,rect.halfHeight<rect.compactBelow,'compact follows the shared breakpoint: '+JSON.stringify(rect));assert.equal(rect.ultra,rect.halfHeight<rect.ultraBelow,'ultra follows the shared breakpoint: '+JSON.stringify(rect));}
    };
    await resize(320,568);await assertCommandGeometry(320,568,false);
    await resize(568,320);await assertCommandGeometry(568,320,false);
    await resize(640,360);await assertCommandGeometry(640,360,false);
    await resize(667,375);await assertCommandGeometry(667,375,false);
    await resize(820,900);await assertCommandGeometry(820,900,true);
    await resize(390,420);
    await commandSearch.fill('/cost');
    await page.waitForFunction(()=>document.querySelector('.command-sheet').classList.contains('sheet-compact'));
    assert.equal(await page.locator('.command-option .command-alias').evaluate(node=>getComputedStyle(node).display),'block','compact search keeps the matched alias visible');
    assert((await page.locator('.command-option').getAttribute('aria-label')).includes('别名'),'the command accessible name includes its aliases');
    await resize(390,844);
    await page.waitForFunction(()=>!document.querySelector('.command-sheet').classList.contains('sheet-compact'));
    await commandSearch.fill('');
    // Width-only changes (phone -> tablet side panel) must also leave compact mode.
    await resize(700,600);
    await page.waitForFunction(()=>document.querySelector('.command-sheet').classList.contains('sheet-compact'));
    await page.setViewportSize({width:900,height:600});
    await page.waitForFunction(()=>!document.querySelector('.command-sheet').classList.contains('sheet-compact'));
    await resize(390,844);
    const commandCdp=await page.context().newCDPSession(page);
    async function dragCommandSheet(delta){
      // 🔴 起点必须在派发前最后一刻取，且取到的是「连续两帧不变」的 box。
      // 面板刚被 `goForward` 重建 / 刚改过视口时，header 还会再挪一帧；拿旧坐标去按，
      // 触摸点会落在 backdrop 上：手势不建立，touchend 的合成 click 判成「点外部」→ 面板被关，
      // 表现就是「短距下滑却关闭了」（2026-12-08 偶发红）。
      const header=await stableBox(page.locator('.command-sheet .commands-heading')),x=Math.round(header.x+45),y=Math.round(header.y+18);
      const points=y=>[{x,y,id:1}];
      await commandCdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:points(y)});
      for(let step=1;step<=6;step++)await commandCdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:points(y+delta*step/6)});
      await commandCdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    }
    await dragCommandSheet(12);assert(await commandSheet.isVisible(),'short downward drag keeps the command sheet open');
    await dragCommandSheet(125);await page.waitForFunction(()=>!document.querySelector('.command-sheet'));
    assert(await page.locator('.terminal-frame').isVisible(),'drag dismissal preserves the terminal');
    await page.goForward();await page.locator('.command-sheet[open]').waitFor();await commandSearch.fill('/cost');
    await page.locator('.command-option').click();
    assert.equal(await composeField.inputValue(),'/usage');
    assert(await composeField.evaluate(e=>e===document.activeElement));
    assert.equal(await page.evaluate(()=>window.ccbFixture.calls.filter(call=>call.path.endsWith('/input')).length),0);
    checks.push('Claude Code 命令支持别名搜索；选择命令只填草稿，不触发发送');
    await composeField.fill('长输入内容'.repeat(30));
    assert(Number.parseFloat(await composeField.evaluate(e=>e.style.height))>44,'long drafts expand the composer');
    await composeField.fill('看下 lint 报错');
    await resize(390,420);
    await page.waitForFunction(()=>getComputedStyle(document.documentElement).getPropertyValue('--app-height').trim()==='420px');
    assert(await page.locator('#compose').evaluate(e=>Math.abs(e.getBoundingClientRect().bottom-window.innerHeight)<1),'composer stays above the resized viewport');
    await fit('compose-keyboard-open');
    await capture('phone-compose-keyboard-open');
    // Programmatic activation keeps textarea focus unless production code explicitly releases it.
    await page.locator('#compose button.compose-send').evaluate(e=>e.click());
    await page.waitForFunction(()=>window.ccbFixture.calls.some(call=>call.path.endsWith('/input')));
    // 整句一次性提交：不是逐字符写入。
    const sent = await page.evaluate(()=>window.ccbFixture.calls.filter(call=>call.path.endsWith('/input'))[0].body);
    assert.equal(sent.text, '看下 lint 报错');
    assert.match(sent.operationId || '', /^[0-9a-f-]{36}$/, '每次提交带一个幂等编号，防重复写入');
    await page.waitForFunction(()=>document.querySelector('.compose-input')?.value === '');
    assert.equal(await composeField.inputValue(), '');
    assert.equal(await composeField.evaluate(e=>e===document.activeElement),false,'successful submission releases the input focus');
    assert(Number.parseFloat(await composeField.evaluate(e=>e.style.height))<=48,'clearing a long draft collapses the composer');
    await page.locator('#compose .compose-hint').getByText('已发送').waitFor();
    // 软键盘关闭后视觉视口恢复，输入条和页面也要重新使用完整高度。
    await resize(390,844);
    await page.waitForFunction(()=>getComputedStyle(document.documentElement).getPropertyValue('--app-height').trim()==='844px');
    assert(await page.locator('#compose').evaluate(e=>Math.abs(e.getBoundingClientRect().bottom-window.innerHeight)<1),'composer returns to the restored viewport');
    await fit('compose-keyboard-restored');
    await capture('phone-compose-restored');
    // 「等你确认」的会话：置灰，点了也不发。
    await click('返回会话列表');await session();
    assert.equal(await page.locator('#compose .compose-send').isDisabled(), true);
    assert.equal(await page.locator('#compose textarea').isDisabled(), false);
    await fit('compose-blocked');await capture('phone-compose-blocked');
    checks.push('底部输入条：整句发送、发完清空、等确认时禁止提交但保留草稿编辑、键盘视口下不越界');
    await open('idle');await page.locator('button.session').nth(1).click();await composeField.fill('会话二草稿');
    await click('返回会话列表');await session();assert.equal(await composeField.inputValue(),'');
    await click('返回会话列表');await page.locator('button.session').nth(1).click();
    assert.equal(await composeField.inputValue(),'会话二草稿');
    assert.equal(await page.evaluate(()=>window.ccbFixture.calls.filter(c=>c.path.endsWith('/input')).length),0);
    checks.push('会话草稿独立恢复，切换不自动发送，命令浏览不抢键盘、选中后聚焦输入');
    await open('idle');await page.locator('button.session').nth(1).click();
    await click('按键板');await page.locator('.keypad:not([hidden])').waitFor();
    for(const [width,height] of [[320,568],[390,420],[667,375],[844,390]]){
      await resize(width,height);await fit('expanded-keypad-'+width);
      assert(await page.locator('.keypad-close').isVisible(),'每个视口都保留按键板关闭入口');
    }
    await page.locator('.keypad-close').click();await resize(390,844);
    checks.push('按键板展开和收起适配小屏、键盘缩小视口及横屏');
    await open('messages');await session();await click('查看会话记录');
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
    await page.evaluate(()=>{window.ccbFixture.offline=true;});
    await click('退出此设备');await click('确认退出');
    await page.getByText('未能确认退出，请检查连接后重试。',{exact:true}).waitFor();
    assert(await page.evaluate(()=>!!localStorage.getItem(window.ccbFixture.key)),'断网时保留令牌');
    assert.equal(await page.getByRole('heading',{name:'已退出此设备',exact:true}).count(),0);
    await page.evaluate(()=>{window.ccbFixture.offline=false;});
    await click('确认退出');await page.getByRole('heading',{name:'已退出此设备',exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>localStorage.getItem(window.ccbFixture.key)),null);
    checks.push('退出确认、焦点约束、Esc 取消、断网保留令牌和重试成功');
    await open('handofffail');await click('查看当前连接');
    await page.evaluate(()=>{window.ccbFixture.handoffHold=true;});
    await click('切换为同一网络直连');
    await page.getByRole('button',{name:'正在切换…',exact:true}).waitFor();
    await settle();
    assert(await page.getByRole('button',{name:'正在切换…',exact:true}).isDisabled());
    assert.equal(await page.evaluate(()=>window.ccbFixture.calls.filter(c=>c.path==='/api/handoff').length),1,'轮询中不得重发直连切换');
    await page.evaluate(()=>{const f=window.ccbFixture;f.handoffHold=false;f.handoffResolvers.splice(0).forEach(resolve=>resolve());});
    await page.getByRole('button',{name:'重试直连',exact:true}).waitFor();
    assert(await page.evaluate(()=>!!localStorage.getItem(window.ccbFixture.key)));
    await click('继续使用外网');assert.equal(await page.getByRole('button',{name:'重试直连',exact:true}).count(),0);
    checks.push('直连在途禁用重复请求，失败保留原连接，可重试或继续使用外网');
    await open('many');
    const headerBefore=await page.locator('.top').boundingBox();
    assert(await page.locator('.session-list').evaluate(e=>{e.scrollTop=300;return e.scrollTop>0;}));
    assert.deepEqual(await page.locator('.top').boundingBox(),headerBefore);
    checks.push('会话列表独立滚动，顶栏与搜索筛选保持固定');

    const sizes=[[320,568],[360,640],[375,667],[390,420],[390,844],[430,932],[667,375],[844,390]];
    for(const colorScheme of ['light','dark']) {
      await page.emulateMedia({colorScheme});
      for(const [width,height] of sizes) {
        await resize(width,height);
        await open('pair');await fit('pair-'+colorScheme);
        await open('long');await fit('sessions-'+colorScheme);
        await session();await fit('messages-'+colorScheme);await approval();await fit('long-approval-'+colorScheme);
        if(width===390 && colorScheme==='dark')await capture('phone-approval-dark');
        if(width===667 && colorScheme==='light')await capture('phone-approval-landscape');
        await page.evaluate(()=>{window.ccbFixture.approvalStatus=409;window.ccbFixture.approvalError='审批失败，请在电脑核对状态。'.repeat(100);});
        await click('确认当前选项');await page.locator('.approval-detail-list [role=alert]').waitFor();await fit('long-error-'+colorScheme);
        await click('查看当前连接');await fit('connection-'+colorScheme);
        if(width<=360)assert(await page.locator('.device-page').isVisible() && await page.locator('.top .brand').isVisible(),'窄屏保留 CC Bridge 图标');
        assert(await page.getByRole('group',{name:'明暗模式'}).evaluate(e=>{const r=e.getBoundingClientRect(),p=e.closest('.device-page').getBoundingClientRect();return r.top>=p.top-1&&r.bottom<=p.bottom+1;}),'连接设置须整页可见');
        if(width===320 && colorScheme==='light'){
          await capture('phone-connection-short');
          const material=page.getByRole('group',{name:'界面材质'});
          const mode=page.getByRole('group',{name:'明暗模式'});
          await material.getByRole('button',{name:'经典',exact:true}).click();
          await mode.getByRole('button',{name:'深色',exact:true}).click();
          assert.equal(await page.locator('html').getAttribute('data-mobile-material'),'classic');
          assert.equal(await page.locator('html').getAttribute('data-mobile-mode'),'dark');
          await fit('connection-classic-dark');await capture('phone-connection-classic-dark');
          await material.getByRole('button',{name:'柔光玻璃',exact:true}).click();
          await mode.getByRole('button',{name:'自动',exact:true}).click();
          assert.equal(await page.locator('html').getAttribute('data-mobile-mode'),'auto');
        }
        await click('退出此设备');await fit('exit-'+colorScheme);await click('保留连接');
        await page.evaluate(()=>{window.ccbFixture.offline=true;});await settle();await fit('offline-connection-'+colorScheme);
        if(width===320 && colorScheme==='light')await capture('phone-offline-short');
      }
    }
    checks.push('8 种屏幕尺寸 × 深浅色，配对/会话/消息/长审批/长错误/连接/退出/离线布局边界');
    await resize(320,568);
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
    await click('查看终端画面'); await remoteTools(); await click('向远端画面上翻'); await click('关闭工具面板'); // t1：请求 1 挂起
    await click('返回会话列表');
    await page.locator('button.session').nth(1).click();
    await click('查看终端画面'); await remoteTools(); await click('向远端画面上翻'); await click('向远端画面上翻'); // t2：请求 2 挂起，第二下排队
    const midway = await page.evaluate(()=>({calls:window.ccbFixture.wheelCalls.length,held:window.ccbFixture.wheelResolvers.length}));
    assert.deepEqual(midway,{calls:2,held:2},'两条滚轮请求都应停在在途');
    await page.evaluate(()=>window.ccbFixture.wheelResolvers[0]());               // 放行 t1 的迟到响应
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(()=>window.ccbFixture.wheelCalls.length),2,'旧会话的迟到响应不得触发新会话排队的滚轮');
    checks.push('跨会话迟到滚轮响应不清新会话的在途标志，不并发第二条');

    }
    if(!process.argv.includes('--tablet-only')) {
    // The terminal tools run against production sources; only transport and SSH output are simulated.
    await resize(390,844);await open('idle');
    await page.evaluate(()=>{window.ccbFixture.screen={seq:9,full:true,cols:40,rows:3,changed:[0,1,2],lines:{0:[[0,'$ service status',-1,-1,0]],1:[[0,'error: database unavailable',-1,-1,0]],2:[[0,'check logs',-1,-1,0]]},defaultFg:'#edf1f9',defaultBg:'#111722'};});
    await page.locator('button.session').nth(1).click();await page.locator('.term-line').nth(2).waitFor();
    const draft=page.locator('.compose-input');
    await draft.fill('  first line\n    second line');await draft.press('Enter');
    assert((await draft.inputValue()).includes('\n'),'Enter edits a new line without submitting');
    assert.equal(await page.evaluate(()=>window.ccbFixture.calls.filter(c=>c.path.endsWith('/input')).length),0);
    await click('插入文字，不按回车');
    await page.waitForFunction(()=>window.ccbFixture.calls.some(c=>c.body?.action==='insert'));
    const insertion=await page.evaluate(()=>window.ccbFixture.calls.find(c=>c.body?.action==='insert').body);
    assert(insertion.text.startsWith('  first line\n    second line'));
    await page.locator('.terminal-frame').focus();await page.keyboard.type('q');await page.keyboard.press('PageDown');
    await page.waitForFunction(()=>window.ccbFixture.calls.some(c=>c.body?.key==='page-down'));
    await click('复制当前画面');assert((await page.evaluate(()=>navigator.clipboard.readText())).includes('error: database unavailable'));
    checks.push('多行草稿保留缩进，Enter换行，插入不回车，外接键盘文字和翻页有序转发，整屏复制');
    await click('搜索终端与记录');await page.getByRole('searchbox',{name:'搜索内容'}).fill('error');await click('搜索');
    await page.locator('.search-hit').waitFor();
    await settle();
    assert.equal(await page.locator('.term-line.search-hit').count(),1,'轮询后保留终端搜索高亮');
    assert((await page.locator('.search-hit').textContent()).includes('error'));
    for(const [width,height] of [[320,568],[390,420],[667,375],[844,390]]){await resize(width,height);await fit('terminal-search-'+width);}
    await resize(390,844);await capture('phone-tui-search');
    await page.getByLabel('搜索范围',{exact:true}).selectOption('record');
    await page.getByRole('searchbox',{name:'搜索内容'}).fill('SQL');await click('搜索');
    await page.locator('.turn.search-hit').waitFor();await page.locator('.record-copy').first().click();
    assert((await page.evaluate(()=>navigator.clipboard.readText())).includes('SQL'));
    checks.push('统一搜索入口切换画面与记录，结果定位与记录复制适配短屏横屏');
    await click('关闭搜索');await click('查看终端画面');await click('搜索终端与记录');
    await page.getByRole('searchbox',{name:'搜索内容'}).fill('历史');await click('搜索');
    await page.waitForFunction(()=>document.querySelector('.terminal-frame')?.textContent.includes('历史 3'));
    assert((await page.locator('.search-hit').textContent()).includes('历史 3'));
    await capture('phone-tui-history-search');await click('关闭搜索');await click('返回实时画面');
    await click('按键板');await page.locator('.keypad-extra summary').click();await page.locator('[data-key=f10]').click();
    await page.waitForFunction(()=>window.ccbFixture.calls.some(c=>c.body?.key==='f10'));
    for(const [width,height] of [[320,568],[390,420],[667,375],[844,390]]){await resize(width,height);await fit('terminal-extra-keys-'+width);}
    await resize(390,844);await capture('phone-tui-keys');
    checks.push('历史命中精确打开对应快照，更多按键可滚动且支持F键');

    // P1 exercises native dialogs, raw file bytes and local-only reading against the shipped scripts.
    await resize(390,844);await open('idle');
    await click('新建终端会话');await page.getByRole('searchbox',{name:'搜索已保存连接'}).fill('dev.example');
    assert.equal(await page.locator('.p1-connection-list button').count(),1);await click('新建：开发服务器');
    await page.locator('.session-tabs').waitFor();
    assert.equal(await page.evaluate(()=>window.ccbFixture.calls.filter(c=>c.path==='/api/session-actions' && c.body.action==='create').length),1);
    await click('更多会话操作');await click('重命名会话');await page.getByRole('textbox',{name:'会话名称',exact:true}).fill('手机新建会话');await click('保存名称');
    await page.waitForFunction(()=>window.ccbFixture.sessions.some(item=>item.label==='手机新建会话'));
    await click('更多会话操作');await click('关闭会话');await click('确认关闭会话');await page.locator('.session-list').waitFor();
    assert.equal(await page.locator('button.session').count(),2);
    await page.evaluate(()=>{window.ccbFixture.sessions[1].connected=false;});await settle();await page.locator('button.session').nth(1).click();
    await click('更多会话操作');await click('重新连接会话');
    await page.waitForFunction(()=>window.ccbFixture.calls.some(c=>c.body?.action==='reconnect'));
    await page.waitForFunction(()=>!document.querySelector('.p1-dialog') && !history.state?.overlay);
    checks.push('P1保存连接筛选新建、改名、明确关闭和原会话重连');
    await open('idle');await page.evaluate(()=>{window.ccbFixture.sessionActionStatus=409;});
    await click('新建终端会话');await click('新建：开发服务器');await page.getByRole('button',{name:'已核对，恢复操作',exact:true}).waitFor();
    assert.equal(await page.evaluate(()=>window.ccbFixture.calls.filter(c=>c.path==='/api/session-actions').length),1,'未知结果不得自动重发或恢复');
    await click('已核对，恢复操作');
    await page.getByText('已恢复，可重新操作',{exact:true}).waitFor();
    const reconciled=await page.evaluate(()=>({calls:window.ccbFixture.calls.filter(c=>c.path==='/api/session-actions').map(c=>c.body),sessions:window.ccbFixture.sessions.length}));
    assert.equal(reconciled.calls.length,2);assert.deepEqual(reconciled.calls[1],{...reconciled.calls[0],reconcile:true});assert.equal(reconciled.sessions,2,'恢复只清阻挡，不执行新建');
    await page.evaluate(()=>{window.ccbFixture.sessionActionStatus=200;});await click('新建：开发服务器');await page.locator('.session-tabs').waitFor();
    const afterRecovery=await page.evaluate(()=>window.ccbFixture.calls.filter(c=>c.path==='/api/session-actions').map(c=>c.body));
    assert.notEqual(afterRecovery[2].operationId,afterRecovery[0].operationId);assert.equal(afterRecovery[2].reconcile,undefined);
    checks.push('P1未知结果仅在用户核对后恢复，同号reconcile不执行动作，恢复后新操作使用新号');

    await open('idle');await page.locator('button.session').nth(1).click();await draft.fill('cat');
    await click('更多会话操作');await click('查看文件');await click('目录：logs');
    assert.equal(await page.getByRole('textbox',{name:'远端目录',exact:true}).inputValue(),'/workspace/nc/logs');
    await click('上级目录');await page.waitForFunction(()=>document.querySelector('[aria-label="远端目录"]').value==='/workspace/nc' && !document.querySelector('.p1-upload').disabled);
    await page.getByLabel('上传文件或图片',{exact:true}).setInputFiles({name:'phone.png',mimeType:'image/png',buffer:Buffer.from([0,255,7,42])});
    await page.waitForFunction(()=>window.ccbFixture.uploads.length===1);
    assert.deepEqual(await page.evaluate(()=>window.ccbFixture.uploads[0]),{path:'/workspace/nc/phone.png',type:'image/png',bytes:[0,255,7,42]});
    await click("文件：a' b.txt");await click('预览文本');await page.getByLabel('文本文件预览',{exact:true}).waitFor();
    assert.equal(await page.locator('.p1-preview script').count(),0);await click('复制文件路径');
    assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),"/workspace/nc/a' b.txt");
    const downloading=page.waitForEvent('download');await click('下载文件');const downloaded=await downloading;
    assert.equal(downloaded.suggestedFilename(),"a' b.txt");await click('填入输入框');
    assert.equal(await draft.inputValue(),"cat '"+"/workspace/nc/a' b.txt".split("'").join("'\"'\"'")+"'");
    assert.equal(await page.evaluate(()=>window.ccbFixture.calls.filter(c=>c.path.endsWith('/input')).length),0);
    checks.push('P1目录往返、图片原始二进制上传、纯文本预览、浏览器下载、复制和安全引用路径填入草稿');

    await click('更多会话操作');await click('全屏阅读');
    assert.equal(await page.locator('.compose').isVisible(),false);assert.equal(await page.locator('.top').isVisible(),false);
    const frameBefore=await page.evaluate(()=>JSON.stringify(window.ccbFixture.screen || {cols:40,rows:3}));
    await click('阅读显示');await click('增大字号');
    assert.equal(await page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--mobile-terminal-font').trim()),'13px');
    assert.equal(await page.evaluate(()=>localStorage.getItem('ccBridge.mobileFontSize')),'13');
    assert.equal(await page.evaluate(()=>document.body.classList.contains('mobile-wrap')),false,'长行折行默认关闭');
    assert.equal(await page.getByRole('button',{name:'长行折行',exact:true}).getAttribute('aria-pressed'),'false');
    await click('长行折行');
    assert.equal(await page.evaluate(()=>document.body.classList.contains('mobile-wrap')),true);
    assert.equal(await page.evaluate(()=>localStorage.getItem('ccBridge.mobileWrap')),'on');
    await click('长行折行');
    assert.equal(await page.evaluate(()=>document.body.classList.contains('mobile-wrap')),false);
    assert.equal(await page.evaluate(()=>localStorage.getItem('ccBridge.mobileWrap')),'off');
    await click('关闭工具面板');
    const remoteWrites=()=>page.evaluate(()=>window.ccbFixture.calls.filter(c=>/\/(input|key|wheel)$/.test(c.path)).length);
    const writesBeforeReading=await remoteWrites();
    await page.locator('.terminal-frame').focus();await page.keyboard.type('q');await page.keyboard.press('ArrowUp');
    const touchPrevented=await page.locator('.terminal-frame').evaluate(frame=>{
      const send=(type,y)=>{const touch=new window.Touch({identifier:1,target:frame,clientX:90,clientY:y});const event=new window.TouchEvent(type,{bubbles:true,cancelable:true,touches:type==='touchend'?[]:[touch],changedTouches:[touch],targetTouches:type==='touchend'?[]:[touch]});frame.dispatchEvent(event);return event.defaultPrevented;};
      return [send('touchstart',220),send('touchmove',160),send('touchmove',70),send('touchend',70)];
    });
    assert.deepEqual(touchPrevented,[false,false,false,false],'阅读手势须保留浏览器本地滚动');
    await page.keyboard.press('Escape');assert(await draft.isVisible());await settle();
    assert.equal(await remoteWrites(),writesBeforeReading,'全屏阅读文字、方向键、触摸与退出Esc均不得写入远端');
    assert.equal(await page.evaluate(()=>JSON.stringify(window.ccbFixture.screen || {cols:40,rows:3})),frameBefore);
    assert.equal(await page.evaluate(()=>window.ccbFixture.calls.filter(c=>c.path.includes('resize')).length),0);
    checks.push('P1全屏收起输入、字号仅本地持久化且不修改远端行列，文字/方向键/触摸/Esc不转发远端');

    // 折行下的画线行必须是一条 1px 边，不能折成多行横线。jsdom 量不到高度，只能在这里量真实布局。
    // 位置放在上面「画面未被修改」那条守卫之后：这一帧是测试自己换的，不该算到产品行为里。
    // 帧带 epoch：同 seq 的重复拉取会被丢弃，「切换折行会不会重绘」于是真的在验产品行为，
    // 而不是被每 180ms 一拍的夹具重画掩盖。
    await page.evaluate(()=>{window.ccbFixture.screen={seq:99,epoch:'rule-check',full:true,cols:80,rows:3,changed:[0,1,2],
      lines:{0:[[0,'─'.repeat(80),-1,-1,0]],1:[[0,'说明文字',-1,-1,0]],2:[[0,'─'.repeat(80),-1,-1,0]]},
      defaultFg:'#edf1f9',defaultBg:'#111722',cursor:{x:9,y:1,visible:true}};});
    await page.waitForFunction(()=>document.querySelector('.reader-current')?.textContent.includes('说明文字'));
    await click('更多会话操作');await click('阅读显示');await click('长行折行');
    await page.waitForFunction(()=>document.querySelectorAll('.reader-current .term-rule').length===2);
    const ruleBoxes=await page.evaluate(()=>[...document.querySelectorAll('.reader-current .term-rule')].map(n=>({h:n.offsetHeight,w:n.offsetWidth})));
    const currentWidth=await page.evaluate(()=>document.querySelector('.reader-current').clientWidth);
    for(const box of ruleBoxes){assert(box.h<=2,'画线行必须是一条边，实际高 '+box.h+'px');assert(box.w>=currentWidth-24,'画线行要铺满屏宽，实际 '+box.w+'/'+currentWidth);}
    assert.equal(await page.locator('.reader-current .term-rule .term-line').count(),0,'画线行里不该再有可折行的文本行');
    // 关掉折行要立刻重画回原文：以前只切 body class，空闲画面上会留下 0 高的空壳，横线消失。
    await click('长行折行');
    await page.waitForFunction(()=>document.querySelectorAll('.reader-current .term-rule').length===0&&(document.querySelector('.reader-current')?.textContent||'').includes('────'));
    assert.equal(await page.evaluate(()=>document.body.classList.contains('mobile-wrap')),false);
    checks.push('折行下画线行渲染成一条边，关掉折行立即恢复原文');
    await click('关闭工具面板');

    // 「适合宽度」必须按整屏内容缩字号。默认不折行后正文行也会撑出横向滚动，只量宽行块
    // 会让纯文字画面点了没反应——这里用一屏只有正文的画面（光标落在短提示行）守这条。
    await page.evaluate(()=>{window.ccbFixture.screen={seq:100,epoch:'fit-check',full:true,cols:100,rows:2,changed:[0,1],
      lines:{0:[[0,'ABCDEFGHIJ'.repeat(9),-1,-1,0]],1:[[0,'> ',-1,-1,0]]},
      defaultFg:'#edf1f9',defaultBg:'#111722',cursor:{x:2,y:1,visible:true}};});
    await page.waitForFunction(()=>document.querySelector('.reader-current')?.textContent.includes('ABCDEFGHIJ'));
    await click('更多会话操作');await click('阅读显示');await click('适合宽度');
    await page.waitForFunction(()=>!!document.querySelector('.terminal-frame').style.fontSize);
    const fitBox=await page.evaluate(()=>{const f=document.querySelector('.terminal-frame');return {inline:f.style.fontSize,scrollWidth:f.scrollWidth,clientWidth:f.clientWidth};});
    assert(fitBox.inline,'适合宽度必须真的缩小字号');
    assert(fitBox.scrollWidth<=fitBox.clientWidth+1,'适合宽度后不能还有横向溢出：'+JSON.stringify(fitBox));
    await click('恢复可读字号');await click('关闭工具面板');
    checks.push('纯文字画面也能按整屏内容适合宽度');

    for(const colorScheme of ['light','dark'])for(const [width,height] of [[320,568],[390,420],[667,375]]) {
      await page.emulateMedia({colorScheme});await resize(width,height);await open('long');await session();
      await fit('p1-long-header-'+colorScheme+'-'+width);await click('更多会话操作');await fit('p1-menu-'+colorScheme+'-'+width);
      const header=await page.locator('.p1-header').boundingBox();
      await page.locator('.p1-body').evaluate(e=>{e.scrollTop=e.scrollHeight;});
      assert.deepEqual(await page.locator('.p1-header').boundingBox(),header,'P1弹层内容滚动时标题和关闭入口固定');
      await click('查看文件');await page.locator('.p1-file-list button').last().waitFor();await fit('p1-files-'+colorScheme+'-'+width);
      await page.locator('.p1-file-list button').last().scrollIntoViewIfNeeded();
      assert(await page.locator('.p1-file-list button').last().evaluate(e=>{const r=e.getBoundingClientRect(),p=e.closest('.p1-body').getBoundingClientRect();return r.top>=p.top-1&&r.bottom<=p.bottom+1;}),'短屏仍能滚动访问最后文件');
      await click("文件：a' b.txt");await click('预览文本');await page.getByLabel('文本文件预览',{exact:true}).waitFor();await fit('p1-preview-'+colorScheme+'-'+width);
      if(width===390)await capture('phone-p1-files-'+colorScheme);
      await click('关闭工具面板');await click('更多会话操作');await click('阅读显示');await fit('p1-font-'+colorScheme+'-'+width);
      await click('恢复默认字号');await click('关闭工具面板');await click('更多会话操作');await click('全屏阅读');await fit('p1-reading-'+colorScheme+'-'+width);
      if(width===320&&colorScheme==='dark')await capture('phone-p1-reading');await click('退出全屏阅读');
    }
    await resize(390,844);await open('readonly');
    assert(await page.getByRole('button',{name:'新建终端会话',exact:true}).isDisabled());await session();await click('更多会话操作');
    assert(await page.getByRole('button',{name:'重命名会话',exact:true}).isDisabled());assert(await page.getByRole('button',{name:'关闭会话',exact:true}).isDisabled());
    await click('查看文件');assert(await page.getByLabel('上传文件或图片',{exact:true}).isDisabled());await click("文件：a' b.txt");
    assert(await page.getByRole('button',{name:'填入输入框',exact:true}).isDisabled());assert(!(await page.getByRole('button',{name:'下载文件',exact:true}).isDisabled()));await click('关闭工具面板');
    checks.push('P1深浅主题×320竖屏/390短屏/667横屏的长标题、工具弹层、文件滚动、预览、字号和全屏布局；只读权限');

    // P2 consumes the production activity journal shape. Browser permission and OS delivery stay simulated.
    await page.addInitScript(()=>{
      if(!location.search.includes('scenario=activity'))return;
      const test=window.ccbNotificationTest={requests:0,registrations:0,shown:[]};
      const notification={permission:'default',requestPermission:async()=>{test.requests++;notification.permission='granted';return 'granted';}};
      const ready={showNotification:async(title,options)=>{test.shown.push({title,options});},getNotifications:async()=>[]};
      const worker=new window.EventTarget();worker.register=async()=>{test.registrations++;return ready;};worker.ready=Promise.resolve(ready);
      Object.defineProperty(window,'Notification',{configurable:true,value:notification});Object.defineProperty(navigator,'serviceWorker',{configurable:true,value:worker});
    });
    const emitActivities=async(events)=>{
      await page.evaluate(events=>{const f=window.ccbFixture;for(const item of events){f.activity.events.push({id:++f.activity.cursor,at:Date.now(),...item});}},events);
      await settle();
    };
    const sampleActivity=[{sessionId:'t1',kind:'approval',label:'等待审批的部署任务'},{sessionId:'t2',kind:'completed',label:'服务检查已完成'},{sessionId:'t2',kind:'disconnected',label:'开发终端已断开'}];
    await resize(390,844);await open('activity');
    assert.equal(await page.getByRole('button',{name:'任务提醒，0条未读',exact:true}).count(),1);
    await emitActivities(sampleActivity);await page.getByRole('button',{name:'任务提醒，3条未读',exact:true}).waitFor();
    assert(await page.getByLabel('新任务提醒',{exact:true}).isVisible());await fit('p2-toast');
    assert.deepEqual(await page.evaluate(()=>({requests:window.ccbNotificationTest.requests,registrations:window.ccbNotificationTest.registrations})),{requests:0,registrations:0});
    await click('任务提醒，3条未读');await page.getByRole('heading',{name:'任务提醒',exact:true}).waitFor();
    assert.equal(await page.locator('.p2-event').count(),3);await page.locator('.p2-event').filter({hasText:'等待审批的部署任务'}).click();
    await page.locator('#approval-title').waitFor();
    assert.equal(await page.evaluate(()=>window.ccbFixture.calls.filter(c=>c.method==='POST').length),0,'提醒点击仅导航，不发送审批或终端写操作');
    await click('返回会话列表');await click('任务提醒，2条未读');await click('全部标为已读');await click('关闭提醒');
    assert.equal(await page.getByRole('button',{name:'任务提醒，0条未读',exact:true}).count(),1);
    await click('任务提醒，0条未读');await page.evaluate(()=>{window.ccbFixture.sessions[0].agent={state:'working',kind:null,msg:null};});
    await page.locator('.p2-event').filter({hasText:'等待审批的部署任务'}).click();await page.locator('.terminal-frame').waitFor();assert.equal(await page.locator('#approval-title').count(),0);
    checks.push('P2首轮不补报、增量三类事件页内提示/未读数、审批提醒仅导航、全已读、过期审批回到当前画面');

    await open('activity');await emitActivities(sampleActivity);await click('任务提醒，3条未读');
    await page.evaluate(()=>{window.ccbFixture.offline=true;});await settle();
    await page.locator('.p2-event').filter({hasText:'服务检查已完成'}).click();await page.getByText('连接恢复后可进入会话，提醒已保留。',{exact:true}).waitFor();
    assert(await page.locator('.session-list').isVisible());assert(await page.locator('.p2-dialog').isVisible());
    await open('activity');await emitActivities(sampleActivity);await click('任务提醒，3条未读');
    await page.evaluate(()=>{window.ccbFixture.sessions=window.ccbFixture.sessions.filter(s=>s.id!=='t2');});
    await page.locator('.p2-event').filter({hasText:'服务检查已完成'}).click();await page.getByText('这个会话已关闭，提醒保留供核对。',{exact:true}).waitFor();
    assert(await page.locator('.session-list').isVisible());assert.equal(await page.evaluate(()=>window.ccbFixture.calls.filter(c=>c.method==='POST').length),0);
    checks.push('P2离线或会话已删除时保留提醒与说明，不跳转、不执行远端操作');

    await open('activity');await click('任务提醒，0条未读');await click('开启系统通知');
    await page.getByRole('button',{name:'关闭系统通知',exact:true}).waitFor();
    await emitActivities([{sessionId:'t1',kind:'approval',label:'private command --token '+('mb_'+'a'.repeat(64))}]);
    await page.waitForFunction(()=>window.ccbNotificationTest.shown.length===1);
    const systemResult=await page.evaluate(()=>window.ccbNotificationTest);
    assert.equal(systemResult.requests,1);assert.equal(systemResult.registrations,1);
    assert(!JSON.stringify(systemResult.shown).includes('private'));assert(!JSON.stringify(systemResult.shown).includes('mb_'));
    assert.deepEqual(systemResult.shown[0].options.data,{sessionId:'t1'});await click('关闭系统通知');await click('关闭提醒');
    const workerResponse=await context.request.get(base+'mobile-notifications-sw.js');
    assert(workerResponse.headers()['content-type'].startsWith('application/javascript'));assert.equal(workerResponse.headers()['cache-control'],'no-store');assert.equal(await workerResponse.text(),notificationWorker);
    checks.push('P2仅主动请求系统通知，SW通知只携会话ID且不泄露label/命令/token，生产worker静态路由类型与缓存正确');

    for(const colorScheme of ['light','dark'])for(const [width,height] of [[320,568],[390,420],[667,375]]) {
      await page.emulateMedia({colorScheme});await resize(width,height);await open('activity');
      await emitActivities(Array.from({length:15},(_,i)=>({sessionId:i%2?'t1':'t2',kind:i%3===0?'approval':i%3===1?'completed':'disconnected',label:'核对本次服务部署与数据库迁移结果 '+(i+1)})));
      await page.getByRole('button',{name:'任务提醒，15条未读',exact:true}).waitFor();await fit('p2-toast-'+colorScheme+'-'+width);
      await click('任务提醒，15条未读');await fit('p2-dialog-'+colorScheme+'-'+width);
      const top=await page.locator('.p2-dialog .p1-header').boundingBox();
      await page.locator('.p2-body').evaluate(e=>{e.scrollTop=e.scrollHeight;});assert.deepEqual(await page.locator('.p2-dialog .p1-header').boundingBox(),top);
      assert(await page.evaluate(()=>{const host=document.querySelector('.p2-body'),button=host?.querySelector('.p2-setting button');if(!host||!button)return false;const r=button.getBoundingClientRect(),p=host.getBoundingClientRect();return r.top>=p.top-1&&r.bottom<=p.bottom+1;}),'短屏可滚动访问通知设置');
      await page.locator('.p2-body').evaluate(e=>{e.scrollTop=0;});
      if(width===390)await capture('phone-p2-reminders-'+colorScheme);await click('关闭提醒');
    }
    checks.push('P2深浅主题×320竖屏/390短屏/667横屏，长提醒列表单独滚动、标题关闭固定、通知设置可达');
    }

    if(!process.argv.includes('--appearance-only')) await checkTabletWeb({page,open,session,click,fit,capture,checks,settle});
    if(!process.argv.includes('--tablet-only')) {
    // Exercise the real settings rather than injecting root attributes: persistence and CSS must agree.
    await resize(390,844);await page.emulateMedia({colorScheme:'light'});
    const appearances=[];
    for(const material of ['柔光玻璃','经典'])for(const mode of ['浅色','深色']) {
      await open();await click('查看当前连接');
      await page.getByRole('group',{name:'界面材质'}).getByRole('button',{name:material,exact:true}).click();
      await page.getByRole('group',{name:'明暗模式'}).getByRole('button',{name:mode,exact:true}).click();
      await page.reload();await page.locator('.session-list').waitFor({state:'attached'});
      if(await page.locator('.device-page').isVisible())await click('返回会话列表');
      await page.locator('.session-list').waitFor();
      const actual=await page.evaluate(()=>({material:document.documentElement.dataset.mobileMaterial,mode:document.documentElement.dataset.mobileMode,ink:getComputedStyle(document.documentElement).getPropertyValue('--ink').trim(),surface:getComputedStyle(document.querySelector('.session-list')).backgroundImage,blur:getComputedStyle(document.querySelector('.top')).backdropFilter,height:document.querySelector('.top').getBoundingClientRect().height}));
      assert.equal(actual.material,material==='经典'?'classic':'glass');assert.equal(actual.mode,mode==='浅色'?'light':'dark');
      assert.equal(actual.surface!=='none',material==='柔光玻璃');assert.equal(actual.blur==='none',material==='经典');
      appearances.push(actual);await capture('appearance-'+actual.material+'-'+actual.mode);
    }
    assert.equal(new Set(appearances.map(a=>a.height)).size,1,'材质和明暗切换不能移动操作栏');
    await click('查看当前连接');
    await page.getByRole('group',{name:'界面材质'}).getByRole('button',{name:'柔光玻璃',exact:true}).click();
    await page.getByRole('group',{name:'明暗模式'}).getByRole('button',{name:'自动',exact:true}).click();
    const ink=()=>page.evaluate(()=>getComputedStyle(document.documentElement).getPropertyValue('--ink').trim());
    assert.equal(await ink(),appearances[0].ink,'自动模式使用系统浅色');
    await page.emulateMedia({colorScheme:'dark'});assert.equal(await ink(),appearances[1].ink,'系统变暗时，已打开的玻璃页面也必须变暗');
    await page.emulateMedia({colorScheme:'light'});assert.equal(await ink(),appearances[0].ink,'系统变亮时恢复浅色');
    await page.emulateMedia({forcedColors:'active'});
    assert.equal(await page.locator('.top').evaluate(e=>getComputedStyle(e).backdropFilter),'none');
    assert.equal(await page.locator('.top').evaluate(e=>getComputedStyle(e).backgroundImage),'none');
    await page.emulateMedia({colorScheme:'dark'});
    assert.equal(await page.locator('.top').evaluate(e=>getComputedStyle(e).backgroundImage),'none','深色系统的高对比度也必须移除玻璃背景');
    await page.emulateMedia({forcedColors:'none'});
    checks.push('四种外观通过正式设置切换并持久化，操作位置一致，自动模式实时跟随系统，高对比度关闭玻璃滤镜');
    const motionContext=await browser.newContext({viewport:{width:390,height:844},reducedMotion:'no-preference'});
    const motionPage=await motionContext.newPage();
    motionPage.on('pageerror',error=>errors.push(error.message));
    await motionPage.addInitScript(()=>{window.ccbViewTransitionCalls=0;window.ccbMotionDirections=[];const start=document.startViewTransition;if(typeof start==='function')document.startViewTransition=function(update){window.ccbViewTransitionCalls++;return start.call(this,()=>{const result=update();window.ccbMotionDirections.push(document.querySelector('.screen')?.getAttribute('data-motion-direction'));return result;});};});
    await motionPage.goto(base+'?scenario=connected');await motionPage.locator('.session-list').waitFor();
    await motionPage.waitForTimeout(340);
    const supportsViewTransitions=await motionPage.evaluate(()=>typeof document.startViewTransition==='function');
    await motionPage.evaluate(()=>{window.ccbViewTransitionCalls=0;window.ccbMotionDirections=[];});
    await motionPage.locator('button.session').first().click();
    await motionPage.locator('.session-tabs').waitFor();
    await motionPage.waitForTimeout(340);
    await motionPage.locator('.compose-input').focus();
    const keyToggle=motionPage.locator('.keytoggle');
    const pressTransition=await keyToggle.evaluate(e=>getComputedStyle(e).transitionProperty.split(',').map(x=>x.trim()));
    assert(pressTransition.includes('transform'),'the press transition must retain its scale animation');
    const toggleBox=await keyToggle.boundingBox();
    await motionPage.mouse.move(toggleBox.x+toggleBox.width/2,toggleBox.y+toggleBox.height/2);await motionPage.mouse.down();
    const pressedTransform=await keyToggle.evaluate(e=>getComputedStyle(e).transform);await motionPage.mouse.up();
    assert.notEqual(pressedTransform,'none','pressing the key control applies scale feedback');
    const forwardMotion=await motionPage.evaluate(()=>({enter:window.ccbMotionDirections[window.ccbMotionDirections.length-1],screens:document.querySelectorAll('.screen').length,exits:document.querySelectorAll('.screen.motion-exit').length,transitions:window.ccbViewTransitionCalls}));
    assert.equal(forwardMotion.enter,'forward');assert.equal(forwardMotion.screens,1,'the outgoing screen must leave the interactive DOM immediately');assert.equal(forwardMotion.exits,0);
    assert.equal(forwardMotion.transitions,supportsViewTransitions?1:0,'supported browsers animate the outgoing snapshot');
    await motionPage.getByRole('button',{name:'返回会话列表'}).click();
    await motionPage.waitForFunction(()=>window.ccbMotionDirections.includes('back'));
    const reverseMotion=await motionPage.evaluate(()=>({enter:window.ccbMotionDirections[window.ccbMotionDirections.length-1],screens:document.querySelectorAll('.screen').length,transitions:window.ccbViewTransitionCalls}));
    assert.equal(reverseMotion.enter,'back');assert.equal(reverseMotion.screens,1);
    assert.equal(reverseMotion.transitions,supportsViewTransitions?2:0,'back navigation also animates the outgoing snapshot when supported');
    await motionPage.waitForTimeout(340);assert.equal(await motionPage.locator('.screen').count(),1);
    await motionContext.close();
    checks.push('按钮保留按压缩放，页面进退场方向一致，视图快照离场不残留旧 DOM');
    const workerPage=await context.newPage();workerPage.on('pageerror',error=>errors.push(error.stack || error.message));
    await workerPage.goto(base+'?scenario=idle');await workerPage.locator('.session-list').waitFor();
    const workerState=await workerPage.evaluate(async()=>{
      const registered=await navigator.serviceWorker.register('/mobile-notifications-sw.js',{scope:'/'});
      const active=await Promise.race([navigator.serviceWorker.ready,new Promise((_,reject)=>window.setTimeout(()=>reject(new Error('worker activation timeout')),10000))]);
      const result={scriptURL:active.active.scriptURL,scope:active.scope};await registered.unregister();return result;
    });
    assert.equal(workerState.scriptURL,base+'mobile-notifications-sw.js');assert.equal(workerState.scope,base);await workerPage.close();
    checks.push('P2真实service worker在生产CSP与JS路由下注册并激活，无系统通知权限申请');
    }
    await checkMobileRecovery({page,open,click,settle,fit,capture,checks});
    }
    assert.deepEqual(errors,[],'browser script errors');assert.deepEqual(requests,[],'unexpected external requests');
    assert.deepEqual(fitIssues,[],'layout bounds or scroll ownership errors');
    console.log(JSON.stringify({passed:true,groups:checks.length,checks,layoutCases,output},null,2));
  } catch(error) {
    console.error('FAILED: mobile browser acceptance',error.message);
    await capture('failed');throw error;
  } finally {
    await writeFile(path.join(output,'report.json'),JSON.stringify({source:'production mobile web with isolated simulated API',engine,checks,layoutCases,errors,requests,fitIssues},null,2));
    await browser.close();await new Promise(resolve=>server.close(resolve));
  }
}
