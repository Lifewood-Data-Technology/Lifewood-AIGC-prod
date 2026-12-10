// 2026-12-10/11: a staged HubSpot Project can be set aside in AIGC ("not handled in AIGC") with a reason and restored; a staged
// or reviewed Project that HubSpot cancelled, completed, archived or deleted leaves the list by itself. HubSpot is never
// written, and restoring reads that one Project instead of starting a sync run.
// The statements P11/P66/P67 (order, limit, the "closed" rule) run against a real MySQL in tests/hubspot-mysql-isolated.mjs;
// the in-memory stand-in here only feeds the code around them.
import test from "node:test";
import assert from "node:assert/strict";
import type {PoolConnection} from "mysql2/promise";
import {hubspotSql as sql} from "../db/hubspot-sql.ts";
import {projectTakenIn,type HubSpotConfig} from "../db/hubspot-integration.ts";
import {hubspotProjectSql as psql,ingestHubSpotProject,type HubSpotProject} from "../db/hubspot-project.ts";
import {dismissStagedProject,dismissedProjectFlag,restoreDismissedProject} from "../db/hubspot-api-project.ts";
import {dismissedProjectPage,hubSpotPlatformSummary,stagedProjectClosed} from "../db/hubspot-platform.ts";
import {pollProjects} from "../runtime/hubspot-sync.ts";
import {createHubSpotTransport} from "../runtime/hubspot-transport.ts";
import {hubspotProjectPipelineId,hubspotProjectStageIds} from "../lib/hubspot-contract.ts";

