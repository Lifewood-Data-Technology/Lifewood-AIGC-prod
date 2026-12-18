import { hubspotTicketSubject } from "../lib/hubspot-ticket-subject.ts";
import { randomUUID } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { hubspotSql as sql } from "../db/hubspot-sql.ts";
import { readHubSpotDeliveryProof } from "../db/hubspot-delivery.ts";
import type { HubSpotProject } from "../db/hubspot-project.ts";
import { hubspotStageIds, canCloseHubSpotStage, hashHubSpotProperties, hubspotLanguageForCode, hubspotProjectStageName, hubspotPropertyNames, hubspotStageName } from "../lib/hubspot-contract.ts";
import { hubspotProjectSql as psql } from "../db/hubspot-project-sql.ts";
import { hubspotProjectScope, scopeUnavailable } from "../db/hubspot-project-scope.ts";
import { pendingProjectTickets } from "../db/hubspot-project.ts";
import { localReworkEcho,workflowEcho,sameTicketProperties,enqueueTicketRework,ticketRework,matchesRework,projectStopsTicketCreation,compareHubSpotStartDate,enqueueHubSpotStartDate,enqueueHubSpotCompletion,enqueueHubSpotNote,validTicketUpdate } from "../db/hubspot-integration.ts";
import { advanceHubSpotHead,companyForClient,companyForLink,featureEnabled,sharedProjectOnHold,isTaskOrigin,outboundCompanyFor,writeScopeAllows,calendarDay,changedInputs,completionProperties,dateInstant,hsAudit,hsConnection,hsNow,hsRows,hsWrite,lockTicketAliases,one,operationAllowed,ownedConnection,persistTicketAliases,requestSnapshot,resumeQueuedJobsAfterReview,safeTicket,ticketIds,updateHubSpotLink,validHubSpotId,type HubSpotCompletion,type HubSpotConfig,type HubSpotDatabase,type HubSpotTicket } from "../db/hubspot-integration.ts";

