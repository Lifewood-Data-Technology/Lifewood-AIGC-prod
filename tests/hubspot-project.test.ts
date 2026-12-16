// D-SYNC-1 slice S1 (spec §9.3, §9.10): HubSpot Projects are the intake unit.
import test from "node:test";
import assert from "node:assert/strict";
import type {PoolConnection} from "mysql2/promise";
import {hubspotSql as sql} from "../db/hubspot-sql.ts";
import {applyHubSpotLifecycle,ingestHubSpotTicket,type HubSpotConfig,type HubSpotTicket} from "../db/hubspot-integration.ts";
import {hubspotProjectSql as psql,ingestHubSpotProject,projectLanguages,projectReviewChanges,type HubSpotProject} from "../db/hubspot-project.ts";
import {pollProjects} from "../runtime/hubspot-sync.ts";
import {createHubSpotTransport,readHubSpotConfig} from "../runtime/hubspot-transport.ts";
import {hubspotProjectPipelineId,hubspotProjectStageIds,hubspotStageIds} from "../lib/hubspot-contract.ts";

const config:HubSpotConfig={portalId:"700",pipelineId:"31",timeZone:"Asia/Shanghai",companyClients:{"22":"client"},ownerEmails:{"91":"sales"},
  intakeUnit:"project",projectPipelineId:hubspotProjectPipelineId};
const modified="2026-12-01T00:00:00.000Z",now=Date.parse("2026-12-02T00:00:00.000Z");
function project(overrides:Record<string,string|null>={},rest:Partial<HubSpotProject>={}):HubSpotProject {
  return {id:"5001",portalId:"700",archived:false,primaryCompanyId:"22",ticketIds:["9001","9002"],...rest,properties:{
    hs_name:"Dental clinic videos",hs_pipeline:hubspotProjectPipelineId,hs_pipeline_stage:hubspotProjectStageIds.Planning,
    hs_target_due_date:"2026-12-20T00:00:00Z",hs_description:"Three explainer videos",language:"English;Chinese - Mandarin",
    business_line:"AIGC",hs_lastmodifieddate:modified,...overrides}};
}
type Row=Record<string,unknown>;
/** In-memory stand-in for the statements this slice executes. Unknown writes fail loudly. */
function fakeDb(opts:{client?:Row|null;salesActive?:boolean;locked?:boolean;pm?:string|null;pms?:string[];legacy?:string[]}={}) {
  const legacy=opts.legacy??[];
  const links:Row[]=[],requests:Row[]=[],revisions:Row[]=[],writes:string[]=[],notifications:unknown[][]=[];
  let cursor="{}";
  const client=opts.client===undefined ? {id:"client",owner_email:"sales"} : opts.client;
  const c={
    async query() {return [[]]},
    async execute(statement:string,args:unknown[]=[]) {
      if(statement===sql.C01) return [[{id:"conn",mode:"readonly_poll",portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000,project_cursor_json:cursor}]];
      if(statement===sql.K01) return [[{now_ms:now}]];
      if(statement===psql.P01) return [links.filter(l=>l.connection_id===args[0] && l.external_project_id===args[1])];
      if(statement===psql.P06) return [links.filter(l=>l.id===args[0])];
      if(statement===psql.P31) return [legacy.includes(String(args[1])) ? [{id:"legacy"}] : []];
      if(statement===psql.P32) return [[]];
      if(statement.startsWith("SELECT id,external_project_id FROM hubspot_project_links")) return [links.filter(l=>l.external_project_id && String(l.id)>String(args[1]) && l.sync_state!=="paused_recycled").map(l=>({id:l.id,external_project_id:l.external_project_id}))];
      if(statement===psql.P05) return [links.filter(l=>(args[0]!=null && l.client_id===args[0]) || (args[1]!=null && l.request_id===args[1]) || (args[2]!=null && l.project_id===args[2])).map(l=>({id:l.id}))];
      if(statement===sql.B01) return [requests.filter(r=>r.id===args[0])];
      if(statement===sql.B05) return [[]];
      if(statement===sql.B06) return [client && client.id===args[0] ? [client] : []];
      if(statement.startsWith("SELECT email FROM accounts")) return [opts.salesActive===false ? [] : [{email:args[0]}]];
      if(statement.startsWith("SELECT account.email")) return [opts.pm===null ? [] : (opts.pms??[opts.pm??"pm"]).map(email=>({email}))];
      if(statement.startsWith("SELECT 1 AS locked")) return [opts.locked ? [{locked:1}] : []];
      if(statement.startsWith("SELECT")) throw Error("Unexpected read: "+statement);
      writes.push(statement);
      if(statement===psql.P02) links.push({id:args[0],connection_id:args[1],external_project_id:args[2],origin:"hubspot",client_id:args[3],request_id:args[4],project_id:null,
        sync_state:args[5],raw_snapshot_json:args[6],intake_flags_json:args[7],inbound_sync_hash:args[8],remote_modified_ms:args[9],base_request_revision:args[10],base_plan_version:args[11],conflict_snapshot_json:null,released_ticket_ids:"[]",revision:1});
      else if(statement===psql.P03) {
        const l=links.find(x=>x.id===args[10] && x.revision===args[11]);
        if(!l) return [{affectedRows:0}];
        Object.assign(l,{client_id:args[0],request_id:args[1],sync_state:args[2],raw_snapshot_json:args[3],conflict_snapshot_json:args[4],intake_flags_json:args[5],inbound_sync_hash:args[6],remote_modified_ms:args[7],base_request_revision:args[8],base_plan_version:args[9],revision:Number(l.revision)+1});
      } else if(statement===psql.P07) {
        const l=links.find(x=>x.id===args[4] && x.revision===args[5]);
        if(!l) return [{affectedRows:0}];
        Object.assign(l,{client_id:args[0],request_id:args[1],project_id:args[2],sync_state:args[3],revision:Number(l.revision)+1});
      } else if(statement===psql.P33) {
        const l=links.find(x=>x.id===args[1] && x.revision===args[2]);
        if(!l) return [{affectedRows:0}];
        Object.assign(l,{client_id:null,request_id:null,project_id:null,sync_state:"paused_recycled",raw_snapshot_json:JSON.stringify({id:l.external_project_id}),intake_flags_json:"[]",revision:Number(l.revision)+1});
      } else if(statement===psql.P56) {
        const l=links.find(x=>x.id===args[1] && x.confirmed_company_id==null);
        if(!l) return [{affectedRows:0}];
        Object.assign(l,{client_source:l.client_source ?? "mapping",confirmed_company_id:args[0]});
      } else if(statement===psql.P04) cursor=String(args[0]);
      else if(statement===sql.B02) requests.push({id:args[0],client_id:args[1],sales_email:args[2],title:args[3],title_zh:args[4],title_en:args[5],language_codes:args[6],
        videos_json:args[7],requirements:args[8],due_date:args[9],pm_email:args[10],status:"submitted",project_id:null,revision:1,plan_version:0,recycle_revision:0,planning_json:"{}"});
      else if(statement===sql.B03) {
        const r=requests.find(x=>x.id===args[10] && x.revision===args[11]);
        if(!r) return [{affectedRows:0}];
        Object.assign(r,{title:args[0],language_codes:args[3],requirements:args[5],due_date:args[6],planning_json:args[7],revision:Number(r.revision)+1,plan_version:Number(r.plan_version)+Number(args[8])});
      } else if(statement===psql.B10) revisions.push({requestId:args[1],revision:args[2],title:args[3]});
      else if(statement.includes("INTO notifications")) notifications.push(args);
      else if(!statement.includes("INTO audit_logs")) throw Error("Unexpected write: "+statement);
      return [{affectedRows:1}];
    },
  } as unknown as PoolConnection;
  const db={transaction:<T>(fn:(conn:PoolConnection)=>Promise<T>)=>fn(c)};
  return {db,c,links,requests,revisions,writes,notifications,cursor:()=>cursor};
}

