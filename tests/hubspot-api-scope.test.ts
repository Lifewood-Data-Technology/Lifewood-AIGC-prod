import test from "node:test";
import assert from "node:assert/strict";
import type { PoolConnection } from "mysql2/promise";
import type { PublicAccount } from "../db/backend";
import { PublicError } from "../lib/security-controls";
import { diffTicket, resolveTicket } from "../db/hubspot-api-diff";
import { readHubSpotProjectMembers } from "../runtime/hubspot-sync";

import { bindTicket } from "../db/hubspot-api-bind";
import { hubSpotPlatformSummary } from "../db/hubspot-platform";
import { actorFor, visibleLink, type Actor } from "../db/hubspot-api-access";
import { hubspotSql as sql } from "../db/hubspot-sql";
import { hubspotProjectSql as psql } from "../db/hubspot-project-sql";
import type { HubSpotConfig, HubSpotTicket } from "../db/hubspot-integration";

const actor:Actor={role:"project",email:"pm@example.test",guards:[{sql:"business_grant",values:[]},{sql:"binding_grant",values:[]}]};
const config:HubSpotConfig={portalId:"1",pipelineId:"22",timeZone:"UTC",companyClients:{"10":"client"},ownerEmails:{}};
const req=(ticketId:string,languageProjectId:string|null)=>({ticketId,languageProjectId,projectId:"p"});
type Row=Record<string,string|number|null>;
function fixture(mode="readonly_poll") {
  const scope={shared:null as Row|null,locks:0,conflictAt:0};
  const project={id:"p",project_owner_email:actor.email,client_id:"client",revision:1,sales_email:"sales@example.test",status:"制作中"};
  const client={id:"client",owner_email:"sales@example.test",revision:1};
  const state={links:[] as Row[],aliases:[] as Row[],logs:[] as Row[],receipts:[] as Row[],readCount:0,granted:true,locked:false,disabled:false,taskStatus:"已交付",subject:"Title",tombstones:new Map<string,string>(),history:[] as string[],pending:false,failT03:"",merged:"99",stage:"4243065539",language:"",due:"",owner:"",projectLink:null as Row|null,held:[] as string[]};
  const access=async (query:string,args:unknown[]=[])=>{
    if(query.startsWith("SELECT 1 AS ok WHERE")) return [state.granted?[{ok:1}]:[]];
    if(query===sql.C01) return [[{id:"conn",portal_id:"1",pipeline_id:"22",revision:1,mode,lease_owner:null}]];
    if(query.startsWith("SELECT c.id FROM clients c WHERE c.id=?"))return [args[0]===client.id && !state.disabled?[{id:client.id}]:[]];
    if(query===sql.K01) return [[{now_ms:Date.now()}]];
    if(query===sql.B07) return [args[0]===project.id?[project]:[]];
    if(query.startsWith("SELECT email FROM accounts")) return [args[0]===project.sales_email?[{email:project.sales_email}]:[]];
    if(query===sql.B06) return [args[0]===client.id && !state.disabled?[client]:[]];
    if(query.startsWith("SELECT id,revision,video_id")) return [["en","zh"].includes(String(args[0])) && args[1]==="p"?[{id:args[0],revision:1,video_id:"v",status:state.taskStatus}]:[]];
    if(query.startsWith("SELECT scope_id FROM business_deletion_locks")) return [state.locked?[{scope_id:"project:p"}]:[]];
    if(query===sql.T01) {const value=state.tombstones.get(String(args[0]));return [value?[{deleted_at:value}]:[]];}
    if(query===sql.T03) {
      const [externalId,stamp]=args.map(String);
      if(externalId===state.failT03 || state.tombstones.get(externalId)!==stamp) return [{affectedRows:0}];
      state.tombstones.delete(externalId);return [{affectedRows:1}];
    }
    if(query===sql.J12) return [state.pending?[{sequence_no:1}]:[]];
    if(query===sql.J07) {const n=state.history.length;state.history=[];return [{affectedRows:n}];}
    if(query===sql.A04) {
      const prior=state.aliases.length;state.aliases=state.aliases.filter(a=>a.link_id!==args[0]);
      return [{affectedRows:prior-state.aliases.length}];
    }
    if(query===sql.L08) {
      const prior=state.links.length;state.links=state.links.filter(l=>l.id!==args[0] || l.revision!==args[1]);
      return [{affectedRows:prior-state.links.length}];
    }
    if(query===sql.L01) return [state.aliases.filter(a=>a.external_object_id===args[2])];
    if(query===sql.L02) return [state.links.filter(l=>l.id===args[0])];
    if(query===sql.L07) return [state.links.filter(l=>l.client_id===args[0])];
    if(query===sql.J10 || query===sql.J14) return [state.pending?[{sequence_no:1}]:[]];
    if(query===sql.L04) return [state.links.filter(l=>l.project_id===args[0])];
    if(query===sql.A03) return [state.aliases.filter(a=>a.link_id===args[0])];
    if(query===sql.A01) {state.aliases.push({external_object_id:String(args[2]),link_id:String(args[3]),alias_kind:String(args[4])});return [{affectedRows:1}];}
    if(query===sql.L05) {state.links.push({id:String(args[0]),connection_id:"conn",external_object_id:String(args[2]),client_id:String(args[3]),
      project_id:String(args[5]),language_project_id:args[6] as string|null,sync_state:String(args[8]),revision:1});return [{affectedRows:1}];}
    if(query===sql.L06) {const row=state.links.find(l=>l.id===args.at(-2));assert.ok(row);row.revision=Number(row.revision)+1;return [{affectedRows:1}];}
    if(query===sql.R02) return [state.receipts.filter(r=>r.action===args[0] && r.actor===args[1] && r.subject===args[2]).map(r=>({details_json:r.details}))];
    if(query===sql.R01) {state.receipts.push({action:String(args[1]),actor:String(args[2]),subject:String(args[3]),details:String(args[4])});return [{affectedRows:1}];}
    if(query.startsWith("INSERT INTO audit_logs")) {state.logs.push({action:String(args[0]),actor:String(args[1]),subject:String(args[2]),details:String(args[3])});return [{affectedRows:1}];}
    if(query===psql.P69 || query===psql.P70) return [scope.shared && args[0]==="p"?[{project_id:"p",connection_id:"conn",project_link_id:scope.shared.id}]:[]];
    if(query===psql.P06 || query===psql.P72) return [scope.shared?.id===args[0]?[scope.shared]:[]];
    if(query===psql.P14 && ++scope.locks===scope.conflictAt) return [[{id:"other",project_id:"p"}]];
    if(query===psql.P14 || query===psql.P71) return [state.projectLink?[state.projectLink]:[]];
    if(query===psql.P43) return [state.held.includes(String(args[0]))?[{sequence_no:9}]:[]];
    // Round 7A, Codex review 5: an open create, and what was read back of its Ticket (`readBack`: its ID, then those merged into it).
    if(query===psql.P100) {const readBack=(state as unknown as {readBack?:string[]}).readBack ?? [];
      return [readBack.length?[{remote_object_id:null,conflict_snapshot_json:JSON.stringify({remote:{id:readBack[0],properties:{hs_merged_object_ids:readBack.slice(1).join(";")}}}),here:0}]:[]];}
    if(query===psql.P115) return [[]];
    if(query===psql.P102) return [scope.shared?.unsettled?[{sequence_no:1}]:[]];
    // Round 7A review 3 (N02): no create of a project linked many-to-one is being confirmed here.
    if(query===psql.P113) return [[]];
    if(query.startsWith("SELECT status FROM language_projects")) return [[{status:state.taskStatus}]];
    if(query.startsWith("SELECT language_code FROM language_projects")) return [["en","zh"].includes(String(args[0])) && args[1]==="p"?[{language_code:args[0]==="en"?"en-US":"zh-CN"}]:[]];
    throw Error("Unexpected SQL in binding scope test");
  };
  const c={execute:access} as unknown as PoolConnection;
  const service={config:{...config,ownerEmails:{"matched":"sales@example.test"}},key:"synthetic-only-key-of-at-least-32-bytes",db:{async transaction<T>(fn:(c:PoolConnection)=>Promise<T>) {
    const original=structuredClone(state);
    try {return await fn(c);} catch(err){Object.assign(state,original);throw err;}
  }},async read(id:string):Promise<HubSpotTicket>{
    state.readCount++;
    return {id,portalId:"1",archived:false,primaryCompanyId:"10",properties:{subject:state.subject,hs_pipeline:"22",hs_pipeline_stage:state.stage,aigc_language:state.language,target_completion_date:state.due,hubspot_owner_id:state.owner,
      service_type:"video_generation",hs_lastmodifieddate:"2026-12-05T01:00:00.000Z",hs_merged_object_ids:id==="77"?state.merged:null}};
  }};
  const lookup=async(body:ReturnType<typeof req>)=>(await bindTicket(actor,body,false,service)).confirmationTicket as string;
  const confirm=(body:ReturnType<typeof req>,token:string)=>bindTicket(actor,{...body,confirmationTicket:token},true,service);
  return {state,project,c,lookup,confirm,service,scope};
}
function scopedFixture(shape:"exclusive"|"shared"|"both") {
  const f=fixture();
  const row={connection_id:"conn",client_id:"client",confirmed_company_id:"10",external_project_id:"5001",
    sync_state:"synced",raw_snapshot_json:'{"ticketIds":["77"]}',released_ticket_ids:"[]"};
  if(shape!=="exclusive") f.scope.shared={...row,id:"many",binding_model:"shared",project_id:null};
  if(shape!=="shared") f.state.projectLink={...row,id:"one",binding_model:"exclusive",project_id:"p"};
  f.service.config.companyClients={};
  return f;
}
const scope409=(e:unknown)=>e instanceof PublicError && e.status===409 && e.code==="HUBSPOT_SCOPE_CONFLICT";

