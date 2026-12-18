// D-SYNC-1 slices S2–S5 (spec §9.11): existing-ticket gate, task Tickets, Project completion and Deseret Projects.
import test from "node:test";
import assert from "node:assert/strict";
import type {PoolConnection} from "mysql2/promise";
import {hubspotSql as sql} from "../db/hubspot-sql.ts";
import {hubspotProjectSql as psql} from "../db/hubspot-project-sql.ts";
import type {HubSpotConfig} from "../db/hubspot-integration.ts";
import type {HubSpotProject} from "../db/hubspot-project.ts";
import {dispatchHubSpotProjectOps,enqueueHubSpotProjectWork,projectCompletion} from "../runtime/hubspot-project-jobs.ts";
import {HubSpotRejectedWrite,taskTicket,type HubSpotTransport} from "../runtime/hubspot-jobs.ts";
import {releaseExistingTickets} from "../db/hubspot-api-project.ts";
import {pendingProjectTickets} from "../db/hubspot-project.ts";
import {hubspotProjectPipelineId,hubspotProjectStageIds,hubspotStageIds} from "../lib/hubspot-contract.ts";

type Row=Record<string,unknown>;
const now=Date.parse("2026-12-10T00:00:00.000Z");
const config:HubSpotConfig={portalId:"700",pipelineId:"31",timeZone:"Asia/Shanghai",companyClients:{"22":"client"},ownerEmails:{"91":"sales@example.test","95":"pm@example.test"},
  integrationSourceId:"source",intakeUnit:"project",projectPipelineId:hubspotProjectPipelineId,createEnabled:true,uniqueRequestPropertyVerified:true,
  projectCompleteEnabled:true,deseretProjectEnabled:true,uniqueProjectPropertyVerified:true,deseretCompanyId:"30",deseretDealId:"40"};
/** S5 creates a book for the customer, company and deal recorded when it was queued. */
const target={clientId:"client",companyId:"30",dealId:"40",pipelineId:hubspotProjectPipelineId};
const s5:HubSpotConfig={...config,deseretClientId:"client"};
const projectSnapshot=(stage:keyof typeof hubspotProjectStageIds,extra:Row={})=>JSON.stringify({id:"5001",portalId:"700",archived:false,primaryCompanyId:"22",ticketIds:["9001"],
  properties:{hs_name:"Dental",hs_pipeline:hubspotProjectPipelineId,hs_pipeline_stage:hubspotProjectStageIds[stage],...extra}});
const closedTicket=(id:string,day="2026-12-08")=>{
  const hash=Buffer.alloc(32,id.length);
  return {id,connection_id:"conn",project_id:"p1",language_project_id:"t-"+id,external_object_id:"90"+id,sync_state:"synced",head_sequence_no:null,last_outbound_hash:hash,inbound_sync_hash:hash,
    raw_snapshot_json:JSON.stringify({properties:{hs_pipeline_stage:hubspotStageIds.Completed,acceptance_status:"Accepted",actual_completion_date:day+"T00:00:00.000Z"}})};
};
interface State {
  disabledClients?:string[];
  mode:string;projectLinks:Row[];tasks:Row[];ticketLinks:Row[];projects:Row[];deseret:string[];audits:string[];enqueued:unknown[][];locks:string[];
}
function fakeDb(patch:Partial<State>={}) {
  const state:State={mode:"controlled_bidirectional",projectLinks:[],tasks:[],ticketLinks:[],deseret:[],audits:[],enqueued:[],locks:[],
    projects:[{id:"p1",client_id:"client",name:"Dental",status:"进行中",due_date:"2026-12-31",project_owner_email:"pm@example.test",deleted_at:null}],...patch};
  const auditDetails:unknown[]=[],finishes:unknown[][]=[];
  const link=(id:unknown)=>state.projectLinks.find(l=>l.id===id);
  const c={async query(){return [[]]},async execute(statement:string,args:unknown[]=[]) {
    const ok=(n=1)=>[{affectedRows:n,insertId:1}];
    if(statement===sql.C01) return [[{id:"conn",mode:state.mode,portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000,revision:1,outbound_milestones:1}]];
    if(statement===sql.K01) return [[{now_ms:now}]];
    if(statement.startsWith("SELECT * FROM projects WHERE id=? AND deleted_at IS NULL AND status NOT IN")) return [state.projects.filter(p=>p.id===args[0] && !["已暂停","已终止"].includes(String(p.status)) && !state.locks.includes(String(p.id)))];
    if(statement===sql.B07) return [state.projects.filter(p=>p.id===args[0])];
    if(statement===sql.B06) return [state.disabledClients?.includes(String(args[0])) ? [] : [{id:args[0],status:"Active"}]];
    if(statement===psql.P06) return [state.projectLinks.filter(l=>l.id===args[0]).map(l=>({...l}))];
    if(statement===psql.P01) return [state.projectLinks.filter(l=>l.connection_id===args[0] && l.external_project_id===args[1]).map(l=>({...l}))];
    if(statement===psql.P47) {const l=link(args[1]);if(!l||!["pending","retry"].includes(String(l.op_state))||l.op_dispatched_ms!=null)return ok(0);Object.assign(l,{op_next_ms:args[0],op_result_code:"WRITE_SCOPE_EXCLUDED"});return ok();}
    if(statement===psql.P79) {const l=link(args[1]);if(!l||!["pending","retry"].includes(String(l.op_state))||l.op_dispatched_ms!=null)return ok(0);Object.assign(l,{op_next_ms:args[0],op_result_code:"FEATURE_DISABLED"});return ok();}
    if(statement.startsWith("SELECT client_id FROM projects WHERE id=?")) return [state.projects.filter(p=>p.id===args[0]&&!p.deleted_at).map(p=>({client_id:p.client_id}))];
    if(statement===psql.P43) return [state.ticketLinks.filter(l=>l.heldId===args[0]).map(()=>({sequence_no:"8"}))];
    if(statement===psql.P48) {const l=link(args[1]);if(!l||l.op_dispatched_ms!==args[2])return ok(0);l.op_payload_json=JSON.stringify({...JSON.parse(String(l.op_payload_json||"{}")),resultId:args[0]});return ok();}
    if(statement===psql.P44) return [state.ticketLinks.filter(l=>l.id===args[0] && l.openCreate).map(()=>({sequence_no:"7"}))];
    if(statement===psql.P46) return [state.deseret.filter(id=>id===args[0] && !state.projectLinks.some(l=>l.project_id===id)).map(id=>({id}))];
    if(statement===psql.P69 || statement===psql.P70) return [[]];
    if(statement===psql.P73) return [state.deseret.filter(id=>id===args[0]).map(id=>({id}))];
    if(statement===psql.P41) {
      const l=link(args[0]);
      if(!l || l.revision!==args[1] || l.op_state!=="blocked" || l.op_dispatched_ms!=null) return ok(0);
      Object.assign(l,{op:null,op_state:null,op_payload_json:null,op_attempts:0,op_next_ms:null,op_result_code:null,revision:Number(l.revision)+1});
      return ok();
    }

    if(statement===psql.P14) return [state.projectLinks.filter(l=>l.project_id===args[0]).map(l=>({...l}))];
    if(statement===psql.P16) return [state.projectLinks.filter(l=>l.project_id && l.external_project_id).map(l=>({...l}))];
    if(statement===psql.P17) return [state.tasks.filter(t=>t.project_id===args[0] && !["已终止","已暂停","已交付","已归档","待分配","待补充资料"].includes(String(t.status)) && !state.ticketLinks.some(l=>l.project_id===t.project_id && (l.language_project_id===t.id || l.language_project_id==null))).map(t=>({id:t.id}))];
    if(statement===psql.P21) return [state.projectLinks.filter(l=>(["pending","retry"].includes(String(l.op_state)) && Number(l.op_next_ms)<=now) || l.op_state==="uncertain").map(l=>({...l}))];
    if(statement===psql.P26) return [state.deseret.filter(id=>!state.projectLinks.some(l=>l.project_id===id)).map(id=>({id}))];
    if(statement===psql.P29) return [state.tasks.filter(t=>t.id===args[0] && t.project_id===args[1])];
    if(statement===psql.P30 || statement.startsWith("SELECT id,status FROM language_projects WHERE project_id=?")) return [state.tasks.filter(t=>t.project_id===args[0] && t.status!=="已终止")];
    if(statement===psql.P32) return [state.ticketLinks.filter(l=>l.project_id===args[0] && l.external_object_id).map(l=>({external_object_id:l.external_object_id}))];
    if(statement===psql.P49) return [state.ticketLinks.filter(l=>l.project_id===args[0]).flatMap(l=>((l.aliases as string[]|undefined)??[]).map(id=>({external_object_id:id})))];
    if(statement===psql.P21R) return [state.projectLinks.filter(l=>l.op_state==="uncertain").map(l=>({...l}))];
    if(statement===psql.P38) {const l=link(args[1]);if(l&&l.op_state==="uncertain")l.op_next_ms=args[0];return ok();}
    if(statement===psql.P37) return ok(0);
    if(statement.startsWith("SELECT id,project_id FROM hubspot_project_links WHERE connection_id=? AND op='project_create' AND op_state='blocked'")) return [[]];
    // Delivery proof of a task without a Ticket (db/hubspot-delivery.ts): delivered tasks carry a signed delivery date.
    if(statement.startsWith("SELECT lp.id,lp.status,")) return [state.tasks.filter(t=>t.project_id===args[0] && t.status!=="已终止" && (args[1]==null || t.id===args[1]))
      .map(t=>({id:t.id,status:t.status,locked:0,signed_at:t.signed_at??"2026-12-06T02:00:00.000Z"}))];
    if(statement===psql.P35) return [state.projectLinks.filter(l=>l.external_project_id && l.sync_state==="synced" && state.tasks.some(t=>t.project_id===l.project_id && !["已终止","已暂停","已交付","已归档","待分配","待补充资料"].includes(String(t.status)) && !state.ticketLinks.some(x=>x.project_id===t.project_id && (x.language_project_id===t.id || x.language_project_id==null)))).map(l=>({...l}))];
    if(statement===psql.P36) return [state.projectLinks.filter(l=>l.project_id && l.external_project_id && String(l.id)>String(args[1])).map(l=>({...l}))];
    if(statement===psql.P34) {const l=link(args[1]);if(!l||l.revision!==args[2])return ok(0);Object.assign(l,{released_ticket_ids:args[0],revision:Number(l.revision)+1});return ok();}
    if(statement===sql.L04) return [state.ticketLinks.filter(l=>l.project_id===args[0]).map(l=>({id:l.id,language_project_id:l.language_project_id}))];
    if(statement===sql.L02) return [state.ticketLinks.filter(l=>l.id===args[0])];
    if(statement===psql.P12) {state.projectLinks.push({id:args[0],connection_id:args[1],external_project_id:null,origin:"aigc_origin",client_id:args[2],project_id:args[3],sync_state:"outbox_pending",
      raw_snapshot_json:"{}",intake_flags_json:"[]",conflict_snapshot_json:null,op:"project_create",op_state:"pending",op_payload_json:args[4],op_next_ms:args[5],op_attempts:0,op_dispatched_ms:null,revision:1});return ok();}
    if(statement===psql.P13) {const l=link(args[3]);if(!l||l.revision!==args[4])return ok(0);Object.assign(l,{intake_flags_json:args[0],sync_state:args[1],conflict_snapshot_json:args[2],revision:Number(l.revision)+1});return ok();}
    if(statement===psql.P18) {const l=link(args[2]);if(!l||!["pending","retry"].includes(String(l.op_state))||l.op_dispatched_ms!=null)return ok(0);Object.assign(l,{op_state:"running",op_lease_owner:args[0],op_lease_until_ms:args[1],op_attempts:Number(l.op_attempts)+1});return ok();}
    if(statement===psql.P19) {const l=link(args[1]);if(!l||l.op_lease_owner!==args[2]||l.op_dispatched_ms!=null)return ok(0);l.op_dispatched_ms=args[0];return ok();}
    if(statement===psql.P20) {
      const l=link(args[3]);
      if(!l||l.op_state!=="running"||l.op_lease_owner!==args[4])return ok(0);
      finishes.push(args.slice(0,2));
      Object.assign(l,{op_state:args[0],op_result_code:args[1],op_next_ms:args[2],op_lease_owner:null,op_lease_until_ms:null});
      return ok();
    }
    if(statement===psql.P22) return ok(0);
    if(statement===psql.P23) {const l=link(args[3]);if(!l||l.revision!==args[4])return ok(0);Object.assign(l,{op:args[0],op_state:"pending",op_payload_json:args[1],op_next_ms:args[2],op_attempts:0,op_dispatched_ms:null,op_result_code:null,revision:Number(l.revision)+1});return ok();}
    if(statement===psql.P24) {const l=link(args[6]);if(!l||l.revision!==args[7])return ok(0);Object.assign(l,{external_project_id:args[0],sync_state:args[1],raw_snapshot_json:args[2],inbound_sync_hash:args[3],last_outbound_hash:args[4],remote_modified_ms:args[5],revision:Number(l.revision)+1});return ok();}
    if(statement===psql.P25) {const l=link(args[2]);if(!l||l.op_state!=="uncertain"||l.op_dispatched_ms!==args[3])return ok(0);Object.assign(l,{op_state:args[0],op_result_code:args[1]});return ok();}
    if(statement.startsWith("UPDATE hubspot_project_links SET op_state=?,op_result_code=?,op_next_ms=?,op_dispatched_ms=NULL")) {
      const l=link(args[3]);if(!l||l.op_lease_owner!==args[4]||l.op_dispatched_ms!==args[5])return ok(0);
      Object.assign(l,{op_state:args[0],op_result_code:args[1],op_next_ms:args[2],op_dispatched_ms:null,op_lease_owner:null,op_lease_until_ms:null});return ok();}
    // Task Ticket enqueue (S3) goes through the 0014 queue; record the intent only.
    if(statement===psql.P15) return [[]];
    if(statement===sql.L05) {state.ticketLinks.push({id:args[0],connection_id:args[1],external_object_id:null,client_id:args[3],request_id:null,project_id:args[5],language_project_id:args[6],
      binding_mode:"aigc_origin",sync_state:"synced",intake_flags_json:"[]",raw_snapshot_json:"{}",revision:1,head_sequence_no:null});return ok();}
    if(statement===sql.J02) return [[]];
    if(statement===sql.J01) {state.enqueued.push(args);return ok();}
    if(statement===sql.L11) return ok();
    if(statement.includes("INTO audit_logs")) {state.audits.push(String(args[0]));auditDetails.push(args[2]);return ok();}
    throw Error("Unexpected SQL "+statement.slice(0,90));
  }} as unknown as PoolConnection;
  return {state,c,auditDetails,finishes,db:{transaction:<T>(fn:(conn:PoolConnection)=>Promise<T>)=>fn(c)}};
}
const memberSnapshot=JSON.stringify({...JSON.parse(projectSnapshot("Execution")),ticketIds:["9001","901","902","903"]});
const acceptedLink=(extra:Row={}):Row=>({id:"pl",connection_id:"conn",external_project_id:"5001",origin:"hubspot",binding_model:"exclusive",client_id:"client",project_id:"p1",sync_state:"synced",
  raw_snapshot_json:projectSnapshot("Execution"),intake_flags_json:"[]",conflict_snapshot_json:null,op:null,op_state:null,op_payload_json:null,op_attempts:0,op_dispatched_ms:null,revision:2,...extra});
