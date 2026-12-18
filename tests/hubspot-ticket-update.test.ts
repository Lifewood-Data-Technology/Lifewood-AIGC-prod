import test from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync,sign} from "node:crypto";
import type {PoolConnection} from "mysql2/promise";
import * as integration from "../db/hubspot-integration.ts";
import type {HubSpotConfig,HubSpotTicket} from "../db/hubspot-integration.ts";
import {hubspotSql as sql} from "../db/hubspot-sql.ts";
import {hubspotProjectSql as psql} from "../db/hubspot-project-sql.ts";
import {adjudicateHubSpotNonApplication,changeHubSpotPolicy,hubspotApprovalBytes,hubspotNonApplicationBytes,type HubSpotNonApplication,type HubSpotPolicyProposal} from "../db/hubspot-policy.ts";
import {dispatchHubSpotHead,HubSpotRejectedWrite,reconcileLink,type HubSpotTransport} from "../runtime/hubspot-jobs.ts";
import {readHubSpotConfig} from "../runtime/hubspot-transport.ts";
import {hubspotStageIds} from "../lib/hubspot-contract.ts";

const now=Date.parse("2026-12-15T06:00:00Z"),day="2026-12-14",iso=day+"T00:00:00.000Z",properties={aigc_start_date:iso};
const env={HUBSPOT_ENABLED:"1",HUBSPOT_PORTAL_ID:"700",HUBSPOT_PIPELINE_ID:"31"};
const proof={actualCompletionDate:"2026-12-15",acceptanceStatus:"Accepted"} as const;
type Row=Record<string,unknown>;
type Job=Row & {sequence_no:number;payload_json:string;attempts:number;next_ms:number};