for(const change of [{external_project_id:"5002"},{sync_state:"pending_review"},{intake_flags_json:'["remote_ticket_overflow"]'},
  {unsettled:1}])test("manual confirmation cannot follow a changed shared scope "+JSON.stringify(change),async()=>{
  const {scope,lookup,confirm,state}=scopedFixture("shared");
  const body=req("77","en"),proof=await lookup(body);
  Object.assign(scope.shared!,change);
  await assert.rejects(confirm(body,proof),{status:409});
  assert.equal(state.links.length,0);
});

test("a Ticket of the baseline is bound by hand like an added one",async()=>{
  const open=scopedFixture("shared");
  open.scope.shared!.baseline_ticket_ids='["77"]';
  open.state.stage="4243065534";
  const body=req("77","en");
  await open.confirm(body,await open.lookup(body));
  assert.deepEqual(open.state.links.map(l=>[l.external_object_id,l.language_project_id]),[["77","en"]]);
});

// Louie 2026-12-18: a Ticket Completed in HubSpot is linked, as history, only when AIGC has delivered the same work.
for(const baseline of [true,false])test("a Completed Ticket needs its delivered language version "+(baseline?"(baseline)":"(added)"),async()=>{
  const busy=scopedFixture("shared");
  if(baseline)busy.scope.shared!.baseline_ticket_ids='["77"]';
  busy.state.stage="4243065539";busy.state.taskStatus="制作中";
  await assert.rejects(busy.lookup(req("77","en")),{status:409,code:"TICKET_STAGE_MISMATCH"});
  assert.equal(busy.state.links.length,0);
  const done=scopedFixture("shared");
  if(baseline)done.scope.shared!.baseline_ticket_ids='["77"]';
  done.state.stage="4243065539";done.state.taskStatus="已交付";
  const body=req("77","en");
  await done.confirm(body,await done.lookup(body));
  assert.deepEqual(done.state.links.map(l=>[l.external_object_id,l.sync_state]),[["77","history_only"]]);
  // The work went back into production between the lookup and the confirmation: the confirmation is refused too.
  const late=scopedFixture("shared");
  if(baseline)late.scope.shared!.baseline_ticket_ids='["77"]';
  late.state.stage="4243065539";late.state.taskStatus="已交付";
  const proof=await late.lookup(body);late.state.taskStatus="制作中";
  await assert.rejects(late.confirm(body,proof),{status:409});
  assert.equal(late.state.links.length,0);
});

