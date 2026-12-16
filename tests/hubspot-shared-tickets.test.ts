import test,{type TestContext} from "node:test";
import assert from "node:assert/strict";
import type {PoolConnection} from "mysql2/promise";
import {contractDatabase} from "./support/contract-database.ts";
import {hubspotProjectPipelineId,hubspotProjectStageIds as stages,hubspotStageIds} from "../lib/hubspot-contract.ts";
import {enqueueHubSpotTaskOrigin,type HubSpotConfig,type HubSpotTicket} from "../db/hubspot-integration.ts";
import {recordHubSpotDelivery} from "../db/hubspot-workflow.ts";
import {hubspotSql as sql} from "../db/hubspot-sql.ts";
import {hubspotProjectSql as psql,type HubSpotProject} from "../db/hubspot-project.ts";
import {pollProjects} from "../runtime/hubspot-sync.ts";
import {readHubSpotConfig} from "../runtime/hubspot-transport.ts";
import {enqueueHubSpotProjectWork} from "../runtime/hubspot-project-jobs.ts";
import * as worker from "../runtime/hubspot-jobs.ts";

const receipt="12345678-1234-1234-1234-123456789012",day="2026-12-14",iso=day+"T00:00:00.000Z";
const initial=Date.parse(iso);
test("shared Ticket creation has a strict independent opt-in",()=>{
  const env={HUBSPOT_ENABLED:"1",HUBSPOT_PORTAL_ID:"700",HUBSPOT_PIPELINE_ID:"31"};
  for(const value of [undefined,"0","1"]) assert.equal(readHubSpotConfig({...env,HUBSPOT_SHARED_TICKET_ENABLED:value})!.sharedTicketEnabled,value==="1");
  for(const value of [""," 1","true","2"]) assert.throws(()=>readHubSpotConfig({...env,HUBSPOT_SHARED_TICKET_ENABLED:value}),/HUBSPOT_SHARED_TICKET_ENABLED/);
});

