import test from "node:test";
import assert from "node:assert/strict";
import type {PoolConnection,RowDataPacket} from "mysql2/promise";
import {hubspotSql as sql} from "../db/hubspot-sql.ts";
import {applyHubSpotLifecycle} from "../db/hubspot-integration.ts";
import {calendarDay,completionProperties,carryHubSpotDocuments,ingestHubSpotTicket,intakeFields,operationAllowed,safeTicket,type HubSpotConfig,type HubSpotHistoryEntry,type HubSpotTicket} from "../db/hubspot-integration.ts";
import {dispatchHubSpotHead,HubSpotRejectedWrite,provesCompletion,reconcileLink,type HubSpotWorkerOptions} from "../runtime/hubspot-jobs.ts";
import {parseHubSpotCursor,startHubSpotSync,requestHubSpotSync} from "../runtime/hubspot-sync.ts";
import {hashHubSpotProperties,hubspotStageIds} from "../lib/hubspot-contract.ts";

const config:HubSpotConfig={portalId:"700",pipelineId:"31",timeZone:"Asia/Singapore",companyClients:{"22":"client"},ownerEmails:{"91":"sales"},integrationSourceId:"source"};
const modified="2026-01-01T00:00:00.000Z",now=Date.parse(modified)+3600000;
test("lifecycle skips historical schemas, rejects partial migration, and cleans 0014 even with sync off",async t=>{
  const enabled=process.env.HUBSPOT_ENABLED;
  process.env.HUBSPOT_ENABLED="0";
  t.after(()=>{if(enabled===undefined) delete process.env.HUBSPOT_ENABLED; else process.env.HUBSPOT_ENABLED=enabled;});
  let kinds:string[]=[];
  const prepared:string[]=[];
  const c={async query(text:string){
    assert.match(text,/FROM information_schema\.TABLES\s+WHERE TABLE_SCHEMA=DATABASE\(\)/);
    assert.match(text,/TABLE_NAME IN \('hubspot_connections','hubspot_object_links','hubspot_project_links','hubspot_company_clients','hubspot_project_bindings','hubspot_link_operations'\)/);
    return [kinds.map((kind,i)=>({name:["hubspot_connections","hubspot_object_links","hubspot_project_bindings","hubspot_project_links","hubspot_company_clients"][i],kind}))];
  },async execute(statement:string){
    prepared.push(statement);
    if(statement===sql.C01)return [[{mode:"off"}]];
    if(statement===sql.L07 || statement===sql.L02)return [[{id:"L",connection_id:"C",revision:1,sync_state:"synced",head_sequence_no:null}]];
    if(statement===sql.J12 || statement===sql.J10)return [[]];
    if(statement===sql.A03)return [[{external_object_id:"100"}]];
    return [{affectedRows:1}];
  }} as unknown as PoolConnection;
  const run=(action:"pause"|"prepare_delete"|"delete")=>applyHubSpotLifecycle(c,{projectId:"P"},action,modified);
  for(const action of ["pause","prepare_delete","delete"] as const) await run(action);
  for(kinds of [["BASE TABLE"],["BASE TABLE","VIEW"]])await assert.rejects(run("delete"),/Incomplete HubSpot 0014/);
  // 0020's table as anything but a table (or without the tables it belongs to) is a partial migration too, never skipped.
  kinds=["BASE TABLE","BASE TABLE","VIEW"];
  await assert.rejects(run("delete"),/Incomplete HubSpot 0014/);
  // connections, Ticket links and the link table are there; the ledger table the links point at is not.
  kinds=["BASE TABLE","BASE TABLE","BASE TABLE"];
  await assert.rejects(run("delete"),/Incomplete HubSpot 0020/);
  assert.deepEqual(prepared,[]);
  kinds=["BASE TABLE","BASE TABLE"];
  await run("pause");
  assert.deepEqual(prepared,[sql.C01,sql.L07,sql.L02,sql.J06,sql.J09,sql.J12,sql.L11]);
  prepared.length=0;
  await run("delete");
  assert.deepEqual(prepared,[sql.C01,sql.L07,sql.L02,sql.J06,sql.J09,sql.J12,sql.L11,sql.J10,sql.A03,sql.T02,sql.E05,sql.J07,sql.A04,sql.L08]);
});
function ticket():HubSpotTicket {
  return {id:"9007199254740999",portalId:"700",archived:false,primaryCompanyId:"22",properties:{
    hs_pipeline:"31",hs_pipeline_stage:hubspotStageIds["Not Started"],hs_lastmodifieddate:modified,hs_merged_object_ids:"",
    subject:"Synthetic",service_type:"video_generation",hubspot_owner_id:"91",aigc_language:"English",target_completion_date:"2025-01-01T23:00:00Z",planned_video_quantity:"0"}};
}
test("calendar projection refuses impossible dates, preserves raw metadata and flags past days and missing quantities",()=>{
  const t=ticket(),fields=intakeFields(t,config,now);
  assert.equal(fields.due,"2025-01-02");
  assert.ok(fields.flags.includes("past_due_date") && fields.flags.includes("missing_quantity") && fields.flags.includes("default_region_assumed"));
  assert.equal(calendarDay("2026-02-30","Asia/Singapore"),null);
  assert.deepEqual(safeTicket(t).properties,t.properties);
  for(const v of [null,"","0"]) {t.properties.planned_video_quantity=v;assert.ok(intakeFields(t,config,now).flags.includes("missing_quantity"))}
  for(const v of ["-1","1.2","31"]) {t.properties.planned_video_quantity=v;assert.ok(intakeFields(t,config,now).flags.includes("invalid_quantity"))}
});
test("only allowed source stages and current controlled mode can reach a milestone job",()=>{
  const conn={mode:"controlled_bidirectional",outbound_milestones:1} as RowDataPacket;
  for(const [stage,id] of Object.entries(hubspotStageIds)) {
    const t=ticket();t.properties.hs_pipeline_stage=id;
    const l={external_object_id:t.id,project_id:"p",sync_state:"synced",intake_flags_json:"[]",raw_snapshot_json:JSON.stringify(t)} as RowDataPacket;
    assert.equal(operationAllowed(config,conn,l,"patch"),["Not Started","In Progress","Ready for Delivery","Client Review","Completed"].includes(stage));
    for(const op of ["feedback","pause","note","create"]) assert.equal(operationAllowed(config,conn,l,op),false);
    assert.equal(operationAllowed(config,{...conn,outbound_milestones:0} as RowDataPacket,l,"patch"),false);
    assert.equal(operationAllowed(config,{...conn,mode:"readonly_poll"} as RowDataPacket,l,"patch"),false);
  }
});
test("writeback history detects a third party changing a property away and back to its final value",()=>{
  const before=ticket(),proof={actualCompletionDate:"2026-01-01",acceptanceStatus:"Accepted"} as const;
  const expected=completionProperties(proof),stamp="2026-01-01T00:00:03.000Z";
  const after:HubSpotTicket={...before,properties:{...before.properties,...expected,hs_lastmodifieddate:stamp},propertiesWithHistory:{}};
  for(const k of ["hs_pipeline","hs_pipeline_stage","hubspot_owner_id","service_type","hs_merged_object_ids",...Object.keys(expected)]) {
    const old=before.properties[k],rows:HubSpotHistoryEntry[]=after.propertiesWithHistory![k]=old!=null?[{value:old,timestamp:modified,sourceId:"sales",sourceType:"CRM_UI"}]:[];
    if(Object.hasOwn(expected,k)) rows.unshift({value:expected[k as keyof typeof expected]!,timestamp:stamp,sourceId:"source",sourceType:"INTEGRATION"});
  }
  assert.equal(provesCompletion(before,after,proof,config,Date.parse(modified)+1000),true);
  after.propertiesWithHistory!.hs_pipeline_stage.splice(1,0,{value:hubspotStageIds.Rework,timestamp:"2026-01-01T00:00:02Z",sourceId:"other",sourceType:"INTEGRATION"});
  assert.equal(provesCompletion(before,after,proof,config,Date.parse(modified)+1000),false);
});
test("fixed window survives restart and retained cursor does not switch the upper bound",()=>{
  const first=parseHubSpotCursor("{}",now),saved={...first,after:"50",boundAfter:"abc"};
  assert.deepEqual(parseHubSpotCursor(JSON.stringify(saved),now+15000),saved);
  assert.equal(parseHubSpotCursor(JSON.stringify({phase:"idle",watermark:now}),now+120000).windowStart,now-60000);
});
test("B09 carries every prior document with a new identity and fails the revision on a missing source",async()=>{
  const binds:unknown[][]=[];
  const c={execute:async(statement:string,args:unknown[])=>{
    if(statement===sql.B05)return [[{id:"a"},{id:"b"}]];
    assert.equal(statement,sql.B09);binds.push(args);return [{affectedRows:args[3]==="b"?0:1}];
  }} as unknown as PoolConnection;
  await assert.rejects(carryHubSpotDocuments(c,"request",4,5,modified),/version changed/);
  assert.equal(binds.length,2);assert.notEqual(binds[0][0],binds[1][0]);assert.deepEqual(binds[1].slice(1),[5,modified,"b","request",4]);
});
function readOnlyStagingDb() {
  const writes:string[]=[],link:Record<string,unknown>={};
  const tx={
    async execute(statement:string,args:unknown[]) {
      if(statement===sql.C01)return [[{id:"conn",mode:"readonly_poll",portal_id:"700",pipeline_id:"31",lease_owner:"lease",lease_until_ms:now+60000}]];
      if(statement===sql.K01)return [[{now_ms:now}]];
      if(statement===sql.L02)return [[link]];
      if(statement===sql.B06)return [[{id:"client",owner_email:"sales"}]];
      if(statement.startsWith("SELECT email FROM accounts"))return [[{email:"sales"}]];
      if(statement.startsWith("SELECT"))return [[]];
      writes.push(statement);
      if(statement===sql.L05) Object.assign(link,{id:args[0],connection_id:args[1],external_object_id:args[2],client_id:args[3],request_id:args[4],project_id:null,language_project_id:null,binding_mode:args[7],sync_state:args[8],external_due_date:args[9],raw_snapshot_json:args[10],intake_flags_json:args[11],inbound_sync_hash:args[12],remote_modified_ms:args[13],base_request_revision:null,base_plan_version:null,revision:1,head_sequence_no:null,conflict_snapshot_json:null,last_outbound_hash:null,hs_merged_object_ids:"[]"});
      return [{affectedRows:1}];
    },
  } as unknown as PoolConnection;
  return {writes,link,db:{transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(tx)}};
}
test("each missing admission requirement independently leaves a staging link with no business request or notification",async()=>{
  const mutations=[(t:HubSpotTicket)=>{t.primaryCompanyId=null},(t:HubSpotTicket)=>{t.properties.hubspot_owner_id="999"},(t:HubSpotTicket)=>{t.properties.aigc_language="Burmese"},(t:HubSpotTicket)=>{t.properties.target_completion_date=null}];
  for(const change of mutations) {
    const {db,writes,link}=readOnlyStagingDb(),t=ticket();change(t);
    assert.equal(await ingestHubSpotTicket(db,config,"lease",t),"applied");assert.equal(link.sync_state,"staging");
    assert.ok(writes.includes(sql.L05) && writes.includes(sql.A01));assert.ok(!writes.includes(sql.B02) && !writes.includes(sql.B04) && writes.every(s=>!s.includes("notifications")));
  }
});
test("initial draft, completed and non-video discovery create no database records",async()=>{
  for(const adjust of [(t:HubSpotTicket)=>{t.properties.hs_pipeline_stage=hubspotStageIds.Draft},(t:HubSpotTicket)=>{t.properties.hs_pipeline_stage=hubspotStageIds.Completed},(t:HubSpotTicket)=>{t.properties.service_type="other"}]){
    const t=ticket(),{db,writes}=readOnlyStagingDb();adjust(t);
    assert.equal(await ingestHubSpotTicket(db,config,"lease",t),"ignored_scope");assert.deepEqual(writes,[]);
  }
});