const deseretLink=(extra:Row={})=>acceptedLink({origin:"aigc_origin",...extra});

function remoteProject(stage:keyof typeof hubspotProjectStageIds,extra:Partial<HubSpotProject>={},props:Row={}):HubSpotProject {
  return {id:"5001",portalId:"700",archived:false,primaryCompanyId:"22",ticketIds:["9001","901","902","903"],...extra,properties:{hs_name:"Dental",hs_pipeline:hubspotProjectPipelineId,
    hs_pipeline_stage:hubspotProjectStageIds[stage],hs_lastmodifieddate:"2026-12-09T00:00:00.000Z",aigc_project_id:"p1",...props as Record<string,string>}};
}
const completedRemote=(sourceId="source",at=now+1000)=>remoteProject("Completed",{propertiesWithHistory:{hs_pipeline_stage:[
  {value:hubspotProjectStageIds.Execution,timestamp:"2026-12-01T00:00:00.000Z",sourceType:"CRM_UI",sourceId:"u"},
  {value:hubspotProjectStageIds.Completed,timestamp:new Date(at).toISOString(),sourceType:"INTEGRATION",sourceId}],
  actual_completion_date:[{value:"2026-12-08",timestamp:new Date(at).toISOString(),sourceType:"INTEGRATION",sourceId}]}},{actual_completion_date:"2026-12-08"});
function transport(overrides:Partial<HubSpotTransport>={}):HubSpotTransport&{calls:string[]} {
  const calls:string[]=[];
  return {calls,async page(){throw Error("unused")},async read(){throw Error("unused")},async complete(){throw Error("unused")},
    async readProject(id){calls.push("GET "+id);return remoteProject("Execution")},
    async patchProject(id,properties){calls.push("PATCH "+id+" "+JSON.stringify(properties))},
    async findProjectByAigcId(id){calls.push("FIND "+id);return []},
    async createProject(properties,_signal,company,deal){calls.push("POST "+JSON.stringify(properties)+" "+company+" "+deal);return {id:"6001"}},...overrides};
}

test("S4 completion waits for every live task and every Ticket closed by this application",async()=>{
  const done=[{id:"t-1",project_id:"p1",status:"已交付"},{id:"t-2",project_id:"p1",status:"已归档"},{id:"t-3",project_id:"p1",status:"已终止"}];
  const ready=fakeDb({tasks:done,ticketLinks:[closedTicket("1","2026-12-05"),closedTicket("2","2026-12-08"),{...closedTicket("3","2027-01-09"),sync_state:"pending_review"}]});
  // The terminated task's Ticket is not required and does not set the date.
  const released=acceptedLink({released_ticket_ids:JSON.stringify(["9001","902","903"]),raw_snapshot_json:memberSnapshot});
  assert.deepEqual(await projectCompletion(ready.c,released as never,"Asia/Shanghai"),{ready:true,actualCompletionDate:"2026-12-08"});
  // An open manual Ticket of the Project that is neither linked nor released blocks completion (§9.12, round 2).
  assert.deepEqual(await projectCompletion(ready.c,acceptedLink({raw_snapshot_json:memberSnapshot}) as never,"Asia/Shanghai"),{ready:false,reason:"tickets_pending"});
  // A Ticket no longer associated with the Project proves nothing (round 4).
  assert.equal((await projectCompletion(ready.c,released as never,"Asia/Shanghai",["9001","902","903"])).ready,true,"901 gone: its task falls back to its own delivery proof");
  // A task delivered before any Ticket existed does not block completion (§9.11).
  // Its own signed delivery date counts when it is later than every Ticket.
  assert.deepEqual(await projectCompletion(fakeDb({tasks:[{...done[0]},{...done[1],signed_at:"2026-12-09T03:00:00.000Z"},done[2]],ticketLinks:[closedTicket("1")]}).c,released as never,"Asia/Shanghai"),{ready:true,actualCompletionDate:"2026-12-09"});
  const cases:[string,Partial<State>][]=[
    ["open task",{tasks:[...done,{id:"t-4",project_id:"p1",status:"制作中"}],ticketLinks:[closedTicket("1")]}],
    ["no Ticket",{tasks:done,ticketLinks:[]}],
    ["Ticket not completed",{tasks:done,ticketLinks:[{...closedTicket("1"),raw_snapshot_json:JSON.stringify({properties:{hs_pipeline_stage:hubspotStageIds["Client Review"]}})}]}],
    ["Ticket still queued",{tasks:done,ticketLinks:[{...closedTicket("1"),head_sequence_no:4}]}],
    ["Ticket under review",{tasks:done,ticketLinks:[{...closedTicket("1"),sync_state:"pending_review"}]}],
  ];
  for(const [name,patch] of cases) assert.equal((await projectCompletion(fakeDb(patch).c,released as never,"Asia/Shanghai")).ready,false,name);
});