/** A single linked task. Reads return copies so the worker has to reload after every revision change. */
function harness(start:string|null=null) {
  const config:HubSpotConfig={portalId:"700",pipelineId:"31",intakeUnit:"project",timeZone:"America/Los_Angeles",integrationSourceId:"app",
    companyClients:{"22":"client"},ownerEmails:{"91":"sales"},ticketUpdateEnabled:true};
  const conn={id:"conn",mode:"controlled_bidirectional",portal_id:"700",pipeline_id:"31",outbound_milestones:1,revision:3,lease_owner:"o",lease_until_ms:now+60000};
  const remote:HubSpotTicket={id:"777",portalId:"700",archived:false,primaryCompanyId:"22",projectIds:["5001"],properties:{
    subject:"Film",aigc_language:"Japanese",hs_pipeline:"31",hs_pipeline_stage:hubspotStageIds["Not Started"],service_type:"video_generation",hubspot_owner_id:"91",
    hs_merged_object_ids:"",aigc_start_date:start,hs_lastmodifieddate:new Date(now-5000).toISOString()},propertiesWithHistory:{}};
  for(const [key,value] of Object.entries(remote.properties)) if(key!=="hs_lastmodifieddate")
    remote.propertiesWithHistory![key]=[{value,timestamp:remote.properties.hs_lastmodifieddate!,sourceType:"CRM_UI",sourceId:"person"}];
  const link:Row={id:"link",connection_id:"conn",binding_mode:"manual_bind",project_id:"p",language_project_id:"task",client_id:"client",
    external_object_id:remote.id,sync_state:"synced",intake_flags_json:"[]",raw_snapshot_json:JSON.stringify(integration.safeTicket(remote)),
    revision:1,head_sequence_no:null,request_id:null,conflict_snapshot_json:null,external_due_date:null,base_request_revision:null,base_plan_version:null};
  const task={id:"task",project_id:"p",production_start_date:day as string|null};
  const ledger={id:"ledger",external_project_id:"5001",binding_model:"shared",connection_id:"conn",client_id:"client",sync_state:"synced",confirmed_company_id:"22"};
  const jobs:Job[]=[],withdrawn:Job[]=[],audits:unknown[][]=[],calls:string[]=[],writes:Row[]=[];
  const head=()=>jobs.find(j=>j.sequence_no===link.head_sequence_no)!;
  const open=()=>jobs.filter(j=>j.dispatched_ms==null&&["pending","retry"].includes(String(j.state)));
  let seq=0,inTx=false;
  const c={async execute(s:string,a:unknown[]=[]) {
    const ok=(affectedRows=1)=>[{affectedRows}],rows=(...data:Row[])=>[data.map(r=>({...r}))];
    const job=(n:unknown)=>jobs.find(j=>j.sequence_no===Number(n))!;
    if(s===sql.C01) return rows(conn);
    if(s===sql.K01) return rows({now_ms:now});
    if(s===sql.L02) return a[0]===link.id ? rows(link):rows();
    if(s===sql.L03) return rows(link);
    if(s===sql.L01) return rows({link_id:"link"});
    if(s===sql.A03) return rows({alias_kind:"primary",external_object_id:"777"});
    if(s===sql.B06) return rows({id:"client",owner_email:"sales"});
    if(s===sql.B07) return rows({id:"p",client_id:"client"});
    if(s===sql.B08 || s===psql.P29) return a[0]===task.id&&a[1]===task.project_id ? rows(task):rows();
    if(s===psql.P69 || s===psql.P70) return rows({project_id:"p",project_link_id:"ledger",connection_id:"conn"});
    if(s===psql.P06 || s===psql.P72) return rows(ledger);
    if(s.startsWith("SELECT email FROM accounts")) return rows({email:"sales"});
    if(s.startsWith("SELECT lp.id,lp.status")) return rows({id:"task",status:"已交付",signed_at:"2026-12-15T08:00:00Z",locked:0});
    if(s.startsWith("UPDATE hubspot_sync_jobs SET state='superseded',result_code='DELIVERED'")) {
      assert.match(s,/idempotency_key LIKE 'rework:%'/);
      assert.ok(!String(head().idempotency_key).startsWith("rework:"));
      return ok(0);
    }
    if(s===sql.J01) {
      jobs.push({sequence_no:++seq,link_id:a[0],idempotency_key:a[1],operation:a[2],payload_json:String(a[3]),expected_revision:a[4],next_ms:Number(a[5]),state:"pending",attempts:0,dispatched_ms:null});
      return [{insertId:seq,affectedRows:1}];
    }
    if(s===sql.J02) return rows(...jobs.filter(j=>j.link_id===a[0]&&j.idempotency_key===a[1]));
    if(s===sql.J03) return rows(...open().filter(j=>j===head()&&j.next_ms<=now&&link.sync_state==="outbox_pending"));
    if(s===sql.J04) {const j=job(a[2]);j.attempts++;Object.assign(j,{lease_owner:a[0],lease_until_ms:a[1],state:"running"});return ok()}
    if(s===sql.J05) {const j=job(a[4]);assert.equal(j.lease_owner,a[5]);Object.assign(j,{state:a[0],result_code:a[1],next_ms:a[3]});return ok()}
    if(s===sql.J06 || s===sql.J09) {
      assert.equal(a[0],link.id);
      for(const j of jobs) {
        if(s===sql.J06 && j.dispatched_ms==null) j.state="superseded";
        if(s===sql.J09 && j.dispatched_ms!=null && j.state==="running") j.state="uncertain";
      }
      return ok();
    }
    if(s===sql.J08) {const j=job(a[2]);assert.equal(j.lease_owner,a[3]);j.dispatched_ms=a[0];return ok()}
    if(s===sql.J10) return rows(...jobs.filter(j=>j.state==="uncertain"));
    if(s===sql.J11) {const j=job(a[3]);assert.deepEqual([j.state,j.link_id,j.dispatched_ms,j.result_code],["uncertain",...a.slice(4)]);Object.assign(j,{state:a[0],result_code:a[2]});return ok()}
    if(s===sql.J12) return rows(...jobs.filter(j=>j.sequence_no>Number(a[1])&&!["applied","blocked","superseded","not_applied"].includes(String(j.state))).slice(0,1));
    if(s===sql.J13) {const j=job(a[3]);assert.equal(j.dispatched_ms,a[6]);Object.assign(j,{state:a[0],result_code:a[1],next_ms:a[2],dispatched_ms:null});return ok()}
    if(s===sql.J15) {
      const j=job(a[0]);
      assert.deepEqual([j.operation,j.state,j.dispatched_ms,j.link_id],["update","superseded",null,a[1]]);
      assert.notEqual(link.head_sequence_no,j.sequence_no);
      withdrawn.push(...jobs.splice(jobs.indexOf(j),1));return ok();
    }
    if(s===sql.L06) {
      assert.deepEqual(a.slice(-2),[link.id,link.revision]);
      Object.assign(link,{hs_merged_object_ids:a[1],sync_state:a[6],raw_snapshot_json:a[8],conflict_snapshot_json:a[9],intake_flags_json:a[10],inbound_sync_hash:a[11],
        last_outbound_hash:a[12],remote_modified_ms:a[13],revision:Number(link.revision)+1});return ok();
    }
    if(s===sql.L11) {assert.deepEqual(a.slice(2),[link.id,link.head_sequence_no]);Object.assign(link,{head_sequence_no:a[0],sync_state:a[1]});return ok()}
    if(s===psql.P78 || s===psql.P45) {Object.assign(head(),{next_ms:a[0],result_code:s===psql.P78?a[1]:"WRITE_SCOPE_EXCLUDED"});return ok()}
    if(s===psql.P82) {head().attempts--;Object.assign(head(),{state:"retry",next_ms:a[0],result_code:"PROJECT_ON_HOLD"});return ok()}
    if(s.startsWith("SELECT sequence_no,operation,payload_json")) return rows(...open());
    if(s.startsWith("UPDATE hubspot_sync_jobs SET expected_revision=")) {Object.assign(job(a[2]),{expected_revision:a[0],payload_json:a[1]});return ok()}
    if(s.startsWith("INSERT INTO audit_logs")) {audits.push(a);return ok()}
    if(s===sql.C03) {
      assert.deepEqual(a.slice(3),[conn.id,conn.revision]);
      Object.assign(conn,{mode:a[0],outbound_milestones:a[1],completion_revoked_revision:a[2],revision:conn.revision+1});
      return ok();
    }
    if(s===psql.P39) return ok();
    if(s===sql.T01 || s===psql.P14 || s===psql.P71 || s.includes("FROM business_deletion_locks")) return rows();
    throw Error("Unexpected statement: "+s);
  }} as unknown as PoolConnection;
  const db={async transaction<T>(fn:(c:PoolConnection)=>Promise<T>) {assert.equal(inTx,false);inTx=true;try{return await fn(c)}finally{inTx=false}}};
  const fault={unreadable:false,lost:false,rejection:undefined as HubSpotRejectedWrite|undefined,onRead:()=>{},afterWrite:()=>{}};
  async function write(id:string,values:Record<string,string>) {
    calls.push("PATCH "+id);
    writes.push({...values});
    assert.equal(inTx,false);assert.equal(head().dispatched_ms,now);
    if(fault.rejection) throw fault.rejection;
    const timestamp=new Date(now+writes.length*1000).toISOString();
    for(const [key,value] of Object.entries(values)) {
      remote.properties[key]=value;
      (remote.propertiesWithHistory![key]??=[]).push({timestamp,value,sourceType:"INTEGRATION",sourceId:"app"});
    }
    remote.properties.hs_lastmodifieddate=timestamp;
    fault.afterWrite();
    if(fault.lost) {fault.unreadable=true;throw Error("lost response")}
  }
  const transport:HubSpotTransport={async page(){throw Error("unexpected page")},update:write,complete:write,
    async read(id){calls.push("GET "+id);assert.equal(inTx,false);fault.onRead();if(fault.unreadable) throw Error("unavailable");return structuredClone(remote)}};
  const options={config,db,transport};
  return {config,conn,link,task,ledger,remote,jobs,withdrawn,audits,calls,writes,head,fault,db,transport,
    enqueue:()=>db.transaction(c=>integration.enqueueHubSpotStartDate(c,config,"link")),
    close:()=>db.transaction(c=>integration.enqueueHubSpotCompletion(c,config,"link","receipt",proof)),
    dispatch:()=>dispatchHubSpotHead(options,"o"),reconcile:()=>reconcileLink(options,"link",async()=>{}),
    review:()=>[link.sync_state,link.intake_flags_json,link.conflict_snapshot_json]};
}

