import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {storageHost} from './hubspot-fake-server.mjs';
import {email,repo,eventually} from './hubspot-harness.mjs';

/** Installed Google Chrome first (explicit path, then the standard system locations), Playwright's
 * bundled Chromium only as the last fallback. Nothing is downloaded. */
export function chromeCandidates(env=process.env) {
 return [env.LIFEWOOD_SMOKE_BROWSER,
  ...[env.PROGRAMFILES||env.ProgramFiles,env['PROGRAMFILES(X86)']||env['ProgramFiles(x86)'],env.LOCALAPPDATA].filter(Boolean).map(base=>join(base,'Google','Chrome','Application','chrome.exe')),
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe','/usr/bin/google-chrome','/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean);
}
export async function browserTools(env=process.env) {
 const require=createRequire(import.meta.url);let modulePath=env.LIFEWOOD_SMOKE_PLAYWRIGHT;
 if(!modulePath)for(const name of ['playwright','playwright-core']){try{modulePath=require.resolve(name);break;}catch{/* next installed package */}}
 assert.ok(modulePath,'Set LIFEWOOD_SMOKE_PLAYWRIGHT to an installed Playwright entry point');
 // playwright-core/index.js is CommonJS: its API is on `default` when imported from ESM.
 const playwright=await import(pathToFileURL(modulePath).href),chromium=playwright.chromium??playwright.default?.chromium;
 assert.ok(chromium,'The Playwright entry point does not expose chromium');
 const chrome=chromeCandidates(env).find(path=>existsSync(path));
 const executablePath=chrome??[chromium.executablePath()].find(path=>path&&existsSync(path));
 assert.ok(executablePath,'Set LIFEWOOD_SMOKE_BROWSER to an installed Google Chrome executable');
 return {chromium,executablePath,brand:/google[\\/ ]chrome/i.test(executablePath)?'Google Chrome':'Chromium'};
}