test("each cycle queues task Tickets only after the existing-ticket gate is released, and Deseret Projects only when configured",async()=>{
  const tasks=[{id:"t-1",project_id:"p1",status:"制作中"},{id:"t-2",project_id:"p1",status:"已终止"},{id:"t-3",project_id:"p1",status:"制作中"}];
  const gated=fakeDb({projectLinks:[acceptedLink({intake_flags_json:JSON.stringify(["existing_tickets_pending"])})],tasks});
  assert.deepEqual(await enqueueHubSpotProjectWork({db:gated.db,config,transport:transport()},"lease"),{deseret:0,tickets:0,completions:0});
  const released=fakeDb({projectLinks:[acceptedLink()],tasks,ticketLinks:[{...closedTicket("3"),external_object_id:"9001"}]});
  assert.equal((await enqueueHubSpotProjectWork({db:released.db,config,transport:transport()},"lease")).tickets,1);
  assert.deepEqual(released.state.enqueued.map(args=>args[1]),["create:task:t-1"]);
  // A manual Ticket added to the HubSpot Project later closes the gate again until it is linked or released.
  const later=fakeDb({projectLinks:[acceptedLink({raw_snapshot_json:JSON.stringify({...JSON.parse(projectSnapshot("Execution")),ticketIds:["9001","9077"]})})],tasks,ticketLinks:[{...closedTicket("3"),external_object_id:"9001"}]});
  assert.equal((await enqueueHubSpotProjectWork({db:later.db,config,transport:transport()},"lease")).tickets,0);
  later.state.projectLinks[0].released_ticket_ids=JSON.stringify(["9077"]);
  assert.equal((await enqueueHubSpotProjectWork({db:later.db,config,transport:transport()},"lease")).tickets,1);
  // A paused project, read-only mode or disabled creation queue nothing.
  for(const variant of [{projects:[{id:"p1",client_id:"client",status:"已暂停"}]},{mode:"readonly_poll"}] as Partial<State>[]) {
    const f=fakeDb({projectLinks:[acceptedLink()],tasks,...variant});
    assert.equal((await enqueueHubSpotProjectWork({db:f.db,config,transport:transport()},"lease")).tickets,0);
  }
  const off=fakeDb({projectLinks:[acceptedLink()],tasks});
  assert.equal((await enqueueHubSpotProjectWork({db:off.db,config:{...config,createEnabled:false},transport:transport()},"lease")).tickets,0);
  const deseret=fakeDb({deseret:["p1"]});
  const deseretConfig={...config,deseretClientId:"client"};
  assert.equal((await enqueueHubSpotProjectWork({db:fakeDb({deseret:["p1"]}).db,config,transport:transport()},"lease")).deseret,0,"needs the Deseret customer");
  assert.equal((await enqueueHubSpotProjectWork({db:deseret.db,config:deseretConfig,transport:transport()},"lease")).deseret,1);
  assert.equal(deseret.state.projectLinks[0].op,"project_create");
  for(const variant of [{deseretDealId:undefined},{uniqueProjectPropertyVerified:false},{deseretProjectEnabled:false},{deseretClientId:"other"}]) {
    const f=fakeDb({deseret:["p1"]});
    assert.equal((await enqueueHubSpotProjectWork({db:f.db,config:{...config,deseretClientId:"client",...variant},transport:transport()},"lease")).deseret,0);
  }
});

test("pendingProjectTickets rejects shared rows even without members",async()=>{
  const f=fakeDb();
  await assert.rejects(pendingProjectTickets(f.c,acceptedLink({project_id:null,binding_model:"shared"}) as never,[]),/shared/i);
});

test("ready HubSpot, non-Deseret, missing-model and shared projects queue no completion",async()=>{
  const ready={released_ticket_ids:'["9001","902","903"]',raw_snapshot_json:memberSnapshot};
  for(const [link,deseret] of [
    [acceptedLink(ready),["p1"]],[deseretLink(ready),["other"]],[deseretLink({...ready,binding_model:undefined}),["p1"]],
    [acceptedLink({...ready,project_id:null,binding_model:"shared"}),[]],
  ] as const) {
    const f=fakeDb({projectLinks:[link],deseret:[...deseret],
      tasks:["p1","p2"].map(project_id=>({id:"t-"+(project_id==="p1"?"1":"2"),project_id,status:"已交付"})),
      ticketLinks:[closedTicket("1"),{...closedTicket("2"),project_id:"p2"}]});
    const initial=structuredClone(link);
    assert.equal((await enqueueHubSpotProjectWork({db:f.db,config,transport:transport()},"lease")).completions,0);
    assert.deepEqual(link,initial);
    assert.deepEqual(f.state.audits,[]);
  }
});

test("completion is queued once ready, and a task added after completion goes to review without reopening",async()=>{
  const tasks=[{id:"t-1",project_id:"p1",status:"已交付"}];
  const ready={released_ticket_ids:JSON.stringify(["9001","902","903"]),raw_snapshot_json:memberSnapshot};
  const inbound=fakeDb({projectLinks:[acceptedLink(ready)],tasks,ticketLinks:[closedTicket("1")]});
  assert.equal((await enqueueHubSpotProjectWork({db:inbound.db,config,transport:transport()},"lease")).completions,0);
  assert.equal(inbound.state.projectLinks[0].op,null);
  const f=fakeDb({deseret:["p1"],projectLinks:[deseretLink(ready)],tasks,ticketLinks:[closedTicket("1")]});
  assert.equal((await enqueueHubSpotProjectWork({db:f.db,config,transport:transport()},"lease")).completions,1);
  assert.deepEqual([f.state.projectLinks[0].op,f.state.projectLinks[0].op_state,JSON.parse(String(f.state.projectLinks[0].op_payload_json))],["project_complete","pending",{actualCompletionDate:"2026-12-08",companyId:"22"}]);
  assert.equal((await enqueueHubSpotProjectWork({db:f.db,config,transport:transport()},"lease")).completions,0,"a pending write is never queued twice");
  const after=fakeDb({projectLinks:[acceptedLink({raw_snapshot_json:projectSnapshot("Completed"),op:"project_complete",op_state:"applied"})],
    tasks:[...tasks,{id:"t-2",project_id:"p1",status:"制作中"}],ticketLinks:[closedTicket("1")]});
  await enqueueHubSpotProjectWork({db:after.db,config,transport:transport()},"lease");
  assert.equal(after.state.projectLinks[0].sync_state,"pending_review");
  assert.ok(JSON.parse(String(after.state.projectLinks[0].intake_flags_json)).includes("task_added_after_completion"));
  assert.equal(after.state.projectLinks[0].op_state,"applied");
});

const readyCompletion=(remote:Partial<HubSpotTransport>={},link:Row={})=>{
  const f=fakeDb({deseret:["p1"],projectLinks:[deseretLink({op:"project_complete",op_state:"pending",op_next_ms:now,op_payload_json:JSON.stringify({actualCompletionDate:"2026-12-08",companyId:"22"}),released_ticket_ids:JSON.stringify(["9001","902","903"]),raw_snapshot_json:memberSnapshot,...link})],
    tasks:[{id:"t-1",project_id:"p1",status:"已交付"}],ticketLinks:[closedTicket("1")]});
  const t=transport(remote);
  return {f,t,run:()=>dispatchHubSpotProjectOps({db:f.db,config,transport:t},"lease")};
};
async function assertWithdrawn({f,t,run}:ReturnType<typeof readyCompletion>) {
  const link=f.state.projectLinks[0];
  assert.equal(await run(),1);
  assert.deepEqual(t.calls,[]);
  assert.deepEqual(f.finishes,[["blocked","COMPLETION_NOT_ELIGIBLE"]]);
  assert.deepEqual([link.op,link.op_state,link.op_result_code,link.op_payload_json,link.op_dispatched_ms],[null,null,null,null,null]);
  assert.deepEqual(f.state.audits,["hubspot.project_complete_withdrawn"]);
  assert.deepEqual(JSON.parse(String(f.auditDetails[0])),{op:"project_complete",reason:"not_eligible",origin:link.origin,bindingModel:link.binding_model});
  assert.equal(await run(),0);
}
test("old HubSpot completions and other ineligible claims are withdrawn without any request",async()=>{
  const requested={origin:"hubspot",complete_requested_by:"pm",complete_request_json:"{}"};
  for(const patch of [{origin:"hubspot"},{project_id:null}])
    await assertWithdrawn(readyCompletion({},patch));
  // Round 8: both shapes with a requester belong to the manual path. Its switch is off here.
  for(const patch of [requested,{...requested,binding_model:"shared",project_id:null}]) {
    const {f,t,run}=readyCompletion({},patch);
    assert.equal(await run(),0);
    assert.deepEqual(t.calls,[]);
    assert.deepEqual(f.finishes,[]);
    const link=f.state.projectLinks[0];
    assert.deepEqual([link.op,link.op_state,link.op_result_code,link.complete_requested_by],["project_complete","pending","FEATURE_DISABLED","pm"]);
    assert.deepEqual(f.state.audits,[]);
    assert.equal(await run(),0);
  }
  const other=readyCompletion();
  other.f.state.deseret=[];
  await assertWithdrawn(other);
});

