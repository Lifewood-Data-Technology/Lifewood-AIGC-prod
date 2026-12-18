import test from "node:test";
import assert from "node:assert/strict";
import type {PoolConnection} from "mysql2/promise";
import {acceptedHubSpotScope,recordHubSpotDelivery} from "../db/hubspot-workflow.ts";
import {hubspotSql as sql} from "../db/hubspot-sql.ts";
import {hubspotStageIds,type HubSpotStage} from "../lib/hubspot-contract.ts";

const config={portalId:"1",pipelineId:"2",timeZone:"Asia/Singapore",companyClients:{},ownerEmails:{}};
type Task={status:string;signed_at:string|null;locked:number};
function fixture(state="synced",stage:HubSpotStage="Not Started",language="English",{mode="controlled_bidirectional",scopeTask="task" as string|null,tasks=[{status:"已交付",signed_at:"2026-12-05T00:00:00Z",locked:0}] as Task[],taskCode="en-US"}={}) {
  const props={hs_pipeline_stage:hubspotStageIds[stage],aigc_language:language,service_type:"video_generation",hs_pipeline:"2"};
  const link={id:"l",sync_state:state,external_object_id:"3",project_id:"p",language_project_id:scopeTask,
    raw_snapshot_json:JSON.stringify({properties:props}),connection_id:"c",intake_flags_json:"[]",revision:1,head_sequence_no:null as number|null,conflict_snapshot_json:null};
  const conn={id:"c",mode,outbound_milestones:1,portal_id:"1",pipeline_id:"2",revision:1};
  const scopes:{id:string;language_project_id:string|null}[]=[link];
  const calls:{statement:string;args:unknown[]}[]=[];
  // Jobs keyed by (link, idempotency key) so a replayed receipt finds its earlier job.
  const jobs=new Map<string,{sequence_no:number;operation:string;payload_json:string}>();
  const c={async execute(statement:string,args:unknown[]=[]) {
    calls.push({statement,args});
    if(statement===sql.C01)return [[conn]];
    if(statement===sql.L07 || statement===sql.L02)return [[link]];
    if(statement===sql.L04)return [scopes];
    if(statement===sql.K01)return [[{now_ms:100}]];
    if(statement===sql.J02){const job=jobs.get(String(args[0])+"|"+String(args[1]));return [job?[job]:[]];}
    if(statement.startsWith("UPDATE hubspot_sync_jobs SET state='superseded',result_code='DELIVERED'")){
      assert.match(statement,/idempotency_key LIKE 'rework:%'/);
      return [{affectedRows:0}];
    }
    if(statement===sql.J01){const sequence_no=jobs.size+4;jobs.set(String(args[0])+"|"+String(args[1]),{sequence_no,operation:String(args[2]),payload_json:String(args[3])});return [{affectedRows:1,insertId:sequence_no}];}
    if(statement===sql.L11){link.head_sequence_no=Number(args[0]);return [{affectedRows:1}];}
    if(statement.startsWith("SELECT lp.id,lp.status"))return [tasks];
    if(statement.startsWith("SELECT id,language_code"))return [[{id:"task",language_code:taskCode}]];
    assert.ok(statement===sql.L06,statement);
    return [{affectedRows:1,insertId:4}];
  }} as unknown as PoolConnection;
  const queued=()=>calls.filter(({statement})=>statement===sql.J01);
  const reviewed=()=>calls.some(({statement,args})=>statement===sql.L06 && args[6]==="pending_review");
  return {c,conn,scopes,calls,tasks,queued,reviewed};
}
test("request acceptance rejects each blocked link state, unresolved language or quantity and overlapping scope",async()=>{
  for(const [state,language,quantity] of [
    ["staging","English",1],["paused_scope_mismatch","English",1],["paused_recycled","English",1],["pending_review","English",1],
    ["synced","Turkish",1],["synced","English",0],
  ] as const){
    const {c,calls}=fixture(state,"Not Started",language);
    await assert.rejects(acceptedHubSpotScope(c,"r","p","hubspot_intake",undefined,undefined,quantity),{status:409});
    assert.ok(calls.every(({statement})=>statement!==sql.L06));
  }
  const {c,scopes,calls}=fixture();
  scopes.push({id:"other",language_project_id:null});
  await assert.rejects(acceptedHubSpotScope(c,"r","p","hubspot_intake",undefined,"task",1),{status:409});
  scopes.pop();
  await acceptedHubSpotScope(c,"r","p","hubspot_intake",undefined,"task",1);
  assert.deepEqual(calls.at(-1)?.args.slice(4,6),["p","task"]);
});
test("an Arabic ticket binds ar-SA tasks and legacy region-less ar tasks, but not other languages",async()=>{
  for(const taskCode of ["ar-SA","ar"]){
    const {c,calls}=fixture("synced","Not Started","Arabic",{taskCode});
    await acceptedHubSpotScope(c,"r","p","hubspot_intake",undefined,undefined,1);
    assert.deepEqual(calls.at(-1)?.args.slice(4,6),["p","task"],taskCode);
  }
  const {c,calls}=fixture("synced","Not Started","Arabic",{taskCode:"en-US"});
  await assert.rejects(acceptedHubSpotScope(c,"r","p","hubspot_intake",undefined,undefined,1),{status:409});
  assert.ok(calls.every(({statement})=>statement!==sql.L06));
});
test("delivery hook queues one Completed for its signed scope, deriving the date and guarding optional acceptance",async()=>{
  const {c,queued}=fixture();
  const deliver=(task:string,status?:string,date?:string)=>recordHubSpotDelivery(c,config,"p",task,"receipt",status,date);
  await deliver("unrelated","Accepted");
  assert.equal(queued().length,0);
  await assert.rejects(deliver("task","Accepted","2026-12-04"),{status:422});
  await assert.rejects(deliver("task","Rejected"),{status:422});
  assert.equal(queued().length,0);
  await deliver("task","Accepted","2026-12-05");
  assert.equal(queued().length,1);
  assert.deepEqual(JSON.parse(String(queued()[0].args[3])).proof,{actualCompletionDate:"2026-12-05",acceptanceStatus:"Accepted",acceptanceDate:"2026-12-05"});
});
test("a ready close without an explicit acceptance status is rejected instead of silently skipped",async()=>{
  for(const status of [undefined,""]){
    const {c,queued,reviewed}=fixture();
    await assert.rejects(recordHubSpotDelivery(c,config,"p","task","receipt",status,undefined),{status:422,code:"HUBSPOT_ACCEPTANCE_REQUIRED"});
    assert.equal(queued().length,0);assert.equal(reviewed(),false);
  }
});
test("an Accepted close queues exactly one Completed and a replayed receipt reuses it",async()=>{
  const {c,queued}=fixture();
  await recordHubSpotDelivery(c,config,"p","task","receipt","Accepted",undefined);
  await recordHubSpotDelivery(c,config,"p","task","receipt","Accepted",undefined);
  assert.equal(queued().length,1);
  assert.equal(queued()[0].args[1],"deliver:receipt");
});
test("whole-project scope closes only when the last language task is delivered",async()=>{
  const open={status:"待客户预览",signed_at:null,locked:0},done={status:"已交付",signed_at:"2026-12-05T00:00:00Z",locked:0};
  const {c,tasks,queued}=fixture("synced","Not Started","English",{scopeTask:null,tasks:[done,open]});
  // First language delivered: the scope is incomplete, so no status is demanded and nothing is queued.
  await recordHubSpotDelivery(c,config,"p","task-1","receipt-1",undefined,undefined);
  assert.equal(queued().length,0);
  tasks[1]={...done,signed_at:"2026-12-06T00:00:00Z"};
  await recordHubSpotDelivery(c,config,"p","task-2","receipt-2","Accepted",undefined);
  assert.equal(queued().length,1);
  assert.equal(JSON.parse(String(queued()[0].args[3])).proof.actualCompletionDate,"2026-12-06");
});
test("writeback off, remote Completed, hold, rework and partial acceptance never block the local delivery",async()=>{
  const off=fixture("synced","Not Started","English",{mode:"readonly_poll"});
  await recordHubSpotDelivery(off.c,config,"p","task","receipt",undefined,undefined);
  assert.equal(off.queued().length,0);assert.equal(off.reviewed(),false);
  const completed=fixture("synced","Completed");
  await recordHubSpotDelivery(completed.c,config,"p","task","receipt",undefined,undefined);
  assert.equal(completed.queued().length,0);assert.equal(completed.reviewed(),false);
  for(const [stage,status] of [["Not Started","Partially Accepted"],["On Hold","Accepted"],["Rework","Accepted"],["On Hold",undefined],["Rework",undefined],["Draft",undefined]] as const){
    const {c,queued,reviewed}=fixture("synced",stage);
    await recordHubSpotDelivery(c,config,"p","task","receipt",status,undefined);
    assert.equal(reviewed(),true,stage);
    assert.equal(queued().length,0);
  }
});
