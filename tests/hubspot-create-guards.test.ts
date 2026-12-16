// D-SYNC-1 S3 create guards (spec §9.16 record): write allowlist, exact target, occupied IDs, local scope at commit,
// Completed claims held for receipt verification, and a returned ID never replaced. Unique-key identity only.
import test from "node:test";
import assert from "node:assert/strict";
import type {PoolConnection} from "mysql2/promise";
import {hubspotSql as sql} from "../db/hubspot-sql.ts";
import {hubspotProjectSql as psql} from "../db/hubspot-project-sql.ts";
import type {HubSpotConfig,HubSpotTicket} from "../db/hubspot-integration.ts";
import type {HubSpotProject} from "../db/hubspot-project.ts";
import {dispatchHubSpotHead,reconcileLink,taskTicket,type HubSpotTransport} from "../runtime/hubspot-jobs.ts";
import {ticketInLinkScope} from "../db/hubspot-integration.ts";
import {isUniqueValueConflict,readHubSpotConfig} from "../runtime/hubspot-transport.ts";
import {hubspotProjectPipelineId,hubspotProjectStageIds,hubspotStageIds} from "../lib/hubspot-contract.ts";

type Row=Record<string,unknown>;
const now=Date.parse("2026-12-10T00:00:00.000Z");
const config:HubSpotConfig={portalId:"700",pipelineId:"31",timeZone:"Asia/Shanghai",companyClients:{"22":"client"},ownerEmails:{"95":"pm"},integrationSourceId:"source",
  intakeUnit:"project",projectPipelineId:hubspotProjectPipelineId,createEnabled:true,uniqueRequestPropertyVerified:true};
const target={companyId:"22",externalProjectId:"5001"};
function remoteTicket(id="777",props:Row={}):HubSpotTicket {
  return {id,portalId:"700",archived:false,primaryCompanyId:"22",projectIds:["5001"],properties:{aigc_origin_key:"task:t-1",subject:"Dental · Clinic intro · 英语（美国）",
    hubspot_owner_id:"95",service_type:"video_generation",hs_pipeline:"31",hs_pipeline_stage:"4243065534",target_completion_date:"2026-12-20",aigc_language:"English",
    aigc_video_duration:"45s",hs_lastmodifieddate:new Date(now+2000).toISOString(),hs_merged_object_ids:"",...props as Record<string,string|null>}};
}
const liveProject=():HubSpotProject=>({id:"5001",portalId:"700",archived:false,primaryCompanyId:"22",ticketIds:[],properties:{hs_name:"Dental",
  hs_pipeline:hubspotProjectPipelineId,hs_pipeline_stage:hubspotProjectStageIds.Execution,hs_lastmodifieddate:"2026-12-09T00:00:00.000Z"}});
interface Options {uncertain?:{remoteId?:string|null};released?:string[];holders?:Record<string,string>;conflict?:string;linkState?:string;projectClient?:string;
  /** The state of the shared HubSpot Project the project is linked to, read each time it is asked for. */ sharedState?:()=>string;
  /** Its flags. */ sharedFlags?:string[]}