test("an admissible Planning or Execution Project creates one request, its first revision and a PM notification",async()=>{
  for(const stage of ["Planning","Execution"] as const) {
    const f=fakeDb();
    assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_pipeline_stage:hubspotProjectStageIds[stage]})),"applied");
    assert.equal(f.requests.length,1);
    assert.deepEqual({title:f.requests[0].title,due:f.requests[0].due_date,languages:JSON.parse(String(f.requests[0].language_codes)),videos:f.requests[0].videos_json,client:f.requests[0].client_id,sales:f.requests[0].sales_email},
      {title:"Dental clinic videos",due:"2026-12-20",languages:["en-US","zh-CN"],videos:"[]",client:"client",sales:"sales"});
    assert.deepEqual(f.revisions,[{requestId:f.requests[0].id,revision:1,title:"Dental clinic videos"}]);
    assert.equal(f.notifications.length,1);
    assert.equal(f.links[0].sync_state,"synced");assert.equal(f.links[0].request_id,f.requests[0].id);
    // The same remote state again is an echo: no second request, no write.
    const before=f.writes.length;
    assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_pipeline_stage:hubspotProjectStageIds[stage]})),"ignored_echo");
    assert.equal(f.writes.length,before);assert.equal(f.requests.length,1);
  }
});

test("each missing admission requirement leaves a staging link and no request",async()=>{
  const cases:[string,()=>ReturnType<typeof fakeDb>,HubSpotProject,string][]=[
    ["unmapped company",()=>fakeDb(),project({},{primaryCompanyId:"77"}),"missing_company"],
    ["no Primary company",()=>fakeDb(),project({},{primaryCompanyId:null}),"missing_company"],
    ["disabled customer",()=>fakeDb({client:null}),project(),"missing_company"],
    ["inactive sales owner",()=>fakeDb({salesActive:false}),project(),"missing_owner"],
    ["customer deletion lock",()=>fakeDb({locked:true}),project(),"customer_locked"],
    ["no due date",()=>fakeDb(),project({hs_target_due_date:null}),"missing_due_date"],
    ["remote On Hold",()=>fakeDb(),project({hs_pipeline_stage:hubspotProjectStageIds["On Hold"]}),"external_hold"],
    ["remote Review",()=>fakeDb(),project({hs_pipeline_stage:hubspotProjectStageIds.Review}),""],
  ];
  for(const [name,make,p,flag] of cases) {
    const f=make();
    assert.equal(await ingestHubSpotProject(f.db,config,"lease",p),"staged",name);
    assert.equal(f.requests.length,0,name);assert.equal(f.notifications.length,0,name);
    assert.equal(f.links[0].sync_state,"staging",name);
    if(flag) assert.ok(JSON.parse(String(f.links[0].intake_flags_json)).includes(flag),name);
  }
});

test("missing or unmapped languages are flagged but never block intake",async()=>{
  assert.deepEqual(projectLanguages("English;Burmese;English"),{codes:["en-US"],flags:["default_region_assumed","unmapped_language"]});
  assert.deepEqual(projectLanguages(null),{codes:[],flags:["missing_language"]});
  // Project options differ from the Ticket enum (seen on the production portal, 2026-12-08).
  assert.deepEqual(projectLanguages("English;Mandarin Chinese"),{codes:["en-US","zh-CN"],flags:["default_region_assumed"]});
  assert.deepEqual(projectLanguages("Cantonese;Tagalog"),{codes:["yue-HK"],flags:["unmapped_language"]});
  assert.deepEqual(projectLanguages("Not applicable"),{codes:[],flags:["missing_language"]});
  assert.deepEqual(projectLanguages("Chinese - Mandarin"),{codes:["zh-CN"],flags:[]});
  const f=fakeDb();
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({language:null})),"applied");
  assert.equal(f.requests[0].language_codes,"[]");
  assert.ok(JSON.parse(String(f.links[0].intake_flags_json)).includes("missing_language"));
});

test("excluded Projects are ignored on first discovery with zero writes",async()=>{
  const excluded=[project({hs_pipeline_stage:hubspotProjectStageIds.Completed}),project({hs_pipeline_stage:hubspotProjectStageIds.Cancelled}),
    project({aigc_project_id:"local-project"}),project({business_line:"AI Data"}),project({hs_pipeline:"2504432326"}),project({},{archived:true})];
  for(const p of excluded) {
    const f=fakeDb();
    assert.equal(await ingestHubSpotProject(f.db,config,"lease",p),"ignored_scope");
    assert.deepEqual(f.writes,[]);
  }
});

test("a staged Project is promoted once it becomes admissible, never twice",async()=>{
  const f=fakeDb();
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_target_due_date:null})),"staged");
  const later=project({hs_lastmodifieddate:"2026-12-01T01:00:00.000Z"});
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",later),"applied");
  assert.equal(f.requests.length,1);assert.equal(f.links[0].request_id,f.requests[0].id);assert.equal(f.links[0].sync_state,"synced");
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_lastmodifieddate:"2026-12-01T01:00:00.000Z",hs_pipeline_stage:hubspotProjectStageIds.Execution})),"applied");
  assert.equal(f.requests.length,1);
  // An older snapshot never rewinds the link.
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project()),"ignored_scope");
});

test("before planning a content change revises the request; after a stage exit or planning it goes to review",async()=>{
  const f=fakeDb();
  await ingestHubSpotProject(f.db,config,"lease",project());
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_name:"Dental clinic videos v2",hs_lastmodifieddate:"2026-12-01T02:00:00.000Z"})),"applied");
  assert.equal(f.requests[0].revision,2);assert.equal(f.requests[0].title,"Dental clinic videos v2");
  assert.deepEqual(f.revisions.map(r=>r.revision),[1,2]);
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_name:"Dental clinic videos v2",hs_pipeline_stage:hubspotProjectStageIds.Cancelled,hs_lastmodifieddate:"2026-12-01T03:00:00.000Z"})),"conflict");
  assert.equal(f.links[0].sync_state,"pending_review");
  assert.ok(JSON.parse(String(f.links[0].intake_flags_json)).includes("external_stage_changed"));
  assert.equal(f.requests[0].revision,2);
  const g=fakeDb();
  await ingestHubSpotProject(g.db,config,"lease",project());
  g.requests[0].status="accepted";
  assert.equal(await ingestHubSpotProject(g.db,config,"lease",project({hs_description:"changed",hs_lastmodifieddate:"2026-12-01T02:00:00.000Z"})),"conflict");
  assert.equal(g.requests[0].revision,1);
});

