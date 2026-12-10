// 2026-12-10: a staged HubSpot Project can be set aside in AIGC ("not handled in AIGC") with a reason and restored; a staged
// Project that HubSpot cancelled, completed, archived or deleted leaves the staged list by itself. HubSpot is never written.
import test from "node:test";
import assert from "node:assert/strict";
import type {PoolConnection} from "mysql2/promise";
import {hubspotSql as sql} from "../db/hubspot-sql.ts";
import type {HubSpotConfig} from "../db/hubspot-integration.ts";
import {hubspotProjectSql as psql,ingestHubSpotProject,type HubSpotProject} from "../db/hubspot-project.ts";
import {dismissStagedProject,dismissedProjectFlag,restoreDismissedProject} from "../db/hubspot-api-project.ts";
import {hubSpotPlatformSummary,stagedProjectClosed} from "../db/hubspot-platform.ts";
import {pollProjects} from "../runtime/hubspot-sync.ts";
import {hubspotProjectPipelineId,hubspotProjectStageIds} from "../lib/hubspot-contract.ts";

const config:HubSpotConfig={portalId:"700",pipelineId:"31",timeZone:"Asia/Shanghai",companyClients:{},ownerEmails:{},
  intakeUnit:"project",projectPipelineId:hubspotProjectPipelineId,deseretCompanyId:"338487480054",deseretClientId:"deseret"};
const now=Date.parse("2026-12-10T04:00:00.000Z");
let clock=0;
const later=()=>new Date(now-3600_000+(++clock)*60_000).toISOString();
function project(overrides:Record<string,string|null>={},rest:Partial<HubSpotProject>={}):HubSpotProject {
  return {id:"5001",portalId:"700",archived:false,primaryCompanyId:"338487480054",primaryCompanyName:"Deseret Book",ticketIds:[],...rest,properties:{
    hs_name:"Extra promo",hs_pipeline:hubspotProjectPipelineId,hs_pipeline_stage:hubspotProjectStageIds.Planning,hs_target_due_date:"2026-12-31",
    hs_description:"One promo",language:"English",business_line:"AIGC",hs_lastmodifieddate:later(),...overrides}};
}
type Row=Record<string,unknown>;
const pm={email:"pm@lifewood.com",role:"project" as const,guards:[{sql:"1=1",values:[]}]} as never;
/** In-memory Project links. Unknown statements fail loudly, so a write to anything else would be noticed. */
function fakeDb() {
  const links:Row[]=[],writes:string[]=[],audits:unknown[][]=[];
  let cursor="{}";
  const c={
    async query() {return [[]]},
    async execute(statement:string,args:unknown[]=[]) {
      const read=statement.replace(/ FOR UPDATE$/,"");
      if(read===sql.C01.replace(/ FOR UPDATE$/,"")) return [[{id:"conn",mode:"controlled_bidirectional",portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000,project_cursor_json:cursor,outbound_milestones:1}]];
      if(statement===sql.K01) return [[{now_ms:now}]];
      if(statement.startsWith("SELECT 1 AS ok")) return [[{ok:1}]];
      if(statement===psql.P01) return [links.filter(l=>l.external_project_id===args[1])];
      if(statement===psql.P06 || statement==="SELECT * FROM hubspot_project_links WHERE id=? FOR UPDATE") return [links.filter(l=>l.id===args[0])];
      if(statement===psql.P11) return [links.filter(l=>l.client_id==null && (["staging","pending_review"].includes(String(l.sync_state)) ||
        (l.sync_state==="history_only" && (JSON.parse(String(l.intake_flags_json)) as string[]).includes("dismissed_in_aigc"))))];
      if(statement===psql.P31 || statement===psql.P51) return [[]];
      if(statement===sql.B06) return [args[0]==="deseret" ? [{id:"deseret",owner_email:"sales"}] : []];
      if(statement.startsWith("SELECT id,owner_email FROM clients")) return [args[0]==="deseret" ? [{id:"deseret",owner_email:"sales"}] : []];
      if(statement.startsWith("SELECT email FROM accounts")) return [[{email:args[0]}]];
      if(statement.startsWith("SELECT 1 AS locked") || statement.startsWith("SELECT 1 FROM business_deletion_locks")) return [[]];
      if(statement.startsWith("SELECT id,external_project_id FROM hubspot_project_links")) return [links.filter(l=>String(l.id)>String(args[1]) && l.sync_state!=="paused_recycled").map(l=>({id:l.id,external_project_id:l.external_project_id}))];
      if(statement.startsWith("SELECT")) throw Error("Unexpected read: "+statement);
      writes.push(statement);
      const at=(id:unknown,revision:unknown)=>links.find(l=>l.id===id && l.revision===revision);
      if(statement===psql.P02) links.push({id:args[0],connection_id:args[1],external_project_id:args[2],origin:"hubspot",client_id:args[3],request_id:args[4],project_id:null,sync_state:args[5],
        raw_snapshot_json:args[6],intake_flags_json:args[7],inbound_sync_hash:args[8],remote_modified_ms:args[9],conflict_snapshot_json:null,released_ticket_ids:"[]",op:null,revision:1});
      else if(statement===psql.P03) {
        const l=at(args[10],args[11]);
        if(!l) return [{affectedRows:0}];
        Object.assign(l,{client_id:args[0],request_id:args[1],sync_state:args[2],raw_snapshot_json:args[3],conflict_snapshot_json:args[4],intake_flags_json:args[5],inbound_sync_hash:args[6],remote_modified_ms:args[7],revision:Number(l.revision)+1});
      } else if(statement===psql.P13) {
        const l=at(args[3],args[4]);
        if(!l) return [{affectedRows:0}];
        Object.assign(l,{intake_flags_json:args[0],sync_state:args[1],conflict_snapshot_json:args[2],revision:Number(l.revision)+1});
      } else if(statement.startsWith("UPDATE hubspot_project_links SET intake_flags_json=?,sync_state=?,revision=revision+1")) {
        const l=at(args[2],args[3]);
        if(!l) return [{affectedRows:0}];
        Object.assign(l,{intake_flags_json:args[0],sync_state:args[1],revision:Number(l.revision)+1});
      } else if(statement===psql.P04) cursor=String(args[0]);
      else if(statement.includes("INTO audit_logs")) audits.push(args);
      else throw Error("Unexpected write: "+statement);
      return [{affectedRows:1}];
    },
  } as unknown as PoolConnection;
  const db={transaction:<T>(fn:(conn:PoolConnection)=>Promise<T>)=>fn(c)};
  return {db,c,links,writes,audits};
}
async function staged(f:ReturnType<typeof fakeDb>,p:HubSpotProject=project()) {
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",p),"staged");
  return f.links.find(l=>l.external_project_id===p.id)!;
}
const rejects=(status:number)=>(error:{status?:number})=>error.status===status;
/** Review flags in a stable order, without the language default every English Project carries. */
const flagsOf=(link:Row)=>(JSON.parse(String(link.intake_flags_json)) as string[]).filter(flag=>flag!=="default_region_assumed").sort();
const summary=async(f:ReturnType<typeof fakeDb>,canBind=true)=>(await hubSpotPlatformSummary(f.c as never,pm,[],canBind,config,{intake:true,manageCustomers:true})).projectLinks ?? [];