const config:HubSpotConfig={portalId:"700",pipelineId:"31",timeZone:"Asia/Shanghai",companyClients:{"22":"client"},ownerEmails:{},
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
const flagsIn=(row:Row)=>JSON.parse(String(row.intake_flags_json)) as string[];
const closedRow=(l:Row)=>l.request_id==null && l.project_id==null && (flagsIn(l).some(flag=>["external_cancelled","external_completed","remote_project_missing"].includes(flag)) ||
  JSON.parse(String(l.raw_snapshot_json)).archived===true);
/** In-memory Project links. Unknown statements fail loudly, so a write to anything else is noticed. */
function fakeDb(opts:{mode?:string}={}) {
  const links:Row[]=[],requests:Row[]=[],writes:string[]=[],audits:unknown[][]=[],state={mode:opts.mode ?? "controlled_bidirectional"};
  let cursor="{}";
  const waiting=()=>links.filter(l=>l.client_id==null && ["staging","pending_review"].includes(String(l.sync_state)) && !closedRow(l));
  const dismissed=()=>links.filter(l=>l.client_id==null && l.request_id==null && l.project_id==null && l.sync_state==="history_only" && flagsIn(l).includes("dismissed_in_aigc"));
  const c={
    async query() {return [[]]},
    async execute(statement:string,args:unknown[]=[]) {
      const read=statement.replace(/ FOR UPDATE$/,"");
      if(read===sql.C01.replace(/ FOR UPDATE$/,"")) return [[{id:"conn",mode:state.mode,portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000,project_cursor_json:cursor,outbound_milestones:1}]];
      if(statement===sql.K01) return [[{now_ms:now}]];
      if(statement.startsWith("SELECT 1 AS ok")) return [[{ok:1}]];
      if(statement===psql.P01) return [links.filter(l=>l.external_project_id===args[1])];
      if(statement===psql.P06 || statement==="SELECT * FROM hubspot_project_links WHERE id=? FOR UPDATE") return [links.filter(l=>l.id===args[0])];
      if(statement===psql.P11) return [waiting().slice(0,200)];
      if(statement===psql.P66) return [dismissed().slice(0,200)];
      if(statement===psql.P67) return [[{waiting:waiting().length,dismissed:dismissed().length}]];
      if(statement===psql.P68) return [dismissed().filter(l=>String(l.id)>String(args[1])).sort((a,b)=>String(a.id).localeCompare(String(b.id))).slice(0,200)];
      if(statement===psql.P31 || statement===psql.P51) return [[]];
      if(statement===sql.B06) return [["deseret","client"].includes(String(args[0])) ? [{id:args[0],owner_email:"sales"}] : []];
      if(statement.startsWith("SELECT id,owner_email FROM clients")) return [["deseret","client"].includes(String(args[0])) ? [{id:args[0],owner_email:"sales"}] : []];
      if(statement.startsWith("SELECT email FROM accounts")) return [[{email:args[0]}]];
      if(statement.startsWith("SELECT account.email")) return [[{email:"pm-a"}]];
      if(statement===sql.B01) return [requests.filter(r=>r.id===args[0])];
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
      else if(statement===sql.B02) requests.push({id:args[0],client_id:args[1],sales_email:args[2],title:args[3],status:"submitted",project_id:null,revision:1,plan_version:0});
      else if(statement===psql.B10 || statement===psql.P56 || statement.includes("INTO notifications")) {/* request revision, confirmed company, PM notice */}
      else if(statement.includes("INTO audit_logs")) audits.push(args);
      else throw Error("Unexpected write: "+statement);
      return [{affectedRows:1}];
    },
  } as unknown as PoolConnection;
  const db={transaction:<T>(fn:(conn:PoolConnection)=>Promise<T>)=>fn(c)};
  const reads:string[]=[];
  /** What the restore reads: this one Project, or the failure the test sets. */
  const deps=(live?:HubSpotProject|Error)=>({db,config,readProject:async(id:string)=>{reads.push(id);if(!live || live instanceof Error) throw live ?? Error("unset");return live}});
  return {db,c,links,requests,writes,audits,state,reads,deps,cursor:()=>cursor};
}
async function staged(f:ReturnType<typeof fakeDb>,p:HubSpotProject=project()) {
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",p),"staged");
  return f.links.find(l=>l.external_project_id===p.id)!;
}
const rejects=(status:number)=>(error:{status?:number})=>error.status===status;
/** Review flags in a stable order, without the language default every English Project carries. */
const flagsOf=(link:Row)=>flagsIn(link).filter(flag=>flag!=="default_region_assumed").sort();
const kinds=(statements:string[])=>statements.map(statement=>statement===psql.P13 ? "P13" : statement===psql.P03 ? "P03" : statement.includes("INTO audit_logs") ? "audit" : statement);
const gone=()=>Object.assign(Error("gone"),{status:404,projectMissing:true});
const summary=async(f:ReturnType<typeof fakeDb>,canBind=true)=>hubSpotPlatformSummary(f.c as never,pm,[],canBind,config,{intake:true,manageCustomers:true});
const dismiss=async(f:ReturnType<typeof fakeDb>,link:Row,reason="重复项目")=>dismissStagedProject(pm,String(link.id),{revision:link.revision,reason},f.deps());

test("a Deseret Project made by hand is set aside with a reason: history only, audited, HubSpot untouched",async()=>{
  const f=fakeDb(),link=await staged(f);
  assert.deepEqual(flagsOf(link),["deseret_confirm_required"]);
  const before=f.writes.length;
  const result=await dismissStagedProject(pm,String(link.id),{revision:link.revision,reason:"  测试项目，线下处理  "},f.deps());
  assert.deepEqual(result,{linkId:link.id,revision:2,syncState:"history_only"});
  assert.equal(link.sync_state,"history_only");
  assert.deepEqual(flagsOf(link),["deseret_confirm_required",dismissedProjectFlag].sort());
  const note=JSON.parse(String(link.conflict_snapshot_json)).dismissed;
  assert.deepEqual({reason:note.reason,by:note.by,time:Number.isFinite(Date.parse(note.at))},{reason:"测试项目，线下处理",by:"pm@lifewood.com",time:true});
  // Exactly one link update and one audit row; nothing is read from or written to HubSpot.
  assert.deepEqual(kinds(f.writes.slice(before)),["P13","audit"]);
  assert.deepEqual(f.reads,[]);
  const [action,actor,subject,details]=f.audits.at(-1)!;
  assert.deepEqual([action,actor,subject],["hubspot.project.dismiss","pm@lifewood.com",link.id]);
  assert.deepEqual(JSON.parse(String(details)),{externalProjectId:"5001",name:"Extra promo",reason:"测试项目，线下处理"});
});

test("a reason is required and only a staged, unlinked Project at the shown revision is set aside, on a live connection",async()=>{
  const f=fakeDb(),link=await staged(f);
  const id=String(link.id),revision=link.revision;
  for(const input of [{revision},{revision,reason:"   "},{revision,reason:"x".repeat(201)},{revision,reason:7},{reason:"ok"},{revision:0,reason:"ok"}])
    await assert.rejects(()=>dismissStagedProject(pm,id,input as never,f.deps()),rejects(422),JSON.stringify(input));
  await assert.rejects(()=>dismissStagedProject(pm,id,{revision:Number(revision)+1,reason:"ok"},f.deps()),rejects(409),"stale revision");
  await assert.rejects(()=>dismissStagedProject(pm,"nobody",{revision,reason:"ok"},f.deps()),rejects(404));
  await assert.rejects(()=>dismissStagedProject({...(pm as object),role:"client"} as never,id,{revision,reason:"ok"},f.deps()),rejects(403),"Sales never sets a Project aside");
  for(const patch of [{sync_state:"pending_review"},{sync_state:"synced",request_id:"r1"},{project_id:"p1"},{client_id:"client"},{connection_id:"another"}]) {
    const g=fakeDb(),other=await staged(g);
    Object.assign(other,patch);
    await assert.rejects(()=>dismissStagedProject(pm,String(other.id),{revision:other.revision,reason:"ok"},g.deps()),rejects(409),JSON.stringify(patch));
  }
  // A connection that was switched off freezes the queue, as it does for completing a Project.
  f.state.mode="off";
  await assert.rejects(()=>dismiss(f,link),(error:{status?:number;code?:string})=>error.status===503 && error.code==="HUBSPOT_UNAVAILABLE");
  await assert.rejects(()=>restoreDismissedProject(pm,id,{revision},f.deps(project())),rejects(409),"nothing to restore");
  f.state.mode="controlled_bidirectional";
  assert.equal(link.sync_state,"staging");assert.equal(f.audits.length,0);
  // The permission is rechecked inside the transaction.
  const denied={...(pm as object),guards:[{sql:"1=0",values:[]}]} as never,h=fakeDb(),third=await staged(h);
  const execute=h.c.execute.bind(h.c);
  (h.c as unknown as {execute:unknown}).execute=async(statement:string,args?:unknown[])=>statement.startsWith("SELECT 1 AS ok") ? [[]] : execute(statement as never,args as never);
  await assert.rejects(()=>dismissStagedProject(denied,String(third.id),{revision:third.revision,reason:"ok"},h.deps()),rejects(403));
});

test("restoring reads that one Project (never a sync run) and lists it as HubSpot has it now",async()=>{
  const f=fakeDb(),link=await staged(f);
  await dismiss(f,link);
  // While it was ignored, HubSpot moved the Project to another company and to Execution, and gave it a Ticket.
  const live=project({hs_name:"Extra promo v2",hs_pipeline_stage:hubspotProjectStageIds.Execution},{primaryCompanyId:"77",primaryCompanyName:"Harbor Dental",ticketIds:["9001"]});
  const before=f.writes.length;
  const result=await restoreDismissedProject(pm,String(link.id),{revision:link.revision},f.deps(live));
  assert.deepEqual(result,{linkId:link.id,revision:3,syncState:"staging",listed:true});
  assert.deepEqual(f.reads,["5001"],"one read of this Project");
  assert.deepEqual(kinds(f.writes.slice(before)),["P03","audit"],"one link update and one audit row; no request, no notification, no cursor");
  const raw=JSON.parse(String(link.raw_snapshot_json));
  assert.deepEqual([link.sync_state,raw.primaryCompanyId,raw.primaryCompanyName,raw.properties.hs_name,raw.ticketIds,link.conflict_snapshot_json,link.client_id,link.request_id],
    ["staging","77","Harbor Dental","Extra promo v2",["9001"],null,null,null]);
  assert.deepEqual(flagsOf(link),["missing_company"],"the reason it waits is today's (no customer for company 77), not the Deseret one it had");
  assert.equal(Number(link.remote_modified_ms),Date.parse(String(live.properties.hs_lastmodifieddate)));
  assert.deepEqual(JSON.parse(String(f.audits.at(-1)![3])),{externalProjectId:"5001",name:"Extra promo v2",listed:true});
  await assert.rejects(()=>restoreDismissedProject(pm,String(link.id),{revision:link.revision},f.deps(live)),rejects(409),"only a Project that was set aside is restored");
  // The next scheduled run takes it from there, as for any staged Project.
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_pipeline_stage:hubspotProjectStageIds["On Hold"]},{primaryCompanyId:"77"})),"staged");
  assert.deepEqual(flagsOf(link),["external_hold","missing_company"]);
});