test("in Project intake mode a Ticket is staged as awaiting_project and never creates a request",async()=>{
  const ticket:HubSpotTicket={id:"9001",portalId:"700",archived:false,primaryCompanyId:"22",properties:{
    hs_pipeline:"31",hs_pipeline_stage:hubspotStageIds["Not Started"],hs_lastmodifieddate:modified,hs_merged_object_ids:"",subject:"Synthetic",
    service_type:"video_generation",hubspot_owner_id:"91",aigc_language:"English",target_completion_date:"2026-12-20T00:00:00Z",planned_video_quantity:"1"}};
  const writes:string[]=[],link:Record<string,unknown>={};
  const tx={async execute(statement:string,args:unknown[]) {
    if(statement===sql.C01) return [[{id:"conn",mode:"readonly_poll",portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000}]];
    if(statement===sql.K01) return [[{now_ms:now}]];
    if(statement===sql.L02) return [[link]];
    if(statement===sql.B06) return [[{id:"client",owner_email:"sales"}]];
    if(statement.startsWith("SELECT email FROM accounts")) return [[{email:"sales"}]];
    if(statement.startsWith("SELECT")) return [[]];
    writes.push(statement);
    if(statement===sql.L05) Object.assign(link,{id:args[0],connection_id:args[1],external_object_id:args[2],client_id:args[3],request_id:args[4],project_id:null,language_project_id:null,binding_mode:args[7],
      sync_state:args[8],external_due_date:args[9],raw_snapshot_json:args[10],intake_flags_json:args[11],inbound_sync_hash:args[12],remote_modified_ms:args[13],base_request_revision:null,base_plan_version:null,
      revision:1,head_sequence_no:null,conflict_snapshot_json:null,last_outbound_hash:null,hs_merged_object_ids:"[]"});
    return [{affectedRows:1}];
  }} as unknown as PoolConnection;
  const db={transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(tx)};
  assert.equal(await ingestHubSpotTicket(db,config,"lease",ticket),"applied");
  assert.equal(link.sync_state,"staging");assert.equal(link.request_id,null);
  assert.ok(JSON.parse(String(link.intake_flags_json)).includes("awaiting_project"));
  assert.ok(!writes.includes(sql.B02) && !writes.includes(sql.B04) && writes.every(s=>!s.includes("notifications")));
  // Ticket mode is unchanged: the same Ticket creates a request.
  const ticketMode=readTicketMode();
  assert.equal(await ingestHubSpotTicket(ticketMode.db,{...config,intakeUnit:"ticket"},"lease",ticket),"applied");
  assert.ok(ticketMode.writes.includes(sql.B02));
  function readTicketMode() {
    const w:string[]=[],l:Record<string,unknown>={};
    const t={async execute(statement:string,args:unknown[]) {
      if(statement===sql.L05) Object.assign(l,{id:args[0],connection_id:args[1],revision:1,head_sequence_no:null,raw_snapshot_json:args[10],intake_flags_json:args[11],hs_merged_object_ids:"[]",
        sync_state:args[8],client_id:args[3],request_id:args[4],project_id:null,language_project_id:null,external_object_id:args[2],conflict_snapshot_json:null,last_outbound_hash:null,inbound_sync_hash:args[12],remote_modified_ms:args[13],base_request_revision:args[14],base_plan_version:args[15],external_due_date:args[9]});
      if(statement===sql.L02) return [[l]];
      if(statement===sql.C01) return [[{id:"conn",mode:"readonly_poll",portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000}]];
      if(statement===sql.K01) return [[{now_ms:now}]];
      if(statement===sql.B06) return [[{id:"client",owner_email:"sales"}]];
      if(statement.startsWith("SELECT email FROM accounts")) return [[{email:"sales"}]];
      if(statement.startsWith("SELECT")) return [[]];
      w.push(statement);return [{affectedRows:1}];
    }} as unknown as PoolConnection;
    return {writes:w,db:{transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(t)}};
  }
});

test("recycling pauses a Project link; deletion keeps only the external ID as a re-import guard",async()=>{
  const f=fakeDb();
  await ingestHubSpotProject(f.db,config,"lease",project());
  const requestId=String(f.requests[0].id);
  const c=Object.assign(Object.create(f.c),{async query(text:string){
    assert.match(text,/hubspot_project_links/);
    return [[{name:"hubspot_connections",kind:"BASE TABLE"},{name:"hubspot_object_links",kind:"BASE TABLE"},{name:"hubspot_project_links",kind:"BASE TABLE"}]];
  },async execute(statement:string,args:(string|number|null)[]){
    if(statement===sql.L07) return [[]];
    return f.c.execute(statement,args);
  }}) as PoolConnection;
  await applyHubSpotLifecycle(c,{requestId},"pause",modified);
  assert.equal(f.links[0].sync_state,"paused_recycled");assert.equal(f.links[0].request_id,requestId);
  await applyHubSpotLifecycle(c,{requestId},"delete",modified);
  assert.deepEqual([f.links[0].client_id,f.links[0].request_id,f.links[0].project_id,f.links[0].sync_state],[null,null,null,"paused_recycled"]);
  assert.deepEqual(JSON.parse(String(f.links[0].raw_snapshot_json)),{id:"5001"},"only the external ID (and the deletion time in MySQL) remains");
  // A later poll of the same Project does not import it again.
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_lastmodifieddate:"2026-12-05T00:00:00.000Z"})),"ignored_scope");
  assert.equal(f.requests.length,1);
});

test("configuration defaults to Ticket intake and validates the Project unit and pipeline",()=>{
  const base={HUBSPOT_ENABLED:"1",HUBSPOT_PORTAL_ID:"700",HUBSPOT_PIPELINE_ID:"31"};
  assert.deepEqual([readHubSpotConfig(base)!.intakeUnit,readHubSpotConfig(base)!.projectPipelineId],["ticket",hubspotProjectPipelineId]);
  assert.equal(readHubSpotConfig({...base,HUBSPOT_INTAKE_UNIT:"project"})!.intakeUnit,"project");
  assert.throws(()=>readHubSpotConfig({...base,HUBSPOT_INTAKE_UNIT:"deal"}),/intake unit/);
  assert.throws(()=>readHubSpotConfig({...base,HUBSPOT_PROJECT_PIPELINE_ID:"bad id"}),/Project pipeline/);
});

test("the transport reads a Project with its Primary company and every Ticket association page",async()=>{
  const calls:string[]=[];
  const json=(body:unknown)=>new Response(JSON.stringify(body),{status:200,headers:{"content-type":"application/json"}});
  const send=(async(url:string|URL,init?:RequestInit)=>{
    const path=String(url).replace("https://api.hubapi.com","");calls.push((init?.method??"GET")+" "+path);
    if(path==="/account-info/v3/details") return json({portalId:700});
    if(path.startsWith("/crm/v3/objects/0-970/5001?")) return json({id:"5001",properties:{hs_name:"P"}});
    if(path.startsWith("/crm/v4/objects/0-970/5001/associations/companies")) return json({results:[
      {toObjectId:23,associationTypes:[{category:"HUBSPOT_DEFINED",typeId:1236,label:null}]},
      {toObjectId:22,associationTypes:[{category:"HUBSPOT_DEFINED",typeId:1299,label:"Primary"}]}]});
    if(path.startsWith("/crm/v4/objects/0-970/5001/associations/deals")) return json({results:[{toObjectId:40,associationTypes:[{category:"HUBSPOT_DEFINED",typeId:1238,label:null}]},{toObjectId:41,associationTypes:[{category:"USER_DEFINED",typeId:18,label:"Billing Run"}]}]});
    if(path.startsWith("/crm/v4/objects/0-970/5001/associations/tickets") && !path.includes("after=")) return json({results:[{toObjectId:9001,associationTypes:[]}],paging:{next:{after:"x1"}}});
    if(path.startsWith("/crm/v4/objects/0-970/5001/associations/tickets")) return json({results:[{toObjectId:9002,associationTypes:[]},{toObjectId:9001,associationTypes:[]}]});
    if(path==="/crm/v3/objects/0-970/search") return json({results:[{id:"5001"}],paging:{next:{after:"50"}}});
    if(path==="/crm/v3/objects/tickets/batch/read") return json({results:[{id:"9001",properties:{hs_pipeline:"31"}},{id:"9002",properties:{hs_pipeline:"31"}}]});
    throw Error("Unexpected "+path);
  }) as typeof fetch;
  const transport=createHubSpotTransport(config,"token",send);
  const read=await transport.readProject!("5001",AbortSignal.timeout(1000));
  assert.deepEqual([read.primaryCompanyId,read.ticketIds,read.dealIds,read.archived],["22",["9001","9002"],["40"],false]);
  const page=await transport.projectPage!({windowStart:1,upper:2,after:null},AbortSignal.timeout(1000));
  assert.deepEqual(page,{ids:["5001"],after:"50"});
  assert.ok(calls.some(c=>c.startsWith("GET /crm/v3/objects/0-970/5001?properties=") && c.includes("aigc_project_id")));
  assert.ok(calls.every(c=>!c.startsWith("PATCH") && !c.startsWith("DELETE")));
});