test("the update switch defaults off, accepts only 0 or 1 and never authorizes a close",()=>{
  for(const value of [undefined,"0","1"]) {
    const config=readHubSpotConfig({...env,HUBSPOT_TICKET_UPDATE_ENABLED:value})!;
    assert.equal(config.ticketUpdateEnabled,value==="1");
    assert.equal(integration.featureEnabled(config,"update"),value==="1");
  }
  for(const value of ["","2","yes"]) assert.throws(()=>readHubSpotConfig({...env,HUBSPOT_TICKET_UPDATE_ENABLED:value}),/HUBSPOT_TICKET_UPDATE_ENABLED/);
});

test("queueing requires a linked task, a valid date, an eligible stage and permission",async()=>{
  const h=harness();
  for(const [stage,id] of Object.entries(hubspotStageIds)) {
    const before=integration.safeTicket(h.remote);before.properties.hs_pipeline_stage=id;
    assert.equal(integration.operationAllowed(h.config,h.conn as never,{...h.link,raw_snapshot_json:JSON.stringify(before)} as never,"update"),
      !["Draft","Rework","On Hold","Completed"].includes(stage),stage);
  }
  h.config.ticketUpdateEnabled=false;assert.deepEqual(await h.enqueue(),{skipped:"not_allowed"});
  h.config.ticketUpdateEnabled=true;
  for(const v of [null,"","2026-02-30","2026-12-01T00:00:00Z"]) {h.task.production_start_date=v;assert.deepEqual(await h.enqueue(),{skipped:"no_date"})}
  h.task.production_start_date=day;
  for(const key of ["language_project_id","project_id"]) {
    const old=h.link[key];h.link[key]=null;assert.deepEqual(await h.enqueue(),{skipped:"not_allowed"});h.link[key]=old;
  }
  h.link.external_object_id=null;assert.deepEqual(await h.enqueue(),{skipped:"no_ticket"});
  assert.equal(h.jobs.length,0);
});