test("loss of Deseret eligibility during a failed GET takes priority over read error",async()=>{
  const {f,t,run}=readyCompletion({async readProject(){f.state.deseret=[];throw Error("timeout")}});
  await run();
  assert.deepEqual(f.finishes,[["blocked","COMPLETION_NOT_ELIGIBLE"]]);
  assert.equal(f.state.projectLinks[0].op,null);
  assert.deepEqual(t.calls,[]);
});

test("missing or different live AIGC identity blocks completion even if already completed",async()=>{
  for(const [stage,identity] of [["Execution",null],["Execution","other"],["Completed","other"]] as const) {
    const remote=stage==="Completed"?completedRemote():remoteProject(stage);
    if(identity) remote.properties.aigc_project_id=identity;
    else delete remote.properties.aigc_project_id;
    const {f,t,run}=readyCompletion({async readProject(){return remote}});
    await run();
    const l=f.state.projectLinks[0];
    assert.deepEqual([l.op,l.op_state,l.op_result_code,l.sync_state,l.intake_flags_json,l.op_dispatched_ms],
      ["project_complete","blocked","REMOTE_IDENTITY_CHANGED","synced","[]",null]);
    assert.equal(l.raw_snapshot_json,memberSnapshot);
    assert.deepEqual(f.state.audits,[]);
    assert.deepEqual(t.calls,[]);
    assert.equal((await enqueueHubSpotProjectWork({db:f.db,config,transport:t},"lease")).completions,0);
  }
});

test("Spec §12: with the completion switch off a queued Deseret completion waits, and goes on when the switch is back",async()=>{
  let reads=0;
  const {f,t}=readyCompletion({async readProject(id){t.calls.push("GET "+id);return reads++===0?remoteProject("Execution"):completedRemote()}});
  const off={...config,projectCompleteEnabled:false},link=f.state.projectLinks[0];
  await dispatchHubSpotProjectOps({db:f.db,config:off,transport:t},"lease");
  assert.equal(t.calls.length,0,"nothing is read or sent");
  assert.deepEqual([link.op,link.op_state,link.op_result_code,link.op_dispatched_ms,link.sync_state],["project_complete","pending","FEATURE_DISABLED",null,"synced"]);
  assert.ok(Number(link.op_next_ms)>now);
  assert.deepEqual([f.finishes,f.state.audits],[[],[]],"not blocked, not withdrawn, nothing for a person to review");
  link.op_next_ms=now;
  await dispatchHubSpotProjectOps({db:f.db,config,transport:t},"lease");
  assert.deepEqual(t.calls.map(c=>c.split(" ")[0]),["GET","PATCH","GET"]);
  assert.deepEqual([link.op_state,link.op_result_code],["applied","APPLIED_VERIFIED"]);
});
test("Spec §12: with the Deseret switch off a queued book waits; a sent write of unknown outcome is still reconciled",async()=>{
  const f=fakeDb({projectLinks:[{id:"pl",connection_id:"conn",external_project_id:null,origin:"aigc_origin",client_id:"client",project_id:"p1",sync_state:"outbox_pending",
    raw_snapshot_json:"{}",intake_flags_json:"[]",conflict_snapshot_json:null,op:"project_create",op_state:"pending",op_payload_json:JSON.stringify({projectId:"p1",target}),op_next_ms:now,op_attempts:0,op_dispatched_ms:null,revision:1}]});
  const t=transport(),link=f.state.projectLinks[0];
  for(const off of [{deseretProjectEnabled:false},{uniqueProjectPropertyVerified:false},{deseretDealId:undefined}]) {
    link.op_next_ms=now;
    await dispatchHubSpotProjectOps({db:f.db,config:{...s5,...off},transport:t},"lease");
    assert.deepEqual(t.calls,[]);
    assert.deepEqual([link.op_state,link.op_result_code,link.sync_state],["pending","FEATURE_DISABLED","outbox_pending"]);
  }
  const sent=readyCompletion({async readProject(){return completedRemote()}},{op_state:"uncertain",op_dispatched_ms:now});
  await dispatchHubSpotProjectOps({db:sent.f.db,config:{...config,projectCompleteEnabled:false},transport:sent.t},"lease");
  assert.equal(sent.f.state.projectLinks[0].op_result_code,"APPLIED_RECONCILED");
});
test("an already dispatched HubSpot completion can still reconcile read-only",async()=>{
  const {f,t,run}=readyCompletion({async readProject(){return completedRemote()}},{origin:"hubspot",op_state:"uncertain",op_dispatched_ms:now});
  await run();
  assert.deepEqual(t.calls,[]);
  assert.equal(f.state.projectLinks[0].op_result_code,"APPLIED_RECONCILED");
});

test("Project completion PATCHes once from an active stage and is proven by the integration's own history",async()=>{
  const inbound=readyCompletion({},{origin:"hubspot"});
  inbound.f.state.deseret=[];
  await assertWithdrawn(inbound);
  let reads=0;
  const {f,t,run}=readyCompletion({async readProject(id){t.calls.push("GET "+id);return reads++===0?remoteProject("Execution"):completedRemote()}});
  assert.equal(await run(),1);
  assert.deepEqual(t.calls.map(c=>c.split(" ")[0]),["GET","PATCH","GET"]);
  assert.match(t.calls[1],/"hs_pipeline_stage":"d742ec1d-2e4d-4e7f-81e7-d33314c0074e","actual_completion_date":"2026-12-08"/);
  const l=f.state.projectLinks[0];
  assert.deepEqual([l.op_state,l.op_result_code],["applied","APPLIED_VERIFIED"]);
  assert.ok(Buffer.isBuffer(l.last_outbound_hash) && (l.last_outbound_hash as Buffer).equals(l.inbound_sync_hash as Buffer));
  assert.ok(f.state.audits.includes("hubspot.project_written"));
});
test("an already completed Project needs no PATCH, and On Hold or Cancelled stops for review",async()=>{
  await assertWithdrawn(readyCompletion({},{origin:"hubspot",raw_snapshot_json:projectSnapshot("Completed")}));
  const done=readyCompletion({async readProject(id){done.t.calls.push("GET "+id);return completedRemote()}});
  await done.run();
  assert.deepEqual(done.t.calls,["GET 5001"]);assert.equal(done.f.state.projectLinks[0].op_result_code,"ALREADY_COMPLETED");
  for(const stage of ["On Hold","Cancelled"] as const) {
    const held=readyCompletion({async readProject(){return remoteProject(stage)}});
    await held.run();
    const l=held.f.state.projectLinks[0];
    assert.deepEqual([l.op_state,l.op_result_code,l.sync_state],["blocked","REMOTE_STAGE_CHANGED","pending_review"]);
    assert.ok(!held.t.calls.some(c=>c.startsWith("PATCH")));
  }
});
test("an unknown completion outcome is never resent and is reconciled read-only",async()=>{
  await assertWithdrawn(readyCompletion({},{origin:"hubspot",op_state:"retry",op_result_code:"PREFLIGHT_READ_FAILED"}));
  let reads=0;
  const {f,t,run}=readyCompletion({async readProject(id){t.calls.push("GET "+id);if(reads++===0)return remoteProject("Execution");throw Object.assign(Error("timeout"),{status:504})},
    async patchProject(id){t.calls.push("PATCH "+id);throw Object.assign(Error("socket hang up"),{status:0})}});
  await run();
  const l=f.state.projectLinks[0];
  assert.deepEqual([l.op_state,l.op_result_code],["uncertain","REMOTE_OUTCOME_UNKNOWN"]);
  // Next cycle: only GET; proven by history after the recorded dispatch time.
  t.readProject=async id=>{t.calls.push("GET "+id);return completedRemote("source",Number(l.op_dispatched_ms)+5)};
  await run();
  assert.equal(t.calls.filter(c=>c.startsWith("PATCH")).length,1);
  assert.deepEqual([l.op_state,l.op_result_code],["applied","APPLIED_RECONCILED"]);
  // A completion written by someone else does not prove ours.
  const other=readyCompletion();
  other.f.state.projectLinks[0].op_state="uncertain";other.f.state.projectLinks[0].op_dispatched_ms=now;
  other.t.readProject=async()=>completedRemote("someone-else");
  await other.run();
  assert.equal(other.f.state.projectLinks[0].op_state,"uncertain");
});
test("a confirmed 429 clears the dispatch marker for a retry; a scope change blocks before any write",async()=>{
  await assertWithdrawn(readyCompletion({},{origin:"hubspot",op_state:"retry",op_result_code:"HTTP_429"}));
  const limited=readyCompletion({async patchProject(){throw new HubSpotRejectedWrite(429,"RATE_LIMITS","corr-1","2")}});
  await limited.run();
  const l=limited.f.state.projectLinks[0];
  assert.deepEqual([l.op_state,l.op_result_code,l.op_dispatched_ms],["retry","HTTP_429",null]);
  const reopened=readyCompletion({},{});
  reopened.f.state.tasks.push({id:"t-9",project_id:"p1",status:"制作中"});
  await reopened.run();
  assert.deepEqual([reopened.f.state.projectLinks[0].op_state,reopened.f.state.projectLinks[0].op_result_code],["blocked","COMPLETION_CHANGED"]);
  assert.ok(!reopened.t.calls.some(c=>c.startsWith("PATCH")));
});