/** One task-origin link and its create job, with the guarded-update semantics of J03/J04/P43/J05/J10/J11/L06/L11. */
function harness(opts:Options & {shared?:boolean;conflictAt?:number;confirmed?:string;projectId?:string}={}) {
  const conn={id:"conn",mode:"controlled_bidirectional",portal_id:"700",pipeline_id:"31",outbound_milestones:1,lease_owner:"o",lease_until_ms:now+60000};
  const review=Boolean(opts.uncertain);
  const link:Row={id:"link",connection_id:"conn",request_id:null,client_id:"client",project_id:"p1",language_project_id:"t-1",external_object_id:null,binding_mode:"aigc_origin",
    sync_state:opts.linkState ?? (review?"pending_review":"outbox_pending"),intake_flags_json:review?'["REMOTE_OUTCOME_UNKNOWN"]':"[]",head_sequence_no:1,raw_snapshot_json:"{}",
    conflict_snapshot_json:opts.conflict ?? (review?JSON.stringify({writeOnly:true,writeResult:"REMOTE_OUTCOME_UNKNOWN"}):null),revision:1,last_outbound_hash:null};
  const job:Row={sequence_no:1,link_id:"link",idempotency_key:"create:task:t-1",operation:"create",expected_revision:1,attempts:review?1:0,next_ms:now,
    result_code:review?"REMOTE_OUTCOME_UNKNOWN":null,remote_object_id:opts.uncertain?.remoteId??null,state:review?"uncertain":"pending",dispatched_ms:review?now:null,
    payload_json:JSON.stringify({requestId:"task:t-1",projectId:"p1",languageProjectId:"t-1",...(opts.shared?{sharedProjectLinkId:"many"}:{}),...(review?{target}:{})})};
  const project={id:"p1",client_id:"client",name:"Dental",status:"进行中",project_owner_email:"pm"};
  const task={id:"t-1",project_id:"p1",status:"制作中",language:"英语（美国）",language_code:"en-US",due_date:"2026-12-20",video_name:"Clinic intro",duration_seconds:45};
  const projectLink={id:"pl",project_id:"p1",external_project_id:"5001",sync_state:"synced",raw_snapshot_json:JSON.stringify({primaryCompanyId:"22",ticketIds:[]}),released_ticket_ids:JSON.stringify(opts.released??[])};
  const projectId=opts.projectId??"p1";
  project.id=projectId;
  task.project_id=link.project_id=projectId;
  const ledger={...projectLink,project_id:projectId,client_id:"client",connection_id:"conn",confirmed_company_id:opts.confirmed,binding_model:"exclusive"};
  const shared={...ledger,id:"many",binding_model:"shared",project_id:null,confirmed_company_id:opts.confirmed??"22",raw_snapshot_json:JSON.stringify(liveProject())};
  const writes:string[]=[];
  let reads=0,withdrawn=false;
  const c={async query(){return [[]]},async execute(statement:string,args:unknown[]=[]) {
    const ok=(n=1)=>[{affectedRows:n}];
    if(statement===sql.C01) return [[conn]];
    if(statement===sql.K01) return [[{now_ms:now}]];
    if(statement===sql.J03) return [["pending","retry"].includes(String(job.state)) && Number(job.next_ms)<=now ? [{...job}] : []];
    if(statement===sql.J02) return [withdrawn ? [] : [{...job}]];
    if(statement===sql.J10) return [job.state==="uncertain" ? [{...job}] : []];
    if(statement===sql.L02) return [args[0]==="link" && !withdrawn ? [{...link}] : []];
    if(statement===psql.P43) return [Object.entries(opts.holders??{}).filter(([,id])=>id===args[0]).map(([seq]):Row=>({sequence_no:seq}))];
    if(statement===sql.B06) return [[{id:"client",owner_email:"sales",status:"Active"}]];
    // The local project as it is at that moment (it may move to another customer while HubSpot is read).
    if(statement===sql.B07) return [[{...project,client_id:opts.projectClient ?? project.client_id}]];
    if(statement===sql.B08) return [[{id:"t-1"}]];
    if(statement===psql.P29) return [[task]];
    if(statement===psql.P69) reads++;
    if(statement===psql.P69 || statement===psql.P70) return [args[0]===projectId && (opts.shared || reads===opts.conflictAt)?
      [{project_id:projectId,project_link_id:shared.id,connection_id:"conn",auto_ticket:1}]:[]];
    if(statement===psql.P104) return [opts.shared && args[3]===shared.id ? [task]:[]];
    if(statement===psql.P14 || statement===psql.P71) return [!opts.shared && args[0]===projectId?[ledger]:[]];
    if(statement===psql.P06 || statement===psql.P72) return [args[0]===shared.id?[{...shared,sync_state:opts.sharedState?.() ?? shared.sync_state,...(opts.sharedFlags ? {intake_flags_json:JSON.stringify(opts.sharedFlags)} : {})}]:[]];
    if(statement.startsWith("SELECT")) return [[]];
    writes.push(statement);
    if(statement===sql.J04) {if(job.dispatched_ms==null) Object.assign(job,{state:"running",lease_owner:args[0],lease_until_ms:args[1],attempts:Number(job.attempts)+1}); else job.state="uncertain"}
    if(statement===psql.P45) {if(job.dispatched_ms!=null) return ok(0);Object.assign(job,{next_ms:args[0],result_code:"WRITE_SCOPE_EXCLUDED"})}
    if(statement===psql.P78) {if(job.dispatched_ms!=null || !["pending","retry"].includes(String(job.state))) return ok(0);Object.assign(job,{next_ms:args[0],result_code:args[1]})}
    if(statement===psql.P42) Object.assign(job,{dispatched_ms:args[0],payload_json:JSON.stringify({...JSON.parse(String(job.payload_json)),target:JSON.parse(String(args[2]))})});
    if(statement===psql.P82) {if(job.state!=="running" || job.lease_owner!==args[2] || job.dispatched_ms!=null) return ok(0);
      Object.assign(job,{state:"retry",result_code:"PROJECT_ON_HOLD",next_ms:args[0],lease_owner:null,lease_until_ms:null,attempts:Math.max(Number(job.attempts)-1,0)})}
    if(statement===sql.J05) {if(job.state!=="running") return ok(0);Object.assign(job,{state:args[0],result_code:args[1],remote_object_id:args[2]??job.remote_object_id})}
    if(statement===sql.J11) {if(job.state!=="uncertain" || job.dispatched_ms!==args[5]) return ok(0);Object.assign(job,{state:args[0],result_code:args[2],remote_object_id:args[1]??job.remote_object_id})}
    if(statement===sql.L06 && args.at(-2)==="link") Object.assign(link,{external_object_id:args[0],sync_state:args[6],conflict_snapshot_json:args[9],intake_flags_json:args[10],last_outbound_hash:args[12],revision:Number(link.revision)+1});
    if(statement===sql.L11 && args[2]==="link") Object.assign(link,{head_sequence_no:args[0],sync_state:args[1]});
    return ok();
  }} as unknown as PoolConnection;
  return {job,link,writes,project,c,reads:()=>reads,/** The link and its job are removed, as taking the project off its HubSpot Project does. */withdraw:()=>{withdrawn=true},setProjectClient:(id:string)=>{opts.projectClient=id},db:{transaction:<T>(fn:(conn:PoolConnection)=>Promise<T>)=>fn(c)}};
}
function transport(readback:HubSpotTicket|null,extra:Partial<HubSpotTransport>={}):HubSpotTransport&{calls:string[]} {
  const calls:string[]=[];
  return {calls,async page(){throw Error("unused")},async complete(){throw Error("unexpected PATCH")},
    async read(id){calls.push("GET "+id);if(!readback || readback.id!==id) throw Object.assign(Error("not found"),{status:404});return readback},
    async readProject(id){calls.push("PROJECT "+id);return liveProject()},
    async prepareCreate(){calls.push("PREPARE")},
    async findByRequestId(){calls.push("FIND");return []},
    async create(properties,_signal,company,projectId){calls.push("POST "+JSON.stringify(properties)+" "+company+" "+projectId);return {id:"777"}},...extra};
}