test("a Project HubSpot closed while it was ignored is restored but not listed; an unreadable HubSpot restores nothing",async()=>{
  for(const [label,live,flag] of [
    ["cancelled",()=>project({hs_pipeline_stage:hubspotProjectStageIds.Cancelled}),"external_cancelled"],
    ["completed",()=>project({hs_pipeline_stage:hubspotProjectStageIds.Completed}),"external_completed"],
    ["archived",()=>project({},{archived:true}),null],
    ["deleted",gone,"remote_project_missing"],
  ] as const) {
    const f=fakeDb(),link=await staged(f);
    await dismiss(f,link);
    // What HubSpot answers now, after the Project was staged and set aside.
    const result=await restoreDismissedProject(pm,String(link.id),{revision:link.revision},f.deps(live() as never));
    assert.deepEqual([result.syncState,result.listed,link.sync_state],["staging",false,"staging"],label);
    if(flag) assert.ok(flagsIn(link).includes(flag),label);
    assert.equal(flagsIn(link).includes(dismissedProjectFlag),false,label);
    assert.equal(stagedProjectClosed(link as never,flagsIn(link),JSON.parse(String(link.raw_snapshot_json))),true,label);
    assert.deepEqual((await summary(f)).projectLinks,[],label);
  }
  // Anything but "the Project itself was not found" leaves the link exactly as it was.
  for(const failure of [Object.assign(Error("a Ticket of it was not found"),{status:404}),Object.assign(Error("boom"),{status:500}),Object.assign(Error("timeout"),{name:"TimeoutError"})]) {
    const f=fakeDb(),link=await staged(f);
    await dismiss(f,link);
    const frozen={...link},writes=f.writes.length;
    await assert.rejects(()=>restoreDismissedProject(pm,String(link.id),{revision:link.revision},f.deps(failure)),(error:{status?:number;code?:string})=>error.status===503 && error.code==="HUBSPOT_UNAVAILABLE",failure.message);
    assert.deepEqual(link,frozen);assert.equal(f.writes.length,writes);
  }
  const f=fakeDb(),link=await staged(f);
  await dismiss(f,link);
  await assert.rejects(()=>restoreDismissedProject(pm,String(link.id),{revision:link.revision},{db:f.db,config}),rejects(503),"no way to read HubSpot");
  await assert.rejects(()=>restoreDismissedProject(pm,String(link.id),{revision:Number(link.revision)+1},f.deps(project())),rejects(409),"stale revision");
  await assert.rejects(()=>restoreDismissedProject({...(pm as object),role:"client"} as never,String(link.id),{revision:link.revision},f.deps(project())),rejects(403));
  await assert.rejects(()=>restoreDismissedProject(pm,String(link.id),{revision:link.revision},f.deps(project({},{id:"5999"}))),rejects(409),"another Project answered");
  f.state.mode="off";
  await assert.rejects(()=>restoreDismissedProject(pm,String(link.id),{revision:link.revision},f.deps(project())),rejects(503),"connection off");
  assert.deepEqual(f.reads.filter(id=>id==="5001").length,1,"refused before any read, except the one that returned another Project");
});

