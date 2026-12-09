// 2026-12-09 plan v3: a staged HubSpot Project is completed in AIGC (customer — existing or new — sales, planned due date) and
// sent to the PM pool; the link keeps the company it was confirmed for, every later check holds to it, a change of company is
// reviewed and resolved in AIGC, and the company → customer settings live in hubspot_company_clients.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type {PoolConnection} from "mysql2/promise";
import {hubspotSql as sql} from "../db/hubspot-sql.ts";
import {companyForClient,companyForLink,mergeStoredCompanyClients,outboundCompanyFor,type HubSpotConfig} from "../db/hubspot-integration.ts";
import {hubspotProjectSql as psql,ingestHubSpotProject,type HubSpotProject} from "../db/hubspot-project.ts";
import {completeProjectIntake} from "../db/hubspot-api-intake.ts";
import {resolveCompanyChange} from "../db/hubspot-api-review.ts";
import {changeCompanySetting,importEnvCompanies,listCompanySettings} from "../db/hubspot-companies.ts";
import {diffTicket,resolveTicket} from "../db/hubspot-api-diff.ts";
import {hubspotProjectPipelineId,hubspotProjectStageIds} from "../lib/hubspot-contract.ts";

const config:HubSpotConfig={portalId:"700",pipelineId:"31",timeZone:"Asia/Shanghai",companyClients:{"22":"client","23":"client"},ownerEmails:{"91":"sales"},
  intakeUnit:"project",projectPipelineId:hubspotProjectPipelineId,sharedCompanies:["341576835801"]};