test("Ticket scope rejects a conflict and still checks confirmed company and membership for healthy projects",async()=>{
  const bad=harness({conflictAt:1});
  assert.equal(await ticketInLinkScope(bad.c,config,bad.link as never,remoteTicket()),false);
  assert.deepEqual(bad.writes,[]);
  for(const shared of [true,false]) {
    const good=harness({shared,confirmed:"22",projectId:"healthy"});
    const check=(ticket:HubSpotTicket)=>ticketInLinkScope(good.c,{...config,companyClients:{}},good.link as never,ticket);
    assert.equal(await check(remoteTicket()),true);
    assert.equal(await check({...remoteTicket(),projectIds:["5002"]}),false);
    assert.equal(await check({...remoteTicket(),primaryCompanyId:"23"}),false);
  }
  const broken={async execute(){throw Error("database unavailable")}} as unknown as PoolConnection;
  await assert.rejects(ticketInLinkScope(broken,config,bad.link as never,remoteTicket()),/database unavailable/);
});

test("taskTicket checks the shared switch and scope conflicts before evaluating the pending Ticket gate",async()=>{
  for(const opts of [{shared:true},{conflictAt:1}]) {
    const h=harness(opts);
    assert.deepEqual(await taskTicket(h.c,config,h.link as never),{blocked:opts.shared?"FEATURE_DISABLED":"CREATE_PROJECT_UNLINKED"});
  }
});