// Run actual candidate queries, guards, receipts, aliases and head changes on the schema contract.
// Only translate differences in MySQL syntax, and use the fixture clock for K01.
function setup(t:TestContext,exclusive=false) {
  const {sqlite,insert,count}=contractDatabase();
  t.after(()=>sqlite.close());
  const clock={now:initial},config:HubSpotConfig={portalId:"700",pipelineId:"31",timeZone:"Asia/Singapore",companyClients:{},ownerEmails:{"95":"pm"},
    createEnabled:true,uniqueRequestPropertyVerified:true,sharedTicketEnabled:true,ticketUpdateEnabled:true,intakeUnit:"project",
    projectPipelineId:hubspotProjectPipelineId,projectIntakeMode:"ledger",integrationSourceId:"app"};
  const live:HubSpotProject={id:"5001",portalId:"700",primaryCompanyId:"22",archived:false,ticketIds:["991"],
    properties:{hs_pipeline:hubspotProjectPipelineId,hs_pipeline_stage:stages.Execution}};
  const rows=(query:string,...args:(string|number)[])=>sqlite.prepare(query.replaceAll(" COLLATE utf8mb4_0900_bin"," COLLATE BINARY")).all(...args);
  const run=(query:string,...args:(string|number)[])=>sqlite.prepare(query).run(...args);
  sqlite.function("json_unquote",v=>v);
  sqlite.function("json_contains",(a,b)=>Number(JSON.parse(String(a)).includes(JSON.parse(String(b)))));
  const hooks={selected:()=>{},scan:()=>{},fail:"",vanished:0};
  const c={async execute(statement:string,args:never[]=[]) {
    if(statement===hooks.fail) {
      run("UPDATE hubspot_project_bindings SET auto_ticket=0");
      throw Error("injected statement failure");
    }
    if(statement===psql.P105 && hooks.vanished) {
      // Model a full page of links disappearing between selection and the locking reads.
      return [Array.from({length:20},()=>({id:"gone-"+hooks.vanished--}))];
    }
    if(statement===sql.K01) return [[{now_ms:clock.now}]];
    const query=statement.replaceAll(" FOR UPDATE","").replaceAll(" STRAIGHT_JOIN "," JOIN ").replaceAll(" FORCE INDEX (PRIMARY)","")
      .replaceAll("<=>"," IS ").replace(/\bIF\(/gi,"iif(").replaceAll("GREATEST(","max(").replaceAll("CAST(? AS JSON)","json(?)")
      .replace(/UNHEX\(SHA2\(CAST\((JSON_ARRAY\([^)]+\)) AS CHAR CHARACTER SET utf8mb4\),256\)\)/gi,"hubspot_hash($1)");
    if(query.startsWith("SELECT")) {
      const result=rows(query,...args);
      if(statement===psql.P103)hooks.selected();
      if(statement===psql.P105)hooks.scan();
      return [result];
    }
    const changed=run(query,...args);
    return [{affectedRows:changed.changes,insertId:changed.lastInsertRowid}];
  }} as unknown as PoolConnection;
  const db={async transaction<T>(work:(c:PoolConnection)=>Promise<T>){
    sqlite.exec("BEGIN");
    try {const result=await work(c);sqlite.exec("COMMIT");return result}
    catch(error){sqlite.exec("ROLLBACK");throw error}
  }};
  insert("hubspot_connections",{id:"conn",portal_id:"700",pipeline_id:"31",mode:"controlled_bidirectional",outbound_milestones:1,
    cursor_json:"{}",project_cursor_json:"{}",lease_owner:"o",lease_until_ms:initial+86400000});
  insert("clients",{id:"c",status:"Active"});
  insert("hubspot_project_links",{id:"L",connection_id:"conn",origin:exclusive?"aigc_origin":"hubspot",external_project_id:"5001",
    client_id:"c",confirmed_company_id:"22",project_id:exclusive?"p":null,binding_model:exclusive?"exclusive":"shared",
    raw_snapshot_json:JSON.stringify(live),intake_flags_json:"[]",sync_state:"synced"});
  function project(id:string) {
    insert("projects",{id,project_code:id,name:"Film "+id,client_id:"c",project_owner_email:"pm",status:"进行中"});
    if(!exclusive) bind(id);
  }
  function bind(id:string) {
    insert("hubspot_project_bindings",{project_link_id:"L",project_id:id,connection_id:"conn",client_id:"c",auto_ticket:1,bound_by:"pm"});
  }
  project("p");
  function task(id="t",status="待分配",projectId="p",time=0,video=id,language="en-US") {
    insert("language_projects",{id,status,video_id:video,language_code:language,language,project_id:projectId,due_date:"2027-01-01",updated_at:iso});
    insert("aigc_folders",{id:"folder-language-"+id,language_project_id:id,project_id:projectId,node_type:"language",folder_code:id,
      path_cache:"/"+id,created_at:new Date(initial+time).toISOString()});
  }
  const tickets:HubSpotTicket[]=[],writes:string[]=[];
  const transport:worker.HubSpotTransport={
    async page(){throw Error("unused")},async readProject(){return structuredClone(live)},
    async findByRequestId(key){return structuredClone(tickets.filter(r=>r.properties.aigc_origin_key===key))},
    async create(properties,_signal,company,projectId){
      writes.push("create");
      const id=String(800+ tickets.length);
      tickets.push({id,portalId:"700",archived:false,primaryCompanyId:company,projectIds:[String(projectId)],
        properties:{...properties,hs_lastmodifieddate:iso,hs_merged_object_ids:""}});
      return {id};
    },
    async read(id){return structuredClone(tickets.find(r=>r.id===id)!)},
    async note(id,receiptId){assert.equal(id,"800");assert.equal(receiptId,receipt);writes.push("note");return {id:"920"}},
    async complete(id,properties){
      writes.push("close");
      const remote=tickets.find(r=>r.id===id)!;
      const history=remote.propertiesWithHistory={} as NonNullable<HubSpotTicket["propertiesWithHistory"]>;
      for(const [key,value] of Object.entries(remote.properties)) history[key]=[{value,timestamp:iso,sourceType:"CRM_UI",sourceId:"person"}];
      const timestamp=new Date(clock.now+1000).toISOString();
      for(const [key,value] of Object.entries(properties)) (history[key]??=[]).push({value,timestamp,sourceType:"INTEGRATION",sourceId:"app"});
      Object.assign(remote.properties,properties,{hs_lastmodifieddate:timestamp});
    },
  };
  const opts={db,config,transport};
  const link=()=>rows("SELECT * FROM hubspot_object_links")[0],jobs=()=>rows("SELECT * FROM hubspot_sync_jobs ORDER BY sequence_no");
  async function deliver(status?:string,proof=true) {
    run("UPDATE language_projects SET status='已交付' WHERE id='t'");
    if(proof){
      insert("project_files",{id:"pf",project_id:"p",language_project_id:"t",status:"delivered"});
      insert("aigc_files",{id:"af",language_project_id:"t",current_version_id:"pf",file_kind:"video",status:"delivered"});
      insert("deliveries",{id:receipt,project_id:"p",language_project_id:"t",file_id:"pf",status:"Delivered",delivered_at:iso});
    }
    await db.transaction(c=>recordHubSpotDelivery(c,config,"p","t",receipt,status,status==="Accepted"?day:undefined));
  }
  return {config,db,clock,hooks,run,rows,insert,count,task,bind,project,live,tickets,writes,transport,link,jobs,deliver,
    queue:async()=>(await enqueueHubSpotProjectWork(opts,"o")).tickets,dispatch:()=>worker.dispatchHubSpotHead(opts,"o"),
    scan:()=>worker.enqueueHubSpotStartDates(opts,"o"),reconcile:()=>worker.reconcileLink(opts,String(link().id),async()=>{})};
}

