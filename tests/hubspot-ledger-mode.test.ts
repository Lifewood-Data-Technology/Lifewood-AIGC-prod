// Many-to-one Spec, round 3 (design §5, §12): ledger-only intake, the sync, review and lifecycle of a HubSpot Project shared
// by several AIGC projects, and reads that must not fail a whole run.
import test from "node:test";
import assert from "node:assert/strict";
import type {PoolConnection} from "mysql2/promise";
import {hubspotSql as sql} from "../db/hubspot-sql.ts";
import {applyHubSpotLifecycle,type HubSpotConfig} from "../db/hubspot-integration.ts";
import {hubspotProjectSql as psql,ingestHubSpotProject,safeProject,type HubSpotProject} from "../db/hubspot-project.ts";
import {completeProjectIntake} from "../db/hubspot-api-intake.ts";
import {acknowledgeProjectReview} from "../db/hubspot-api-project.ts";
import {resolveCompanyChange} from "../db/hubspot-api-review.ts";
import {pollProjects} from "../runtime/hubspot-sync.ts";
import {createHubSpotTransport,readHubSpotConfig} from "../runtime/hubspot-transport.ts";
import {hubspotProjectPipelineId,hubspotProjectStageIds} from "../lib/hubspot-contract.ts";

type Row=Record<string,unknown>;
const requestMode:HubSpotConfig={portalId:"700",pipelineId:"31",timeZone:"Asia/Shanghai",companyClients:{"22":"client","23":"client"},ownerEmails:{"91":"sales"},
  intakeUnit:"project",projectPipelineId:hubspotProjectPipelineId};
const ledgerMode:HubSpotConfig={...requestMode,projectIntakeMode:"ledger"};
const modified="2026-12-01T00:00:00.000Z",now=Date.parse("2026-12-02T00:00:00.000Z"),time=new Date(now).toISOString();
function project(overrides:Record<string,string|null>={},rest:Partial<HubSpotProject>={}):HubSpotProject {
  return {id:"5001",portalId:"700",archived:false,primaryCompanyId:"22",ticketIds:["9001","9002"],...rest,properties:{
    hs_name:"Clinic package",hs_pipeline:hubspotProjectPipelineId,hs_pipeline_stage:hubspotProjectStageIds.Execution,
    hs_target_due_date:"2026-12-20T00:00:00Z",hs_description:"Six episodes",language:"Chinese - Mandarin",
    business_line:"AIGC",hs_lastmodifieddate:modified,...overrides}};
}
const flagsOf=(row:Row)=>JSON.parse(String(row.intake_flags_json)) as string[];
/** The flags that say something is wrong with the link (admission notes such as a missing company are left out). */
const reasons=(row:Row)=>flagsOf(row).filter(flag=>["ownership_changed","external_stage_changed","remote_project_missing","remote_ticket_overflow","legacy_ticket_intake"].includes(flag));
const sharedLink=(extra:Row={}):Row=>({id:"L",connection_id:"conn",external_project_id:"5001",origin:"hubspot",binding_model:"shared",client_id:"client",request_id:null,project_id:null,
  confirmed_company_id:"22",client_source:"mapping",sync_state:"synced",raw_snapshot_json:JSON.stringify(safeProject(project({hs_name:"Old name"}))),intake_flags_json:"[]",
  conflict_snapshot_json:null,inbound_sync_hash:null,last_outbound_hash:null,remote_modified_ms:Date.parse(modified)-1000,base_request_revision:null,base_plan_version:null,
  released_ticket_ids:"[]",baseline_ticket_ids:'["9001"]',complete_requested_by:null,complete_request_json:null,op:null,op_state:null,op_dispatched_ms:null,revision:3,...extra});
const unlinkedLink=(extra:Row={}):Row=>sharedLink({binding_model:"exclusive",client_id:null,confirmed_company_id:null,client_source:null,sync_state:"staging",baseline_ticket_ids:"[]",...extra});
const binding=(projectId:string,extra:Row={}):Row=>({project_id:projectId,project_link_id:"L",connection_id:"conn",client_id:"client",auto_ticket:1,bound_by:"pm@example.test",bound_at:time,revision:1,...extra});
const localProject=(id:string,extra:Row={}):Row=>({id,client_id:"client",name:"Episode "+id,status:"进行中",project_owner_email:"pm@example.test",sales_email:"sales",deleted_at:null,...extra});
const ticketLink=(id:string,projectId:string,company="22"):Row=>({id,connection_id:"conn",client_id:"client",request_id:null,project_id:projectId,language_project_id:"lp-"+id,
  external_object_id:"90"+id,sync_state:"synced",head_sequence_no:null,intake_flags_json:"[]",raw_snapshot_json:JSON.stringify({primaryCompanyId:company}),revision:1});

interface State {mode:string;links:Row[];bindings:Row[];projects:Row[];requests:Row[];tickets:Row[];uncertainJobs:Row[];clients:Row[];
  audits:{action:string;subject:unknown;details:string}[];writes:string[];bindingsTable:boolean;cursor:string;legacy:string[];
  /** Every statement in order (lock order). */ trace:string[];
  /** What the unlocked read of a project's link returns when it is older than the table (REPEATABLE READ). */ staleHint?:Row[]}
/** In-memory stand-in for the statements this round touches. Unknown statements fail loudly; every change of a ledger row is
 * held to the shape rule of ck_hs_project_model (migration 0020), so a shared row can never be left half converted. */