const modified="2026-12-01T00:00:00.000Z",now=Date.parse("2026-12-02T00:00:00.000Z");
let clock=0;
const later=()=>new Date(Date.parse(modified)+(++clock)*60000).toISOString();
function project(overrides:Record<string,string|null>={},rest:Partial<HubSpotProject>={}):HubSpotProject {
  return {id:"5001",portalId:"700",archived:false,primaryCompanyId:"77",primaryCompanyName:"New Co Pte Ltd",ticketIds:[],...rest,properties:{
    hs_name:"New customer videos",hs_pipeline:hubspotProjectPipelineId,hs_pipeline_stage:hubspotProjectStageIds.Planning,
    hs_target_due_date:null,hs_description:"Two videos",language:null,business_line:"AIGC",hs_lastmodifieddate:modified,...overrides}};
}
type Row=Record<string,unknown>;
const actor={email:"pm@lifewood.com",role:"project" as const,guards:[{sql:"1=1",values:[]}]} as never;
/** In-memory stand-in: Project links, requests, customers, company settings. Unknown statements fail loudly. */
function fakeDb(opts:{clients?:Row[];mappings?:Row[];salesActive?:boolean;legacy?:boolean;mode?:string;tickets?:Row[]}={}) {
  const links:Row[]=[],requests:Row[]=[],revisions:Row[]=[],writes:string[]=[],notifications:unknown[][]=[],audits:unknown[][]=[];
  const clients=opts.clients ?? [{id:"client",owner_email:"sales"},{id:"other",owner_email:"sales2"}];
  const mappings:Row[]=opts.mappings ?? [];
  const c={
    async query() {return [[]]},
    async execute(statement:string,args:unknown[]=[]) {
      if(statement===sql.C01) return [[{id:"conn",mode:opts.mode ?? "controlled_bidirectional",portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000,project_cursor_json:"{}"}]];
      if(statement===sql.K01) return [[{now_ms:now}]];
      if(statement.startsWith("SELECT 1 AS ok")) return [[{ok:1}]];
      if(statement===psql.P01) return [links.filter(l=>l.connection_id===args[0] && l.external_project_id===args[1])];
      if(statement===psql.P06) return [links.filter(l=>l.id===args[0])];
      if(statement===psql.P31) return [opts.legacy ? [{id:"legacy"}] : []];
      if(statement===psql.P51) return [mappings];
      if(statement===psql.P52) return [mappings.filter(m=>m.company_id===args[0])];
      if(statement===psql.P58) return [mappings.filter(m=>m.client_id===args[0] && m.kind==="customer").sort((a,b)=>String(a.company_id).localeCompare(String(b.company_id)))];
      if(statement===sql.B01) return [requests.filter(r=>r.id===args[0])];
      if(statement===sql.B06) return [clients.filter(x=>x.id===args[0])];
      if(statement.startsWith("SELECT c.* FROM clients c") || statement.startsWith("SELECT c.id FROM clients c") || statement.startsWith("SELECT c.id,c.name FROM clients c")) return [clients.filter(x=>x.id===args[0])];
      if(statement.startsWith("SELECT email FROM accounts")) return [opts.salesActive===false ? [] : [{email:args[0]}]];
      if(statement.startsWith("SELECT account.email")) return [[{email:"pm-a"},{email:"pm-b"}]];
      if(statement.startsWith("SELECT 1 AS locked")) return [[]];
      if(statement.startsWith("SELECT * FROM project_request_documents")) return [[]];
      if(statement.startsWith("SELECT * FROM projects WHERE id=?")) return [[{id:args[0],client_id:"client",project_owner_email:"pm@lifewood.com",status:"进行中"}]];
      if(statement.startsWith("SELECT id,revision,video_id,status FROM language_projects")) return [[]];
      if(statement.startsWith("SELECT scope_id FROM business_deletion_locks")) return [[]];
      if(statement===psql.P63) return [links.filter(l=>l.origin==="hubspot" && l.confirmed_company_id==null && l.client_id!=null && (l.request_id!=null || l.project_id!=null))];
      if(statement===psql.P65) return [opts.tickets ?? []];
      if(statement==="SELECT id FROM clients WHERE id=? FOR UPDATE") return [clients.filter(x=>x.id===args[0])];
      if(statement.startsWith("SELECT")) throw Error("Unexpected read: "+statement);
      writes.push(statement);
      const link=(id:unknown,rev:unknown)=>links.find(x=>x.id===id && x.revision===rev);
      if(statement===psql.P02) links.push({id:args[0],connection_id:args[1],external_project_id:args[2],origin:"hubspot",client_id:args[3],request_id:args[4],project_id:null,
        sync_state:args[5],raw_snapshot_json:args[6],intake_flags_json:args[7],inbound_sync_hash:args[8],remote_modified_ms:args[9],base_request_revision:args[10],base_plan_version:args[11],
        conflict_snapshot_json:null,released_ticket_ids:"[]",client_source:null,confirmed_company_id:null,planned_due_date:null,revision:1});
      else if(statement===psql.P03) {
        const l=link(args[10],args[11]);
        if(!l) return [{affectedRows:0}];
        Object.assign(l,{client_id:args[0],request_id:args[1],sync_state:args[2],raw_snapshot_json:args[3],conflict_snapshot_json:args[4],intake_flags_json:args[5],inbound_sync_hash:args[6],remote_modified_ms:args[7],base_request_revision:args[8],base_plan_version:args[9],revision:Number(l.revision)+1});
      } else if(statement===psql.P50) {
        const l=link(args[11],args[12]);
        if(!l || l.sync_state!=="staging" || l.request_id!=null) return [{affectedRows:0}];
        Object.assign(l,{client_id:args[0],request_id:args[1],raw_snapshot_json:args[2],intake_flags_json:args[3],inbound_sync_hash:args[4],remote_modified_ms:args[5],
          client_source:args[6],confirmed_company_id:args[7],planned_due_date:args[8],base_request_revision:args[9],base_plan_version:args[10],sync_state:"synced",conflict_snapshot_json:null,revision:Number(l.revision)+1});
      } else if(statement===psql.P56) {
        const l=links.find(x=>x.id===args[1] && x.confirmed_company_id==null);
        if(!l) return [{affectedRows:0}];
        Object.assign(l,{client_source:l.client_source ?? "mapping",confirmed_company_id:args[0]});
      } else if(statement===psql.P64) {
        const l=links.find(x=>x.id===args[1] && x.confirmed_company_id==null);
        if(!l) return [{affectedRows:0}];
        Object.assign(l,{confirmed_company_id:args[0],client_source:l.client_source ?? "mapping"});
      } else if(statement===psql.P60) {
        const l=link(args[4],args[5]);
        if(!l || l.sync_state!=="pending_review") return [{affectedRows:0}];
        Object.assign(l,{confirmed_company_id:args[0],client_source:"mapping",intake_flags_json:args[1],sync_state:args[2],conflict_snapshot_json:args[3],revision:Number(l.revision)+1});
      } else if(statement===psql.P61) {
        const l=link(args[7],args[8]);
        if(!l || l.sync_state!=="pending_review" || l.project_id!=null) return [{affectedRows:0}];
        Object.assign(l,{client_id:args[0],confirmed_company_id:args[1],client_source:args[2],intake_flags_json:args[3],sync_state:args[4],conflict_snapshot_json:args[5],base_request_revision:args[6],revision:Number(l.revision)+1});
      } else if(statement===psql.P62) {
        const r=requests.find(x=>x.id===args[3] && x.revision===args[4] && x.status==="submitted" && !x.project_id);
        if(!r) return [{affectedRows:0}];
        Object.assign(r,{client_id:args[0],sales_email:args[1],revision:Number(r.revision)+1});
      } else if(statement===psql.P53) mappings.push({company_id:args[0],connection_id:args[1],kind:args[2],client_id:args[3],outbound_primary:args[4],company_name:args[5],source:args[6],created_by:args[7],created_at:args[8],revision:1});
      else if(statement===psql.P54) {for(const m of mappings) if(m.client_id===args[1] && (m.outbound_primary===1 || m.company_id===args[2])) {m.outbound_primary=m.company_id===args[0]?1:0;m.revision=Number(m.revision)+1;}}
      else if(statement===psql.P57) {
        const m=mappings.find(x=>x.company_id===args[6] && x.revision===args[7]);
        if(!m) return [{affectedRows:0}];
        Object.assign(m,{kind:args[0],client_id:args[1],outbound_primary:args[2],company_name:args[5] ?? m.company_name,revision:Number(m.revision)+1});
      } else if(statement===psql.P59) {
        const i=mappings.findIndex(x=>x.company_id===args[0] && x.revision===args[1]);
        if(i<0) return [{affectedRows:0}];
        mappings.splice(i,1);
      } else if(statement===sql.B02) requests.push({id:args[0],client_id:args[1],sales_email:args[2],title:args[3],language_codes:args[6],requirements:args[8],due_date:args[9],pm_email:args[10],
        status:"submitted",project_id:null,revision:1,plan_version:0,recycle_revision:0,planning_json:"{}"});
      else if(statement===sql.B03) {
        const r=requests.find(x=>x.id===args[10] && x.revision===args[11]);
        if(!r) return [{affectedRows:0}];
        Object.assign(r,{title:args[0],language_codes:args[3],requirements:args[5],due_date:args[6],planning_json:args[7],revision:Number(r.revision)+1,plan_version:Number(r.plan_version)+Number(args[8])});
      } else if(statement===psql.B10) revisions.push({requestId:args[1],revision:args[2],notes:args[10]});
      else if(statement.includes("INTO notifications")) notifications.push(args);
      else if(statement.includes("INTO audit_logs")) audits.push(args);
      else throw Error("Unexpected write: "+statement);
      return [{affectedRows:1}];
    },
  } as unknown as PoolConnection;
  const db={transaction:<T>(fn:(conn:PoolConnection)=>Promise<T>)=>fn(c)};
  return {db,c,links,requests,revisions,writes,notifications,audits,mappings,clients};
}
async function staged(f:ReturnType<typeof fakeDb>,p:HubSpotProject,cfg:HubSpotConfig=config) {
  assert.equal(await ingestHubSpotProject(f.db,cfg,"lease",p),"staged");
  return f.links.find(l=>l.external_project_id===p.id)!;
}
function deps(f:ReturnType<typeof fakeDb>,live:HubSpotProject,extra:Partial<Parameters<typeof completeProjectIntake>[3]>={}) {
  return {db:f.db,config,readProject:async()=>live,canManageCustomers:false,...extra};
}
const rejectsWith=(status:number)=>(e:{status?:number})=>e.status===status;