test("S5 creates one Deseret Project with company and deal, or claims an existing one by aigc_project_id",async()=>{
  const queued=()=>fakeDb({projectLinks:[{id:"pl",connection_id:"conn",external_project_id:null,origin:"aigc_origin",client_id:"client",project_id:"p1",sync_state:"outbox_pending",
    raw_snapshot_json:"{}",intake_flags_json:"[]",conflict_snapshot_json:null,op:"project_create",op_state:"pending",op_payload_json:JSON.stringify({projectId:"p1",target}),op_next_ms:now,op_attempts:0,op_dispatched_ms:null,revision:1}]});
  const f=queued();let finds=0;
  const created=remoteProject("Execution",{id:"6001",primaryCompanyId:"30",ticketIds:[],dealIds:["40"]},{aigc_project_id:"p1"});
  const t=transport({async findProjectByAigcId(id){t.calls.push("FIND "+id);return finds++===0?[]:[created]}});
  await dispatchHubSpotProjectOps({db:f.db,config:s5,transport:t},"lease");
  assert.deepEqual(t.calls.map(c=>c.split(" ")[0]),["FIND","POST","FIND"]);
  const body=JSON.parse(t.calls[1].slice(5,t.calls[1].lastIndexOf("}")+1));
  assert.deepEqual(body,{hs_name:"Dental",hs_pipeline:hubspotProjectPipelineId,hs_pipeline_stage:hubspotProjectStageIds.Execution,hubspot_owner_id:"95",
    hs_target_due_date:"2026-12-31T00:00:00.000Z",business_line:"AIGC",aigc_project_id:"p1"});
  assert.match(t.calls[1],/ 30 40$/);
  const l=f.state.projectLinks[0];
  assert.deepEqual([l.external_project_id,l.sync_state,l.op_state],["6001","synced","applied"]);
  assert.equal(JSON.parse(String(l.raw_snapshot_json)).primaryCompanyId,"30");
  // A retry after a lost response finds the Project and claims it without a second POST.
  const g=queued(),u=transport({async findProjectByAigcId(id){u.calls.push("FIND "+id);return [created]}});
  await dispatchHubSpotProjectOps({db:g.db,config:s5,transport:u},"lease");
  assert.deepEqual(u.calls,["FIND p1"]);assert.equal(g.state.projectLinks[0].external_project_id,"6001");
  // Without a PM owner mapping nothing is sent.
  const h=queued(),v=transport();
  await dispatchHubSpotProjectOps({db:h.db,config:{...s5,ownerEmails:{"91":"sales@example.test"}},transport:v},"lease");
  assert.deepEqual([h.state.projectLinks[0].op_state,h.state.projectLinks[0].op_result_code],["blocked","CREATE_OWNER_UNMAPPED"]);
  assert.ok(!v.calls.some(c=>c.startsWith("POST")));
});

test("a task Ticket carries the language task key, PM owner, mapped duration and the Project's Primary company",async()=>{
  const f=fakeDb({projectLinks:[acceptedLink({released_ticket_ids:JSON.stringify(["9001"])})],tasks:[{id:"t-1",project_id:"p1",status:"制作中",language:"英语（美国）",language_code:"en-US",due_date:"2026-12-20",video_name:"Clinic intro",duration_seconds:45,aspect_ratio:"9:16"}]});
  const link={id:"tl",project_id:"p1",language_project_id:"t-1",client_id:"client"};
  assert.deepEqual(await taskTicket(f.c,config,link as never),{companyId:"22",externalProjectId:"5001",properties:{aigc_origin_key:"task:t-1",subject:"Dental · Clinic intro · 45s · 9:16 · 英语（美国）",
    hubspot_owner_id:"95",service_type:"video_generation",hs_pipeline:"31",hs_pipeline_stage:"4243065534",target_completion_date:"2026-12-20T00:00:00.000Z",aigc_language:"English",aigc_video_duration:"45s"}});
  f.state.tasks[0].duration_seconds=37;
  assert.equal(((await taskTicket(f.c,config,link as never)) as {properties:Row}).properties.aigc_video_duration,"Custom");
  assert.deepEqual(await taskTicket(f.c,{...config,ownerEmails:{}},link as never),{blocked:"CREATE_OWNER_UNMAPPED"});
  // A company outside the mapping (or a moved Project) is never used for a new Ticket.
  assert.deepEqual(await taskTicket(f.c,{...config,companyClients:{}},link as never),{blocked:"CREATE_COMPANY_UNKNOWN"});
  f.state.projectLinks[0].released_ticket_ids="[]";
  assert.deepEqual(await taskTicket(f.c,config,link as never),{blocked:"EXISTING_TICKETS_PENDING"});
  f.state.projectLinks[0].released_ticket_ids=JSON.stringify(["9001"]);
  f.state.projectLinks[0].sync_state="pending_review";
  assert.deepEqual(await taskTicket(f.c,config,link as never),{blocked:"CREATE_PROJECT_UNLINKED"});
});

test("releasing the existing-ticket gate needs the project's PM and the current revision, and is idempotent",async()=>{
  const link=acceptedLink({released_ticket_ids:"[]"});
  const f=fakeDb({projectLinks:[link]});
  const base=f.c.execute.bind(f.c);
  (f.c as unknown as Record<string,unknown>).execute=async(statement:string,args:unknown[]=[])=>{
    if(statement.startsWith("SELECT * FROM projects WHERE id=?") && statement.length<60) return [[{id:"p1",client_id:"client",status:"进行中",project_owner_email:"pm@example.test",revision:1}]];
    if(statement===sql.B06) return [[{id:"client",owner_email:"sales@example.test",revision:1}]];
    if(statement.startsWith("SELECT id,revision,video_id,status FROM language_projects")) return [[]];
    if(statement.startsWith("SELECT scope_id FROM business_deletion_locks")) return [[]];
    if(statement.startsWith("SELECT")&&statement.includes("accounts")) return [[{email:"pm@example.test",access_group:"project",status:"active",must_change_password:0,allowed:1,permission_key:"x"}]];
    // Round 7A, Codex review 4 (N02): no project here is linked many-to-one, and no create of one is open.
    if(statement===psql.P112 || statement===psql.P113) return [[]];
    return base(statement,args as never);
  };
  const actor={email:"pm@example.test",role:"project" as const,guards:[]};
  await assert.rejects(releaseExistingTickets(actor,"pl",{revision:1},f.db),/changed|409|Reload/i);
  const result=await releaseExistingTickets(actor,"pl",{revision:2},f.db);
  assert.deepEqual(result,{linkId:"pl",revision:3,released:["9001"]});
  assert.deepEqual(JSON.parse(String(f.state.projectLinks[0].released_ticket_ids)),["9001"]);
  assert.deepEqual(await releaseExistingTickets(actor,"pl",{revision:1},f.db),{linkId:"pl",revision:3,released:[]});
  await assert.rejects(releaseExistingTickets({...actor,role:"client"},"pl",{revision:3},f.db),/business authorization/i);
  await assert.rejects(releaseExistingTickets(actor,"pl",{revision:"3"},f.db));
  await assert.rejects(releaseExistingTickets({...actor,email:"other@example.test"},"pl",{revision:3},f.db));
});

test("round 3: a manual Ticket seen just before writing blocks completion, and a cancelled Project gets no new Ticket",async()=>{
  await assertWithdrawn(readyCompletion({},{origin:"hubspot",released_ticket_ids:"[]"}));
  // Completion: the live read before PATCH shows a new, unlinked Ticket 9555.
  const {f,t,run}=readyCompletion({async readProject(id){t.calls.push("GET "+id);return remoteProject("Execution",{ticketIds:["9001","9555"]})}});
  await run();
  assert.ok(!t.calls.some(c=>c.startsWith("PATCH")),"no completion write");
  assert.deepEqual([f.state.projectLinks[0].op_state,f.state.projectLinks[0].op_result_code],["blocked","COMPLETION_CHANGED"]);
  // Task Ticket: queued while Execution, the Project is Cancelled (or moved) by dispatch time.
  const g=fakeDb({projectLinks:[acceptedLink({released_ticket_ids:JSON.stringify(["9001"])})],tasks:[{id:"t-1",project_id:"p1",status:"制作中",language_code:"en-US",due_date:"2026-12-20",video_name:"V",duration_seconds:45}]});
  const link={id:"tl",project_id:"p1",language_project_id:"t-1",client_id:"client"};
  for(const live of [remoteProject("Cancelled"),remoteProject("Execution",{},{hs_pipeline:"2504432326"}),remoteProject("Execution",{primaryCompanyId:"77"})])
    assert.deepEqual(await taskTicket(g.c,config,link as never,live),{blocked:"CREATE_PROJECT_CHANGED"});
  assert.ok("properties" in await taskTicket(g.c,config,link as never,remoteProject("Execution",{ticketIds:["9001"]})));
});