test("Project polling ingests each page and advances its own cursor only after the page is stored",async()=>{
  const f=fakeDb(),pages=[{ids:["5001"],after:"p2"},{ids:["5002"],after:null}],seen:string[]=[];
  const transport={
    async page(){throw Error("tickets are not read here")},async read(){throw Error("unused")},async complete(){throw Error("read-only")},
    async projectPage(input:{after:string|null}) {return pages[input.after===null?0:1]},
    async readProject(id:string) {seen.push(id);return project({hs_name:"P "+id},{id})},
  };
  await pollProjects({opts:{db:f.db,config,transport}},"lease",()=>{});
  // Search reads each hit once; the known-Project phase then re-reads every linked Project by ID.
  assert.deepEqual(seen,["5001","5002","5001","5002"]);
  assert.equal(f.requests.length,2);
  const cursor=JSON.parse(f.cursor());
  assert.equal(cursor.phase,"idle");assert.equal(cursor.watermark,now);
  // A read failure stops before the cursor moves past the unread page.
  const g=fakeDb();
  const failing={...transport,async readProject(id:string){if(id==="5002") throw Object.assign(Error("boom"),{status:500});return project({},{id})}};
  await assert.rejects(pollProjects({opts:{db:g.db,config,transport:failing}},"lease",()=>{}),/boom/);
  assert.equal(JSON.parse(g.cursor()).after,"p2");
});

// ---- S1 UI + S2 acceptance binding (spec §9.4) ----
import {acceptedHubSpotScope} from "../db/hubspot-workflow.ts";

function acceptanceDb(link:Row|null,taken=false,bound=false) {
  const writes:unknown[][]=[];
  const c={async execute(statement:string,args:unknown[]=[]) {
    if(statement===sql.L07) return [[]];
    if(statement===psql.P08) return [link && link.request_id===args[0] ? [link] : []];
    if(statement===psql.P69 || statement===psql.P70) return [bound?[{connection_id:"conn",project_id:args[0],project_link_id:"many"}]:[]];
    if(statement===psql.P06) return [[{id:"many",connection_id:"conn",binding_model:"shared",project_id:null}]];
    if(statement===psql.P14) return [taken ? [{id:"other"}] : []];
    if(statement===psql.P09) {
      writes.push(args);
      if(!link || link.id!==args[1] || link.revision!==args[2] || link.project_id) return [{affectedRows:0}];
      Object.assign(link,{project_id:args[0],revision:Number(link.revision)+1});return [{affectedRows:1}];
    }
    if(statement.startsWith("INSERT INTO audit_logs")) return [{affectedRows:1}];
    throw Error("Unexpected SQL "+statement);
  }} as unknown as PoolConnection;
  return {c,writes};
}
const acceptedLink=(stage:keyof typeof hubspotProjectStageIds="Planning"):Row=>({id:"pl",request_id:"req",project_id:null,sync_state:"synced",revision:3,external_project_id:"5001",
  raw_snapshot_json:JSON.stringify({properties:{hs_pipeline_stage:hubspotProjectStageIds[stage]}})});

test("acceptance refuses exclusive, shared and conflicting scopes as already linked",async()=>{
  for(const [taken,bound] of [[true,false],[false,true],[true,true]]) {
    const {c,writes}=acceptanceDb(acceptedLink(),taken,bound);
    await assert.rejects(acceptedHubSpotScope(c,"req","project-1","hubspot_intake",undefined,undefined,2),
      {status:409,message:"This project is already linked to a HubSpot Project."});
    assert.deepEqual(writes,[]);
  }
});

test("accepting a Project-sourced request binds the HubSpot Project to the new AIGC project once",async()=>{
  const link=acceptedLink(),{c}=acceptanceDb(link);
  await acceptedHubSpotScope(c,"req","project-1","hubspot_intake",undefined,undefined,2);
  assert.deepEqual([link.project_id,link.revision],["project-1",4]);
  // Not synced, wrong stage, already bound, or the AIGC project already has a HubSpot Project: refused.
  for(const [row,taken] of [[{...acceptedLink(),sync_state:"pending_review"},false],[acceptedLink("On Hold"),false],[acceptedLink("Review"),false],[{...acceptedLink(),project_id:"x"},false],[acceptedLink(),true]] as [Row,boolean][]) {
    const {c:other}=acceptanceDb(row,taken);
    await assert.rejects(acceptedHubSpotScope(other,"req","project-1","hubspot_intake",undefined,undefined,2),/HubSpot Project/);
  }
  // A Ticket-mode request without any link keeps the 0014 refusal.
  const {c:none}=acceptanceDb(null);
  await assert.rejects(acceptedHubSpotScope(none,"req","project-1","hubspot_intake",undefined,undefined,2),/Resolve Ticket intake/);
  // Non-HubSpot requests are untouched.
  await acceptedHubSpotScope(none,"req","project-1","legacy",undefined,undefined,2);
});

// Iteration A (2026-12-10): "plan videos later" accepts a request with no video yet.
test("an empty-project acceptance binds a HubSpot Project but is refused for a Ticket-bound request",async()=>{
  const link=acceptedLink(),{c}=acceptanceDb(link);
  await acceptedHubSpotScope(c,"req","project-1","hubspot_intake",undefined,undefined,0);
  assert.deepEqual([link.project_id,link.revision],["project-1",4]);
  const ticket={async execute(statement:string) {
    if(statement===sql.L07) return [[{id:"ticket-link"}]];
    throw Error("Unexpected SQL "+statement);
  }} as unknown as PoolConnection;
  await assert.rejects(acceptedHubSpotScope(ticket,"req","project-1","hubspot_intake",undefined,undefined,0),/Plan at least one video/);
  // A request with no HubSpot source needs nothing.
  await acceptedHubSpotScope(acceptanceDb(null).c,"req","project-1","pm_direct",undefined,undefined,0);
});

test("round 3: a later unrelated change never overwrites what the PM kept",async()=>{
  const f=fakeDb();
  await ingestHubSpotProject(f.db,config,"lease",project());
  // Remote renames the project; the PM had already saved planning, so it goes to review instead of a revision.
  f.requests[0].plan_version=1;
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_name:"Renamed remotely",hs_lastmodifieddate:"2026-12-01T02:00:00.000Z"})),"conflict");
  assert.equal(f.requests[0].title,"Dental clinic videos");
  // The PM keeps the local version (acknowledge resets the baseline and clears the review).
  Object.assign(f.links[0],{sync_state:"synced",intake_flags_json:"[]",conflict_snapshot_json:null,base_request_revision:1,base_plan_version:1});
  // Only the due date changes now: the request takes the new date but keeps its own title.
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_name:"Renamed remotely",hs_target_due_date:"2026-12-28T00:00:00Z",hs_lastmodifieddate:"2026-12-01T03:00:00.000Z"})),"applied");
  assert.deepEqual([f.requests[0].title,f.requests[0].due_date],["Dental clinic videos","2026-12-28"]);
});