test("main path: a Project missing customer and due date is completed once, reaches the PM pool and stays synced",async()=>{
  const f=fakeDb(),p=project();
  const link=await staged(f,p);
  assert.deepEqual(JSON.parse(String(link.intake_flags_json)).filter((x:string)=>x.startsWith("missing_")).sort(),["missing_company","missing_due_date","missing_language"]);
  const result=await completeProjectIntake(actor,String(link.id),{revision:link.revision,client:{mode:"existing",clientId:"client"},plannedDueDate:"2026-12-28"},deps(f,p));
  assert.equal(f.requests.length,1);
  assert.deepEqual({client:f.requests[0].client_id,sales:f.requests[0].sales_email,due:f.requests[0].due_date,pm:f.requests[0].pm_email},{client:"client",sales:"sales",due:"2026-12-28",pm:null});
  assert.equal(f.notifications.length,2,"every PM of the pool is notified");
  assert.deepEqual({state:link.sync_state,source:link.client_source,company:link.confirmed_company_id,planned:link.planned_due_date,request:link.request_id},
    {state:"synced",source:"project",company:"77",planned:"2026-12-28",request:result.requestId});
  for(let i=0;i<2;i++) assert.notEqual(await ingestHubSpotProject(f.db,config,"lease",p),"conflict");
  assert.equal(link.sync_state,"synced");assert.equal(f.requests.length,1);
});

test("a Project taken in through the mapping records its company too",async()=>{
  const f=fakeDb();
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z"},{primaryCompanyId:"22"})),"applied");
  assert.deepEqual({source:f.links[0].client_source,company:f.links[0].confirmed_company_id},{source:"mapping",company:"22"});
});