test("Project sync leaves a Project that was set aside alone, whatever HubSpot does to it",async()=>{
  const f=fakeDb(),link=await staged(f);
  await dismiss(f,link);
  const frozen={...link};
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_pipeline_stage:hubspotProjectStageIds.Cancelled})),"ignored_scope");
  const transport={async page(){throw Error("unused")},async read(){throw Error("unused")},async complete(){throw Error("read-only")},
    async projectPage() {return {ids:[],after:null}},async readProject() {throw gone()}};
  await pollProjects({opts:{db:f.db,config,transport}} as never,"lease",()=>{});
  assert.deepEqual(link,frozen,"a deleted Project does not turn the link back into a staged row");
  // A legacy intake kept as history is not a Project that was set aside: it is neither listed nor restorable.
  Object.assign(link,{intake_flags_json:"[]",conflict_snapshot_json:null});
  await assert.rejects(()=>restoreDismissedProject(pm,String(link.id),{revision:link.revision},f.deps(project())),rejects(409));
  assert.deepEqual((await summary(f)).projectLinks,[]);
});

test("a Project that was set aside still takes in its Tickets; a legacy history record and a tombstone do not",async()=>{
  const f=fakeDb(),link=await staged(f);
  assert.equal(await projectTakenIn(f.c,"conn","5001"),true,"staged");
  await dismiss(f,link);
  assert.equal(await projectTakenIn(f.c,"conn","5001"),true,"set aside: a Ticket arriving now is there after the restore");
  Object.assign(link,{intake_flags_json:"[]"});
  assert.equal(await projectTakenIn(f.c,"conn","5001"),false,"legacy history only");
  Object.assign(link,{sync_state:"paused_recycled"});
  assert.equal(await projectTakenIn(f.c,"conn","5001"),false,"tombstone");
  assert.equal(await projectTakenIn(f.c,"conn","5999"),false,"unknown Project");
});