export interface HubSpotTransport {
  page(input:{windowStart:number;upper:number;after:string|null},signal:AbortSignal):Promise<{ids:string[];after:string|null}>;
  read(id:string,signal:AbortSignal):Promise<HubSpotTicket>;
  complete(id:string,properties:Record<string,string>,signal:AbortSignal):Promise<void>;
  update?(id:string,properties:Record<string,string>,signal:AbortSignal):Promise<void>;
  prepareCreate?(signal:AbortSignal):Promise<void>;
  create?(properties:Record<string,string>,signal:AbortSignal,primaryCompanyId:string,projectId?:string):Promise<{id:string}>;
  findByRequestId?(requestId:string,signal:AbortSignal):Promise<HubSpotTicket[]>;
  note?(ticketId:string,receiptId:string,deepLink:string,signal:AbortSignal):Promise<{id:string}>;
  findNoteReceipt?(ticketId:string,receiptId:string,signal:AbortSignal):Promise<string[]>;
  /** D-SYNC-1 §9.3: Project search window and single-Project read with Primary company and Ticket associations. */
  projectPage?(input:{windowStart:number;upper:number;after:string|null},signal:AbortSignal):Promise<{ids:string[];after:string|null}>;
  readProject?(id:string,signal:AbortSignal,purpose?:"close"):Promise<HubSpotProject>;
  /** D-SYNC-1 §9.11 Project writes: unique-key lookup, Deseret creation and completion. */
  findProjectByAigcId?(aigcProjectId:string,signal:AbortSignal):Promise<HubSpotProject[]>;
  prepareProjectCreate?(signal:AbortSignal):Promise<void>;
  createProject?(properties:Record<string,string>,signal:AbortSignal,companyId:string,dealId:string):Promise<{id:string}>;
  patchProject?(id:string,properties:Record<string,string>,signal:AbortSignal):Promise<void>;
  /** Plan v3 §2.3: put a Project's Primary company back to the one it was confirmed for (association labels, v4). */
  setProjectPrimaryCompany?(projectId:string,companyId:string,signal:AbortSignal):Promise<void>;
  /** Plan v3 §3.4: a company's display name (null when unknown or unreadable). */
  readCompanyName?(companyId:string,signal:AbortSignal):Promise<string|null>;
}
export interface HubSpotWorkerOptions {db:HubSpotDatabase;config:HubSpotConfig;transport:HubSpotTransport}
export class HubSpotRejectedWrite extends Error {
  readonly status:number;readonly code:string;readonly correlationId:string;readonly retryAfter?:string;
  constructor(status:number,code:string,correlationId:string,retryAfter?:string) {
    super("HubSpot rejected this write");this.status=status;this.code=code;this.correlationId=correlationId;this.retryAfter=retryAfter;
  }
}
export function retryAt(now:number,attempt:number,retryAfter?:string) {
  const server=retryAfter && /^\d+$/.test(retryAfter) ? now+Number(retryAfter)*1000:Date.parse(retryAfter||"");
  return Math.max(now+Math.min(900000,1000*2**Math.max(0,Math.min(attempt-1,10))),Number.isFinite(server)?server:0)+Math.floor(Math.random()*250);
}
const deadline=()=>AbortSignal.timeout(10000);
export function sameTicketScope(a:HubSpotTicket,b:HubSpotTicket) {
  return a.id===b.id && a.portalId===b.portalId && a.archived===b.archived && a.primaryCompanyId===b.primaryCompanyId &&
    JSON.stringify(ticketIds(a).sort())===JSON.stringify(ticketIds(b).sort());
}
const dateFields=new Set(["actual_completion_date","acceptance_date","aigc_start_date","rework_completion_date"]);
function sameValue(key:string,actual:string|null|undefined,expected:string) {
  if(key==="rework_reason" && actual) return actual.split(";").sort().join(";")===expected.split(";").sort().join(";");
  return dateFields.has(key) ? Number.isFinite(dateInstant(actual)) && dateInstant(actual)===dateInstant(expected) : actual===expected;
}
function closingFields(before:HubSpotTicket,proof:HubSpotCompletion):Record<string,string> {
  const fields:Record<string,string>=completionProperties(proof);
  if(before.properties.acceptance_status==="Accepted") delete fields.acceptance_status;
  return fields;
}
export function provesCompletion(before:HubSpotTicket,after:HubSpotTicket,proof:HubSpotCompletion,config:HubSpotConfig,dispatched:number) {
  if(!sameTicketScope(before,after) || after.archived || !config.integrationSourceId) return false;
  return provesWrite(before,after,closingFields(before,proof),config,dispatched);
}
function sameUpdateScope(before:HubSpotTicket,after:HubSpotTicket) {
  return before.properties.aigc_origin_key===after.properties.aigc_origin_key &&
    JSON.stringify(before.projectIds?.slice().sort())===JSON.stringify(after.projectIds?.slice().sort());
}
export function provesWrite(before:HubSpotTicket,after:HubSpotTicket,expected:Record<string,string>,config:HubSpotConfig,dispatched:number) {
  if(!sameTicketScope(before,after) || after.archived || !config.integrationSourceId) return false;
  const history=after.propertiesWithHistory;
  if(!Object.keys(expected).length || Object.keys(expected).some(key=>!hubspotPropertyNames.some(name=>name===key))) return false;
  if("rework_count" in expected && !sameUpdateScope(before,after)) return false;
  if(Object.hasOwn(expected,"aigc_start_date") && (!sameUpdateScope(before,after) || before.properties.aigc_start_date)) return false;
  const baseTime=dateInstant(before.properties.hs_lastmodifieddate),end=dateInstant(after.properties.hs_lastmodifieddate);
  if(!history || !Number.isFinite(baseTime) || !Number.isFinite(end) || end<dispatched || end<=baseTime) return false;
  for(const key of [...hubspotPropertyNames,"hs_merged_object_ids"]) {
    const old=before.properties[key],now=after.properties[key],written=Object.hasOwn(expected,key);
    // A pre-upgrade dispatch had no baseline for these fields. A later edit still
    // invalidates the receipt, just as it does for every other unwritten property.
    if(!written && (key==="rework_count" || key==="rework_completion_date") &&
      !Object.hasOwn(before.properties,"rework_count") && !Object.hasOwn(before.properties,"rework_completion_date")) {
      if(history[key]?.some(e=>!(dateInstant(e.timestamp)<=baseTime))) return false;
      continue;
    }
    // HubSpot sets this flag once on entry. All fields we sent, especially the
    // stage and integration source, still require the normal history proof.
    if(key==="aigc_rework_required" && old!=="true" && now==="true" &&
      ((expected.hs_pipeline_stage===hubspotStageIds.Rework && "rework_count" in expected) ||
        (before.properties.hs_pipeline_stage===hubspotStageIds.Rework &&
          (expected.hs_pipeline_stage===hubspotStageIds["Client Review"] || expected.hs_pipeline_stage===hubspotStageIds.Completed)))) continue;
    if(written ? !sameValue(key,now,expected[key]) : Object.hasOwn(before.properties,key)!==Object.hasOwn(after.properties,key) || old!==now) return false;
    const records=history[key];
    // Require history for all fields we wrote and all keys defining the object's business scope.
    const mandatory=written || ["hs_pipeline","hs_pipeline_stage","service_type","hubspot_owner_id","hs_merged_object_ids"].includes(key);
    if(!records && mandatory) return false;
    if(!records) continue;
    if(records.some(entry=>!Number.isFinite(dateInstant(entry.timestamp)))) return false;
    const baseline=records.filter(e=>dateInstant(e.timestamp)<=baseTime).sort((a,b)=>dateInstant(b.timestamp)-dateInstant(a.timestamp));
    if(old!=null && old!=="" && (!baseline.length || baseline[0].value!==old)) return false;
    if(baseline.length>1 && baseline[0].timestamp===baseline[1].timestamp) return false;
    const recent=records.filter(e=>dateInstant(e.timestamp)>baseTime);
    if(!recent.length) {if(written && !sameValue(key,old,expected[key])) return false;continue}
    if(!written || recent.length!==1) return false;
    const [v]=recent,at=dateInstant(v.timestamp);
    if(v.sourceType!=="INTEGRATION" || v.sourceId!==config.integrationSourceId || at<dispatched || at>end || !sameValue(key,v.value,expected[key])) return false;
  }
  return true;
}
function completedMatches(ticket:HubSpotTicket,proof:HubSpotCompletion) {
  return Object.entries(completionProperties(proof)).every(([k,v])=>sameValue(k,ticket.properties[k],v));
}
async function liveScope(c:PoolConnection,link:RowDataPacket) {
  if(!link.client_id || !(await hsRows(c,sql.B06,link.client_id)).length) return false;
  if((await hsRows(c,"SELECT scope_id FROM business_deletion_locks WHERE scope_id=? OR scope_id=? LIMIT 1 FOR UPDATE","customer:"+link.client_id,"project:"+(link.project_id||""))).length) return false;
  if(link.project_id) {
    const [project]=await hsRows(c,sql.B07,link.project_id);
    if(!project || project.client_id!==link.client_id) return false;
    if(link.language_project_id && !(await hsRows(c,sql.B08,link.language_project_id,link.project_id)).length) return false;
  }
  return true;
}
export { companyForClient };
async function companyMatches(c:PoolConnection,config:HubSpotConfig,link:RowDataPacket,companyId:string) {
  // Plan v3 §3.3: writes follow the same rule as reads — a Project's recorded company, else the mapping.
  const scope=link.project_id ? await hubspotProjectScope(c,link.project_id,{lock:true}).catch(scopeUnavailable) : null;
  return scope!==false && companyForLink(config,scope?.projectLink,companyId,link.client_id);
}
/** The unique Ticket key of a language task. Kept apart from request IDs, which use the same property (review #15). */
export const taskOriginKey=(languageProjectId:unknown)=>"task:"+String(languageProjectId);
/** The HubSpot owner of a task Ticket: the project's PM, mapped exactly once. */
function pmOwnerId(config:HubSpotConfig,email:unknown) {
  const owners=Object.keys(config.ownerEmails).filter(id=>config.ownerEmails[id]===email);
  return owners.length===1 && validHubSpotId(owners[0]) ? owners[0] : null;
}
const durations=new Set([5,10,15,30,45,60,90,120,180]);
/** Properties of the Ticket AIGC creates for one language task (§9.5). */
export async function taskTicket(c:PoolConnection,config:HubSpotConfig,link:RowDataPacket,live?:HubSpotProject,sharedProjectLinkId?:string):Promise<{blocked:string}|{properties:Record<string,string>;companyId:string;externalProjectId:string}> {
  const [task]=await hsRows(c,psql.P29,link.language_project_id,link.project_id),[project]=await hsRows(c,sql.B07,link.project_id);
  const scope=await hubspotProjectScope(c,link.project_id,{lock:true}).catch(scopeUnavailable);
  if(sharedProjectLinkId && (!scope || scope.bindingModel!=="shared" || scope.projectLink.id!==sharedProjectLinkId))
    return {blocked:"CREATE_TASK_UNAVAILABLE"};
  if(scope===false) return {blocked:"CREATE_PROJECT_UNLINKED"};
  // Under the same Project lock as /close, in the transaction that records P42.
  if(scope && (projectStopsTicketCreation(scope.projectLink) || hubspotProjectStageName(live?.properties.hs_pipeline_stage)==="Completed"))
    return {blocked:"CREATE_TASK_UNAVAILABLE"};
  if(scope?.bindingModel==="shared") {
    const ledger=scope.projectLink,companyId=ledger.confirmed_company_id;
    const stage=hubspotProjectStageName(live?.properties.hs_pipeline_stage);
    if(!config.sharedTicketEnabled) return {blocked:"FEATURE_DISABLED"};
    if(!task || !project || !writeScopeAllows(config,link.project_id) || !Number(scope.binding?.auto_ticket) ||
      project.client_id!==link.client_id || !validHubSpotId(companyId) || !companyForLink(config,ledger,companyId,link.client_id) ||
      !live || live.id!==ledger.external_project_id || live.portalId!==config.portalId || live.archived || live.primaryCompanyId!==companyId ||
      live.properties.hs_pipeline!==config.projectPipelineId || !(stage==="Planning" || stage==="Execution" || stage==="Review") ||
      !(await hsRows(c,psql.P104,link.connection_id,project.id,task.id,ledger.id,link.id)).length) return {blocked:"CREATE_TASK_UNAVAILABLE"};
    const owner=pmOwnerId(config,project.project_owner_email);
    if(!owner) return {blocked:"CREATE_OWNER_UNMAPPED"};
    return {properties:taskTicketProperties(config,project,task,owner),companyId,externalProjectId:live.id};
  }
  const projectLink=scope?.projectLink;
  // Round-2 review #11: a task delivered (or a project paused) after queueing gets no new Ticket. Iteration A (2026-12-10): nor
  // does a task not yet in production (Tickets are created once people are assigned and production starts).
  if(!task || !project || ["已终止","已暂停","已交付","已归档","待分配","待补充资料"].includes(String(task.status)) || ["已暂停","已终止"].includes(String(project.status))) return {blocked:"CREATE_TASK_UNAVAILABLE"};
  if(!projectLink?.external_project_id || projectLink.sync_state!=="synced") return {blocked:"CREATE_PROJECT_UNLINKED"};
  const companyId=JSON.parse(projectLink.raw_snapshot_json).primaryCompanyId;
  if(!validHubSpotId(companyId) || !companyForLink(config,projectLink,companyId,project.client_id) || project.client_id!==link.client_id) return {blocked:"CREATE_COMPANY_UNKNOWN"};
  // Round-2 review #2/#3: the gate and the company are checked against the Project read live just before sending.
  const liveStage=live ? hubspotProjectStageName(live.properties.hs_pipeline_stage) : null;
  if(live && (live.id!==String(projectLink.external_project_id) || live.archived || live.primaryCompanyId!==companyId ||
    live.properties.hs_pipeline!==(config.projectPipelineId ?? "") || !(liveStage==="Planning" || liveStage==="Execution" || liveStage==="Review"))) return {blocked:"CREATE_PROJECT_CHANGED"};
  if((await pendingProjectTickets(c,projectLink,live?.ticketIds)).length) return {blocked:"EXISTING_TICKETS_PENDING"};
  const owner=pmOwnerId(config,project.project_owner_email);
  if(!owner) return {blocked:"CREATE_OWNER_UNMAPPED"};
  return {properties:taskTicketProperties(config,project,task,owner),companyId,externalProjectId:String(projectLink.external_project_id)};
}
/** The fields of a task Ticket, including its unique origin key. */
function taskTicketProperties(config:HubSpotConfig,project:RowDataPacket,task:RowDataPacket,owner:string) {
  const language=hubspotLanguageForCode(String(task.language_code));
  const seconds=task.duration_seconds==null ? null : Number(task.duration_seconds);
  const properties:Record<string,string>={aigc_origin_key:taskOriginKey(task.id),
    subject:hubspotTicketSubject({projectName:project.name,videoName:task.video_name,durationSeconds:task.duration_seconds,aspectRatio:task.aspect_ratio,language:task.language||task.language_code}),
    hubspot_owner_id:owner,service_type:"video_generation",hs_pipeline:config.pipelineId,hs_pipeline_stage:"4243065534",target_completion_date:String(task.due_date)+"T00:00:00.000Z"};
  if(language) properties.aigc_language=language;
  if(seconds!=null && Number.isFinite(seconds) && seconds>0) properties.aigc_video_duration=durations.has(seconds) ? seconds+"s" : "Custom";
  // Iteration A (2026-12-10): the day production started (chosen at assignment), in HubSpot's Start Date format. Only at creation:
  // an existing Ticket is never patched with it here (that belongs to iteration B's update channel).
  const start=String(task.production_start_date ?? "");
  if(/^\d{4}-\d{2}-\d{2}$/.test(start) && new Date(start+"T00:00:00.000Z").toISOString().slice(0,10)===start) properties.aigc_start_date=start+"T00:00:00.000Z";
  return properties;
}
async function assertRemoteIdentity(c:PoolConnection,conn:RowDataPacket,link:RowDataPacket,ticket:HubSpotTicket,config:HubSpotConfig,creating=false) {
  if(ticket.portalId!==config.portalId || ticket.archived || ticket.properties.hs_pipeline!==config.pipelineId || ticket.properties.service_type!=="video_generation" ||
    (!creating && ticket.id!==link.external_object_id) || !ticket.primaryCompanyId || !(await companyMatches(c,config,link,ticket.primaryCompanyId))) return false;
  // Round-2 review #5: a Ticket of a project bound to a HubSpot Project must still belong to that Project.
  if(link.project_id) {
    const scope=await hubspotProjectScope(c,link.project_id,{lock:true}).catch(scopeUnavailable);
    if(scope===false) return false;
    const projectLink=scope?.projectLink;
    if(projectLink?.external_project_id && !(Array.isArray(ticket.projectIds) && ticket.projectIds.includes(String(projectLink.external_project_id)))) return false;
  }
  if(creating && isTaskOrigin(link)) {
    const [project]=await hsRows(c,sql.B07,link.project_id);
    if(!project || ticket.properties.aigc_origin_key!==taskOriginKey(link.language_project_id) || ticket.properties.hubspot_owner_id!==pmOwnerId(config,project.project_owner_email)) return false;
  } else if(creating) {
    const [r]=await hsRows(c,sql.B01,link.request_id),owner=ticket.properties.hubspot_owner_id;
    if(!r || r.client_id!==link.client_id || !owner || !Object.hasOwn(config.ownerEmails,owner) || config.ownerEmails[owner]!==r.sales_email) return false;
    const [client]=await hsRows(c,sql.B06,link.client_id);
    if(!client || client.owner_email!==r.sales_email) return false;
  }
  const {tombstone,links}=await lockTicketAliases(c,conn.id,ticketIds(ticket));
  if(tombstone || links.some(l=>l.id!==link.id) || (!creating && !links.length)) return false;
  for(const alias of await hsRows(c,sql.A03,link.id)) if((await hsRows(c,sql.T01,alias.external_object_id)).length) return false;
  return true;
}
/** A created Ticket that is already Completed was closed by someone else: its receipt is verified before S4 trusts it. */
async function holdCompletedClaim(c:PoolConnection,link:RowDataPacket,ticket:HubSpotTicket):Promise<string|false> {
  if(hubspotStageName(ticket.properties.hs_pipeline_stage??"")!=="Completed") return false;
  const [fresh]=await hsRows(c,sql.L02,link.id);
  // Only the create's own unknown-outcome dispute is resolved by the claim; any independent dispute and a paused state stay.
  const flags=(JSON.parse(fresh.intake_flags_json) as string[]).filter(flag=>flag!=="REMOTE_OUTCOME_UNKNOWN");
  const prior=fresh.conflict_snapshot_json ? JSON.parse(fresh.conflict_snapshot_json) : {};
  const ownDisputeOnly=!prior.changeRequest && (Boolean(prior.writeOnly) || !prior.base || !Object.keys(prior.base).length);
  delete prior.writeResult;delete prior.writeOnly;
  const state=["paused_recycled","paused_scope_mismatch","history_only"].includes(String(fresh.sync_state)) ? String(fresh.sync_state) : "pending_review";
  await updateHubSpotLink(c,fresh,{sync_state:state,last_outbound_hash:null,
    intake_flags_json:JSON.stringify([...new Set([...flags,"verify_completion_receipt"])]),
    conflict_snapshot_json:JSON.stringify({...prior,base:ownDisputeOnly ? safeTicket(ticket) : prior.base,remote:safeTicket(ticket)})});
  return state;
}
/** A task Ticket claimed by its key must sit at this task's HubSpot Project and that Project's Primary company. */
async function atTaskTarget(c:PoolConnection,link:RowDataPacket,ticket:HubSpotTicket,target?:{companyId?:string;externalProjectId?:string}) {
  void c;void link;
  const companyId=target?.companyId,externalProjectId=target?.externalProjectId;
  if(!companyId || !externalProjectId) return false;
  return ticket.primaryCompanyId===companyId && Array.isArray(ticket.projectIds) && ticket.projectIds.includes(String(externalProjectId));
}
/** A Ticket (any alias) the PM released, or that another open create received, is never claimed by this one. */
async function occupiedElsewhere(c:PoolConnection,link:RowDataPacket,ticket:HubSpotTicket,ownSequence:unknown) {
  const scope=link.project_id ? await hubspotProjectScope(c,link.project_id,{lock:true}).catch(scopeUnavailable) : null;
  if(scope===false) return true;
  const projectLink=scope?.projectLink;
  const released=(JSON.parse(String(projectLink?.released_ticket_ids || "[]")) as string[]).map(String);
  for(const id of ticketIds(ticket)) {
    if(released.includes(id)) return true;
    if((await hsRows(c,psql.P43,id)).some(row=>String(row.sequence_no)!==String(ownSequence))) return true;
  }
  return false;
}
async function recordEcho(c:PoolConnection,link:RowDataPacket,ticket:HubSpotTicket,rework=false) {
  const hash=Buffer.from(await hashHubSpotProperties(ticket.properties),"hex"),ids=ticketIds(ticket);
  await persistTicketAliases(c,link.connection_id,link.id,ids,await hsRows(c,sql.A03,link.id));
  await updateHubSpotLink(c,link,{external_object_id:ticket.id,hs_merged_object_ids:JSON.stringify(ids.slice(1)),
    inbound_sync_hash:hash,last_outbound_hash:hash,remote_modified_ms:dateInstant(ticket.properties.hs_lastmodifieddate),raw_snapshot_json:JSON.stringify({...safeTicket(ticket),...(rework && ticket.properties.hs_pipeline_stage===hubspotStageIds.Rework?{localRework:true}:{})})});
}
async function pendingWriteReview(c:PoolConnection,link:RowDataPacket,code:string,remote?:HubSpotTicket) {
  const previous=link.conflict_snapshot_json?JSON.parse(link.conflict_snapshot_json):{};
  const raw=JSON.parse(link.raw_snapshot_json);
  const [local]=link.request_id ? await hsRows(c,sql.B01,link.request_id):[];
  await updateHubSpotLink(c,link,{sync_state:"pending_review",intake_flags_json:JSON.stringify([...new Set([...JSON.parse(link.intake_flags_json),code])]),
    conflict_snapshot_json:JSON.stringify({...previous,base:previous.base??raw,local:requestSnapshot(local),remote:remote?safeTicket(remote):previous.remote??raw,writeResult:code,writeOnly:previous.writeOnly??(!link.conflict_snapshot_json && link.sync_state!=="pending_review")})});
}
/** Run after advancing the create head, in the same transaction as the claim. The operator may have
 * delivered while the worker was outside the database, including during a reconciliation lookup. */