test("task dispatch waits without reading when shared creation is disabled",async()=>{
  const h=harness({shared:true}),t=transport(null);
  await dispatchHubSpotHead({db:h.db,config,transport:t},"o");
  assert.deepEqual(t.calls,[]);
  assert.deepEqual([h.job.result_code,h.job.attempts,h.link.sync_state],["FEATURE_DISABLED",0,"outbox_pending"]);
});

test("lookup checks confirmed company, Project association and released aliases through either ledger shape",async()=>{
  for(const shared of [true,false]) for(const reason of ["ok","company","project","released"]) {
    const h=harness({shared,confirmed:reason==="company"?"23":"22",released:reason==="released"?["555"]:[]});
    const ticket={...remoteTicket("777",{hs_merged_object_ids:"555"}),projectIds:[reason==="project"?"5009":"5001"]};
    const t=transport(null,{async findByRequestId(){return [ticket]}});
    await dispatchHubSpotHead({db:h.db,config:{...config,companyClients:{},sharedTicketEnabled:shared},transport:t},"o");
    assert.deepEqual([h.job.result_code,h.link.external_object_id],reason==="ok"?["ALREADY_CREATED","777"]:["CREATE_ID_CONFLICT",null]);
    assert.ok(!t.calls.some(call=>call.startsWith("POST")));
  }
});

// The scope is read when the job is claimed (is its shared Project on hold?), at preflight, again for the on-hold check
// under lock, and then: with a lookup match at company, membership and release in order; with no match at taskTicket.
// Round 3 added the two on-hold reads, so each later site is two reads further on than in round 2. A conflict at preflight
// is followed by the on-hold read under lock (the third read) before the job is reported as a failed read.
for(const [site,conflictAt,reads,lookup,code] of [
  ["preflight",2,3,false,"PREFLIGHT_READ_FAILED"],["companyMatches",4,4,true,"CREATE_ID_CONFLICT"],
  ["taskTicket",4,4,false,"CREATE_PROJECT_UNLINKED"],["assertRemoteIdentity",5,5,true,"CREATE_ID_CONFLICT"],
  ["occupiedElsewhere",6,6,true,"CREATE_ID_CONFLICT"],
] as const) test("dispatch isolates a scope conflict at "+site+" and processes the next head",async()=>{
  const bad=harness({conflictAt}),good=harness({projectId:"healthy"});
  const db={transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>(bad.job.state==="pending" || bad.job.state==="running"?bad:good).db.transaction(fn)};
  const t=transport(remoteTicket(),{async findByRequestId(){return lookup && bad.job.state==="running"?[remoteTicket()]:[]}});
  const opts={db,config,transport:t};
  assert.equal(await dispatchHubSpotHead(opts,"o"),true);
  assert.equal(bad.job.result_code,code);
  assert.equal(bad.reads(),reads);
  assert.equal(bad.link.external_object_id,null);
  assert.ok(!t.calls.some(call=>call.startsWith("POST")));
  assert.equal(await dispatchHubSpotHead(opts,"o"),true);
  assert.equal(good.job.result_code,"APPLIED_VERIFIED");
  assert.equal(t.calls.filter(call=>call.startsWith("POST")).length,1);
});