test("two videos × two languages, then one more, despite a hand-made Ticket",async t=>{
  const h=setup(t);
  for(const v of ["v1","v2"]){
    h.insert("project_videos",{id:v,project_id:"p",name:v,video_code:v});
    h.task(v+"a","待分配","p",0,v);h.task(v+"b","待补充资料","p",0,v,"xx");
  }
  assert.equal(await h.queue(),4);
  assert.equal(await h.queue(),0);
  h.run("UPDATE language_projects SET production_start_date=? WHERE id='v1a'",day);
  for(let i=0;i<4;i++) assert.equal(await h.dispatch(),true);
  h.task("v1c","待分配","p",1,"v1","zh-CN");
  assert.equal(await h.queue(),1);assert.equal(await h.dispatch(),true);assert.equal(await h.dispatch(),false);
  assert.deepEqual(h.tickets.map(r=>r.properties.aigc_origin_key),["task:v1a","task:v1b","task:v2a","task:v2b","task:v1c"]);
  assert.equal(h.tickets[0].properties.aigc_start_date,iso);
  assert.equal(Object.hasOwn(h.tickets[1].properties,"aigc_language"),false);
  for(const r of h.tickets) {assert.deepEqual([r.primaryCompanyId,r.projectIds],["22",["5001"]]);assert.match(r.properties.subject!,/Film p/)}
  assert.equal(h.count("hubspot_object_links","sync_state='synced' AND external_object_id IS NOT NULL"),5);
});

test("exclusive waits for production and for the PM to release the hand-made Ticket",async t=>{
  const h=setup(t,true);
  h.task();h.task("other","待补充资料");
  assert.equal(await h.queue(),0);
  h.run("UPDATE language_projects SET status='待制作' WHERE id='t'");
  assert.equal(await h.queue(),0);
  h.run("UPDATE hubspot_project_links SET released_ticket_ids='[\"991\"]'");
  h.config.sharedTicketEnabled=false;
  assert.equal(await h.queue(),1);assert.equal(await h.dispatch(),true);assert.equal(h.tickets.length,1);
});

test("global oldest-first batches use creation time then ID, independent of project size and later edits",async t=>{
  const h=setup(t);
  for(let i=99;i>=0;i--)h.task("a"+String(i).padStart(2,"0"),"待分配","p",1+Math.floor(i/2));
  for(let i=4;i>=0;i--){h.project("z"+i);h.task("z"+i,"待补充资料","z"+i,0)}
  h.run("UPDATE language_projects SET updated_at='2099-01-01' WHERE project_id<>'p'");
  for(const n of [20,20,20,20,20,5,0])assert.equal(await h.queue(),n);
  assert.deepEqual(h.jobs().map(j=>j.idempotency_key),h.rows("SELECT language_project_id FROM aigc_folders ORDER BY created_at,language_project_id").map(r=>"create:task:"+r.language_project_id));
});