for(const invalid of ["2026-02-31","2026-13-01","2026-02-29"]) test("reject impossible Start Date at queueing and before preflight: "+invalid,async()=>{
  const h=harness();h.task.production_start_date=invalid;
  assert.deepEqual(await h.enqueue(),{skipped:"no_date"});assert.equal(h.jobs.length,0);
  h.task.production_start_date=day;await h.enqueue();
  const j=h.head();
  h.task.production_start_date=invalid;
  j.payload_json=JSON.stringify({...JSON.parse(j.payload_json),properties:{aigc_start_date:invalid+"T00:00:00.000Z"}});
  await h.dispatch();
  assert.deepEqual(h.calls,[]);assert.equal(h.jobs.length,0);
  assert.equal(h.withdrawn[0].result_code,"UPDATE_WITHDRAWN");assert.deepEqual(h.review(),["synced","[]",null]);
});

test("a real leap day queues and applies as midnight UTC",async()=>{
  const h=harness();h.task.production_start_date="2028-02-29";
  assert.deepEqual(await h.enqueue(),{queued:1});await h.dispatch();
  assert.deepEqual(h.writes,[{aigc_start_date:"2028-02-29T00:00:00.000Z"}]);
  assert.equal(h.jobs[0].state,"applied");
});

test("empty Start Date queues one whitelisted job, PATCHes once and ignores its own echo",async()=>{
  const h=harness("");
  assert.deepEqual(await h.enqueue(),{queued:1});assert.deepEqual(await h.enqueue(),{queued:1});
  assert.equal(h.jobs.length,1);
  const j=h.head();
  assert.deepEqual([j.operation,j.idempotency_key,JSON.parse(j.payload_json)],["update","start:task:"+day,{properties,projectId:"p",languageProjectId:"task",before:integration.safeTicket(h.remote)}]);
  await h.dispatch();
  assert.deepEqual(h.calls,["GET 777","PATCH 777","GET 777"]);assert.deepEqual(h.writes,[properties]);
  assert.deepEqual([j.state,j.result_code,h.link.head_sequence_no],["applied","APPLIED_VERIFIED",null]);
  assert.deepEqual(await h.enqueue(),{skipped:"same"});assert.equal(h.jobs.length,1);
  assert.equal(await integration.ingestHubSpotTicket(h.db,h.config,"o",h.remote),"ignored_echo");
  assert.deepEqual(h.review(),["synced","[]",null]);
});