function fakeDb(patch:Partial<State>={}) {
  const s:State={mode:"readonly_poll",links:[],bindings:[],projects:[],requests:[],tickets:[],uncertainJobs:[],clients:[{id:"client",owner_email:"sales",status:"Active"}],
    audits:[],writes:[],bindingsTable:true,cursor:"{}",legacy:[],trace:[],...patch};
  const ok=(n=1)=>[{affectedRows:n}];
  const copy=(rows:Row[])=>[rows.map(row=>({...row}))];
  const link=(id:unknown)=>s.links.find(l=>l.id===id);
  const versioned=(id:unknown,revision:unknown)=>s.links.find(l=>l.id===id && l.revision===revision);
  const change=(l:Row|undefined,values:Row)=>{
    if(!l) return ok(0);
    Object.assign(l,values,{revision:Number(l.revision)+1});
    if(l.binding_model==="shared" && !(l.client_id && l.confirmed_company_id && !l.project_id && !l.request_id && ["synced","pending_review","paused_recycled"].includes(String(l.sync_state))))
      throw Error("ck_hs_project_model violated: "+JSON.stringify({state:l.sync_state,client:l.client_id}));
    return ok();
  };
  const needBindings=()=>{if(!s.bindingsTable) throw Error("hubspot_project_bindings does not exist")};
  const c={
    async query(statement:string) {
      if(!statement.includes("information_schema.TABLES")) throw Error("Unexpected query");
      const names=["hubspot_connections","hubspot_object_links","hubspot_project_links","hubspot_company_clients",...(s.bindingsTable ? ["hubspot_project_bindings"] : [])];
      return [names.filter(name=>statement.includes("'"+name+"'")).map(name=>({name,kind:"BASE TABLE"}))];
    },
    async execute(statement:string,args:unknown[]=[]) {
      s.trace.push(statement);
      if(statement===sql.C01) return [[{id:"conn",mode:s.mode,portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000,project_cursor_json:s.cursor,revision:1,outbound_milestones:1}]];
      if(statement===sql.K01) return [[{now_ms:now}]];
      if(statement===psql.P01) return copy(s.links.filter(l=>l.connection_id===args[0] && l.external_project_id===args[1]));
      if(statement===psql.P06 || statement===psql.P72) return copy(s.links.filter(l=>l.id===args[0]));
      if(statement===psql.P05) return [s.links.filter(l=>(args[0]!=null && l.client_id===args[0]) || (args[1]!=null && l.request_id===args[1]) || (args[2]!=null && l.project_id===args[2])).map(l=>({id:l.id}))];
      if(statement===psql.P14 || statement===psql.P71) return copy(s.links.filter(l=>l.project_id===args[0]));
      if(statement===psql.P69 && s.staleHint) {needBindings();return copy(s.staleHint.filter(b=>b.project_id===args[0]));}
      if(statement===psql.P69 || statement===psql.P70) {needBindings();return copy(s.bindings.filter(b=>b.project_id===args[0]));}
      if(statement===psql.P74) {needBindings();return copy(s.bindings.filter(b=>b.project_link_id===args[0]).sort((a,b)=>String(a.project_id).localeCompare(String(b.project_id))));}
      if(statement===psql.P75) {needBindings();return [s.bindings.filter(b=>b.project_link_id===args[0] && s.projects.some(p=>p.id===b.project_id && !p.deleted_at && !["已暂停","已终止"].includes(String(p.status)))).slice(0,1).map(b=>({project_id:b.project_id}))];}
      if(statement===psql.P31) return [s.legacy.includes(String(args[1])) ? [{id:"legacy"}] : []];
      if(statement===psql.P52) return [[]];
      if(statement===psql.P65) return [s.tickets.filter(t=>t.project_id===args[0] && t.external_object_id).map(t=>({external_object_id:t.external_object_id,raw_snapshot_json:t.raw_snapshot_json}))];
      if(statement===sql.B01) return copy(s.requests.filter(r=>r.id===args[0]));
      if(statement===sql.B05) return [[]];
      if(statement===sql.B06) return copy(s.clients.filter(client=>client.id===args[0] && client.status!=="Disabled"));
      if(statement===sql.B07) return copy(s.projects.filter(p=>p.id===args[0] && !p.deleted_at));
      if(statement.startsWith("SELECT id FROM projects WHERE id=? AND deleted_at IS NULL AND status NOT IN")) return [s.projects.filter(p=>p.id===args[0] && !p.deleted_at && !["已暂停","已终止"].includes(String(p.status))).map(p=>({id:p.id}))];
      if(statement.startsWith("SELECT email FROM accounts")) return [[{email:args[0]}]];
      if(statement.startsWith("SELECT account.email")) return [[{email:"pm@example.test"}]];
      if(statement.startsWith("SELECT 1 AS locked")) return [[]];
      if(statement.startsWith("SELECT id,revision,video_id,status FROM language_projects")) return [[]];
      if(statement.startsWith("SELECT scope_id FROM business_deletion_locks")) return [[]];
      // The re-read of known Projects (runtime/hubspot-sync.ts). The stand-in follows the statement text, so a recycled shared
      // row is read only by a statement that asks for it.
      if(statement.startsWith("SELECT id,external_project_id FROM hubspot_project_links")) return [s.links.filter(l=>l.external_project_id && String(l.id)>String(args[1]) &&
        (l.sync_state!=="paused_recycled" || l.request_id || l.project_id || (statement.includes("binding_model='shared'") && l.binding_model==="shared"))).map(l=>({id:l.id,external_project_id:l.external_project_id}))];
      if(statement===sql.L07) return [s.tickets.filter(t=>(args[0]!=null && t.client_id===args[0]) || (args[1]!=null && t.request_id===args[1]) || (args[2]!=null && t.project_id===args[2])).map(t=>({id:t.id}))];
      if(statement===sql.L02) return copy(s.tickets.filter(t=>t.id===args[0]));
      if(statement===sql.J12 || statement===sql.A03 || statement===sql.T01) return [[]];
      if(statement===sql.J10) return copy(s.uncertainJobs.filter(job=>job.link_id===args[0]));
      if(statement.startsWith("SELECT")) throw Error("Unexpected read: "+statement);
      s.writes.push(statement);
      if(statement===psql.P02) {s.links.push({id:args[0],connection_id:args[1],external_project_id:args[2],origin:"hubspot",binding_model:"exclusive",client_id:args[3],request_id:args[4],project_id:null,
        sync_state:args[5],raw_snapshot_json:args[6],intake_flags_json:args[7],inbound_sync_hash:args[8],remote_modified_ms:args[9],base_request_revision:args[10],base_plan_version:args[11],
        conflict_snapshot_json:null,confirmed_company_id:null,released_ticket_ids:"[]",baseline_ticket_ids:"[]",revision:1});return ok();}
      if(statement===psql.P03) return change(versioned(args[10],args[11]),{client_id:args[0],request_id:args[1],sync_state:args[2],raw_snapshot_json:args[3],conflict_snapshot_json:args[4],
        intake_flags_json:args[5],inbound_sync_hash:args[6],remote_modified_ms:args[7],base_request_revision:args[8],base_plan_version:args[9]});
      if(statement===psql.P07) return change(versioned(args[4],args[5]),{client_id:args[0],request_id:args[1],project_id:args[2],sync_state:args[3]});
      if(statement===psql.P13) return change(versioned(args[3],args[4]),{intake_flags_json:args[0],sync_state:args[1],conflict_snapshot_json:args[2]});
      if(statement.startsWith("UPDATE hubspot_project_links SET intake_flags_json=?,sync_state=?,revision=revision+1 WHERE id=? AND revision=?")) return change(versioned(args[2],args[3]),{intake_flags_json:args[0],sync_state:args[1]});
      if(statement===psql.P40) return change(versioned(args[5],args[6]),{intake_flags_json:args[0],sync_state:args[1],conflict_snapshot_json:args[2],base_request_revision:args[3],base_plan_version:args[4]});
      if(statement===psql.P60) {const l=versioned(args[4],args[5]);return change(l && l.sync_state==="pending_review" ? l : undefined,{confirmed_company_id:args[0],client_source:"mapping",intake_flags_json:args[1],sync_state:args[2],conflict_snapshot_json:args[3]});}
      if(statement===psql.P56) {const l=link(args[1]);if(l && l.confirmed_company_id==null) l.confirmed_company_id=args[0];return ok();}
      if(statement===psql.P28) {const at=s.links.findIndex(l=>l.id===args[0] && l.revision===args[1] && !l.external_project_id);if(at<0) return ok(0);s.links.splice(at,1);return ok();}
      if(statement===psql.P33) {const l=versioned(args[1],args[2]);if(l?.binding_model==="shared") throw Error("ck_hs_project_model violated: a shared row cannot become a tombstone");
        return change(l,{client_id:null,request_id:null,project_id:null,sync_state:"paused_recycled",raw_snapshot_json:JSON.stringify({id:l?.external_project_id}),intake_flags_json:"[]"});}
      if(statement===psql.P76) {needBindings();const at=s.bindings.findIndex(b=>b.project_id===args[0] && b.revision===args[1]);if(at<0) return ok(0);s.bindings.splice(at,1);return ok();}
      if(statement===psql.P77) {needBindings();const l=versioned(args[1],args[2]);return change(l?.binding_model==="shared" ? l : undefined,{binding_model:"exclusive",client_id:null,client_source:null,
        confirmed_company_id:null,sync_state:"staging",conflict_snapshot_json:null,intake_flags_json:args[0],released_ticket_ids:"[]",baseline_ticket_ids:"[]",complete_requested_by:null,
        complete_request_json:null,op:null,op_state:null,op_dispatched_ms:null});}
      if(statement===psql.P81) {needBindings();const l=versioned(args[0],args[1]);return change(l?.binding_model==="shared" ? l : undefined,{});}
      if(statement===psql.P04) {s.cursor=String(args[0]);return ok();}
      if(statement===sql.B02) {s.requests.push({id:args[0],client_id:args[1],sales_email:args[2],title:args[3],language_codes:args[6],videos_json:args[7],requirements:args[8],due_date:args[9],
        pm_email:args[10],status:"submitted",project_id:null,revision:1,plan_version:0,recycle_revision:0,planning_json:"{}"});return ok();}
      if(statement===sql.B03) {const r=s.requests.find(x=>x.id===args[10] && x.revision===args[11]);if(!r) return ok(0);
        Object.assign(r,{title:args[0],language_codes:args[3],requirements:args[5],due_date:args[6],planning_json:args[7],revision:Number(r.revision)+1,plan_version:Number(r.plan_version)+Number(args[8])});return ok();}
      if(statement===sql.L11) {const t=s.tickets.find(x=>x.id===args[2]);if(t) Object.assign(t,{head_sequence_no:args[0],sync_state:args[1]});return ok();}
      if(statement===sql.L08) {const at=s.tickets.findIndex(t=>t.id===args[0] && t.revision===args[1]);if(at<0) return ok(0);s.tickets.splice(at,1);return ok();}
      if([psql.B10,psql.P55,sql.J06,sql.J09,sql.J07,sql.A04,sql.T02,sql.E05].includes(statement as never) || statement.includes("INTO notifications")) return ok();
      if(statement.includes("INTO audit_logs")) {
        // hsAudit binds (action,subject,details,at); the API audit binds (action,actor,subject,details,at).
        const api=args.length===5;
        s.audits.push({action:String(args[0]),subject:api ? args[2] : args[1],details:String(api ? args[3] : args[2])});return ok();
      }
      throw Error("Unexpected write: "+statement);
    },
  } as unknown as PoolConnection;
  return {s,c,db:{transaction:<T>(work:(conn:PoolConnection)=>Promise<T>)=>work(c)}};
}
const pm={email:"pm@example.test",role:"project" as const,guards:[]} as never;
const stranger={email:"other@example.test",role:"project" as const,guards:[]} as never;
const failsWith=(status:number,code?:string)=>(error:{status?:number;code?:string})=>error.status===status && (code===undefined || error.code===code);