test("§9.17 intake scope: the UAT allowlist and the go-live cut-off decide first discovery only",async()=>{
  const base={HUBSPOT_ENABLED:"1",HUBSPOT_PORTAL_ID:"700",HUBSPOT_PIPELINE_ID:"31",HUBSPOT_INTAKE_UNIT:"project"};
  // The scope is defined on Projects: with Ticket intake it would silently do nothing, so it refuses to start.
  assert.throws(()=>readHubSpotConfig({...base,HUBSPOT_INTAKE_UNIT:"ticket",HUBSPOT_INTAKE_PROJECT_ALLOWLIST:"5001"}),/INTAKE_UNIT=project/);
  for(const day of ["2026-02-30T00:00:00Z","2026-12-15T24:00:00+08:00","2027-02-29T00:00:00Z"])
    assert.throws(()=>readHubSpotConfig({...base,HUBSPOT_PROJECT_INTAKE_SINCE:day}),/cut-off/,day);
  assert.equal(readHubSpotConfig({...base,HUBSPOT_PROJECT_INTAKE_SINCE:"2028-02-29T00:00:00Z"})!.projectIntakeSince,Date.parse("2028-02-29T00:00:00Z"));
  assert.deepEqual(readHubSpotConfig({...base,HUBSPOT_INTAKE_PROJECT_ALLOWLIST:"5001, 5002,5001"})!.intakeProjectAllowlist,["5001","5002"]);
  assert.equal(readHubSpotConfig({...base,HUBSPOT_PROJECT_INTAKE_SINCE:"2026-12-15T00:00:00+08:00"})!.projectIntakeSince,Date.parse("2026-12-14T16:00:00Z"));
  for(const bad of [{HUBSPOT_INTAKE_PROJECT_ALLOWLIST:" , "},{HUBSPOT_INTAKE_PROJECT_ALLOWLIST:"p1"},{HUBSPOT_PROJECT_INTAKE_SINCE:"2026-12-15"},{HUBSPOT_PROJECT_INTAKE_SINCE:"2026-12-15T00:00:00"}])
    assert.throws(()=>readHubSpotConfig({...base,...bad}),/intake/,JSON.stringify(bad));
  // Allowlist: a Project not listed leaves no row; the listed one is taken in.
  const listed:HubSpotConfig={...config,intakeProjectAllowlist:["5001"]};
  const f=fakeDb();
  assert.equal(await ingestHubSpotProject(f.db,listed,"lease",project({},{id:"5009"})),"ignored_scope");
  assert.equal(f.links.length,0);
  assert.equal(await ingestHubSpotProject(f.db,listed,"lease",project()),"applied");
  // Cut-off by create time: older Projects leave no row, whatever their stage or later edits.
  const since:HubSpotConfig={...config,projectIntakeSince:Date.parse("2026-12-01T00:00:00Z")};
  const g=fakeDb();
  assert.equal(await ingestHubSpotProject(g.db,since,"lease",project({hs_createdate:"2026-11-09T03:00:00Z"})),"ignored_scope");
  assert.equal(await ingestHubSpotProject(g.db,since,"lease",project({hs_createdate:null},{id:"5003"})),"ignored_scope");
  assert.equal(await ingestHubSpotProject(g.db,since,"lease",project({hs_createdate:"2026-12-01T00:00:00Z"},{id:"5002"})),"applied");
  // A stored link keeps syncing after it leaves the scope.
  assert.equal(f.links.length,1);
  assert.notEqual(await ingestHubSpotProject(f.db,{...config,intakeProjectAllowlist:["5999"]},"lease",project({hs_name:"Renamed",hs_lastmodifieddate:"2026-12-01T01:00:00.000Z"})),"ignored_scope");
});

test("§9.17 intake scope: a new Ticket follows its Project; without one it needs the cut-off, never the allowlist",async()=>{
  const ticket=(extra:Partial<HubSpotTicket>={},props:Record<string,string|null>={}):HubSpotTicket=>({id:"9001",portalId:"700",archived:false,primaryCompanyId:"22",...extra,properties:{
    hs_pipeline:"31",hs_pipeline_stage:hubspotStageIds["Not Started"],hs_lastmodifieddate:modified,hs_merged_object_ids:"",subject:"Synthetic",createdate:"2026-12-05T00:00:00Z",
    service_type:"video_generation",hubspot_owner_id:"91",aigc_language:"English",target_completion_date:"2026-12-20T00:00:00Z",planned_video_quantity:"1",...props}});
  const run=async(cfg:HubSpotConfig,t:HubSpotTicket,taken:string[])=>{
    const writes:string[]=[],link:Record<string,unknown>={};
    const tx={async execute(statement:string,args:unknown[]) {
      if(statement===sql.C01) return [[{id:"conn",mode:"readonly_poll",portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000}]];
      if(statement===sql.K01) return [[{now_ms:now}]];
      if(statement===psql.P01) return [taken.includes(String(args[1])) ? [{id:"pl"}] : []];
      if(statement===sql.L02) return [[link]];
      if(statement===sql.L05) Object.assign(link,{id:args[0],connection_id:args[1],external_object_id:args[2],sync_state:args[8],raw_snapshot_json:args[10],intake_flags_json:args[11],revision:1,head_sequence_no:null,hs_merged_object_ids:"[]"});
      if(statement===sql.B06) return [[{id:"client",owner_email:"sales"}]];
      if(statement.startsWith("SELECT email FROM accounts")) return [[{email:"sales"}]];
      if(statement.startsWith("SELECT")) return [[]];
      writes.push(statement);
      return [{affectedRows:1}];
    }} as unknown as PoolConnection;
    const result=await ingestHubSpotTicket({transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(tx)},cfg,"lease",t);
    return {result,staged:writes.includes(sql.L05)};
  };
  const listed:HubSpotConfig={...config,intakeProjectAllowlist:["5001"]};
  assert.deepEqual(await run(listed,ticket({projectIds:["5001"]}),["5001"]),{result:"applied",staged:true});
  assert.deepEqual(await run(listed,ticket({projectIds:["5009","5001"]}),["5001"]),{result:"applied",staged:true},"one taken-in Project is enough");
  for(const t of [ticket({projectIds:["5009"]}),ticket({projectIds:[]}),ticket()])
    assert.deepEqual(await run(listed,t,["5001"]),{result:"ignored_scope",staged:false},JSON.stringify(t.projectIds));
  const since:HubSpotConfig={...config,projectIntakeSince:Date.parse("2026-12-01T00:00:00Z")};
  assert.deepEqual(await run(since,ticket({projectIds:[]}),[]),{result:"applied",staged:true},"no Project, created after the cut-off");
  assert.deepEqual(await run(since,ticket({projectIds:[]},{createdate:"2026-11-01T00:00:00Z"}),[]),{result:"ignored_scope",staged:false});
  assert.deepEqual(await run(since,ticket(),[]),{result:"ignored_scope",staged:false},"association unknown");
  assert.deepEqual(await run(since,ticket({projectIds:["5009"]}),[]),{result:"ignored_scope",staged:false},"its Project was not taken in");
  // No scope configured: behaviour unchanged.
  assert.deepEqual(await run(config,ticket({projectIds:["5009"]}),[]),{result:"applied",staged:true});
});