async function finishSharedDelivery(c:PoolConnection,config:HubSpotConfig,link:RowDataPacket,job:RowDataPacket) {
  const {sharedProjectLinkId,delivery}=JSON.parse(job.payload_json);
  if(!sharedProjectLinkId) return;
  const [task]=await hsRows(c,psql.P29,link.language_project_id,link.project_id);
  if(!["已交付","已归档"].includes(task?.status)) return;
  const [fresh]=await hsRows(c,sql.L02,link.id);
  const conn=await hsConnection(c,config);
  // Same gates as recordHubSpotDelivery, using the connection and Ticket at confirmation time.
  // In particular, holdCompletedClaim already arranged receipt verification for a Completed Ticket.
  if(conn.mode!=="controlled_bidirectional" || !(conn.outbound_milestones&1) || !writeScopeAllows(config,fresh.project_id) ||
    !fresh.external_object_id || !["synced","outbox_pending"].includes(fresh.sync_state)) return;
  const snapshot=JSON.parse(fresh.raw_snapshot_json),stageId=snapshot.properties?.hs_pipeline_stage;
  const closable=canCloseHubSpotStage(stageId);
  const proof=delivery?.receiptId ? await readHubSpotDeliveryProof(c,fresh.project_id,fresh.language_project_id,
    closable ? delivery.acceptanceDate : undefined,delivery.receiptId) : null;
  if(hubspotStageName(stageId)==="Completed") return;
  if(proof && !closable) {
    // Keep the same stage dispute as a normal delivery. Never infer acceptance from the proof alone.
    const local=delivery.status==="Accepted" ? {receiptId:delivery.receiptId,...proof} : delivery;
    const base=fresh.conflict_snapshot_json || JSON.stringify({base:snapshot,local,remote:snapshot});
    await updateHubSpotLink(c,fresh,{sync_state:"pending_review",conflict_snapshot_json:base});
    return;
  }
  if(proof && delivery.status==="Accepted") {
    await enqueueHubSpotCompletion(c,config,fresh.id,delivery.receiptId,proof);
    if(config.noteEnabled) await enqueueHubSpotNote(c,config,fresh.id,delivery.receiptId);
    return;
  }
  const dispute=fresh.conflict_snapshot_json ? JSON.parse(fresh.conflict_snapshot_json) : {base:snapshot,remote:snapshot};
  const review=delivery?.status==="Partially Accepted"
    ? {local:{receiptId:delivery.receiptId,acceptance_status:delivery.status},changeRequest:"partial_acceptance"}
    : {local:delivery??dispute.local};
  await updateHubSpotLink(c,fresh,{sync_state:"pending_review",
    intake_flags_json:JSON.stringify([...new Set([...JSON.parse(fresh.intake_flags_json),"delivered_before_link"])]),
    conflict_snapshot_json:JSON.stringify({...dispute,...review})});
}
function confirmedRejection(e:HubSpotRejectedWrite) {
  const codes:Record<number,string[]>={429:["RATE_LIMIT","RATE_LIMITS"],401:["INVALID_AUTHENTICATION","EXPIRED_AUTHENTICATION"],
    403:["MISSING_SCOPES","FORBIDDEN"],400:["VALIDATION_ERROR"],422:["VALIDATION_ERROR"]};
  return codes[e.status]?.includes(e.code) && /^[\w-]{1,128}$/.test(e.correlationId);
}
// One worker per database. Only skipped/withdrawn links from the last 15 minutes need a deadline.
// Bound the SQL exclusion list separately: even on overflow, the rotating cursor passes cooling IDs.
type StartScan={after:string;cooling:Map<string,number>};
const startScans=new WeakMap<HubSpotDatabase,StartScan>();
function startScan(db:HubSpotDatabase) {
  let scan=startScans.get(db);
  if(!scan) {
    scan={after:"",cooling:new Map()};
    startScans.set(db,scan);
  }
  return scan;
}
function deferStart(db:HubSpotDatabase,linkId:string,now:number) {
  startScan(db).cooling.set(linkId,now+900000);
}
export async function enqueueHubSpotStartDates({db,config}:HubSpotWorkerOptions,owner:string) {
  if(!config.ticketUpdateEnabled) return;
  const scan=startScan(db);
  try {
    const next=await db.transaction(async c=>{
      const {conn,now}=await ownedConnection(c,config,owner);
      for(const [id,until] of scan.cooling) if(until<=now) scan.cooling.delete(id);
      if(conn.mode!=="controlled_bidirectional") return;
      const allowed=JSON.stringify(config.writeProjectAllowlist??[]);
      const exclude=scan.cooling.size<=4096 ? JSON.stringify([...scan.cooling.keys()]) : "[]";
      const candidates=await hsRows(c,psql.P105,conn.id,config.pipelineId,allowed,allowed,exclude,scan.after);
      for(const {id} of candidates) {
        if(scan.cooling.has(id)) continue;
        if(!("queued" in await enqueueHubSpotStartDate(c,config,id))) deferStart(db,id,now);
      }
      return candidates.at(-1)?.id;
    });
    scan.after=next??"";
  } catch(error) {
    console.warn("HubSpot Start Date scan failed",{runId:owner,code:(error as {code?:string})?.code});
  }
}