test("a Deseret Project made by hand is set aside with a reason: history only, audited, HubSpot untouched",async()=>{
  const f=fakeDb(),link=await staged(f);
  assert.deepEqual(flagsOf(link),["deseret_confirm_required"]);
  const before=f.writes.length;
  const result=await dismissStagedProject(pm,String(link.id),{revision:link.revision,reason:"  测试项目，线下处理  "},f.db);
  assert.deepEqual(result,{linkId:link.id,revision:2,syncState:"history_only"});
  assert.equal(link.sync_state,"history_only");
  assert.deepEqual(flagsOf(link),["deseret_confirm_required",dismissedProjectFlag].sort());
  const note=JSON.parse(String(link.conflict_snapshot_json)).dismissed;
  assert.deepEqual({reason:note.reason,by:note.by,time:Number.isFinite(Date.parse(note.at))},{reason:"测试项目，线下处理",by:"pm@lifewood.com",time:true});
  // Exactly one link update and one audit row; nothing else is written anywhere.
  assert.deepEqual(f.writes.slice(before).map(statement=>statement===psql.P13 ? "P13" : statement.includes("INTO audit_logs") ? "audit" : statement),["P13","audit"]);
  const [action,actor,subject,details]=f.audits.at(-1)!;
  assert.deepEqual([action,actor,subject],["hubspot.project.dismiss","pm@lifewood.com",link.id]);
  assert.deepEqual(JSON.parse(String(details)),{externalProjectId:"5001",name:"Extra promo",reason:"测试项目，线下处理"});
});