test("only the Project itself answering 404 marks it missing; a 404 from something read with it changes nothing",async()=>{
  const f=fakeDb(),a=await staged(f,project({hs_name:"A"},{id:"5001"})),b=await staged(f,project({hs_name:"B"},{id:"5002"}));
  const warnings:unknown[]=[],warn=console.warn;
  console.warn=(...args:unknown[])=>{warnings.push(args)};
  try {
    const transport={async page(){throw Error("unused")},async read(){throw Error("unused")},async complete(){throw Error("read-only")},
      async projectPage() {return {ids:[],after:null}},
      async readProject(id:string) {throw id==="5001" ? gone() : Object.assign(Error("a Ticket of it was not found"),{status:404})}};
    await pollProjects({opts:{db:f.db,config,transport}} as never,"lease",()=>{});
  } finally {console.warn=warn;}
  assert.ok(flagsIn(a).includes("remote_project_missing"));
  assert.equal(flagsIn(b).includes("remote_project_missing"),false);
  assert.equal(b.revision,1,"untouched, and the run went on");
  assert.equal(warnings.length,1);
  // The transport tells the two apart: the Project read (also retried as archived) versus what is read with it.
  const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}});
  const send=(missing:"project"|"companies")=>(async(url:string|URL)=>{
    const path=String(url).replace("https://api.hubapi.com","");
    if(path==="/account-info/v3/details") return json({portalId:700});
    if(path.startsWith("/crm/v3/objects/0-970/5001?")) return missing==="project" ? json({category:"OBJECT_NOT_FOUND"},404) : json({id:"5001",properties:{hs_name:"P"}});
    return json({category:"OBJECT_NOT_FOUND"},404);
  }) as typeof fetch;
  const read=(missing:"project"|"companies")=>createHubSpotTransport(config,"token",send(missing)).readProject!("5001",AbortSignal.timeout(1000));
  await assert.rejects(()=>read("project"),(error:{status?:number;projectMissing?:boolean})=>error.status===404 && error.projectMissing===true);
  await assert.rejects(()=>read("companies"),(error:{projectMissing?:boolean})=>error.projectMissing===undefined,"a failed association read is never 'the Project is gone'");
});

test("archiving and un-archiving are changes even when HubSpot leaves the properties and the modification time alone",async()=>{
  const f=fakeDb(),p=project(),link=await staged(f,p);
  const same=(archived:boolean):HubSpotProject=>({...p,archived,properties:{...p.properties}});
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",same(false)),"ignored_echo","nothing changed");
  assert.equal(link.revision,1);
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",same(true)),"staged");
  assert.deepEqual([JSON.parse(String(link.raw_snapshot_json)).archived,link.revision,link.sync_state],[true,2,"staging"]);
  assert.deepEqual((await summary(f)).projectLinks,[],"archived: out of the list");
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",same(true)),"ignored_echo","no churn while it stays archived");
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",same(false)),"staged");
  assert.equal(JSON.parse(String(link.raw_snapshot_json)).archived,false);
  assert.deepEqual((await summary(f)).projectLinks!.map(row=>row.name),["Extra promo"],"un-archived: back in the list");
});

test("two lists with full counts: what waits, and what was set aside; closed Projects are in neither",async()=>{
  const f=fakeDb();
  await staged(f,project({hs_name:"Waiting"},{id:"5001"}));
  const aside=await staged(f,project({hs_name:"Aside"},{id:"5002"}));
  await staged(f,project({hs_name:"Cancelled later"},{id:"5003"}));
  await staged(f,project({hs_name:"Completed later"},{id:"5004"}));
  await staged(f,project({hs_name:"On hold"},{id:"5005"}));
  const deleted=await staged(f,project({hs_name:"Deleted later"},{id:"5006"}));
  const legacy=await staged(f,project({hs_name:"Legacy closed"},{id:"5008"}));
  const legacyOpen=await staged(f,project({hs_name:"Legacy open"},{id:"5009"}));
  await dismiss(f,aside,"不属于 AIGC");
  for(const [id,name,stage] of [["5003","Cancelled later","Cancelled"],["5004","Completed later","Completed"],["5005","On hold","On Hold"]] as const)
    assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_name:name,hs_pipeline_stage:hubspotProjectStageIds[stage]},{id})),"staged");
  // Two reviews of the old Ticket intake with no local record: one of them was cancelled in HubSpot since.
  Object.assign(legacy,{sync_state:"pending_review",intake_flags_json:JSON.stringify(["legacy_ticket_intake","external_cancelled"])});
  Object.assign(legacyOpen,{sync_state:"pending_review",intake_flags_json:JSON.stringify(["legacy_ticket_intake"])});
  Object.assign(deleted,{intake_flags_json:JSON.stringify([...flagsIn(deleted),"remote_project_missing"])});
  const view=await summary(f);
  assert.deepEqual(view.projectLinks!.map(link=>[link.name,link.syncState,Boolean(link.intake),link.dismissed?.reason ?? null]),
    [["Waiting","staging",true,null],["On hold","staging",true,null],["Legacy open","pending_review",false,null],["Aside","history_only",false,"不属于 AIGC"]]);
  assert.deepEqual(view.stagedCounts,{waiting:3,dismissed:1});
  const ignored=view.projectLinks!.find(link=>link.dismissed)!;
  assert.deepEqual({by:ignored.dismissed!.by,at:Number.isFinite(Date.parse(String(ignored.dismissed!.at)))},{by:"pm@lifewood.com",at:true});
  // The closed ones keep their links (nothing is deleted); HubSpot reopening one brings it back.
  assert.equal(f.links.length,8);
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_name:"Cancelled later"},{id:"5003"})),"staged");
  assert.ok((await summary(f)).projectLinks!.some(link=>link.name==="Cancelled later"));
  // Without the HubSpot link permission neither list nor the counts are sent.
  const plain=await summary(f,false);
  assert.deepEqual([plain.projectLinks,plain.stagedCounts],[[],undefined]);
});