function dispatchFixture(outcome:"timeout"|"rate"|"field"|"late"|"applied"|"expired"|"rejectedStage"|"off"|"capOff"|"badRate"|"lostDispatch"|"revoked") {
  const t=ticket(),calls:string[]=[],proof={actualCompletionDate:"2026-01-01",acceptanceStatus:"Accepted"} as const;
  const conn={id:"conn",mode:outcome==="off"?"readonly_poll":"controlled_bidirectional",outbound_milestones:outcome==="capOff"?0:1,completion_revoked_revision:outcome==="revoked"?2:0,portal_id:"700",pipeline_id:"31",lease_owner:"worker",lease_until_ms:now+60000};
  const link:Record<string,unknown>={id:"link",connection_id:"conn",client_id:"client",project_id:"p",language_project_id:"language",external_object_id:t.id,
    sync_state:"outbox_pending",intake_flags_json:"[]",raw_snapshot_json:JSON.stringify(safeTicket(t)),head_sequence_no:5,revision:1,hs_merged_object_ids:"[]"};
  const job:Record<string,unknown>={sequence_no:5,link_id:"link",idempotency_key:"done",operation:"patch",expected_revision:1,payload_json:JSON.stringify({proof,connectionRevision:1,projectId:"p",languageProjectId:"language",before:safeTicket(t)}),
    state:outcome==="expired"?"running":"pending",attempts:0,dispatched_ms:outcome==="expired"?now-60000:null};
  let inTx=false,writeCount=0,readCount=0;
  const c={execute:async(statement:string,args:unknown[])=>{
    assert.ok(inTx);
    if(statement===sql.C01)return [[conn]];if(statement===sql.K01)return [[{now_ms:now}]];
    if(statement===sql.J03 || statement===sql.J02)return [[{...job}]];
    if(statement===sql.L02)return [[{...link}]];
    if(statement===sql.B06)return [[{id:"client"}]];if(statement===sql.B07)return [[{id:"p",client_id:"client"}]];if(statement===sql.B08)return [[{id:"language"}]];
    if(statement.startsWith("SELECT lp.id,lp.status"))return [[{id:"language",status:"已交付",signed_at:"2026-01-01T00:00:00Z",locked:0}]];
    if(statement===sql.L01)return [[{link_id:"link",alias_kind:"primary"}]];
    if(statement===sql.A03)return [[{id:"alias",external_object_id:t.id,alias_kind:"primary"}]];
    if(statement.startsWith("SELECT id FROM audit_logs") && outcome==="revoked") return [[{id:101}]];
    if(statement.startsWith("SELECT")) return [[]];
    if(statement===sql.J04){Object.assign(job,job.dispatched_ms===null?{state:"running",lease_owner:args[0],lease_until_ms:args[1],attempts:1}:{state:"uncertain",lease_owner:null});calls.push("claim")}
    if(statement===sql.J08 && outcome==="lostDispatch") return [{affectedRows:0}];
    if(statement===sql.J08){job.dispatched_ms=args[0];calls.push("dispatch")}
    if(statement===sql.J05){job.state=args[0];calls.push(String(args[0]))}
    if(statement===sql.J13){job.state=args[0];job.dispatched_ms=null;calls.push("rejected")}
    if(statement===sql.L06) {link.sync_state=args[6];link.revision=Number(link.revision)+1}
    if(statement===sql.L11) {link.head_sequence_no=args[0];link.sync_state=args[1]}
    return [{affectedRows:1}];
  }} as unknown as PoolConnection;
  const db={async transaction<T>(fn:(p:PoolConnection)=>Promise<T>) {assert.ok(!inTx);inTx=true;try{return await fn(c)}finally{inTx=false}}};
  const transport:HubSpotWorkerOptions["transport"]={
    async page(){throw Error("unused")},
    async read(){
      assert.ok(!inTx);readCount++;
      if(outcome==="rejectedStage") return {...t,properties:{...t.properties,hs_pipeline_stage:hubspotStageIds["Internal Review"]}};
      if(outcome==="applied" && readCount>1) {
        const updates:Record<string,string>=completionProperties(proof),stamp=new Date(now).toISOString(),history:NonNullable<HubSpotTicket["propertiesWithHistory"]>={};
        for(const k of ["hs_pipeline","hs_pipeline_stage","hubspot_owner_id","service_type","hs_merged_object_ids",...Object.keys(updates)]) {
          history[k]=t.properties[k]!=null?[{value:t.properties[k],timestamp:modified,sourceId:"sales",sourceType:"CRM_UI"}]:[];
          if(Object.hasOwn(updates,k)) history[k].unshift({value:updates[k],timestamp:stamp,sourceId:"source",sourceType:"INTEGRATION"});
        }
        return {...t,properties:{...t.properties,...updates,hs_lastmodifieddate:stamp},propertiesWithHistory:history};
      }
      return t;
    },
    async complete(){
      assert.ok(!inTx);assert.equal(job.dispatched_ms,now);writeCount++;calls.push("http");
      if(outcome==="late") {job.lease_owner="different";throw new HubSpotRejectedWrite(429,"RATE_LIMIT","r1")}
      if(outcome==="badRate") throw new HubSpotRejectedWrite(429,"UNKNOWN","r2","15");
      if(outcome==="rate") throw new HubSpotRejectedWrite(429,"RATE_LIMIT","r2","15");
      if(outcome==="field") throw new HubSpotRejectedWrite(422,"VALIDATION_ERROR","r3");
      if(outcome==="timeout") throw Error("connection lost");
    }
  };
  return {options:{db,config,transport},job,link,calls,count:()=>writeCount};
}
test("dispatch marker commits before HTTP, unknown writes retain evidence and late refusals cannot clear the marker",async()=>{
  for(const outcome of ["timeout","rate","field","late","applied","expired","rejectedStage","off","capOff","badRate","lostDispatch","revoked"] as const) {
    const f=dispatchFixture(outcome);
    if(outcome==="lostDispatch") {await assert.rejects(dispatchHubSpotHead(f.options,"worker"),/version changed/);assert.equal(f.count(),0);continue}
    assert.equal(await dispatchHubSpotHead(f.options,"worker"),true);
    if(["expired","rejectedStage","off","capOff","revoked"].includes(outcome)) {assert.equal(f.count(),0);assert.ok(!f.calls.includes("dispatch"))}
    else {assert.equal(f.count(),1);assert.deepEqual(f.calls.slice(0,3),["claim","dispatch","http"])}
    if(outcome==="capOff" || outcome==="revoked") {assert.equal(f.job.state,"superseded");assert.equal(f.link.head_sequence_no,null)}
    if(outcome==="timeout" || outcome==="badRate") {assert.equal(f.job.state,"uncertain");assert.equal(f.job.dispatched_ms,now)}
    if(outcome==="late") {assert.equal(f.job.dispatched_ms,now);assert.ok(!f.calls.includes("rejected"))}
    if(outcome==="rate" || outcome==="field") {assert.equal(f.job.dispatched_ms,null);assert.equal(f.job.state,outcome==="rate"?"retry":"blocked")}
    if(outcome==="field") {assert.equal(f.link.head_sequence_no,null);assert.equal(f.link.sync_state,"pending_review")}
    if(outcome==="applied") {assert.equal(f.job.state,"applied");assert.equal(f.link.head_sequence_no,null)}
  }
});