test("binding checks confirmed company, members and released aliases for either scope and rejects conflicts",async()=>{
  for(const shape of ["exclusive","shared"] as const) {
    const {state,scope,lookup}=scopedFixture(shape);
    assert.ok(await lookup(req("77",null)));
    await assert.rejects(lookup(req("78",null)),{code:"TICKET_NOT_IN_PROJECT"});
    (scope.shared ?? state.projectLink)!.released_ticket_ids='["99"]';
    await assert.rejects(lookup(req("77",null)),{status:409});
  }
  await assert.rejects(scopedFixture("both").lookup(req("77",null)),scope409);
});

test("diff resolution follows the confirmed company in both scopes and returns scope 409 at either check",async()=>{
  for(const shape of ["exclusive","shared","both","late"] as const) {
    const {state,scope,service}=scopedFixture(shape==="late"?"shared":shape);
    state.stage="4243065534";
    const ticket={...await service.read("77"),projectIds:["5001"]};
    state.links.push({id:"l",connection_id:"conn",external_object_id:"77",client_id:"client",project_id:"p",language_project_id:null,
      revision:1,sync_state:"pending_review",intake_flags_json:"[]",raw_snapshot_json:JSON.stringify(ticket),hs_merged_object_ids:'["99"]',
      conflict_snapshot_json:JSON.stringify({base:ticket,remote:ticket}),remote_modified_ms:Date.parse(ticket.properties.hs_lastmodifieddate!)});
    if(shape==="both") {await assert.rejects(diffTicket(actor,"l",service),scope409);continue}
    const view=await diffTicket(actor,"l",service);
    // Two inspections precede the final company check.
    if(shape==="late") scope.conflictAt=scope.locks+3;
    const result=resolveTicket(actor,"l",{...view,decision:"keep_local",receiptId:crypto.randomUUID()},service);
    if(shape==="late") await assert.rejects(result,scope409);
    else assert.equal((await result).syncState,"synced");
  }
});

test("live Project members use an unlocked external ID for either scope and reject conflicts before GET",async()=>{
  for(const shape of ["exclusive","shared","both"] as const) {
    const {scope,service}=scopedFixture(shape);
    const ids:string[]=[];
    const opts={...service,transport:{async readProject(id:string){ids.push(id);return {id,portalId:"1",archived:false,ticketIds:["77"]}}}};
    const symbol=Symbol.for("lifewood.hubspot.sync");
    const original=Reflect.get(globalThis,symbol);
    try {
      Reflect.set(globalThis,symbol,{opts});
      if(shape==="both") await assert.rejects(readHubSpotProjectMembers("p"),{status:409});
      else assert.deepEqual(await readHubSpotProjectMembers("p"),{externalProjectId:"5001",ticketIds:["77"]});
      assert.deepEqual(ids,shape==="both"?[]:["5001"]);
      assert.equal(scope.locks,0);
    } finally {
      if(original===undefined) Reflect.deleteProperty(globalThis,symbol);
      else Reflect.set(globalThis,symbol,original);
    }
  }
});