test("both preview counts agree with a mixed shared queue",async t=>{
  const h=setup(t);
  ["待分配","待补充资料","待制作","制作中","待质检","已暂停","已终止","已交付","已归档","待分配"].forEach((s,i)=>h.task("t"+i,s));
  h.insert("hubspot_object_links",{id:"taken",connection_id:"conn",project_id:"p",language_project_id:"t9",binding_mode:"manual_bind",external_object_id:"100",sync_state:"synced",raw_snapshot_json:"{}",intake_flags_json:"[]"});
  assert.equal(h.rows(psql.P90,"p")[0].n,5);
  assert.equal(h.rows(psql.P95,"L")[0].candidate_count,5);
  assert.equal(await h.queue(),5);
  assert.equal(h.rows(psql.P90,"p")[0].n,0);
  h.run("UPDATE language_projects SET status='已终止' WHERE id='t9'");
  assert.equal(h.rows(psql.P95,"L")[0].terminated_open_tickets,1);
  h.run("UPDATE hubspot_object_links SET raw_snapshot_json=? WHERE id='taken'",JSON.stringify({properties:{hs_pipeline_stage:"4243065535"}}));
  assert.equal(h.rows(psql.P95,"L")[0].terminated_open_tickets,1);
  h.run("UPDATE hubspot_object_links SET raw_snapshot_json=? WHERE id='taken'",JSON.stringify({properties:{hs_pipeline_stage:"4243065539"}}));
  assert.equal(h.rows(psql.P95,"L")[0].terminated_open_tickets,0);
  h.run("UPDATE hubspot_object_links SET intake_flags_json=? WHERE id='taken'",JSON.stringify(["ownership_changed"]));
  assert.equal(h.rows(psql.P95,"L")[0].terminated_open_tickets,1,"a moved Ticket's completion stays hidden");
});

test("all three creation switches are required, and a disabled shared head resumes without an attempt",async t=>{
  const h=setup(t);h.task();
  for(const key of ["createEnabled","uniqueRequestPropertyVerified","sharedTicketEnabled"] as const){
    h.config[key]=false;assert.equal(await h.queue(),0);h.config[key]=true;
  }
  assert.equal(await h.queue(),1);
  h.config.sharedTicketEnabled=false;await h.dispatch();
  assert.deepEqual([h.jobs()[0].result_code,h.jobs()[0].attempts,h.link().sync_state,h.writes],["FEATURE_DISABLED",0,"outbox_pending",[]]);
  h.config.sharedTicketEnabled=true;h.clock.now+=900000;
  await h.dispatch();assert.deepEqual(h.writes,["create"]);
});

for(const change of ["off","unbind","terminated","project terminated","deleted","delivered","Completed","On Hold","archived","company","pipeline","id","customer","lock","snapshot","allowlist","whole"] as const)
  test("withdraw before send and requeue after recovery: "+change,async t=>{
    const h=setup(t);h.task();assert.equal(await h.queue(),1);
    const saved=structuredClone(h.live);
    const read=h.transport.readProject!;
    h.transport.readProject=async(...args)=>{
      switch(change) {
        case "off":h.run("UPDATE hubspot_project_bindings SET auto_ticket=0");break;
        case "unbind":h.run("DELETE FROM hubspot_project_bindings");break;
        case "terminated":case "delivered":h.run("UPDATE language_projects SET status=?",change==="terminated"?"已终止":"已交付");break;
        case "project terminated":h.run("UPDATE projects SET status='已终止'");break;
        case "deleted":h.run("UPDATE projects SET deleted_at=?",iso);break;
        case "Completed":case "On Hold":h.live.properties.hs_pipeline_stage=stages[change];break;
        case "archived":h.live.archived=true;break;
        case "company":h.live.primaryCompanyId="23";break;
        case "pipeline":h.live.properties.hs_pipeline="other";break;
        case "id":h.live.id="5002";break;
        case "customer":h.run("UPDATE clients SET status='Disabled'");break;
        case "lock":h.insert("business_deletion_locks",{scope_id:"project:p"});break;
        case "snapshot":h.run("UPDATE hubspot_project_links SET raw_snapshot_json='{}'");break;
        case "allowlist":h.config.writeProjectAllowlist=["another"];break;
        case "whole":h.insert("hubspot_object_links",{id:"whole",connection_id:"conn",project_id:"p",binding_mode:"manual_bind",external_object_id:"100",sync_state:"synced",raw_snapshot_json:"{}",intake_flags_json:"[]"});break;
      }
      return read(...args);
    };
    await h.dispatch();
    assert.deepEqual([h.writes,h.jobs(),h.count("hubspot_object_links","language_project_id='t'")],[[],[],0]);
    h.transport.readProject=read;
    if(!["Completed","On Hold","archived","company","pipeline","id"].includes(change))assert.equal(await h.queue(),0);
    Object.assign(h.live,saved);h.config.writeProjectAllowlist=undefined;
    h.run("DELETE FROM hubspot_object_links WHERE id='whole'");h.run("DELETE FROM business_deletion_locks");
    h.run("UPDATE clients SET status='Active'");h.run("UPDATE projects SET status='进行中',deleted_at=NULL");
    h.run("UPDATE language_projects SET status='待分配'");h.run("UPDATE hubspot_project_links SET raw_snapshot_json=?",JSON.stringify(saved));
    if(change==="unbind")h.bind("p");else h.run("UPDATE hubspot_project_bindings SET auto_ticket=1");
    assert.equal(await h.queue(),1);await h.dispatch();assert.deepEqual(h.writes,["create"]);
  });