test("only an unlinked staged or reviewed row is ever treated as closed",()=>{
  const row=(patch:Row={})=>({sync_state:"staging",client_id:null,request_id:null,project_id:null,...patch}) as never;
  assert.equal(stagedProjectClosed(row(),["external_cancelled"],{}),true);
  assert.equal(stagedProjectClosed(row(),["external_completed"],{}),true);
  assert.equal(stagedProjectClosed(row(),["remote_project_missing"],{}),true);
  assert.equal(stagedProjectClosed(row(),[],{archived:true}),true);
  assert.equal(stagedProjectClosed(row({sync_state:"pending_review"}),["legacy_ticket_intake","external_completed"],{}),true);
  assert.equal(stagedProjectClosed(row(),["external_hold","missing_due_date"],{archived:false}),false);
  for(const patch of [{sync_state:"history_only"},{sync_state:"synced",request_id:"r"},{sync_state:"pending_review",request_id:"r"},{project_id:"p"},{client_id:"c"}])
    assert.equal(stagedProjectClosed(row(patch),["external_cancelled","remote_project_missing"],{archived:true}),false,JSON.stringify(patch));
});

test("restoring never starts a sync run, and both actions need the HubSpot link permission",async()=>{
  const {readFile}=await import("node:fs/promises");
  const operations=await readFile(new URL("../app/api/integrations/hubspot/_operations.ts",import.meta.url),"utf8");
  const restore=operations.slice(operations.indexOf('case "restore":'),operations.indexOf('case "lookup":'));
  assert.match(restore,/restoreDismissedProject\(actor,localId\(linkId\),input,\{db:env\.DB,config:getHubSpotConfig\(\),readProject:readHubSpotProjectLive\}\)/);
  assert.doesNotMatch(restore,/requestHubSpotSync/);
  assert.match(operations,/dismiss:\["revision","reason"\],restore:\["revision"\]/);
  // Every operation but sync, diff and resolve is authorised as "bind": a PM with integrations.hubspot.bind.
  assert.match(operations,/actorFor\(email,op==="sync" \|\| op==="diff"\?"read":op==="resolve"\?"manage":"bind"/);
});

test("a HubSpot answer that was in flight while a person restored the Project is dropped, not applied over their action",async()=>{
  // The Project waits (company 77 has no customer) and is set aside. A poll then reads it: HubSpot answers with a snapshot
  // that would be taken in at once (company 22 is a customer). Before that answer is stored, the PM restores the Project,
  // and HubSpot tells the restore that the Project is gone.
  const f=fakeDb(),link=await staged(f,project({},{primaryCompanyId:"77",primaryCompanyName:"Harbor Dental"}));
  await dismiss(f,link);
  const stale=project({hs_name:"Stale but admissible"},{primaryCompanyId:"22"});
  let restored:unknown;
  const transport={async page(){throw Error("unused")},async read(){throw Error("unused")},async complete(){throw Error("read-only")},
    async projectPage() {return {ids:[],after:null}},
    async readProject() {restored=await restoreDismissedProject(pm,String(link.id),{revision:link.revision},f.deps(gone()));return stale}};
  await pollProjects({opts:{db:f.db,config,transport}} as never,"lease",()=>{});
  assert.deepEqual((restored as {listed:boolean}).listed,false);
  assert.equal(f.requests.length,0,"no request for a Project the PM was just told is gone");
  assert.deepEqual([link.sync_state,flagsIn(link).includes("remote_project_missing"),link.revision,link.request_id],["staging",true,3,null]);
  assert.equal(JSON.parse(f.cursor()).phase,"idle","the run itself went on");
  // Without a person in between the same answer is applied, as before.
  const g=fakeDb(),plain=await staged(g,project({},{primaryCompanyId:"77"}));
  const direct={...transport,async readProject() {return project({hs_name:"Admissible"},{primaryCompanyId:"22"})}};
  await pollProjects({opts:{db:g.db,config,transport:direct}} as never,"lease",()=>{});
  assert.deepEqual([plain.sync_state,g.requests.length],["synced",1]);
  // The other direction: the poll's read ends in "gone" while the PM restored the Project from a live answer meanwhile.
  const h=fakeDb(),other=await staged(h);
  await dismiss(h,other);
  const late={...transport,async readProject() {await restoreDismissedProject(pm,String(other.id),{revision:other.revision},h.deps(project({hs_name:"Alive"})));throw gone()}};
  await pollProjects({opts:{db:h.db,config,transport:late}} as never,"lease",()=>{});
  assert.equal(flagsIn(other).includes("remote_project_missing"),false,"not marked missing over the PM's newer read");
  assert.equal(JSON.parse(String(other.raw_snapshot_json)).properties.hs_name,"Alive");
  // A direct ingest with a stale revision is dropped too; with the current one it is applied.
  assert.equal(await ingestHubSpotProject(h.db,config,"lease",project({hs_name:"Newer"}),{revision:1}),"ignored_scope");
  assert.equal(await ingestHubSpotProject(h.db,config,"lease",project({hs_name:"Newer"}),{revision:Number(other.revision)}),"staged");
  assert.equal(await ingestHubSpotProject(h.db,config,"lease",project({},{id:"5777",primaryCompanyId:"77"}),{revision:3}),"ignored_scope","a link was expected, none exists");
});

test("one Project whose company list keeps answering 404 does not hold up the others, the cursor or the next run",async()=>{
  // The real transport against a scripted HubSpot: Project 5001 exists but its company association list answers 404 every time.
  const f=fakeDb(),a=await staged(f,project({hs_name:"A"},{id:"5001",primaryCompanyId:"77"})),b=await staged(f,project({hs_name:"B"},{id:"5002",primaryCompanyId:"77"}));
  const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}});
  const modified=later(),calls:string[]=[];
  const send=(async(url:string|URL,init?:RequestInit)=>{
    const path=String(url).replace("https://api.hubapi.com","");calls.push((init?.method ?? "GET")+" "+path.split("?")[0]);
    if(path==="/account-info/v3/details") return json({portalId:700});
    if(path==="/crm/v3/objects/0-970/search") return json({results:[]});
    const object=/^\/crm\/v3\/objects\/0-970\/(\d+)\?/.exec(path);
    if(object) return json({id:object[1],properties:{hs_name:"Renamed "+object[1],hs_pipeline:hubspotProjectPipelineId,hs_pipeline_stage:hubspotProjectStageIds.Planning,
      hs_target_due_date:"2026-12-31",hs_description:"d",language:"English",business_line:"AIGC",hs_lastmodifieddate:modified}});
    if(path.startsWith("/crm/v4/objects/0-970/5001/associations/companies")) return json({category:"OBJECT_NOT_FOUND"},404);
    if(/associations\/companies/.test(path)) return json({results:[{toObjectId:77,associationTypes:[{category:"HUBSPOT_DEFINED",typeId:1299,label:"Primary"}]}]});
    if(/associations\/(deals|tickets)/.test(path)) return json({results:[]});
    if(path.startsWith("/crm/v3/objects/companies/77")) return json({id:"77",properties:{name:"Harbor Dental"}});
    throw Error("Unexpected "+path);
  }) as typeof fetch;
  const transport=createHubSpotTransport(config,"token",send);
  const warnings:unknown[]=[],warn=console.warn;
  console.warn=(...args:unknown[])=>{warnings.push(args)};
  try {
    for(let run=1;run<=2;run++) {
      await pollProjects({opts:{db:f.db,config,transport}} as never,"lease",()=>{});
      assert.equal(JSON.parse(f.cursor()).phase,"idle","run "+run+" finished and saved its cursor");
    }
  } finally {console.warn=warn;}
  assert.equal(JSON.parse(String(b.raw_snapshot_json)).properties.hs_name,"Renamed 5002","the Project after it was read and stored");
  assert.deepEqual([a.revision,flagsIn(a).includes("remote_project_missing"),JSON.parse(String(a.raw_snapshot_json)).properties.hs_name],[1,false,"A"],"the unreadable one is left as it was");
  assert.equal(warnings.length,2,"said once per run");
  assert.ok(calls.every(call=>call.startsWith("GET ") || call==="POST /crm/v3/objects/0-970/search"),"reads only");
});