test("platform summary advertises scoped reconciliation without exposing snapshots or jobs",async()=>{
  const {state,service,project}=fixture();
  state.pending=true;
  state.links.push({id:"link",client_id:"client",project_id:"p",connection_id:"conn",language_project_id:null,
    sync_state:"pending_review",head_sequence_no:1,conflict_snapshot_json:'{"changeRequest":"partial_acceptance"}',
    raw_snapshot_json:'{"properties":{"hs_pipeline_stage":"4243065539","unlisted":"private"}}',intake_flags_json:"[]",revision:2});
  const summary=()=>hubSpotPlatformSummary(service.db,actor,["client"],true);
  const view=await summary();
  assert.deepEqual(view.links[0].actions,["diff","reconcile"]);
  assert.doesNotMatch(JSON.stringify(view),/private|raw_snapshot|sequence_no/);
  assert.deepEqual((await hubSpotPlatformSummary(service.db,actor,["client"],false)).links[0].actions,["diff"]);
  // UAT S2-B4: after an ownership change the diff is always refused, so it is not offered; moved content stays hidden.
  state.links[0].intake_flags_json='["ownership_changed"]';
  const moved=(await hubSpotPlatformSummary(service.db,actor,["client"],false)).links[0];
  assert.deepEqual(moved.actions,[]);
  assert.equal(moved.stage,null);
  state.links[0].intake_flags_json="[]";
  project.project_owner_email="other@example.test";
  assert.deepEqual((await summary()).links,[]);
});
test("Ticket creation requires both runtime flags and controlled bidirectional mode",async()=>{
  for(const mode of ["off","readonly_poll","controlled_bidirectional"]){
    let transactions=0;
    const {service}=fixture(mode);
    const tracked={transaction:async<T>(fn:(c:PoolConnection)=>Promise<T>)=>{transactions++;return service.db.transaction(fn);}};
    for(const createEnabled of [false,true])for(const uniqueRequestPropertyVerified of [false,true]){
      transactions=0;
      const view=await hubSpotPlatformSummary(tracked,actor,[],false,{createEnabled,uniqueRequestPropertyVerified});
      assert.equal(transactions,1);
      assert.match(view.serverBusinessDate ?? "",/^\d{4}-\d{2}-\d{2}$/);
      assert.equal(view.createEnabled,mode==="controlled_bidirectional" && createEnabled && uniqueRequestPropertyVerified);
    }
    assert.equal((await hubSpotPlatformSummary(service.db,actor,[],false)).createEnabled,false);
    // With a write allowlist, request-level creation never happens: no promise of a new HubSpot Ticket.
    assert.equal((await hubSpotPlatformSummary(service.db,actor,[],false,{createEnabled:true,uniqueRequestPropertyVerified:true,writeProjectAllowlist:["p-uat"]})).createEnabled,false);
  }
});
test("PM staging summary exposes only approved Ticket fields even with an original description",async()=>{
  const {state,service}=fixture();
  const props={content:"Submitted brief",subject:"Ticket title",service_type:"video_generation",aigc_language:"Turkish",
    aigc_video_duration:"30 seconds",aigc_video_style:"Animation",planned_video_quantity:"4",aigc_start_date:"2026-11-01",
    target_completion_date:"2026-12-01",hold_reason:"Review",rework_reason:"Content Error;Other",rework_status:"Pending",
    rework_notes:"Revise captions",acceptance_status:"Accepted",acceptance_date:"2026-12-05",actual_completion_date:"2026-12-04",
    contact_email:"private@example.test",hubspot_owner_id:"private-owner",unlisted:"private-value"};
  const row:Row={id:"link",external_object_id:"70",client_id:"client",project_id:null,language_project_id:null,request_id:null,
    connection_id:"conn",binding_mode:"auto_intake",sync_state:"staging",intake_flags_json:'["unmapped_language"]',revision:2,
    remote_modified_ms:"1796428800000",external_due_date:null,raw_snapshot_json:JSON.stringify({properties:props,contacts:["private-contact"]})};
  state.links.push(row);
  const view=()=>hubSpotPlatformSummary(service.db,actor,["client"],false);
  assert.deepEqual((await view()).links,[{id:"link",ticketId:"70",clientId:"client",bindingMode:"auto_intake",requestId:null,
    projectId:null,languageProjectId:null,stage:null,syncState:"staging",flags:["unmapped_language"],revision:2,actions:[],
    description:{original:"Submitted brief",text:"Submitted brief",source:"original_content"},subject:"Ticket title",serviceType:"video_generation",
    sourceLanguage:"Turkish",duration:"30 seconds",style:"Animation",plannedQuantity:4,startDate:"2026-11-01",externalDueDate:"2026-12-01",
    holdReason:"Review",reworkReason:"Content Error;Other",reworkStatus:"Pending",reworkNotes:"Revise captions",acceptanceStatus:"Accepted",
    acceptanceDate:"2026-12-05",actualCompletionDate:"2026-12-04",remoteModifiedMs:1796428800000}]);
  row.external_due_date="2026-11-30";
  row.remote_modified_ms=null;
  for(const [quantity,expected] of [["0",0],["",null],["bad",null],[null,null]] as const){
    row.raw_snapshot_json=JSON.stringify({properties:{planned_video_quantity:quantity}});
    const [item]=(await view()).links;
    assert.equal(item.plannedQuantity,expected);
    assert.equal(item.externalDueDate,"2026-11-30");
    assert.equal(item.remoteModifiedMs,null);
    assert.equal(item.subject,null);
    assert.equal(item.description.source,"structured_fallback");
  }
  state.disabled=true;
  assert.deepEqual((await view()).links,[]);
});
// Many-to-one Spec, T4.6: where the language of a Ticket is checked when it is bound by hand. Recorded as it is today.
test("a Ticket's language is held to the language task only when the project is linked to a HubSpot Project",async()=>{
  // No HubSpot Project (a Ticket bound to a plain project, as in Ticket intake): bound whatever language the Ticket names.
  const plain=fixture();plain.state.language="Japanese";
  assert.ok(await plain.lookup(req("77","en")));
  // Linked, one-to-one or many-to-one: a Ticket of another language is refused for that task; its own language passes,
  // and so does a Ticket taken for the whole project.
  for(const shape of ["exclusive","shared"] as const) {
    const {state,lookup}=scopedFixture(shape);
    state.language="Japanese";
    await assert.rejects(lookup(req("77","en")),{status:409,code:"TICKET_LANGUAGE_MISMATCH"});
    assert.ok(await lookup(req("77",null)));
    state.language="English";
    assert.ok(await lookup(req("77","en")));
  }
});