test("a stale binding candidate cannot fall through to an exclusive enqueue",async t=>{
  const h=setup(t);h.task();
  h.hooks.selected=()=>h.run("DELETE FROM hubspot_project_bindings");
  assert.equal(await h.queue(),0);
  assert.equal(h.count("hubspot_object_links"),0);
});

test("the shared switch goes off during the live read and the attempt is returned",async t=>{
  const h=setup(t);h.task();await h.queue();
  const read=h.transport.readProject!;
  h.transport.readProject=async(...args)=>{h.config.sharedTicketEnabled=false;return read(...args)};
  await h.dispatch();
  assert.deepEqual([h.jobs()[0].result_code,h.jobs()[0].attempts,h.link().sync_state,h.writes],["FEATURE_DISABLED",0,"outbox_pending",[]]);
  h.transport.readProject=read;h.config.sharedTicketEnabled=true;h.clock.now+=900000;
  await h.dispatch();assert.deepEqual(h.writes,["create"]);
});

test("a live Project association overflow waits even before the next poll records the flag",async t=>{
  const h=setup(t);h.task();await h.queue();
  h.transport.readProject=async()=>{throw Object.assign(Error("too many Tickets"),{associationOverflow:true})};
  await h.dispatch();
  assert.deepEqual([h.jobs()[0].result_code,h.jobs()[0].attempts,h.link().sync_state,h.writes],["PROJECT_ON_HOLD",0,"outbox_pending",[]]);
});

test("the shared allowlist is applied before the batch limit",async t=>{
  const h=setup(t);h.project("allowed");
  for(let i=0;i<21;i++)h.task("excluded"+i);
  h.task("included","待分配","allowed",100);
  h.config.writeProjectAllowlist=["allowed"];
  assert.equal(await h.queue(),1);assert.equal(h.link().project_id,"allowed");
});

test("unmapped PM remains a visible block",async t=>{
  const h=setup(t);h.task();h.config.ownerEmails={};
  assert.equal(await h.queue(),1);await h.dispatch();
  assert.deepEqual([h.jobs()[0].result_code,h.link().sync_state,h.writes],["CREATE_OWNER_UNMAPPED","pending_review",[]]);
});

for(const exclusive of [false,true])test("Start Date after creation, withdrawal, and 15-minute cooldown: "+(exclusive?"exclusive":"shared"),async t=>{
  const h=setup(t,exclusive);h.task("t","制作中");
  h.run("UPDATE hubspot_project_links SET released_ticket_ids='[\"991\"]'");
  assert.equal(await h.queue(),1);await h.dispatch();
  h.run("UPDATE language_projects SET production_start_date=?",day);
  h.config.ticketUpdateEnabled=false;await h.scan();assert.equal(h.jobs().length,1);
  h.config.ticketUpdateEnabled=true;await h.scan();await h.scan();
  assert.equal(h.jobs().length,2);assert.equal(h.jobs()[1].idempotency_key,"start:t:"+day);
  h.transport.update=async()=>{throw Error("unexpected update")};
  h.tickets[0].properties.aigc_start_date=iso;
  await h.dispatch();assert.equal(h.jobs().length,1);
  h.clock.now+=899999;await h.scan();assert.equal(h.jobs().length,1);
  h.clock.now++;await h.scan();assert.equal(h.jobs().length,2);
});