test("a scope conflict seen only by an on-hold check neither holds nor blocks the job",async()=>{
  for(const conflictAt of [1,3]) {
    const h=harness({conflictAt}),t=transport(remoteTicket());
    await dispatchHubSpotHead({db:h.db,config,transport:t},"o");
    assert.deepEqual([h.job.state,h.job.result_code],["applied","APPLIED_VERIFIED"]);
  }
});

test("Spec §5: while a shared HubSpot Project waits for a person, unsent Ticket writes of its projects wait too",async()=>{
  const enabled={...config,sharedTicketEnabled:true};
  // On hold when the job is claimed: nothing is read from HubSpot, no attempt is used, nothing goes to review.
  for(const state of ["pending_review","paused_recycled"]) {
    let hold=state;
    const h=harness({shared:true,sharedState:()=>hold}),t=transport(remoteTicket());
    assert.equal(await dispatchHubSpotHead({db:h.db,config:enabled,transport:t},"o"),true);
    assert.deepEqual(t.calls,[]);
    assert.deepEqual([h.job.state,h.job.result_code,h.job.attempts,h.link.sync_state,h.link.conflict_snapshot_json],["pending","PROJECT_ON_HOLD",0,"outbox_pending",null]);
    assert.ok(Number(h.job.next_ms)>now);
    assert.deepEqual(h.writes.splice(0),[psql.P78]);
    // Resolved: the job is taken up again and the Ticket is created.
    hold="synced";h.job.next_ms=now;
    await dispatchHubSpotHead({db:h.db,config:enabled,transport:t},"o");
    assert.equal(h.job.result_code,"APPLIED_VERIFIED");
  }
  // It goes on hold while HubSpot is being read: found again under lock, nothing is sent, the job comes back later.
  let hold="synced";
  const h=harness({shared:true,sharedState:()=>hold});
  const t=transport(remoteTicket(),{async readProject(id){t.calls.push("PROJECT "+id);hold="pending_review";return liveProject()}});
  await dispatchHubSpotHead({db:h.db,config:enabled,transport:t},"o");
  // The attempt the claim counted is given back: waiting for a person does not use up the retries kept for failed reads.
  assert.deepEqual([h.job.state,h.job.result_code,h.job.attempts,h.link.sync_state],["retry","PROJECT_ON_HOLD",0,"outbox_pending"]);
  assert.ok(Number(h.job.next_ms)>now);
  assert.ok(!t.calls.some(call=>call.startsWith("POST")));
  // The same when the read failed as well, even on the last attempt: the job waits, it is not blocked and opens no review.
  let late="synced";
  const last=harness({shared:true,sharedState:()=>late});
  last.job.attempts=7;
  const failing=transport(remoteTicket(),{async readProject(){late="pending_review";throw Error("HubSpot unavailable")}});
  await dispatchHubSpotHead({db:last.db,config:enabled,transport:failing},"o");
  assert.deepEqual([last.job.state,last.job.result_code,last.job.attempts,last.link.sync_state,last.link.conflict_snapshot_json],["retry","PROJECT_ON_HOLD",7,"outbox_pending",null]);
  // A shared Project whose associations could not be read in full: its company in the ledger may be out of date, so its
  // Ticket writes wait although the ledger row still says synced.
  const partial=harness({shared:true,sharedFlags:["remote_ticket_overflow"]}),p=transport(remoteTicket());
  await dispatchHubSpotHead({db:partial.db,config:enabled,transport:p},"o");
  assert.deepEqual([partial.job.state,partial.job.result_code,partial.job.attempts,p.calls],["pending","PROJECT_ON_HOLD",0,[]]);
  // A one-to-one link is never asked: its Ticket writes keep the rules they had.
  const one=harness({linkState:"outbox_pending"}),u=transport(remoteTicket());
  await dispatchHubSpotHead({db:one.db,config,transport:u},"o");
  assert.deepEqual([one.job.state,one.job.result_code],["applied","APPLIED_VERIFIED"]);
});