test("a Ticket carrying the origin key of an open AIGC create is never staged, even after the create switch is turned off",async()=>{
  const ticket:HubSpotTicket={id:"9001",portalId:"700",archived:false,primaryCompanyId:"22",projectIds:["5001"],properties:{
    hs_pipeline:"31",hs_pipeline_stage:hubspotStageIds["Not Started"],hs_lastmodifieddate:modified,hs_merged_object_ids:"",subject:"Synthetic",aigc_origin_key:"task:t-1",
    service_type:"video_generation",hubspot_owner_id:"91",aigc_language:"English",target_completion_date:"2026-12-20T00:00:00Z"}};
  const writes:string[]=[];
  const origin={id:"origin",binding_mode:"aigc_origin",connection_id:"conn",external_object_id:null,request_id:null,language_project_id:"t-1",sync_state:"outbox_pending",intake_flags_json:"[]",revision:1};
  const tx={async execute(statement:string,args:unknown[]) {
    if(statement===sql.C01) return [[{id:"conn",mode:"controlled_bidirectional",portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000}]];
    if(statement===sql.K01) return [[{now_ms:now}]];
    if(statement===psql.P15) return [args[0]==="t-1" ? [{id:"origin"}] : []];
    if(statement===sql.L02) return [args[0]==="origin" ? [origin] : []];
    if(statement.startsWith("SELECT")) return [[]];
    writes.push(statement);
    return [{affectedRows:1}];
  }} as unknown as PoolConnection;
  const result=await ingestHubSpotTicket({transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(tx)},{...config,uniqueRequestPropertyVerified:false},"lease",ticket);
  assert.equal(result,"ignored_scope");
  assert.ok(!writes.includes(sql.L05));
});

test("§9.17 under an allowlist, a listed Project is read by ID without any edit, and unlisted Projects are never read",async()=>{
  const f=fakeDb(),seen:string[]=[];
  const transport={
    async page(){throw Error("tickets are not read here")},async read(){throw Error("unused")},async complete(){throw Error("read-only")},
    // The search window holds an unlisted Project only (the listed one was not edited since the watermark).
    async projectPage() {return {ids:["5009"],after:null}},
    async readProject(id:string) {seen.push(id);if(id==="5009") throw Object.assign(Error("unlisted Project read"),{status:502});return project({},{id})},
  };
  await pollProjects({opts:{db:f.db,config:{...config,intakeProjectAllowlist:["5001"]},transport}},"lease",()=>{});
  assert.ok(!seen.includes("5009"),"the unlisted Project is not read, so its faults cannot hold the page");
  assert.equal(f.links.length,1);
  assert.equal(f.links[0].external_project_id,"5001");
});

test("§9.17 a new Ticket is taken in only through a live parent Project, never a deleted or history-only one",async()=>{
  const ticket:HubSpotTicket={id:"9001",portalId:"700",archived:false,primaryCompanyId:"22",projectIds:["5001"],properties:{
    hs_pipeline:"31",hs_pipeline_stage:hubspotStageIds["Not Started"],hs_lastmodifieddate:modified,hs_merged_object_ids:"",subject:"Synthetic",createdate:"2026-12-05T00:00:00Z",
    service_type:"video_generation",hubspot_owner_id:"91",aigc_language:"English",target_completion_date:"2026-12-20T00:00:00Z"}};
  for(const [state,expected] of [["synced","applied"],["staging","applied"],["paused_recycled","ignored_scope"],["history_only","ignored_scope"]] as [string,string][]) {
    const link:Record<string,unknown>={};
    const tx={async execute(statement:string,args:unknown[]) {
      if(statement===sql.C01) return [[{id:"conn",mode:"readonly_poll",portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000}]];
      if(statement===sql.K01) return [[{now_ms:now}]];
      if(statement===psql.P01) return [args[1]==="5001" ? [{id:"pl",sync_state:state}] : []];
      if(statement===sql.L02) return [[link]];
      if(statement===sql.L05) Object.assign(link,{id:args[0],connection_id:args[1],external_object_id:args[2],sync_state:args[8],raw_snapshot_json:args[10],intake_flags_json:args[11],revision:1,head_sequence_no:null,hs_merged_object_ids:"[]"});
      if(statement===sql.B06) return [[{id:"client",owner_email:"sales"}]];
      if(statement.startsWith("SELECT email FROM accounts")) return [[{email:"sales"}]];
      if(statement.startsWith("SELECT")) return [[]];
      return [{affectedRows:1}];
    }} as unknown as PoolConnection;
    assert.equal(await ingestHubSpotTicket({transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(tx)},{...config,intakeProjectAllowlist:["5001"]},"lease",ticket),expected,state);
  }
});

function ticketPoll() {
  const writes:string[]=[],links:Row[]=[];
  const ticket=(id:string):HubSpotTicket=>({id,portalId:"700",archived:false,primaryCompanyId:"77",projectIds:["5001"],
    properties:{hs_pipeline:"31",hs_pipeline_stage:hubspotStageIds["In Progress"],hs_lastmodifieddate:modified,service_type:"video_generation"}});
  const ledger={connection_id:"conn",client_id:"client",confirmed_company_id:"77",external_project_id:"5001"};
  const shared={...ledger,id:"many",binding_model:"shared",project_id:null,raw_snapshot_json:'{"ticketIds":["9004"]}'};
  for(const [id,project_id] of [["9001","both"],["9002","shared"],["9003","exclusive"]])
    links.push({id,project_id,connection_id:"conn",external_object_id:id,client_id:"client",sync_state:"synced",revision:1,
      intake_flags_json:"[]",raw_snapshot_json:JSON.stringify(ticket(id)),hs_merged_object_ids:"[]",remote_modified_ms:0});
  const c={async execute(q:string,a:unknown[]=[]) {
    if(q===sql.C01) return [[{id:"conn",mode:"readonly_poll",portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000}]];
    if(q===sql.K01) return [[{now_ms:now}]];
    if(q===sql.L01) return [links.filter(l=>l.id===a[2]).map(l=>({link_id:l.id}))];
    if(q===sql.L02) return [links.filter(l=>l.id===a[0])];
    if(q===sql.B07) return [[{id:a[0],client_id:"client"}]];
    if(q===psql.P69 || q===psql.P70) return [a[0]==="exclusive"?[]:[{project_id:a[0],project_link_id:"many",connection_id:"conn"}]];
    if(q===psql.P14) return [a[0]==="shared"?[]:[{...ledger,id:"one",binding_model:"exclusive",project_id:a[0]}]];
    if(q===psql.P06) return [a[0]==="many"?[shared]:[]];
    if(q===psql.P27) return [a[0]===shared.connection_id && JSON.parse(shared.raw_snapshot_json).ticketIds.includes(a[1])?[shared]:[]];
    if(q.startsWith("SELECT")) return [[]];
    writes.push(q);
    if(q===sql.L05) links.push({id:a[0],sync_state:a[8],intake_flags_json:a[11],revision:1});
    if(q===sql.L06) Object.assign(links.find(l=>l.id===a[16])!,{sync_state:a[6],intake_flags_json:a[10]});
    return [{affectedRows:1}];
  }} as unknown as PoolConnection;
  const db={transaction:<T>(fn:(conn:PoolConnection)=>Promise<T>)=>fn(c)};
  return {c,writes,links,ingest:(id:string,projectIds=["5001"])=>ingestHubSpotTicket(db,config,"lease",{...ticket(id),projectIds})};
}

test("poll ignores conflicting scope without writes then checks confirmed company and Project in both shapes",async()=>{
  const {writes,ingest,links}=ticketPoll();
  assert.equal(await ingest("9001"),"ignored_scope");
  assert.deepEqual(writes,[]);
  for(const id of ["9002","9003"]) {
    assert.equal(await ingest(id),"applied");
    assert.equal(links.find(l=>l.id===id)!.sync_state,"synced");
    assert.equal(await ingest(id,["other"]),"conflict");
    assert.match(String(links.find(l=>l.id===id)!.intake_flags_json),/ownership_changed/);
  }
});

test("P27 stages a shared Project Ticket as bind_candidate",async()=>{
  assert.match(psql.P27,/\(project_id IS NOT NULL OR binding_model='shared'\)/);
  const {ingest,links}=ticketPoll();
  assert.equal(await ingest("9004"),"applied");
  const staged=links.at(-1)!;
  assert.equal(staged.sync_state,"staging");
  assert.match(String(staged.intake_flags_json),/bind_candidate/);
  assert.doesNotMatch(String(staged.intake_flags_json),/awaiting_project/);
});