test("skipped Start Dates cool down without hiding the next 20 links",async t=>{
  const h=setup(t);
  for(let i=0;i<21;i++) {
    const id="task"+i;h.task(id);
    h.insert("hubspot_object_links",{id:"scan-"+i,connection_id:"conn",project_id:"p",language_project_id:id,binding_mode:"manual_bind",
      external_object_id:String(100+i),sync_state:"synced",intake_flags_json:"[]",raw_snapshot_json:JSON.stringify({properties:{
        service_type:"video_generation",hs_pipeline:"31",hs_pipeline_stage:"4243065534"}})});
  }
  // A candidate can still be refused on the locking read if its stage changed after selection.
  h.hooks.scan=()=>{
    h.run("UPDATE hubspot_object_links SET raw_snapshot_json=json_set(raw_snapshot_json,'$.properties.hs_pipeline_stage','4243065539') WHERE id='scan-0'");
    h.hooks.scan=()=>{};
  };
  h.run("UPDATE language_projects SET production_start_date=?",day);
  await h.scan();assert.equal(h.jobs().length,19);
  h.run("UPDATE hubspot_object_links SET raw_snapshot_json=(SELECT raw_snapshot_json FROM hubspot_object_links WHERE id='scan-1') WHERE id='scan-0'");
  await h.scan();assert.equal(h.jobs().length,20);
  h.clock.now+=900000;await h.scan();assert.equal(h.jobs().length,21);
});

function startCandidate(h:ReturnType<typeof setup>,id:string,stage:string,flags:string[]=[],project="p",pipeline="31",service="video_generation") {
  h.insert("language_projects",{id,project_id:project,video_id:id,language_code:"en-US",production_start_date:day,status:"制作中"});
  h.insert("hubspot_object_links",{id,connection_id:"conn",project_id:project,language_project_id:id,binding_mode:"manual_bind",
    external_object_id:String(10000+Number(id.slice(1))),sync_state:"synced",intake_flags_json:JSON.stringify(flags),
    raw_snapshot_json:JSON.stringify({properties:{service_type:service,hs_pipeline:pipeline,hs_pipeline_stage:stage}})});
}

test("Start Date skips 5,000 Completed Tickets before limiting the first batch",async t=>{
  const h=setup(t);
  for(let i=0;i<5000;i++) startCandidate(h,"a"+i,hubspotStageIds.Completed);
  startCandidate(h,"z5000",hubspotStageIds["Internal Review"]);
  await h.scan();
  assert.deepEqual(h.jobs().map(j=>j.link_id),["z5000"]);
});

test("Start Date SQL excludes all row-level blockers before LIMIT",async t=>{
  const h=setup(t),stage=hubspotStageIds["In Progress"];
  h.project("other");h.config.writeProjectAllowlist=["p"];
  for(let i=0;i<20;i++){
    for(const [k,bad] of ["Draft","Rework","On Hold","Completed"].entries()) startCandidate(h,"a"+(100*i+k),hubspotStageIds[bad as keyof typeof hubspotStageIds]);
    for(const [k,flag] of ["merged_collision","external_hold","external_rework","ownership_changed","unknown_stage","remote_ticket_missing"].entries())
      startCandidate(h,"b"+(100*i+k+10),stage,[flag]);
    startCandidate(h,"c"+(100*i+20),stage,[],"other");
    startCandidate(h,"d"+(100*i+21),stage,[],"p","other");
    startCandidate(h,"e"+(100*i+22),stage,[],"p","31","other");
  }
  startCandidate(h,"z9999",stage,["nonblocking"]);
  await h.scan();
  assert.deepEqual(h.jobs().map(j=>j.link_id),["z9999"]);
});

test("a page of refused Start Dates cannot hide later IDs even across cooldown expiry",async t=>{
  const h=setup(t);
  for(let i=0;i<=20;i++)startCandidate(h,"s"+(100+i),hubspotStageIds["In Progress"]);
  h.hooks.scan=()=>h.run("UPDATE language_projects SET production_start_date=NULL WHERE id<'s120'");
  await h.scan();
  assert.equal(h.jobs().length,0);
  h.clock.now+=900001;
  h.run("UPDATE language_projects SET production_start_date=?",day);
  await h.scan();
  assert.deepEqual(h.jobs().map(j=>j.link_id),["s120"]);
});

test("more than 4,096 cooling Start Dates do not pause other offers",async t=>{
  const h=setup(t);
  h.hooks.vanished=4100;
  for(let page=0;page<205;page++)await h.scan();
  assert.equal(h.hooks.vanished,0);
  startCandidate(h,"z9999",hubspotStageIds["In Progress"]);
  await h.scan();
  assert.deepEqual(h.jobs().map(j=>j.link_id),["z9999"]);
});

