import test from "node:test";
import assert from "node:assert/strict";
import type {PoolConnection} from "mysql2/promise";
import {acceptedHubSpotScope,recordHubSpotDelivery} from "../db/hubspot-workflow.ts";
import {hubspotSql as sql} from "../db/hubspot-sql.ts";
import {hubspotStageIds,type HubSpotStage} from "../lib/hubspot-contract.ts";

const config={portalId:"1",pipelineId:"2",timeZone:"Asia/Singapore",companyClients:{},ownerEmails:{}};
function fixture(state="synced",stage:HubSpotStage="Not Started",language="English") {
  const props={hs_pipeline_stage:hubspotStageIds[stage],aigc_language:language,service_type:"video_generation",hs_pipeline:"2"};
  const link={id:"l",sync_state:state,external_object_id:"3",project_id:"p",language_project_id:"task",
    raw_snapshot_json:JSON.stringify({properties:props}),connection_id:"c",intake_flags_json:"[]",revision:1,head_sequence_no:null};
  const conn={id:"c",mode:"controlled_bidirectional",outbound_milestones:1,portal_id:"1",pipeline_id:"2",revision:1};
  const scopes:{id:string;language_project_id:string|null}[]=[link];
  const calls:{statement:string;args:unknown[]}[]=[];
  const c={async execute(statement:string,args:unknown[]=[]) {
    calls.push({statement,args});
    if(statement===sql.C01)return [[conn]];
    if(statement===sql.L07 || statement===sql.L02)return [[link]];
    if(statement===sql.L04)return [scopes];
    if(statement===sql.K01)return [[{now_ms:100}]];
    if(statement===sql.J02)return [[]];
    if(statement.startsWith("SELECT lp.id,lp.status"))return [[{status:"已交付",signed_at:"2026-12-05T00:00:00Z",locked:0}]];
    if(statement.startsWith("SELECT id,language_code"))return [[{id:"task",language_code:"en-US"}]];
    assert.ok([sql.J01,sql.L11,sql.L06].some(s=>s===statement),statement);
    return [{affectedRows:1,insertId:4}];
  }} as unknown as PoolConnection;
  return {c,conn,scopes,calls};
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
test("delivery hook queues one Completed for its signed scope, deriving the date and guarding optional acceptance",async()=>{
  const {c,calls}=fixture();
  const deliver=(task:string,status?:string,date?:string)=>recordHubSpotDelivery(c,config,"p",task,"receipt",status,date);
  await deliver("unrelated","Accepted");
  await deliver("task");
  await deliver("task","");
  assert.ok(calls.every(({statement})=>statement!==sql.J01));
  await assert.rejects(deliver("task","Accepted","2026-12-04"),{status:422});
  assert.ok(calls.every(({statement})=>statement!==sql.J01));
  await deliver("task","Accepted","2026-12-05");
  const jobs=calls.filter(({statement})=>statement===sql.J01);
  assert.equal(jobs.length,1);
  assert.deepEqual(JSON.parse(String(jobs[0].args[3])).proof,{actualCompletionDate:"2026-12-05",acceptanceStatus:"Accepted",acceptanceDate:"2026-12-05"});
});
test("partial acceptance, external hold and external rework stop automatic completion",async()=>{
  for(const [stage,status] of [["Not Started","Partially Accepted"],["On Hold","Accepted"],["Rework","Accepted"]] as const){
    const {c,calls}=fixture("synced",stage);
    await recordHubSpotDelivery(c,config,"p","task","receipt",status,undefined);
    assert.ok(calls.some(({statement,args})=>statement===sql.L06 && args[6]==="pending_review"));
    assert.ok(calls.every(({statement})=>statement!==sql.J01));
  }
});