for(const value of [day,iso,String(Date.parse(day)),"2026-12-13","not-a-date"]) test("preserve snapshot and live Start Date: "+value,async()=>{
  const same=[day,iso,String(Date.parse(day))].includes(value);
  for(const live of [false,true]) {
    const h=harness(live?null:value);
    h.link.intake_flags_json='[ "delivered_before_link" ]';h.link.conflict_snapshot_json='{ "context": 1 }';
    const original=h.review();
    if(!live) assert.deepEqual(await h.enqueue(),{skipped:same?"same":"differs"});
    else {
      await h.enqueue();h.remote.properties.aigc_start_date=value;h.remote.properties.hs_lastmodifieddate=new Date(now-1).toISOString();
      await h.dispatch();
      assert.equal(h.withdrawn[0].result_code,same?"START_DATE_ALREADY_SET":"START_DATE_DIFFERS");
    }
    assert.deepEqual(h.review(),original);assert.deepEqual(h.writes,[]);assert.equal(h.jobs.length,0);
  }
});

test("a differing live date leaves a queued close and the pending link untouched",async()=>{
  const h=harness();await h.enqueue();await h.close();const prior=h.review();
  h.remote.properties.aigc_start_date="2026-11-30";await h.dispatch();
  assert.deepEqual(h.review(),prior);assert.equal(h.head().operation,"patch");assert.deepEqual(h.writes,[]);
});

for(const [label,change,code] of [
  ["revision moved",(h)=>{h.fault.onRead=()=>{h.link.revision=2}},"LOCAL_SCOPE_CHANGED"],
  ["Ticket changed",(h)=>{h.remote.properties.subject="Changed"},"REMOTE_STAGE_CHANGED"],
  ["remote identity changed",(h)=>{h.remote.primaryCompanyId="99"},"REMOTE_SCOPE_CHANGED"],
  ["task date moved",(h)=>{h.fault.onRead=()=>{h.task.production_start_date="2026-12-13"}},"UPDATE_WITHDRAWN"],
  ["eighth failed pre-read",(h)=>{h.head().attempts=7;h.fault.unreadable=true},"PREFLIGHT_READ_FAILED"],
] as [string,(h:ReturnType<typeof harness>)=>void,string][]) test("withdraw without review and allow requeue: "+label,async()=>{
  const h=harness(),original=h.review();
  await h.enqueue();change(h);await h.dispatch();
  assert.deepEqual(h.writes,[]);assert.equal(h.jobs.length,0);assert.equal(h.withdrawn[0].result_code,code);
  assert.deepEqual(h.review(),original);assert.equal(h.link.head_sequence_no,null);
  h.task.production_start_date=day;
  assert.deepEqual(await h.enqueue(),{queued:2});assert.equal(h.jobs.length,1);
});

test("foreign or malformed update payloads are withdrawn without even a GET",async()=>{
  for(const values of [{...properties,subject:"foreign"},{},{aigc_start_date:null},{aigc_start_date:day},{aigc_start_date:"2026-02-30T00:00:00.000Z"},null]) {
    const h=harness();await h.enqueue();const j=h.head();
    j.payload_json=JSON.stringify({...JSON.parse(j.payload_json),properties:values});
    await h.dispatch();
    assert.deepEqual(h.calls,[]);assert.equal(h.jobs.length,0);assert.equal(h.withdrawn[0].result_code,"UPDATE_WITHDRAWN");
    assert.deepEqual(h.review(),["synced","[]",null]);assert.deepEqual(await h.enqueue(),{queued:2});
  }
});

test("pre-read failures retry through the seventh attempt",async()=>{
  const h=harness();await h.enqueue();h.head().attempts=6;h.fault.unreadable=true;await h.dispatch();
  assert.deepEqual([h.head().state,h.head().attempts,h.head().result_code],["retry",7,"PREFLIGHT_READ_FAILED"]);
  assert.deepEqual(h.writes,[]);assert.ok(h.head().next_ms>now);
});

