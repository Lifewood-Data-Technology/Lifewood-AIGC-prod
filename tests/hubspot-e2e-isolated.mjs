// Run with Node 24 --experimental-transform-types --import ./tests/support/register.mjs.
import assert from 'node:assert/strict';
import {withHubSpotHarness,webhookChecks,intake,accept,finishLifecycle,eventually,email,reportFailure} from './isolated/hubspot-harness.mjs';
import {syntheticTicket} from './isolated/hubspot-fake-server.mjs';
import {insertInto} from './isolated/acceptance-data.mjs';
import {enqueueHubSpotStartDate} from '../db/hubspot-integration.ts';
await withHubSpotHarness(async h=>{
 await webhookChecks(h);
 const {actors,request}=await intake(h);
 const scope=await accept(h,actors,request);
 // A historical ticket has no intake; binding must cross both permission and scope gates.
 const history=syntheticTicket('910000002');history.properties.hs_pipeline_stage='4243065539';h.fake.tickets.set(history.id,history);
 await insertInto(h.db,'projects',{id:'hs-history-project',client_id:'hs-client',name:'Aurora archive',project_owner_email:email('pm'),sales_email:email('sales'),status:'制作中',revision:1});
 // 2026-12-18: a ticket completed in HubSpot links only to work delivered in AIGC.
 await insertInto(h.db,'project_videos',{id:'hs-history-video',project_id:'hs-history-project',video_code:'V1',name:'Archive film'});
 await insertInto(h.db,'language_projects',{id:'hs-history-task',project_id:'hs-history-project',video_id:'hs-history-video',language:'English',language_code:'en-US',status:'已交付',editor_email:email('editor'),reviewer_email:email('qc'),revision:1});
 h.step('historical binding scope confirmation');
 const bind={projectId:'hs-history-project',languageProjectId:null,ticketId:history.id};
 for(const role of ['sales','outsider','editor','qc','admin'])assert.equal((await actors[role].send('/api/integrations/hubspot/bind/lookup',bind)).status,403);
 const lookup=await actors.pm.send('/api/integrations/hubspot/bind/lookup',bind);assert.equal(lookup.status,200);const proof=await lookup.json();
 const changed=await actors.pm.send('/api/integrations/hubspot/bind/confirm',{...bind,ticketId:'910000003',confirmationTicket:proof.confirmationTicket});assert.equal(changed.status,409);
 const confirmed=await actors.pm.send('/api/integrations/hubspot/bind/confirm',{...bind,confirmationTicket:proof.confirmationTicket});assert.equal(confirmed.status,200);const receipt=await confirmed.json();
 const replay=await actors.pm.send('/api/integrations/hubspot/bind/confirm',{...bind,confirmationTicket:proof.confirmationTicket});assert.equal(replay.status,200);assert.deepEqual(await replay.json(),receipt);
 assert.equal((await h.rows('SELECT sync_state FROM hubspot_object_links WHERE id=?',[receipt.linkId]))[0].sync_state,'history_only');h.check('binding scope confirmation and idempotent history-only receipt');
 await finishLifecycle(h,actors,scope);
 for(const [id,options] of [['910000003',{lostResponse:true}],['910000004',{readonly:true}],['910000005',{deliveryOnly:true}]]){
  h.fake.tickets.set(id,syntheticTicket(id));
  // Separate actor's four/minute sync budget; background polling remains the real worker.
  h.step('additional intake '+id);
  await h.sync(actors.sales);
  const next=await eventually(async()=> (await h.rows('SELECT r.* FROM project_requests r JOIN hubspot_object_links l ON l.request_id=r.id WHERE l.external_object_id=?',[id]))[0],'additional intake',90000);
  await finishLifecycle(h,actors,await accept(h,actors,next),options);
 }
// 6 webhook + intake + accept + binding + 6 (Accepted) + 8 (lost response) + 6 (writeback off) + 8 (delivery-only Sales) = 37 checks.
},{expectedChecks:37}).catch(error=>reportFailure('HubSpot isolated E2E',error));