test("manual historical binding supports disjoint languages, rejects overlap and preserves confirmation idempotency",async()=>{
  const {state,lookup,confirm}=fixture(), a=req("77","en");
  const token=await lookup(a), receipt=await confirm(a,token);
  assert.equal(receipt.syncState,"history_only");assert.equal(state.readCount,2);
  assert.equal(state.links.length,1);assert.deepEqual(state.aliases.map(row=>row.alias_kind),["primary","merged"]);
  assert.deepEqual(await confirm(a,token),receipt);assert.equal(state.readCount,2);
  assert.deepEqual(state.logs.map(log=>log.action),["hubspot.bind.lookup","hubspot.bind.confirm"]);
  for(const scope of [req("78","en"),req("78",null),req("99","zh")]) await assert.rejects(lookup(scope),{status:409});
  await assert.rejects(lookup(req("78","foreign_language_task")),{status:404});
  const b=req("78","zh");await confirm(b,await lookup(b));assert.equal(state.links.length,2);
  const whole=fixture(), w=req("1",null);await whole.confirm(w,await whole.lookup(w));
  await assert.rejects(whole.lookup(req("2",null)),{status:409});
  await assert.rejects(whole.lookup(req("2","en")),{status:409});
});
test("binding confirmation rechecks role grant, project owner, customer state, recycle lock, versions and freshly read CRM data",async()=>{
  for(const why of ["grant","owner","disabled","recycle","version","remote"] as const) {
    const {state,project,lookup,confirm}=fixture(),scope=req("77","en");
    const token=await lookup(scope);
    if(why==="grant") state.granted=false;
    if(why==="owner") project.project_owner_email="next@example.test";
    if(why==="disabled") state.disabled=true;
    if(why==="recycle") state.locked=true;
    if(why==="version") project.revision++;
    if(why==="remote") state.subject="changed remotely";
    await assert.rejects(confirm(scope,token),{status:why==="grant"?403:why==="version" || why==="remote"?409:404});
    assert.equal(state.readCount,why==="remote"?2:1);assert.equal(state.links.length,0);
  }
});
test("history-only Ticket visibility follows current project and customer scope",async()=>{
  const {state,project,c,lookup,confirm}=fixture(),scope=req("77","en");const {linkId}=await confirm(scope,await lookup(scope));
  assert.equal((await visibleLink(c,actor,linkId)).link.external_object_id,"77");
  project.project_owner_email="next@example.test";await assert.rejects(visibleLink(c,actor,linkId),{status:404});
  project.project_owner_email=actor.email;state.disabled=true;await assert.rejects(visibleLink(c,actor,linkId),{status:404});
});

test("five roles, disabled accounts and individual grants control integration access",async()=>{
  async function check(role:PublicAccount["access"],action:"read"|"manage"|"bind",grants:string[],active=true) {
    const checked:string[]=[];
    const result=await actorFor("fixture@example.test",action,async()=>({
      async getAccount(email){return active?{email,name:"synthetic",initials:"S",access:role,mustChangePassword:false}:null;},
      async guard(_,permission){
        checked.push(permission);
        if(!grants.includes(permission)) throw new PublicError("Missing permission",403);
        return {sql:"fixture_guard",values:[]};
      },
    }));
    return {result,checked};
  }
  const all=["projects.manage","requests.create","integrations.hubspot.bind"];
  for(const role of ["production","quality","system"] as const) for(const action of ["read","manage","bind"] as const)
    await assert.rejects(check(role,action,all),{status:403});
  assert.deepEqual((await check("client","read",all)).checked,["requests.create"]);
  for(const action of ["manage","bind"] as const) await assert.rejects(check("client",action,all),{status:403});
  for(const granted of [[],["projects.manage"],["integrations.hubspot.bind"]]) await assert.rejects(check("project","bind",granted),{status:403});
  assert.deepEqual((await check("project","bind",all)).checked,["projects.manage","integrations.hubspot.bind"]);
  await assert.rejects(check("project","read",all,false),{status:401});
});

test("staging without a verified customer is hidden from sales and project managers",async()=>{
  const c={async execute(q:string) {assert.equal(q,sql.L02);return [[{id:"link",sync_state:"staging",client_id:null,project_id:null,request_id:null}]];}} as unknown as PoolConnection;
  for(const role of ["client","project"] as const) await assert.rejects(visibleLink(c,{...actor,role},"link"),{status:404});
});