const reworkCursor=new WeakMap<HubSpotDatabase,string>();
export async function enqueueHubSpotReworks({db,config}:HubSpotWorkerOptions,owner:string) {
  if(!config.ticketUpdateEnabled || !config.reworkWriteEnabled) return;
  const next=await db.transaction(async c=>{
    const {conn}=await ownedConnection(c,config,owner);
    if(conn.mode!=="controlled_bidirectional") return;
    const links=await hsRows(c,`SELECT o.id FROM hubspot_object_links o
      WHERE o.connection_id=? AND o.id>? AND o.sync_state='synced' AND o.external_object_id IS NOT NULL
        AND o.head_sequence_no IS NULL AND EXISTS (SELECT 1 FROM language_projects lp
          JOIN feedback f ON f.language_project_id=lp.id WHERE lp.project_id=o.project_id
          AND (o.language_project_id IS NULL OR lp.id=o.language_project_id) AND f.rework_number IS NOT NULL)
      ORDER BY o.id LIMIT 20`,conn.id,reworkCursor.get(db)??"");
    for(const {id} of links) await enqueueTicketRework(c,conn,config,id);
    return links.length===20?links[19].id:"";
  });
  reworkCursor.set(db,next??"");
}
export async function dispatchHubSpotHead(options:HubSpotWorkerOptions,owner:string) {
  const {db,config,transport}=options,token=randomUUID();
  const claimed=await db.transaction(async c=>{
    const {conn,now}=await ownedConnection(c,config,owner),[candidate]=await hsRows(c,sql.J03,conn.id,now,now);
    if(!candidate) return null;
    const [link]=await hsRows(c,sql.L02,candidate.link_id);
    const sharedCreate=candidate.operation==="create" && isTaskOrigin(link) && JSON.parse(candidate.payload_json).sharedProjectLinkId;
    // UAT guard: work outside the write allowlist waits (recoverably) instead of being claimed and blocked for review.
    if(!sharedCreate && !writeScopeAllows(config,link?.project_id) && candidate.dispatched_ms==null) {await hsWrite(c,psql.P45,now+900000,candidate.sequence_no,now);return {done:true as const}}
    // Many-to-one Spec §12: with its switch off, a write not yet sent waits where it is (no review is opened, nothing is
    // sent) and goes on by itself when the switch is back. A write already sent is still reconciled below.
    if((!featureEnabled(config,String(candidate.operation)) || (candidate.operation==="update" && JSON.parse(candidate.payload_json)?.rework && !config.reworkWriteEnabled) || (sharedCreate && !config.sharedTicketEnabled)) && candidate.dispatched_ms==null) {await hsWrite(c,psql.P78,now+900000,"FEATURE_DISABLED",candidate.sequence_no,now);return {done:true as const}}
    // Many-to-one Spec §5: while a shared HubSpot Project waits for a person or is paused, unsent writes to the Tickets of its
    // linked projects wait too, the same recoverable way. Checked again under lock before anything is sent.
    if(candidate.dispatched_ms==null && await sharedProjectOnHold(c,link)) {await hsWrite(c,psql.P78,now+900000,"PROJECT_ON_HOLD",candidate.sequence_no,now);return {done:true as const}}
    one(await hsWrite(c,sql.J04,token,now+60000,candidate.sequence_no,now,now));
    const [job]=await hsRows(c,sql.J02,link.id,candidate.idempotency_key);
    if(job.state!=="running" || job.lease_owner!==token) return {done:true as const};
    return {done:false as const,job,link};
  });
  if(!claimed) return false;
  if(claimed.done) return true;
  const {job,link}=claimed,payload=JSON.parse(job.payload_json),op=job.operation as string;
  const sharedId=op==="create" && isTaskOrigin(link) ? payload.sharedProjectLinkId as string|undefined : undefined;
  // A malformed update must not cause even a preflight request. Withdraw it under the claim's lease below.
  const rework=op==="update" && payload?.rework===true;
  const invalidUpdate=op==="update" && (rework!==Object.hasOwn(payload?.properties??{},"rework_count") || !transport.update || !validTicketUpdate(payload?.properties) || !payload.before?.properties);
  let before:HubSpotTicket|undefined,created:HubSpotTicket|undefined,lookupMatch=false,liveProject:HubSpotProject|undefined;
  let readError=false,projectOverflow=false;
  try {
    if(op==="create" && isTaskOrigin(link) && !sharedId) {
      const projectLink=(await db.transaction(c=>hubspotProjectScope(c,link.project_id,{lock:false})))?.projectLink;
      if(!projectLink?.external_project_id || !transport.readProject) throw Error("HubSpot Project unavailable");
      liveProject=await transport.readProject(String(projectLink.external_project_id),deadline());
    }
    if(op==="create") {
      if(transport.findByRequestId) {
        await transport.prepareCreate?.(deadline());
        const matches=await transport.findByRequestId(payload.requestId,deadline());
        if(matches.length>1) readError=true;
        if(matches.length===1) {created=matches[0];lookupMatch=true}
      }
      if(sharedId) {
        const scope=await db.transaction(c=>hubspotProjectScope(c,link.project_id,{lock:false}));
        if(scope?.projectLink.id===sharedId && scope.projectLink.external_project_id) {
          if(!transport.readProject) throw Error("HubSpot Project unavailable");
          liveProject=await transport.readProject(String(scope.projectLink.external_project_id),deadline());
        }
      }
    } else if(!invalidUpdate) before=await transport.read(link.external_object_id,deadline());
  } catch(error) {
    const reason=error as {projectMissing?:boolean;associationOverflow?:boolean};
    projectOverflow=Boolean(sharedId && reason?.associationOverflow);
    readError=!(sharedId && reason?.projectMissing);
  }
  const decision=await db.transaction(async c=>{
    const {conn,now}=await ownedConnection(c,config,owner),[l]=await hsRows(c,sql.L02,link.id);
    // The link, or its job, was withdrawn while HubSpot was being read (a project taken off its HubSpot Project, automatic
    // Tickets turned off): there is nothing left to send or to record, and the run goes on.
    if(!l) return null;
    const [j]=await hsRows(c,sql.J02,l.id,job.idempotency_key);
    if(!j || j.lease_owner!==token || j.state!=="running" || Number(j.lease_until_ms)<=now || j.dispatched_ms!=null) return null;
    const stop=async(state:string,code:string)=>{
      // An unsent update carries no remote risk. Release its key only after moving the head past it.
      if(op==="update" && state==="blocked") state="superseded";
      one(await hsWrite(c,sql.J05,state,code,null,retryAt(now,Number(j.attempts)),j.sequence_no,token,now));
      if(state==="superseded") await advanceHubSpotHead(c,l);
      if(state==="superseded" && op==="update") {
        one(await hsWrite(c,sql.J15,j.sequence_no,l.id));
        if(!rework) deferStart(db,l.id,now);
      }
      if(state==="blocked") {
        const enterReview=!["paused_scope_mismatch","paused_recycled","history_only","staging"].includes(l.sync_state);
        if(enterReview) await pendingWriteReview(c,l,code,before);
        const [reloaded]=await hsRows(c,sql.L02,l.id);
        if(reloaded) await advanceHubSpotHead(c,reloaded,enterReview?"pending_review":String(reloaded.sync_state));
      }
      return null;
    };
    const withdraw=async(code:string)=>{
      await stop("superseded",code);
      const [fresh]=await hsRows(c,sql.L02,l.id);
      if(fresh && fresh.head_sequence_no==null && !fresh.external_object_id) {await hsWrite(c,sql.J07,fresh.id);one(await hsWrite(c,sql.L08,fresh.id,fresh.revision))}
      return null;
    };
    if(sharedId && (!config.sharedTicketEnabled || !featureEnabled(config,op))) {
      one(await hsWrite(c,psql.P107,now+900000,j.sequence_no,token,now));return null;
    }
    if(op==="patch" && conn.mode==="controlled_bidirectional" && (Number(conn.outbound_milestones)&1)===0) return stop("superseded","MILESTONE_DISABLED");
    // The shared Project went on hold while HubSpot was being read: nothing is sent and no review is opened, whether or not
    // the read succeeded; the job waits as it would have at the claim, without the attempt the claim counted.
    if(await sharedProjectOnHold(c,l,true) || projectOverflow) {one(await hsWrite(c,psql.P82,now+900000,j.sequence_no,token,now));return null;}
    // On a successful preflight taskTicket locks and checks eligibility below. Even a failed read must
    // leave a locally ineligible, never-sent create withdrawn instead of accumulating retries.
    if(sharedId && (!writeScopeAllows(config,l.project_id) || !(await liveScope(c,l)) ||
      (readError && !(await hsRows(c,psql.P104,conn.id,l.project_id,l.language_project_id,sharedId,l.id)).length)))
      return withdraw("CREATE_TASK_UNAVAILABLE");
    if(!operationAllowed(config,conn,l,op,rework) || Number(j.expected_revision)!==Number(l.revision) || (!sharedId && !(await liveScope(c,l)))) return stop("blocked","LOCAL_SCOPE_CHANGED");
    if(op==="update") {
      if(invalidUpdate || j.payload_json!==job.payload_json || j.operation!==op || l.project_id!==payload.projectId ||
        l.language_project_id!==payload.languageProjectId || l.external_object_id!==link.external_object_id) return stop("superseded","UPDATE_WITHDRAWN");
      if(!rework) {
        const [task]=await hsRows(c,psql.P29,l.language_project_id,l.project_id);
        if(task?.production_start_date!==payload.properties.aigc_start_date.slice(0,10)) return stop("superseded","UPDATE_WITHDRAWN");
      }
    }
    if(readError) return stop(Number(j.attempts)>=8?"blocked":"retry","PREFLIGHT_READ_FAILED");
    let properties:Record<string,string>={};
    let primaryCompanyId:string|null=null;
    let projectExternalId:string|undefined;
    if(op==="create" && isTaskOrigin(l) && lookupMatch && created) {
      // Round-3 #9: the exact Ticket found by its unique task key is claimed before any gate counts it as pending.
      if(!(await assertRemoteIdentity(c,conn,l,created,config,true)) || await occupiedElsewhere(c,l,created,j.sequence_no) ||
        (sharedId && payload.target && !(await atTaskTarget(c,l,created,payload.target))) ||
        !liveProject || !(await atTaskTarget(c,l,created,{companyId:liveProject.primaryCompanyId ?? undefined,externalProjectId:liveProject.id}))) return stop("blocked","CREATE_ID_CONFLICT");
      await recordEcho(c,l,created);{const held=await holdCompletedClaim(c,l,created);if(held) l.sync_state=held;}
      await stop("superseded","ALREADY_CREATED");
      if(sharedId) await finishSharedDelivery(c,config,l,j);
      return null;
    }
    if(op==="create" && isTaskOrigin(l)) {
      if(!transport.create || !transport.findByRequestId) return stop("blocked","CREATE_UNAVAILABLE");
      const spec=await taskTicket(c,config,l,liveProject,sharedId);
      if("blocked" in spec && ["EXISTING_TICKETS_PENDING","CREATE_TASK_UNAVAILABLE"].includes(spec.blocked) && !lookupMatch) {
        // Never sent: withdraw the queued link so the task can take an existing Ticket by binding.
        return withdraw(spec.blocked);
      }
      if("blocked" in spec) return stop("blocked",spec.blocked);
      properties=spec.properties;primaryCompanyId=spec.companyId;projectExternalId=spec.externalProjectId;
    } else if(op==="create") {
      const [r]=await hsRows(c,sql.B01,l.request_id);
      if(!r || r.status!=="submitted" || r.revision!==payload.requestRevision || r.client_id!==l.client_id || !transport.create || !transport.findByRequestId) return stop("blocked","CREATE_UNAVAILABLE");
      const [client]=await hsRows(c,sql.B06,l.client_id);
      const [sales]=await hsRows(c,"SELECT email FROM accounts WHERE email=? AND access_group='client' AND status='active' AND must_change_password=0 AND NOT EXISTS (SELECT 1 FROM account_permissions d WHERE d.account_email=accounts.email AND d.permission_key='requests.create' AND d.allowed=0) FOR UPDATE",r.sales_email);
      if(!sales || client.owner_email!==r.sales_email) return stop("blocked","CREATE_OWNER_CHANGED");
      // Plan v2 §4.3: one candidate company, or the customer's explicit outbound primary among several.
      const company=outboundCompanyFor(config,r.client_id);
      const owners=Object.keys(config.ownerEmails).filter(id=>config.ownerEmails[id]===r.sales_email);
      if(!company || owners.length!==1 || !validHubSpotId(company) || !validHubSpotId(owners[0])) return stop("blocked","CREATE_MAPPING_AMBIGUOUS");
      primaryCompanyId=company;
      if(lookupMatch && created) {
        if(created.properties.aigc_origin_key!==r.id || !(await assertRemoteIdentity(c,conn,l,created,config,true)) || await occupiedElsewhere(c,l,created,j.sequence_no)) return stop("blocked","CREATE_ID_CONFLICT");
        await recordEcho(c,l,created);{const held=await holdCompletedClaim(c,l,created);if(held) l.sync_state=held;}
        return stop("superseded","ALREADY_CREATED");
      }
      properties={aigc_origin_key:r.id,subject:r.title,hubspot_owner_id:owners[0],service_type:"video_generation",hs_pipeline:config.pipelineId,hs_pipeline_stage:"4243065534",target_completion_date:r.due_date+"T00:00:00.000Z"};
      const codes:unknown=JSON.parse(r.language_codes);
      const language=Array.isArray(codes) && codes.length===1 && typeof codes[0]==="string" ? hubspotLanguageForCode(codes[0]):null;
      if(language) properties.aigc_language=language;
    } else {
      if(!before || !(await assertRemoteIdentity(c,conn,l,before,config))) return stop("blocked","REMOTE_SCOPE_CHANGED");
      const prior=payload.before as HubSpotTicket;
      const local=JSON.parse(l.raw_snapshot_json) as HubSpotTicket;
      const unchanged=sameTicketScope(prior,before) && ((prior.properties.hs_lastmodifieddate===before.properties.hs_lastmodifieddate &&
        await sameTicketProperties(prior,before)) || (local.localRework && await workflowEcho(local,before)));
      if(rework) {
        if(!unchanged || !sameUpdateScope(prior,before) || (before.properties.hs_pipeline_stage===hubspotStageIds.Rework && !localReworkEcho(local,before)))
          return stop("superseded","REMOTE_STAGE_CHANGED");
        const desired=await ticketRework(c,config,l);
        if(!desired || !validTicketUpdate(desired) || await matchesRework(before,desired)) return stop("superseded","UPDATE_WITHDRAWN");
        properties=desired;
      } else if(op==="update") {
        const existing=compareHubSpotStartDate(before.properties.aigc_start_date,payload.properties.aigc_start_date.slice(0,10));
        if(existing!=="empty") return stop("superseded",existing==="same"?"START_DATE_ALREADY_SET":"START_DATE_DIFFERS");
        if(!unchanged || !sameUpdateScope(prior,before)) return stop("superseded","REMOTE_STAGE_CHANGED");
        properties=payload.properties;
      } else if(op==="patch") {
        if(Number(conn.completion_revoked_revision||0)>Number(payload.connectionRevision??0)) return stop("superseded","POLICY_REVIEW_REQUIRED");
        const proof=await readHubSpotDeliveryProof(c,l.project_id,l.language_project_id,payload.proof.acceptanceDate);
        if(!proof || proof.actualCompletionDate!==payload.proof.actualCompletionDate || proof.acceptanceStatus!=="Accepted" || proof.acceptanceDate!==payload.proof.acceptanceDate || l.project_id!==payload.projectId || l.language_project_id!==payload.languageProjectId) return stop("blocked","DELIVERY_RECEIPT_CHANGED");
        if(before.properties.hs_pipeline_stage==="4243065539") {
          if(!completedMatches(before,proof) || !sameTicketScope(prior,before)) return stop("blocked","COMPLETED_CONFLICT");
          return stop("superseded","ALREADY_COMPLETED");
        }
        const ownReturn=localReworkEcho(local,before) && (await ticketRework(c,config,l))?.rework_status==="Rework Completed";
        if(!unchanged || (!canCloseHubSpotStage(before.properties.hs_pipeline_stage) && !ownReturn)) return stop("blocked","REMOTE_STAGE_CHANGED");
        properties=closingFields(before,proof);
      } else if(op!=="note" || !unchanged || !transport.note || !/^[a-f\d-]{36}$/i.test(payload.receiptId)) return stop("blocked","NOTE_UNAVAILABLE");
      // Reconciliation must prove the actual dispatch, including a workflow change
      // discovered at preflight or several rounds completed while writes were frozen.
      const upgraded=(op==="patch" || op==="update") && ["rework_count","rework_completion_date"].some(key=>
        !Object.hasOwn(prior.properties,key) && Object.hasOwn(before.properties,key));
      if(rework || upgraded || (op==="patch" && local.localRework)) {
        job.payload_json=JSON.stringify({...payload,before:safeTicket(before),...(rework?{properties}:{})});
        if(job.payload_json!==j.payload_json) one(await hsWrite(c,`UPDATE hubspot_sync_jobs SET payload_json=?
          WHERE sequence_no=? AND lease_owner=? AND dispatched_ms IS NULL AND state='running'`,job.payload_json,j.sequence_no,token));
      }
    }
    // A task Ticket dispatch records its exact target with the marker, so reconciliation checks where it was sent.
    if(op==="create" && isTaskOrigin(l)) one(await hsWrite(c,psql.P42,now,l.external_object_id,JSON.stringify({companyId:primaryCompanyId,externalProjectId:projectExternalId}),j.sequence_no,token,now));
    else one(await hsWrite(c,sql.J08,now,l.external_object_id,j.sequence_no,token,now));
    return {at:now,revision:l.revision,properties,primaryCompanyId,projectExternalId};
  });
  if(!decision) return true;
  let observed:HubSpotTicket|undefined,resultId:string|null=null,applied=false,rejected:HubSpotRejectedWrite|undefined;
  try {
    if(op==="patch") await transport.complete(link.external_object_id,decision.properties,deadline());
    else if(op==="update") await transport.update!(link.external_object_id,decision.properties,deadline());
    else if(op==="create") resultId=(await transport.create!(decision.properties,deadline(),decision.primaryCompanyId!,decision.projectExternalId)).id;
    else resultId=(await transport.note!(link.external_object_id,payload.receiptId,new URL("/?project="+encodeURIComponent(link.project_id||"")+"&receipt="+payload.receiptId,config.workbenchOrigin).href,deadline())).id;
  } catch(e) {if(e instanceof HubSpotRejectedWrite) rejected=e}
  if(!rejected) try {
    if(op==="patch") {observed=await transport.read(link.external_object_id,deadline());applied=provesCompletion(before!,observed,payload.proof,config,decision.at)}
    else if(op==="update") {observed=await transport.read(link.external_object_id,deadline());applied=provesWrite(before!,observed,decision.properties,config,decision.at)}
    else if(op==="create" && validHubSpotId(resultId)) {observed=await transport.read(resultId,deadline());applied=observed.id===resultId && observed.properties.aigc_origin_key===payload.requestId &&
      // A task Ticket must sit exactly where this dispatch sent it, not merely at a company of the same customer.
      (!isTaskOrigin(link) || (observed.primaryCompanyId===decision.primaryCompanyId && Array.isArray(observed.projectIds) && observed.projectIds.includes(String(decision.projectExternalId))))}
    else if(op==="note") applied=validHubSpotId(resultId);
  } catch {applied=false}
  await db.transaction(async c=>{
    const conn=await hsConnection(c,config),now=await hsNow(c),[l]=await hsRows(c,sql.L02,link.id),[j]=await hsRows(c,sql.J02,link.id,job.idempotency_key);
    if(!l || !j || j.lease_owner!==token || j.state!=="running" || Number(j.lease_until_ms)<=now || Number(j.dispatched_ms)!==decision.at) return;
    if(rejected && confirmedRejection(rejected)) {
      // Delivery may have queued behind a dispatched preview. A confirmed rate
      // limit clears the marker, so the preview is now safe to supersede.
      const delivered=rework && rejected.status===429 && (await hsRows(c,`SELECT sequence_no FROM hubspot_sync_jobs
        WHERE link_id=? AND sequence_no>? AND operation='patch' AND idempotency_key LIKE 'deliver:%'
        AND state IN ('pending','retry') AND dispatched_ms IS NULL LIMIT 1 FOR UPDATE`,l.id,j.sequence_no)).length>0;
      const state=delivered?"superseded":rejected.status===429?"retry":"blocked",code="HTTP_"+rejected.status;
      const out=await hsWrite(c,sql.J13,state,code,retryAt(now,j.attempts,rejected.retryAfter),j.sequence_no,token,now,decision.at);
      if(out.affectedRows) {
        await hsAudit(c,"hubspot.write_rejected",String(j.sequence_no),JSON.stringify({dispatchedMs:decision.at,status:rejected.status,code:rejected.code,correlationId:rejected.correlationId}),new Date(now).toISOString());
        if(delivered) return advanceHubSpotHead(c,l);
        if(state==="blocked") {
          if(op==="update") return advanceHubSpotHead(c,l);
          await pendingWriteReview(c,l,code,before);
          const [reloaded]=await hsRows(c,sql.L02,l.id);
          if(reloaded) await advanceHubSpotHead(c,reloaded,"pending_review");
        }
      }
      return;
    }
    if(applied && observed) applied=await assertRemoteIdentity(c,conn,l,observed,config,op==="create");
    if(applied && op==="update") applied=l.revision===decision.revision && j.payload_json===job.payload_json &&
      l.project_id===payload.projectId && l.language_project_id===payload.languageProjectId && await liveScope(c,l);
    // Round 5: the release/occupancy check, and the local scope (customer, project, task) as it is now, not as cached.
    if(applied && observed && op==="create" && (await occupiedElsewhere(c,l,observed,j.sequence_no) || !(await liveScope(c,l)))) applied=false;
    const code=applied?"APPLIED_VERIFIED":op==="patch"?"PATCH_READBACK":"REMOTE_OUTCOME_UNKNOWN";
    one(await hsWrite(c,sql.J05,applied?"applied":"uncertain",code,validHubSpotId(resultId)?resultId:null,now,j.sequence_no,token,now));
    if(applied && observed) await recordEcho(c,l,observed,rework);
    const held=applied && observed && op==="create" ? await holdCompletedClaim(c,l,observed) : false;
    if(applied) {
      await advanceHubSpotHead(c,l,held || undefined);
      if(sharedId) await finishSharedDelivery(c,config,l,j);
      if(op==="patch" && observed && config.noteEnabled && isTaskOrigin(l) && j.idempotency_key.startsWith("deliver:") &&
        (await hsRows(c,psql.P70,l.project_id)).length) {
        // The Note queued with this close needs the verified post-close snapshot and revision. No other job is rebased.
        const [latest]=await hsRows(c,sql.L02,l.id);
        if(latest.head_sequence_no!=null) await hsWrite(c,psql.P108,latest.revision,JSON.stringify(safeTicket(observed)),
          l.id,latest.head_sequence_no,"note:"+j.idempotency_key.slice("deliver:".length),decision.revision);
      }
      if(op==="update" && observed) {
        // recordEcho advanced the revision. The next close must compare against our verified write.
        const [latest]=await hsRows(c,sql.L02,l.id);
        if(latest.head_sequence_no!=null) await resumeQueuedJobsAfterReview(c,l.id,Number(latest.revision),observed);
      }
    } else await pendingWriteReview(c,l,code,observed);
  });
  return true;
}