test("live Completed withdraws once and the next inbound pass takes the Project out of the queue",async t=>{
  const h=setup(t);h.task();assert.equal(await h.queue(),1);
  h.live.properties.hs_pipeline_stage=stages.Completed;
  h.live.properties.hs_lastmodifieddate=iso;
  assert.equal(await h.dispatch(),true);
  assert.deepEqual([h.jobs(),h.writes,h.count("hubspot_object_links")],[[],[],0]);
  assert.equal(JSON.parse(String(h.rows("SELECT raw_snapshot_json FROM hubspot_project_links")[0].raw_snapshot_json)).properties.hs_pipeline_stage,stages.Execution);
  h.transport.projectPage=async()=>({ids:[],after:null});
  await pollProjects({opts:h},"o",()=>{});
  const ledger=h.rows("SELECT * FROM hubspot_project_links")[0];
  assert.equal(ledger.sync_state,"synced");
  assert.equal(JSON.parse(String(ledger.raw_snapshot_json)).properties.hs_pipeline_stage,stages.Completed);
  assert.equal(await h.queue(),0);
  assert.equal(await h.dispatch(),false);
});

for(const reason of ["withdrawn","refused"])test("a full batch of "+reason+" shared creates cannot monopolize the queue",async t=>{
  const h=setup(t);
  for(let i=0;i<20;i++)h.task("a"+i);
  h.project("next");h.task("later","待分配","next",100);
  if(reason==="withdrawn"){
    assert.equal(await h.queue(),20);
    h.live.portalId="wrong";
    for(let i=0;i<20;i++)assert.equal(await h.dispatch(),true);
    assert.deepEqual([h.jobs(),h.writes],[[],[]]);
  }else{
    // A conflicting direct link is discovered only by the scope check under lock.
    h.hooks.selected=()=>h.run("UPDATE hubspot_project_links SET project_id='p' WHERE id='direct'");
    h.insert("hubspot_project_links",{id:"direct",external_project_id:"5002",connection_id:"conn",origin:"hubspot",client_id:"c",binding_model:"exclusive",
      raw_snapshot_json:"{}",intake_flags_json:"[]",sync_state:"pending_review"});
    assert.equal(await h.queue(),0);
  }
  await h.queue();
  assert.equal(h.jobs()[0]?.idempotency_key,"create:task:later");
});

for(const failure of ["P103","P105"] as const)test(failure+" failure rolls back independently and an existing head still dispatches",async t=>{
  const h=setup(t);h.task();assert.equal(await h.queue(),1);
  h.hooks.fail=psql[failure];
  const warnings=t.mock.method(console,"warn",()=>{});
  await h.queue();await h.scan();
  assert.equal(h.count("hubspot_project_bindings","auto_ticket=1"),1,"the failing transaction rolled back");
  assert.equal(await h.dispatch(),true);
  assert.deepEqual(h.writes,["create"]);
  assert.equal(warnings.mock.callCount(),1);
});

for(const scenario of ["milestone off","read only","outside allowlist","Completed","Internal Review"] as const)
  test("late delivery follows the normal close decision: "+scenario,async t=>{
    const h=setup(t);h.task();await h.queue();
    h.config.noteEnabled=true;h.config.workbenchOrigin="https://workbench.example.test";
    const create=h.transport.create!;
    h.transport.create=async(...args)=>{
      const result=await create(...args);
      if(scenario==="milestone off") h.run("UPDATE hubspot_connections SET outbound_milestones=0");
      else if(scenario==="read only") h.run("UPDATE hubspot_connections SET mode='readonly_poll'");
      else if(scenario==="outside allowlist") h.config.writeProjectAllowlist=["other"];
      else h.tickets[0].properties.hs_pipeline_stage=hubspotStageIds[scenario];
      await h.deliver("Accepted");
      return result;
    };
    await h.dispatch();
    assert.deepEqual(h.jobs().map(j=>j.operation),["create"]);
    assert.deepEqual(h.writes,["create"]);
    const flags=JSON.parse(String(h.link().intake_flags_json));
    if(scenario==="Completed")assert.deepEqual(flags,["verify_completion_receipt"]);
    else if(scenario==="Internal Review"){
      assert.equal(h.link().sync_state,"pending_review");
      assert.deepEqual(JSON.parse(String(h.link().conflict_snapshot_json)).local,
        {receiptId:receipt,actualCompletionDate:day,acceptanceStatus:"Accepted"});
    }
    else assert.deepEqual([h.link().sync_state,flags],["synced",[]]);
  });

