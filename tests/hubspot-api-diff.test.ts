import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import type { PoolConnection } from "mysql2/promise";
import { diffTicket, resolveTicket, uncertainJobs } from "../db/hubspot-api-diff";
import { dispatchHubSpotHead, type HubSpotWorkerOptions } from "../runtime/hubspot-jobs";
import type { Actor } from "../db/hubspot-api-access";
import { hubspotStageIds } from "../lib/hubspot-contract";
import type { HubSpotTicket } from "../db/hubspot-integration";
import { hubspotSql as sql } from "../db/hubspot-sql";
import { hubspotProjectSql as psql } from "../db/hubspot-project-sql";

function scenario(established=false, stagedClaim?:string) {
  const now=Date.now(), actor:Actor={email:"pm@example.test",role:"project",guards:[]};
  const latest:HubSpotTicket={id:"77",portalId:"10",archived:false,primaryCompanyId:"19",properties:{subject:"Remote title",content:"Updated",
    service_type:"video_generation",hs_pipeline:"22",hs_pipeline_stage:"4243065534",hs_lastmodifieddate:String(now),
    aigc_language:"Japanese",target_completion_date:"2026-12-05",hubspot_owner_id:"55"}};
  const base={...latest,properties:{...latest.properties,content:"Original"}};
  const projectId=established?"project":null;
  const request={id:"r",pm_email:null,sales_email:"sales@example.test",client_id:"c",project_id:projectId,revision:4,plan_version:2,
    status:established?"accepted":"submitted",planning_json:"{}",recycle_revision:0,title:"Local",requirements:"Local body",due_date:"2026-12-04",language_codes:'["ja-JP"]',videos_json:"[]"};
  const link={id:"link",connection_id:"connection",client_id:"c",project_id:projectId,language_project_id:null,request_id:"r",external_object_id:"77",
    sync_state:"pending_review",head_sequence_no:null,hs_merged_object_ids:"[]",remote_modified_ms:now,raw_snapshot_json:JSON.stringify(latest),
    conflict_snapshot_json:JSON.stringify({base,remote:latest}),revision:6,intake_flags_json:"[]"};
  const logs=new Map<string,string>(),calls:string[]=[];
  if(stagedClaim) Object.assign(link,{request_id:null,sync_state:"staging",conflict_snapshot_json:null});
  const state={readCount:0,changed:false,documentWrites:0,uncertain:false};
  const c={async execute(q:string,args:unknown[]=[]) {
    calls.push(q);
    if(q===sql.C01) return [[{id:link.connection_id,portal_id:"10",pipeline_id:"22",mode:"readonly_poll"}]];
    if(q===sql.K01) return [[{now_ms:now}]];
    if(q===sql.L02 || q===sql.L10) return [[link]];
    if(q.startsWith("SELECT c.id FROM clients")) return [[{id:"c"}]];
    if(q===psql.P113) return [stagedClaim ? [{remote_object_id:stagedClaim,project_id:"someone-elses-project",dispatched_ms:now}] : []];
    if(q===psql.P115 && stagedClaim && stagedClaim!=="99") return [[{claimed_id:stagedClaim,link_id:link.id,external_object_id:"77",alias_id:"88"}]];
    if(q===sql.J10) return [state.uncertain?[{sequence_no:7}]:[]];
    if(q===sql.B01) return [[request]];
    if(q===sql.B06) return [[{id:"c",owner_email:request.sales_email}]];
    if(q===sql.B07) return [[{id:projectId,project_owner_email:actor.email,client_id:"c"}]];
    if(q.startsWith("SELECT id,revision,video_id") || q.startsWith("SELECT scope_id FROM business_deletion_locks")) return [[]];
    if(q.startsWith("SELECT email FROM accounts")) return [[{email:request.sales_email}]];
    if(q===sql.B03) {request.revision++;request.title=String(args[0]);return [{affectedRows:1}];}
    if(q===sql.B04) return [{affectedRows:1}];
    if(q===sql.B05) return [[{id:"document"}]];
    if(q===sql.B09) {state.documentWrites++;return [{affectedRows:1}];}
    if(q===sql.L06) {
      link.raw_snapshot_json=String(args[8]);
      Object.assign(link,{inbound_sync_hash:args[11],last_outbound_hash:args[12]});
      link.sync_state=String(args[6]);link.conflict_snapshot_json=args[9] as string;link.revision++;return [{affectedRows:1}];
    }
    if(q===sql.R02) return [logs.has(String(args[2]))?[{details_json:logs.get(String(args[2]))}]:[]];
    if(q===sql.R01) {
      if(args[1]==="hubspot.diff.resolve") logs.set(String(args[3]),String(args[4]));
      return [{affectedRows:1}];
    }
    if(q.startsWith("INSERT INTO audit_logs")) return [{affectedRows:1}];
    if(q===psql.P14 || q===psql.P69 || q===psql.P70) return [[]];
    // Round 7A (Codex review 7): who holds the Ticket's IDs. No other project's or request's link does here.
    if(q===psql.P115) return [[]];
    throw Error("Unexpected SQL in diff test");
  }} as unknown as PoolConnection;
  const service={db:{transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(c)},
    config:{portalId:"10",pipelineId:"22",timeZone:"UTC",companyClients:{"19":"c"},ownerEmails:{"55":request.sales_email}},
    async read(){state.readCount++;return state.changed?{...latest,properties:{...latest.properties,content:"Raced"}}:latest;}};
  const diff=()=>diffTicket(actor,"link",service);
  const resolve=(body:Record<string,unknown>)=>resolveTicket(actor,"link",body,service);
  return {diff,resolve,link,request,state,calls,latest,jobs:()=>uncertainJobs(actor,"link",service)};
}
test("review: resolving a content change preserves verified Rework ownership only from local storage",async()=>{
  for(const local of [true,false]){
    const h=scenario(true);
    h.latest.properties.hs_pipeline_stage=hubspotStageIds.Rework;
    h.link.raw_snapshot_json=JSON.stringify({...h.latest,localRework:local});
    h.latest.localRework=true;
    h.link.conflict_snapshot_json=JSON.stringify({base:h.latest,remote:h.latest});
    if(!local) h.link.intake_flags_json='["external_rework"]';
    await h.resolve({...await h.diff(),decision:"keep_local",receiptId:randomUUID()});
    assert.equal(JSON.parse(h.link.raw_snapshot_json).localRework,local?true:undefined);
  }
});
test("upgrade: resolving an old Completed snapshot keeps a matching outbound receipt current",async()=>{
  const h=scenario(true);
  h.latest.properties.hs_pipeline_stage=hubspotStageIds.Completed;
  const {hashHubSpotProperties}=await import("../lib/hubspot-contract");
  const hash=Buffer.from(await hashHubSpotProperties(h.latest.properties,1),"hex");
  Object.assign(h.link,{inbound_sync_hash:hash,last_outbound_hash:hash,raw_snapshot_json:JSON.stringify(h.latest),
    conflict_snapshot_json:JSON.stringify({base:h.latest,remote:h.latest})});
  h.latest.properties.rework_count=null;
  await h.resolve({...await h.diff(),decision:"keep_local",receiptId:randomUUID()});
  assert.deepEqual(Reflect.get(h.link,"last_outbound_hash"),Buffer.from(await hashHubSpotProperties(h.latest.properties),"hex"));
});
test("upgrade: an existing conflict can be resolved before the next poll without ignoring known fields",async()=>{
  const h=scenario();
  Object.assign(h.latest.properties,{rework_count:"4",rework_completion_date:null});
  const view=await h.diff();
  assert.equal((await h.resolve({...view,decision:"keep_local",receiptId:randomUUID()})).syncState,"synced");
  const v2=scenario();
  v2.latest.properties.rework_count="4";
  v2.link.conflict_snapshot_json=JSON.stringify({base:v2.latest,remote:v2.latest});
  const current=await v2.diff();
  v2.latest.properties.rework_count="5";
  await assert.rejects(v2.resolve({...current,decision:"keep_local",receiptId:randomUUID()}),{status:409});
});
test("N02: a cached staging link cannot reveal a Ticket claimed by another project's open create, including via an alias",async()=>{
  for(const id of ["77","88"]) {
    const {diff,jobs}=scenario(false,id);
    await assert.rejects(diff(),{status:404,code:"HUBSPOT_NOT_FOUND"});
    await assert.rejects(jobs(),{status:404,code:"HUBSPOT_NOT_FOUND"});
  }
  const other=scenario(false,"99");
  assert.equal((await other.diff()).remote.content,"Updated");
  assert.deepEqual((await other.jobs()).items,[]);
});
test("unclaimed PM diff is whitelisted; stale resume and changed CRM data preserve local revisions",async()=>{
  const {diff,resolve,request,state}=scenario();const view=await diff();
  assert.equal(view.local?.title,"Local");assert.equal(view.base.content,"Original");assert.equal(view.remote.content,"Updated");
  assert.deepEqual(view.actions,["keep_local","accept_remote"]);assert.ok(!Object.hasOwn(view.remote,"hs_lastmodifieddate"));
  const body={...view,decision:"keep_local",receiptId:randomUUID()};
  await assert.rejects(resolve({...body,linkRevision:99}),{status:409});assert.equal(state.readCount,0);
  state.changed=true;await assert.rejects(resolve(body),{status:409});assert.equal(request.revision,4);
});
test("accepting the remote on submitted intake writes a revision and carries metadata once; reusing a receipt with different inputs conflicts",async()=>{
  const {diff,resolve,state,request}=scenario();const view=await diff();
  const body={...view,decision:"accept_remote",receiptId:randomUUID()};
  const receipt=await resolve(body);assert.equal(request.revision,5);assert.equal(request.title,"Remote title");assert.equal(state.documentWrites,1);
  assert.deepEqual(await resolve(body),receipt);assert.equal(state.readCount,1);assert.equal(state.documentWrites,1);
  await assert.rejects(resolve({...body,decision:"keep_local"}),{status:409});
});
test("an established project's remote decision records a frozen change request and preserves project data",async()=>{
  const {diff,resolve,link,request,calls}=scenario(true);const view=await diff();
  const receipt=await resolve({...view,decision:"accept_remote",receiptId:randomUUID()});
  assert.ok(receipt.changeRequestId);assert.equal(link.sync_state,"pending_review");assert.equal(request.revision,4);assert.ok(!calls.includes(sql.B03));
  const proposed=JSON.parse(link.conflict_snapshot_json).changeRequest;
  assert.equal(proposed.proposed.content,"Updated");assert.equal(proposed.local.title,"Local");
});
test("keep_local clears pending_review and allows dispatchHubSpotHead to dispatch the resumed queued job",async()=>{
  const now=Date.now(),actor:Actor={email:"pm@example.test",role:"project",guards:[]};
  const baseTicket:HubSpotTicket={id:"77",portalId:"10",archived:false,primaryCompanyId:"19",properties:{subject:"Remote title",content:"Original",
    service_type:"video_generation",hs_pipeline:"22",hs_pipeline_stage:hubspotStageIds["In Progress"],hs_lastmodifieddate:new Date(now-5000).toISOString(),
    aigc_language:"Japanese",target_completion_date:"2026-12-05",hubspot_owner_id:"55",hs_merged_object_ids:""}};
  const latest:HubSpotTicket={...baseTicket,properties:{...baseTicket.properties,content:"Updated remotely",hs_lastmodifieddate:new Date(now).toISOString()}};
  const receiptId=randomUUID();
  for(const uncertain of [false,true]){
    const conn={id:"connection",portal_id:"10",pipeline_id:"22",mode:"controlled_bidirectional",outbound_milestones:1,lease_owner:"worker",lease_until_ms:now+60000};
    const request={id:"r",pm_email:actor.email,sales_email:"sales@example.test",client_id:"c",project_id:null,revision:4,plan_version:2,
      status:"submitted",planning_json:"{}",recycle_revision:0,title:"Local",requirements:"Local body",due_date:"2026-12-04",language_codes:'["ja-JP"]',videos_json:"[]"};
    const link:Record<string,unknown>={id:"link",connection_id:"connection",client_id:"c",project_id:null,language_project_id:null,request_id:"r",external_object_id:"77",
      sync_state:"pending_review",head_sequence_no:7,hs_merged_object_ids:"[]",remote_modified_ms:now,raw_snapshot_json:JSON.stringify(latest),
      conflict_snapshot_json:JSON.stringify({base:baseTicket,remote:latest}),revision:6,intake_flags_json:"[]"};
    const job:Record<string,unknown>={sequence_no:7,link_id:"link",idempotency_key:"note:"+receiptId,operation:"note",expected_revision:6,
      payload_json:JSON.stringify({receiptId,before:baseTicket}),state:"pending",dispatched_ms:null,lease_owner:null,lease_until_ms:null,attempts:0,result_code:null};
    let notesSent=0;
    const c={async execute(q:string,args:unknown[]=[]){
      if(q===sql.C01)return [[conn]];
      if(q===sql.K01)return [[{now_ms:now}]];
      if(q===sql.L02 || q===sql.L10)return [[{...link}]];
      if(q===sql.L01)return [[{link_id:"link",alias_kind:"primary"}]];
      if(q===sql.A03)return [[{external_object_id:"77",alias_kind:"primary"}]];
      if(q===sql.B01)return [[request]];
      if(q===sql.B06)return [[{id:"c",owner_email:request.sales_email}]];
      if(q===sql.J10)return [uncertain?[{...job,state:"uncertain"}]:[]];
      if(q.startsWith("SELECT sequence_no,operation,payload_json FROM hubspot_sync_jobs"))return [[{...job}]];
      if(q.startsWith("UPDATE hubspot_sync_jobs SET expected_revision=?")){
        job.expected_revision=args[0];job.payload_json=args[1];return [{affectedRows:1}];
      }
      if(q===sql.L06){
        link.sync_state=String(args[6]);link.raw_snapshot_json=String(args[8]);link.conflict_snapshot_json=args[9] as string|null;link.revision=Number(link.revision)+1;
        return [{affectedRows:1}];
      }
      if(q===sql.J03)return [link.sync_state!=="pending_review" && job.state==="pending"?[{...job}]:[]];
      if(q===sql.J02)return [[{...job}]];
      if(q===sql.J04){Object.assign(job,{state:"running",lease_owner:args[0],lease_until_ms:args[1],attempts:1});return [{affectedRows:1}];}
      if(q===sql.J08){job.dispatched_ms=args[0];return [{affectedRows:1}];}
      if(q===sql.J05){job.state=args[0];job.result_code=args[1];return [{affectedRows:1}];}
      if(q===sql.J12)return [[]];
      if(q===sql.L11){link.head_sequence_no=args[0];link.sync_state=args[1];return [{affectedRows:1}];}
      if(q===sql.R02)return [[]];
      if(q.startsWith("SELECT") || q.startsWith("INSERT") || q===sql.R01)return q.startsWith("SELECT")?[[]]:[{affectedRows:1}];
      throw Error("Unexpected SQL: "+q);
    }} as unknown as PoolConnection;
    const db={transaction:<T>(fn:(conn:PoolConnection)=>Promise<T>)=>fn(c)};
    const config={portalId:"10",pipelineId:"22",timeZone:"UTC",companyClients:{"19":"c"},ownerEmails:{"55":request.sales_email},noteEnabled:true,workbenchOrigin:"https://app.example.test"};
    const transport:HubSpotWorkerOptions["transport"]={async page(){throw Error("unused")},async complete(){throw Error("unused")},
      async read(){return latest},async note(){notesSent++;return {id:"9009"}}};
    const view=await diffTicket(actor,"link",{db,config,read:async()=>latest});
    await resolveTicket(actor,"link",{...view,decision:"keep_local",receiptId:randomUUID()},{db,config,read:async()=>latest});
    if(uncertain){
      assert.equal(link.sync_state,"pending_review");
      assert.equal(await dispatchHubSpotHead({db,config,transport},"worker"),false);
      assert.equal(notesSent,0);
    } else {
      assert.equal(link.sync_state,"outbox_pending");
      assert.equal(link.revision,7);
      assert.equal(job.expected_revision,7);
      assert.equal(await dispatchHubSpotHead({db,config,transport},"worker"),true);
      assert.equal(notesSent,1);
      assert.equal(job.state,"applied");
      assert.equal(link.sync_state,"synced");
    }
  }
});