test("explicit tombstone override binds all primary/merged deletion times, target and reason in two scoped audits",async()=>{
  const {state,lookup,confirm,service}=fixture();
  const normal=req("77","en"), override={...normal,tombstoneOverrideReason:"Restore approved synthetic ticket"};
  state.tombstones.set("77","2026-12-01T07:00:00.000Z");
  state.tombstones.set("99","2026-12-02T03:00:00.000Z");
  await assert.rejects(lookup(normal),err=>err instanceof PublicError && err.status===409 && err.code==="TOMBSTONE_OVERRIDE_REQUIRED");
  await assert.rejects(bindTicket({...actor,role:"client"},override,false,service),{status:403});
  const result=await bindTicket(actor,override,false,service);
  const aliases=[{externalId:"77",deletedAt:state.tombstones.get("77")},{externalId:"99",deletedAt:state.tombstones.get("99")}];
  assert.deepEqual(result.overrideReview,{reason:override.tombstoneOverrideReason,aliases});
  assert.equal(state.tombstones.size,2);assert.equal(state.links.length,0);
  const token=String(result.confirmationTicket);
  await assert.rejects(confirm({...normal,languageProjectId:"zh"},token),{status:409});
  await assert.rejects(confirm(normal,token),{status:409});
  await assert.rejects(bindTicket(actor,{...override,tombstoneOverrideReason:"Replacement reason",confirmationTicket:token},true,service),{status:409});
  const receipt=await confirm(override,token);
  assert.equal(receipt.syncState,"history_only");assert.equal(state.tombstones.size,0);
  assert.deepEqual(await confirm(override,token),receipt);assert.equal(state.logs.length,2);
  for(const audit of state.logs) {
    assert.equal(audit.actor,actor.email);
    const d=JSON.parse(String(audit.details));
    assert.equal(d.projectId,"p");assert.equal(d.languageProjectId,"en");assert.deepEqual(d.overrideReview,result.overrideReview);
  }
});
test("tombstone CAS, updated deletion times, and changed alias sets invalidate the restore and preserve the group",async()=>{
  for(const field of ["cas","timestamp","aliases"] as const) {
    const {state,lookup,confirm}=fixture();
    const body={...req("77","en"),tombstoneOverrideReason:"Verified recovery"};
    state.tombstones.set("77","timeA");state.tombstones.set("99","timeB");
    const token=await lookup(body);
    if(field==="cas") state.failT03="99";
    if(field==="timestamp") state.tombstones.set("99","later");
    if(field==="aliases") state.merged="99;123";
    const before=[...state.tombstones];
    await assert.rejects(confirm(body,token),{status:409});assert.deepEqual([...state.tombstones],before);
    assert.equal(state.links.length,0);assert.equal(state.logs.length,1);
  }
});
test("staging replacement keeps prior aliases, assigns a fresh link ID and preserves existing job evidence",async()=>{
  for(const evidence of ["none","pending","terminal"] as const) {
    const {state,lookup,confirm}=fixture();
    state.links.push({id:"staged",connection_id:"conn",external_object_id:"77",client_id:"client",binding_mode:"auto_intake",
      project_id:null,request_id:null,head_sequence_no:null,sync_state:"staging",revision:3,intake_flags_json:"[]"});
    state.aliases.push(...["77","55"].map((external_object_id,i)=>({external_object_id,link_id:"staged",alias_kind:i?"merged":"primary"})));
    state.tombstones.set("55","prior-delete");
    const body={...req("77","en"),tombstoneOverrideReason:"Restore the prior merged alias"};
    if(evidence==="pending") {state.pending=true;await assert.rejects(lookup(body),{status:409});continue;}
    const token=await lookup(body);
    if(evidence==="terminal") {
      state.history.push("applied");
      await assert.rejects(confirm(body,token),{status:409});assert.deepEqual(state.history,["applied"]);
      assert.equal(state.links[0].id,"staged");assert.equal(state.tombstones.get("55"),"prior-delete");continue;
    }
    const receipt=await confirm(body,token);
    assert.notEqual(receipt.linkId,"staged");assert.equal(state.links.length,1);assert.equal(state.tombstones.size,0);
    assert.deepEqual(state.aliases.map(a=>a.external_object_id).sort(),["55","77","99"]);
    assert.ok(state.aliases.every(a=>a.link_id===receipt.linkId));
  }
});