test("the intake mode is request unless ledger is asked for, and ledger needs Project intake",()=>{
  const base={HUBSPOT_ENABLED:"1",HUBSPOT_PORTAL_ID:"700",HUBSPOT_PIPELINE_ID:"31",HUBSPOT_INTAKE_UNIT:"project"};
  assert.equal(readHubSpotConfig(base)!.projectIntakeMode,"request");
  assert.equal(readHubSpotConfig({...base,HUBSPOT_PROJECT_INTAKE_MODE:"request"})!.projectIntakeMode,"request");
  // Ledger mode records every Project it may see, so it must be told which: the go-live cut-off, or an allowlist.
  const since={HUBSPOT_PROJECT_INTAKE_SINCE:"2026-12-09T00:00:00+08:00"};
  assert.equal(readHubSpotConfig({...base,...since,HUBSPOT_PROJECT_INTAKE_MODE:"ledger"})!.projectIntakeMode,"ledger");
  assert.equal(readHubSpotConfig({...base,HUBSPOT_INTAKE_PROJECT_ALLOWLIST:"5001",HUBSPOT_PROJECT_INTAKE_MODE:"ledger"})!.projectIntakeMode,"ledger");
  assert.throws(()=>readHubSpotConfig({...base,HUBSPOT_PROJECT_INTAKE_MODE:"ledger"}),/intake mode ledger requires HUBSPOT_PROJECT_INTAKE_SINCE/);
  // Request mode keeps working without either, as before.
  assert.equal(readHubSpotConfig(base)!.projectIntakeSince,undefined);
  // A misspelt value is a configuration mistake, never silently one mode or the other.
  for(const value of ["Ledger","on","1"," ledger"]) assert.throws(()=>readHubSpotConfig({...base,HUBSPOT_PROJECT_INTAKE_MODE:value}),/intake mode/);
  assert.throws(()=>readHubSpotConfig({...base,HUBSPOT_INTAKE_UNIT:"ticket",HUBSPOT_PROJECT_INTAKE_MODE:"ledger"}),/intake mode/);
});

test("request mode is unchanged: an admissible new Project still becomes a request",async()=>{
  for(const config of [requestMode,{...requestMode,projectIntakeMode:"request" as const}]) {
    const f=fakeDb();
    assert.equal(await ingestHubSpotProject(f.db,config,"lease",project()),"applied");
    assert.equal(f.s.requests.length,1);
    assert.deepEqual([f.s.links[0].sync_state,f.s.links[0].request_id,f.s.links[0].client_id],["synced",f.s.requests[0].id,"client"]);
  }
});

test("ledger mode: a new Project is one unlinked ledger row and never a request",async()=>{
  const f=fakeDb();
  assert.equal(await ingestHubSpotProject(f.db,ledgerMode,"lease",project()),"staged");
  assert.equal(f.s.requests.length,0);
  assert.equal(f.s.links.length,1);
  assert.deepEqual([f.s.links[0].sync_state,f.s.links[0].request_id,f.s.links[0].client_id,f.s.links[0].binding_model],["staging",null,null,"exclusive"]);
  assert.ok(!f.s.writes.some(statement=>statement.includes("INTO notifications")),"no PM is notified");
  // A Ticket of the Project that was taken in long ago does not send the row to review: nothing is being created.
  const legacy=fakeDb({legacy:["9001"]});
  assert.equal(await ingestHubSpotProject(legacy.db,ledgerMode,"lease",project()),"staged");
  assert.deepEqual([legacy.s.links[0].sync_state,legacy.s.requests.length],["staging",0]);
  // Outside the intake scope nothing is recorded, as before.
  const outside=fakeDb();
  assert.equal(await ingestHubSpotProject(outside.db,ledgerMode,"lease",project({hs_pipeline_stage:hubspotProjectStageIds.Completed})),"ignored_scope");
  assert.deepEqual(outside.s.writes,[]);
});

test("ledger mode: an unlinked row that is read again only gets its snapshot refreshed",async()=>{
  const f=fakeDb({links:[unlinkedLink()]});
  assert.equal(await ingestHubSpotProject(f.db,ledgerMode,"lease",project({hs_name:"New name"})),"staged");
  assert.equal(f.s.requests.length,0);
  assert.equal(JSON.parse(String(f.s.links[0].raw_snapshot_json)).properties.hs_name,"New name");
  assert.deepEqual([f.s.links[0].sync_state,f.s.links[0].client_id,f.s.links[0].request_id],["staging",null,null]);
  // The same row in request mode is still admitted (the old behaviour is kept for a rollback).
  const old=fakeDb({links:[unlinkedLink()]});
  assert.equal(await ingestHubSpotProject(old.db,requestMode,"lease",project({hs_name:"New name"})),"applied");
  assert.equal(old.s.requests.length,1);
});

test("ledger mode: a request made earlier keeps following its Project",async()=>{
  const f=fakeDb();
  assert.equal(await ingestHubSpotProject(f.db,requestMode,"lease",project()),"applied");
  const changed=project({hs_name:"Renamed",hs_lastmodifieddate:"2026-12-01T01:00:00.000Z"});
  assert.equal(await ingestHubSpotProject(f.db,ledgerMode,"lease",changed),"applied");
  assert.deepEqual([f.s.requests.length,f.s.requests[0].title,f.s.requests[0].revision],[1,"Renamed",2]);
});

test("ledger mode: completing a staged Project is refused before anything is read or written",async()=>{
  let touched=0;
  const deps={db:{transaction:async()=>{touched++;throw Error("no database access expected")}},config:ledgerMode,readProject:async()=>{touched++;return project()},canManageCustomers:true};
  await assert.rejects(()=>completeProjectIntake(pm,"L",{revision:1,client:{mode:"keep"}},deps as never),failsWith(409,"HUBSPOT_LEDGER_MODE"));
  assert.equal(touched,0);
});

test("a shared Project: a new name, due date or language only refreshes the snapshot, in either mode",async()=>{
  for(const config of [requestMode,ledgerMode]) {
    const f=fakeDb({links:[sharedLink()],bindings:[binding("p1"),binding("p2")],projects:[localProject("p1"),localProject("p2")]});
    assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_name:"New name",hs_target_due_date:"2027-01-05T00:00:00Z",language:"English;Chinese - Mandarin"})),"applied");
    const l=f.s.links[0];
    assert.equal(f.s.requests.length,0,"a shared Project never becomes a request");
    assert.deepEqual([l.binding_model,l.sync_state,l.client_id,l.request_id,l.project_id,l.confirmed_company_id],["shared","synced","client",null,null,"22"]);
    assert.equal(JSON.parse(String(l.raw_snapshot_json)).properties.hs_name,"New name");
    assert.deepEqual(reasons(l),[]);
    // The same answer again writes nothing.
    const writes=f.s.writes.length;
    assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_name:"New name",hs_target_due_date:"2027-01-05T00:00:00Z",language:"English;Chinese - Mandarin"})),"ignored_echo");
    assert.equal(f.s.writes.length,writes);
  }
});