test("update then close refreshes the revision and before snapshot without review",async()=>{
  const h=harness();await h.enqueue();await h.close();await h.dispatch();
  assert.equal(h.link.revision,2);assert.equal(h.head().operation,"patch");
  assert.equal(h.head().expected_revision,h.link.revision);
  assert.deepEqual(JSON.parse(h.head().payload_json).before,integration.safeTicket(h.remote));
  await h.dispatch();
  assert.deepEqual(h.writes,[properties,integration.completionProperties(proof)]);
  assert.deepEqual(h.jobs.map(j=>j.state),["applied","applied"]);assert.deepEqual(h.review(),["synced","[]",null]);
});

for(const edited of [false,true]) test("lost update response reconciles by history, human edit="+edited,async()=>{
  const h=harness();h.fault.lost=true;await h.enqueue();await h.close();await h.dispatch();
  const j=h.head();
  assert.deepEqual([j.state,j.result_code,h.link.sync_state],["uncertain","REMOTE_OUTCOME_UNKNOWN","pending_review"]);
  assert.equal(JSON.parse(String(h.link.conflict_snapshot_json)).writeResult,"REMOTE_OUTCOME_UNKNOWN");
  h.config.ticketUpdateEnabled=false;h.fault.unreadable=false;
  if(edited) {
    const timestamp=new Date(now+2000).toISOString();
    h.remote.propertiesWithHistory!.aigc_start_date.push({value:iso,timestamp,sourceType:"CRM_UI",sourceId:"person"});
    h.remote.properties.hs_lastmodifieddate=timestamp;
  }
  assert.deepEqual(await h.reconcile(),{reconciled:edited?0:1});assert.deepEqual(h.writes,[properties]);
  if(edited) {assert.equal(j.state,"uncertain");assert.equal(h.link.sync_state,"pending_review")}
  else {
    assert.deepEqual([j.state,j.result_code],["applied","APPLIED_RECONCILED"]);assert.deepEqual(h.review(),["outbox_pending","[]",null]);
    assert.equal(h.head().expected_revision,h.link.revision);assert.deepEqual(JSON.parse(h.head().payload_json).before,integration.safeTicket(h.remote));
  }
});

test("an update uses the revision refreshed with its job between claim and decision",async()=>{
  const h=harness();await h.enqueue();const j=h.head();
  h.fault.onRead=()=>{h.fault.onRead=()=>{};h.link.revision=2;j.expected_revision=2};
  await h.dispatch();
  assert.deepEqual(h.calls,["GET 777","PATCH 777","GET 777"]);assert.deepEqual(h.writes,[properties]);
  assert.deepEqual([j.state,j.result_code,h.link.head_sequence_no],["applied","APPLIED_VERIFIED",null]);
  assert.equal(h.link.revision,3);assert.deepEqual(h.review(),["synced","[]",null]);
});

test("a changed link during PATCH or unrelated edit in the read-back prevents verification",async()=>{
  for(const change of ["revision","subject","origin"]) {
    const h=harness();await h.enqueue();
    h.fault.afterWrite=()=>{if(change==="revision") h.link.revision=2;else h.remote.properties[change==="origin"?"aigc_origin_key":change]="other"};
    await h.dispatch();assert.equal(h.head().state,"uncertain",change);assert.equal(h.link.sync_state,"pending_review");
  }
});

test("the update and close switches are independent at dispatch",async()=>{
  const h=harness();await h.enqueue();await h.close();h.conn.outbound_milestones=0;
  await h.dispatch();await h.dispatch();
  assert.deepEqual(h.writes,[properties]);assert.deepEqual(h.jobs.map(j=>[j.state,j.result_code]),[["applied","APPLIED_VERIFIED"],["superseded","MILESTONE_DISABLED"]]);
  const off=harness();await off.close();await off.enqueue();off.config.ticketUpdateEnabled=false;
  await off.dispatch();assert.deepEqual(off.writes,[integration.completionProperties(proof)]);
  const calls=off.calls.length;await off.dispatch();
  assert.equal(off.calls.length,calls);assert.deepEqual([off.head().state,off.head().result_code,off.head().attempts],["pending","FEATURE_DISABLED",0]);
});