test("restoring an active Ticket rechecks intake admission before clearing any tombstones",async()=>{
  const {state,lookup,confirm}=fixture();
  state.stage="4243065534";state.tombstones.set("77","previous-delete");
  const body={...req("77","en"),tombstoneOverrideReason:"Resume the verified active project"};
  await assert.rejects(lookup(body),{status:409});
  state.due="2026-12-05";state.language="Japanese";state.owner="matched";
  const token=await lookup(body);
  state.owner="";
  await assert.rejects(confirm(body,token),{status:409});assert.equal(state.tombstones.size,1);
  state.owner="matched";
  const result=await confirm(body,token);assert.equal(result.syncState,"synced");assert.equal(state.tombstones.size,0);
});
test("binding lookup rejects archived/terminated projects and terminated language tasks",async()=>{
  const fx=fixture();
  fx.project.status="已归档";
  await assert.rejects(fx.lookup(req("77","en")),{status:409});
  fx.project.status="已终止";
  await assert.rejects(fx.lookup(req("77","en")),{status:409});
  fx.project.status="制作中";
  fx.state.taskStatus="已终止";
  await assert.rejects(fx.lookup(req("77","en")),{status:409});
});
test("platform summary omits archived projects without failing healthy links, avoids FOR UPDATE locks, and advertises reconcile for verify_completion_receipt",async()=>{
  const executed:string[]=[];
  const fx=fixture("controlled_bidirectional");
  fx.state.links.push(
    {id:"archived-link",client_id:"client",project_id:"archived-proj",connection_id:"conn",language_project_id:null,
      external_object_id:"71",sync_state:"synced",head_sequence_no:null,conflict_snapshot_json:null,
      raw_snapshot_json:'{"properties":{"hs_pipeline_stage":"4243065535"}}',intake_flags_json:"[]",revision:1},
    {id:"verify-link",client_id:"client",project_id:"p",connection_id:"conn",language_project_id:null,
      external_object_id:"72",sync_state:"pending_review",head_sequence_no:null,
      conflict_snapshot_json:'{"base":{"properties":{}},"remote":{"properties":{"hs_pipeline_stage":"4243065539"}}}',
      raw_snapshot_json:'{"properties":{"hs_pipeline_stage":"4243065539"}}',intake_flags_json:'["verify_completion_receipt"]',revision:1}
  );
  const rawDb={async transaction<T>(fn:(c:PoolConnection)=>Promise<T>){
    return fx.service.db.transaction(c=>fn({execute:async(q:string,args:unknown[]=[])=>{
      executed.push(q);
      if(q===sql.B07 && args[0]==="archived-proj") return [[{id:"archived-proj",project_owner_email:actor.email,client_id:"client",revision:1,sales_email:"sales@example.test",status:"已归档"}]];
      return c.execute(q,args as never);
    }} as unknown as PoolConnection));
  }};
  const view=await hubSpotPlatformSummary(rawDb,actor,["client"],true);
  assert.equal(view.links.length,1);
  assert.equal(view.links[0].id,"verify-link");
  assert.deepEqual(view.links[0].actions,["diff","reconcile"]);
  assert.equal(executed.includes(sql.J10),false);
});
test("delivery-only Sales summary lists only its sign-off links read-only, without requests access, actions or intake data",async()=>{
  const sales:Actor={role:"client",email:"courier@example.test",guards:[{sql:"delivery_grant",values:[]}]};
  const executed:{query:string;args:unknown[]}[]=[];
  const signOff={id:"own",client_id:"client",project_id:"p-own",connection_id:"conn",language_project_id:null,external_object_id:"81",binding_mode:"auto_intake",
    request_id:"secret-request",sync_state:"synced",head_sequence_no:null,conflict_snapshot_json:null,revision:3,intake_flags_json:"[]",
    raw_snapshot_json:JSON.stringify({properties:{hs_pipeline_stage:"4243065534",subject:"Confidential subject",content:"Original private brief",hold_reason:null}})};
  const db={async transaction<T>(fn:(c:PoolConnection)=>Promise<T>){return fn({execute:async(query:string,args:unknown[]=[])=>{
    executed.push({query,args});
    if(query===sql.C01) return [[{id:"conn",portal_id:"1",pipeline_id:"22",revision:1,mode:"controlled_bidirectional",outbound_milestones:1}]];
    if(query.startsWith("SELECT 1 AS ok WHERE")) return [[{ok:1}]];
    if(query===sql.L12) return [args[1]===sales.email?[signOff]:[]];
    if(query===sql.L07) return [[signOff]];
    if(query===sql.L02) return [[signOff]];
    throw Error("Unexpected SQL in delivery summary test: "+query.slice(0,40));
  }} as unknown as PoolConnection);}};
  const view=await hubSpotPlatformSummary(db,sales,[],false,{createEnabled:true,uniqueRequestPropertyVerified:true},{intake:false,delivery:true});
  assert.equal(view.requestsAccess,false);assert.equal(view.createEnabled,false);assert.deepEqual(view.actions,[]);
  assert.equal(view.links.length,1);
  const [link]=view.links;
  assert.deepEqual([link.id,link.projectId,link.ticketId,link.stage,link.syncState,link.actions],["own","p-own","81","Not Started","synced",[]]);
  assert.equal(link.requestId,null);assert.equal(link.subject,null);assert.equal(link.description.original,null);
  assert.doesNotMatch(JSON.stringify(view),/Confidential subject|Original private brief|secret-request|raw_snapshot/);
  // Delivery-only never walks the intake (customer-owner) path; the query is keyed by connection and signer.
  assert.equal(executed.some(({query})=>query===sql.L07),false);
  assert.deepEqual(executed.find(({query})=>query===sql.L12)?.args,["conn",sales.email]);
  // The sign-off query covers only live projects the actor signs off, never project-less staging or recycled links.
  for(const clause of ["JOIN projects p ON p.id=l.project_id","p.sales_email=?","l.sync_state<>'paused_recycled'","p.status NOT IN ('已归档','已终止')",
    "cl.status<>'Disabled'","business_deletion_locks","lp.status<>'已终止'"]) assert.ok(sql.L12.includes(clause),clause);
  assert.doesNotMatch(sql.L12,/FOR UPDATE/);
  signOff.raw_snapshot_json=JSON.stringify({localRework:true,properties:{hs_pipeline_stage:"4247902939",rework_status:"In Rework"}});
  const own=await hubSpotPlatformSummary(db,sales,[],false,null,{intake:false,delivery:true});
  assert.equal(own.links[0].localRework,true);
  assert.deepEqual(own.links[0].actions,[]);
  // Default callers keep the intake view unchanged.
  assert.equal((await hubSpotPlatformSummary(db,{...sales,guards:[]},[],false)).requestsAccess,true);
});
test("Sales with intake and delivery merges sign-off links of customers owned by others without granting them actions",async()=>{
  const {state,service}=fixture("controlled_bidirectional");
  state.links.push({id:"intake",client_id:"client",project_id:"p",connection_id:"conn",language_project_id:null,external_object_id:"80",
    sync_state:"pending_review",head_sequence_no:null,conflict_snapshot_json:'{"base":{"properties":{}},"remote":{"properties":{}}}',
    raw_snapshot_json:'{"properties":{"hs_pipeline_stage":"4243065534"}}',intake_flags_json:"[]",revision:1});
  const other={id:"other-owner",client_id:"other-client",project_id:"p-other",connection_id:"conn",language_project_id:null,external_object_id:"82",
    binding_mode:"auto_intake",sync_state:"synced",head_sequence_no:null,conflict_snapshot_json:null,revision:1,intake_flags_json:"[]",
    raw_snapshot_json:'{"properties":{"hs_pipeline_stage":"4243065535"}}'};
  const db={async transaction<T>(fn:(c:PoolConnection)=>Promise<T>){return service.db.transaction(c=>fn({execute:async(query:string,args:unknown[]=[])=>
    query===sql.L12?[[state.links[0],other]]:c.execute(query,args as never)} as unknown as PoolConnection));}};
  const sales:Actor={role:"client",email:"sales@example.test",guards:[{sql:"intake_grant",values:[]},{sql:"delivery_grant",values:[]}]};
  const view=await hubSpotPlatformSummary(db,sales,["client"],false,null,{intake:true,delivery:true});
  assert.equal(view.requestsAccess,true);assert.deepEqual(view.actions,["sync"]);
  assert.deepEqual(view.links.map(link=>[link.id,link.actions]),[["intake",["diff"]],["other-owner",[]]]);
});