test("a polled create echoes only its own outbox, and a different external ID claiming the same origin cannot create a duplicate",async()=>{
  const t=ticket();t.properties.aigc_origin_key="local-request";
  for(const bound of [false,true]) {
    const writes:string[]=[];
    const native={execute:async(stmt:string)=>{
      if(stmt===sql.C01) return [[{id:"conn",portal_id:"700",pipeline_id:"31",mode:"readonly_poll",lease_owner:"lease",lease_until_ms:now+60000}]];
      if(stmt===sql.K01) return [[{now_ms:now}]];
      if(stmt===sql.L07) return [[{id:"origin"}]];
      if(stmt===sql.L02) return [[{id:"origin",binding_mode:"aigc_origin",connection_id:"conn",external_object_id:bound?"100":null,sync_state:"outbox_pending",intake_flags_json:"[]",revision:2,head_sequence_no:1}]];
      if(stmt.startsWith("SELECT"))return [[]];writes.push(stmt);return [{affectedRows:1}];
    }} as unknown as PoolConnection;
    const db={transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(native)};
    assert.equal(await ingestHubSpotTicket(db,{...config,uniqueRequestPropertyVerified:true},"lease",t),bound?"conflict":"ignored_scope");
    assert.deepEqual(writes,bound?[sql.L06]:[]);
  }
});
test("a page failure retains the window, repeated manual triggers merge, and the next run checkpoints only after processing the final object",async()=>{
  const conn={id:"conn",portal_id:"700",pipeline_id:"31",mode:"readonly_poll",cursor_json:"{}",lease_owner:null as string|null,lease_until_ms:null as number|null};
  let busy=false,pages=0,reads=0,fail=true,onRelease=()=>{},tx=0;
  const commits:{statement:string;tx:number}[]=[];
  const native={async execute(stmt:string,args:unknown[]){
    assert.ok(busy);
    if(stmt===sql.C01) return [[{...conn}]];if(stmt===sql.K01)return [[{now_ms:now}]];
    if(stmt===sql.C04){conn.lease_owner=String(args[0]);conn.lease_until_ms=Number(args[1])}
    if(stmt===sql.C06)conn.cursor_json=String(args[0]);
    if(stmt===sql.C07){conn.lease_owner=null;conn.lease_until_ms=null;onRelease()}
    commits.push({statement:stmt,tx});
    return stmt.startsWith("SELECT")?[[]]:[{affectedRows:1}];
  }} as unknown as PoolConnection;
  const db={async transaction<T>(fn:(c:PoolConnection)=>Promise<T>){assert.ok(!busy);busy=true;tx++;try{return await fn(native)}finally{busy=false}}};
  let resume!:()=>void;
  const paused=new Promise<void>(resolve=>{resume=resolve});
  const transport:HubSpotWorkerOptions["transport"]={
    async page(){assert.ok(!busy);pages++;return {ids:["100","101"],after:null}},
    async read(id){assert.ok(!busy);reads++;if(id==="100") await paused;if(id==="101" && fail) throw Error("simulated read failure");
      const t=ticket();t.id=id;t.properties.hs_pipeline_stage=hubspotStageIds.Draft;return t},
    async complete(){throw Error("unexpected write")}
  };
  let stop=startHubSpotSync({db,config,transport});
  try {
    let release=new Promise<void>(resolve=>{onRelease=resolve});
    const [a,b]=await Promise.all([requestHubSpotSync(),requestHubSpotSync()]);
    assert.equal(a.runId,b.runId);resume();await release;await stop();
    assert.equal(JSON.parse(conn.cursor_json).phase,"search");assert.equal(JSON.parse(conn.cursor_json).watermark,0);
    fail=false;release=new Promise<void>(resolve=>{onRelease=resolve});
    stop=startHubSpotSync({db,config,transport});await requestHubSpotSync();await release;await stop();
    assert.equal(pages,2);assert.equal(reads,4);assert.equal(JSON.parse(conn.cursor_json).watermark,now);
    const lastItem=commits.filter(x=>x.statement===sql.T01).at(-1)!;
    assert.ok(commits.filter(x=>x.statement===sql.C06).at(-1)!.tx>lastItem.tx);
  } finally {resume();await stop()}
});