test("an unknown Project association keeps an earlier ownership change, so moved content stays hidden",async()=>{
  const link:Record<string,unknown>={id:"tl",connection_id:"conn",external_object_id:"9001",client_id:"client",request_id:null,project_id:"p1",language_project_id:"t-1",
    binding_mode:"manual_bind",sync_state:"pending_review",intake_flags_json:JSON.stringify(["ownership_changed"]),raw_snapshot_json:JSON.stringify({id:"9001",properties:{subject:"Old"}}),
    conflict_snapshot_json:JSON.stringify({base:{},remote:{}}),revision:3,head_sequence_no:null,hs_merged_object_ids:"[]",remote_modified_ms:0,last_outbound_hash:null,inbound_sync_hash:null};
  const ticket:HubSpotTicket={id:"9001",portalId:"700",archived:false,primaryCompanyId:"22",properties:{hs_pipeline:"31",hs_pipeline_stage:hubspotStageIds["In Progress"],
    hs_lastmodifieddate:modified,hs_merged_object_ids:"",subject:"Moved content",service_type:"video_generation",hubspot_owner_id:"91",aigc_language:"English",target_completion_date:"2026-12-20T00:00:00Z"}};
  const tx={async execute(statement:string,args:unknown[]) {
    if(statement===sql.C01) return [[{id:"conn",mode:"readonly_poll",portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000}]];
    if(statement===sql.K01) return [[{now_ms:now}]];
    if(statement===sql.L01) return [args[2]==="9001" ? [{link_id:"tl",alias_kind:"primary"}] : []];
    if(statement===sql.L02) return [[{...link}]];
    if(statement===sql.B07) return [[{id:"p1",client_id:"client"}]];
    if(statement===psql.P14) return [[{id:"pl",project_id:"p1",external_project_id:"5001",sync_state:"synced"}]];
    if(statement===sql.B06) return [[{id:"client",owner_email:"sales"}]];
    if(statement.startsWith("SELECT email FROM accounts")) return [[{email:"sales"}]];
    if(statement.startsWith("SELECT")) return [[]];
    if(statement===sql.L06) {written=true;Object.assign(link,{sync_state:args[6],intake_flags_json:args[10],revision:Number(link.revision)+1});}
    return [{affectedRows:1}];
  }} as unknown as PoolConnection;
  let written=false;
  const result=await ingestHubSpotTicket({transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(tx)},config,"lease",ticket);
  assert.equal(result,"conflict");
  assert.ok(written,"the read was stored");
  assert.ok(JSON.parse(String(link.intake_flags_json)).includes("ownership_changed"));
  assert.equal(link.sync_state,"pending_review");
});

test("UAT S2-B8 review changes list only the Project inputs that differ, and tolerate missing or broken snapshots",()=>{
  const conflict=JSON.stringify({base:{properties:{hs_name:"A",hs_target_due_date:"2027-01-06T00:00:00Z",language:"English",hs_lastmodifieddate:"1"}},
    remote:{properties:{hs_name:"A",hs_target_due_date:"2027-01-13T00:00:00Z",language:"English;Mandarin Chinese",hs_description:"",hs_lastmodifieddate:"2"}}});
  assert.deepEqual(projectReviewChanges(conflict),[
    {field:"hs_target_due_date",before:"2027-01-06T00:00:00Z",after:"2027-01-13T00:00:00Z"},
    {field:"language",before:"English",after:"English;Mandarin Chinese"}]);
  assert.deepEqual(projectReviewChanges(null),[]);
  assert.deepEqual(projectReviewChanges("{"),[]);
  assert.deepEqual(projectReviewChanges(JSON.stringify({remote:{properties:{}}})),[]);
});