test("§9.17 with an intake scope a Ticket is never bound by hand to a project not linked to its HubSpot Project",async()=>{
  const {lookup,service,state}=fixture();
  service.config={...service.config,intakeUnit:"project",intakeProjectAllowlist:["5001"]};
  await assert.rejects(lookup(req("77","en")),{status:409,code:"TICKET_OUT_OF_SCOPE"});
  assert.equal(state.links.length,0);
  // Linked to its Project: the usual membership rules apply and it binds.
  state.projectLink={id:"pl",project_id:"p",external_project_id:"5001",sync_state:"synced",raw_snapshot_json:JSON.stringify({primaryCompanyId:"10",ticketIds:["77"]}),released_ticket_ids:"[]"};
  assert.ok(await lookup(req("77","en")));
});

test("a Ticket the PM released, or one an open AIGC create holds, is never bound by hand, through any alias",async()=>{
  const snapshot=JSON.stringify({primaryCompanyId:"10",ticketIds:["77"]});
  for(const [name,patch] of [["primary released",{released:["77"]}],["merged alias released",{released:["99"]}],["alias held by an open create",{held:["99"]}],
    // Codex review 5: an open create knows the Ticket only by what was read back of it (a Ticket 99 was merged into).
    ["alias read back by an open create",{readBack:["5005","99"]}]] as [string,{released?:string[];held?:string[];readBack?:string[]}][]) {
    const {state,lookup}=fixture();
    state.projectLink={id:"pl",project_id:"p",external_project_id:"5001",sync_state:"synced",raw_snapshot_json:snapshot,released_ticket_ids:JSON.stringify(patch.released??[])};
    state.held=patch.held??[];
    (state as unknown as {readBack?:string[]}).readBack=patch.readBack;
    await assert.rejects(lookup(req("77","en")),{status:409},name);
    assert.equal(state.links.length,0,name);
  }
  // Control: the same Ticket, neither released nor held, binds.
  const {state,lookup,confirm}=fixture();
  state.projectLink={id:"pl",project_id:"p",external_project_id:"5001",sync_state:"synced",raw_snapshot_json:snapshot,released_ticket_ids:"[]"};
  const a=req("77","en");await confirm(a,await lookup(a));
  assert.equal(state.links.length,1);
});

// Many-to-one Spec, round 4 (Codex review 1, finding 4): since a project can be taken off one HubSpot Project and linked to
// another, the Tickets read live belong to the Project they were read from, and to no other.
test("a Ticket is bound by hand only against the Tickets of the HubSpot Project the project is linked to at that moment",async()=>{
  for(const shape of ["exclusive","shared"] as const) {
    // Read from Project 5009 (the project was linked to it when the read started); the project is linked to 5001 now.
    const moved=scopedFixture(shape);
    Object.assign(moved.service,{projectMembers:async()=>({externalProjectId:"5009",ticketIds:["77"]})});
    await assert.rejects(moved.lookup(req("77",null)),{status:409,code:"HUBSPOT_CONFLICT"},shape);
    assert.deepEqual(moved.state.links,[]);
    // The read found no linked Project, and one is there now.
    const late=scopedFixture(shape);
    Object.assign(late.service,{projectMembers:async()=>null});
    await assert.rejects(late.lookup(req("77",null)),{status:409,code:"HUBSPOT_CONFLICT"},shape);
    // The same Project: its live Tickets decide, not the stored ones.
    const same=scopedFixture(shape);
    Object.assign(same.service,{projectMembers:async()=>({externalProjectId:"5001",ticketIds:["78"]})});
    await assert.rejects(same.lookup(req("77",null)),{code:"TICKET_NOT_IN_PROJECT"},shape);
    assert.ok(await same.lookup(req("78",null)));
    // Looked up against 5001, then linked to another Project before the PM confirmed: the confirmation is not carried over.
    const late2=scopedFixture(shape),request=req("78",null);
    Object.assign(late2.service,{projectMembers:async()=>({externalProjectId:"5001",ticketIds:["78"]})});
    const looked=await late2.lookup(request);
    Object.assign(late2.service,{projectMembers:async()=>({externalProjectId:"5009",ticketIds:["78"]})});
    await assert.rejects(late2.confirm(request,looked),{status:409,code:"HUBSPOT_CONFLICT"},shape);
    assert.deepEqual(late2.state.links,[]);
  }
});