test("a reason is required and only a staged, unlinked Project at the shown revision is set aside",async()=>{
  const f=fakeDb(),link=await staged(f);
  const id=String(link.id),revision=link.revision;
  for(const input of [{revision},{revision,reason:"   "},{revision,reason:"x".repeat(201)},{revision,reason:7},{reason:"ok"},{revision:0,reason:"ok"}])
    await assert.rejects(()=>dismissStagedProject(pm,id,input as never,f.db),rejects(422),JSON.stringify(input));
  await assert.rejects(()=>dismissStagedProject(pm,id,{revision:Number(revision)+1,reason:"ok"},f.db),rejects(409),"stale revision");
  await assert.rejects(()=>dismissStagedProject(pm,"nobody",{revision,reason:"ok"},f.db),rejects(404));
  await assert.rejects(()=>dismissStagedProject({...(pm as object),role:"client"} as never,id,{revision,reason:"ok"},f.db),rejects(403),"Sales never sets a Project aside");
  for(const patch of [{sync_state:"pending_review"},{sync_state:"synced",request_id:"r1"},{project_id:"p1"},{client_id:"client"}]) {
    const g=fakeDb(),other=await staged(g);
    Object.assign(other,patch);
    await assert.rejects(()=>dismissStagedProject(pm,String(other.id),{revision:other.revision,reason:"ok"},g.db),rejects(409),JSON.stringify(patch));
  }
  assert.equal(link.sync_state,"staging");assert.equal(f.audits.length,0);
  // The permission is rechecked inside the transaction.
  const denied={...(pm as object),guards:[{sql:"1=0",values:[]}]} as never,h=fakeDb(),third=await staged(h);
  const execute=h.c.execute.bind(h.c);
  (h.c as unknown as {execute:unknown}).execute=async(statement:string,args?:unknown[])=>statement.startsWith("SELECT 1 AS ok") ? [[]] : execute(statement as never,args as never);
  await assert.rejects(()=>dismissStagedProject(denied,String(third.id),{revision:third.revision,reason:"ok"},h.db),rejects(403));
});

test("sync leaves a Project that was set aside alone, and restoring it returns it to the staged list for re-evaluation",async()=>{
  const f=fakeDb(),p=project(),link=await staged(f,p);
  await dismissStagedProject(pm,String(link.id),{revision:link.revision,reason:"重复项目"},f.db);
  const frozen={...link};
  // HubSpot keeps changing (even to Cancelled): the link is not touched.
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_pipeline_stage:hubspotProjectStageIds.Cancelled})),"ignored_scope");
  // A Project deleted in HubSpot does not turn the link back into a staged row either.
  const transport={async page(){throw Error("unused")},async read(){throw Error("unused")},async complete(){throw Error("read-only")},
    async projectPage() {return {ids:[],after:null}},async readProject() {throw Object.assign(Error("gone"),{status:404})}};
  await pollProjects({opts:{db:f.db,config,transport}} as never,"lease",()=>{});
  assert.deepEqual(link,frozen);
  await assert.rejects(()=>restoreDismissedProject(pm,String(link.id),{revision:Number(link.revision)+1},f.db),rejects(409),"stale revision");
  await assert.rejects(()=>restoreDismissedProject({...(pm as object),role:"client"} as never,String(link.id),{revision:link.revision},f.db),rejects(403));
  const result=await restoreDismissedProject(pm,String(link.id),{revision:link.revision},f.db);
  assert.deepEqual(result,{linkId:link.id,revision:3,syncState:"staging"});
  assert.deepEqual([link.sync_state,flagsOf(link),link.conflict_snapshot_json],["staging",["deseret_confirm_required"],null]);
  assert.deepEqual(f.audits.map(row=>row[0]),["hubspot.project.dismiss","hubspot.project.restore"]);
  await assert.rejects(()=>restoreDismissedProject(pm,String(link.id),{revision:link.revision},f.db),rejects(409),"only a Project that was set aside is restored");
  // The next run re-evaluates it: the stage HubSpot has now is applied.
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_pipeline_stage:hubspotProjectStageIds["On Hold"]})),"staged");
  assert.deepEqual(flagsOf(link),["deseret_confirm_required","external_hold"]);
});

test("a legacy intake kept as history is never restored as a staged Project",async()=>{
  const f=fakeDb(),link=await staged(f);
  Object.assign(link,{sync_state:"history_only",intake_flags_json:"[]"});
  await assert.rejects(()=>restoreDismissedProject(pm,String(link.id),{revision:link.revision},f.db),rejects(409));
  assert.deepEqual(await summary(f),[],"and it is not listed as ignored");
});