test("a shared Project: a new Primary company goes to review and comes back when the company is restored",async()=>{
  const f=fakeDb({links:[sharedLink()],bindings:[binding("p1")],projects:[localProject("p1")]});
  assert.equal(await ingestHubSpotProject(f.db,ledgerMode,"lease",project({},{primaryCompanyId:"77"})),"conflict");
  const l=f.s.links[0];
  assert.deepEqual([l.binding_model,l.sync_state,l.client_id],["shared","pending_review","client"]);
  assert.ok(flagsOf(l).includes("ownership_changed"));
  assert.equal(JSON.parse(String(l.conflict_snapshot_json)).remote.primaryCompanyId,"77");
  assert.equal(await ingestHubSpotProject(f.db,ledgerMode,"lease",project({hs_lastmodifieddate:"2026-12-01T02:00:00.000Z"})),"applied");
  assert.deepEqual([l.sync_state,reasons(l),l.conflict_snapshot_json],["synced",[],null]);
});

test("a shared Project that is archived or leaves the pipeline is reviewed and stays linked",async()=>{
  // An archived Project comes from the transport without company, Tickets or Deals (it does not read them).
  for(const gone of [project({},{archived:true,primaryCompanyId:null,ticketIds:[],dealIds:[]}),project({hs_pipeline:"2504432326"})]) {
    const f=fakeDb({links:[sharedLink()],bindings:[binding("p1")],projects:[localProject("p1")]});
    assert.equal(await ingestHubSpotProject(f.db,ledgerMode,"lease",gone),"conflict");
    const l=f.s.links[0];
    assert.deepEqual([l.binding_model,l.sync_state,l.client_id,l.confirmed_company_id],["shared","pending_review","client","22"]);
    // One reason, which a PM can acknowledge: the unread company of an archived Project is not a company change.
    assert.deepEqual(reasons(l),["external_stage_changed"]);
    assert.equal(f.s.bindings.length,1);
    await acknowledgeProjectReview(pm,"L",{revision:l.revision},f.db);
    assert.deepEqual([l.binding_model,l.sync_state],["shared","synced"]);
  }
});

test("a shared Project restored from the archive is held to its confirmed company, not to what was read while archived",async()=>{
  const archived=project({},{archived:true,primaryCompanyId:null,ticketIds:[],dealIds:[]});
  const restoredAt={hs_lastmodifieddate:"2026-12-01T06:00:00.000Z"};
  for(const [back,state,why] of [
    [project(restoredAt,{primaryCompanyId:null}),"pending_review",["ownership_changed"]],   // no Primary company (or several)
    [project(restoredAt,{primaryCompanyId:"23"}),"pending_review",["ownership_changed"]],   // another company of the customer
    [project(restoredAt),"synced",[]],                                                       // the confirmed company
  ] as const) {
    const f=fakeDb({links:[sharedLink()],bindings:[binding("p1")],projects:[localProject("p1")]});
    await ingestHubSpotProject(f.db,ledgerMode,"lease",archived);
    const l=f.s.links[0];
    await acknowledgeProjectReview(pm,"L",{revision:l.revision},f.db);
    assert.equal(l.sync_state,"synced");
    await ingestHubSpotProject(f.db,ledgerMode,"lease",back);
    assert.deepEqual([l.sync_state,reasons(l),l.confirmed_company_id],[state,why,"22"]);
    // And it stays so on the next read of the same answer: the stored snapshot is not what it is compared with.
    await ingestHubSpotProject(f.db,ledgerMode,"lease",back);
    assert.deepEqual([l.sync_state,reasons(l)],[state,why]);
  }
});

test("returning to the confirmed company must not expose the intervening company's snapshot in a remaining stage review",async()=>{
  const f=fakeDb({links:[sharedLink()],bindings:[binding("p1")],projects:[localProject("p1")]});
  await ingestHubSpotProject(f.db,ledgerMode,"lease",project({hs_name:"Other private name",hs_pipeline:"other"},{primaryCompanyId:"23"}));
  await ingestHubSpotProject(f.db,ledgerMode,"lease",project({hs_name:"Restored",hs_lastmodifieddate:"2026-12-01T04:00:00.000Z"}));
  const row=f.s.links[0];
  assert.deepEqual(reasons(row),["external_stage_changed"]);
  assert.equal(JSON.parse(String(row.conflict_snapshot_json)).remote.properties.hs_name,"Restored");
});

test("a shared Project: Completed, On Hold and Cancelled only update the stage",async()=>{
  for(const [stage,flag] of [["Completed","external_completed"],["On Hold","external_hold"],["Cancelled","external_cancelled"]] as const) {
    const f=fakeDb({links:[sharedLink()],bindings:[binding("p1")],projects:[localProject("p1")]});
    assert.equal(await ingestHubSpotProject(f.db,ledgerMode,"lease",project({hs_pipeline_stage:hubspotProjectStageIds[stage]})),"applied",stage);
    const l=f.s.links[0];
    assert.deepEqual([l.binding_model,l.sync_state,l.conflict_snapshot_json],["shared","synced",null],stage);
    assert.ok(flagsOf(l).includes(flag),stage);
    assert.equal(JSON.parse(String(l.raw_snapshot_json)).properties.hs_pipeline_stage,hubspotProjectStageIds[stage]);
  }
});

/** One poll over the known Projects only (no search page). */
async function pollKnown(f:ReturnType<typeof fakeDb>,config:HubSpotConfig,readProject:(id:string)=>Promise<HubSpotProject>,ids:string[]=[]) {
  // One whole run from the stored cursor (empty at first, idle afterwards), the way the worker starts each run.
  const transport={projectPage:async()=>({ids,after:null}),readProject};
  await pollProjects({opts:{db:f.db,config,transport}} as never,"lease",()=>undefined);
  return JSON.parse(f.s.cursor) as {phase:string;unread?:string[]};
}
const missing=()=>Promise.reject(Object.assign(Error("gone"),{status:404,projectMissing:true}));

test("a shared Project that HubSpot no longer has is reviewed, never turned back into an unlinked row",async()=>{
  const f=fakeDb({links:[sharedLink()],bindings:[binding("p1")],projects:[localProject("p1")]});
  assert.equal((await pollKnown(f,ledgerMode,missing)).phase,"idle");
  const l=f.s.links[0];
  assert.deepEqual([l.binding_model,l.sync_state,l.client_id],["shared","pending_review","client"]);
  assert.ok(flagsOf(l).includes("remote_project_missing"));
  assert.equal(f.s.bindings.length,1);
  assert.equal(f.s.audits.filter(a=>a.action==="hubspot.project_missing").length,1);
  // Still missing on the next run: nothing more is written.
  const revision=l.revision;
  await pollKnown(f,ledgerMode,missing);
  assert.deepEqual([l.revision,f.s.audits.filter(a=>a.action==="hubspot.project_missing").length],[revision,1]);
  // A PM cannot acknowledge a Project that is gone.
  await assert.rejects(()=>acknowledgeProjectReview(pm,"L",{revision:l.revision},f.db),failsWith(409));
  // Readable again: back to normal sync.
  await pollKnown(f,ledgerMode,async()=>project({hs_lastmodifieddate:"2026-12-01T03:00:00.000Z"}));
  assert.deepEqual([l.sync_state,reasons(l)],["synced",[]]);
});

test("a reviewed shared Project is acknowledged by the PM of any linked project, and by nobody else",async()=>{
  const make=()=>fakeDb({links:[sharedLink({sync_state:"pending_review",intake_flags_json:'["external_stage_changed"]',conflict_snapshot_json:"{}"})],
    bindings:[binding("p1"),binding("p2")],projects:[localProject("p1",{project_owner_email:"someone@example.test"}),localProject("p2")]});
  const f=make();
  await assert.rejects(()=>acknowledgeProjectReview(stranger,"L",{revision:3},f.db),failsWith(404));
  assert.equal(f.s.links[0].sync_state,"pending_review");
  assert.deepEqual(await acknowledgeProjectReview(pm,"L",{revision:3},f.db),{linkId:"L",revision:4,syncState:"synced"});
  assert.deepEqual([f.s.links[0].binding_model,f.s.links[0].sync_state,flagsOf(f.s.links[0])],["shared","synced",[]]);
  // An unlinked row keeps the rule it had: any PM of the queue may acknowledge it.
  const staged=fakeDb({links:[unlinkedLink({sync_state:"pending_review",intake_flags_json:'["legacy_ticket_intake"]'})]});
  assert.equal((await acknowledgeProjectReview(stranger,"L",{revision:3},staged.db)).syncState,"history_only");
});