test("native create binds a verified primary company, owner, and optional single language before sending, including reconciliation of an existing unique key",async()=>{
  for(const scenario of ["single","multilingual","ambiguousCompany","ambiguousOwner","foreignExisting","wrongOwner","foreignCreated","unready"]) {
    const cfg={...config,createEnabled:true,uniqueRequestPropertyVerified:true,
      companyClients:{...config.companyClients,...(scenario==="ambiguousCompany"?{"23":"client"}:{})} as Record<string,string>,
      ownerEmails:{...config.ownerEmails,...(scenario==="ambiguousOwner"?{"92":"sales"}:{})} as Record<string,string>};
    const conn={id:"conn",mode:"controlled_bidirectional",portal_id:"700",pipeline_id:"31",outbound_milestones:1,lease_owner:"o",lease_until_ms:now+60000};
    const link:Record<string,unknown>={id:"link",connection_id:"conn",request_id:"req",client_id:"client",external_object_id:null,binding_mode:"aigc_origin",
      sync_state:"outbox_pending",intake_flags_json:"[]",head_sequence_no:1,raw_snapshot_json:"{}",revision:1};
    const req={id:"req",client_id:"client",sales_email:"sales",title:"Synthetic",status:"submitted",revision:1,language_codes:scenario==="multilingual"?'["en-GB","es-ES"]':'["en-GB"]',due_date:"2026-02-01"};
    const job:Record<string,unknown>={sequence_no:1,link_id:"link",idempotency_key:"create:req",operation:"create",expected_revision:1,payload_json:JSON.stringify({requestId:"req",requestRevision:1}),state:"pending",dispatched_ms:null};
    let marker=false,prepared=false,creates=0;
    const native={async execute(stmt:string,args:unknown[]){
      if(stmt===sql.C01)return [[conn]];if(stmt===sql.K01)return [[{now_ms:now}]];if(stmt===sql.J03 || stmt===sql.J02)return [[{...job}]];if(stmt===sql.L02)return [[{...link}]];
      if(stmt===sql.B01)return [[req]];if(stmt===sql.B06)return [[{id:"client",owner_email:"sales"}]];
      if(stmt.startsWith("SELECT email FROM accounts"))return [[{email:"sales"}]];
      if(stmt.startsWith("SELECT"))return [[]];
      if(stmt===sql.J04)Object.assign(job,{state:"running",lease_owner:args[0],lease_until_ms:args[1],attempts:1});
      if(stmt===sql.J08){assert.ok(prepared);marker=true;job.dispatched_ms=now}
      if(stmt===sql.J05)job.state=args[0];
      if(stmt===sql.L06)link.external_object_id=args[0];
      return [{affectedRows:1}];
    }} as unknown as PoolConnection;
    const db={transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(native)};
    const remote=ticket();remote.properties.aigc_origin_key="req";
    if(["foreignCreated","foreignExisting"].includes(scenario)) remote.primaryCompanyId="other";
    if(scenario==="wrongOwner")remote.properties.hubspot_owner_id="other";
    const transport:HubSpotWorkerOptions["transport"]={
      async page(){throw Error("unused")},async complete(){throw Error("unexpected PATCH")},async read(){return remote},
      async prepareCreate(){if(scenario==="unready") throw Error("unavailable");prepared=true},
      async findByRequestId(){assert.ok(!marker);return ["foreignExisting","wrongOwner"].includes(scenario)?[remote]:[]},
      async create(props,_signal,company){assert.ok(marker);creates++;assert.equal(company,"22");assert.equal(props.hubspot_owner_id,"91");assert.equal(props.aigc_language,scenario==="multilingual"?undefined:"English");return {id:remote.id}}
    };
    assert.equal(await dispatchHubSpotHead({db,config:cfg,transport},"o"),true);
    if(["single","multilingual"].includes(scenario)){assert.equal(creates,1);assert.equal(job.state,"applied");assert.equal(link.external_object_id,remote.id)}
    else if(scenario==="foreignCreated"){assert.equal(creates,1);assert.equal(job.state,"uncertain");assert.equal(link.external_object_id,null)}
    else {assert.equal(marker,false);assert.equal(creates,0);assert.equal(link.external_object_id,null)}
  }
});