for(const path of ["applied","reconciled","found"] as const)
  for(const status of ["Accepted",undefined,"Partially Accepted","missing proof"] as const)
    test("delivery during create: "+path+" / "+String(status),async t=>{
      const h=setup(t);h.task();assert.equal(await h.queue(),1);
      const create=h.transport.create!,given=status==="missing proof"?"Accepted":status;
      h.config.noteEnabled=true;h.config.workbenchOrigin="https://workbench.example.test";
      const deliver=async()=>h.deliver(given,status!=="missing proof");
      if(path==="found") {
        // Delivery occurs on a dispatched attempt. A confirmed 429 then clears the marker for retry.
        // The retry finds a Ticket already holding the key and must not POST it again.
        h.transport.create=async()=>{await deliver();throw new worker.HubSpotRejectedWrite(429,"RATE_LIMIT","limited")};
        await h.dispatch();assert.equal(h.jobs()[0].state,"retry");
        h.clock.now+=2000;h.transport.create=create;
        await create({aigc_origin_key:"task:t",hs_pipeline:"31",service_type:"video_generation",hs_pipeline_stage:"4243065534",hubspot_owner_id:"95"},AbortSignal.timeout(1000),"22","5001");
      } else {
        h.transport.create=async(...args)=>{
          const result=await create(...args);
          if(path==="applied")await deliver();
          else throw Error("lost answer");
          return result;
        };
      }
      await h.dispatch();
      if(path==="reconciled"){
        assert.equal(h.jobs()[0].state,"uncertain");
        h.config.sharedTicketEnabled=false;
        const find=h.transport.findByRequestId!;
        h.transport.findByRequestId=async(...args)=>{await deliver();return find(...args)};
        assert.deepEqual(await h.reconcile(),{reconciled:1});
      }
      const payload=JSON.parse(String(h.jobs()[0].payload_json));
      assert.equal(payload.requestId,"task:t");
      assert.deepEqual(payload.target,{companyId:"22",externalProjectId:"5001"});
      assert.deepEqual(payload.delivery,{receiptId:receipt,...(given?{status:given}:{}),...(given==="Accepted"?{acceptanceDate:day}:{})});
      assert.equal(h.link().external_object_id,"800");
      if(status==="Accepted"){
        assert.deepEqual(h.jobs().map(j=>j.operation),["create","patch","note"]);
        await h.dispatch();assert.deepEqual(h.writes,["create","close"]);assert.equal(h.jobs()[1].state,"applied");
        await h.dispatch();assert.deepEqual(h.writes,["create","close","note"]);assert.equal(h.link().sync_state,"synced");
        assert.equal(await h.dispatch(),false);
      }else{
        assert.equal(h.link().sync_state,"pending_review");
        assert.deepEqual(JSON.parse(String(h.link().intake_flags_json)),["delivered_before_link"]);
        if(status==="Partially Accepted")assert.equal(JSON.parse(String(h.link().conflict_snapshot_json)).changeRequest,"partial_acceptance");
        assert.equal(h.jobs().length,1);assert.deepEqual(h.writes,["create"]);
      }
    });

test("sent delivery and target metadata preserve the original create receipt",async t=>{
  const h=setup(t);h.task();assert.equal(await h.queue(),1);
  const create=h.transport.create!;
  h.transport.create=async(...args)=>{
    const result=await create(...args);await h.deliver();
    return result;
  };
  await h.dispatch();
  const j=h.jobs()[0];
  assert.deepEqual(JSON.parse(String(j.payload_json)).delivery,{receiptId:receipt});
  // Exercise receipt comparison independently of the new due-state and feature guards.
  h.run("UPDATE hubspot_object_links SET sync_state='outbox_pending', external_object_id=NULL,head_sequence_no=?",Number(j.sequence_no));
  h.run("UPDATE language_projects SET status='制作中'");
  assert.equal(await h.db.transaction(c=>enqueueHubSpotTaskOrigin(c,h.config,"p","t","c")),j.sequence_no);
  assert.equal(h.jobs().length,1);
  h.run("UPDATE hubspot_sync_jobs SET payload_json=json_set(payload_json,'$.requestId','task:other')");
  await assert.rejects(h.db.transaction(c=>enqueueHubSpotTaskOrigin(c,h.config,"p","t","c")),/receipt changed/);
});