test("UAT S2: the workspace sync token covers HubSpot links of visible customers, so open pages reload after a sync",async()=>{
  const {readFileSync}=await import("node:fs");
  const source=readFileSync(new URL("../db/backend.ts",import.meta.url),"utf8");
  const body=source.slice(source.indexOf("export async function getWorkspaceSyncState"),source.indexOf("function safePart"));
  assert.match(body,/FROM hubspot_project_links UNION ALL SELECT 't' AS kind, client_id, revision FROM hubspot_object_links\) h JOIN clients c ON c\.id = h\.client_id WHERE \$\{clients\.sql\}`\)\.bind\(\.\.\.clients\.values\)/);
  assert.match(body,/firstRow\(hubspotResult\)/);
});

test("a recycled shared ticket can prove it moved with the Project but stays hidden until company review",async()=>{
  const t:HubSpotTicket={id:"9001",portalId:"700",archived:false,primaryCompanyId:"23",projectIds:["5001"],properties:{
    hs_pipeline:"31",hs_pipeline_stage:hubspotStageIds["In Progress"],hs_lastmodifieddate:modified,hs_merged_object_ids:"",subject:"Moved",service_type:"video_generation"}};
  const target={id:"pl",connection_id:"conn",client_id:"client",binding_model:"shared",external_project_id:"5001",confirmed_company_id:"22",
    sync_state:"pending_review",intake_flags_json:'["ownership_changed"]',raw_snapshot_json:'{"primaryCompanyId":"23"}'};
  const link={id:"tl",connection_id:"conn",external_object_id:"9001",client_id:"client",project_id:"p1",language_project_id:"t-1",sync_state:"paused_recycled",
    intake_flags_json:"[]",raw_snapshot_json:'{"primaryCompanyId":"22","properties":{}}',revision:3,head_sequence_no:null,remote_modified_ms:0};
  const tx={async execute(statement:string,args:unknown[]){
    if(statement===sql.C01)return [[{id:"conn",mode:"readonly_poll",portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000}]];
    if(statement===sql.K01)return [[{now_ms:now}]];
    if(statement===sql.L01)return [[{link_id:"tl",alias_kind:"primary"}]];
    if(statement===sql.L02)return [[{...link}]];
    if(statement===sql.B07)return [[{id:"p1",client_id:"client"}]];
    if(statement===sql.B06)return [[{id:"client",owner_email:"sales"}]];
    if(statement===psql.P69||statement===psql.P70)return [[{project_link_id:"pl",connection_id:"conn"}]];
    if(statement===psql.P06)return [[target]];
    if(statement.startsWith("SELECT"))return [[]];
    if(statement===sql.L06)Object.assign(link,{sync_state:args[6],raw_snapshot_json:args[8],intake_flags_json:args[10]});
    return [{affectedRows:1}];
  }} as unknown as PoolConnection;
  const ingest=()=>ingestHubSpotTicket({transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(tx)},{...config,companyClients:{"23":"client"}},"lease",t);
  target.sync_state="paused_recycled";
  assert.equal(await ingest(),"ignored_scope");
  target.sync_state="pending_review";
  await ingest();
  assert.equal(JSON.parse(link.raw_snapshot_json).primaryCompanyId,"23");
  assert.ok(JSON.parse(link.intake_flags_json).includes("ownership_changed"));
  assert.notEqual(link.sync_state,"synced");
});

test("UAT S2-B3: a bind-time delivered_before_link notice survives later reads until the Ticket is Completed in HubSpot",async()=>{
  const read=async(stageName:"In Progress"|"Completed",flags:string[])=>{
    const link:Record<string,unknown>={id:"tl",connection_id:"conn",external_object_id:"9001",client_id:"client",request_id:null,project_id:"p1",language_project_id:"t-1",
      binding_mode:"manual_bind",sync_state:"synced",intake_flags_json:JSON.stringify(flags),raw_snapshot_json:JSON.stringify({id:"9001",properties:{subject:"Old"}}),
      conflict_snapshot_json:null,revision:3,head_sequence_no:null,hs_merged_object_ids:"[]",remote_modified_ms:0,last_outbound_hash:null,inbound_sync_hash:null};
    const ticket:HubSpotTicket={id:"9001",portalId:"700",archived:false,primaryCompanyId:"22",projectIds:["5001"],properties:{hs_pipeline:"31",hs_pipeline_stage:hubspotStageIds[stageName],
      hs_lastmodifieddate:modified,hs_merged_object_ids:"",subject:"Old",service_type:"video_generation",hubspot_owner_id:"91",aigc_language:"English",target_completion_date:"2026-12-20T00:00:00Z"}};
    const tx={async execute(statement:string,args:unknown[]) {
      if(statement===sql.C01) return [[{id:"conn",mode:"readonly_poll",portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000}]];
      if(statement===sql.K01) return [[{now_ms:now}]];
      if(statement===sql.L01) return [args[2]==="9001" ? [{link_id:"tl",alias_kind:"primary"}] : []];
      if(statement===sql.L02) return [[{...link}]];
      if(statement===sql.B07) return [[{id:"p1",client_id:"client"}]];
      if(statement===psql.P14) return [[{id:"pl",project_id:"p1",external_project_id:"5001",sync_state:"synced"}]];
      if(statement===sql.B06) return [[{id:"client",owner_email:"sales"}]];
      if(statement.startsWith("SELECT email FROM accounts")) return [[{email:"sales"}]];
      if(statement.startsWith("SELECT")) return [[]];
      if(statement===sql.L06) Object.assign(link,{sync_state:args[6],intake_flags_json:args[10],revision:Number(link.revision)+1});
      return [{affectedRows:1}];
    }} as unknown as PoolConnection;
    await ingestHubSpotTicket({transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(tx)},config,"lease",ticket);
    return JSON.parse(String(link.intake_flags_json)) as string[];
  };
  assert.ok((await read("In Progress",["delivered_before_link"])).includes("delivered_before_link"),"still open in HubSpot: the notice stays");
  assert.ok(!(await read("In Progress",[])).includes("delivered_before_link"),"never added by a read");
});

test("2026-12-08: the workspace read limits only the wait for headers to 15 s; the large body gets its own longer limit",async()=>{
  const {readFileSync}=await import("node:fs");
  const source=readFileSync(new URL("../app/WorkbenchClient.tsx",import.meta.url),"utf8");
  assert.match(source,/const PLATFORM_HEADERS_TIMEOUT_MS = 15_000;\nconst PLATFORM_BODY_TIMEOUT_MS = 120_000;/);
  const body=source.slice(source.indexOf("const refreshPlatform = useCallback"),source.indexOf("}, [account.access, logout]);"));
  assert.match(body,/let timer = window\.setTimeout\(\(\) => controller\.abort\(\), PLATFORM_HEADERS_TIMEOUT_MS\);\n {4}const read = \(async \(\) => \{\n {6}const response = await fetch\([^\n]+\);\n {6}window\.clearTimeout\(timer\);\n {6}timer = window\.setTimeout\(\(\) => controller\.abort\(\), PLATFORM_BODY_TIMEOUT_MS\);/);
  assert.doesNotMatch(body,/controller\.abort\(\), 15000\)/);
  assert.match(body,/finally \{\n {6}window\.clearTimeout\(timer\);/);
});

test("2026-12-09 audit: a missing local request holds the link in review, and a restored request releases it",async()=>{
  const f=fakeDb();
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project()),"applied");
  const request=f.requests.pop()!;
  // The request vanished outside the business lifecycle: the link waits for a person and never creates a second request.
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_lastmodifieddate:"2026-12-01T01:00:00.000Z"})),"conflict");
  assert.equal(f.links[0].sync_state,"pending_review");
  assert.ok(JSON.parse(String(f.links[0].intake_flags_json)).includes("local_request_missing"));
  assert.equal(f.requests.length,0);
  // While it stays missing, a re-read keeps the reason without another write.
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_lastmodifieddate:"2026-12-01T01:00:00.000Z"})),"ignored_echo");
  assert.ok(JSON.parse(String(f.links[0].intake_flags_json)).includes("local_request_missing"));
  // Once the request is live again (restored from the recycle bin or repaired), the next read releases the review.
  f.requests.push(request);
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project({hs_lastmodifieddate:"2026-12-01T01:00:00.000Z"})),"applied");
  assert.equal(f.links[0].sync_state,"synced");
  assert.ok(!JSON.parse(String(f.links[0].intake_flags_json)).includes("local_request_missing"));
  assert.equal(f.requests.length,1);
});

test("2026-12-09 W-3: only Tickets of the AIGC service pipeline count as a Project's Tickets; an unreadable pipeline still counts",async()=>{
  // Real portal: a Project can also carry Support, Annual Forecast Plan or Project Progress Update Tickets. They can never be
  // bound, so they must not hold automatic creation or completion as "existing Tickets".
  const bodies:unknown[]=[];
  const json=(body:unknown)=>new Response(JSON.stringify(body),{status:200,headers:{"content-type":"application/json"}});
  const send=(async(url:string|URL,init?:RequestInit)=>{
    const path=String(url).replace("https://api.hubapi.com","");
    if(path==="/account-info/v3/details") return json({portalId:700});
    if(path.startsWith("/crm/v3/objects/0-970/5001?")) return json({id:"5001",properties:{hs_name:"P"}});
    if(path.startsWith("/crm/v4/objects/0-970/5001/associations/companies")) return json({results:[{toObjectId:22,associationTypes:[{category:"HUBSPOT_DEFINED",typeId:1299,label:"Primary"}]}]});
    if(path.startsWith("/crm/v4/objects/0-970/5001/associations/deals")) return json({results:[]});
    if(path.startsWith("/crm/v4/objects/0-970/5001/associations/tickets")) return json({results:[{toObjectId:9001,associationTypes:[]},{toObjectId:9002,associationTypes:[]},{toObjectId:9003,associationTypes:[]}]});
    if(path==="/crm/v3/objects/tickets/batch/read") {
      bodies.push(JSON.parse(String(init?.body)));
      // 9002 is a Support Ticket; 9003 is not returned (unknown pipeline).
      return json({results:[{id:"9001",properties:{hs_pipeline:"31"}},{id:"9002",properties:{hs_pipeline:"77"}}]});
    }
    throw Error("Unexpected "+path);
  }) as typeof fetch;
  const read=await createHubSpotTransport(config,"token",send).readProject!("5001",AbortSignal.timeout(1000));
  assert.deepEqual(read.ticketIds,["9001","9003"]);
  assert.deepEqual(bodies,[{inputs:[{id:"9001"},{id:"9002"},{id:"9003"}],properties:["hs_pipeline"]}]);
});

test("2026-12-09 go-live: a HubSpot Project request goes to the PM pool, so whoever accepts it owns it",async()=>{
  // Business rule: no PM is pre-assigned (the most recently signed-in PM used to get it and the other PM never saw it).
  const f=fakeDb({pms:["georges.admin","sunny"]});
  assert.equal(await ingestHubSpotProject(f.db,config,"lease",project()),"applied");
  assert.equal(f.requests[0].pm_email,null);
  assert.deepEqual(f.notifications.map(n=>n[1]).sort(),["georges.admin","sunny"]);
  // Without an eligible PM the request is still created, unassigned, with no notification.
  const g=fakeDb({pm:null});
  assert.equal(await ingestHubSpotProject(g.db,config,"lease",project()),"applied");
  assert.equal(g.requests[0].pm_email,null);assert.equal(g.notifications.length,0);
});