test("write scope and shared Project holds wait without spending a retry",async()=>{
  for(const reason of ["scope","hold","late hold"]) {
    const h=harness();await h.enqueue();
    if(reason==="scope") h.config.writeProjectAllowlist=["other"];
    else if(reason==="hold") h.ledger.sync_state="pending_review";
    else h.fault.onRead=()=>{h.ledger.sync_state="pending_review"};
    await h.dispatch();
    assert.deepEqual([h.head().attempts,h.head().result_code],[0,reason==="scope"?"WRITE_SCOPE_EXCLUDED":"PROJECT_ON_HOLD"]);
    assert.deepEqual(h.calls,reason==="late hold"?["GET 777"]:[]);assert.deepEqual(h.review(),["outbox_pending","[]",null]);
    assert.ok(h.head().next_ms>now);
  }
});

test("a running or uncertain update keeps its sequence without queueing more work in review",async()=>{
  const h=harness();await h.enqueue();const j=h.head();
  h.fault.lost=true;
  Object.assign(j,{state:"running"});
  assert.deepEqual(await h.enqueue(),{queued:1});
  j.state="pending";await h.dispatch();
  assert.equal(j.state,"uncertain");assert.equal(h.link.sync_state,"pending_review");
  assert.deepEqual(await h.enqueue(),{queued:1});
  h.task.production_start_date="2026-12-15";
  assert.deepEqual(await h.enqueue(),{skipped:"not_allowed"});
  assert.equal(h.jobs.length,1);assert.equal(h.head(),j);assert.equal(h.link.sync_state,"pending_review");
});

for(const status of [400,429]) test("confirmed update rejection "+status+" clears marker and audits without review",async()=>{
  const h=harness();h.fault.rejection=new HubSpotRejectedWrite(status,status===400?"VALIDATION_ERROR":"RATE_LIMITS","correlation","10");
  await h.enqueue();const j=h.head();await h.dispatch();
  assert.deepEqual([j.state,j.dispatched_ms,j.result_code],[status===400?"blocked":"retry",null,"HTTP_"+status]);
  assert.equal(h.audits[0][0],"hubspot.write_rejected");assert.equal(JSON.parse(String(h.audits[0][2])).status,status);
  if(status===400) {
    assert.deepEqual(h.review(),["synced","[]",null]);assert.equal(h.link.head_sequence_no,null);
    assert.deepEqual(await h.enqueue(),{skipped:"rejected"});assert.equal(h.jobs.length,1);assert.equal(await h.dispatch(),false);
  } else {
    assert.ok(j.next_ms>=now+10000);assert.deepEqual(h.review(),["outbox_pending","[]",null]);
    assert.deepEqual(await h.enqueue(),{queued:j.sequence_no});assert.equal(h.jobs.length,1);
  }
  assert.deepEqual(h.writes,[properties]);
});

const executor="operator@example.test",nonce="11111111-1111-1111-1111-111111111111";
const signers=["a@example.test","b@example.test"].map(email=>({email,...generateKeyPairSync("ed25519")}));
const keys=Object.fromEntries(signers.map(a=>[a.email,a.publicKey.export({format:"pem",type:"spki"}).toString()]));
const signatures=(bytes:(email:string)=>Buffer)=>signers.map(a=>({email:a.email,signature:sign(null,bytes(a.email),a.privateKey).toString("base64url")}));
const base={executor,portalId:"700",pipelineId:"31",issuedAt:now,expiresAt:now+10000,nonce};

test("non-application approval binds the update operation and advances its head",async()=>{
  const h=harness();h.fault.lost=true;await h.enqueue();await h.close();await h.dispatch();
  const certify=(operation:HubSpotNonApplication["operation"])=>{
    const proposal:HubSpotNonApplication={...base,linkId:"link",operation,sequence:"1",dispatchedMs:now,oldResultCode:"REMOTE_OUTCOME_UNKNOWN",
      certificateId:"confirmed-rejection",evidenceSha256:"0".repeat(64),terminalResolution:"REJECTED_WITHOUT_COMMIT",lateDelivery:"IMPOSSIBLE"};
    return adjudicateHubSpotNonApplication(h.db,h.config,executor,{proposal,approvals:signatures(email=>hubspotNonApplicationBytes(proposal,email))},keys,async()=>{});
  };
  await assert.rejects(certify("patch"),{status:409});assert.equal(h.head().state,"uncertain");
  assert.deepEqual(await certify("update"),{state:"not_applied",sequence:"1",receiptId:nonce});
  assert.equal(h.jobs[0].state,"not_applied");assert.equal(h.head().operation,"patch");
  assert.deepEqual(await h.enqueue(),{skipped:"rejected"});
  h.link.sync_state="outbox_pending";
  assert.deepEqual(await h.enqueue(),{skipped:"rejected"});
  assert.deepEqual(h.jobs.map(j=>j.state),["not_applied","pending"]);assert.equal(h.head().operation,"patch");
});