test("accepting a new company of a shared Project looks at the Tickets of every linked project",async()=>{
  const snapshot=JSON.stringify(safeProject(project({},{primaryCompanyId:"23"})));
  const f=fakeDb({mode:"controlled_bidirectional",links:[sharedLink({sync_state:"pending_review",intake_flags_json:'["ownership_changed"]',raw_snapshot_json:snapshot,conflict_snapshot_json:"{}"})],
    bindings:[binding("p1"),binding("p2")],projects:[localProject("p1"),localProject("p2",{project_owner_email:"someone@example.test"})],
    tickets:[ticketLink("1","p1","23"),ticketLink("2","p2","22")]});
  const deps={db:f.db,config:ledgerMode,canManageCustomers:false};
  await assert.rejects(()=>resolveCompanyChange(stranger,"L",{revision:3,action:"accept_new_company"},deps),failsWith(404));
  // The Ticket of the other PM's project still sits at the old company: it blocks, and its number is not told (R6.5).
  type Refusal={status?:number;code?:string;message:string;tickets?:string[];otherTickets?:number};
  await assert.rejects(()=>resolveCompanyChange(pm,"L",{revision:3,action:"accept_new_company"},deps),(error:Refusal)=>{
    assert.deepEqual([error.status,error.code,error.tickets,error.otherTickets],[409,"HUBSPOT_TICKETS_ON_OLD_COMPANY",[],1]);
    assert.ok(!JSON.stringify([error.message,error]).includes("902"),"another PM's Ticket number must not leave the server");
    assert.match(error.message,/^1 Ticket of projects managed by other project managers/);
    return true;
  });
  assert.equal(f.s.links[0].confirmed_company_id,"22");
  // The reviewer's own Ticket on the old company is named; the other PM's is still only counted.
  f.s.tickets[0].raw_snapshot_json=JSON.stringify({primaryCompanyId:"22"});
  await assert.rejects(()=>resolveCompanyChange(pm,"L",{revision:3,action:"accept_new_company"},deps),(error:Refusal)=>{
    assert.deepEqual([error.tickets,error.otherTickets],[["901"],1]);
    assert.ok(error.message.includes("901") && !error.message.includes("902"));
    return true;
  });
  f.s.tickets[0].raw_snapshot_json=JSON.stringify({primaryCompanyId:"23"});
  f.s.tickets[1].raw_snapshot_json=JSON.stringify({primaryCompanyId:"23"});
  const result=await resolveCompanyChange(pm,"L",{revision:3,action:"accept_new_company"},deps);
  assert.deepEqual([(result as {syncState?:string}).syncState,f.s.links[0].confirmed_company_id,f.s.links[0].binding_model,flagsOf(f.s.links[0])],["synced","23","shared",[]]);
  // A Project HubSpot no longer has stays in review when its company change is accepted: only reading it again releases it.
  const gone=fakeDb({mode:"controlled_bidirectional",links:[sharedLink({sync_state:"pending_review",intake_flags_json:'["ownership_changed","remote_project_missing"]',raw_snapshot_json:snapshot,conflict_snapshot_json:"{}"})],
    bindings:[binding("p1")],projects:[localProject("p1")]});
  const kept=await resolveCompanyChange(pm,"L",{revision:3,action:"accept_new_company"},{db:gone.db,config:ledgerMode,canManageCustomers:false});
  assert.deepEqual([(kept as {syncState?:string}).syncState,gone.s.links[0].sync_state,flagsOf(gone.s.links[0])],["pending_review","pending_review",["remote_project_missing"]]);
  // A shared Project never moves to another customer here.
  const moved=fakeDb({links:[sharedLink({sync_state:"pending_review",intake_flags_json:'["ownership_changed"]',raw_snapshot_json:snapshot})],bindings:[binding("p1")],projects:[localProject("p1")]});
  await assert.rejects(()=>resolveCompanyChange(pm,"L",{revision:3,action:"reassign_request",client:{mode:"keep"}},{db:moved.db,config:ledgerMode,canManageCustomers:false}),failsWith(409,"HUBSPOT_PROJECT_ACCEPTED"));
});

// Round 4, Codex review 2 (finding 6): the write to HubSpot of a restore is not recorded anywhere while it is under way, so a
// shared Project could be taken off and linked for another customer meanwhile, and the old request would still write.
test("the company of a shared Project is put right in HubSpot itself: AIGC does not write it back",async()=>{
  const snapshot=JSON.stringify(safeProject(project({},{primaryCompanyId:"23"})));
  const f=fakeDb({mode:"controlled_bidirectional",links:[sharedLink({sync_state:"pending_review",intake_flags_json:'["ownership_changed"]',raw_snapshot_json:snapshot,conflict_snapshot_json:"{}"})],
    bindings:[binding("p1")],projects:[localProject("p1")]});
  const calls:unknown[][]=[];
  await assert.rejects(()=>resolveCompanyChange(pm,"L",{revision:3,action:"restore_hubspot"},{db:f.db,config:ledgerMode,canManageCustomers:false,
    setPrimaryCompany:async(...args:unknown[])=>{calls.push(args)}}),failsWith(409,"HUBSPOT_RESTORE_SHARED"));
  assert.deepEqual([calls,f.s.links[0].sync_state,f.s.links[0].revision],[[],"pending_review",3]);
});

test("a reviewed shared Project is acknowledged by the PM of a linked project that is archived",async()=>{
  const make=(extra:Row={})=>fakeDb({links:[sharedLink({sync_state:"pending_review",intake_flags_json:'["external_stage_changed"]',conflict_snapshot_json:"{}"})],
    bindings:[binding("p1")],projects:[localProject("p1",{status:"已归档",...extra})]});
  assert.equal((await acknowledgeProjectReview(pm,"L",{revision:3},make().db)).syncState,"synced");
  await assert.rejects(()=>acknowledgeProjectReview(stranger,"L",{revision:3},make().db),failsWith(404));
  await assert.rejects(()=>acknowledgeProjectReview(pm,"L",{revision:3},make({project_owner_email:"someone@example.test"}).db),failsWith(404));
});

test("deleting one project linked to a shared Project leaves the other projects as they are",async()=>{
  const f=fakeDb({links:[sharedLink()],bindings:[binding("p1"),binding("p2")],projects:[localProject("p1"),localProject("p2")],tickets:[ticketLink("1","p1"),ticketLink("2","p2")]});
  await applyHubSpotLifecycle(f.c,{projectId:"p1"},"prepare_delete",time);
  assert.equal(f.s.bindings.length,2,"preparing removes nothing");
  await applyHubSpotLifecycle(f.c,{projectId:"p1"},"delete",time);
  assert.deepEqual(f.s.bindings.map(b=>b.project_id),["p2"]);
  // Nothing on the row changes but its revision: the set of linked projects changed, and whoever holds the old revision must notice.
  assert.deepEqual([f.s.links[0].binding_model,f.s.links[0].sync_state,f.s.links[0].client_id,f.s.links[0].baseline_ticket_ids,f.s.links[0].revision],["shared","synced","client",'["9001"]',4]);
  assert.deepEqual(f.s.tickets.map(t=>[t.id,t.sync_state]),[["2","synced"]]);
});