test("the list shows staged Projects, then the ignored ones with their reason; closed Projects leave by themselves",async()=>{
  const f=fakeDb();
  const waiting=await staged(f,project({hs_name:"Waiting"},{id:"5001"}));
  const aside=await staged(f,project({hs_name:"Aside"},{id:"5002"}));
  const cancelled=await staged(f,project({hs_name:"Cancelled later"},{id:"5003"}));
  const completed=await staged(f,project({hs_name:"Completed later"},{id:"5004"}));
  const held=await staged(f,project({hs_name:"On hold"},{id:"5005"}));
  const deleted=await staged(f,project({hs_name:"Deleted later"},{id:"5006"}));
  const archived=await staged(f,project({hs_name:"Archived later"},{id:"5007"}));
  await dismissStagedProject(pm,String(aside.id),{revision:aside.revision,reason:"不属于 AIGC"},f.db);
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_name:"Cancelled later",hs_pipeline_stage:hubspotProjectStageIds.Cancelled},{id:"5003"})),"staged");
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_name:"Completed later",hs_pipeline_stage:hubspotProjectStageIds.Completed},{id:"5004"})),"staged");
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_name:"On hold",hs_pipeline_stage:hubspotProjectStageIds["On Hold"]},{id:"5005"})),"staged");
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_name:"Archived later"},{id:"5007",archived:true})),"staged");
  const transport={async page(){throw Error("unused")},async read(){throw Error("unused")},async complete(){throw Error("read-only")},
    async projectPage() {return {ids:[],after:null}},
    async readProject(id:string) {if(id==="5006") throw Object.assign(Error("gone"),{status:404});return JSON.parse(String(f.links.find(l=>l.external_project_id===id)!.raw_snapshot_json)) as HubSpotProject}};
  await pollProjects({opts:{db:f.db,config,transport}} as never,"lease",()=>{});
  assert.ok(flagsOf(deleted).includes("remote_project_missing"));
  // The links themselves stay staged: nothing is deleted, and a reopened Project comes back.
  assert.deepEqual([cancelled,completed,deleted,archived].map(link=>link.sync_state),["staging","staging","staging","staging"]);
  const view=await summary(f);
  assert.deepEqual(view.map(link=>[link.name,link.syncState,Boolean(link.intake),link.dismissed?.reason ?? null]),
    [["Waiting","staging",true,null],["Aside","history_only",false,"不属于 AIGC"],["On hold","staging",true,null]]);
  assert.deepEqual({by:view[1].dismissed!.by,at:Number.isFinite(Date.parse(String(view[1].dismissed!.at)))},{by:"pm@lifewood.com",at:true});
  assert.equal(waiting.sync_state,"staging");assert.equal(held.sync_state,"staging");
  // HubSpot reopens the cancelled Project: it is listed again.
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_name:"Cancelled later"},{id:"5003"})),"staged");
  assert.ok((await summary(f)).some(link=>link.name==="Cancelled later"));
  // Without the HubSpot link permission neither list is shown.
  assert.deepEqual(await summary(f,false),[]);
});

test("only an unlinked staged row is ever treated as closed",()=>{
  const row=(patch:Row={})=>({sync_state:"staging",client_id:null,request_id:null,project_id:null,...patch}) as never;
  assert.equal(stagedProjectClosed(row(),["external_cancelled"],{}),true);
  assert.equal(stagedProjectClosed(row(),["external_completed"],{}),true);
  assert.equal(stagedProjectClosed(row(),["remote_project_missing"],{}),true);
  assert.equal(stagedProjectClosed(row(),[],{archived:true}),true);
  assert.equal(stagedProjectClosed(row(),["external_hold","missing_due_date"],{archived:false}),false);
  for(const patch of [{sync_state:"pending_review"},{sync_state:"synced",request_id:"r"},{project_id:"p"},{client_id:"c"}])
    assert.equal(stagedProjectClosed(row(patch),["external_cancelled","remote_project_missing"],{archived:true}),false,JSON.stringify(patch));
});

test("the staged list reads the ignored Projects with the same statement, after the waiting ones",()=>{
  assert.match(psql.P11,/client_id IS NULL AND \(sync_state IN \('staging','pending_review'\) OR \(sync_state='history_only' AND request_id IS NULL AND project_id IS NULL AND JSON_CONTAINS\(intake_flags_json,'"dismissed_in_aigc"'\)\)\) ORDER BY sync_state='history_only',id LIMIT 200$/);
});