test("an applied Start Date is not written again after someone clears it",async()=>{
  const h=harness();await h.enqueue();await h.dispatch();
  assert.equal(h.jobs[0].state,"applied");
  h.remote.properties.aigc_start_date=null;
  h.link.raw_snapshot_json=JSON.stringify(integration.safeTicket(h.remote));
  assert.deepEqual(await h.enqueue(),{skipped:"written"});
  assert.equal(h.jobs.length,1);assert.equal(h.link.head_sequence_no,null);assert.deepEqual(h.writes,[properties]);
});

async function verifyRequeuedUpdate(h:ReturnType<typeof harness>) {
  assert.deepEqual(await h.enqueue(),{queued:2});
  assert.deepEqual(h.jobs.map(j=>[j.sequence_no,j.operation,j.state]),[[2,"update","pending"]]);
  assert.equal(h.link.head_sequence_no,2);
  await h.dispatch();
  assert.deepEqual(h.writes,[properties]);assert.equal(h.jobs[0].state,"applied");
}

test("a policy downgrade supersedes unsent updates and preserves dispatched ones as uncertain",async()=>{
  const proposal:HubSpotPolicyProposal={...base,revision:3,previousMode:"controlled_bidirectional",previousMask:1,mode:"readonly_poll",mask:0,reason:"Disable controlled writes"};
  for(const sent of [true,false]) {
    const h=harness();await h.enqueue();const j=h.head();
    if(sent) Object.assign(j,{state:"running",dispatched_ms:now});
    const change=(proposal:HubSpotPolicyProposal)=>changeHubSpotPolicy(h.db,h.config,executor,{proposal,approvals:signatures(email=>hubspotApprovalBytes(proposal,email))},keys,async()=>{});
    await change(proposal);
    assert.deepEqual([j.state,h.link.head_sequence_no],sent?["uncertain",1]:["superseded",null]);
    if(!sent) {
      assert.deepEqual(await h.enqueue(),{skipped:"not_allowed"});
      await change({...base,nonce:"22222222-2222-2222-2222-222222222222",revision:4,previousMode:"readonly_poll",previousMask:0,mode:"controlled_bidirectional",mask:1,reason:"Restore controlled writes"});
      await verifyRequeuedUpdate(h);
    }
  }
});

test("unfreezing a link releases its unsent update and sends a new one",async()=>{
  const h=harness();await h.enqueue();
  await h.db.transaction(c=>integration.freezeHubSpotJobs(c,h.link as never,"paused_recycled"));
  assert.deepEqual([h.jobs[0].state,h.link.head_sequence_no,h.link.sync_state],["superseded",null,"paused_recycled"]);
  h.link.sync_state="synced";
  await verifyRequeuedUpdate(h);
});

test("releasing a superseded update preserves a superseded close on the same link",async()=>{
  const h=harness();await h.enqueue();await h.close();
  await h.db.transaction(c=>integration.freezeHubSpotJobs(c,h.link as never,"paused_recycled"));
  const patch=structuredClone(h.jobs[1]);
  assert.deepEqual([patch.operation,patch.state,patch.dispatched_ms],["patch","superseded",null]);
  h.link.sync_state="synced";
  assert.deepEqual(await h.enqueue(),{queued:3});
  assert.deepEqual(h.jobs,[patch,h.head()]);assert.equal(h.head().operation,"update");
});

test("a superseded update still at the head cannot be released",async()=>{
  const h=harness();await h.enqueue();h.head().state="superseded";
  const before=structuredClone([h.link,h.jobs]);
  assert.deepEqual(await h.enqueue(),{skipped:"not_allowed"});
  assert.deepEqual([h.link,h.jobs],before);
});