test("the lifecycle locks the ledger row before the link rows and goes by what it reads under lock",async()=>{
  const order=(f:ReturnType<typeof fakeDb>)=>f.s.trace.filter(statement=>[psql.P69,psql.P06,psql.P70,psql.P74].includes(statement as never))
    .map(statement=>Object.entries(psql).find(([,text])=>text===statement)![0]);
  // The usual case: unlocked hint, ledger row, the project's link, every link of the row.
  const usual=fakeDb({links:[sharedLink()],bindings:[binding("p1"),binding("p2")],projects:[localProject("p1"),localProject("p2")]});
  await applyHubSpotLifecycle(usual.c,{projectId:"p1"},"delete",time);
  assert.deepEqual(order(usual),["P69","P06","P70","P74"]);
  // The unlocked read is older than a link another session committed: the link is still found and removed.
  const late=fakeDb({links:[sharedLink()],bindings:[binding("p1"),binding("p2")],projects:[localProject("p1"),localProject("p2")],staleHint:[]});
  await applyHubSpotLifecycle(late.c,{projectId:"p1"},"delete",time);
  assert.deepEqual(late.s.bindings.map(b=>b.project_id),["p2"]);
  // The unlocked read still shows a link that is gone, and its ledger row is an unlinked one again: that row is left alone.
  const stale=fakeDb({links:[unlinkedLink()],bindings:[],projects:[localProject("p1")],staleHint:[binding("p1")]});
  for(const action of ["pause","prepare_delete","delete"] as const) await applyHubSpotLifecycle(stale.c,{projectId:"p1"},action,time);
  assert.deepEqual([stale.s.links[0].sync_state,stale.s.links[0].revision,stale.s.links[0].external_project_id],["staging",3,"5001"]);
  // The link moved to another shared Project since the unlocked read: the row it is on now is the one that changes.
  const moved=fakeDb({links:[sharedLink(),sharedLink({id:"N",external_project_id:"5002"})],bindings:[binding("p2"),binding("p1",{project_link_id:"N"}),binding("p3",{project_link_id:"N"})],
    projects:[localProject("p1"),localProject("p2"),localProject("p3")],staleHint:[binding("p1")]});
  await applyHubSpotLifecycle(moved.c,{projectId:"p1"},"delete",time);
  assert.deepEqual(moved.s.bindings.map(b=>[b.project_id,b.project_link_id]),[["p2","L"],["p3","N"]]);
  assert.deepEqual(moved.s.links.map(l=>[l.id,l.revision]),[["L",3],["N",4]]);
});

test("deleting the last linked project returns the HubSpot Project to an unlinked ledger row",async()=>{
  const f=fakeDb({links:[sharedLink({sync_state:"pending_review",intake_flags_json:'["ownership_changed","external_hold"]',conflict_snapshot_json:"{}"})],
    bindings:[binding("p1")],projects:[localProject("p1")],tickets:[ticketLink("1","p1")]});
  await applyHubSpotLifecycle(f.c,{projectId:"p1"},"delete",time);
  const l=f.s.links[0];
  assert.deepEqual(f.s.bindings,[]);
  assert.deepEqual([l.binding_model,l.sync_state,l.client_id,l.confirmed_company_id,l.conflict_snapshot_json,l.baseline_ticket_ids,l.external_project_id],
    ["exclusive","staging",null,null,null,"[]","5001"]);
  // Review reasons of the old link go with it; what HubSpot says about the Project stays.
  assert.deepEqual(flagsOf(l),["external_hold"]);
  assert.deepEqual(f.s.tickets,[]);
});

test("a Project write of unknown outcome blocks removing the last link only",async()=>{
  const uncertain={op:"project_complete",op_state:"uncertain",op_dispatched_ms:5,complete_requested_by:"pm@example.test",complete_request_json:"{}"};
  const f=fakeDb({links:[sharedLink(uncertain)],bindings:[binding("p1"),binding("p2")],projects:[localProject("p1"),localProject("p2")]});
  await applyHubSpotLifecycle(f.c,{projectId:"p1"},"prepare_delete",time);
  await applyHubSpotLifecycle(f.c,{projectId:"p1"},"delete",time);
  assert.deepEqual(f.s.bindings.map(b=>b.project_id),["p2"]);
  for(const action of ["prepare_delete","delete"] as const)
    await assert.rejects(()=>applyHubSpotLifecycle(f.c,{projectId:"p2"},action,time),failsWith(409));
  assert.deepEqual([f.s.bindings.length,f.s.links[0].binding_model,f.s.links[0].op_state],[1,"shared","uncertain"]);
  // A Ticket write of unknown outcome keeps its own rule: that project cannot be deleted yet.
  const ticket=fakeDb({links:[sharedLink()],bindings:[binding("p1"),binding("p2")],projects:[localProject("p1"),localProject("p2")],tickets:[ticketLink("1","p1")],
    uncertainJobs:[{sequence_no:7,link_id:"1",state:"uncertain"}]});
  await assert.rejects(()=>applyHubSpotLifecycle(ticket.c,{projectId:"p1"},"prepare_delete",time),failsWith(409));
  assert.equal(ticket.s.bindings.length,2);
});

test("a disabled or recycled customer pauses its shared Project; it resumes with the customer and a live linked project",async()=>{
  const f=fakeDb({links:[sharedLink()],bindings:[binding("p1"),binding("p2")],projects:[localProject("p1"),localProject("p2")],tickets:[ticketLink("1","p1")]});
  await applyHubSpotLifecycle(f.c,{clientId:"client"},"pause",time);
  const l=f.s.links[0];
  assert.deepEqual([l.binding_model,l.sync_state,l.client_id,f.s.bindings.length,f.s.tickets[0].sync_state],["shared","paused_recycled","client",2,"paused_recycled"]);
  // While the customer is disabled the Project is read and ignored.
  f.s.clients[0].status="Disabled";
  await pollKnown(f,ledgerMode,async()=>project());
  assert.equal(l.sync_state,"paused_recycled");
  // The customer is back but every linked project is paused or terminated: still nothing to resume.
  f.s.clients[0].status="Active";
  f.s.projects[0].status="已暂停";f.s.projects[1].status="已终止";
  await pollKnown(f,ledgerMode,async()=>project());
  assert.equal(l.sync_state,"paused_recycled");
  f.s.projects[0].status="进行中";
  await pollKnown(f,ledgerMode,async()=>project());
  assert.deepEqual([l.binding_model,l.sync_state,l.client_id],["shared","synced","client"]);
  // A company that changed while the customer was away is reviewed on the way back.
  const moved=fakeDb({links:[sharedLink({sync_state:"paused_recycled"})],bindings:[binding("p1")],projects:[localProject("p1")]});
  await pollKnown(moved,ledgerMode,async()=>project({},{primaryCompanyId:"77"}));
  assert.deepEqual([moved.s.links[0].sync_state,reasons(moved.s.links[0])],["pending_review",["ownership_changed"]]);
});

test("deleting a customer removes the links of its projects and leaves the HubSpot Project unlinked",async()=>{
  const f=fakeDb({links:[sharedLink()],bindings:[binding("p1"),binding("p2")],projects:[localProject("p1"),localProject("p2")],tickets:[ticketLink("1","p1"),ticketLink("2","p2")]});
  await applyHubSpotLifecycle(f.c,{clientId:"client"},"prepare_delete",time);
  await applyHubSpotLifecycle(f.c,{clientId:"client"},"delete",time);
  assert.deepEqual([f.s.bindings,f.s.tickets],[[],[]]);
  assert.deepEqual([f.s.links[0].binding_model,f.s.links[0].sync_state,f.s.links[0].client_id,f.s.links[0].external_project_id],["exclusive","staging",null,"5001"]);
});

test("a schema without the bindings table keeps the old lifecycle and never asks for it",async()=>{
  const exclusive=sharedLink({binding_model:"exclusive",project_id:"p1",confirmed_company_id:"22",baseline_ticket_ids:"[]"});
  const f=fakeDb({bindingsTable:false,links:[exclusive],projects:[localProject("p1")],tickets:[ticketLink("1","p1")]});
  await applyHubSpotLifecycle(f.c,{projectId:"p1"},"prepare_delete",time);
  await applyHubSpotLifecycle(f.c,{projectId:"p1"},"delete",time);
  assert.deepEqual([f.s.links[0].sync_state,f.s.links[0].project_id,f.s.links[0].client_id],["paused_recycled",null,null]);
  assert.deepEqual(f.s.tickets,[]);
  // With the table, a one-to-one link is handled exactly the same way.
  const current=fakeDb({links:[{...exclusive}],projects:[localProject("p1")],tickets:[ticketLink("1","p1")]});
  await applyHubSpotLifecycle(current.c,{projectId:"p1"},"delete",time);
  assert.deepEqual([current.s.links[0].sync_state,current.s.links[0].project_id,current.s.tickets.length],["paused_recycled",null,0]);
});

