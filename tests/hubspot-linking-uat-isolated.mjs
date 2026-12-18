// Run with Node 24 --experimental-transform-types --import ./tests/support/register.mjs, and --owned-docker.
// Many-to-one Spec round 7A, gate G6: the built application in Chrome against an owned database and the local CRM model.
// What a PM sees and does to link an AIGC project to a HubSpot Project (design §11.3–§11.5), what the other roles see, and
// that nothing new appears while the switch is off. Screenshots go to the run's artifacts folder.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {withHubSpotHarness,eventually,reportFailure,email} from './isolated/hubspot-harness.mjs';
import {insertInto} from './isolated/acceptance-data.mjs';
import {fixtureIdentity} from './isolated/hubspot-fake-server.mjs';
import {browserTools} from './isolated/hubspot-browser.mjs';

const since=new Date(Date.now()-3600000).toISOString().replace(/\.\d{3}Z$/,'Z');
const due=new Date(Date.now()+20*86400000).toISOString().slice(0,10);
const api='/api/integrations/hubspot/project-links';
// Internal labels that must never reach a page (as in the lifecycle UAT).
const leakPattern=/(?:video_generation|structured_fallback|hubspot:ticket|remote_ticket_missing|pending_review|ownership_changed|HUBSPOT_[A-Z_]+|\[object Object\]|undefined|NaN)/;