test("reconcileLink clears manual Completed verify_completion_receipt only when local delivery proof matches",async()=>{
  const completed=ticket();
  completed.properties.hs_pipeline_stage=hubspotStageIds.Completed;
  completed.properties.actual_completion_date="2026-01-01T00:00:00.000Z";
  completed.properties.acceptance_status="Accepted";
  completed.properties.hs_lastmodifieddate="2026-01-01T01:00:00.000Z";
  for(const scenario of ["noProof","matched","withOtherDiff","withWriteError"] as const){
    const flags=scenario==="withWriteError"?["verify_completion_receipt","HTTP_403"]:["verify_completion_receipt"];
    const baseSnapshot=scenario==="withOtherDiff"?{...ticket(),properties:{...ticket().properties,target_completion_date:"2025-12-30T00:00:00.000Z"}}:completed;
    const conflictSnapshot=scenario==="withWriteError"?{base:completed,remote:completed,writeResult:"HTTP_403",writeOnly:true}:{base:baseSnapshot,remote:completed};
    const link:Record<string,unknown>={id:"link-verify",connection_id:"conn",external_object_id:completed.id,client_id:"client",
      project_id:"proj-1",language_project_id:"lang-1",request_id:null,binding_mode:"manual_bind",sync_state:"pending_review",
      head_sequence_no:null,revision:1,intake_flags_json:JSON.stringify(flags),
      conflict_snapshot_json:JSON.stringify(conflictSnapshot),
      raw_snapshot_json:JSON.stringify(completed),hs_merged_object_ids:"[]"};
    const native={async execute(stmt:string,args:unknown[]){
      if(stmt===sql.C01)return [[{id:"conn",portal_id:"700",pipeline_id:"31",mode:"controlled_bidirectional",outbound_milestones:1}]];
      if(stmt===sql.K01)return [[{now_ms:now}]];
      if(stmt===sql.L02)return [[{...link}]];
      if(stmt===sql.J10)return [[]];
      if(stmt===sql.B06)return [[{id:"client"}]];
      if(stmt===sql.B07)return [[{id:"proj-1",client_id:"client"}]];
      if(stmt===sql.B08)return [[{id:"lang-1",project_id:"proj-1"}]];
      if(stmt.includes("FROM projects p JOIN clients cl"))return [scenario==="noProof"?[]:[{id:"lang-1",status:"已交付",locked:0,signed_at:"2026-01-01T00:00:00.000Z"}]];
      if(stmt===sql.L01)return [[{link_id:"link-verify",alias_kind:"primary"}]];
      if(stmt===sql.A03)return [[{external_object_id:completed.id,alias_kind:"primary"}]];
      if(stmt===sql.L06){Object.assign(link,{sync_state:args[6],conflict_snapshot_json:args[9],intake_flags_json:args[10],last_outbound_hash:args[12],revision:Number(link.revision)+1});return [{affectedRows:1}]}
      if(stmt.startsWith("SELECT"))return [[]];
      return [{affectedRows:1}];
    }} as unknown as PoolConnection;
    const db={transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(native)};
    const transport:HubSpotWorkerOptions["transport"]={async page(){throw Error("unused")},async complete(){throw Error("unused")},async read(){return completed}};
    const res=await reconcileLink({db,config,transport},"link-verify",async()=>{});
    if(scenario==="noProof"){
      assert.deepEqual(res,{reconciled:0});
      assert.equal(link.sync_state,"pending_review");
      assert.deepEqual(JSON.parse(String(link.intake_flags_json)),["verify_completion_receipt"]);
    } else if(scenario==="matched"){
      assert.deepEqual(res,{reconciled:1});
      assert.equal(link.sync_state,"synced");
      assert.deepEqual(JSON.parse(String(link.intake_flags_json)),[]);
      assert.equal(link.conflict_snapshot_json,null);
    } else {
      assert.deepEqual(res,{reconciled:1});
      assert.equal(link.sync_state,"pending_review");
      assert.deepEqual(JSON.parse(String(link.intake_flags_json)),scenario==="withWriteError"?["HTTP_403"]:[]);
      assert.notEqual(link.conflict_snapshot_json,null);
    }
  }
});