const overflow=()=>Promise.reject(Object.assign(Error("Too many HubSpot associations"),{associationOverflow:true}));

test("a partial read freezes shared writes until a complete poll, without changing one-to-one links",async()=>{
  for(const failure of [{status:404},{status:502,associationMissing:true}]) {
    const f=fakeDb({links:[sharedLink(),unlinkedLink({id:"M",external_project_id:"5002"})],bindings:[binding("p1")],projects:[localProject("p1")]});
    await pollKnown(f,ledgerMode,async()=>{throw Object.assign(Error("partial"),failure)},["5001"]);
    assert.deepEqual(f.s.links.map(reasons),[["remote_ticket_overflow"],[]]);
    assert.deepEqual(f.s.audits.filter(a=>a.action==="hubspot.project_read_skipped").map(a=>JSON.parse(a.details).reason),["read_incomplete"]);
    await pollKnown(f,ledgerMode,async id=>project({hs_lastmodifieddate:"2026-12-01T04:00:00.000Z"},{id}));
    assert.deepEqual(reasons(f.s.links[0]),[]);
  }
});

test("a Project with more Tickets than can be read is skipped and marked; the run goes on",async()=>{
  // A known Project: marked once, and the other Project of the same run is still read.
  const known=fakeDb({links:[sharedLink(),unlinkedLink({id:"M",external_project_id:"5002"})],bindings:[binding("p1")],projects:[localProject("p1")]});
  const read=async(id:string)=>id==="5001" ? overflow() : project({hs_name:"Other"},{id:"5002"});
  assert.equal((await pollKnown(known,ledgerMode,read)).phase,"idle");
  assert.deepEqual([known.s.links[0].sync_state,reasons(known.s.links[0])],["synced",["remote_ticket_overflow"]]);
  assert.equal(JSON.parse(String(known.s.links[1].raw_snapshot_json)).properties.hs_name,"Other");
  assert.equal(known.s.audits.filter(a=>a.action==="hubspot.project_read_skipped").length,1);
  const revision=known.s.links[0].revision;
  await pollKnown(known,ledgerMode,read);
  assert.equal(known.s.links[0].revision,revision,"marked once");
  assert.equal(known.s.audits.filter(a=>a.action==="hubspot.project_read_skipped").length,1);
  // Readable again: the mark goes.
  await pollKnown(known,ledgerMode,async id=>id==="5001" ? project({hs_lastmodifieddate:"2026-12-01T04:00:00.000Z"}) : project({hs_name:"Other"},{id:"5002"}));
  assert.deepEqual(reasons(known.s.links[0]),[]);
  // A Project seen for the first time in the search page: no row, no failure, the cursor still moves on, and the Project is
  // kept with the cursor so that it is read again even when no later search returns it.
  const fresh=fakeDb();
  const first=await pollKnown(fresh,ledgerMode,overflow,["5001"]);
  assert.deepEqual([first.phase,first.unread],["idle",["5001"]]);
  assert.deepEqual(fresh.s.links,[]);
  assert.deepEqual(fresh.s.audits.map(a=>[a.action,a.subject]),[["hubspot.project_read_skipped","5001"]]);
  // Still too long, and the search does not return it again: kept, recorded once.
  const second=await pollKnown(fresh,ledgerMode,overflow,[]);
  assert.deepEqual([second.phase,second.unread,fresh.s.audits.length],["idle",["5001"],1]);
  // Readable: taken in by ID, and no longer kept.
  const third=await pollKnown(fresh,ledgerMode,async()=>project(),[]);
  assert.deepEqual([third.phase,third.unread,(fresh.s.links as Row[]).map(l=>[l.external_project_id,l.sync_state])],["idle",undefined,[["5001","staging"]]]);
  // Gone from HubSpot before it could be read: dropped.
  const lost=fakeDb();
  await pollKnown(lost,ledgerMode,overflow,["5001"]);
  assert.equal((await pollKnown(lost,ledgerMode,missing,[])).unread,undefined);
});

test("a Project kept for another read is dropped only when HubSpot says the Project itself is gone, and never stops the run",async()=>{
  // The Project is there but one of its parts answers 404 (the Ticket batch read), or its association list cannot be read
  // (the transport reports that as an unavailable read): it is kept, and the search and the other Projects still run.
  for(const failure of [{status:404},{status:502,associationMissing:true}]) {
    const f=fakeDb({cursor:JSON.stringify({watermark:0,phase:"idle",unread:["5001"]})});
    let searched=0;
    const transport={projectPage:async()=>{searched++;return {ids:["5002"],after:null}},
      readProject:async(id:string)=>id==="5001" ? Promise.reject(Object.assign(Error("part unavailable"),failure)) : project({hs_name:"Other"},{id:"5002"})};
    await pollProjects({opts:{db:f.db,config:ledgerMode,transport}} as never,"lease",()=>undefined);
    const after=JSON.parse(f.s.cursor);
    assert.deepEqual([searched,after.phase,after.unread,f.s.links.map(l=>l.external_project_id)],[1,"idle",["5001"],["5002"]]);
  }
  // The search of the same run returns the kept Project again (its window overlaps, and a failed page is run again): it is
  // not asked a second time, and the healthy Project of the page is still taken in. Both intake modes run this code.
  for(const config of [requestMode,ledgerMode]) {
    const f=fakeDb({cursor:JSON.stringify({watermark:0,phase:"idle",unread:["5001"]})});
    const asked:string[]=[];
    const read=async(id:string)=>{asked.push(id);return id==="5001" ? Promise.reject(Object.assign(Error("HubSpot association unavailable"),{status:502,associationMissing:true})) : project({hs_name:"Other"},{id:"5002"})};
    const after=await pollKnown(f,config,read,["5001","5002"]);
    assert.deepEqual([after.phase,after.unread,asked.filter(id=>id==="5001").length,f.s.links.map(l=>l.external_project_id)],["idle",["5001"],1,["5002"]]);
  }
  // Seen for the first time and readable only in part (its association list, or its Ticket batch read, answers 404): kept
  // for another read with its own reason, instead of failing the run or being passed over for good.
  for(const failure of [{status:502,associationMissing:true},{status:404}]) {
    const f=fakeDb();
    const read=async(id:string)=>id==="5001" ? Promise.reject(Object.assign(Error("part unavailable"),failure)) : project({hs_name:"Other"},{id:"5002"});
    const after=await pollKnown(f,ledgerMode,read,["5001","5002"]);
    assert.deepEqual([after.phase,after.unread,f.s.links.map(l=>l.external_project_id)],["idle",["5001"],["5002"]]);
    assert.deepEqual(f.s.audits.filter(a=>a.action==="hubspot.project_read_skipped").map(a=>[a.subject,JSON.parse(a.details).reason]),[["5001","read_incomplete"]]);
    // Readable on a later run: taken in.
    const done=await pollKnown(f,ledgerMode,async id=>project({},{id}),[]);
    assert.deepEqual([done.unread,f.s.links.map(l=>l.external_project_id).sort()],[undefined,["5001","5002"]]);
  }
  // A Project the ledger already holds, read only in part from a search page: nothing is kept (the round of known Projects
  // reads it by ID every run) and the page goes on.
  const known=fakeDb({links:[unlinkedLink()]});
  const partly=await pollKnown(known,ledgerMode,async id=>id==="5001" ? Promise.reject(Object.assign(Error("part unavailable"),{status:502,associationMissing:true})) : project({hs_name:"Other"},{id:"5002"}),["5001","5002"]);
  assert.deepEqual([partly.phase,partly.unread,known.s.links.map(l=>l.external_project_id)],["idle",undefined,["5001","5002"]]);
  // A failure that is not about one Project still stops the run, and the ID is still there for the next one.
  const down=fakeDb({cursor:JSON.stringify({watermark:0,phase:"idle",unread:["5001"]})});
  await assert.rejects(pollKnown(down,ledgerMode,()=>Promise.reject(Object.assign(Error("unauthorized"),{status:401}))),/unauthorized/);
  assert.deepEqual(JSON.parse(down.s.cursor).unread,["5001"]);
  // Outside an allowlist set since it was kept: not read again, and no longer kept.
  const narrowed=fakeDb({cursor:JSON.stringify({watermark:0,phase:"idle",unread:["5001"]})});
  const asked:string[]=[];
  const only5002={...ledgerMode,intakeProjectAllowlist:["5002"]};
  assert.equal((await pollKnown(narrowed,only5002,async id=>{asked.push(id);return project({},{id})})).unread,undefined);
  assert.ok(asked.length>0 && asked.every(id=>id==="5002"),"only the listed Project is read");
});