const suite=mode=>withHubSpotHarness(async h=>{
 const on=mode!=='off',crm=h.fake.crm;
 // A Project of the mapped company with seven Tickets people made, one of a company nobody mapped, one without Tickets.
 const packageB=crm.seedProject({id:'930000001',name:'Aurora package B'});
 const handMade=['920100001','920100002','920100003','920100004','920100005','920100006','920100007'];
 for(const id of handMade)crm.seedTicket({id,projectId:packageB.id,properties:{subject:'Made by hand '+id}});
 crm.seedCompany('23','Borealis Films');
 const launch=crm.seedProject({id:'930000002',name:'Borealis launch',companyId:'23'});
 const spring=crm.seedProject({id:'930000005',name:'Aurora spring campaign',stage:'Planning'});
 const now=new Date().toISOString();
 await insertInto(h.db,'clients',{id:'hs-client-2',name:'Nimbus Media',owner_email:email('sales'),status:'Active',revision:1});
 // A PM with no bind permission, and one who may link.
 await insertInto(h.db,'accounts',{id:'hs-pm3',email:email('pm3'),name:'Aurora pm3',initials:'P3',access_group:'project',status:'active',must_change_password:0,management_revision:1});
 await h.db.execute('INSERT INTO account_credentials(email,password_hash,password_salt,iterations,updated_at) SELECT ?,password_hash,password_salt,iterations,updated_at FROM account_credentials WHERE email=?',[email('pm3'),email('pm')]);
 await insertInto(h.db,'account_permissions',{id:'uat-pm3-bind',account_email:email('pm3'),permission_key:'integrations.hubspot.bind',allowed:0,updated_by:email('admin'),updated_at:now});
 await insertInto(h.db,'accounts',{id:'hs-pm2',email:email('pm2'),name:'Aurora pm2',initials:'P2',access_group:'project',status:'active',must_change_password:0,management_revision:1});
 await h.db.execute('INSERT INTO account_credentials(email,password_hash,password_salt,iterations,updated_at) SELECT ?,password_hash,password_salt,iterations,updated_at FROM account_credentials WHERE email=?',[email('pm2'),email('pm')]);
 await insertInto(h.db,'account_permissions',{id:'uat-pm2-bind',account_email:email('pm2'),permission_key:'integrations.hubspot.bind',allowed:1,updated_by:email('admin'),updated_at:now});

 h.step('worker app start, sign in and first sync');
 await h.start();
 // One session per account: the PM and Sales sign in through the browser only; these two use the routes directly.
 const actors={};for(const role of ['pm2','editor'])actors[role]=await h.login(role);
 await h.sync(actors.pm2);
 await eventually(async()=>(await h.rows("SELECT COUNT(*) n FROM hubspot_project_links WHERE origin='hubspot'"))[0].n===3,'three HubSpot Projects in the ledger',120000);
 const json=async response=>({status:response.status,body:await response.json()});
 /** A link sent through the routes by an account: the attempt is opened first, at the project's version, and the link is
  * sent for it (design §6.5). */
 const linkThrough=async(actor,linkId,projectId,body)=>{
  const operationId='uat-'+randomUUID(),{version}=(await json(await actor.send(api+'/operations?projectId='+encodeURIComponent(projectId)))).body;
  const opened=await json(await actor.send(api+'/operations',{operationId,linkId,projectIds:[projectId],versions:{[projectId]:version}}));
  assert.equal(opened.status,200,'The attempt is opened: '+JSON.stringify(opened.body));
  return json(await actor.send(api+'/'+linkId+'/bindings',{operationId,...body,projectIds:[projectId]}));
 };

 const {chromium,executablePath,brand}=await browserTools();
 const browser=await chromium.launch({executablePath,headless:true});
 h.report.browser={brand,executablePath,version:browser.version()};h.report.screenshots=[];
 const contexts=[],pages={},errors=[],external=[],dialogs=[],creates=[],summaries={},trace=[];
 async function shot(page,name) {
  await page.evaluate(async()=>{await document.fonts.ready;await Promise.all(document.getAnimations().map(animation=>animation.finished.catch(()=>null)));});
  await page.waitForTimeout(120);
  const result=await page.evaluate(pattern=>({overflow:document.documentElement.scrollWidth>innerWidth+1,leaked:new RegExp(pattern).exec(document.body.innerText)?.[0]??null}),leakPattern.source);
  assert.equal(result.overflow,false,'Horizontal overflow: '+name);assert.equal(result.leaked,null,'Internal label: '+name);
  await page.screenshot({path:join(h.artifacts,name+'.png'),fullPage:false});h.report.screenshots.push(name+'.png');
 }
 async function open(role) {
  const context=await browser.newContext({viewport:{width:1440,height:900},serviceWorkers:'block'});contexts.push(context);
  await context.route('**/*',route=>{const url=new URL(route.request().url());
   if(url.origin===h.origin||['data:','blob:'].includes(url.protocol))return route.continue();
   external.push(url.hostname);return route.abort('blockedbyclient');});
  // The confirmation after an action is on screen for about three seconds: every one that appears is recorded.
  await context.addInitScript(()=>{window.__said=[];const seen={};const read=()=>{for(const [name,inner] of [['.pm-feedback','b'],['.operation-notice','span'],['.operation-dialog','p']]){
    const node=document.querySelector(name),text=node?.querySelector(inner)?.textContent??'',was=seen[name]??{};
    if(text&&(node!==was.node||text!==was.text))window.__said.push(text);seen[name]={node,text};}};
   new MutationObserver(read).observe(document,{childList:true,subtree:true,characterData:true});});
  const page=await context.newPage();pages[role]=page;page.on('pageerror',error=>errors.push(role+': '+error.message));
  page.on('dialog',dialog=>{dialogs.push({role,message:dialog.message()});void dialog.accept();});
  page.on('response',response=>{const request=response.request();if(request.url().endsWith('/api/workflow')&&request.method()==='POST'&&response.status()===200){try{if(request.postDataJSON().action==='project.create')creates.push(role);}catch{/* not JSON */}}});
  page.on('response',response=>{const url=new URL(response.url());if(url.pathname.startsWith('/api/')&&url.pathname!=='/api/platform')trace.push(`${role} ${response.request().method()} ${url.pathname.replace('/api/integrations/hubspot','…')}${url.search?'?…':''} ${response.status()}`);});
  // The workspace data each page was served: what that account is told about HubSpot.
  page.on('response',response=>{if(new URL(response.url()).pathname==='/api/platform'&&response.status()===200)void response.json().then(body=>{if(body&&'hubspot' in body)summaries[role]={at:Date.now(),hubspot:body.hubspot};}).catch(()=>{});});
  await page.goto(h.origin);await page.locator('input[type="email"]').fill(email(role));await page.locator('input[type="password"]').fill(h.password);
  await page.locator('button.login-submit').click();await page.locator('button.profile').waitFor({timeout:30000});return page;
 }
 const nav=async(page,path)=>{await page.evaluate(next=>history.replaceState(null,'',next),path);await page.reload();await page.locator('button.profile').waitFor({timeout:30000});};
 /** The HubSpot summary a page is served on a fresh load. */
 const servedSummary=async(role,path='/?view=projects')=>{const since=Date.now();await nav(pages[role],path);return (await eventually(async()=>summaries[role]?.at>=since?summaries[role]:null,'workspace data of '+role)).hubspot;};
 const form=page=>page.locator('dialog.project-form-dialog[open]');
 const openCreate=async page=>{await page.getByRole('button',{name:/^(新增项目|Create project)$/}).first().click();await form(page).waitFor();};
 const customer=(page,id)=>form(page).locator('select[name="clientId"]').selectOption(id,{force:true});
 const picker=scope=>scope.locator('.hs-pl-field input[role="combobox"]');
 const options=scope=>scope.locator('.hs-pl-field [role="option"]');
 const confirm=page=>page.locator('dialog.hs-pl-confirm[open]');
 const chosen=scope=>scope.locator('.hs-pl-chosen');
 const next=page=>form(page).getByRole('button',{name:/^(下一步|Next)$/}).click();
 /** Steps one to three, with the videos planned later or (`film`) one video in two languages; the HubSpot field is left
  * as the test set it. */
 async function fill(page,name,{film=false,poll=true}={}) {
  await form(page).locator('input[name="name"]').fill(name);await form(page).locator('input[name="dueDate"]').fill(due);await next(page);
  await form(page).locator('textarea[name="requirements"]').fill('Localised short films for the spring launch.');await next(page);
  if(film) {
   if(await form(page).locator('.video-plan-card').count()===0)await form(page).getByRole('button',{name:/添加视频|Add video/}).click();
   const card=form(page).locator('.video-plan-card').first();
   await card.getByLabel(/视频名称|Video name/).first().fill('Aurora film');
   for(const language of [/^英语（美国）$/,/^日语$/])await card.getByLabel(language).first().check();
  } else await form(page).locator('.project-planning-toggle input').check();
  // A new project changes what its PM may see. When the page's background poll (every 1.5 s) notices that before the
  // page's own refresh does, the workspace is read again from scratch and every open form is taken away, as before
  // this round. Submitting right after a poll keeps a check on the usual path; the other path has a check of its own.
  if(poll)await page.waitForResponse(response=>new URL(response.url()).pathname==='/api/sync',{timeout:30000});
  await form(page).getByRole('button',{name:/^(确认创建项目|Create project)$/}).click();
 }
 /** Where in a value a text occurs, as paths: names the field that leaked. */
 const where=(value,needle,path='summary')=>typeof value==='string'||typeof value==='number'?String(value).includes(needle)?[path]:[]
  :value&&typeof value==='object'?Object.entries(value).flatMap(([key,item])=>[...(key.includes(needle)?[path+'{'+key+'}']:[]),...where(item,needle,Array.isArray(value)?`${path}[${key}]`:`${path}.${key}`)]).slice(0,4):[];
 const summaryOf=async actor=>(await json(await actor.send('/api/platform'))).body.hubspot;
 const projectsNamed=name=>h.rows('SELECT id FROM projects WHERE name=? AND deleted_at IS NULL',[name]);
 const bindingOf=async projectId=>(await h.rows('SELECT b.auto_ticket,l.external_project_id FROM hubspot_project_bindings b JOIN hubspot_project_links l ON l.id=b.project_link_id WHERE b.project_id=?',[projectId]))[0]??null;
 const listRow=(page,name)=>page.locator('.pm-project-table tbody tr',{hasText:name});
 const editProject=async(page,name)=>{
  await listRow(page,name).getByRole('button',{name:'更多',exact:true}).click();
  await page.getByRole('menuitem',{name:'编辑项目',exact:true}).click();
 };
 const showMoreFilters=async page=>{
  const toggle=page.getByRole('button',{name:/^更多筛选/});
  if(await toggle.getAttribute('aria-expanded')!=='true')await toggle.click();
 };
 /** Run an action and wait until the page confirms it with exactly this sentence: a confirmation shown before does not count. */
 const saying=async(page,text,action)=>{const before=(await page.evaluate(()=>window.__said)).length;await action();
  try{await eventually(async()=>(await page.evaluate(()=>window.__said)).slice(before).includes(text),'confirmation',45000);}
  catch{assert.deepEqual((await page.evaluate(()=>window.__said)).slice(before),[text],'What the page said after the action');}};
 try {
  const pm=await open('pm');
  await nav(pm,'/?view=projects');
  if(!on) {
   // Ledger mode with linking off (release 2 rolled back by its switch, design §12 and 「发布2 恢复方案.md」): no link can
   // be made, and what is linked can still be read (round 7B: the list line follows ledger mode, not the switch).
   h.step('linking off: no link can be made, reads stay');
   await openCreate(pm);await customer(pm,'hs-client');
   assert.equal(await form(pm).locator('.hs-pl-field').count(),0,'No HubSpot field in the form');
   await shot(pm,'7a-15-switch-off-create-form');
   await saying(pm,'项目已创建。',()=>fill(pm,'Aurora before the switch'));
   await listRow(pm,'Aurora before the switch').waitFor();
   assert.equal(await listRow(pm,'Aurora before the switch').locator('.pm-hubspot-line').innerText(),'未关联 HubSpot','The list still says whether a project is linked');
   await showMoreFilters(pm);
   assert.equal(await pm.locator('select[aria-label="所属 HubSpot 项目筛选"]').count(),1,'The HubSpot filter stays');
   assert.match(await pm.locator('input[aria-label="搜索项目"]').getAttribute('title'),/HubSpot 项目/);
   assert.equal(await pm.locator('.pm-list-sections').getByRole('button',{name:/HubSpot 项目/}).count(),1,'The HubSpot Projects section stays, to read');
   await editProject(pm,'Aurora before the switch');
   await pm.locator('dialog.pm-modal[open]').waitFor();
   assert.equal(await pm.locator('dialog.pm-modal[open] .hs-pl-field').count(),0,'No HubSpot field in the edit form');
   await pm.locator('dialog.pm-modal[open]').getByRole('button',{name:'取消'}).click();
   const made=await h.action(actors.pm2,'project.create',{clientId:'hs-client',name:'Aurora second PM',dueDate:due,requirements:'Plain project.',priority:'standard',planningOnly:'true',videos:'[]',languages:'[]'});
   const [row]=await h.rows('SELECT id,revision FROM hubspot_project_links WHERE external_project_id=?',[packageB.id]);
   // A link as the page sends it, for an attempt (design §6.5): the switch is what refuses it.
   const refused=await json(await actors.pm2.send(api+'/'+row.id+'/bindings',{operationId:'uat-off-'+randomUUID(),revision:Number(row.revision),projectIds:[made.projectId]}));
   assert.deepEqual([refused.status,refused.body.code],[409,'HUBSPOT_BINDING_DISABLED'],'The server refuses a link as well');
   const notOpened=await json(await actors.pm2.send(api+'/operations',{operationId:'uat-off-'+randomUUID(),linkId:row.id,projectIds:[made.projectId],versions:{[made.projectId]:0}}));
   assert.deepEqual([notOpened.status,notOpened.body.code],[409,'HUBSPOT_BINDING_DISABLED'],'Nor is an attempt to link opened');
   assert.equal((await h.rows('SELECT COUNT(*) n FROM hubspot_link_operations'))[0].n,0);
   assert.equal((await h.rows('SELECT COUNT(*) n FROM hubspot_project_bindings'))[0].n,0);
   assert.equal((await servedSummary('pm'))?.sharedBinding,undefined);
   h.check('with linking off the new-project form and the edit form offer no link and the server refuses one; the list still says which HubSpot Project a project belongs to');
   return;
  }

  if(mode==='tickets') {
   h.step('from the form to the Tickets');
   await h.setMode('controlled_bidirectional');
   const ticketsOf=projectId=>h.rows('SELECT language_project_id,external_object_id,sync_state FROM hubspot_object_links WHERE project_id=? AND language_project_id IS NOT NULL ORDER BY language_project_id',[projectId]);
   const made=(projectId,count)=>eventually(async()=>{const rows=await ticketsOf(projectId);return rows.length===count&&rows.every(row=>row.sync_state==='synced')?rows:null;},count+' Tickets of '+projectId,180000);
   // The PM, in the form: one video in two languages, linked while the project is created, automatic Tickets on.
   const linkWrites=[];
   pm.on('request',request=>{const path=new URL(request.url()).pathname;if(path.startsWith(api+'/')&&path.includes('/bindings')&&request.method()!=='GET'){
    let body=null;try{body=request.postDataJSON();}catch{/* no JSON body */}linkWrites.push({method:request.method(),body});}});
   await openCreate(pm);await customer(pm,'hs-client');
   await picker(form(pm)).click();await picker(form(pm)).fill('package');
   await options(form(pm)).filter({hasText:'Aurora package B'}).click();
   await confirm(pm).getByRole('button',{name:'确认关联'}).click();
   await chosen(form(pm)).waitFor();
   await saying(pm,'项目已创建，并已关联到 HubSpot 项目「Aurora package B」。',()=>fill(pm,'Aurora with films',{film:true}));
   const [films]=await projectsNamed('Aurora with films');
   const versions=await h.rows('SELECT id FROM language_projects WHERE project_id=? ORDER BY id',[films.id]);
   assert.equal(versions.length,2,'The form made two language versions');
   // One request carried the link and the choice: the number the form sent is the number the server counted.
   assert.deepEqual(await bindingOf(films.id),{auto_ticket:1,external_project_id:packageB.id});
   assert.deepEqual(linkWrites.map(write=>[write.method,write.body?.projectIds,write.body?.autoTicket,write.body?.confirmedCandidates,typeof write.body?.firstLink?.baselineCount,/^[0-9a-f]{64}$/.test(write.body?.firstLink?.digest ?? '')]),
    [['POST',[films.id],true,2,'number',true]],'One request made the link, with the choice, the number of Tickets shown and the first-link confirmation; nothing was written after it');
   await h.sync(actors.pm2);
   const mineTickets=await made(films.id,2);
   assert.deepEqual(mineTickets.map(row=>row.language_project_id),versions.map(row=>row.id));
   for(const row of mineTickets) {
    const write=h.fake.writes.find(w=>w.ticketId===row.external_object_id);
    assert.deepEqual([write?.kind,write?.properties.aigc_origin_key,write?.projectIds],['ticket.create','task:'+row.language_project_id,[packageB.id]]);
   }
   assert.equal(h.fake.writes.length,2,'Two Tickets, nothing else');
   // The project's own page names its HubSpot Project (R5.2).
   await nav(pm,'/projects/'+films.id);
   await pm.locator('.hs-project-name').first().waitFor({timeout:30000});
   assert.equal(await pm.locator('.hs-project-name').first().innerText(),'Aurora package B');
   await shot(pm,'7a-18-project-page-names-hubspot-project');
   // Codex review 3 (T01): counted again after the sync, the Tickets and the project's page: nothing came late.
   assert.equal(linkWrites.length,1,'The form wrote the link once, and nothing after it');
   h.check('a project made and linked in the form gets one Ticket per language version under the HubSpot Project, and its page names that Project');

   h.step('two PMs with Tickets of their own');
   const theirs=await h.action(actors.pm2,'project.create',{clientId:'hs-client',name:'Aurora second PM films',dueDate:due,requirements:'Another PM\'s films.',priority:'standard',planningOnly:'true',videos:'[]',languages:'[]'});
   const offer=(await json(await actors.pm2.send(api+'/candidates?clientId=hs-client&q='+packageB.id))).body.candidates[0];
   const linked=await linkThrough(actors.pm2,offer.id,theirs.projectId,{revision:offer.revision,autoTicket:true,confirmedCandidates:0,firstLink:null});
   assert.equal(linked.status,200);
   const film=await h.action(actors.pm2,'project.video.add',{projectId:theirs.projectId,name:'Their film',languages:'["en-US"]',brief:'Produce the agreed film',dueDate:due});
   assert.equal(film.languageIds.length,1);
   await h.sync(actors.pm2);
   const theirTickets=await made(theirs.projectId,1);
   assert.equal(h.fake.writes.length,3);
   const ids=rows=>rows.map(row=>row.external_object_id).sort();
   const salesPage=await open('sales');
   const [mine,other,sales]=[await servedSummary('pm'),await summaryOf(actors.pm2),await servedSummary('sales')];
   const own=(summary,projectId)=>summary.links.filter(link=>link.projectId===projectId).map(link=>link.ticketId).sort();
   // Each PM is given the Tickets of their own project, and nothing of the other's: not its ID, not its Tickets.
   assert.deepEqual([own(mine,films.id),own(other,theirs.projectId)],[ids(mineTickets),ids(theirTickets)]);
   for(const [who,summary,foreign] of [['pm',mine,[theirs.projectId,...ids(theirTickets)]],['pm2',other,[films.id,...ids(mineTickets)]]])
    for(const id of foreign)assert.equal(JSON.stringify(summary).includes(id),false,`${who} is not told of the other PM's ${id} (${where(summary,id).join(', ')})`);
   // The shared detail names the other project only in the read-only summary. Ticket details remain private.
   for(const [who,send,foreign,mineHere] of [['pm',path=>pm.evaluate(async url=>{const response=await fetch(url,{headers:{'x-lifewood-tab':sessionStorage.getItem('lifewood-tab-proof-v2')??''}});return {status:response.status,body:await response.json()};},path),[theirs.projectId,...ids(theirTickets)],films.id],
     ['pm2',async path=>{const response=await actors.pm2.send(path);return {status:response.status,body:await response.json()};},[films.id,...ids(mineTickets)],theirs.projectId]]) {
    const {status:detailStatus,body:detail}=await send(api+'/'+offer.id),{status:listStatus,body:list}=await send(api+'/candidates?clientId=hs-client');
    // Both were read, and the candidates do list this Project: only then does "not named" say anything.
    assert.deepEqual([detailStatus,listStatus,Array.isArray(list.candidates)],[200,200,true],who+': the HubSpot Project page and the candidates were read');
    const target=list.candidates.find(candidate=>candidate.id===offer.id);
    assert.deepEqual([target?.binding,target?.bindingCount,'ticketIds' in (target??{}),'baselineDigest' in (target??{})],['shared',2,false,false],who+': the candidates list the shared Project, with no Tickets to confirm');
    assert.deepEqual([detail.bindingCount,detail.hiddenBindingCount,(detail.visibleBindings??[]).map(b=>b.projectId)],[2,1,[mineHere]],who+': the HubSpot Project page '+JSON.stringify(detail).slice(0,300));
    const {otherBindings,...privateDetail}=detail;
    assert.deepEqual(otherBindings.map(b=>b.projectId),[foreign[0]]);
    // Design §11.13: the detail no longer reads the language versions' Tickets (they are on the project's own page).
    assert.equal('languageTickets' in detail,false);
    for(const id of foreign)assert.equal(JSON.stringify([privateDetail,list]).includes(id),false,who+' private data: '+id);
    for(const id of foreign.slice(1))assert.equal(JSON.stringify(otherBindings).includes(id),false);
   }
   // Sales signs off both projects and sees the Tickets of both, as for any project it signs off.
   assert.deepEqual([...own(sales,films.id),...own(sales,theirs.projectId)].sort(),[...ids(mineTickets),...ids(theirTickets)].sort());
   assert.equal(await salesPage.locator('.hs-pl-field, .pm-hubspot-line').count(),0);
   assert.deepEqual(errors,[],'Browser JS exceptions');assert.equal(external.length,0,'Browser attempted an unexpected external request');
   h.check('two PMs each have Tickets under one HubSpot Project: each sees only their own Ticket details');
   return;
  }
  h.step('the field waits for a customer');
  await openCreate(pm);
  assert.equal(await picker(form(pm)).isDisabled(),true);
  assert.match(await form(pm).locator('.hs-pl-field').innerText(),/所属 HubSpot 项目（选填）[\s\S]*请先选择客户。/);
  await shot(pm,'7a-01-create-no-customer');
  await customer(pm,'hs-client');
  await picker(form(pm)).click();
  await eventually(async()=>await options(form(pm)).count()===3,'three candidates');
  const offered=await options(form(pm)).allInnerTexts();
  const packageRow=offered.find(row=>row.includes('Aurora package B'));
  assert.match(packageRow,/执行中/);assert.match(packageRow,/已有工单 7 张/);assert.match(packageRow,/已关联 0 个 AIGC 项目/);assert.match(packageRow,/所有者：/);
  assert.ok(offered.some(row=>row.includes('Aurora spring campaign')&&row.includes('规划中')));
  await shot(pm,'7a-02-picker-candidates');
  await picker(form(pm)).fill('spring');
  await eventually(async()=>await options(form(pm)).count()===1,'the name narrows the list');
  await picker(form(pm)).fill('zzz');
  await form(pm).getByText('没有名称匹配的 HubSpot 项目。可输入 Project ID 直接读取。').waitFor();
  h.check('the field waits for a customer, then lists and searches that customer\'s HubSpot Projects');

  h.step('first link confirmation');
  await picker(form(pm)).fill('package');
  await eventually(async()=>(await options(form(pm)).allInnerTexts()).join('|').replace(/\s+/g,' ').match(/^Aurora package B/)&&await options(form(pm)).count()===1,'one match');
  await picker(form(pm)).press('Enter');
  await confirm(pm).waitFor();
  assert.equal(await confirm(pm).locator('h2').innerText(),'关联到「Aurora package B」');
  // 2026-12-18: each Ticket is named by its title (and language and due date where HubSpot has them).
  assert.deepEqual((await confirm(pm).locator('.hs-pl-first > .hs-pl-tickets > li').allInnerTexts()).map(item=>item.replace(/\s+/g,'')),handMade.slice(0,5).map(id=>'#'+id+'Madebyhand'+id));
  assert.equal(await confirm(pm).locator('details summary').innerText(),'其余 2 张');
  assert.match(await confirm(pm).innerText(),/以上工单本次不作处理，也不会关联到本项目。/);
  assert.equal(await confirm(pm).locator('input[type="checkbox"]').isChecked(),true,'A new project starts with automatic Tickets on');
  assert.equal(await pm.evaluate(()=>document.activeElement?.closest('dialog')?.classList.contains('hs-pl-confirm')??false),true,'Focus moves into the dialog');
  await shot(pm,'7a-03-first-link-confirm');
  await pm.keyboard.press('Escape');
  await confirm(pm).waitFor({state:'detached'});
  await form(pm).waitFor();
  assert.equal(await chosen(form(pm)).count(),0,'Escape leaves nothing chosen');
  assert.equal(await pm.evaluate(()=>document.activeElement?.getAttribute('role')),'combobox','Focus returns to the field');
  await picker(form(pm)).fill('package');
  await options(form(pm)).filter({hasText:'Aurora package B'}).click();
  await confirm(pm).getByRole('button',{name:'确认关联'}).click();
  await chosen(form(pm)).waitFor();
  assert.match(await form(pm).locator('.hs-pl-field').innerText(),/Aurora package B[\s\S]*首次关联：已有的 7 张工单不作处理。/);
  await shot(pm,'7a-04-chosen');
  assert.equal(h.fake.writes.length,0);
  h.check('a first link is confirmed in a dialog that lists the Tickets already there; Escape leaves nothing chosen');

  h.step('customer change');
  await customer(pm,'hs-client-2');
  await form(pm).getByText('已更换客户，所选的 HubSpot 项目已清空。').waitFor();
  assert.equal(await chosen(form(pm)).count(),0);
  await shot(pm,'7a-05-customer-changed');
  await picker(form(pm)).click();
  // The other customer is offered only the Project of the company nobody mapped (to be confirmed), never Aurora's.
  await eventually(async()=>await options(form(pm)).count()===1,'the other customer\'s candidates');
  assert.match(await options(form(pm)).first().innerText(),/Borealis launch/);
  await customer(pm,'hs-client');
  await picker(form(pm)).click();await picker(form(pm)).fill('package');
  await options(form(pm)).filter({hasText:'Aurora package B'}).click();
  await confirm(pm).getByRole('button',{name:'确认关联'}).click();
  await chosen(form(pm)).waitFor();
  h.check('changing the customer clears the chosen Project and says so');

  h.step('create and link');
  await saying(pm,'项目已创建，并已关联到 HubSpot 项目「Aurora package B」。',()=>fill(pm,'Aurora linked one'));
  const [one]=await projectsNamed('Aurora linked one');
  assert.ok(one);
  assert.deepEqual(await bindingOf(one.id),{auto_ticket:1,external_project_id:packageB.id});
  const [ledger]=await h.rows('SELECT binding_model,client_id,baseline_ticket_ids FROM hubspot_project_links WHERE external_project_id=?',[packageB.id]);
  assert.deepEqual([ledger.binding_model,ledger.client_id,JSON.parse(ledger.baseline_ticket_ids).length],['shared','hs-client',7]);
  // The list is read again after the link: the name appears with that read.
  await listRow(pm,'Aurora linked one').locator('.pm-hubspot-line',{hasText:'HubSpot：Aurora package B'}).waitFor({timeout:30000});
  assert.equal(await listRow(pm,'Aurora linked one').locator('.pm-hubspot-line').innerText(),'HubSpot：Aurora package B');
  await shot(pm,'7a-06-list-linked');
  assert.equal(creates.length,1);
  assert.equal(h.fake.writes.length,0,'Linking writes nothing to HubSpot');
  h.check('the project is created once and linked; the list names its HubSpot Project');

  h.step('link failure and retry');
  let refuse=true,afterForm=false;
  await pm.route('**'+api+'/*/bindings',async route=>{
   if(route.request().method()!=='POST')return route.continue();
   if(afterForm)await form(pm).waitFor({state:'detached',timeout:90000});
   return refuse?route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'HubSpot is unavailable.',code:'HUBSPOT_UNAVAILABLE'})}):route.continue();
  });
  // In the form. The background poll is held back, so the workspace is not read again and the form stays.
  let letPoll=()=>{};const pollGate=new Promise(resolve=>{letPoll=resolve;});
  await pm.route('**/api/sync*',async route=>{await pollGate;try{await route.continue();}catch{/* the page gave the request up */}});
  await openCreate(pm);await customer(pm,'hs-client');
  await picker(form(pm)).click();await picker(form(pm)).fill('package');
  const again=options(form(pm)).filter({hasText:'Aurora package B'});
  await again.waitFor();
  assert.match(await again.innerText(),/已关联 1 个 AIGC 项目/);
  await again.click();
  assert.equal(await confirm(pm).count(),0,'A Project that is already linked needs no first-link confirmation');
  await chosen(form(pm)).waitFor();
  await fill(pm,'Aurora linked two',{poll:false});
  const alert=form(pm).locator('[role="alert"]');
  await alert.getByText(/项目已创建，但尚未关联到 HubSpot 项目。/).waitFor({timeout:30000});
  const [two]=await projectsNamed('Aurora linked two');
  assert.ok(two,'The project was kept');
  assert.equal(await bindingOf(two.id),null);
  assert.match(await alert.innerText(),/暂时无法读取 HubSpot 数据，项目尚未关联。请稍后重新关联。/);
  assert.doesNotMatch(await alert.innerText(),/unavailable/i);
  await shot(pm,'7a-07-link-failed');
  refuse=false;
  await saying(pm,'项目已创建，并已关联到 HubSpot 项目「Aurora package B」。',()=>form(pm).getByRole('button',{name:'重新关联',exact:true}).click());
  letPoll();await pm.unroute('**/api/sync*');
  assert.equal((await projectsNamed('Aurora linked two')).length,1,'The retry does not create the project again');
  assert.equal(creates.length,2);
  assert.deepEqual(await bindingOf(two.id),{auto_ticket:1,external_project_id:packageB.id});
  await listRow(pm,'Aurora linked two').locator('.pm-hubspot-line',{hasText:'HubSpot：Aurora package B'}).waitFor({timeout:30000});
  h.check('a failed link keeps the project, says why in the form, and "重新关联" retries only the link');

  h.step('link failure after the workspace was read again');
  // The other path: the poll notices the new project first, the workspace is read again and the form is taken away
  // before the link fails. The page says how it ended and where to link, and the edit form links it.
  refuse=true;afterForm=true;
  let freeFailed=()=>{};const failedGate=new Promise(resolve=>{freeFailed=resolve;});
  await pm.route('**/api/platform*',async route=>{await failedGate;try{await route.continue();}catch{/* the page gave the request up */}});
  await openCreate(pm);await customer(pm,'hs-client');
  await picker(form(pm)).click();await picker(form(pm)).fill('package');
  await options(form(pm)).filter({hasText:'Aurora package B'}).click();
  await chosen(form(pm)).waitFor();
  const told=pm.locator('.operation-dialog[open] p');
  await fill(pm,'Aurora told by the page');
  await form(pm).waitFor({state:'detached',timeout:90000});
  freeFailed();
  await told.waitFor({timeout:30000});
  assert.equal(await told.innerText(),'项目已创建，但尚未关联到 HubSpot 项目。暂时无法读取 HubSpot 数据，项目尚未关联。请稍后重新关联。可在项目列表中选择「更多 → 编辑项目」重新关联。');
  const [toldProject]=await projectsNamed('Aurora told by the page');
  assert.ok(toldProject,'The project was kept');
  assert.equal(await bindingOf(toldProject.id),null);
  await shot(pm,'7a-07a-link-failed-told-by-page');
  await pm.unroute('**/api/platform*');await pm.unroute('**'+api+'/*/bindings');
  await pm.locator('.operation-dialog[open]').getByRole('button').first().click();
  await editProject(pm,'Aurora told by the page');
  const retry=pm.locator('dialog.pm-modal[open]');
  await picker(retry).click();await options(retry).filter({hasText:'Aurora package B'}).click();
  assert.equal(await retry.locator('.hs-pl-check input').last().isChecked(),true,'A project without language versions starts with automatic Tickets on');
  // The link is made, and its answer is lost on the way back: the form looks at what is there instead of saying it failed.
  let lost=0;
  await pm.route('**'+api+'/*/bindings',async route=>{
   if(route.request().method()!=='POST')return route.continue();
   lost+=1;await route.fetch();return route.abort('connectionreset');
  });
  await retry.getByRole('button',{name:'确认关联'}).click();
  await retry.getByText('已关联。').waitFor({timeout:30000});
  assert.equal(lost,1,'One link request, whose answer never arrived');
  await pm.unroute('**'+api+'/*/bindings');
  assert.deepEqual(await bindingOf(toldProject.id),{auto_ticket:1,external_project_id:packageB.id});
  // Linking is its own action: it does not make the project's fields "unsaved".
  const asked=dialogs.length;
  await retry.getByRole('button',{name:'取消'}).click();
  await retry.waitFor({state:'detached'});
  assert.equal(dialogs.length,asked,'Closing the edit form after linking asks nothing about unsaved changes');
  assert.equal(creates.length,3);
  await listRow(pm,'Aurora told by the page').locator('.pm-hubspot-line',{hasText:'HubSpot：Aurora package B'}).waitFor({timeout:30000});
  h.check('a link that fails after the form was taken away is told by the page; the edit form links it, even when the answer is lost');

  h.step('workspace read again while linking');
  // The other path: the poll notices the new project first, the workspace is read again and the form is taken away
  // before the link is made. The link is still made and the page says so.
  let release=()=>{};const gate=new Promise(resolve=>{release=resolve;});
  const held=async route=>{await gate;try{await route.continue();}catch{/* the page gave the request up */}};
  await pm.route('**/api/platform*',held);
  await pm.route('**'+api+'/*/bindings',async route=>{if(route.request().method()==='POST')await form(pm).waitFor({state:'detached',timeout:90000});await route.continue();});
  await openCreate(pm);await customer(pm,'hs-client');
  await picker(form(pm)).click();await picker(form(pm)).fill('package');
  await options(form(pm)).filter({hasText:'Aurora package B'}).click();
  await chosen(form(pm)).waitFor();
  await saying(pm,'项目已创建，并已关联到 HubSpot 项目「Aurora package B」。',async()=>{
   await fill(pm,'Aurora linked during a reload');
   await form(pm).waitFor({state:'detached',timeout:90000});
   release();
  });
  const [reloaded]=await projectsNamed('Aurora linked during a reload');
  assert.deepEqual(await bindingOf(reloaded.id),{auto_ticket:1,external_project_id:packageB.id});
  assert.equal((await projectsNamed('Aurora linked during a reload')).length,1);
  await pm.locator('.operation-notice',{hasText:'项目已创建，并已关联到 HubSpot 项目「Aurora package B」。'}).waitFor({timeout:30000});
  await listRow(pm,'Aurora linked during a reload').locator('.pm-hubspot-line',{hasText:'HubSpot：Aurora package B'}).waitFor({timeout:30000});
  await shot(pm,'7a-07b-announced-after-reload');
  await pm.unroute('**/api/platform*');await pm.unroute('**'+api+'/*/bindings');
  await pm.locator('.operation-notice button').click();
  h.check('when the workspace is read again mid-link, the link is still made and the page says how it ended');

  h.step('list search and filter');
  await openCreate(pm);await customer(pm,'hs-client');
  await saying(pm,'项目已创建。',()=>fill(pm,'Aurora not linked'));
  const plain=listRow(pm,'Aurora not linked').locator('.pm-hubspot-line');
  await plain.waitFor();
  assert.equal(await plain.innerText(),'未关联 HubSpot');
  assert.equal(await plain.getAttribute('class'),'pm-hubspot-line is-unlinked');
  assert.equal(await listRow(pm,'Aurora not linked').locator('td:nth-child(2) .hs-pill, td:nth-child(2) svg').count(),0,'An unlinked project is not flagged');
  const rows=()=>pm.locator('.pm-project-table tbody tr');
  await pm.locator('input[aria-label="搜索项目"]').fill('package b');
  await eventually(async()=>await rows().count()===4,'search by HubSpot Project name');
  await shot(pm,'7a-08-list-search-by-hubspot-name');
  await pm.locator('input[aria-label="搜索项目"]').fill('');
  await showMoreFilters(pm);
  const filter=pm.locator('select[aria-label="所属 HubSpot 项目筛选"]');
  await filter.selectOption('hubspot:unlinked',{force:true});
  await eventually(async()=>await rows().count()===1,'filter: not linked');
  assert.match(await rows().first().innerText(),/Aurora not linked/);
  await shot(pm,'7a-09-list-filter-unlinked');
  await filter.selectOption({label:'Aurora package B'},{force:true});
  await eventually(async()=>await rows().count()===4,'filter: one HubSpot Project');
  await pm.getByRole('button',{name:'重置筛选'}).click();
  await eventually(async()=>await rows().count()===5,'filters reset');
  h.check('the list is searched and filtered by HubSpot Project; an unlinked project is marked in a plain line');

  h.step('link from the edit form');
  const [third]=await projectsNamed('Aurora not linked');
  await editProject(pm,'Aurora not linked');
  const edit=pm.locator('dialog.pm-modal[open]');
  await edit.waitFor();
  await picker(edit).click();
  await eventually(async()=>await options(edit).count()===3,'candidates in the edit form');
  await options(edit).filter({hasText:'Borealis launch'}).click();
  await confirm(pm).waitFor();
  const company=confirm(pm).locator('label',{hasText:'确认 HubSpot 公司「Borealis Films」属于客户「Aurora Studio」（必选）'});
  await company.waitFor();
  assert.equal(await confirm(pm).getByRole('button',{name:'确认关联'}).isDisabled(),true,'The company is confirmed first');
  assert.match(await confirm(pm).innerText(),/该 HubSpot 项目下目前没有工单。/);
  await shot(pm,'7a-10-edit-first-link-company');
  // Review 2 (N09): what is ticked in the confirmation is not an unsaved change of the form. First dropped, then made.
  await company.locator('input').check();
  await confirm(pm).locator('.hs-pl-check input').last().uncheck();
  await confirm(pm).getByRole('button',{name:'暂不关联'}).click();
  await confirm(pm).waitFor({state:'detached'});
  let quiet=dialogs.length;
  await edit.getByRole('button',{name:'取消'}).click();
  await edit.waitFor({state:'detached'});
  assert.equal(dialogs.length,quiet,'Dropping a first link after ticking its boxes asks nothing about unsaved changes');
  assert.equal(await bindingOf(third.id),null,'Nothing was linked');
  await editProject(pm,'Aurora not linked');
  await edit.waitFor();
  await picker(edit).click();
  await options(edit).filter({hasText:'Borealis launch'}).click();
  await company.waitFor();
  await company.locator('input').check();
  await confirm(pm).getByRole('button',{name:'确认关联'}).click();
  await confirm(pm).waitFor({state:'detached'});
  // Codex review 4 (F03): no pointing to the HubSpot project page until it can change the link.
  await edit.getByText('目前不能在此解除关联或调整自动创建工单。').waitFor({timeout:30000});
  assert.match(await edit.locator('.hs-pl-field').innerText(),/Borealis launch[\s\S]*Project #930000002[\s\S]*自动创建工单：开[\s\S]*已关联。[\s\S]*解除关联或调整自动创建工单/);
  await shot(pm,'7a-11-edit-linked');
  assert.deepEqual(await bindingOf(third.id),{auto_ticket:1,external_project_id:launch.id});
  const [confirmed]=await h.rows('SELECT binding_model,client_id,confirmed_company_id FROM hubspot_project_links WHERE external_project_id=?',[launch.id]);
  assert.deepEqual(Object.values(confirmed),['shared','hs-client','23']);
  quiet=dialogs.length;
  await edit.getByRole('button',{name:'取消'}).click();
  await edit.waitFor({state:'detached'});
  assert.equal(dialogs.length,quiet,'Closing the edit form after a first link asks nothing about unsaved changes');
  await listRow(pm,'Aurora not linked').getByText('HubSpot：Borealis launch').waitFor();
  h.check('an unlinked project is linked from its edit form, after confirming a company that is not mapped');

  h.step('a link nobody could answer for, through a reload');
  // Codex review 5 (F02), decision B (design §6.5): the link and what settles it are both lost on the way. The PM closes the
  // form and the page is reloaded; the server keeps the attempt, and the project's edit form settles it before anything
  // can be chosen.
  let cut=true;
  await pm.route('**'+api+'/*/bindings**',route=>cut && route.request().method()==='POST' ? route.abort('connectionreset') : route.continue());
  await pm.route('**'+api+'/operations/*/settle',route=>cut ? route.abort('connectionreset') : route.continue());
  const attemptOf=async projectId=>(await h.rows('SELECT state FROM hubspot_link_operations WHERE project_id=? ORDER BY opened_ms DESC LIMIT 1',[projectId]))[0]?.state;
  const revisionOf=async()=>Number((await h.rows('SELECT revision FROM hubspot_project_links WHERE external_project_id=?',[packageB.id]))[0].revision);
  let letSync=()=>{};const syncGate=new Promise(resolve=>{letSync=resolve;});
  await pm.route('**/api/sync*',async route=>{await syncGate;try{await route.continue();}catch{/* the page gave the request up */}});
  await openCreate(pm);await customer(pm,'hs-client');
  await picker(form(pm)).click();await picker(form(pm)).fill('package');
  await options(form(pm)).filter({hasText:'Aurora package B'}).click();
  await chosen(form(pm)).waitFor();
  await fill(pm,'Aurora link not known',{poll:false});
  await form(pm).locator('[role="alert"]').getByText(/暂时无法确认是否已关联到 HubSpot 项目「Aurora package B」。请点击「重新核对」。/).waitFor({timeout:30000});
  const [unknownProject]=await projectsNamed('Aurora link not known');
  assert.equal(await bindingOf(unknownProject.id),null,'The link never reached the server');
  await shot(pm,'7a-12-link-not-known');
  assert.equal(await attemptOf(unknownProject.id),'open','The server keeps the attempt nobody could answer for');
  // Said once through the page, naming the AIGC project only (D05).
  await saying(pm,'项目「Aurora link not known」已创建，关联结果未确认。请在项目列表中选择「更多 → 编辑项目 → 重新核对」。',
   ()=>form(pm).getByRole('button',{name:'关闭项目表单'}).click());
  letSync();await pm.unroute('**/api/sync*');
  await nav(pm,'/?view=projects');
  cut=false;
  await editProject(pm,'Aurora link not known');
  const settleForm=pm.locator('dialog.pm-modal[open]');
  await settleForm.getByText('上次关联到 HubSpot 项目「Aurora package B」的结果尚未确认。请先点击「重新核对」。').waitFor({timeout:30000});
  assert.equal(await picker(settleForm).count(),0,'Nothing else can be chosen before it is settled');
  await shot(pm,'7a-13-settle-after-reload');
  const revisionBefore=await revisionOf();
  await settleForm.getByRole('button',{name:'重新核对'}).click();
  await settleForm.getByText('已核对：尚未关联到 HubSpot 项目「Aurora package B」，此前未收到响应的关联请求已作废。').waitFor({timeout:30000});
  await picker(settleForm).waitFor();
  assert.equal(await bindingOf(unknownProject.id),null);
  assert.equal(await attemptOf(unknownProject.id),'voided','The attempt is voided: its link can no longer be written');
  assert.equal(await revisionOf(),revisionBefore,'Settling changes nothing of the HubSpot Project');
  // The same from the edit form (Codex review 6): linked there, both answers lost; closed; reloaded; settled first.
  cut=true;
  await picker(settleForm).click();await options(settleForm).filter({hasText:'Aurora package B'}).click();
  await settleForm.getByRole('button',{name:'确认关联'}).click();
  await settleForm.locator('[role="alert"]').getByText(/暂时无法确认是否已关联到 HubSpot 项目「Aurora package B」。请点击「重新核对」。/).waitFor({timeout:30000});
  assert.equal(await attemptOf(unknownProject.id),'open');
  // Closed while it is not known: said once, naming the AIGC project only (D05).
  await saying(pm,'项目「Aurora link not known」的关联结果尚未确认。请在项目列表中选择「更多 → 编辑项目 → 重新核对」。',()=>settleForm.getByRole('button',{name:'取消'}).click());
  await settleForm.waitFor({state:'detached'});
  await nav(pm,'/?view=projects');
  cut=false;
  await editProject(pm,'Aurora link not known');
  await settleForm.getByText('上次关联到 HubSpot 项目「Aurora package B」的结果尚未确认。请先点击「重新核对」。').waitFor({timeout:30000});
  assert.equal(await picker(settleForm).count(),0,'From the edit form too, nothing else is chosen before it is settled');
  const revisionAgain=await revisionOf();
  await settleForm.getByRole('button',{name:'重新核对'}).click();
  await settleForm.getByText('已核对：尚未关联到 HubSpot 项目「Aurora package B」，此前未收到响应的关联请求已作废。').waitFor({timeout:30000});
  assert.equal(await bindingOf(unknownProject.id),null);
  assert.equal(await attemptOf(unknownProject.id),'voided');
  assert.equal(await revisionOf(),revisionAgain);
  await pm.unroute('**'+api+'/*/bindings**');await pm.unroute('**'+api+'/operations/*/settle');
  await settleForm.getByRole('button',{name:'取消'}).click();
  await settleForm.waitFor({state:'detached'});
  assert.equal(h.fake.writes.length,0,'Nothing was written to HubSpot');
  h.check('a link whose answer and settling were both lost, sent from the new-project form or the edit form, is kept by the server and settled from the edit form after a reload');

  h.step('the edit form goes by the server');
  // Design §6.5 (D05): the field reads the project from the server first. A read that fails offers to read again and
  // nothing to choose; another account's attempt that still holds the project is told only until when it holds it.
  let failRead=true;
  const reads=url=>url.pathname===api+'/operations';
  await pm.route(reads,route=>failRead && route.request().method()==='GET'
   ? route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Busy.',code:'HUBSPOT_BUSY'})}) : route.continue());
  await editProject(pm,'Aurora link not known');
  await settleForm.getByText('未能读取本项目的 HubSpot 关联情况，暂时不能关联。').waitFor({timeout:30000});
  assert.equal(await picker(settleForm).count(),0,'Nothing to choose before the server is read');
  await shot(pm,'7a-19-edit-read-failed');
  failRead=false;
  await settleForm.getByRole('button',{name:'重新读取'}).click();
  await picker(settleForm).waitFor({timeout:30000});
  await pm.unroute(reads);
  await settleForm.getByRole('button',{name:'取消'}).click();
  await settleForm.waitFor({state:'detached'});
  // The project's manager changed after another PM opened an attempt for it (put in directly: the routes open attempts
  // only for one's own projects).
  const [conn]=await h.rows('SELECT id FROM hubspot_connections LIMIT 1'),[heldRow]=await h.rows('SELECT id FROM hubspot_project_links WHERE external_project_id=?',[packageB.id]);
  const [{latest}]=await h.rows('SELECT COALESCE(MAX(opened_ms),0) AS latest FROM hubspot_link_operations WHERE project_id=?',[unknownProject.id]);
  const openedMs=Math.max(Number(latest)+1,Date.now());
  await h.db.execute("INSERT INTO hubspot_link_operations(operation_id,project_id,project_link_id,connection_id,actor_email,project_count,projects_digest,state,opened_ms,expires_ms) VALUES (?,?,?,?,?,1,?,'open',?,?)",
   ['uat-other-'+randomUUID(),unknownProject.id,heldRow.id,conn.id,email('pm2'),'0'.repeat(64),openedMs,openedMs+600000]);
  await editProject(pm,'Aurora link not known');
  await settleForm.getByText(/本项目有一次关联尚未返回结果，请于 \d{2}:\d{2} 之后重试。/).waitFor({timeout:30000});
  assert.equal(await picker(settleForm).count(),0,'Nothing to choose while another account\'s attempt holds the project');
  assert.doesNotMatch(await settleForm.locator('.hs-pl-field').innerText(),/Aurora package B|930000001/,'Another account\'s HubSpot Project is not named');
  await shot(pm,'7a-20-edit-other-account-attempt');
  await settleForm.getByRole('button',{name:'取消'}).click();
  await settleForm.waitFor({state:'detached'});
  await h.db.execute("UPDATE hubspot_link_operations SET state='voided',ended_ms=opened_ms+1 WHERE project_id=? AND state='open'",[unknownProject.id]);
  h.check('the edit form goes by the server: a failed read offers to read again, and another account\'s attempt is told only until when');

  h.step('English, dark theme, narrow viewport');
  await pm.locator('button.language-button').click();await pm.getByRole('button',{name:/切换明暗主题|Toggle theme/}).click();
  await openCreate(pm);await customer(pm,'hs-client');
  assert.match(await form(pm).locator('.hs-pl-field').innerText(),/HubSpot project \(optional\)/);
  await picker(form(pm)).click();
  await eventually(async()=>await options(form(pm)).count()===3,'candidates in English');
  assert.match((await options(form(pm)).allInnerTexts()).join('\n'),/4 linked AIGC projects[\s\S]*Planning/);
  await shot(pm,'7a-12-en-dark-picker');
  await options(form(pm)).filter({hasText:'Aurora spring campaign'}).click();
  await confirm(pm).waitFor();
  assert.equal(await confirm(pm).locator('h2').innerText(),'Link to "Aurora spring campaign"');
  assert.match(await confirm(pm).innerText(),new RegExp('Project #'+spring.id));
  assert.doesNotMatch(await confirm(pm).innerText(),/[一-鿿]/,'No Chinese left in the English dialog');
  await shot(pm,'7a-13-en-dark-first-link');
  await pm.setViewportSize({width:390,height:844});
  const box=await confirm(pm).boundingBox();
  assert.ok(box&&box.x>=0&&box.x+box.width<=391,'The dialog fits a 390px viewport');
  await shot(pm,'7a-14-narrow-first-link');
  await confirm(pm).getByRole('button',{name:'Do not link'}).click();
  await picker(form(pm)).click();
  await eventually(async()=>await options(form(pm)).count()===3,'candidates on a narrow screen');
  const popup=await form(pm).locator('.hs-pl-popup').boundingBox();
  assert.ok(popup&&popup.x>=0&&popup.x+popup.width<=391,'The candidate list fits a 390px viewport');
  await shot(pm,'7a-14b-narrow-picker');
  await pm.keyboard.press('Escape');
  await pm.setViewportSize({width:1440,height:900});
  await form(pm).getByRole('button',{name:'Cancel'}).click();
  await pm.locator('button.language-button').click();await pm.getByRole('button',{name:/切换明暗主题|Toggle theme/}).click();
  h.check('English, dark theme and a 390px viewport: the field, the candidate list and the dialog fit and leak no internal label');

  h.step('what other accounts see');
  // The second PM makes a project of the same customer and links it to the same HubSpot Project.
  const theirs=await h.action(actors.pm2,'project.create',{clientId:'hs-client',name:'Aurora second PM',dueDate:due,requirements:'Another PM\'s films.',priority:'standard',planningOnly:'true',videos:'[]',languages:'[]'});
  const offer=(await json(await actors.pm2.send(api+'/candidates?clientId=hs-client&q='+packageB.id))).body.candidates[0];
  assert.deepEqual([offer.binding,offer.bindingCount,offer.ownBindingCount,'ticketIds' in offer],['shared',4,0,false],'A linked Project\'s candidates carry no Ticket IDs');
  const linked=await linkThrough(actors.pm2,offer.id,theirs.projectId,{revision:offer.revision});
  assert.equal(linked.status,200);
  const shared=summary=>(summary?.projectLinks??[]).find(link=>link.externalProjectId===packageB.id);
  const salesPage=await open('sales');
  const [mine,other,sales,editor]=[await servedSummary('pm'),await summaryOf(actors.pm2),await servedSummary('sales'),await summaryOf(actors.editor)];
  assert.equal(mine.sharedBinding,true);
  assert.deepEqual([shared(mine).bindingModel,shared(mine).projectId,shared(mine).bindingCount,shared(mine).boundProjects.map(b=>b.projectId).sort(),shared(mine).ticketIds,shared(mine).pendingTicketIds,shared(mine).ticketCount],
   ['shared',null,5,[one.id,two.id,toldProject.id,reloaded.id].sort(),[],[],7],'A PM sees their own linked projects, the total as a number, and no Ticket IDs');
  assert.deepEqual(shared(other).boundProjects.map(b=>b.projectId),[theirs.projectId]);
  for(const [who,summary,foreign] of [['pm',mine,[theirs.projectId]],['pm2',other,[one.id,two.id,toldProject.id,reloaded.id,third.id]]]) {
   const text=JSON.stringify(summary),projectRows=JSON.stringify(summary.projectLinks);
   for(const id of foreign)assert.equal(text.includes(id),false,`${who} is not told another PM's project (${where(summary,id).join(', ')})`);
   // T7A.2: the HubSpot Project's row carries no Ticket ID. (The Tickets people made by hand are, as before this round,
   // rows of the Ticket intake queue of the customer's PMs: `summary.links`, which this round does not change.)
   for(const id of handMade)assert.equal(projectRows.includes(id),false,`${who} is not given the shared Project's Ticket IDs (${where(summary.projectLinks,id).join(', ')})`);
  }
  h.report.handMadeTicketsInIntakeQueue={pm:mine.links.filter(link=>handMade.includes(link.ticketId)).length,pm2:other.links.filter(link=>handMade.includes(link.ticketId)).length};
  // Sales signs off every project of the customer: all five linked projects are named, still without Ticket IDs.
  assert.deepEqual(shared(sales).boundProjects.map(b=>b.projectId).sort(),[one.id,two.id,toldProject.id,reloaded.id,theirs.projectId].sort());
  assert.equal(sales.sharedBinding,undefined,'Sales may not link');
  for(const id of handMade)assert.equal(JSON.stringify(sales.projectLinks).includes(id),false);
  h.report.handMadeTicketsInIntakeQueue.sales=(sales.links??[]).filter(link=>handMade.includes(link.ticketId)).length;
  // As before this round: the seven Tickets people made by hand under the Project are rows of the Ticket intake queue
  // of the customer's PMs, whoever they are, and not of Sales. (Whether a shared Project's hand-made Tickets should
  // leave that queue is an open decision; this pins what happens today.)
  assert.deepEqual(h.report.handMadeTicketsInIntakeQueue,{pm:7,pm2:7,sales:0});
  assert.equal(shared(editor),undefined,'An editor sees no HubSpot Project');
  for(const path of [api+'/candidates?clientId=hs-client',api+'/'+offer.id])assert.equal((await actors.editor.send(path)).status,403);
  const summariesPath=api+'/'+offer.id+'/summary-bindings';
  assert.equal((await actors.pm2.send(summariesPath)).status,200);
  for(const role of ['pm3','editor','qc','admin','outsider']){
   const denied=await (actors[role]??await h.login(role)).send(summariesPath);
   assert.equal(denied.status,403,role);
  }
  // The list shows the other PM's project, as it always did. R6.5: which HubSpot Project it belongs to is not told,
  // so its row says nothing about HubSpot (not "未关联", which would be false), and 「未关联」 does not list it.
  await listRow(pm,'Aurora second PM').waitFor({timeout:30000});
  assert.equal(await listRow(pm,'Aurora second PM').locator('.pm-hubspot-line').count(),0,'Nothing about HubSpot for another PM\'s project');
  assert.equal(await listRow(pm,'Aurora linked one').locator('.pm-hubspot-line').innerText(),'HubSpot：Aurora package B');
  await shot(pm,'7a-17-list-other-pm-project');
  // Sales has no project list and may not link: its pages show nothing new (what it is told is asserted above).
  assert.equal(await salesPage.locator('.hs-pl-field, .pm-hubspot-line').count(),0);
  h.check('another PM and Sales see only what is theirs on a shared HubSpot Project, never its Ticket IDs');

  h.step('the HubSpot Projects page');
  // Round 7B (design §11.6, §11.7): the third section of project management. In ledger mode the old 「HubSpot 待补齐」
  // queue is gone; its ignore and restore live in the Unlinked and Ignored views.
  await nav(pm,'/?view=projects');
  await pm.locator('.pm-list-sections').getByRole('button',{name:/HubSpot 项目/}).click();
  const projectsPage=pm.locator('.hs-ledger');
  await projectsPage.locator('.hs-ledger-row',{hasText:'Aurora package B'}).waitFor({timeout:30000});
  // The list counts every AIGC project linked to it (four of this PM, one of the other PM): numbers only, names on the detail.
  const packageCells=projectsPage.locator('.hs-ledger-row',{hasText:'Aurora package B'}).locator('td');
  assert.deepEqual([(await packageCells.nth(5).innerText()).trim(),(await packageCells.nth(6).innerText()).trim()],['5','0 / 7'],'AIGC projects and Tickets (closed / total)');
  // Round 10 (R6.5, Q16/Q17): the row opens in place; the other PM's project is named, read only, with its owner's name and no email.
  const expand7b=projectsPage.locator('.hs-ledger-row',{hasText:'Aurora package B'}).locator('.hs-expand-btn');
  await expand7b.click();
  const cards7b=pm.locator('#'+await expand7b.getAttribute('aria-controls'));
  // Design §11.13: at most three, the PM's own first; the rest, the other PM's included, are on the detail.
  await cards7b.locator('.hs-bind-card').first().waitFor({timeout:30000});
  assert.equal(await cards7b.locator('.hs-bind-card').count(),3,'Three projects previewed');
  assert.equal(await cards7b.locator('.hs-bind-card',{hasText:'我负责'}).count(),3,'Own projects first');
  assert.doesNotMatch(await cards7b.innerText(),/@|Aurora second PM/,'Owners are never named by email; the other PM\'s project is on the detail');
  assert.match(await cards7b.getByRole('button',{name:/查看全部 5 个/}).innerText(),/查看全部 5 个/,'The preview leads to all five');
  assert.equal(new URL(pm.url()).searchParams.get('hsId'),null,'Opening a row stays on the list');
  await shot(pm,'7b-01-list-linked');
  await expand7b.click();
  const search=projectsPage.locator('input[aria-label="搜索项目"]');
  await search.fill('package');await search.press('Enter');
  await eventually(async()=>new URL(pm.url()).search.includes('package'),'the search is kept in the address',15000);
  await pm.reload();await pm.locator('.hs-ledger').locator('.hs-ledger-row',{hasText:'Aurora package B'}).waitFor({timeout:30000});
  assert.equal(await pm.locator('.hs-ledger input[aria-label="搜索项目"]').inputValue(),'package','A reload keeps the search');
  await pm.locator('.hs-ledger .hs-ledger-row',{hasText:'Aurora package B'}).click();
  const detail=pm.locator('.hs-ledger');
  // Design §11.13: the detail has two tabs, linked projects and Tickets to handle.
  const tabs7b=detail.getByRole('tablist');await tabs7b.waitFor({timeout:30000});
  await tabs7b.getByRole('tab',{name:/^关联项目/}).click();
  const panel7b=detail.getByRole('tabpanel');
  // R6.5: the other PM's project is named once, under "other managers", read only and without a link; its Tickets stay hidden.
  const scope7b=panel7b.locator('.hs-scope-seg');
  assert.match(await scope7b.innerText(),/我负责\s*4[\s\S]*其他负责人\s*1/,'Mine and the other managers\' projects apart');
  assert.doesNotMatch(await detail.innerText(),/另有 1 个项目由其他项目经理负责|Aurora second PM/,'Not shown until asked for');
  await scope7b.getByRole('button',{name:/其他负责人/}).click();
  const otherRow7b=panel7b.locator('tr',{hasText:'Aurora second PM'});
  assert.match(await otherRow7b.innerText(),/Aurora second PM[\s\S]*只读/,'Named, read only');
  assert.doesNotMatch(await otherRow7b.innerText(),/@/,'Its owner is named, never by email');
  assert.equal(await otherRow7b.locator('button, input, a').count(),0,'No actions or link on it');
  await scope7b.getByRole('button',{name:/我负责/}).click();
  assert.equal(await panel7b.locator('.hs-expand-btn').count(),0,'No third layer: the project\'s own page has its Tickets');
  await tabs7b.getByRole('tab',{name:/^工单/}).click();
  await panel7b.getByRole('button',{name:/^关联前已有/}).click();
  const baselineRows=panel7b.locator('tbody tr');
  assert.equal(await baselineRows.count(),handMade.length);
  for(const row of await baselineRows.all()){
   // Louie 2026-12-18: a completed one is offered too; the dialog checks it against the language version.
   assert.equal(await row.getByRole('button',{name:'关联',exact:true}).count(),1);
  }
  await tabs7b.getByRole('tab',{name:/^关联项目/}).click();
  assert.equal(await detail.getByRole('button',{name:/结项/}).count(),0,'No close-out here: that is round 8');
  await shot(pm,'7b-02-detail');
  // Link one more of the PM's projects of this customer through the multi-select dialog.
  await detail.getByRole('button',{name:'关联 AIGC 项目'}).click();
  const picker7b=pm.locator('.hs-ledger-modal');
  await picker7b.locator('label',{hasText:'Aurora link not known'}).waitFor({timeout:30000});
  await picker7b.locator('label',{hasText:'Aurora link not known'}).locator('input').check();
  await shot(pm,'7b-03-link-dialog');
  await picker7b.getByRole('button',{name:'确认关联'}).click();
  await picker7b.waitFor({state:'detached',timeout:30000});
  await detail.locator('tr',{hasText:'Aurora link not known'}).waitFor({timeout:30000});
  assert.deepEqual(await bindingOf(unknownProject.id),{auto_ticket:1,external_project_id:packageB.id},'Linked through the page, with automatic Tickets on (no language versions)');
  // Automatic Tickets off: at once, with an undo.
  const row7b=detail.locator('tr',{hasText:'Aurora link not known'});
  await row7b.getByRole('switch').or(row7b.locator('input[type="checkbox"]')).first().click();
  await pm.getByRole('button',{name:'撤销'}).waitFor({timeout:30000});
  await eventually(async()=>(await bindingOf(unknownProject.id))?.auto_ticket===0,'automatic Tickets off',30000);
  await shot(pm,'7b-04-auto-ticket-off-undo');
  // Unlink it again, from the row's menu: confirmed first.
  // The page refreshes after the switch, which can close a menu opened in that moment: open it again until it stays.
  await eventually(async()=>{await row7b.getByRole('button',{name:'更多'}).click();
    return await pm.getByRole('menuitem',{name:'解除关联'}).waitFor({timeout:3000}).then(()=>true,()=>false);},'row menu open',30000);
  await pm.getByRole('menuitem',{name:'解除关联'}).click();
  await pm.getByRole('button',{name:'确认解除关联'}).waitFor({timeout:15000});
  await shot(pm,'7b-05-unlink-confirm');
  await pm.getByRole('button',{name:'确认解除关联'}).click();
  await eventually(async()=>(await bindingOf(unknownProject.id))===null,'unlinked',30000);
  // Ignore and restore, in the Unlinked and Ignored views.
  await nav(pm,'/?view=projects');
  await pm.locator('.pm-list-sections').getByRole('button',{name:/HubSpot 项目/}).click();
  await pm.locator('.hs-ledger').getByRole('button',{name:/^未关联/}).click();
  const spring7b=pm.locator('.hs-ledger .hs-ledger-row',{hasText:'Aurora spring campaign'});
  await spring7b.waitFor({timeout:30000});
  await spring7b.getByRole('button',{name:'忽略'}).click();
  // A reason is required, as in the old queue.
  await pm.getByLabel('忽略原因').fill('Not an AIGC project');
  await pm.getByRole('button',{name:'确认忽略'}).click();
  await pm.getByLabel('忽略原因').waitFor({state:'detached',timeout:30000});
  await pm.locator('.hs-ledger').getByRole('button',{name:/^已忽略/}).click();
  await pm.locator('.hs-ledger .hs-ledger-row',{hasText:'Aurora spring campaign'}).waitFor({timeout:30000});
  await shot(pm,'7b-06-ignored');
  await pm.locator('.hs-ledger .hs-ledger-row',{hasText:'Aurora spring campaign'}).getByRole('button',{name:'恢复'}).click();
  await pm.locator('.hs-ledger').getByText('已恢复到未关联列表，对所有项目经理生效。',{exact:true}).waitFor({timeout:30000});
  // The old queue is gone in ledger mode.
  await nav(pm,'/?view=projects&section=intake');
  assert.equal(await pm.getByRole('button',{name:/HubSpot 待补齐/}).count(),0,'No 「HubSpot 待补齐」 in ledger mode');
  // English, dark theme, a 390px screen.
  await nav(pm,'/?view=projects');
  await pm.locator('button.language-button').click();await pm.getByRole('button',{name:/切换明暗主题|Toggle theme/}).click();
  await pm.locator('.pm-list-sections').getByRole('button',{name:/HubSpot projects/}).click();
  await pm.locator('.hs-ledger .hs-ledger-row',{hasText:'Aurora package B'}).waitFor({timeout:30000});
  assert.doesNotMatch(await pm.locator('.hs-ledger').innerText(),/[一-鿿]/,'No Chinese left in the English page');
  await pm.setViewportSize({width:390,height:844});
  await shot(pm,'7b-07-en-dark-narrow-list');
  await pm.locator('.hs-ledger .hs-ledger-row',{hasText:'Aurora package B'}).click();
  await pm.locator('.hs-ledger').getByRole('tab',{name:/^Linked projects/}).waitFor({timeout:30000});
  assert.doesNotMatch(await pm.locator('.hs-ledger').innerText(),/[一-鿿]/,'No Chinese left in the English detail');
  await shot(pm,'7b-08-en-dark-narrow-detail');
  await pm.setViewportSize({width:1440,height:900});
  await pm.locator('button.language-button').click();await pm.getByRole('button',{name:/切换明暗主题|Toggle theme/}).click();
  h.check('the HubSpot Projects page: views, rows opened in place, search kept in the address, detail with the other PM named read only, multi-select link, automatic Tickets off with undo, unlink, ignore and restore, no old queue, English, dark and narrow');

  assert.deepEqual(errors,[],'Browser JS exceptions');assert.equal(external.length,0,'Browser attempted an unexpected external request');
  assert.equal(h.fake.writes.length,0,'Nothing was written to HubSpot');
 } catch(error) {
  h.report.failureScreenshots=[];
  // What the pages said and asked for before the failure.
  h.report.trace=trace.slice(-25);
  // Where each create stood (no IDs of the run are printed elsewhere).
  try{h.report.jobs=(await h.rows("SELECT j.operation,j.state,j.attempts,j.result_code,j.dispatched_ms IS NOT NULL AS sent,o.sync_state,o.intake_flags_json FROM hubspot_sync_jobs j JOIN hubspot_object_links o ON o.id=j.link_id ORDER BY j.sequence_no")).map(row=>Object.values(row).join(' '));}catch{/* the database is gone */}
  for(const [role,page] of Object.entries(pages)){try{h.report['said:'+role]=await page.evaluate(()=>window.__said);}catch{/* page already closed */}}
  for(const [role,page] of Object.entries(pages)){try{const name=`FAILED-${mode}-${role}.png`;await page.screenshot({path:join(h.artifacts,name)});h.report.failureScreenshots.push(name);}catch{/* page already closed */}}
  throw error;
 } finally {
  console.log('ARTIFACTS '+h.artifacts);
  await Promise.all(contexts.map(context=>context.close()));await browser.close();
 }
},{expectedChecks:{on:14,off:1,tickets:2}[mode],settings:{HUBSPOT_INTAKE_UNIT:'project',HUBSPOT_PROJECT_INTAKE_SINCE:since,HUBSPOT_SHARED_COMPANIES:'',HUBSPOT_SOURCE_ID:fixtureIdentity.source,
 HUBSPOT_PROJECT_INTAKE_MODE:'ledger',...(mode!=='off'?{HUBSPOT_SHARED_BINDING_ENABLED:'1'}:{}),
 ...(mode==='tickets'?{HUBSPOT_SHARED_TICKET_ENABLED:'1',HUBSPOT_CREATE_ENABLED:'1',HUBSPOT_UNIQUE_REQUEST_ID_VERIFIED:'1',
 // A task Ticket is owned in HubSpot by the project's PM: both PMs are mapped to an owner.
 HUBSPOT_OWNER_EMAILS:JSON.stringify({'91':email('sales'),'95':email('pm'),'96':email('pm2')})}:{})}});
// LINKING_UAT_ONLY=on|off|tickets runs one of the three while working on it; a gate run sets nothing and runs all.
const modes=['on','off','tickets'],only=process.env.LINKING_UAT_ONLY||'';
let ran=0;
try {
 if(only&&!modes.includes(only))throw Error('LINKING_UAT_ONLY must be one of '+modes.join(', ')+'; it is '+JSON.stringify(only));
 for(const mode of modes)if(!only||only===mode){await suite(mode);ran+=1;}
 assert.ok(ran>0,'No mode of the linking UAT ran');
}
catch(error) {reportFailure('HubSpot linking Chrome UAT',error);}