test("restore never moves a Project back in time, and keeps a company name the read could not bring",async()=>{
  const f=fakeDb(),first=project({},{primaryCompanyId:"77",primaryCompanyName:"Harbor Dental"}),link=await staged(f,first);
  await dismiss(f,link);
  const frozen={...link};
  const older={...first,properties:{...first.properties,hs_name:"Older",hs_lastmodifieddate:new Date(Date.parse(String(first.properties.hs_lastmodifieddate))-60_000).toISOString()}};
  await assert.rejects(()=>restoreDismissedProject(pm,String(link.id),{revision:link.revision},f.deps(older)),rejects(409));
  assert.deepEqual(link,frozen,"still set aside, nothing written");
  // The name read failed this time (null): the stored name of the same company stays.
  const unnamed={...first,primaryCompanyName:null,properties:{...first.properties,hs_lastmodifieddate:later()}};
  await restoreDismissedProject(pm,String(link.id),{revision:link.revision},f.deps(unnamed));
  assert.equal(JSON.parse(String(link.raw_snapshot_json)).primaryCompanyName,"Harbor Dental");
  // In the sync as well: a read without the name keeps it, and a name that arrives later is stored although nothing else changed.
  const g=fakeDb(),bare=project({},{primaryCompanyId:"77",primaryCompanyName:null}),row=await staged(g,bare);
  assert.equal(JSON.parse(String(row.raw_snapshot_json)).primaryCompanyName,null);
  assert.equal(await ingestHubSpotProject(g.db,config,"lease",{...bare,primaryCompanyName:"Harbor Dental",properties:{...bare.properties}}),"staged");
  assert.deepEqual([JSON.parse(String(row.raw_snapshot_json)).primaryCompanyName,row.revision],["Harbor Dental",2]);
  assert.equal(await ingestHubSpotProject(g.db,config,"lease",{...bare,properties:{...bare.properties}}),"ignored_echo","a later read without the name changes nothing");
  assert.equal(await ingestHubSpotProject(g.db,config,"lease",{...bare,properties:{...bare.properties,hs_name:"Renamed",hs_lastmodifieddate:later()}}),"staged");
  assert.deepEqual([JSON.parse(String(row.raw_snapshot_json)).properties.hs_name,JSON.parse(String(row.raw_snapshot_json)).primaryCompanyName],["Renamed","Harbor Dental"]);
});