test("the ID of an unread Project and its audit record are saved together; a full list says what it does not keep",async()=>{
  // The first Project of a page is too long, the second fails the run: the ID is already kept, and a second run adds no record.
  const f=fakeDb();
  const read=async(id:string)=>id==="5001" ? overflow() : Promise.reject(Object.assign(Error("HubSpot unavailable"),{status:503}));
  for(let run=0;run<2;run++) await assert.rejects(pollKnown(f,ledgerMode,read,["5001","5002"]),/HubSpot unavailable/);
  assert.deepEqual([JSON.parse(f.s.cursor).unread,f.s.audits.filter(a=>a.action==="hubspot.project_read_skipped").length],[["5001"],1]);
  // An allowlisted Project found by ID only (never in a search page) is kept and recorded the same way.
  const listed=fakeDb();
  const one={...ledgerMode,intakeProjectAllowlist:["5001"]};
  for(let run=0;run<2;run++) assert.deepEqual((await pollKnown(listed,one,overflow)).unread,["5001"]);
  assert.deepEqual(listed.s.audits.map(a=>[a.action,a.subject,JSON.parse(a.details).kept]),[["hubspot.project_read_skipped","5001",true]]);
  // 200 are kept. One more is not, and the record says so (once), instead of dropping it without a trace.
  const ids=Array.from({length:200},(_,i)=>String(7000+i));
  const full=fakeDb({cursor:JSON.stringify({watermark:0,phase:"idle",unread:ids})});
  for(let run=0;run<2;run++) assert.deepEqual((await pollKnown(full,ledgerMode,overflow,["8000"])).unread,ids);
  assert.deepEqual(full.s.audits.map(a=>[a.subject,JSON.parse(a.details).kept]),[["8000",false]]);
  // Room again (one of the 200 is gone from HubSpot) and the search returns it once more: now it is kept.
  const freed=await pollKnown(full,ledgerMode,id=>id==="7000" ? missing() : overflow(),["8000"]);
  assert.deepEqual([freed.unread?.length,freed.unread?.includes("7000"),freed.unread?.includes("8000")],[200,false,true]);
  assert.deepEqual(full.s.audits.map(a=>[a.subject,JSON.parse(a.details).kept]),[["8000",false],["8000",true]]);
});

test("the transport reports an oversized Ticket list as its own kind of failure",async()=>{
  const json=(body:unknown)=>new Response(JSON.stringify(body),{status:200,headers:{"content-type":"application/json"}});
  let pages=0;
  const send=(async(input:string|URL|Request)=>{
    const url=new URL(String(input));
    if(url.pathname==="/account-info/v3/details") return json({portalId:700});
    if(url.pathname==="/crm/v3/objects/0-970/5001") return json({id:"5001",properties:{hs_lastmodifieddate:modified}});
    if(url.pathname.endsWith("/associations/companies") || url.pathname.endsWith("/associations/deals")) return json({results:[]});
    if(url.pathname.endsWith("/associations/tickets")) {
      const page=pages++;
      return json({results:Array.from({length:100},(_,i)=>({toObjectId:String(100000+page*100+i),associationTypes:[]})),paging:{next:{after:String(page+1)}}});
    }
    throw Error("Unexpected request "+url.pathname);
  }) as typeof fetch;
  const transport=createHubSpotTransport(ledgerMode,"token",send);
  await assert.rejects(()=>transport.readProject!("5001",AbortSignal.timeout(5000)),(error:{associationOverflow?:boolean})=>error.associationOverflow===true);
  assert.equal(pages,11);
});

test("close preview uses live ticket stages and tolerates missing statistics only for the preview",async()=>{
  let failure=false;
  const send:typeof fetch=async(input,init)=>{
    const {pathname}=new URL(String(input));
    if(pathname==="/account-info/v3/details")return Response.json({portalId:700});
    if(pathname.endsWith("/5001"))return Response.json({id:"5001",properties:{hs_lastmodifieddate:modified}});
    if(pathname.endsWith("/associations/tickets"))return Response.json({results:[{toObjectId:"901",associationTypes:[]}]});
    if(pathname.endsWith("/tickets/batch/read")){
      if(failure)return Response.json({}, {status:503});
      assert.ok(JSON.parse(String(init?.body)).properties.includes("hs_pipeline_stage"));
      return Response.json({results:[{id:"901",properties:{hs_pipeline:"31",hs_pipeline_stage:"4243065534"}}]});
    }
    return Response.json({results:[]});
  };
  const transport=createHubSpotTransport(ledgerMode,"token",send),signal=AbortSignal.timeout(3000);
  assert.deepEqual((await transport.readProject!("5001",signal,"close")).ticketStages,{"901":"4243065534"});
  failure=true;
  const partial=await transport.readProject!("5001",signal,"close");
  assert.deepEqual(partial.ticketIds,["901"]);assert.deepEqual(partial.ticketStages,{});
  await assert.rejects(transport.readProject!("5001",signal),{status:503});
});

test("an answer without a body is accepted only where none is expected",async()=>{
  // The label archive answers 204 (tests/hubspot-fake-crm.test.ts covers that call). Anywhere else an empty success is a
  // malformed answer and says so, instead of handing an undefined object to the caller.
  const send=(async(input:string|URL|Request)=>{
    const url=new URL(String(input));
    if(url.pathname==="/account-info/v3/details") return new Response(JSON.stringify({portalId:700}),{status:200});
    return new Response(null,{status:204});
  }) as typeof fetch;
  const transport=createHubSpotTransport(ledgerMode,"token",send);
  await assert.rejects(()=>transport.readProject!("5001",AbortSignal.timeout(5000)),(error:{emptyResponse?:boolean;message:string})=>error.emptyResponse===true && /without a body/.test(error.message));
});

// Round 3, Codex review 4 (handled in round 4): the account check made before any read is not a read of one Project.
test("an account check that answers 404 is never taken for a Project read in part",async()=>{
  // The transport says which call failed.
  const send=(async(input:string|URL|Request)=>{
    const url=new URL(String(input));
    if(url.pathname==="/account-info/v3/details") return new Response(JSON.stringify({message:"not found"}),{status:404,headers:{"content-type":"application/json"}});
    throw Error("Unexpected request "+url.pathname);
  }) as typeof fetch;
  const transport=createHubSpotTransport(ledgerMode,"token",send);
  await assert.rejects(()=>transport.readProject!("5001",AbortSignal.timeout(5000)),
    (error:{status?:number;accountUnavailable?:boolean;projectMissing?:boolean;associationMissing?:boolean})=>error.status===404 && error.accountUnavailable===true && !error.projectMissing && !error.associationMissing);
  // The poll: nothing is kept for another read and nothing is recorded about the Project; the run fails as it does for any
  // failure that is not about one Project, and is tried again by the next run.
  const f=fakeDb({cursor:JSON.stringify({watermark:0,phase:"idle"})});
  const failing={projectPage:async()=>({ids:["5001"],after:null}),
    readProject:async()=>Promise.reject(Object.assign(Error("HubSpot account unavailable"),{status:404,accountUnavailable:true}))};
  await assert.rejects(pollProjects({opts:{db:f.db,config:ledgerMode,transport:failing}} as never,"lease",()=>undefined),/account unavailable/);
  assert.deepEqual([JSON.parse(f.s.cursor).unread,f.s.audits.filter(a=>a.action==="hubspot.project_read_skipped"),f.s.links],[undefined,[],[]]);
  // A Project already kept for another read stays kept through such a run.
  const kept=fakeDb({cursor:JSON.stringify({watermark:0,phase:"idle",unread:["5001"]})});
  await assert.rejects(pollProjects({opts:{db:kept.db,config:ledgerMode,transport:failing}} as never,"lease",()=>undefined),/account unavailable/);
  assert.deepEqual(JSON.parse(kept.s.cursor).unread,["5001"]);
});