test("round 4: a moved Ticket is outside its link's scope, and a disabled customer never gets a Project written",async()=>{
  const {ticketInLinkScope}=await import("../db/hubspot-integration.ts");
  const f=fakeDb({projectLinks:[acceptedLink()]});
  const link={client_id:"client",project_id:"p1"};
  assert.equal(await ticketInLinkScope(f.c,config,link as never,{primaryCompanyId:"22",projectIds:["5001"]}),true);
  assert.equal(await ticketInLinkScope(f.c,config,link as never,{primaryCompanyId:"22",projectIds:["5009"]}),false,"moved to another Project");
  assert.equal(await ticketInLinkScope(f.c,config,link as never,{primaryCompanyId:"22"}),false,"association unknown");
  assert.equal(await ticketInLinkScope(f.c,config,link as never,{primaryCompanyId:"77",projectIds:["5001"]}),false,"another company");
  const g=fakeDb({disabledClients:["client"],projectLinks:[{id:"pl",connection_id:"conn",external_project_id:null,origin:"aigc_origin",client_id:"client",project_id:"p1",sync_state:"outbox_pending",
    raw_snapshot_json:"{}",intake_flags_json:"[]",conflict_snapshot_json:null,op:"project_create",op_state:"pending",op_payload_json:JSON.stringify({projectId:"p1",target}),op_next_ms:now,op_attempts:0,op_dispatched_ms:null,revision:1}]});
  const t=transport();
  await dispatchHubSpotProjectOps({db:g.db,config:s5,transport:t},"lease");
  assert.deepEqual([g.state.projectLinks[0].op_state,g.state.projectLinks[0].op_result_code],["blocked","LOCAL_SCOPE_CHANGED"]);
  assert.ok(!t.calls.some(c=>c.startsWith("POST")));
});


test("review blocker 2: a queued book is never created for a customer, company or deal other than the one recorded",async()=>{
  const queued=(payload:Row={projectId:"p1",target})=>fakeDb({projectLinks:[{id:"pl",connection_id:"conn",external_project_id:null,origin:"aigc_origin",client_id:"client",project_id:"p1",sync_state:"outbox_pending",
    raw_snapshot_json:"{}",intake_flags_json:"[]",conflict_snapshot_json:null,op:"project_create",op_state:"pending",op_payload_json:JSON.stringify(payload),op_next_ms:now,op_attempts:0,op_dispatched_ms:null,revision:1}]});
  for(const change of [{deseretCompanyId:"88"},{deseretDealId:"99"},{deseretClientId:"other"}]) {
    const f=queued(),t=transport();
    await dispatchHubSpotProjectOps({db:f.db,config:{...s5,...change},transport:t},"lease");
    assert.deepEqual([f.state.projectLinks[0].op_state,f.state.projectLinks[0].op_result_code],["blocked","CREATE_TARGET_CHANGED"],JSON.stringify(change));
    assert.ok(!t.calls.some(c=>c.startsWith("POST")));
  }
  // Queued before targets were recorded: never sent.
  const old=queued({projectId:"p1"}),t=transport();
  await dispatchHubSpotProjectOps({db:old.db,config:s5,transport:t},"lease");
  assert.equal(old.state.projectLinks[0].op_result_code,"CREATE_TARGET_CHANGED");
  // The target is recorded when queued.
  const fresh=fakeDb({deseret:["p1"]});
  await enqueueHubSpotProjectWork({db:fresh.db,config:s5,transport:transport()},"lease");
  assert.deepEqual(JSON.parse(String(fresh.state.projectLinks[0].op_payload_json)),{projectId:"p1",target});
});

test("review blocker 3: a Ticket create still queued or of unknown outcome blocks Project completion",async()=>{
  const tasks=[{id:"t-1",project_id:"p1",status:"已交付"},{id:"t-2",project_id:"p1",status:"已交付"}];
  const origin=(extra:Row)=>({id:"o-2",connection_id:"conn",project_id:"p1",language_project_id:"t-2",external_object_id:null,raw_snapshot_json:"{}",sync_state:"synced",head_sequence_no:null,...extra});
  const covered={...closedTicket("1"),language_project_id:"t-1",external_object_id:"9001"};
  // Control: the other task delivered before any Ticket existed is covered by its delivery receipt.
  const control=fakeDb({tasks,ticketLinks:[covered,origin({})]});
  assert.equal((await projectCompletion(control.c,acceptedLink() as never,"Asia/Shanghai",["9001"])).ready,true);
  for(const pending of [{head_sequence_no:4,sync_state:"outbox_pending",openCreate:true},{head_sequence_no:4,sync_state:"pending_review",openCreate:true}]) {
    const f=fakeDb({tasks,ticketLinks:[covered,origin(pending)]});
    assert.deepEqual(await projectCompletion(f.c,acceptedLink() as never,"Asia/Shanghai",["9001"]),{ready:false,reason:"ticket_create_pending"},JSON.stringify(pending));
  }
  // Round 2 review: a create adjudicated as not applied leaves review flags but no open job; it no longer blocks completion.
  const adjudicated=fakeDb({tasks,ticketLinks:[covered,origin({sync_state:"pending_review"})]});
  assert.equal((await projectCompletion(adjudicated.c,acceptedLink() as never,"Asia/Shanghai",["9001"])).ready,true);
});

test("UAT guard: with a write allowlist only the listed AIGC projects are written",async()=>{
  const f=fakeDb({projectLinks:[acceptedLink({released_ticket_ids:JSON.stringify(["9001"])})],tasks:[{id:"t-1",project_id:"p1",status:"制作中"}]});
  assert.equal((await enqueueHubSpotProjectWork({db:f.db,config:{...config,writeProjectAllowlist:["p-uat"]},transport:transport()},"lease")).tickets,0);
  assert.equal((await enqueueHubSpotProjectWork({db:f.db,config:{...config,writeProjectAllowlist:["p1"]},transport:transport()},"lease")).tickets,1);
  const d=fakeDb({deseret:["p1"]});
  assert.equal((await enqueueHubSpotProjectWork({db:d.db,config:{...s5,writeProjectAllowlist:["p-uat"]},transport:transport()},"lease")).deseret,0);
  // Already queued work outside the list is stopped before sending.
  const q=fakeDb({projectLinks:[{id:"pl",connection_id:"conn",external_project_id:null,origin:"aigc_origin",client_id:"client",project_id:"p1",sync_state:"outbox_pending",
    raw_snapshot_json:"{}",intake_flags_json:"[]",conflict_snapshot_json:null,op:"project_create",op_state:"pending",op_payload_json:JSON.stringify({projectId:"p1",target}),op_next_ms:now,op_attempts:0,op_dispatched_ms:null,revision:1}]});
  const t=transport();
  await dispatchHubSpotProjectOps({db:q.db,config:{...s5,writeProjectAllowlist:["p-uat"]},transport:t},"lease");
  // It waits, recoverably, before being claimed: still pending, nothing checked or blocked.
  assert.deepEqual([q.state.projectLinks[0].op_state,q.state.projectLinks[0].op_result_code,q.state.projectLinks[0].op_attempts],["pending","WRITE_SCOPE_EXCLUDED",0]);
  assert.ok(Number(q.state.projectLinks[0].op_next_ms)>now);
  // With an allowlist the listed book is found directly, whatever else waits in the shared window.
  const listed=fakeDb({deseret:["p0","p1"]});
  assert.equal((await enqueueHubSpotProjectWork({db:listed.db,config:{...s5,writeProjectAllowlist:["p1"]},transport:transport()},"lease")).deseret,1);
  assert.equal(listed.state.projectLinks[0].project_id,"p1");
  assert.ok(!t.calls.some(c=>c.startsWith("POST")));
});

// Deseret Project creation (S5) fixtures.
const queuedCreate=(extra:Row={})=>fakeDb({projectLinks:[{id:"pl",connection_id:"conn",external_project_id:null,origin:"aigc_origin",client_id:"client",project_id:"p1",sync_state:"outbox_pending",
  raw_snapshot_json:"{}",intake_flags_json:"[]",conflict_snapshot_json:null,op:"project_create",op_state:"pending",op_payload_json:JSON.stringify({projectId:"p1",target}),op_next_ms:now,op_attempts:0,op_dispatched_ms:null,revision:1,...extra}]});
const createdDeseret=(id="6001",props:Row={},extra:Partial<HubSpotProject>={})=>remoteProject("Execution",{id,primaryCompanyId:"30",ticketIds:[],dealIds:["40"],...extra},
  {hs_name:"Dental",business_line:"AIGC",hubspot_owner_id:"95",hs_target_due_date:"2026-12-31",aigc_project_id:"p1",...props});

test("round 2 review: a Deseret book is never sent to a company mapped to another customer or into another pipeline",async()=>{
  const queued=()=>fakeDb({projectLinks:[{id:"pl",connection_id:"conn",external_project_id:null,origin:"aigc_origin",client_id:"client",project_id:"p1",sync_state:"outbox_pending",
    raw_snapshot_json:"{}",intake_flags_json:"[]",conflict_snapshot_json:null,op:"project_create",op_state:"pending",op_payload_json:JSON.stringify({projectId:"p1",target}),op_next_ms:now,op_attempts:0,op_dispatched_ms:null,revision:1}]});
  for(const change of [{companyClients:{"22":"client","30":"client-b"}},{projectPipelineId:"other-pipeline"}]) {
    const f=queued(),t=transport();
    await dispatchHubSpotProjectOps({db:f.db,config:{...s5,...change},transport:t},"lease");
    assert.deepEqual([f.state.projectLinks[0].op_state,f.state.projectLinks[0].op_result_code],["blocked","CREATE_TARGET_CHANGED"],JSON.stringify(change));
    assert.ok(!t.calls.some(c=>c.startsWith("POST")));
  }
  const mapped=fakeDb({deseret:["p1"]});
  assert.equal((await enqueueHubSpotProjectWork({db:mapped.db,config:{...s5,companyClients:{"30":"client-b"}},transport:transport()},"lease")).deseret,0);
});

