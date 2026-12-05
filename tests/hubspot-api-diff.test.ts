import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import type { PoolConnection } from "mysql2/promise";
import { diffTicket, resolveTicket } from "../db/hubspot-api-diff";
import type { Actor } from "../db/hubspot-api-access";
import type { HubSpotTicket } from "../db/hubspot-integration";
import { hubspotSql as sql } from "../db/hubspot-sql";

function scenario(established=false) {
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
  const state={readCount:0,changed:false,documentWrites:0};
  const c={async execute(q:string,args:unknown[]=[]) {
    calls.push(q);
    if(q===sql.C01) return [[{id:link.connection_id,portal_id:"10",pipeline_id:"22",mode:"readonly_poll"}]];
    if(q===sql.K01) return [[{now_ms:now}]];
    if(q===sql.L02 || q===sql.L10) return [[link]];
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
      link.sync_state=String(args[6]);link.conflict_snapshot_json=args[9] as string;link.revision++;return [{affectedRows:1}];
    }
    if(q===sql.R02) return [logs.has(String(args[2]))?[{details_json:logs.get(String(args[2]))}]:[]];
    if(q===sql.R01) {
      if(args[1]==="hubspot.diff.resolve") logs.set(String(args[3]),String(args[4]));
      return [{affectedRows:1}];
    }
    if(q.startsWith("INSERT INTO audit_logs")) return [{affectedRows:1}];
    throw Error("Unexpected SQL in diff test");
  }} as unknown as PoolConnection;
  const service={db:{transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(c)},
    config:{portalId:"10",pipelineId:"22",timeZone:"UTC",companyClients:{"19":"c"},ownerEmails:{"55":request.sales_email}},
    async read(){state.readCount++;return state.changed?{...latest,properties:{...latest.properties,content:"Raced"}}:latest;}};
  const diff=()=>diffTicket(actor,"link",service);
  const resolve=(body:Record<string,unknown>)=>resolveTicket(actor,"link",body,service);
  return {diff,resolve,link,request,state,calls};
}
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
