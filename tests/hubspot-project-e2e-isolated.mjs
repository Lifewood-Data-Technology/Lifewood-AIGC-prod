// Run with Node 24 --experimental-transform-types --import ./tests/support/register.mjs.
// Project intake against the local CRM model: the anchor for the many-to-one work (Spec: HubSpot 多对一关联, round 0).
// It states what the build does today with a HubSpot Project; later rounds change these checks on purpose, never by accident.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {withHubSpotHarness,eventually,delay,roles,reportFailure,email,prepareCustomerPreview} from './isolated/hubspot-harness.mjs';
import {insertInto} from './isolated/acceptance-data.mjs';
import {fixtureIdentity} from './isolated/hubspot-fake-server.mjs';

const since=new Date(Date.now()-3600000).toISOString().replace(/\.\d{3}Z$/,'Z');
// Two runs, each with its own database and app. "request" is the build's behaviour before the Spec and stays the default;
// "ledger" (HUBSPOT_PROJECT_INTAKE_MODE=ledger, Spec R9, round 3) only records HubSpot Projects.
// "binding" is ledger mode with HUBSPOT_SHARED_BINDING_ENABLED=1 (Spec R1/R2/R7, round 4): the same checks, and then AIGC
// projects are linked to a HubSpot Project through the routes of the built application.
const suite=mode=>withHubSpotHarness(async h=>{
 const ledger=mode!=='request',api='/api/integrations/hubspot/project-links';
 const crm=h.fake.crm;
 // Before the app starts: one Project of the mapped company with a Ticket a person made, one of a company nobody mapped,
 // and one created before the go-live cut-off.
 const mapped=crm.seedProject({id:'930000001',name:'Aurora package B'});
 crm.seedTicket({id:'920100001',projectId:mapped.id,properties:{subject:'Aurora film made by hand'}});
 crm.seedCompany('23','Borealis Films');
 const unmapped=crm.seedProject({id:'930000002',name:'Borealis launch',companyId:'23'});
 const early=crm.seedProject({id:'930000003',name:'Aurora archive',at:new Date(Date.now()-86400000).toISOString()});
 // Created before the cut-off and changed just now: the cut-off is on the create time, so it stays out as well.
 const earlyChanged=crm.seedProject({id:'930000004',name:'Aurora legacy',at:new Date(Date.now()-86400000).toISOString()});
 crm.externalEdit('projects',earlyChanged.id,{hs_description:'Edited after go-live'});
 // Two AIGC projects of the mapped customer, managed by the PM, made in AIGC (nothing HubSpot knows about).
 if(mode==='binding') for(const id of ['e2e-p1','e2e-p2'])
  await insertInto(h.db,'projects',{id,client_id:'hs-client',name:'Aurora '+id,sales_email:email('sales'),project_owner_email:email('pm'),status:'制作中'});

 h.step('worker app start and sign in');
 const app=await h.start();const actors={};for(const role of Object.keys(roles))actors[role]=await h.login(role);
 // A sync round is over when both cursors are idle on a later watermark and the lease is released. The outbound part of a run
 // comes after the cursors and releases the lease whether it worked or not; a run that failed anywhere says so in the
 // application's own log, which must stay silent.
 const round=async()=>{
  const [row]=await h.rows("SELECT cursor_json,project_cursor_json,lease_owner FROM hubspot_connections WHERE id='hs-connection'");
  const ticket=JSON.parse(row.cursor_json),project=JSON.parse(row.project_cursor_json);
  return {idle:row.lease_owner===null&&ticket.phase==='idle'&&project.phase==='idle',ticket:ticket.watermark??0,project:project.watermark??0};
 };
 // `run` is the run a sync request was answered with: it holds the lease when the request returns, so the round counts only
 // once that very run has let go of it.
 const settled=async(after,run)=>{
  await eventually(async()=>(await h.rows("SELECT lease_owner FROM hubspot_connections WHERE id='hs-connection'"))[0].lease_owner!==run.runId,'the requested run',120000);
  const reached=await eventually(async()=>{const now=await round();return now.idle&&now.ticket>after.ticket&&now.project>after.project?now:null;},'a full sync round',120000);
  // The failure line is written right after the lease is released.
  await delay(1500);
  assert.doesNotMatch(readFileSync(join(h.paths.dir,`hubspot-app-${app.port}.log`),'utf8'),/HubSpot synchronization incomplete/,'No sync run may fail');
  return reached;
 };
 const links=()=>h.rows('SELECT id,revision,external_project_id,origin,client_id,request_id,project_id,sync_state,intake_flags_json,raw_snapshot_json FROM hubspot_project_links ORDER BY external_project_id');
 h.step('project discovery');
 const first=await settled({ticket:0,project:0},await h.sync(actors.sales));
 const found=await links();
 assert.ok(found.every(row=>row.origin==='hubspot'));
 assert.deepEqual(found.map(row=>row.external_project_id),[mapped.id,unmapped.id],'Projects created before the cut-off are not taken in, whenever they last changed');
 assert.ok(early.id&&earlyChanged.id);
 assert.equal(h.fake.writes.length,0,'Discovery writes nothing to HubSpot');
 h.check('project discovery is read-only and respects the cut-off');

 // Request intake: a Project of a mapped company becomes a submitted request. Ledger intake (Spec R9): the same Project is
 // one unlinked ledger row and nothing else, and asking the server to make a request from it is refused.
 h.step('mapped company intake');
 const taken=found.find(row=>row.external_project_id===mapped.id);
 // The Ticket reached the Project through its association, not through the Ticket poll alone.
 assert.deepEqual(JSON.parse(taken.raw_snapshot_json).ticketIds,['920100001']);
 assert.equal(taken.project_id,null);
 const requests=await h.rows('SELECT id,client_id,creation_mode,status FROM project_requests');
 if(ledger) {
  assert.deepEqual([taken.sync_state,taken.client_id,taken.request_id],['staging',null,null]);
  assert.deepEqual(requests,[]);
  assert.equal(Number((await h.rows("SELECT COUNT(*) n FROM audit_logs WHERE action='hubspot.project_request_submitted'"))[0].n),0);
  h.check('ledger mode: a Project of a mapped company is recorded and no request is made');
  h.step('complete refused');
  const reads=h.fake.calls.length;
  const response=await actors.pm.send('/api/integrations/hubspot/project-links/'+encodeURIComponent(taken.id)+'/complete',{revision:Number(taken.revision),client:{mode:'existing',clientId:'hs-client'}});
  assert.equal(response.status,409);assert.equal((await response.json()).code,'HUBSPOT_LEDGER_MODE');
  assert.equal(h.fake.calls.length,reads,'The refusal reads nothing from HubSpot');
  assert.deepEqual((await links()).find(row=>row.id===taken.id).revision,taken.revision);
  assert.equal(Number((await h.rows('SELECT COUNT(*) n FROM project_requests'))[0].n),0);
  h.check('ledger mode: completing a recorded Project is refused by the server');
 } else {
  assert.equal(taken.sync_state,'synced');assert.equal(taken.client_id,'hs-client');
  assert.deepEqual(requests.map(row=>[row.id,row.client_id,row.creation_mode,row.status]),[[taken.request_id,'hs-client','hubspot_intake','submitted']]);
  h.check('a Project of a mapped company becomes one submitted request');
 }

 h.step('unmapped company staging');
 const staged=found.find(row=>row.external_project_id===unmapped.id);
 assert.equal(staged.sync_state,'staging');assert.equal(staged.client_id,null);assert.equal(staged.request_id,null);
 assert.ok(JSON.parse(staged.intake_flags_json).includes('missing_company'));
 h.check('a Project of an unmapped company is staged without a request');

 h.step('existing ticket');
 const tickets=await h.rows('SELECT external_object_id,request_id,project_id,sync_state FROM hubspot_object_links');
 assert.deepEqual(tickets.map(row=>[row.external_object_id,row.request_id,row.project_id,row.sync_state]),[['920100001',null,null,'staging']]);
 // A second full run changes nothing and still writes nothing.
 await settled(first,await h.sync(actors.pm));
 // Nothing was queued for HubSpot either: a failure the worker turns into a retry or a block would be a job or an operation here.
 assert.equal(Number((await h.rows('SELECT COUNT(*) n FROM hubspot_sync_jobs'))[0].n),0);
 assert.equal(Number((await h.rows('SELECT COUNT(*) n FROM hubspot_project_links WHERE op IS NOT NULL'))[0].n),0);
 assert.equal(Number((await h.rows('SELECT COUNT(*) n FROM project_requests'))[0].n),ledger?0:1);
 assert.deepEqual((await links()).map(row=>[row.external_project_id,row.sync_state]),[[mapped.id,ledger?'staging':'synced'],[unmapped.id,'staging']]);
 assert.deepEqual((await links()).map(row=>JSON.parse(row.raw_snapshot_json).ticketIds),[['920100001'],[]]);
 assert.deepEqual((await h.rows('SELECT external_object_id,request_id,project_id,sync_state FROM hubspot_object_links')).map(row=>[row.external_object_id,row.request_id,row.project_id,row.sync_state]),[['920100001',null,null,'staging']]);
 assert.equal(h.fake.writes.length,0,'A full run writes nothing to HubSpot');
 h.check('a Ticket made by hand under the Project is recorded and creates nothing');

 if(mode==='request') {
  h.step('create a task Ticket under an exclusive Project');
  const empty=crm.seedProject({id:'930000005',name:'Aurora short',at:new Date(Date.now()-5000).toISOString()});
  await settled(await round(),await h.sync(actors.sales));
  const [request]=await h.rows('SELECT r.* FROM project_requests r JOIN hubspot_project_links l ON l.request_id=r.id WHERE l.external_project_id=?',[empty.id]);
  const videos=JSON.stringify([{code:'V1',name:'Short',languages:['en-US'],requirements:'Produce one clip',dueDate:request.due_date,priority:'standard'}]);
  await h.action(actors.pm,'project.request.accept',{requestId:request.id,expectedRevision:request.revision,expectedPlanVersion:request.plan_version,projectDueDate:request.due_date,videos});
  const [task]=await h.rows('SELECT lp.id FROM language_projects lp JOIN hubspot_project_links l ON l.project_id=lp.project_id WHERE l.external_project_id=?',[empty.id]);
  await h.action(actors.pm,'project.language.assign',{languageProjectId:task.id,editorEmail:email('editor'),reviewerEmail:email('qc')});
  const start=h.fake.calls.length;
  await h.setMode('controlled_bidirectional');
  await settled(await round(),await h.sync(actors.pm));
  const [created]=h.fake.writes,key='task:'+task.id;
  assert.deepEqual(h.fake.writes.map(w=>[w.kind,w.properties.aigc_origin_key,w.projectIds]),[['ticket.create',key,[empty.id]]]);
  const root='/crm/v3/objects/',calls=h.fake.calls.slice(start);
  const search=calls.findIndex(c=>c.method==='POST'&&c.path===root+'tickets/search'&&c.originKey===key);
  // Project polling also reads this Project. Only a fresh GET after the inbound Ticket poll counts here.
  const inbound=calls.slice(0,search).findLastIndex(c=>c.method==='POST'&&c.path===root+'tickets/search'&&!c.originKey);
  const readProject=calls.slice(0,search).findLastIndex(c=>c.method==='GET'&&c.path===root+'0-970/'+empty.id);
  const create=calls.findIndex(c=>c.method==='POST'&&c.path===root+'tickets');
  const readBack=calls.findIndex(c=>c.method==='GET'&&c.path===root+'tickets/'+created.ticketId);
  assert.ok(inbound>=0&&inbound<readProject&&readProject<search&&search<create&&create<readBack,'Project read → origin search → create → Ticket read-back');
  assert.deepEqual((await h.rows('SELECT external_object_id,sync_state FROM hubspot_object_links WHERE language_project_id=?',[task.id])).map(r=>[r.external_object_id,r.sync_state]),[[created.ticketId,'synced']]);
  h.check('exclusive task Ticket creation checks the Project and unique key before POST and reads the result back');
 }

 const ledgerRow=async()=>(await links()).find(row=>row.external_project_id===mapped.id);
 const bindings=()=>h.rows('SELECT project_id,auto_ticket FROM hubspot_project_bindings ORDER BY project_id');
 if(mode==='ledger') {
  // Ledger mode alone (release 1): the page can be read, and no link can be made.
  h.step('linking switched off');
  const row=await ledgerRow();
  // A link as the page sends it, for an attempt (design §6.5): the switch is what refuses it.
  const refused=await actors.pm.send(api+'/'+encodeURIComponent(row.id)+'/bindings',{operationId:'e2e-off-'+randomUUID(),revision:Number(row.revision),projectIds:['e2e-p1']});
  assert.equal(refused.status,409);assert.equal((await refused.json()).code,'HUBSPOT_BINDING_DISABLED');
  // Nor is an attempt to link opened (design §6.5).
  const notOpened=await actors.pm.send(api+'/operations',{operationId:'e2e-off-'+randomUUID(),linkId:row.id,projectIds:['e2e-p1'],versions:{'e2e-p1':0}});
  assert.equal(notOpened.status,409);assert.equal((await notOpened.json()).code,'HUBSPOT_BINDING_DISABLED');
  assert.equal(Number((await h.rows('SELECT COUNT(*) n FROM hubspot_link_operations'))[0].n),0);
  const page=await (await actors.pm.send(api+'?view=unlinked')).json();
  assert.deepEqual([page.bindingEnabled,page.counts.unlinked,page.rows.map(r=>r.externalProjectId).sort()],[false,2,[mapped.id,unmapped.id]]);
  assert.deepEqual(await bindings(),[]);
  h.check('without the linking switch the list is readable and linking is refused');
 }
 if(mode==='binding') {
  const pm=actors.pm,json=async response=>({status:response.status,body:await response.json()});
  /** A link through the routes, as the page sends it (design §6.5): an attempt is opened for these projects at the
   * versions the server gives, and the link is sent for that attempt. A refused link ends its attempt, so each link
   * opens its own. An attempt that is not opened is answered as the opening was. */
  const linkVia=async(linkId,body)=>{
   const operationId='e2e-'+randomUUID(),versions={};
   for(const id of body.projectIds)versions[id]=(await json(await pm.send(api+'/operations?projectId='+encodeURIComponent(id)))).body.version??0;
   const opened=await json(await pm.send(api+'/operations',{operationId,linkId,projectIds:body.projectIds,versions}));
   if(opened.status!==200)return opened;
   assert.equal(opened.body.state,'open');
   return json(await pm.send(api+'/'+linkId+'/bindings',{operationId,...body}));
  };
  h.step('list and candidates');
  const page=await json(await pm.send(api+'?view=unlinked'));
  assert.deepEqual([page.status,page.body.bindingEnabled,page.body.counts,page.body.rows.map(r=>[r.externalProjectId,r.binding,r.ticketCount]).sort()],
   [200,true,{linked:0,unlinked:2,dismissed:0,views:{all:2,linked:0,unlinked:2,dismissed:0},stages:{all:2,active:2,completed:0},ready:2},[[mapped.id,'unlinked',1],[unmapped.id,'unlinked',0]]]);
  assert.deepEqual((await json(await pm.send(api+'?q='+encodeURIComponent('aurora PACKAGE')+'&view=unlinked'))).body.rows.map(r=>r.externalProjectId),[mapped.id]);
  const offered=await json(await pm.send(api+'/candidates?clientId=hs-client'));
  // The Project of a company nobody mapped is offered too, and marked: the PM would have to confirm its company.
  assert.deepEqual(offered.body.candidates.map(c=>[c.externalProjectId,c.binding,c.needsCompanyConfirmation,c.blocked]).sort(),
   [[mapped.id,'unlinked',false,null],[unmapped.id,'unlinked',true,null]]);
  for(const path of [api,api+'/candidates?clientId=hs-client',api+'/'+(await ledgerRow()).id]) assert.equal((await actors.sales.send(path)).status,403,'Sales does not read the HubSpot Projects page');
  assert.equal((await actors.editor.send(api)).status,403);
  h.check('the HubSpot Projects list and the candidates of a customer are read from the ledger, by a PM who may link');

  h.step('link two projects');
  let row=await ledgerRow();
  // Round 7A, review 2 (N05): a first link of a Project that has a Ticket is made for what the PM confirmed. A request
  // that confirms nothing is told what there is to confirm, and links nothing.
  const unconfirmed=await linkVia(row.id,{revision:Number(row.revision),projectIds:['e2e-p2','e2e-p1']});
  assert.deepEqual([unconfirmed.status,unconfirmed.body.code,unconfirmed.body.firstLink?.ticketIds,unconfirmed.body.firstLink?.ticketsElsewhere,(await bindings()).length],
   [409,'HUBSPOT_BIND_FIRST_LINK_CHANGED',['920100001'],0,0]);
  const wrong=await linkVia(row.id,{revision:Number(row.revision),projectIds:['e2e-p2','e2e-p1'],firstLink:{baselineCount:1,digest:'0'.repeat(64)}});
  assert.deepEqual([wrong.status,wrong.body.code,(await bindings()).length],[409,'HUBSPOT_BIND_FIRST_LINK_CHANGED',0]);
  const linked=await linkVia(row.id,{revision:Number(row.revision),projectIds:['e2e-p2','e2e-p1'],firstLink:{baselineCount:1,digest:unconfirmed.body.firstLink.digest}});
  assert.deepEqual([linked.status,linked.body.first,linked.body.bindingModel,linked.body.bound.map(b=>[b.projectId,b.autoTicket]),linked.body.baselineTicketIds],
   [200,true,'shared',[['e2e-p1',true],['e2e-p2',true]],['920100001']]);
  const shape=async()=>(await h.rows('SELECT binding_model,sync_state,client_id,confirmed_company_id,baseline_ticket_ids FROM hubspot_project_links WHERE id=?',[row.id])).map(r=>Object.values(r))[0];
  assert.deepEqual(await shape(),['shared','synced','hs-client','22','["920100001"]']);
  assert.deepEqual((await bindings()).map(b=>[b.project_id,b.auto_ticket]),[['e2e-p1',1],['e2e-p2',1]]);
  // A page that is out of date is told to reload; a project that is already linked is refused by name, and nothing changes.
  // An attempt for a project that is not there (or not this PM's) is not even opened (design §6.5).
  const stale=await linkVia(row.id,{revision:Number(row.revision),projectIds:['e2e-p1']});
  assert.deepEqual([stale.status,stale.body.code],[409,'HUBSPOT_CONFLICT']);
  const notThere=await linkVia(row.id,{revision:linked.body.revision,projectIds:['e2e-p1','e2e-none']});
  assert.deepEqual([notThere.status,notThere.body.code],[404,'HUBSPOT_NOT_FOUND']);
  const again=await linkVia(row.id,{revision:linked.body.revision,projectIds:['e2e-p1']});
  assert.deepEqual([again.status,again.body.code,again.body.rejected],[409,'HUBSPOT_BIND_REFUSED',[{projectId:'e2e-p1',code:'ALREADY_LINKED'}]]);
  // Every attempt ended with its answer: none is left holding a project.
  assert.equal(Number((await h.rows("SELECT COUNT(*) n FROM hubspot_link_operations WHERE state='open'"))[0].n),0);
  assert.equal((await bindings()).length,2);
  assert.equal(h.fake.writes.length,0,'Linking writes nothing to HubSpot');
  h.check('two AIGC projects are linked to one HubSpot Project in one request; a refused selection links nothing and says why');

  h.step('sync with a shared Project');
  await settled(await round(),await h.sync(actors.pm));
  assert.deepEqual(await shape(),['shared','synced','hs-client','22','["920100001"]']);
  assert.equal((await bindings()).length,2);
  assert.equal(Number((await h.rows('SELECT COUNT(*) n FROM hubspot_sync_jobs'))[0].n),0);
  assert.equal(Number((await h.rows('SELECT COUNT(*) n FROM hubspot_project_links WHERE op IS NOT NULL'))[0].n),0);
  assert.equal(h.fake.writes.length,0,'A sync round with a shared Project writes nothing to HubSpot');
  h.check('a full sync round leaves the shared Project linked and writes nothing');

  h.step('detail, switch and taking off');
  const detail=await json(await pm.send(api+'/'+row.id));
  assert.deepEqual([detail.status,detail.body.bindingModel,detail.body.bindingCount,detail.body.hiddenBindingCount,detail.body.visibleBindings.map(b=>b.projectId),detail.body.ticketSummary.total,detail.body.ticketSummary.baseline,detail.body.actions],
   [200,'shared',2,0,['e2e-p1','e2e-p2'],1,1,['bind']]);
  assert.equal((await json(await pm.send(api+'?view=linked'))).body.rows.some(r=>r.externalProjectId===mapped.id && r.bindingCount===2 && r.ownBindingCount===2),true);
  let revision=detail.body.project.revision;
  const off=await json(await pm.send(api+'/'+row.id+'/bindings/e2e-p2',{revision,autoTicket:false},'PATCH'));
  assert.deepEqual([off.status,off.body.autoTicket,off.body.withdrawn],[200,false,0]);revision=off.body.revision;
  assert.deepEqual((await bindings()).map(b=>[b.project_id,b.auto_ticket]),[['e2e-p1',1],['e2e-p2',0]]);
  // Turning it on is confirmed for the number of Tickets the detail shows; another number is told back and nothing is done.
  const due=(await json(await pm.send(api+'/'+row.id))).body.visibleBindings.find(b=>b.projectId==='e2e-p2').ticketCandidates;
  const changed=await json(await pm.send(api+'/'+row.id+'/bindings/e2e-p2',{revision,autoTicket:true,confirmedCandidates:due+1},'PATCH'));
  assert.deepEqual([changed.status,changed.body.code,changed.body.candidates],[409,'HUBSPOT_TICKET_PREVIEW_CHANGED',due]);
  const on=await json(await pm.send(api+'/'+row.id+'/bindings/e2e-p2',{revision,autoTicket:true,confirmedCandidates:due},'PATCH'));
  assert.deepEqual([on.status,on.body.autoTicket,on.body.candidates],[200,true,due]);revision=on.body.revision;
  assert.equal(h.fake.writes.length,0,'The switch writes nothing to HubSpot');
  for(const [id,last] of [['e2e-p2',false],['e2e-p1',true]]) {
   const gone=await json(await pm.send(api+'/'+row.id+'/bindings/'+id,{revision},'DELETE'));
   assert.deepEqual([gone.status,gone.body.unlinked,gone.body.bindingModel],[200,last,last?'exclusive':'shared'],id);revision=gone.body.revision;
  }
  assert.deepEqual(await shape(),['exclusive','staging',null,null,'[]']);
  assert.deepEqual(await bindings(),[]);
  const audited=await h.rows("SELECT action,COUNT(*) n FROM audit_logs WHERE action LIKE 'hubspot.project.%' GROUP BY action ORDER BY action");
  // The switch was turned twice (off, then on for the confirmed number); the refused attempt left no trace.
  assert.deepEqual(audited.map(r=>[r.action,Number(r.n)]),[['hubspot.project.auto_ticket',2],['hubspot.project.bind',2],['hubspot.project.unbind',2]]);
  h.check('the automatic-Ticket switch and taking projects off go through the routes; the last one leaves the Project unlinked');

  h.step('take in by ID');
  // Round 7A decision (2026-12-16): before release 2, find out whether taking a Project in by its ID adds an item to the
  // PM's 「HubSpot 待补齐」 queue (the server's stagedCounts.waiting, and the unlinked Projects in staging or review the page
  // counts). Recorded, not asserted: what to do with the live Projects made before go-live is decided on it.
  const queueOf=async()=>{const hubspot=(await json(await pm.send('/api/platform'))).body.hubspot;
   return {stagedCounts:hubspot?.stagedCounts??null,staged:(hubspot?.projectLinks??[]).filter(l=>l.clientId==null&&l.requestId==null&&l.projectId==null&&['staging','pending_review'].includes(l.syncState)).map(l=>l.externalProjectId).sort()};};
  const queueBefore=await queueOf();
  const named=await json(await pm.send(api+'/ingest',{externalProjectId:early.id}));
  assert.deepEqual([named.status,named.body.created,named.body.project.externalProjectId,named.body.project.binding],[200,true,early.id,'unlinked']);
  const twice=await json(await pm.send(api+'/ingest',{externalProjectId:early.id}));
  assert.deepEqual([twice.status,twice.body.created,twice.body.linkId],[200,false,named.body.linkId]);
  assert.deepEqual((await links()).map(r=>r.external_project_id),[mapped.id,unmapped.id,early.id]);
  assert.equal((await json(await pm.send(api+'/ingest',{externalProjectId:'939999999'}))).body.code,'HUBSPOT_BIND_PROJECT_INELIGIBLE');
  assert.equal(h.fake.writes.length,0,'Nothing through ingestion wrote to HubSpot');
  const [ingested]=await h.rows('SELECT sync_state,client_id,binding_model,intake_flags_json FROM hubspot_project_links WHERE external_project_id=?',[early.id]);
  h.report.ingestQueue={before:queueBefore,after:await queueOf(),ingested:{...ingested,earlyId:early.id}};
  console.log('INGEST QUEUE '+JSON.stringify(h.report.ingestQueue));
  h.check('a Project created before the cut-off is taken in by its ID, once');

  h.step('shared task Tickets');
  const dueDate='2099-12-31',createdProjects=[];
  for(const name of ['Aurora main feature','Aurora credits']) {
   const project=await h.action(pm,'project.create',{clientId:'hs-client',name,requirements:'Produce an Aurora clip',dueDate,planningOnly:'true'});
   assert.ok(project.projectId);createdProjects.push(project.projectId);
  }
  const [projectId]=createdProjects;
  await h.setMode('controlled_bidirectional');
  // As the page links: confirmed for the Ticket the server showed.
  const ask=async body=>linkVia(row.id,{revision:Number((await ledgerRow()).revision),projectIds:createdProjects,...body});
  const shown=(await ask({})).body.firstLink;
  assert.deepEqual([shown?.ticketIds,shown?.ticketCount],[['920100001'],1]);
  const bind=await ask({firstLink:{baselineCount:1,digest:shown.digest}});
  assert.deepEqual([bind.status,bind.body.bound.map(b=>b.autoTicket),bind.body.baselineTicketIds],[200,[true,true],['920100001']]);
  const changeAuto=async(autoTicket,confirmedCandidates)=>{
   const current=await ledgerRow();
   const result=await json(await pm.send(api+'/'+row.id+'/bindings/'+projectId,{revision:Number(current.revision),autoTicket,confirmedCandidates},'PATCH'));
   assert.deepEqual([result.status,result.body.autoTicket,result.body.candidates],[200,autoTicket,confirmedCandidates??0]);
  };
  await changeAuto(false);await changeAuto(true,0);
  const video=await h.action(pm,'project.video.add',{projectId,name:'Aurora film',languages:'["en-US","zh-CN"]',brief:'Produce the agreed film',dueDate});
  assert.equal(video.languageIds.length,2);
  const taskLinks=()=>h.rows('SELECT language_project_id,external_object_id,sync_state,intake_flags_json FROM hubspot_object_links WHERE project_id=? ORDER BY language_project_id',[projectId]);
  const fullRound=async()=>settled(await round(),await h.sync(pm));
  await fullRound();
  const claimed=await taskLinks();
  assert.deepEqual(claimed.map(r=>r.language_project_id),[...video.languageIds].sort());
  assert.equal(h.fake.writes.length,2);
  for(const link of claimed){
   const write=h.fake.writes.find(w=>w.ticketId===link.external_object_id);
   assert.ok(write);
   assert.deepEqual([link.sync_state,write.kind,write.properties.aigc_origin_key,write.companyIds,write.projectIds],
    ['synced','ticket.create','task:'+link.language_project_id,['22'],[mapped.id]]);
   assert.ok(h.fake.calls.some(call=>call.method==='GET'&&call.path==='/crm/v3/objects/tickets/'+write.ticketId));
  }
  await fullRound();
  assert.equal(h.fake.writes.length,2);assert.deepEqual((await taskLinks()).map(r=>r.external_object_id),claimed.map(r=>r.external_object_id));
  h.check('two unassigned versions create two Tickets under the shared Project once, alongside the hand-made Ticket');

  h.step('automatic Tickets off for one project');
  await changeAuto(false);
  const {languageId}=await h.action(pm,'project.language.add',{projectId,videoId:video.videoId,languageCode:'ja-JP',requirements:'Japanese version'});
  assert.ok(languageId);await fullRound();
  assert.equal(h.fake.writes.length,2);assert.equal((await taskLinks()).length,2);
  assert.equal((await bindings()).find(b=>b.project_id===createdProjects[1]).auto_ticket,1);
  h.check('one project can turn automatic Tickets off without affecting its neighbour');

  // Do all slow production work before opening the 10-second HTTP race. The final sign-off itself runs while POST waits.
  const {file,ready}=await prepareCustomerPreview(h,actors,{id:languageId});
  h.step('deliver while the create answer is held');
  const hold=crm.holdNext('ticket.create','after');
  let arrived=false;
  hold.arrived.then(()=>{arrived=true;});
  try {
   await changeAuto(true,1);
   await eventually(()=>arrived,'shared create reached the fixture',90000);
   assert.equal(h.fake.writes[2].properties.aigc_origin_key,'task:'+languageId);
   await h.action(actors.sales,'sales.customer_feedback',{decision:'confirmed',fileId:file.current_version_id,languageProjectId:languageId,
    expectedRevision:ready.revision,comments:'Customer confirmed the final'});
   const [during]=await h.rows("SELECT lp.status,j.state,j.payload_json,d.id FROM language_projects lp JOIN deliveries d ON d.language_project_id=lp.id JOIN hubspot_object_links o ON o.language_project_id=lp.id JOIN hubspot_sync_jobs j ON j.link_id=o.id WHERE lp.id=? AND j.operation='create'",[languageId]);
   assert.deepEqual([during.status,during.state,JSON.parse(during.payload_json).delivery],['已交付','running',{receiptId:during.id}]);
  } finally {hold.release();}
  const reviewed=await eventually(async()=>(await taskLinks()).find(r=>r.language_project_id===languageId&&r.sync_state==='pending_review'),'delivered before link review');
  assert.equal(reviewed.external_object_id,h.fake.writes[2].ticketId);
  assert.ok(JSON.parse(reviewed.intake_flags_json).includes('delivered_before_link'));
  assert.equal(h.fake.writes.length,3);
  assert.equal(Number((await h.rows("SELECT COUNT(*) n FROM hubspot_sync_jobs WHERE operation='patch'"))[0].n),0);
  h.check('delivery before the POST answer succeeds locally and requires review without explicit acceptance');
 }
},{expectedChecks:{request:5,ledger:6,binding:16}[mode],settings:{HUBSPOT_INTAKE_UNIT:'project',HUBSPOT_PROJECT_INTAKE_SINCE:since,HUBSPOT_SHARED_COMPANIES:'',HUBSPOT_SOURCE_ID:fixtureIdentity.source,
 ...(mode!=='ledger'?{HUBSPOT_CREATE_ENABLED:'1',HUBSPOT_UNIQUE_REQUEST_ID_VERIFIED:'1',HUBSPOT_OWNER_EMAILS:JSON.stringify({'91':email('sales'),'95':email('pm')})}:{}),
 ...(mode!=='request'?{HUBSPOT_PROJECT_INTAKE_MODE:'ledger'}:{}),
 ...(mode==='binding'?{HUBSPOT_SHARED_BINDING_ENABLED:'1',HUBSPOT_SHARED_TICKET_ENABLED:'1'}:{})}});
try {await suite('request');await suite('ledger');await suite('binding');}
catch(error) {reportFailure('HubSpot isolated Project E2E',error);}