test("round 4 review: S4 never takes a Partially Accepted or unstated close as evidence",async()=>{
  const tasks=[{id:"t-1",project_id:"p1",status:"已交付"}];
  for(const status of ["Partially Accepted",null]) {
    const ticket={...closedTicket("1"),language_project_id:"t-1",external_object_id:"9001",
      raw_snapshot_json:JSON.stringify({properties:{hs_pipeline_stage:hubspotStageIds.Completed,acceptance_status:status,actual_completion_date:"2026-12-08T00:00:00.000Z"}})};
    const f=fakeDb({tasks,ticketLinks:[ticket]});
    assert.deepEqual(await projectCompletion(f.c,acceptedLink() as never,"Asia/Shanghai",["9001"]),{ready:false,reason:"acceptance_unverified"},String(status));
  }
});

test("S5 immediate commit and reconciliation recheck that the customer still owns the company and the local project",async()=>{
  // The local project changes customer while the readback runs: nothing is claimed, the outcome stays unknown.
  let finds=0;
  const f=queuedCreate(),t=transport({async findProjectByAigcId(id){t.calls.push("FIND "+id);if(finds++>0) f.state.projects[0].client_id="client-b";return finds>1?[createdDeseret()]:[]}});
  await dispatchHubSpotProjectOps({db:f.db,config:s5,transport:t},"lease");
  assert.deepEqual([f.state.projectLinks[0].op_state,f.state.projectLinks[0].external_project_id],["uncertain",null]);
  // Reconciliation: the company was mapped to another customer meanwhile; the Project is not claimed and backs off.
  const g=queuedCreate({op_state:"uncertain",op_dispatched_ms:now,op_next_ms:now,op_attempts:1}),u=transport({async findProjectByAigcId(){return [createdDeseret()]}});
  await dispatchHubSpotProjectOps({db:g.db,config:{...s5,companyClients:{"22":"client","30":"client-b"}},transport:u},"lease");
  assert.deepEqual([g.state.projectLinks[0].op_state,g.state.projectLinks[0].external_project_id],["uncertain",null]);
  assert.ok(Number(g.state.projectLinks[0].op_next_ms)>now);
  // Once the mapping is back, the same Project is proven by its own key and claimed.
  await dispatchHubSpotProjectOps({db:g.db,config:s5,transport:u},"lease");
  assert.equal(g.state.projectLinks[0].external_project_id,"6001");
});

test("S4: a Ticket still awaiting receipt verification blocks completion even after it left the Project",async()=>{
  const tasks=[{id:"t-1",project_id:"p1",status:"已交付"},{id:"t-2",project_id:"p1",status:"已交付"}];
  const covered={...closedTicket("1"),language_project_id:"t-1",external_object_id:"9001"};
  const moved={...closedTicket("2"),language_project_id:"t-2",external_object_id:"9002",sync_state:"pending_review",intake_flags_json:JSON.stringify(["verify_completion_receipt"])};
  const f=fakeDb({tasks,ticketLinks:[covered,moved]});
  assert.deepEqual(await projectCompletion(f.c,acceptedLink() as never,"Asia/Shanghai",["9001"]),{ready:false,reason:"tickets_open"});
});

test("S5: the Project ID HubSpot returned is kept, and reconciliation claims only that Project",async()=>{
  // The POST returns 6001 but the immediate key lookup does not see it yet: unknown outcome, 6001 kept.
  const f=queuedCreate(),t=transport({async findProjectByAigcId(id){t.calls.push("FIND "+id);return []}});
  await dispatchHubSpotProjectOps({db:f.db,config:s5,transport:t},"lease");
  const l=f.state.projectLinks[0];
  assert.deepEqual([l.op_state,l.external_project_id,JSON.parse(String(l.op_payload_json)).resultId],["uncertain",null,"6001"]);
  // Another Project carrying the same key is never claimed in its place.
  const other=transport({async findProjectByAigcId(){return [createdDeseret("6111")]}});
  await dispatchHubSpotProjectOps({db:f.db,config:s5,transport:other},"lease");
  assert.deepEqual([f.state.projectLinks[0].op_state,f.state.projectLinks[0].external_project_id],["uncertain",null]);
  const same=transport({async findProjectByAigcId(){return [createdDeseret("6001")]}});
  await dispatchHubSpotProjectOps({db:f.db,config:s5,transport:same},"lease");
  assert.deepEqual([f.state.projectLinks[0].op_state,f.state.projectLinks[0].external_project_id],["applied","6001"]);
});

test("a bound Ticket's merged alias is neither pending nor releasable",async()=>{
  // The Project snapshot still lists 99, the ID merged into the bound Ticket 9001.
  const snapshot=JSON.stringify({...JSON.parse(projectSnapshot("Execution")),ticketIds:["9001","99"]});
  const f=fakeDb({projectLinks:[acceptedLink({raw_snapshot_json:snapshot})],ticketLinks:[{...closedTicket("1"),external_object_id:"9001",aliases:["9001","99"]}]});
  assert.deepEqual(await pendingProjectTickets(f.c,f.state.projectLinks[0] as never),[]);
});

test("plan v2 §4.1: a Project completed in AIGC without a company mapping gets its task Tickets under the confirmed company and Project",async()=>{
  const unmapped:HubSpotConfig={...config,companyClients:{}};
  const confirmed={client_source:"project",confirmed_company_id:"22",client_id:"client"};
  const task={id:"t-1",project_id:"p1",status:"制作中",language:"英语（美国）",language_code:"en-US",due_date:"2026-12-20",video_name:"Clinic intro",duration_seconds:45};
  const f=fakeDb({projectLinks:[acceptedLink({released_ticket_ids:JSON.stringify(["9001"]),...confirmed})],tasks:[task]});
  const link={id:"tl",project_id:"p1",language_project_id:"t-1",client_id:"client"};
  const ticket=await taskTicket(f.c,unmapped,link as never);
  assert.ok("properties" in ticket,JSON.stringify(ticket));
  assert.deepEqual({company:ticket.companyId,project:ticket.externalProjectId},{company:"22",project:"5001"});
  // The confirmation is for company 22 only: a Project now under another company gets no Ticket.
  f.state.projectLinks[0].confirmed_company_id="23";
  assert.deepEqual(await taskTicket(f.c,unmapped,link as never),{blocked:"CREATE_COMPANY_UNKNOWN"});
  // Nor does a task of another customer.
  f.state.projectLinks[0].confirmed_company_id="22";
  assert.deepEqual(await taskTicket(f.c,unmapped,{...link,client_id:"other"} as never),{blocked:"CREATE_COMPANY_UNKNOWN"});
  // The cycle queues the Ticket for the confirmed Project as it does for a mapped one.
  const g=fakeDb({projectLinks:[acceptedLink(confirmed)],tasks:[{id:"t-1",project_id:"p1",status:"制作中"}],ticketLinks:[{...closedTicket("3"),external_object_id:"9001"}]});
  assert.equal((await enqueueHubSpotProjectWork({db:g.db,config:unmapped,transport:transport()},"lease")).tickets,1);
  const h=fakeDb({projectLinks:[acceptedLink()],tasks:[{id:"t-1",project_id:"p1",status:"制作中"}],ticketLinks:[{...closedTicket("3"),external_object_id:"9001"}]});
  assert.equal((await enqueueHubSpotProjectWork({db:h.db,config:unmapped,transport:transport()},"lease")).tickets,0,"no mapping and no confirmation");
});

// Iteration A (2026-12-10): an AIGC-side write wakes the sync shortly after the transaction instead of waiting for the poll.
test("a queued HubSpot write wakes the sync once, after a short delay; nothing queued wakes nothing",async()=>{
  const {setHubSpotOutboundWaker,hintHubSpotOutbound,HUBSPOT_WAKE_DELAY_MS}=await import("../db/hubspot-integration.ts");
  test.mock.timers.enable({apis:["setTimeout"]});
  let woken=0;
  try {
    setHubSpotOutboundWaker(()=>{woken++;});
    const tasks=[{id:"t-1",project_id:"p1",status:"制作中"}];
    const gated=fakeDb({projectLinks:[acceptedLink({intake_flags_json:JSON.stringify(["existing_tickets_pending"])})],tasks});
    await enqueueHubSpotProjectWork({db:gated.db,config,transport:transport()},"lease");
    test.mock.timers.tick(HUBSPOT_WAKE_DELAY_MS);
    assert.equal(woken,0,"nothing queued");
    const released=fakeDb({projectLinks:[acceptedLink()],tasks,ticketLinks:[{...closedTicket("3"),external_object_id:"9001"}]});
    assert.equal((await enqueueHubSpotProjectWork({db:released.db,config,transport:transport()},"lease")).tickets,1);
    test.mock.timers.tick(HUBSPOT_WAKE_DELAY_MS-1);
    assert.equal(woken,0,"waits for the enclosing transaction to commit");
    test.mock.timers.tick(1);
    assert.equal(woken,1);
    hintHubSpotOutbound();hintHubSpotOutbound();
    test.mock.timers.tick(HUBSPOT_WAKE_DELAY_MS);
    assert.equal(woken,2,"several writes in one moment wake once");
    setHubSpotOutboundWaker(()=>{throw Error("sync unavailable");});
    hintHubSpotOutbound();
    assert.doesNotThrow(()=>test.mock.timers.tick(HUBSPOT_WAKE_DELAY_MS),"a failed wake never reaches the business write");
    setHubSpotOutboundWaker(null);
    hintHubSpotOutbound();
    test.mock.timers.tick(HUBSPOT_WAKE_DELAY_MS);
    assert.equal(woken,2,"no sync service, no wake");
  } finally {setHubSpotOutboundWaker(null);test.mock.timers.reset();}
});