export async function reconcileLink(options:HubSpotWorkerOptions,linkId:string,authorize:(c:PoolConnection,link:RowDataPacket)=>Promise<void>) {
  const {db,config,transport}=options;
  const work=await db.transaction(async c=>{
    const conn=await hsConnection(c,config),[link]=await hsRows(c,sql.L02,linkId);
    if(!link || link.connection_id!==conn.id) throw Object.assign(Error("HubSpot link unavailable"),{status:404});
    await authorize(c,link);
    const jobs=await hsRows(c,sql.J10,link.id);
    const job=jobs.find(j=>String(j.sequence_no)===String(link.head_sequence_no));
    const flags:string[]=JSON.parse(link.intake_flags_json);
    const verifyReceipt=!job && flags.includes("verify_completion_receipt") && link.sync_state==="pending_review" && Boolean(link.project_id) && Boolean(link.external_object_id);
    return {link,job,verifyReceipt};
  });
  if(!work.job && !work.verifyReceipt) return {reconciled:0};
  const {link,job,verifyReceipt}=work;
  if(verifyReceipt) {
    const observed=await transport.read(link.external_object_id,deadline());
    if(hubspotStageName(observed.properties.hs_pipeline_stage??"")!=="Completed") return {reconciled:0};
    const rawAcceptanceDate=observed.properties.acceptance_date;
    const acceptanceDate=rawAcceptanceDate ? calendarDay(rawAcceptanceDate,config.timeZone) : undefined;
    if(rawAcceptanceDate && !acceptanceDate) return {reconciled:0};
    return db.transaction(async c=>{
      const conn=await hsConnection(c,config),[l]=await hsRows(c,sql.L02,linkId);
      if(!l || l.connection_id!==conn.id || l.revision!==link.revision) throw Object.assign(Error("HubSpot link changed"),{status:409});
      await authorize(c,l);
      const currentFlags:string[]=JSON.parse(l.intake_flags_json);
      if(l.sync_state!=="pending_review" || !l.project_id || !currentFlags.includes("verify_completion_receipt")) return {reconciled:0};
      if(!(await assertRemoteIdentity(c,conn,l,observed,config,false))) return {reconciled:0};
      const proof=await readHubSpotDeliveryProof(c,l.project_id,l.language_project_id,acceptanceDate ?? undefined);
      if(!proof || !completedMatches(observed,proof)) return {reconciled:0};
      await recordEcho(c,l,observed);
      const [fresh]=await hsRows(c,sql.L02,l.id);
      const cleared=currentFlags.filter(f=>f!=="verify_completion_receipt");
      const dispute=fresh.conflict_snapshot_json ? JSON.parse(fresh.conflict_snapshot_json):null;
      const keepReview=cleared.some(f=>f===f.toUpperCase() || ["merged_collision","external_hold","external_rework","unknown_stage","ownership_changed","remote_ticket_missing","missing_company","missing_owner","missing_due_date","missing_language","unmapped_language","missing_quantity","invalid_quantity"].includes(f)) ||
        Boolean(dispute?.writeResult) || Boolean(dispute?.writeOnly) || Boolean(dispute?.changeRequest) || Boolean(dispute?.base && changedInputs(dispute.base,observed).length>0);
      await updateHubSpotLink(c,fresh,{
        sync_state:keepReview?"pending_review":(fresh.head_sequence_no==null?"synced":"outbox_pending"),
        intake_flags_json:JSON.stringify(cleared),
        conflict_snapshot_json:keepReview?JSON.stringify({...dispute,base:dispute?.base??safeTicket(observed),remote:safeTicket(observed)}):null
      });
      if(!keepReview && fresh.head_sequence_no!=null) await resumeQueuedJobsAfterReview(c,fresh.id,Number(fresh.revision)+1,observed);
      await hsAudit(c,"hubspot.receipt_verified",l.id,JSON.stringify({ticketId:observed.id,actualCompletionDate:proof.actualCompletionDate}),new Date(await hsNow(c)).toISOString());
      return {reconciled:1};
    });
  }
  const payload=JSON.parse(job!.payload_json);
  let observed:HubSpotTicket|undefined,remoteId:string|null=null;
  if(job!.operation==="patch") {
    observed=await transport.read(link.external_object_id,deadline());
    if(!provesCompletion(payload.before,observed,payload.proof,config,Number(job!.dispatched_ms))) return {reconciled:0};
    remoteId=observed.id;
  } else if(job!.operation==="update") {
    if(!validTicketUpdate(payload?.properties) || !payload.before?.properties || payload.projectId!==link.project_id || payload.languageProjectId!==link.language_project_id) return {reconciled:0};
    observed=await transport.read(link.external_object_id,deadline());
    if(!provesWrite(payload.before,observed,payload.properties,config,Number(job!.dispatched_ms))) return {reconciled:0};
    remoteId=observed.id;
  } else if(job!.operation==="create" && transport.findByRequestId) {
    const matches=await transport.findByRequestId(payload.requestId,deadline());
    if(matches.length!==1 || matches[0].properties.aigc_origin_key!==payload.requestId) return {reconciled:0};
    // A task Ticket dispatched with a recorded target must still sit exactly there; an ID HubSpot already returned to this
    // dispatch is never replaced by another one (round 5).
    // A task dispatch without a recorded target (older than P42) is never claimed automatically.
    if(isTaskOrigin(link) && (!payload.target || !(await db.transaction(c=>atTaskTarget(c,link,matches[0],payload.target))))) return {reconciled:0};
    if(validHubSpotId(job!.remote_object_id) && String(job!.remote_object_id)!==matches[0].id) return {reconciled:0};
    observed=matches[0];remoteId=observed.id;
  } else if(job!.operation==="note" && transport.findNoteReceipt) {
    const matches=await transport.findNoteReceipt(link.external_object_id,payload.receiptId,deadline());
    if(matches.length!==1) return {reconciled:0};
    remoteId=matches[0];
  }
  if(!validHubSpotId(remoteId)) return {reconciled:0};
  return db.transaction(async c=>{
    const conn=await hsConnection(c,config),[l]=await hsRows(c,sql.L02,linkId);
    if(!l || l.connection_id!==conn.id || l.revision!==link.revision) throw Object.assign(Error("HubSpot link changed"),{status:409});
    await authorize(c,l);
    if(observed && !(await assertRemoteIdentity(c,conn,l,observed,config,job!.operation==="create"))) return {reconciled:0};
    if(observed && job!.operation==="create" && (await occupiedElsewhere(c,l,observed,job!.sequence_no) || !(await liveScope(c,l)))) return {reconciled:0};
    // Delivery updates only payload.delivery, so the link revision cannot tell us whether it arrived during the GET.
    const currentCreate=job!.operation==="create" && payload.sharedProjectLinkId
      ? (await hsRows(c,sql.J10,l.id)).find(row=>String(row.sequence_no)===String(job!.sequence_no)) : undefined;
    const changed=await hsWrite(c,sql.J11,"applied",remoteId,"APPLIED_RECONCILED",job!.sequence_no,l.id,job!.dispatched_ms,job!.result_code);
    if(!changed.affectedRows) return {reconciled:0};
    if(observed) await recordEcho(c,l,observed,job!.operation==="update" && payload.rework===true);
    const held=observed && job!.operation==="create" ? await holdCompletedClaim(c,l,observed) : false;
    const [fresh]=await hsRows(c,sql.L02,l.id);
    const flags:string[]=JSON.parse(fresh.intake_flags_json);
    const cleared=flags.filter(f=>!["REMOTE_OUTCOME_UNKNOWN","PATCH_READBACK"].includes(f));
    const dispute=fresh.conflict_snapshot_json ? JSON.parse(fresh.conflict_snapshot_json):null;
    const solelyThisWrite=!dispute || (dispute.writeOnly && ["REMOTE_OUTCOME_UNKNOWN","PATCH_READBACK"].includes(dispute.writeResult) && !dispute.changeRequest);
    const canClear=(cleared.length!==flags.length || dispute?.writeOnly) && solelyThisWrite && !cleared.some(f=>["merged_collision","external_hold","external_rework","unknown_stage","ownership_changed","verify_completion_receipt","remote_ticket_missing"].includes(f));
    if(cleared.length!==flags.length || canClear) await updateHubSpotLink(c,fresh,{intake_flags_json:JSON.stringify(cleared),conflict_snapshot_json:canClear?null:fresh.conflict_snapshot_json});
    const paused=["paused_recycled","paused_scope_mismatch","history_only"].includes(String(l.sync_state));
    await advanceHubSpotHead(c,l,held||(canClear && !paused?"synced":l.sync_state));
    const [latest]=await hsRows(c,sql.L02,l.id);
    if(canClear && latest && latest.head_sequence_no!=null) await resumeQueuedJobsAfterReview(c,latest.id,Number(latest.revision),observed);
    if(currentCreate) await finishSharedDelivery(c,config,l,currentCreate);
    await hsAudit(c,"hubspot.reconciled",String(job!.sequence_no),JSON.stringify({operation:job!.operation,dispatchedMs:job!.dispatched_ms,result:"applied"}),new Date(await hsNow(c)).toISOString());
    return {reconciled:1};
  });
}