test("decision 4: any change of the Primary company after confirmation is reviewed, even to another company of the same customer",async()=>{
  for(const [to,label] of [["23","same customer"],["78","unmapped"],["341576835801","shared"]] as const) {
    const f=fakeDb();
    await ingestHubSpotProject(f.db,config,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z"},{primaryCompanyId:"22"}));
    assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z",hs_lastmodifieddate:later()},{primaryCompanyId:to})),"conflict",label);
    assert.ok(JSON.parse(String(f.links[0].intake_flags_json)).includes("ownership_changed"),label);
    // Restored in HubSpot: the review clears by itself.
    assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z",hs_lastmodifieddate:later()},{primaryCompanyId:"22"})),"applied",label);
    assert.equal(f.links[0].sync_state,"synced",label);
  }
});

test("companyForLink: a recorded company is held strictly; links without one keep the mapping rule",()=>{
  const link={client_id:"a",confirmed_company_id:"341576835801",client_source:"project"};
  assert.equal(companyForLink(config,link,"341576835801","a"),true);
  assert.equal(companyForLink(config,link,"341576835801","b"),false,"another customer of the shared company");
  assert.equal(companyForLink(config,{...link,client_id:"b"},"341576835801","a"),false,"another project's confirmation");
  assert.equal(companyForLink(config,{client_id:"client",confirmed_company_id:"22"},"23","client"),false,"same customer, other company: reviewed");
  assert.equal(companyForLink(config,undefined,"22","client"),true,"no link: mapping rule");
  assert.equal(companyForLink(config,{client_id:"client",confirmed_company_id:null},"23","client"),true,"pre-0018 link: mapping rule");
});

test("two customers sharing the Individual company are confirmed per project and never cross",async()=>{
  const shared="341576835801";
  const f=fakeDb();
  for(const [id,client] of [["6001","client"],["6002","other"]] as const) {
    const p=project({hs_target_due_date:"2026-12-20T00:00:00Z"},{id,primaryCompanyId:shared});
    const link=await staged(f,p);
    await completeProjectIntake(actor,String(link.id),{revision:link.revision,client:{mode:"existing",clientId:client}},deps(f,p));
  }
  assert.deepEqual(f.requests.map(r=>r.client_id).sort(),["client","other"]);
  const [a,b]=["6001","6002"].map(id=>f.links.find(l=>l.external_project_id===id)!);
  assert.equal(companyForLink(config,a,shared,"client"),true);assert.equal(companyForLink(config,a,shared,"other"),false);
  assert.equal(companyForLink(config,b,shared,"other"),true);assert.equal(companyForLink(config,b,shared,"client"),false);
  const third=project({hs_target_due_date:"2026-12-20T00:00:00Z"},{id:"6003",primaryCompanyId:shared});
  const link=await staged(f,third);
  await assert.rejects(()=>completeProjectIntake(actor,String(link.id),{revision:link.revision,client:{mode:"existing",clientId:"client"},scope:"remember"},deps(f,third,{canManageCustomers:true})),rejectsWith(409));
  assert.equal(f.mappings.length,0,"a shared company is never remembered");
});

test("an existing customer with only the due date missing keeps its customer and sales; only the date is entered",async()=>{
  const f=fakeDb(),p=project({},{primaryCompanyId:"22"});
  const link=await staged(f,p);
  await assert.rejects(()=>completeProjectIntake(actor,String(link.id),{revision:link.revision,client:{mode:"existing",clientId:"other"},plannedDueDate:"2026-12-28"},deps(f,p)),rejectsWith(409));
  await completeProjectIntake(actor,String(link.id),{revision:link.revision,client:{mode:"keep"},plannedDueDate:"2026-12-28"},deps(f,p));
  assert.deepEqual({client:f.requests[0].client_id,sales:f.requests[0].sales_email,source:link.client_source,company:link.confirmed_company_id},{client:"client",sales:"sales",source:"mapping",company:"22"});
});

test("a company stored in the settings is read in the transaction, not from a stale in-memory merge",async()=>{
  const f=fakeDb({mappings:[{company_id:"77",connection_id:"conn",kind:"customer",client_id:"other",outbound_primary:1,revision:1}]}),p=project({hs_target_due_date:"2026-12-20T00:00:00Z"});
  const link=await staged(f,p);
  await assert.rejects(()=>completeProjectIntake(actor,String(link.id),{revision:link.revision,client:{mode:"existing",clientId:"client"}},deps(f,p)),rejectsWith(409));
  await completeProjectIntake(actor,String(link.id),{revision:link.revision,client:{mode:"keep"}},deps(f,p));
  assert.equal(f.requests[0].client_id,"other");
});

test("due date rules: HubSpot's date wins; a planned date is required otherwise, from today up to two years ahead",async()=>{
  {
    const f=fakeDb(),p=project({hs_target_due_date:"2026-12-20T00:00:00Z"});
    const link=await staged(f,p);
    await completeProjectIntake(actor,String(link.id),{revision:link.revision,client:{mode:"existing",clientId:"client"},plannedDueDate:"2026-12-28"},deps(f,p));
    assert.equal(f.requests[0].due_date,"2026-12-20");assert.equal(link.planned_due_date,null);
  }
  for(const plannedDueDate of [undefined,"2026-12-01","2026-02-30","tomorrow","2029-01-01"]) {
    const f=fakeDb(),p=project();
    const link=await staged(f,p);
    await assert.rejects(()=>completeProjectIntake(actor,String(link.id),{revision:link.revision,client:{mode:"existing",clientId:"client"},plannedDueDate},deps(f,p)),String(plannedDueDate));
    assert.equal(f.requests.length,0);
  }
});

test("a HubSpot due date added before acceptance revises the request; the planned date stays recorded",async()=>{
  const f=fakeDb(),p=project();
  const link=await staged(f,p);
  await completeProjectIntake(actor,String(link.id),{revision:link.revision,client:{mode:"existing",clientId:"client"},plannedDueDate:"2026-12-28"},deps(f,p));
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z",hs_lastmodifieddate:later()})),"applied");
  assert.equal(f.requests[0].due_date,"2026-12-20");assert.equal(link.planned_due_date,"2026-12-28");assert.equal(link.sync_state,"synced");
});

test("remembering a company needs customer management, keeps the customer's existing default and makes the next Project automatic",async()=>{
  const f=fakeDb(),p=project({hs_target_due_date:"2026-12-20T00:00:00Z"});
  const link=await staged(f,p);
  const input={revision:link.revision,client:{mode:"existing",clientId:"client"},scope:"remember"};
  await assert.rejects(()=>completeProjectIntake(actor,String(link.id),input,deps(f,p)),rejectsWith(403));
  await completeProjectIntake(actor,String(link.id),input,deps(f,p,{canManageCustomers:true}));
  assert.deepEqual(f.mappings.map(m=>[m.company_id,m.client_id,m.source]).sort(),[["22","client","env_import"],["23","client","env_import"],["77","client","intake"]]);
  assert.equal(f.mappings.find(m=>m.company_id==="77")!.outbound_primary,0);
  assert.equal(f.mappings.find(m=>m.company_id==="77")!.company_name,"New Co Pte Ltd");
  const next=mergeStoredCompanyClients(config,f.mappings);
  assert.equal(await ingestHubSpotProject(f.db,next,"lease",project({hs_target_due_date:"2026-12-21T00:00:00Z"},{id:"5002"})),"applied");
  assert.equal(f.requests.length,2);
});

test("a new customer is created inside the same submission, by a customer manager only",async()=>{
  const f=fakeDb(),p=project({hs_target_due_date:"2026-12-20T00:00:00Z"});
  const link=await staged(f,p);
  const created:unknown[]=[];
  const createCustomer=async(_c:unknown,email:string,input:{name:string})=>{created.push([email,input.name]);f.clients.push({id:"new-client",owner_email:"sales"});return {clientId:"new-client"};};
  const input={revision:link.revision,client:{mode:"new",name:"New Co",legalName:"New Co Pte Ltd",salesEmail:"sales",region:"SG",industry:"Other"}};
  await assert.rejects(()=>completeProjectIntake(actor,String(link.id),input,deps(f,p,{createCustomer:createCustomer as never})),rejectsWith(403));
  await completeProjectIntake(actor,String(link.id),input,deps(f,p,{canManageCustomers:true,createCustomer:createCustomer as never}));
  assert.deepEqual(created,[["pm@lifewood.com","New Co"]]);
  assert.deepEqual({client:f.requests[0].client_id,link:link.client_id,company:link.confirmed_company_id},{client:"new-client",link:"new-client",company:"77"});
});

test("the request is refused, with nothing written, when HubSpot changed or other conditions fail",async()=>{
  const base={client:{mode:"existing",clientId:"client"},plannedDueDate:"2026-12-28"};
  const cases:[string,(f:ReturnType<typeof fakeDb>)=>Promise<unknown>][]=[
    ["company changed since staging",async f=>{const link=await staged(f,project());return completeProjectIntake(actor,String(link.id),{...base,revision:link.revision},deps(f,project({},{primaryCompanyId:"78"})))}],
    ["stage changed to On Hold",async f=>{const link=await staged(f,project());return completeProjectIntake(actor,String(link.id),{...base,revision:link.revision},deps(f,project({hs_pipeline_stage:hubspotProjectStageIds["On Hold"]})))}],
    ["staged while On Hold",async f=>{const p=project({hs_pipeline_stage:hubspotProjectStageIds["On Hold"]});const link=await staged(f,p);return completeProjectIntake(actor,String(link.id),{...base,revision:link.revision},deps(f,p))}],
    ["stale revision",async f=>{const link=await staged(f,project());return completeProjectIntake(actor,String(link.id),{...base,revision:Number(link.revision)+1},deps(f,project()))}],
    ["inactive sales owner",async f=>{const link=await staged(f,project());return completeProjectIntake(actor,String(link.id),{...base,revision:link.revision},deps(f,project()))}],
    ["unknown customer",async f=>{const link=await staged(f,project());return completeProjectIntake(actor,String(link.id),{...base,client:{mode:"existing",clientId:"nobody"},revision:link.revision},deps(f,project()))}],
    ["keep without a mapping",async f=>{const link=await staged(f,project());return completeProjectIntake(actor,String(link.id),{...base,client:{mode:"keep"},revision:link.revision},deps(f,project()))}],
    ["legacy Ticket intake",async f=>{const link=await staged(f,project());return completeProjectIntake(actor,String(link.id),{...base,revision:link.revision},deps(f,project({},{ticketIds:["9001"]})))}],
    ["sales account",async f=>{const link=await staged(f,project());return completeProjectIntake({...(actor as object),role:"client"} as never,String(link.id),{...base,revision:link.revision},deps(f,project()))}],
    ["unknown field",async f=>{const link=await staged(f,project());return completeProjectIntake(actor,String(link.id),{...base,client:{mode:"existing",clientId:"client",extra:1},revision:link.revision},deps(f,project()))}],
  ];
  for(const [name,run] of cases) {
    const f=fakeDb({salesActive:name!=="inactive sales owner",legacy:name==="legacy Ticket intake"});
    await assert.rejects(run(f),(e:Error)=>!(e instanceof assert.AssertionError) && [403,404,409,422].includes((e as {status?:number}).status ?? 0),name);
    assert.equal(f.requests.length,0,name);assert.equal(f.notifications.length,0,name);
  }
  const f=fakeDb({salesActive:false});const link=await staged(f,project());
  await assert.rejects(()=>completeProjectIntake(actor,String(link.id),{...base,revision:link.revision},deps(f,project())),(e:{code?:string;message?:string})=>e.code==="HUBSPOT_INTAKE_BLOCKED" && /missing_owner/.test(String(e.message)));
});

test("a second confirmation of the same link is refused",async()=>{
  const f=fakeDb(),p=project();
  const link=await staged(f,p);
  const input={revision:link.revision,client:{mode:"existing",clientId:"client"},plannedDueDate:"2026-12-28"};
  await completeProjectIntake(actor,String(link.id),input,deps(f,p));
  await assert.rejects(()=>completeProjectIntake(actor,String(link.id),input,deps(f,p)),rejectsWith(409));
  assert.equal(f.requests.length,1);
});

/* ---------- review actions (plan v3 §2.3) ---------- */
async function reviewed(to:string,{accepted=false}={}) {
  const f=fakeDb();
  await ingestHubSpotProject(f.db,config,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z"},{primaryCompanyId:"22"}));
  if(accepted) f.links[0].project_id="p1";
  await ingestHubSpotProject(f.db,config,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z",hs_lastmodifieddate:later()},{primaryCompanyId:to}));
  assert.equal(f.links[0].sync_state,"pending_review");
  return f;
}
const reviewDeps=(f:ReturnType<typeof fakeDb>,extra:Partial<Parameters<typeof resolveCompanyChange>[3]>={})=>({db:f.db,config,canManageCustomers:false,...extra});

test("review: another company of the same customer can be accepted, and becomes the confirmed company",async()=>{
  const f=await reviewed("23"),l=f.links[0];
  await assert.rejects(()=>resolveCompanyChange(actor,String(l.id),{revision:l.revision,action:"reassign_request"},reviewDeps(f)));
  const result=await resolveCompanyChange(actor,String(l.id),{revision:l.revision,action:"accept_new_company"},reviewDeps(f));
  assert.deepEqual({state:l.sync_state,company:l.confirmed_company_id,syncState:(result as {syncState?:string}).syncState},{state:"synced",company:"23",syncState:"synced"});
  assert.notEqual(await ingestHubSpotProject(f.db,config,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z",hs_lastmodifieddate:later()},{primaryCompanyId:"23"})),"conflict");
  assert.equal(l.sync_state,"synced");
});

test("review: another customer's company is never accepted; HubSpot can be put back from AIGC",async()=>{
  const f=await reviewed("78"),l=f.links[0];
  await assert.rejects(()=>resolveCompanyChange(actor,String(l.id),{revision:l.revision,action:"accept_new_company"},reviewDeps(f)),rejectsWith(409));
  const calls:unknown[]=[];let woke=0;
  const result=await resolveCompanyChange(actor,String(l.id),{revision:l.revision,action:"restore_hubspot"},reviewDeps(f,{setPrimaryCompany:async(p,c)=>{calls.push([p,c])},wake:async()=>{woke++}}));
  assert.deepEqual({calls,woke,restored:(result as {restoredCompanyId?:string}).restoredCompanyId},{calls:[["5001","22"]],woke:1,restored:"22"});
  assert.equal(l.sync_state,"pending_review","the link changes when the next poll reads the restored company");
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z",hs_lastmodifieddate:later()},{primaryCompanyId:"22"})),"applied");
  assert.equal(l.sync_state,"synced");
});

test("review: a request not accepted yet moves to its new company's customer; an accepted project does not",async()=>{
  const moved=fakeDb();
  const cfg={...config,companyClients:{...config.companyClients,"88":"other"}};
  await ingestHubSpotProject(moved.db,cfg,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z"},{primaryCompanyId:"22"}));
  await ingestHubSpotProject(moved.db,cfg,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z",hs_lastmodifieddate:later()},{primaryCompanyId:"88"}));
  const l=moved.links[0];
  await resolveCompanyChange(actor,String(l.id),{revision:l.revision,action:"reassign_request",client:{mode:"keep"}},{db:moved.db,config:cfg,canManageCustomers:false});
  assert.deepEqual({request:moved.requests[0].client_id,sales:moved.requests[0].sales_email,link:l.client_id,company:l.confirmed_company_id,state:l.sync_state},
    {request:"other",sales:"sales2",link:"other",company:"88",state:"synced"});
  assert.equal(moved.revisions.at(-1)!.notes,"hubspot_company_reassigned");
  assert.notEqual(await ingestHubSpotProject(moved.db,cfg,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z",hs_lastmodifieddate:later()},{primaryCompanyId:"88"})),"conflict");
  const accepted=await reviewed("78",{accepted:true});
  await assert.rejects(()=>resolveCompanyChange(actor,String(accepted.links[0].id),{revision:accepted.links[0].revision,action:"reassign_request",client:{mode:"existing",clientId:"other"}},reviewDeps(accepted)),
    (e:{code?:string})=>e.code==="HUBSPOT_PROJECT_ACCEPTED" || e.code==="HUBSPOT_NOT_FOUND");
});

/* ---------- settings (plan v3 §2.4) ---------- */
test("settings: add, default, move and delete keep one outbound default per customer; Deseret is fixed",async()=>{
  const f=fakeDb();
  const d={db:f.db,config:{...config,companyClients:{},envCompanyIds:[],deseretCompanyId:"338487480054",deseretClientId:"deseret"}};
  await changeCompanySetting(actor,{op:"add",companyId:"501",kind:"customer",clientId:"client"},d);
  await changeCompanySetting(actor,{op:"add",companyId:"502",kind:"customer",clientId:"client"},d);
  const primary=()=>f.mappings.filter(m=>m.client_id==="client" && m.outbound_primary===1).map(m=>m.company_id);
  assert.deepEqual(primary(),["501"],"the first company stays the default");
  await changeCompanySetting(actor,{op:"default",companyId:"502",revision:f.mappings.find(m=>m.company_id==="502")!.revision},d);
  assert.deepEqual(primary(),["502"]);
  await changeCompanySetting(actor,{op:"update",companyId:"502",kind:"customer",clientId:"other",revision:f.mappings.find(m=>m.company_id==="502")!.revision},d);
  assert.deepEqual(primary(),["501"],"the remaining single company becomes the default again");
  assert.equal(f.mappings.find(m=>m.company_id==="502")!.outbound_primary,1,"first company of its new customer");
  await changeCompanySetting(actor,{op:"add",companyId:"341576835801",kind:"shared"},d);
  assert.equal(f.mappings.find(m=>m.company_id==="341576835801")!.client_id,null);
  await changeCompanySetting(actor,{op:"delete",companyId:"501",revision:f.mappings.find(m=>m.company_id==="501")!.revision},d);
  assert.equal(f.mappings.some(m=>m.company_id==="501"),false);
  await assert.rejects(()=>changeCompanySetting(actor,{op:"add",companyId:"338487480054",kind:"customer",clientId:"client"},d),(e:{code?:string})=>e.code==="HUBSPOT_COMPANY_LOCKED");
  await assert.rejects(()=>changeCompanySetting(actor,{op:"add",companyId:"501",kind:"customer",clientId:"nobody"},d),rejectsWith(404));
  await assert.rejects(()=>changeCompanySetting({...(actor as object),role:"client"} as never,{op:"add",companyId:"503",kind:"shared"},d),rejectsWith(403));
  assert.ok(f.audits.length>=6,"every change is audited");
  const list=await listCompanySettings(actor,d);
  assert.deepEqual(list.companies.find(x=>x.kind==="deseret"),{companyId:"338487480054",companyName:"Deseret Book",kind:"deseret",clientId:"deseret",outboundPrimary:true,source:"deseret",revision:null,editable:false});
});

test("environment mappings are imported once at start; single companies become their customer's default",async()=>{
  const f=fakeDb();
  const cfg={...config,companyClients:{"22":"client","23":"client","40":"other"},envCompanyIds:["22","23","40"]};
  assert.equal(await importEnvCompanies(f.db,cfg),4);
  assert.deepEqual(f.mappings.map(m=>[m.company_id,m.kind,m.client_id,m.outbound_primary]).sort(),
    [["22","customer","client",0],["23","customer","client",0],["341576835801","shared",null,0],["40","customer","other",1]]);
  assert.equal(await importEnvCompanies(f.db,cfg),0,"idempotent");
});

test("the settings table is the source; the environment fills unlisted companies; Deseret cannot be overridden; outbound selection",()=>{
  const cfg={...config,deseretCompanyId:"338487480054",deseretClientId:"deseret"};
  const merged=mergeStoredCompanyClients(cfg,[{company_id:"22",kind:"customer",client_id:"other",outbound_primary:0},{company_id:"77",kind:"customer",client_id:"client",outbound_primary:1},
    {company_id:"88",kind:"customer",client_id:"other",outbound_primary:0},{company_id:"55",kind:"shared",client_id:null,outbound_primary:0},{company_id:"338487480054",kind:"customer",client_id:"x",outbound_primary:0}]);
  assert.equal(merged.companyClients["22"],"other","the stored row wins");
  assert.equal(merged.companyClients["23"],"client","environment fills an unlisted company");
  assert.equal(merged.companyClients["338487480054"],undefined,"a manual Deseret Project is not taken in through the mapping");
  assert.equal(companyForClient(merged,"338487480054","deseret"),true,"the Deseret pair still holds for S5 (creation, Tickets, completion)");
  assert.equal(companyForClient(merged,"338487480054","client"),false);
  assert.equal(outboundCompanyFor(merged,"deseret"),null,"never an outbound candidate for ordinary requests");
  assert.ok(merged.sharedCompanies!.includes("55") && merged.sharedCompanies!.includes("341576835801"));
  assert.equal(merged.companyClients["55"],undefined);
  assert.equal(outboundCompanyFor(merged,"client"),"77","explicit default among 23 and 77");
  assert.equal(outboundCompanyFor(merged,"other"),null,"22 and 88 without a default: ambiguous");
  assert.equal(outboundCompanyFor(config,"other"),null);
});

/* ---------- Ticket diff resolution on a confirmed-only Project (review blocker) ---------- */
test("a Ticket review on a Project confirmed only in AIGC can be resolved; another company still cannot",async()=>{
  for(const [confirmed,ok] of [["19",true],["20",false]] as const) {
    const at=Date.now(),pm={email:"pm@example.test",role:"project" as const,guards:[]};
    const latest={id:"77",portalId:"10",archived:false,primaryCompanyId:"19",projectIds:["5000"],properties:{subject:"Remote title",content:"Updated",
      service_type:"video_generation",hs_pipeline:"22",hs_pipeline_stage:"4243065534",hs_lastmodifieddate:String(at),aigc_language:"Japanese",target_completion_date:"2026-12-05",hubspot_owner_id:"55"}};
    const base={...latest,properties:{...latest.properties,content:"Original"}};
    const request={id:"r",pm_email:null,sales_email:"sales@example.test",client_id:"c",project_id:"project",revision:4,plan_version:2,
      status:"accepted",planning_json:"{}",recycle_revision:0,title:"Local",requirements:"Local body",due_date:"2026-12-04",language_codes:'["ja-JP"]',videos_json:"[]"};
    const link={id:"link",connection_id:"connection",client_id:"c",project_id:"project",language_project_id:null,request_id:"r",external_object_id:"77",
      sync_state:"pending_review",head_sequence_no:null,hs_merged_object_ids:"[]",remote_modified_ms:at,raw_snapshot_json:JSON.stringify(latest),
      conflict_snapshot_json:JSON.stringify({base,remote:latest}),revision:6,intake_flags_json:"[]"};
    const projectLink={id:"pl",project_id:"project",external_project_id:"5000",client_id:"c",confirmed_company_id:confirmed,client_source:"project"};
    const c={async execute(q:string){
      if(q===sql.C01) return [[{id:"connection",portal_id:"10",pipeline_id:"22",mode:"controlled_bidirectional"}]];
      if(q===sql.K01) return [[{now_ms:at}]];
      if(q===sql.L02 || q===sql.L10) return [[link]];
      if(q===sql.J10) return [[]];
      if(q===sql.B01) return [[request]];
      if(q===sql.B06) return [[{id:"c",owner_email:request.sales_email}]];
      if(q===sql.B07) return [[{id:"project",project_owner_email:pm.email,client_id:"c"}]];
      if(q.includes("FROM hubspot_project_links WHERE project_id=?")) return [[projectLink]];
      if(q===sql.R02) return [[]];
      if(q.startsWith("SELECT")) return [[]];
      return [{affectedRows:1}];
    }} as unknown as PoolConnection;
    const service={db:{transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(c)},
      config:{portalId:"10",pipelineId:"22",timeZone:"UTC",companyClients:{},ownerEmails:{"55":request.sales_email}},async read(){return latest as never;}};
    if(!ok) {await assert.rejects(diffTicket(pm,"link",service as never));continue;}
    const view=await diffTicket(pm,"link",service as never);
    assert.deepEqual(view.actions,["keep_local","accept_remote"]);
    await resolveTicket(pm,"link",{...view,decision:"keep_local",receiptId:randomUUID()},service as never);
  }
});

/* ---------- v3 re-review fixes ---------- */
test("re-review blocker: links taken in before 0018 record their company at start, so a later settings change reviews them instead of stopping them",async()=>{
  const f=fakeDb();
  await ingestHubSpotProject(f.db,config,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z"},{primaryCompanyId:"22"}));
  // As before 0018: no recorded company.
  Object.assign(f.links[0],{confirmed_company_id:null,client_source:null});
  await importEnvCompanies(f.db,{...config,envCompanyIds:["22","23"]});
  assert.deepEqual({company:f.links[0].confirmed_company_id,source:f.links[0].client_source},{company:"22",source:"mapping"});
  // A manager moves company 22 to another customer: the accepted link keeps its customer, a different company is reviewed.
  const moved=mergeStoredCompanyClients(config,[{company_id:"22",kind:"customer",client_id:"other",outbound_primary:1}]);
  assert.equal(companyForLink(moved,f.links[0],"22","client"),true);
  assert.notEqual(await ingestHubSpotProject(f.db,moved,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z"},{primaryCompanyId:"22"})),"conflict");
});

test("re-review 2: a company change is not accepted while the project's Tickets still carry the old company",async()=>{
  const f=fakeDb({tickets:[{external_object_id:"9101",raw_snapshot_json:JSON.stringify({primaryCompanyId:"22"})},{external_object_id:"9102",raw_snapshot_json:JSON.stringify({primaryCompanyId:"23"})}]});
  await ingestHubSpotProject(f.db,config,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z"},{primaryCompanyId:"22"}));
  f.links[0].project_id="p1";
  await ingestHubSpotProject(f.db,config,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z",hs_lastmodifieddate:later()},{primaryCompanyId:"23"}));
  const l=f.links[0];
  await assert.rejects(()=>resolveCompanyChange(actor,String(l.id),{revision:l.revision,action:"accept_new_company"},reviewDeps(f)),
    (e:{code?:string;message?:string})=>e.code==="HUBSPOT_TICKETS_ON_OLD_COMPANY" && /9101/.test(String(e.message)) && !/9102/.test(String(e.message)));
  assert.equal(l.sync_state,"pending_review");
});

test("re-review 3: restoring the company in HubSpot needs controlled writes",async()=>{
  for(const mode of ["readonly_poll","off"]) {
    const f=fakeDb();
    await ingestHubSpotProject(f.db,config,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z"},{primaryCompanyId:"22"}));
    await ingestHubSpotProject(f.db,config,"lease",project({hs_target_due_date:"2026-12-20T00:00:00Z",hs_lastmodifieddate:later()},{primaryCompanyId:"78"}));
    const l=f.links[0],calls:unknown[]=[];
    const off=fakeDb({mode});off.links.push(l);off.requests.push(...f.requests);
    await assert.rejects(()=>resolveCompanyChange(actor,String(l.id),{revision:l.revision,action:"restore_hubspot"},reviewDeps(off,{setPrimaryCompany:async(...a)=>{calls.push(a)}})),
      (e:{code?:string;status?:number})=>e.code==="HUBSPOT_WRITES_OFF" || e.status===503,mode);
    assert.equal(calls.length,0,mode);
  }
});

/* ---------- 2026-12-09: manual Deseret Projects wait for a PM's confirmation ---------- */
test("a Project made by hand under the Deseret company is never taken in automatically and can only be confirmed as Deseret Book",async()=>{
  const deseret={...config,deseretCompanyId:"338487480054",deseretClientId:"deseret"};
  const cfg=mergeStoredCompanyClients(deseret,[]);
  for(const due of ["2026-12-20T00:00:00Z",null]) {
    const f=fakeDb({clients:[{id:"client",owner_email:"sales"},{id:"deseret",owner_email:"sales3"}]});
    const p=project({hs_target_due_date:due},{primaryCompanyId:"338487480054",primaryCompanyName:"Deseret Book"});
    assert.equal(await ingestHubSpotProject(f.db,cfg,"lease",p),"staged",String(due));
    const link=f.links[0],flags=JSON.parse(String(link.intake_flags_json));
    assert.ok(flags.includes("deseret_confirm_required") && !flags.includes("missing_company"),String(due));
    const d={db:f.db,config:cfg,readProject:async()=>p,canManageCustomers:true};
    const planned=due ? {} : {plannedDueDate:"2026-12-28"};
    await assert.rejects(()=>completeProjectIntake(actor,String(link.id),{revision:link.revision,client:{mode:"existing",clientId:"client"},...planned},d),rejectsWith(409));
    await assert.rejects(()=>completeProjectIntake(actor,String(link.id),{revision:link.revision,client:{mode:"keep"},scope:"remember",...planned},d),rejectsWith(409));
    await completeProjectIntake(actor,String(link.id),{revision:link.revision,client:{mode:"keep"},...planned},d);
    assert.deepEqual({client:f.requests[0].client_id,source:link.client_source,company:link.confirmed_company_id,state:link.sync_state},
      {client:"deseret",source:"mapping",company:"338487480054",state:"synced"});
    assert.notEqual(await ingestHubSpotProject(f.db,cfg,"lease",p),"conflict","the confirmation holds on the next poll");
    assert.equal(f.mappings.length,0,"the Deseret company is never stored");
  }
});