test("the write allowlist is explicit: blank or separator-only is an error, duplicates collapse",()=>{
  const base={HUBSPOT_ENABLED:"1",HUBSPOT_PORTAL_ID:"700",HUBSPOT_PIPELINE_ID:"31"};
  assert.deepEqual(readHubSpotConfig({...base,HUBSPOT_WRITE_PROJECT_ALLOWLIST:" p-1 ,p-2,p-1"})!.writeProjectAllowlist,["p-1","p-2"]);
  assert.equal(readHubSpotConfig(base)!.writeProjectAllowlist,undefined);
  assert.equal(readHubSpotConfig({...base,HUBSPOT_WRITE_PROJECT_ALLOWLIST:""})!.writeProjectAllowlist,undefined);
  for(const bad of ["p 1"," , ",","," "]) assert.throws(()=>readHubSpotConfig({...base,HUBSPOT_WRITE_PROJECT_ALLOWLIST:bad}),/allowlist/,JSON.stringify(bad));
});

test("a task Ticket create records its exact target and is applied only when the readback sits there",async()=>{
  const h=harness(),t=transport(remoteTicket());
  await dispatchHubSpotHead({db:h.db,config,transport:t},"o");
  assert.deepEqual(t.calls.map(call=>call.split(" ")[0]),["PROJECT","PREPARE","FIND","POST","GET"]);
  assert.match(t.calls[3],/"aigc_origin_key":"task:t-1"/);
  assert.deepEqual(JSON.parse(String(h.job.payload_json)).target,target);
  assert.deepEqual([h.job.state,h.job.result_code,h.link.external_object_id],["applied","APPLIED_VERIFIED","777"]);
  // Same customer, another company: not verified.
  const g=harness(),u=transport({...remoteTicket(),primaryCompanyId:"23"});
  await dispatchHubSpotHead({db:g.db,config:{...config,companyClients:{"22":"client","23":"client"}},transport:u},"o");
  assert.deepEqual([g.job.state,g.job.remote_object_id,g.link.external_object_id],["uncertain","777",null]);
});

test("a created Ticket whose alias the PM released, or another open create holds, is not claimed",async()=>{
  for(const extra of [{released:["555"]},{holders:{"42":"555"}}] as Options[]) {
    const h=harness(extra),t=transport(remoteTicket("777",{hs_merged_object_ids:"555"}));
    await dispatchHubSpotHead({db:h.db,config,transport:t},"o");
    assert.deepEqual([h.job.state,h.link.external_object_id],["uncertain",null],JSON.stringify(extra));
  }
});

test("the local project moving to another customer while HubSpot is read stops the claim",async()=>{
  const h=harness();
  const t=transport(remoteTicket(),{async read(id){t.calls.push("GET "+id);h.setProjectClient("client-b");return remoteTicket(id)}});
  await dispatchHubSpotHead({db:h.db,config,transport:t},"o");
  assert.deepEqual([h.job.state,h.link.external_object_id],["uncertain",null]);
  const g=harness({uncertain:{remoteId:"777"},projectClient:"client-b"});
  assert.deepEqual(await reconcileLink({db:g.db,config,transport:transport(null,{async findByRequestId(){return [remoteTicket()]}})},"link",async()=>{}),{reconciled:0});
});