test("J03 skips pending_review links and bound 404 quarantines only the missing link without starving other outboxes",async()=>{
  assert.match(sql.J03,/sync_state NOT IN \([^)]*'pending_review'[^)]*\)/);
  const conn={id:"conn",portal_id:"700",pipeline_id:"31",mode:"controlled_bidirectional",outbound_milestones:1,
    cursor_json:JSON.stringify({watermark:0,windowStart:0,upper:now,after:null,boundAfter:"",phase:"bound"}),
    lease_owner:null as string|null,lease_until_ms:null as number|null};
  const missingT=ticket();missingT.id="40401";
  const goodT=ticket();goodT.id="20002";goodT.properties.hs_pipeline_stage=hubspotStageIds["In Progress"];
  goodT.properties.target_completion_date="2026-12-30T00:00:00.000Z";goodT.properties.planned_video_quantity="2";
  const linkMissing:Record<string,unknown>={id:"link-a",connection_id:"conn",external_object_id:"40401",client_id:"client",request_id:null,project_id:"p1",language_project_id:null,
    sync_state:"synced",head_sequence_no:null,revision:1,intake_flags_json:"[]",conflict_snapshot_json:null,raw_snapshot_json:JSON.stringify(missingT),hs_merged_object_ids:"[]"};
  const linkGood:Record<string,unknown>={id:"link-b",connection_id:"conn",external_object_id:"20002",client_id:"client",request_id:null,project_id:"p2",language_project_id:null,
    sync_state:"outbox_pending",head_sequence_no:10,revision:1,intake_flags_json:JSON.stringify(["default_region_assumed"]),conflict_snapshot_json:null,
    external_due_date:goodT.properties.target_completion_date,inbound_sync_hash:Buffer.from(await hashHubSpotProperties(goodT.properties),"hex"),
    remote_modified_ms:Date.parse(modified),base_request_revision:null,base_plan_version:null,
    raw_snapshot_json:JSON.stringify(safeTicket(goodT)),hs_merged_object_ids:"[]"};
  const jobB:Record<string,unknown>={sequence_no:10,link_id:"link-b",idempotency_key:"note:11111111-1111-4111-8111-111111111111",operation:"note",
    expected_revision:1,payload_json:JSON.stringify({receiptId:"11111111-1111-4111-8111-111111111111",before:goodT}),state:"pending",dispatched_ms:null,lease_owner:null,lease_until_ms:null,attempts:0};
  let notesSent=0,onRelease=()=>{};
  const native={async execute(stmt:string,args:unknown[]){
    if(stmt===sql.C01)return [[{...conn}]];
    if(stmt===sql.K01)return [[{now_ms:now}]];
    if(stmt===sql.C04){conn.lease_owner=String(args[0]);conn.lease_until_ms=Number(args[1])}
    if(stmt===sql.C06)conn.cursor_json=String(args[0]);
    if(stmt===sql.C07){conn.lease_owner=null;conn.lease_until_ms=null;onRelease()}
    if(stmt===sql.L03)return [[{...linkMissing},{...linkGood}]];
    if(stmt===sql.L02){const row=args[0]==="link-a"?linkMissing:linkGood;return [[{...row}]]}
    if(stmt===sql.L06){const row=args.at(-2)==="link-a"?linkMissing:linkGood;Object.assign(row,{sync_state:args[6],conflict_snapshot_json:args[9],intake_flags_json:args[10],revision:Number(row.revision)+1});return [{affectedRows:1}]}
    if(stmt===sql.J03)return [jobB.state==="pending"?[{...jobB}]:[]];
    if(stmt===sql.J02)return [[{...jobB}]];
    if(stmt===sql.J04){Object.assign(jobB,{state:"running",lease_owner:args[0],lease_until_ms:args[1],attempts:1});return [{affectedRows:1}]}
    if(stmt===sql.J08){jobB.dispatched_ms=args[0];return [{affectedRows:1}]}
    if(stmt===sql.J05){jobB.state=args[0];return [{affectedRows:1}]}
    if(stmt===sql.L11){linkGood.head_sequence_no=args[0];linkGood.sync_state=args[1];return [{affectedRows:1}]}
    if(stmt===sql.B06)return [[{id:"client",owner_email:"sales"}]];
    if(stmt===sql.B07)return [[{id:"p2",client_id:"client"}]];
    if(stmt.startsWith("SELECT email FROM accounts"))return [[{email:"sales"}]];
    if(stmt===sql.L01)return [[{link_id:args[2]==="40401"?"link-a":"link-b",alias_kind:"primary"}]];
    if(stmt===sql.A03)return [[{external_object_id:args[0]==="link-a"?"40401":"20002",alias_kind:"primary"}]];
    if(stmt.startsWith("SELECT"))return [[]];
    return [{affectedRows:1}];
  }} as unknown as PoolConnection;
  const db={transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(native)};
  const transport:HubSpotWorkerOptions["transport"]={
    async page(){throw Error("unused")},async complete(){throw Error("unused")},
    async read(id){if(id==="40401")throw Object.assign(Error("Missing"),{status:404});return goodT},
    async note(){notesSent++;return {id:"9001"}}
  };
  const stop=startHubSpotSync({db,config:{...config,noteEnabled:true,workbenchOrigin:"https://app.example.test"},transport});
  try{
    const release=new Promise<void>(resolve=>{onRelease=resolve});
    await requestHubSpotSync();await release;
    assert.equal(linkMissing.sync_state,"pending_review");
    assert.deepEqual(JSON.parse(String(linkMissing.intake_flags_json)),["remote_ticket_missing"]);
    assert.equal(JSON.parse(conn.cursor_json).phase,"idle");
    assert.equal(notesSent,1);
    assert.equal(jobB.state,"applied");
  }finally{await stop()}
});

