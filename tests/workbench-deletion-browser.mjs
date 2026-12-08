// Local production UI only. All API routes, including deletion, are intercepted.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const [origin, fixture, sampleCount = '30'] = process.argv.slice(2);
assert.ok(['localhost','127.0.0.1'].includes(new URL(origin).hostname));
const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const core = JSON.parse(readFileSync(fixture, 'utf8'));
assert.equal(core.account.email, 'casey@lifewood-aigc.demo', 'Use the local synthetic PM dataset');
for (const key of ['folders','fileRecords','fileVersions']) core[key] = [];
core.scopeToken = 'test-scope';
core.coreToken = 'test';
core.filesToken = 'files';
const summary = {projects:1,tasks:0,files:0,objects:0,retainedObjects:0,reports:0,quality:0,deliveries:0,handovers:0,records:1};
const browser = await chromium.launch({executablePath:process.env.CHROME_PATH, headless:true});
try {
  const page = await browser.newPage({viewport:{width:1440,height:900},serviceWorkers:'block'});
  page.setDefaultTimeout(12000);
  let preview, posts=0, locked=false, reads=0;
  let releaseRead, readStarted, detailReads=0, syncDown=false;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== new URL(origin).origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const json = value => route.fulfill({json:value});
    if (url.pathname === '/api/session') return json({account:core.account});
    if (url.pathname === '/api/platform') {
      reads++;
      if (locked) await new Promise(resolve => {releaseRead=resolve;readStarted?.();});
      return json(core);
    }
    if (url.pathname === '/api/platform/files') {
      if (url.searchParams.get('view')==='directory') return json({folders:[],nextOffset:null});
      detailReads++;
      return json({folders:[],fileRecords:[],fileVersions:[]});
    }
    if (url.pathname === '/api/sync' && syncDown) return route.fulfill({status:503,body:''});
    if (url.pathname === '/api/sync' && url.searchParams.get('view') === 'scope') return json({
      email:core.account.email,access:core.account.access,scopeToken:core.scopeToken,
    });
    if (url.pathname === '/api/sync') return json({token:'test',coreToken:'test',filesToken:'files',scopeToken:core.scopeToken});
    if (url.pathname === '/api/business-deletion') {
      if (route.request().method() === 'GET') {
        const id=url.searchParams.get('id');
        const project=core.projects.find(p=>p.id===id);
        assert.ok(project);
        preview={target:{kind:'project',id},name:project.name,revision:1,previewHash:'a'.repeat(64),summary,available:true};
        return json(preview);
      }
      const body=route.request().postDataJSON();
      assert.equal(body.operation,'start');
      posts++;
      return json({id:body.submissionId,target:preview.target,state:'complete',completedObjects:0,totalObjects:0,summary});
    }
    return json({});
  });
  await page.addInitScript(() => {
    const original=Response.prototype.json;
    Response.prototype.json=async function(...args) {
      const body=await original.apply(this,args);
      if(this.url.includes('/api/business-deletion') && body.state==='complete') window.receiptAt=performance.now();
      return body;
    };
  });
  await page.goto(origin);
  await page.locator('form input[type=email]').fill(core.account.email);
  await page.locator('form input[type=password]').fill('local-fixture');
  await page.locator('.login-submit').click();
  await page.locator('#workspace-sidebar button').filter({hasText:/项目管理|Project management|Projects/i}).first().click();
  const row=page.locator('.pm-project-table tbody tr').first();
  const selected = row.locator('input[type=checkbox]');
  await selected.check();
  await page.locator('#workspace-sidebar button').filter({hasText:/File cent(re|er)|文件中心/i}).first().click();
  await page.getByRole('button',{name:/Browse all files|浏览全部文件/i}).click();
  const reload = page.locator('.explorer-nav-buttons').getByRole('button',{name:'↻'});
  await reload.waitFor();
  syncDown=true;
  const before=detailReads;
  const refreshed=page.waitForResponse(res=>new URL(res.url()).pathname==='/api/platform/files');
  await reload.click();
  await (await refreshed).finished();
  assert.ok(detailReads>before,'manual refresh must reload details even with sync offline');
  syncDown=false;
  await page.locator('#workspace-sidebar button').filter({hasText:/项目管理|Project management|Projects/i}).first().click();
  assert.equal(await selected.isChecked(),true,'return navigation must keep the surviving selected row');
  const samples=[];
  for(let i=0;i<Number(sampleCount);i++){
    const previousNotice=page.locator('dialog.compact-message-dialog[open]');
    if(await previousNotice.isVisible())await previousNotice.getByRole('button').last().click();
    const name=await row.locator('.pm-project-name').innerText();
    await row.getByRole('button',{name:/^(更多|More)$/}).click();
    await page.getByRole('menuitem',{name:/永久删除项目|Permanently delete project/i}).click();
    const modal=page.locator('dialog[open]');
    await modal.locator('input').waitFor();
    await modal.locator('input').fill(preview.name);
    await page.evaluate(name=>{
      window.receiptAt=undefined;window.receiptElapsed=undefined;
      const observer=new MutationObserver(()=>{
        if(window.receiptAt!==undefined && ![...document.querySelectorAll('.pm-project-name')].some(el=>el.textContent===name)){
          window.receiptElapsed=performance.now()-window.receiptAt;observer.disconnect();
        }
      });
      observer.observe(document.querySelector('.pm-project-list'),{childList:true,subtree:true,characterData:true});
    },name);
    locked=true;
    const waiting=new Promise(resolve=>{readStarted=resolve;});
    await modal.getByRole('button',{name:/确认永久删除|Confirm permanent deletion/i}).click();
    await page.waitForFunction(()=>window.receiptElapsed!==undefined);
    samples.push(await page.evaluate(()=>window.receiptElapsed));
    // A stale refresh must not restore the row even after a long delay.
    await Promise.race([waiting,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('Expected a reconciliation read')),12000);timer.unref();})]);
    if(i===0) await new Promise(resolve=>setTimeout(resolve,10000));
    const received=page.waitForResponse(res=>new URL(res.url()).pathname==='/api/platform');
    locked=false;releaseRead?.();releaseRead=undefined;
    await (await received).finished();
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.ok(!(await page.locator('.pm-project-name').allTextContents()).includes(name));
  }
  assert.equal(posts,samples.length);
  const sorted=[...samples].sort((a,b)=>a-b);
  const p95=sorted[Math.ceil(sorted.length*.95)-1];
  console.log(JSON.stringify({n:samples.length,readRequests:reads,p95Ms:p95,samplesMs:samples}));
  assert.ok(p95<=100);
} finally { await browser.close(); }