test("a Completed Ticket found by its key waits for receipt verification and keeps an independent dispute base",async()=>{
  const done=remoteTicket("777",{hs_pipeline_stage:hubspotStageIds.Completed,acceptance_status:"Partially Accepted"});
  // Pre-send lookup.
  const h=harness(),t=transport(done,{async findByRequestId(){return [done]}});
  await dispatchHubSpotHead({db:h.db,config,transport:t},"o");
  assert.deepEqual([h.job.state,h.link.external_object_id,h.link.sync_state,h.link.last_outbound_hash],["superseded","777","pending_review",null]);
  assert.ok(JSON.parse(String(h.link.intake_flags_json)).includes("verify_completion_receipt"));
  // Reconciliation after lease recovery (link still outbox_pending), with an earlier business base kept.
  const base={properties:{content:"agreed brief"}};
  const g=harness({uncertain:{remoteId:"777"},linkState:"outbox_pending",conflict:JSON.stringify({base,changeRequest:"partial_acceptance",writeOnly:true,writeResult:"REMOTE_OUTCOME_UNKNOWN"})});
  assert.deepEqual(await reconcileLink({db:g.db,config,transport:transport(null,{async findByRequestId(){return [done]}})},"link",async()=>{}),{reconciled:1});
  const kept=JSON.parse(String(g.link.conflict_snapshot_json));
  assert.equal(g.link.sync_state,"pending_review");
  assert.deepEqual([kept.changeRequest,kept.writeResult,kept.writeOnly],["partial_acceptance",undefined,undefined]);
  assert.deepEqual(kept.base,base,"the business base is kept");
});

test("reconciliation never replaces an ID HubSpot already returned to this create, and never claims outside the sent target",async()=>{
  const h=harness({uncertain:{remoteId:"777"}});
  assert.deepEqual(await reconcileLink({db:h.db,config,transport:transport(null,{async findByRequestId(){return [remoteTicket("888")]}})},"link",async()=>{}),{reconciled:0});
  assert.deepEqual([h.job.state,h.job.remote_object_id],["uncertain","777"]);
  const g=harness({uncertain:{}});
  assert.deepEqual(await reconcileLink({db:g.db,config,transport:transport(null,{async findByRequestId(){return [{...remoteTicket(),projectIds:["5999"]}]}})},"link",async()=>{}),{reconciled:0});
});

test("outside the write allowlist a job waits, recoverably, and nothing is sent or reviewed",async()=>{
  const h=harness(),t=transport(remoteTicket());
  await dispatchHubSpotHead({db:h.db,config:{...config,writeProjectAllowlist:["p-uat"]},transport:t},"o");
  assert.ok(!t.calls.length);
  assert.deepEqual([h.job.state,h.job.result_code,h.link.sync_state],["pending","WRITE_SCOPE_EXCLUDED","outbox_pending"]);
  assert.ok(Number(h.job.next_ms)>now);
});

test("Spec §12: with the create switch off an unsent Ticket create waits, and goes on by itself when the switch is back",async()=>{
  const h=harness(),t=transport(remoteTicket());
  for(const off of [{createEnabled:false},{uniqueRequestPropertyVerified:false}]) {
    h.job.next_ms=now;
    assert.equal(await dispatchHubSpotHead({db:h.db,config:{...config,...off},transport:t},"o"),true);
    assert.deepEqual(t.calls,[],"nothing is read or sent");
    assert.deepEqual([h.job.state,h.job.result_code,h.job.attempts,h.link.sync_state,h.link.conflict_snapshot_json],["pending","FEATURE_DISABLED",0,"outbox_pending",null]);
    assert.ok(Number(h.job.next_ms)>now);
    assert.deepEqual(h.writes.splice(0),[psql.P78]);
  }
  h.job.next_ms=now;
  await dispatchHubSpotHead({db:h.db,config,transport:t},"o");
  assert.deepEqual(t.calls.map(call=>call.split(" ")[0]),["PROJECT","PREPARE","FIND","POST","GET"]);
  assert.deepEqual([h.job.state,h.job.result_code,h.link.external_object_id],["applied","APPLIED_VERIFIED","777"]);
});
test("Spec §12: with the create switch off a Ticket create of unknown outcome is still reconciled by reading",async()=>{
  // The same answer with the switch on and off: reconciling only reads.
  for(const createEnabled of [true,false]) {
    const h=harness({uncertain:{remoteId:"777"}}),t=transport(remoteTicket(),{async findByRequestId(){return [remoteTicket()]}});
    assert.deepEqual(await reconcileLink({db:h.db,config:{...config,createEnabled},transport:t},"link",async()=>{}),{reconciled:1});
    assert.ok(!t.calls.some(call=>call.startsWith("POST")));
    assert.deepEqual([h.job.state,h.link.external_object_id],["applied","777"]);
  }
});