test("search 404 skips missing hits without triggering saturated-millisecond error on fewer than 50 readable results",async()=>{
  const conn={id:"conn",portal_id:"700",pipeline_id:"31",mode:"readonly_poll",
    cursor_json:JSON.stringify({watermark:0,windowStart:0,upper:now,after:null,boundAfter:"",phase:"search"}),
    lease_owner:null as string|null,lease_until_ms:null as number|null};
  const pageIds=Array.from({length:50},(_,i)=>String(50000+i));
  let onRelease=()=>{},pageCount=0;
  const native={async execute(stmt:string,args:unknown[]){
    if(stmt===sql.C01)return [[{...conn}]];
    if(stmt===sql.K01)return [[{now_ms:now}]];
    if(stmt===sql.C04){conn.lease_owner=String(args[0]);conn.lease_until_ms=Number(args[1])}
    if(stmt===sql.C06)conn.cursor_json=String(args[0]);
    if(stmt===sql.C07){conn.lease_owner=null;conn.lease_until_ms=null;onRelease()}
    if(stmt===sql.J03)return [[]];
    if(stmt.startsWith("SELECT"))return [[]];
    return [{affectedRows:1}];
  }} as unknown as PoolConnection;
  const db={transaction:<T>(fn:(c:PoolConnection)=>Promise<T>)=>fn(native)};
  const transport:HubSpotWorkerOptions["transport"]={
    async page(){pageCount++;return {ids:pageIds,after:pageCount===1?"next":null}},
    async complete(){throw Error("unused")},
    async read(id){
      if(id!=="50000")throw Object.assign(Error("Missing"),{status:404});
      const t=ticket();t.id=id;t.properties.hs_pipeline_stage=hubspotStageIds.Draft;return t;
    }
  };
  const stop=startHubSpotSync({db,config,transport});
  try{
    const release=new Promise<void>(resolve=>{onRelease=resolve});
    await requestHubSpotSync();await release;
    assert.equal(pageCount,2);
    assert.equal(JSON.parse(conn.cursor_json).phase,"idle");
  }finally{await stop()}
});