// Iteration A (2026-12-10): one subject rule for S3 Tickets and the acceptance preview — "project · video · 45s · 9:16 · language".
test("task Ticket subjects carry the version (duration, aspect) and leave out repeats, pending and missing values",async()=>{
  const {hubspotTicketSubject:subject,hubspotTicketLanguage}=await import("../lib/hubspot-ticket-subject.ts");
  const t=(projectName:string,videoName:string,durationSeconds:unknown,aspectRatio:unknown,language="English (US)")=>subject({projectName,videoName,durationSeconds,aspectRatio,language});
  assert.equal(t("Dental","Clinic intro",45,"16:9"),"Dental · Clinic intro · 45s · 16:9 · English (US)");
  assert.equal(t("FITMI 品牌短片","FITMI 品牌短片",60,"1:1"),"FITMI 品牌短片 · 60s · 1:1 · English (US)","a video repeating the project name");
  assert.equal(t("Wright, Jason. Dear Missionary · DB-c51510d6981e","Wright, Jason. Dear Missionary",180,"9:16"),
    "Wright, Jason. Dear Missionary · DB-c51510d6981e · 180s · 9:16 · English (US)","a Deseret book: the video repeats the title part");
  assert.equal(t("Brand  Film","brand film ",null,""),"Brand  Film · English (US)","case and spacing ignored; missing values left out");
  assert.equal(t("P","Trailer",undefined,"pending"),"P · Trailer · English (US)","pending aspect and missing duration are left out");
  assert.equal(t("P","Trailer","","16 : 9"),"P · Trailer · 16:9 · English (US)","a spaced ratio is normalised");
  assert.equal(t("P","Trailer",0,"0:9"),"P · Trailer · English (US)","zero values are not versions");
  assert.equal(t("P","Trailer",45.5,"x"),"P · Trailer · English (US)","non-integer seconds and invalid ratios are left out");
  assert.equal(t("Direct Messages","Direct Messages-45s",45,"16:9"),"Direct Messages · Direct Messages-45s · 16:9 · English (US)","the name already says 45s");
  assert.equal(t("Spot 9：16","Spot cut",30,"9:16"),"Spot 9：16 · Spot cut · 30s · English (US)","the name already says 9:16");
  assert.equal(t("Promo","Promo 45 秒版",45,"9:16"),"Promo · Promo 45 秒版 · 9:16 · English (US)","45 秒 counts as the duration");
  assert.equal(t("Promo","145s cut",45,"16:9"),"Promo · 145s cut · 45s · 16:9 · English (US)","145s is not 45s");
  assert.equal(t("Brand Film Part 2","Brand Film",30,"16:9"),"Brand Film Part 2 · Brand Film · 30s · 16:9 · English (US)","a prefix alone is not a repeat");
  assert.equal(t("x".repeat(300),"v",15,"1:1").length,255);
  assert.equal(hubspotTicketLanguage("en-US"),"English (US)");assert.equal(hubspotTicketLanguage("en-GB"),"English");assert.equal(hubspotTicketLanguage("xx"),"xx");
});

// Iteration A (2026-12-10): a task gets its HubSpot Ticket once people are assigned and production starts, not at acceptance.
test("S3 waits for production: unassigned tasks get no Ticket, and a started one carries its start day",async()=>{
  assert.match(psql.P17,/'待分配','待补充资料'/);assert.match(psql.P35,/'待分配','待补充资料'/);
  const ticket={...closedTicket("3"),external_object_id:"9001"};
  const waiting=fakeDb({projectLinks:[acceptedLink()],tasks:[{id:"t-1",project_id:"p1",status:"待分配"},{id:"t-2",project_id:"p1",status:"待补充资料"}],ticketLinks:[ticket]});
  assert.equal((await enqueueHubSpotProjectWork({db:waiting.db,config,transport:transport()},"lease")).tickets,0,"accepted but not assigned");
  const started=fakeDb({projectLinks:[acceptedLink()],tasks:[{id:"t-1",project_id:"p1",status:"制作中"},{id:"t-2",project_id:"p1",status:"待分配"}],ticketLinks:[ticket]});
  assert.equal((await enqueueHubSpotProjectWork({db:started.db,config,transport:transport()},"lease")).tickets,1);
  assert.deepEqual(started.state.enqueued.map(args=>args[1]),["create:task:t-1"]);
  // The Ticket carries the start day in HubSpot's Start Date format; none (or an invalid value) leaves the field out.
  const link={id:"tl",project_id:"p1",language_project_id:"t-1",client_id:"client"};
  const task={id:"t-1",project_id:"p1",status:"制作中",language:"English (US)",language_code:"en-US",due_date:"2026-12-20",video_name:"Clinic intro",duration_seconds:45,aspect_ratio:"16:9"};
  const props=async(patch:Row)=>((await taskTicket(fakeDb({projectLinks:[acceptedLink({released_ticket_ids:JSON.stringify(["9001"])})],tasks:[{...task,...patch}]}).c,config,link as never)) as {properties?:Row;blocked?:string});
  assert.equal((await props({production_start_date:"2026-12-08"})).properties?.aigc_start_date,"2026-12-08T00:00:00.000Z");
  assert.equal(Object.hasOwn((await props({})).properties!,"aigc_start_date"),false);
  assert.equal(Object.hasOwn((await props({production_start_date:"2026-02-30"})).properties!,"aigc_start_date"),false);
  // A queued create whose task went back to unassigned is not sent.
  assert.deepEqual(await props({status:"待分配"}),{blocked:"CREATE_TASK_UNAVAILABLE"});
});

// Iteration A (2026-12-10): a Project accepted before its videos are split has no task: nothing to create, nothing to complete.
test("an empty accepted project gets no Ticket and is never completed; tasks added later follow the usual rule",async()=>{
  const released=acceptedLink({released_ticket_ids:JSON.stringify(["9001","902","903"]),raw_snapshot_json:memberSnapshot});
  const empty=fakeDb({projectLinks:[acceptedLink()],tasks:[]});
  const work=await enqueueHubSpotProjectWork({db:empty.db,config,transport:transport()},"lease");
  assert.deepEqual([work.tickets,work.completions],[0,0]);
  assert.deepEqual(await projectCompletion(empty.c,released as never,"Asia/Shanghai"),{ready:false,reason:"no_tasks"});
  // Videos added inside the project: still nothing while unassigned, one Ticket per task once production starts.
  const ticket={...closedTicket("3"),external_object_id:"9001"};
  const planned=fakeDb({projectLinks:[acceptedLink()],tasks:[{id:"t-1",project_id:"p1",status:"待分配"},{id:"t-2",project_id:"p1",status:"待分配"}],ticketLinks:[ticket]});
  assert.equal((await enqueueHubSpotProjectWork({db:planned.db,config,transport:transport()},"lease")).tickets,0);
  const started=fakeDb({projectLinks:[acceptedLink()],tasks:[{id:"t-1",project_id:"p1",status:"制作中"},{id:"t-2",project_id:"p1",status:"制作中"}],ticketLinks:[ticket]});
  assert.equal((await enqueueHubSpotProjectWork({db:started.db,config,transport:transport()},"lease")).tickets,2);
  assert.deepEqual(started.state.enqueued.map(args=>args[1]),["create:task:t-1","create:task:t-2"]);
  // Two specs of one video: two Tickets under the same HubSpot Project, each with its own subject and no repeated ratio.
  const link={id:"tl",project_id:"p1",language_project_id:"t-1",client_id:"client"};
  const base={project_id:"p1",status:"制作中",language:"English (US)",language_code:"en-US",due_date:"2026-12-20",duration_seconds:60,production_start_date:"2026-12-10"};
  const specs=fakeDb({projectLinks:[acceptedLink({released_ticket_ids:JSON.stringify(["9001"])})],
    tasks:[{...base,id:"t-1",video_name:"主片 16:9",aspect_ratio:"16:9"},{...base,id:"t-2",video_name:"主片 4:3",aspect_ratio:"4:3"}]});
  const created=[] as {properties:Row;externalProjectId:string}[];
  for(const id of ["t-1","t-2"]) created.push(await taskTicket(specs.c,config,{...link,language_project_id:id} as never) as never);
  assert.deepEqual(created.map(item=>item.properties.subject),["Dental · 主片 16:9 · 60s · English (US)","Dental · 主片 4:3 · 60s · English (US)"]);
  assert.deepEqual(created.map(item=>item.properties.aigc_start_date),["2026-12-10T00:00:00.000Z","2026-12-10T00:00:00.000Z"]);
  assert.deepEqual(created.map(item=>item.externalProjectId),["5001","5001"],"both Tickets belong to the same HubSpot Project");
  assert.deepEqual(created.map(item=>item.properties.aigc_origin_key),["task:t-1","task:t-2"]);
});

test("S4 never completes a Project while a task is still waiting for assignment",async()=>{
  const released=acceptedLink({released_ticket_ids:JSON.stringify(["9001","902","903"]),raw_snapshot_json:memberSnapshot});
  const f=fakeDb({tasks:[{id:"t-1",project_id:"p1",status:"已交付"},{id:"t-2",project_id:"p1",status:"待分配"}],ticketLinks:[closedTicket("1","2026-12-05")]});
  assert.deepEqual(await projectCompletion(f.c,released as never,"Asia/Shanghai"),{ready:false,reason:"tasks_open"});
});