/** Explicit opt-in only. Fixed metadata GET routes; never forward any browser/API request upstream. */
export async function optionalLiveReadonly(enabled,env=process.env,send=fetch) {
 if(!enabled)return {enabled:false};
 assert.ok(env.HUBSPOT_UAT_API_KEY_FILE&&isAbsolute(env.HUBSPOT_UAT_API_KEY_FILE),'Explicit absolute HUBSPOT_UAT_API_KEY_FILE required');
 assert.match(env.HUBSPOT_PORTAL_ID||'',/^\d+$/,'Explicit expected portal required');
 const token=readFileSync(env.HUBSPOT_UAT_API_KEY_FILE,'utf8').trim();assert.ok(token,'Empty credential file');
 const get=async path=>{
  const response=await send('https://api.hubapi.com'+path,{method:'GET',headers:{authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(15000)});
  assert.equal(response.status,200,'Readonly metadata lookup failed');return response.json();
 };
 const identity=await get('/account-info/v3/details');assert.equal(String(identity.portalId),env.HUBSPOT_PORTAL_ID,'Portal mismatch');
 const schema=await get('/crm/v3/properties/tickets');assert.ok(Array.isArray(schema.results));
 return {enabled:true,metadataRequests:2,propertyCount:schema.results.length,writes:0};
}

const leakPattern=/(?:video_generation|structured_fallback|original_content|hubspot:ticket|remote_ticket_missing|verify_completion_receipt|paused_scope_mismatch|unmapped_language|pending_review|2539430644|HUBSPOT_[A-Z_]+|\[object Object\]|undefined|NaN)/;

export async function browserLifecycle(h) {
 const {chromium,executablePath,brand}=await browserTools();
 const browser=await chromium.launch({executablePath,headless:true});
 h.report.browser={brand,executablePath,version:browser.version()};
 const contexts=[],pages={},errors=[],external=[],mutations=[],dialogs=[];
 h.report.screenshots=[];
 /** Viewport screenshots: fixed navigation stays where the user sees it instead of being painted
  * over a stitched full-page image. A target scrolls the region of interest into view first. */
 async function shot(page,name,target) {
  if(target)await target.scrollIntoViewIfNeeded();
  // Settle fonts and every running CSS transition/animation (a viewport change slides the
  // navigation drawer); a mid-transition frame would show overlapping, half-transparent layers.
  await page.evaluate(async()=>{await document.fonts.ready;await Promise.all(document.getAnimations().map(animation=>animation.finished.catch(()=>null)));});
  await page.waitForTimeout(100);
  const result=await page.evaluate(pattern=>({overflow:document.documentElement.scrollWidth>innerWidth+1,
   leaked:new RegExp(pattern).exec(document.body.innerText)?.[0]??null}),leakPattern.source);
  assert.equal(result.overflow,false,'Horizontal overflow: '+name);assert.equal(result.leaked,null,'Internal label: '+name);
  await page.screenshot({path:join(h.artifacts,name+'.png'),fullPage:false});h.report.screenshots.push(name+'.png');
 }
 async function open(role) {
  const context=await browser.newContext({viewport:{width:1440,height:900},serviceWorkers:'block'});contexts.push(context);
  await context.route('**/*',async route=>{
   const request=route.request(),url=new URL(request.url());
   if(url.origin===h.origin)return route.continue();
   if(storageHost(url)){
    const headers={};const original=request.headers();if(original['x-amz-checksum-sha256'])headers['x-amz-checksum-sha256']=original['x-amz-checksum-sha256'];
    const response=await fetch(h.fake.origin+'/storage/browser?url='+encodeURIComponent(url.href),{method:request.method(),headers,body:request.postDataBuffer()||undefined,redirect:'error'});
    return route.fulfill({status:response.status,headers:Object.fromEntries(response.headers),body:Buffer.from(await response.arrayBuffer())});
   }
   if(['data:','blob:'].includes(url.protocol))return route.continue();
   external.push(url.hostname);return route.abort('blockedbyclient');
  });
  const page=await context.newPage();pages[role]=page;page.on('pageerror',()=>errors.push(role));
  page.on('dialog',dialog=>{dialogs.push({role,message:dialog.message()});void dialog.accept();});
  page.on('response',response=>{const req=response.request();if(req.url().endsWith('/api/workflow')&&req.method()==='POST'&&response.status()===200){try{mutations.push(req.postDataJSON().action);}catch{/* invalid request counted by later assertions */}}});
  await page.goto(h.origin);await page.locator('input[type="email"]').fill(email(role));await page.locator('input[type="password"]').fill(h.password);
  await page.locator('button.login-submit').click();await page.locator('button.profile').waitFor({timeout:30000});return page;
 }
 // A fresh navigation mints a new tab proof and signs the tab out (lib/tab-session.ts); only a
 // reload restores the session, so change the address in place and reload.
 const nav=async(page,path)=>{await page.evaluate(next=>history.replaceState(null,'',next),path);await page.reload();await page.locator('button.profile').waitFor({timeout:30000});};
 const status=async id=>(await h.rows('SELECT status FROM language_projects WHERE id=?',[id]))[0].status;
 try {
  h.step('Chrome PM intake sync');
  const pm=await open('pm');
  h.report.browser.userAgentBrands=await pm.evaluate(()=>navigator.userAgentData?.brands?.map(item=>item.brand).filter(name=>!/not.?a.?brand/i.test(name))??[]);
  if(brand==='Google Chrome')assert.ok(h.report.browser.userAgentBrands.includes('Google Chrome'),'The launched browser must identify as Google Chrome');
  await nav(pm,'/?view=projects&section=intake');
  await pm.getByRole('button',{name:/同步 HubSpot 工单|Sync HubSpot tickets/}).click();
  const request=await eventually(async()=> (await h.rows("SELECT r.* FROM project_requests r JOIN hubspot_object_links l ON l.request_id=r.id WHERE l.external_object_id='910000001'"))[0],'browser sync intake',90000);
  await pm.reload();await pm.locator('button.profile').waitFor();await pm.getByText(request.title,{exact:true}).first().waitFor();
  await shot(pm,'01-pm-intake-zh-light-1440');
  h.step('Chrome PM intake plan and accept');
  // Real intake form: edit the plan before invoking its actual submit handler.
  const intakeRow=pm.locator(".request-table tbody tr").filter({has:pm.getByRole("button",{name:"HubSpot #910000001",exact:true})});
  assert.equal(await intakeRow.count(),1);
  assert.doesNotMatch(await intakeRow.locator("td").nth(4).innerText(),/已同步|Synced|写回排队中|Writeback queued/);
  await intakeRow.getByRole("button",{name:"HubSpot #910000001",exact:true}).press("Enter");
  await pm.locator(".request-detail-modal .hs-comparison").waitFor();
  await shot(pm,"01b-pm-intake-comparison");
  const plan=pm.locator('.request-planning');await plan.waitFor();
  if(await plan.locator('.video-plan-card').count()===0)await plan.getByRole('button',{name:/添加视频|Add video/}).click();
  const card=plan.locator('.video-plan-card').first();
  await card.getByLabel(/视频名称|Video name/).fill('Aurora film');
  await card.getByLabel(/中文名称|Chinese name/).fill('极光短片');
  await card.getByLabel(/英文名称|English name/).fill('Aurora film');
  await card.getByLabel(/英语（美国）|English \(US\)/).check();
  await card.getByLabel(/该视频需求|Video brief/).fill('Create the agreed product film.');
  await plan.getByLabel(/项目执行截止日期|Project delivery due date/).fill(request.due_date);
  await pm.getByRole('button',{name:/受理需求并创建项目与视频任务|Accept & create project and video tasks/}).click();
  const accept=pm.locator('.request-decision-modal');await accept.locator('.hs-accept').waitFor();
  const whole=accept.getByLabel(/整项目|Whole project/);if(await whole.count())await whole.check();
  await shot(pm,'02-pm-accept-scope-zh-light-1440');await accept.getByRole('button',{name:/^确认受理$|^Confirm acceptance$/}).click();
  await accept.waitFor({state:'hidden'});
  const [link]=await h.rows('SELECT * FROM hubspot_object_links WHERE request_id=?',[request.id]);assert.ok(link.project_id);
  const tasks=await h.rows('SELECT * FROM language_projects WHERE project_id=?',[link.project_id]);assert.equal(tasks.length,1);const task=tasks[0];
  h.step('Chrome PM assignment');
  await nav(pm,`/projects/${link.project_id}`);
  await pm.getByRole('button',{name:/^分配人员$|^Assign team$/}).first().click();
  const assignment=pm.getByRole('dialog').last();
  for(const role of ['editor','qc']){
   await assignment.locator(`.select-control:has(option[value="${email(role)}"])`).getByRole('combobox').click();
   await pm.getByRole('option',{name:new RegExp('Aurora '+role)}).click();
  }
  // A first assignment saves in one step (094425a): there is no review step before the confirmation.
  await assignment.getByRole('button',{name:/确认分配并生效|Confirm assignment/}).click();
  // The confirmed assignment closes its own dialog; there is no separate "Done" step.
  await eventually(async()=>(await h.rows('SELECT editor_email,reviewer_email FROM language_projects WHERE id=?',[task.id]))[0].reviewer_email===email('qc'),'assignment saved');
  assert.equal((await h.rows('SELECT editor_email FROM language_projects WHERE id=?',[task.id]))[0].editor_email,email('editor'));
  await pm.getByText('Aurora editor',{exact:true}).first().waitFor();
  h.check('Chrome PM intake scope, task decomposition and assignment');
  h.step('Chrome editor upload and submission');
  const editor=await open('editor');await nav(editor,`/projects/${link.project_id}?language=${task.id}`);
  await editor.getByRole('button',{name:/^上传成片$|^Upload final$/}).click();
  const production=editor.locator('dialog.editor-prototype-drawer');
  await production.locator('.editor-final-file-actions input[type="file"]').setInputFiles(join(repo,'prototypes','phase1-review-20261204','media','v2.mp4'));
  await production.getByRole('button',{name:/开始暂存上传|Upload temporarily/}).click();
  await eventually(async()=> (await h.rows("SELECT id FROM production_staged_files WHERE language_project_id=? AND state='ready'",[task.id])).length,'browser staged final',120000);
  // The upload result notice must sit fully inside the drawer border.
  const notice=production.locator(':scope > .production-result');await notice.waitFor();
  const noticeInside=async width=>{
   const [drawerBox,noticeBox]=await Promise.all([production.boundingBox(),notice.boundingBox()]);
   assert.ok(noticeBox.x>=drawerBox.x+8&&noticeBox.x+noticeBox.width<=drawerBox.x+drawerBox.width-8,`Upload notice must stay inside the drawer at ${width}px (${Math.round(noticeBox.x)}-${Math.round(noticeBox.x+noticeBox.width)} in ${Math.round(drawerBox.x)}-${Math.round(drawerBox.x+drawerBox.width)})`);
   assert.ok(drawerBox.x>=0&&drawerBox.x+drawerBox.width<=width+1,`Upload drawer must fit the ${width}px viewport`);
   return {drawer:[Math.round(drawerBox.x),Math.round(drawerBox.x+drawerBox.width)],notice:[Math.round(noticeBox.x),Math.round(noticeBox.x+noticeBox.width)]};
  };
  h.report.uploadNotice={'1440':await noticeInside(1440)};
  await production.getByLabel(/本次提交说明|Submission notes/).first().fill('Ready for quality review');
  await production.locator('.production-confirm-materials input').check();
  await shot(editor,'03-editor-final-zh-light-1440');
  // Narrow screen: the open drawer and its notice still fit, then continue at desktop width.
  await editor.setViewportSize({width:390,height:844});
  await editor.evaluate(()=>Promise.all(document.getAnimations().map(animation=>animation.finished.catch(()=>null))));
  h.report.uploadNotice['390']=await noticeInside(390);
  await shot(editor,'03b-editor-final-zh-light-390',notice);
  await editor.setViewportSize({width:1440,height:900});
  await production.getByRole('button',{name:/确认资料并提交质检|Confirm materials and submit for review/}).click();
  await eventually(async()=>await status(task.id)==='待质检','browser final submission');
  h.check('Chrome direct upload and production submission');
  h.step('Chrome QC checklist and approval');
  const qc=await open('qc');await nav(qc,'/?view=quality');
  await qc.locator('.quality-checklist-detailed').waitFor();
  await shot(qc,'04a-qc-player-zh-light-1440');
  const passing=qc.locator('.quality-checklist-detailed button[aria-label$="：通过"],.quality-checklist-detailed button[aria-label$="：Pass"]');
  assert.equal(await passing.count(),8,'All quality checklist decisions are present');for(const button of await passing.all())await button.click();
  await shot(qc,'04b-qc-checklist-zh-light-1440',qc.locator('.quality-checklist-detailed'));
  const approve=qc.getByRole('button',{name:/通过并生成报告|Approve and generate report/});
  await shot(qc,'04c-qc-approve-zh-light-1440',approve);
  await approve.click();
  await eventually(async()=>await status(task.id)==='待客户预览','browser QC approval');h.check('Chrome quality approval and generated report');
  h.step('Chrome sales confirmation and HubSpot close');
  await h.setMode('controlled_bidirectional');
  const sales=await open('sales');await nav(sales,'/?view=previews');
  await sales.getByRole('button',{name:/提交结论|Submit decision/}).first().click();
  const actions=sales.locator('.sales-final-actions');await actions.waitFor();
  const close=actions.locator('.hs-close');await close.waitFor();
  await close.getByText(/确认客户通过时同步结单至 HubSpot（Completed）|Close the ticket in HubSpot \(Completed\) on customer approval/).waitFor();
  const statusSelect=close.locator('select');
  assert.equal(await statusSelect.inputValue(),'','Acceptance status starts unchosen');
  assert.deepEqual(await statusSelect.locator('option').evaluateAll(options=>options.map(option=>option.value)),['','Accepted'],'Customer approval offers only Accepted');
  await shot(sales,'05a-sales-close-card-zh-light-1440',close);
  const dialogsBefore=dialogs.length;
  await actions.getByRole('button',{name:/确认客户通过|Confirm customer approval/}).click();
  await close.getByText(/请选择验收状态|Choose an acceptance status/).waitFor();
  assert.equal(await statusSelect.getAttribute('aria-invalid'),'true');
  assert.equal(dialogs.length,dialogsBefore,'An unchosen status blocks before any confirmation prompt');
  assert.equal(await sales.locator('.sales-confirm-strip').count(),0,'An unchosen status never reaches the confirmation');
  assert.equal(await status(task.id),'待客户预览');assert.equal(mutations.includes('sales.customer_feedback'),false);
  await shot(sales,'05b-sales-status-required-zh-light-1440',close);
  await statusSelect.selectOption('Accepted');
  // The chosen bilingual label must be fully readable inside the select (no clipping).
  const clipped=await statusSelect.evaluate(select=>{const probe=document.createElement('span'),style=getComputedStyle(select);probe.style.cssText=`position:absolute;visibility:hidden;white-space:nowrap;font:${style.font}`;probe.textContent=select.selectedOptions[0].textContent;document.body.append(probe);const need=probe.offsetWidth+parseFloat(style.paddingLeft)+parseFloat(style.paddingRight);probe.remove();return need>select.clientWidth+1;});
  assert.equal(clipped,false,'Acceptance status label is clipped');
  await shot(sales,'05c-sales-accepted-zh-light-1440',close);
  await actions.getByRole('button',{name:/确认客户通过|Confirm customer approval/}).click();
  // The confirmation is a strip inside the form (30a0bb8), not a browser prompt: it states the HubSpot write and is confirmed there.
  const strip=sales.locator('.sales-confirm-strip');await strip.waitFor();
  assert.match(await strip.innerText(),/HubSpot/,'The confirmation states the HubSpot Completed write');
  assert.equal(dialogs.length,dialogsBefore,'The confirmation is not a browser prompt');
  assert.equal(await status(task.id),'待客户预览');assert.equal(mutations.includes('sales.customer_feedback'),false);
  await strip.getByRole('button',{name:/^确认提交$|^Confirm and submit$/}).click();
  await eventually(async()=>await status(task.id)==='已交付','browser delivery');
  assert.equal((await h.rows('SELECT sequence_no FROM hubspot_sync_jobs WHERE link_id=?',[link.id])).length,1,
   'HUBSPOT_CUSTOMER_CONFIRMATION_NO_OUTBOX: no state injection or API bypass is allowed to hide the ordinary-ticket completion gap');
  await eventually(async()=> (await h.rows("SELECT state FROM hubspot_sync_jobs WHERE link_id=? ORDER BY sequence_no DESC LIMIT 1",[link.id]))[0]?.state==='applied','browser Completed writeback',120000);
  assert.equal(h.fake.writes.length,1);assert.equal(h.fake.writes[0].method,'PATCH');
  assert.equal(h.fake.writes[0].properties.hs_pipeline_stage,'4243065539');assert.equal(h.fake.writes[0].properties.acceptance_status,'Accepted');
  const result=sales.locator('dialog.operation-dialog');await result.waitFor();
  await shot(sales,'05d-sales-confirmed-zh-light-1440');
  await result.getByRole('button',{name:/^知道了$|^OK$/}).click();
  const conclusion=sales.getByRole('dialog').last();if(await conclusion.count())await conclusion.getByRole('button',{name:/^关闭$|^Close$/}).first().click();
  h.check('Chrome sales approval requires explicit Accepted and writes exactly one Completed PATCH');
  h.step('Chrome role, locale, theme and viewport sweep');
  await open('admin');
  for(const role of ['pm','sales','editor','qc','admin']){
   const page=pages[role];await nav(page,'/');await page.setViewportSize({width:1440,height:900});await shot(page,`06-${role}-zh-light-1440`);
   await page.locator('button.language-button').click();await page.getByRole('button',{name:/切换明暗主题|Toggle theme/}).click();
   await page.setViewportSize({width:1366,height:768});await shot(page,`07-${role}-en-dark-1366`);
   await page.setViewportSize({width:390,height:844});await shot(page,`08-${role}-en-dark-390`);
   if(['editor','qc','admin'].includes(role))assert.equal(await page.locator('.hs-intake,.hs-project-links,.hs-connection').count(),0,'Restricted role has no HubSpot panel');
  }
  for(const action of ['project.request.accept','quality.review','sales.customer_feedback'])assert.ok(mutations.includes(action),`Browser must issue ${action}`);
  assert.equal(errors.length,0,'Browser JS exceptions');assert.equal(external.length,0,'Browser attempted an unexpected external request');
  h.check('five roles, ZH/EN, Light/Dark, 1440/1366/390, no overflow or machine codes');
 } catch(error) {
  // Keep each open page's state at the failed step; screenshots never include credentials.
  h.report.failureScreenshots=[];
  for(const [role,page] of Object.entries(pages)){try{const name=`FAILED-${role}.png`;await page.screenshot({path:join(h.artifacts,name)});h.report.failureScreenshots.push(name);}catch{/* page already closed */}}
  throw error;
 } finally {await Promise.all(contexts.map(context=>context.close()));await browser.close();}
}