// Each worker starts with its own setting. Queue in-process with the producer enabled, modelling an already queued
// update when the worker starts with its switch off. Only the built application's worker talks to the local CRM.
for(const enabled of [true,false]) await withHubSpotHarness(async h=>{
 const {actors,request}=await intake(h);
 const scope=await accept(h,actors,request,{taskScope:true}),{link,task}=scope;
 h.step('enqueue the task Start Date');
 await h.setMode('controlled_bidirectional');
 const day=new Date().toISOString().slice(0,10),value=day+'T00:00:00.000Z';
 const config={portalId:'700',pipelineId:'31',ticketUpdateEnabled:true};
 let sequence;
 await h.db.beginTransaction();
 try {
  await h.db.execute('UPDATE language_projects SET production_start_date=? WHERE id=?',[day,task.id]);
  const result=await enqueueHubSpotStartDate(h.db,config,link.id);
  assert.ok(result.queued>0);sequence=result.queued;
  await h.db.commit();
 } catch(error) {await h.db.rollback();throw error;}
 const job=async()=>(await h.rows('SELECT * FROM hubspot_sync_jobs WHERE link_id=? AND sequence_no=?',[link.id,sequence]))[0];
 const current=async()=>(await h.rows('SELECT * FROM hubspot_object_links WHERE id=?',[link.id]))[0];
 const sync=async()=>{
  const run=await h.sync(actors.sales);
  await eventually(async()=>(await h.rows("SELECT lease_owner FROM hubspot_connections WHERE id='hs-connection'"))[0].lease_owner!==run.runId,'requested sync finishes',120000);
 };
 await sync();
 if(!enabled) {
  const waiting=await eventually(async()=>{const j=await job();return j.result_code==='FEATURE_DISABLED'&&j;},'disabled update waits',90000);
  assert.deepEqual([waiting.operation,waiting.state,Number(waiting.attempts),waiting.dispatched_ms],['update','pending',0,null]);
  assert.equal((await current()).sync_state,'outbox_pending');
  assert.deepEqual(h.fake.writes,[]);
  h.check('disabled update waits without a PATCH');
  return;
 }
 await eventually(async()=>(await job()).state==='applied','verified Start Date update',90000);
 const verify=async()=>{
  assert.deepEqual(h.fake.writes,[{method:'PATCH',ticketId:link.external_object_id,properties:{aigc_start_date:value}}]);
  assert.equal(h.fake.tickets.get(link.external_object_id).properties.aigc_start_date,value);
  const row=await current();
  assert.deepEqual([row.sync_state,row.head_sequence_no,row.conflict_snapshot_json,JSON.parse(row.raw_snapshot_json).properties.aigc_start_date],['synced',null,null,value]);
  return row;
 };
 const applied=await verify();
 h.check('one verified Start Date PATCH on a language task');
 await eventually(async()=>!(await h.rows('SELECT lease_owner FROM hubspot_connections'))[0].lease_owner,'update worker released');
 const start=h.fake.calls.length;
 await sync();
 assert.ok(h.fake.calls.slice(start).some(call=>call.method==='GET'&&call.path==='/crm/v3/objects/tickets/'+link.external_object_id));
 assert.equal((await verify()).revision,applied.revision);
 h.check('the next sync reads its own update without a review or repeat PATCH');
 await finishLifecycle(h,actors,scope,{appliedUpdate:sequence});
 assert.equal(h.fake.tickets.get(link.external_object_id).properties.hs_pipeline_stage,'4243065539');
 assert.equal(h.fake.tickets.get(link.external_object_id).properties.aigc_start_date,value);
 h.check('delivery closes the same Ticket and preserves its Start Date');
},{settings:{HUBSPOT_TICKET_UPDATE_ENABLED:enabled?'1':'0'},expectedChecks:enabled?11:3}).catch(error=>reportFailure('HubSpot Start Date E2E',error));
