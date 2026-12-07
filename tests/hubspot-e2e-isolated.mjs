// Run with Node 24 --experimental-transform-types --import ./tests/support/register.mjs.
import assert from 'node:assert/strict';
import {withHubSpotHarness,webhookChecks,intake,accept,finishLifecycle,eventually,email,reportFailure} from './isolated/hubspot-harness.mjs';
import {syntheticTicket} from './isolated/hubspot-fake-server.mjs';
import {insertInto} from './isolated/acceptance-data.mjs';
await withHubSpotHarness(async h=>{
 await webhookChecks(h);
 const {actors,request}=await intake(h);
 const scope=await accept(h,actors,request);
 // A historical ticket has no intake; binding must cross both permission and scope gates.
 const history=syntheticTicket('910000002');history.properties.hs_pipeline_stage='4243065539';h.fake.tickets.set(history.id,history);
 await insertInto(h.db,'projects',{id:'hs-history-project',client_id:'hs-client',name:'Aurora archive',project_owner_email:email('pm'),sales_email:email('sales'),status:'制作中',revision:1});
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