test("the pre-send lookup claims a Ticket only at the HubSpot Project and company read live",async()=>{
  // The Project now has another Primary company than the cached snapshot; the Ticket still carries the old one.
  const moved=():HubSpotProject=>({...liveProject(),primaryCompanyId:"23"});
  const h=harness(),t=transport(remoteTicket(),{async readProject(){return moved()},async findByRequestId(){return [remoteTicket()]}});
  await dispatchHubSpotHead({db:h.db,config,transport:t},"o");
  assert.deepEqual([h.job.state,h.job.result_code,h.link.external_object_id],["blocked","CREATE_ID_CONFLICT",null]);
  // A dispatch recorded without a target (older than P42) is never claimed automatically.
  const g=harness({uncertain:{}});
  g.job.payload_json=JSON.stringify({requestId:"task:t-1",projectId:"p1",languageProjectId:"t-1"});
  assert.deepEqual(await reconcileLink({db:g.db,config,transport:transport(null,{async findByRequestId(){return [remoteTicket()]}})},"link",async()=>{}),{reconciled:0});
});

test("UAT S3-W5: HubSpot's 400 unique-value conflict is an unknown outcome claimed by the key, never a confirmed rejection",async()=>{
  // The production wording (2026-12-08) for a duplicate aigc_origin_key.
  const message="Cannot set PropertyValueCoordinates{portalId=700, objectTypeId=ObjectTypeId{legacyObjectType=TICKET}, propertyName=aigc_origin_key, value=task:t-1} on 888. 777 already has that value.";
  assert.equal(isUniqueValueConflict(400,{category:"VALIDATION_ERROR",message}),true);
  assert.equal(isUniqueValueConflict(400,{category:"VALIDATION_ERROR",message:"Property values were not valid"}),false);
  assert.equal(isUniqueValueConflict(400,{category:"VALIDATION_ERROR",message:message.replace("aigc_origin_key","subject")}),false);
  assert.equal(isUniqueValueConflict(403,{category:"MISSING_SCOPES",message}),false);
  // A create that meets the conflict (the Ticket appeared after the pre-send lookup) is left uncertain, not blocked for review as rejected...
  const h=harness(),t=transport(remoteTicket(),{async create(){throw Object.assign(Error("HubSpot unique value conflict"),{status:409})}});
  await dispatchHubSpotHead({db:h.db,config,transport:t},"o");
  assert.deepEqual([h.job.state,h.job.result_code,h.link.external_object_id],["uncertain","REMOTE_OUTCOME_UNKNOWN",null]);
  // ...and the next reconciliation claims the one Ticket that holds the key at the sent target.
  const done=await reconcileLink({db:h.db,config,transport:transport(remoteTicket(),{async findByRequestId(){return [remoteTicket()]}})},"link",async()=>{});
  assert.deepEqual(done,{reconciled:1});
  assert.equal(h.link.external_object_id,"777");
});

// Many-to-one Spec, round 4 (Codex review 1, finding 5): taking a project off its HubSpot Project, or turning its automatic
// Tickets off, removes a create that was claimed and not sent yet. The worker comes back from HubSpot to nothing.
test("a create withdrawn while the worker was reading HubSpot ends quietly: nothing is sent and the run goes on",async()=>{
  const h=harness({}),t=transport(null,{async findByRequestId(){t.calls.push("FIND");h.withdraw();return []}});
  const before=h.writes.length;
  assert.equal(await dispatchHubSpotHead({db:h.db,config,transport:t},"o"),true);
  assert.ok(!t.calls.some(call=>call.startsWith("POST")));
  // Claimed (one write), and nothing after the read.
  assert.deepEqual(h.writes.slice(before),[sql.J04]);
});