test("every ignored Project can be reached: the list continues after an ID, for a PM on a live connection only",async()=>{
  const f=fakeDb();
  for(let i=0;i<5;i++) await dismiss(f,await staged(f,project({hs_name:"P"+i},{id:String(6001+i)})),"r"+i);
  const ids=f.links.map(l=>String(l.id)).sort();
  const page=await dismissedProjectPage(f.db as never,pm,config,ids[1]);
  assert.deepEqual(page.links.map(l=>l.id),ids.slice(2));
  assert.deepEqual(Object.keys(page.links[0]).sort().join(),Object.keys((await summary(f)).projectLinks!.find(l=>l.dismissed)!).sort().join(),"the same shape as in the workspace");
  assert.deepEqual([page.links[0].dismissed?.by,page.links[0].syncState,page.links[0].requestId],["pm@lifewood.com","history_only",null]);
  assert.deepEqual((await dismissedProjectPage(f.db as never,pm,config,"")).links.length,5);
  assert.deepEqual((await dismissedProjectPage(f.db as never,pm,config,ids[4])).links,[]);
  await assert.rejects(()=>dismissedProjectPage(f.db as never,{...(pm as object),role:"client"} as never,config,""),rejects(403));
  f.state.mode="off";
  assert.deepEqual((await dismissedProjectPage(f.db as never,pm,config,"")).links,[]);
  f.state.mode="controlled_bidirectional";
  // With Tickets as the intake unit there is no Project queue: the page is empty and neither action is offered.
  const ticketMode={...config,intakeUnit:"ticket" as const};
  assert.deepEqual((await dismissedProjectPage(f.db as never,pm,ticketMode,"")).links,[]);
  const waitingLink=await staged(f,project({},{id:"6999"})),asideLink=f.links.find(l=>l.sync_state==="history_only")!;
  const unavailable=(error:{status?:number;code?:string})=>error.status===503 && error.code==="HUBSPOT_UNAVAILABLE";
  await assert.rejects(()=>dismissStagedProject(pm,String(waitingLink.id),{revision:waitingLink.revision,reason:"x"},{db:f.db,config:ticketMode}),unavailable);
  await assert.rejects(()=>restoreDismissedProject(pm,String(asideLink.id),{revision:asideLink.revision},{...f.deps(project({},{id:String(asideLink.external_project_id)})),config:ticketMode}),unavailable);
  assert.deepEqual([waitingLink.sync_state,asideLink.sync_state],["staging","history_only"]);
  const {readFile}=await import("node:fs/promises");
  const operations=await readFile(new URL("../app/api/integrations/hubspot/_operations.ts",import.meta.url),"utf8");
  assert.match(operations,/const reads=op==="diff" \|\| op==="uncertain" \|\| op==="dismissed";/);
  assert.match(operations,/result=await dismissedProjectPage\(env\.DB,actor,getHubSpotConfig\(\),after===""\?"":localId\(after\)\);/);
  assert.match(psql.P68,/sync_state='history_only' AND JSON_CONTAINS\(intake_flags_json,'"dismissed_in_aigc"'\) AND id>\? ORDER BY id LIMIT 200$/);
});
