import { randomUUID } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { hubspotSql as sql } from "../db/hubspot-sql.ts";
import { hubspotProjectSql as psql } from "../db/hubspot-project-sql.ts";
import { calendarDay, companyForClient as mappedCompany, companyForLink, dateInstant, enqueueHubSpotTaskOrigin, featureEnabled, hsAudit, hsConnection, hsRows, hsWrite, one, ownedConnection, validHubSpotId, writeScopeAllows, type HubSpotConfig } from "../db/hubspot-integration.ts";
import { hashHubSpotProject, pendingProjectTickets, safeProject, type HubSpotProject } from "../db/hubspot-project.ts";
import { hubspotProjectPipelineId, hubspotProjectStageIds, hubspotProjectStageName, hubspotStageName } from "../lib/hubspot-contract.ts";
import {closeProjectIds,closeRemoteReason,closeScopeAllows,manualCloseEnabled,manualProjectCompletionAuthorization} from "../db/hubspot-manual-close.ts";
import { readHubSpotDeliveryProof } from "../db/hubspot-delivery.ts";
import { HubSpotRejectedWrite, retryAt, type HubSpotWorkerOptions } from "./hubspot-jobs.ts";

/* D-SYNC-1 §9.11. Each cycle (inside the polling lease): enqueue Deseret Project creation (S5), backfill one AIGC Ticket
 * per language task (S3), detect Project completion (S4), then dispatch the single-slot Project outbox. */
const deadline=()=>AbortSignal.timeout(10000);
const leaseMs=60000;
const liveProject="SELECT * FROM projects WHERE id=? AND deleted_at IS NULL AND status NOT IN ('已暂停','已终止') AND NOT EXISTS (SELECT 1 FROM business_deletion_locks b WHERE b.scope_id=CONCAT('project:',projects.id) OR b.scope_id=CONCAT('customer:',projects.client_id)) FOR UPDATE";
const flagsOf=(row:RowDataPacket)=>JSON.parse(String(row.intake_flags_json||"[]")) as string[];
const snapshotOf=(row:RowDataPacket)=>JSON.parse(String(row.raw_snapshot_json||"{}")) as Partial<HubSpotProject>;
const writesAllowed=(conn:RowDataPacket)=>conn.mode==="controlled_bidirectional";
const delivered=(status:unknown)=>["已交付","已归档"].includes(String(status));

async function review(c:PoolConnection,link:RowDataPacket,flag:string,detail:object={}) {
  const flags=[...new Set([...flagsOf(link),flag])];
  const prior=link.conflict_snapshot_json ? JSON.parse(link.conflict_snapshot_json) : {};
  one(await hsWrite(c,psql.P13,JSON.stringify(flags),"pending_review",JSON.stringify({...prior,...detail,base:prior.base??snapshotOf(link)}),link.id,link.revision));
}
/** Every accepted Project link, page by page, so no project is starved by a fixed window (review #14). */
async function* acceptedLinks(c:PoolConnection,connectionId:string) {
  let after="";
  for(;;) {
    const page=await hsRows(c,psql.P36,connectionId,after);
    for(const row of page) yield row;
    if(page.length<100) return;
    after=String(page.at(-1)!.id);
  }
}

/** S5: one HubSpot Project per accepted Deseret book. */
async function enqueueDeseretProjects(c:PoolConnection,config:HubSpotConfig,conn:RowDataPacket,now:number) {
  if(!config.deseretProjectEnabled || !config.uniqueProjectPropertyVerified || !config.deseretCompanyId || !config.deseretDealId || !config.deseretClientId) return 0;
  let queued=0;
  for(const row of await hsRows(c,"SELECT id,project_id FROM hubspot_project_links WHERE connection_id=? AND op='project_create' AND op_state='blocked' AND op_dispatched_ms IS NULL AND sync_state='outbox_pending' AND op_next_ms<=? AND op_result_code IN ('CREATE_OWNER_UNMAPPED','PREFLIGHT_READ_FAILED') ORDER BY id LIMIT 20",conn.id,now))
    if(writeScopeAllows(config,row.project_id)) await hsWrite(c,psql.P37,now+900000,row.id,now);
  // UAT guard: with an allowlist only the listed projects are looked at, so a shared window never starves them.
  const candidates=config.writeProjectAllowlist?.length ? (await Promise.all(config.writeProjectAllowlist.map(id=>hsRows(c,psql.P46,id)))).flat() : await hsRows(c,psql.P26);
  for(const row of candidates) {
    const [project]=await hsRows(c,liveProject,row.id);
    if(!project || project.client_id!==config.deseretClientId || !writeScopeAllows(config,project.id)) continue;
    // The company must belong to this customer under the authoritative mapping (an explicit mapping wins over Deseret).
    if(!mappedCompany(config,config.deseretCompanyId,project.client_id)) continue;
    // The target is fixed when queued and checked again before sending and when claiming.
    const target={clientId:config.deseretClientId,companyId:config.deseretCompanyId,dealId:config.deseretDealId,pipelineId:config.projectPipelineId ?? hubspotProjectPipelineId};
    one(await hsWrite(c,psql.P12,randomUUID(),conn.id,project.client_id,project.id,JSON.stringify({projectId:project.id,target}),now));
    await hsAudit(c,"hubspot.project_create_queued",project.id,JSON.stringify({origin:"deseret"}),new Date(now).toISOString());
    queued++;
  }
  return queued;
}
/** S3: open language tasks of accepted Projects without any Ticket scope get one AIGC-origin Ticket, once every existing
 * Ticket of the HubSpot Project is linked or knowingly released. Tasks delivered before a Ticket existed are left alone. */
async function enqueueTaskTickets(c:PoolConnection,config:HubSpotConfig,conn:RowDataPacket) {
  if(!config.createEnabled || !config.uniqueRequestPropertyVerified) return 0;
  let queued=0,after="";
  for(;;) {
  const page=await hsRows(c,psql.P35,conn.id,after);
  if(!page.length || queued>=20) break;
  after=String(page.at(-1)!.id);
  for(const link of page) {
    if(queued>=20) break;
    const activeStage=hubspotProjectStageName(snapshotOf(link).properties?.hs_pipeline_stage);
    if(link.sync_state!=="synced" || !(activeStage==="Planning" || activeStage==="Execution" || activeStage==="Review") || (await pendingProjectTickets(c,link)).length) continue;
    const [project]=await hsRows(c,liveProject,link.project_id);
    if(!project || !companyForLink(config,link,snapshotOf(link).primaryCompanyId,project.client_id) || !writeScopeAllows(config,link.project_id)) continue;
    for(const task of await hsRows(c,psql.P17,project.id)) {
      if(await enqueueHubSpotTaskOrigin(c,config,String(project.id),String(task.id),String(project.client_id))!=null) queued++;
      if(queued>=20) break;
    }
  }
  if(page.length<50) break;
  }
  return queued;
}
/** S4 (review #4): every live task either has a covering Ticket closed in HubSpot or was delivered before any Ticket existed;
 * at least one Ticket covers the project; the completion date is the latest closed Ticket's actual completion date. */
export async function projectCompletion(c:PoolConnection,link:RowDataPacket,timeZone:string,liveMembers?:string[]):Promise<{ready:false;reason:string}|{ready:true;actualCompletionDate:string}> {
  const tasks=(await hsRows(c,"SELECT id,status FROM language_projects WHERE project_id=? AND status<>'已终止'",link.project_id));
  if(!tasks.length) return {ready:false,reason:"no_tasks"};
  if(tasks.some(task=>!delivered(task.status))) return {ready:false,reason:"tasks_open"};
  const live=new Set(tasks.map(task=>String(task.id)));
  const covering:RowDataPacket[]=[];
  const members=new Set<string>((liveMembers ?? (snapshotOf(link).ticketIds as string[]|undefined) ?? []).map(String));
  for(const scope of await hsRows(c,sql.L04,link.project_id)) {
    if(scope.language_project_id && !live.has(String(scope.language_project_id))) continue; // a terminated task's Ticket is not required
    const [ticket]=await hsRows(c,sql.L02,scope.id);
    if(ticket && (JSON.parse(String(ticket.intake_flags_json||"[]")) as string[]).includes("verify_completion_receipt")) return {ready:false,reason:"tickets_open"};
    // A Ticket create still queued, or sent with an unknown outcome, may yet cover its task: never complete around it.
    if(ticket && !ticket.external_object_id && (await hsRows(c,psql.P44,ticket.id)).length) return {ready:false,reason:"ticket_create_pending"};
    // Round 4: a Ticket removed from the Project, or a history-only link no longer polled, does not prove anything.
    if(ticket && ticket.sync_state!=="history_only" && members.has(String(ticket.external_object_id))) covering.push(ticket);
  }
  if(!covering.length) return {ready:false,reason:"no_tickets"};
  if((await pendingProjectTickets(c,link,liveMembers)).length) return {ready:false,reason:"tickets_pending"};
  let latest="";
  const covered=new Set(covering.map(ticket=>ticket.language_project_id==null ? "*" : String(ticket.language_project_id)));
  if(!covered.has("*")) for(const id of live) if(!covered.has(id)) {
    const proof=await readHubSpotDeliveryProof(c,String(link.project_id),id);
    if(!proof) return {ready:false,reason:"delivery_proof_missing"};
    if(proof.actualCompletionDate>latest) latest=proof.actualCompletionDate;
  }
  for(const ticket of covering) {
    // A Completed Ticket still awaiting its receipt check is not evidence.
    if((JSON.parse(String(ticket.intake_flags_json||"[]")) as string[]).includes("verify_completion_receipt")) return {ready:false,reason:"tickets_open"};
    const props=JSON.parse(ticket.raw_snapshot_json).properties ?? {};
    // Only an Accepted close counts; a Partially Accepted or unstated close is never evidence.
    if(props.acceptance_status!=="Accepted") return {ready:false,reason:"acceptance_unverified"};
    if(ticket.sync_state!=="synced" || ticket.head_sequence_no!=null || hubspotStageName(props.hs_pipeline_stage)!=="Completed")
      return {ready:false,reason:"tickets_open"};
    const day=calendarDay(props.actual_completion_date,timeZone);
    if(!day) return {ready:false,reason:"completion_date_missing"};
    if(day>latest) latest=day;
  }
  return {ready:true,actualCompletionDate:latest};
}
async function automaticProjectCompletionEligibility(c:PoolConnection,link:RowDataPacket) {
  return link.binding_model==="exclusive" && link.origin==="aigc_origin" && Boolean(link.project_id) &&
    (await hsRows(c,psql.P73,link.project_id)).length>0;
}
async function enqueueCompletions(c:PoolConnection,config:HubSpotConfig,conn:RowDataPacket,now:number) {
  if(!config.projectCompleteEnabled) return 0;
  let queued=0;
  for await(const link of acceptedLinks(c,conn.id)) {
    if(link.complete_requested_by!=null || !writeScopeAllows(config,link.project_id)) continue;
    if(link.sync_state!=="synced" || (link.op_state && link.op_state!=="applied" && !(link.op_state==="blocked" && link.op_dispatched_ms==null && ["COMPLETION_CHANGED","PREFLIGHT_READ_FAILED"].includes(String(link.op_result_code))))) continue;
    const stage=hubspotProjectStageName(snapshotOf(link).properties?.hs_pipeline_stage);
    if(stage==="Completed") {
      // §9.6: a task added after completion never reopens the Project automatically.
      const completedByUs=link.op==="project_complete" && link.op_state==="applied";
      if(completedByUs && (await hsRows(c,psql.P30,link.project_id)).some(task=>!delivered(task.status))) await review(c,link,"task_added_after_completion");
      continue;
    }
    if(stage!=="Planning" && stage!=="Execution" && stage!=="Review") continue;
    if(!await automaticProjectCompletionEligibility(c,link)) continue;
    const result=await projectCompletion(c,link,config.timeZone);
    if(!result.ready) continue;
    one(await hsWrite(c,psql.P23,"project_complete",JSON.stringify({actualCompletionDate:result.actualCompletionDate,companyId:snapshotOf(link).primaryCompanyId}),now,link.id,link.revision));
    await hsAudit(c,"hubspot.project_complete_queued",link.id,JSON.stringify({actualCompletionDate:result.actualCompletionDate}),new Date(now).toISOString());
    queued++;
  }
  return queued;
}
// A live read may disagree with a stale ledger for several polls. Keep moving past a full page
// even when every provisional link was withdrawn, or every locking scope check refused its row.
const sharedAfter=new WeakMap<HubSpotWorkerOptions["db"],{created:string;id:string}>();
async function enqueueSharedTickets({db,config}:HubSpotWorkerOptions,owner:string) {
  const after=sharedAfter.get(db),allowed=JSON.stringify(config.writeProjectAllowlist??[]);
  const result=await db.transaction(async c=>{
    const {conn}=await ownedConnection(c,config,owner);
    if(!writesAllowed(conn)) return {queued:0};
    const page=(created="",id="")=>hsRows(c,psql.P103,conn.id,allowed,allowed,created,id);
    let tasks=await page(after?.created,after?.id);
    if(after && !tasks.length) tasks=await page();
    let queued=0;
    for(const task of tasks) {
      if(await enqueueHubSpotTaskOrigin(c,config,task.project_id,task.id,task.client_id,task.project_link_id)!=null) queued++;
    }
    const last=tasks.at(-1);
    return {queued,next:tasks.length===20 && last ? {created:String(last.created),id:String(last.id)} : undefined};
  });
  if(result.next) sharedAfter.set(db,result.next);
  else sharedAfter.delete(db);
  return result.queued;
}
export async function enqueueHubSpotProjectWork(options:HubSpotWorkerOptions,owner:string) {
  const {db,config}=options;
  const work=await db.transaction(async c=>{
    const {conn,now}=await ownedConnection(c,config,owner);
    if(!writesAllowed(conn)) return {deseret:0,tickets:0,completions:0};
    return {deseret:await enqueueDeseretProjects(c,config,conn,now),tickets:await enqueueTaskTickets(c,config,conn),completions:await enqueueCompletions(c,config,conn,now)};
  });
  if(config.sharedTicketEnabled && featureEnabled(config,"create")) {
    try {work.tickets+=await enqueueSharedTickets(options,owner)}
    catch(error) {console.warn("HubSpot shared Ticket queue failed",{runId:owner,code:(error as {code?:string})?.code})}
  }
  return work;
}

/* ---------- single-slot Project outbox ---------- */
function completionMatches(project:HubSpotProject,date:string,timeZone:string) {
  return hubspotProjectStageName(project.properties.hs_pipeline_stage)==="Completed" && calendarDay(project.properties.actual_completion_date,timeZone)===date;
}
/** Review #9: both written fields must show this integration as their latest source, after the dispatch marker. */
function provesProjectCompletion(project:HubSpotProject,config:HubSpotConfig,dispatched:number,date:string,companyId:string|null,manual?:{externalProjectId:string;identity:string}) {
  if(manual && (project.id!==manual.externalProjectId || project.portalId!==config.portalId ||
    (project.properties.aigc_project_id||"")!==manual.identity)) return false;
  if(!completionMatches(project,date,config.timeZone) || !config.integrationSourceId || project.archived) return false;
  if(companyId!==undefined && project.primaryCompanyId!==companyId) return false;
  if(project.properties.hs_pipeline!==(config.projectPipelineId ?? hubspotProjectPipelineId)) return false;
  for(const [key,expected] of [["hs_pipeline_stage",hubspotProjectStageIds.Completed],["actual_completion_date",date]] as const) {
    const entries=[...(project.propertiesWithHistory?.[key] ?? [])].sort((a,b)=>dateInstant(b.timestamp)-dateInstant(a.timestamp));
    const latest=entries[0];
    if(!latest || latest.sourceType!=="INTEGRATION" || latest.sourceId!==config.integrationSourceId || dateInstant(latest.timestamp)<dispatched) return false;
    if(key==="hs_pipeline_stage" ? latest.value!==expected : calendarDay(latest.value,config.timeZone)!==expected) return false;
  }
  return true;
}
/** Review #9: a Deseret Project is ours only with its own unique key, in the company, deal and pipeline recorded when queued. */
type CreateTarget={clientId?:string;companyId?:string;dealId?:string;pipelineId?:string}|undefined;
function ownsCreatedProject(project:HubSpotProject,config:HubSpotConfig,projectId:unknown,target:CreateTarget) {
  const identity=project.properties.aigc_project_id===projectId;
  // The company, deal and pipeline recorded when the book was queued, never the current configuration.
  return !project.archived && identity && validHubSpotId(target?.companyId) && validHubSpotId(target?.dealId) && project.primaryCompanyId===target!.companyId &&
    project.properties.hs_pipeline===(target!.pipelineId ?? config.projectPipelineId ?? hubspotProjectPipelineId) &&
    Array.isArray(project.dealIds) && project.dealIds.includes(target!.dealId!);
}
/** The customer recorded at queue time still owns the company (authoritative mapping) and the live, active local project. */
async function stillOwned(c:PoolConnection,config:HubSpotConfig,link:RowDataPacket,queued:CreateTarget) {
  if(!queued || !mappedCompany(config,queued.companyId,queued.clientId) || link.client_id!==queued.clientId) return false;
  const [project]=await hsRows(c,liveProject,link.project_id);
  return Boolean(project && project.client_id===queued.clientId && (await hsRows(c,sql.B06,String(queued.clientId))).length);
}
async function recordProject(c:PoolConnection,link:RowDataPacket,project:HubSpotProject) {
  const state=["synced","outbox_pending"].includes(String(link.sync_state)) ? "synced" : String(link.sync_state);
  const hash=await hashHubSpotProject(project);
  one(await hsWrite(c,psql.P24,project.id,state,JSON.stringify(safeProject(project)),hash,hash,dateInstant(project.properties.hs_lastmodifieddate),link.id,link.revision));
}
function createProperties(config:HubSpotConfig,project:RowDataPacket,owner:string) {
  return {hs_name:String(project.name).slice(0,255),hs_pipeline:config.projectPipelineId ?? hubspotProjectPipelineId,hs_pipeline_stage:hubspotProjectStageIds.Execution,
    hubspot_owner_id:owner,hs_target_due_date:String(project.due_date)+"T00:00:00.000Z",business_line:"AIGC",aigc_project_id:String(project.id)};
}
function confirmedRejection(e:unknown):e is HubSpotRejectedWrite {
  if(!(e instanceof HubSpotRejectedWrite)) return false;
  const codes:Record<number,string[]>={429:["RATE_LIMIT","RATE_LIMITS"],401:["INVALID_AUTHENTICATION","EXPIRED_AUTHENTICATION"],403:["MISSING_SCOPES","FORBIDDEN"],400:["VALIDATION_ERROR"],422:["VALIDATION_ERROR"]};
  return Boolean(codes[e.status]?.includes(e.code)) && /^[\w-]{1,128}$/.test(e.correlationId);
}
/** Read-only proof for an uncertain Project write; never resends and runs in any connection mode (review #12). */
async function reconcileProjectOp(options:HubSpotWorkerOptions,owner:string,row:RowDataPacket) {
  const {db,config,transport}=options;
  const payload=JSON.parse(row.op_payload_json||"{}");
  let observed:HubSpotProject|undefined;
  try {
    if(row.op==="project_create" && transport.findProjectByAigcId) {
      const matches=await transport.findProjectByAigcId(String(row.project_id),deadline());
      if(matches.length===1 && ownsCreatedProject(matches[0],config,row.project_id,payload.target) && (!validHubSpotId(payload.resultId) || matches[0].id===String(payload.resultId))) observed=matches[0];
    } else if(row.op==="project_complete" && transport.readProject && row.external_project_id) {
      const project=await transport.readProject(row.external_project_id,deadline());
      if(provesProjectCompletion(project,config,Number(row.op_dispatched_ms),payload.actualCompletionDate,payload.companyId ?? null,row.complete_requested_by ? payload:undefined)) observed=project;
    }
  } catch {observed=undefined}
  if(!observed) {
    // Unproven: back off so other work is not starved, and keep the evidence (round-2 #14).
    await db.transaction(async c=>{const now=Number((await hsRows(c,sql.K01))[0].now_ms);await hsWrite(c,psql.P38,retryAt(now,Number(row.op_attempts)+1),row.id)});
    return false;
  }
  return db.transaction(async c=>{
    await ownedConnection(c,config,owner);
    const [link]=await hsRows(c,psql.P06,row.id);
    if(!link || link.op_state!=="uncertain" || Number(link.op_dispatched_ms)!==Number(row.op_dispatched_ms)) return false;
    if(row.op==="project_create" && link.external_project_id && link.external_project_id!==observed.id) return false;
    // The customer must still own the company and the local project (round 3): otherwise the ID is kept for a person.
    const queued=payload.target as CreateTarget;
    if(row.op==="project_create" && !(await stillOwned(c,config,link,queued))) {
      await hsWrite(c,psql.P38,retryAt(Number((await hsRows(c,sql.K01))[0].now_ms),Number(link.op_attempts)+1),link.id);
      return false;
    }
    one(await hsWrite(c,psql.P25,"applied","APPLIED_RECONCILED",link.id,link.op_dispatched_ms));
    await recordProject(c,link,observed);
    await hsAudit(c,"hubspot.project_reconciled",link.id,JSON.stringify({op:row.op,externalProjectId:observed.id}),new Date().toISOString());
    return true;
  });
}
async function dispatchProjectOp(options:HubSpotWorkerOptions,owner:string,row:RowDataPacket) {
  const {db,config,transport}=options,token=randomUUID();
  if(row.op_state==="uncertain") return reconcileProjectOp(options,owner,row);
  const claim=await db.transaction(async c=>{
    const {conn,now}=await ownedConnection(c,config,owner);
    // An expired lease without a dispatch marker may retry; with one it becomes uncertain (as J04), in any mode.
    await hsWrite(c,psql.P22,row.id,now);
    if(!writesAllowed(conn)) return null;
    // The due list is a snapshot. Re-read the slot after locking, before deciding which switches apply.
    const [current]=await hsRows(c,psql.P06,row.id);
    if(!current || current.revision!==row.revision || current.op!==row.op) return null;
    const manual=current.op==="project_complete" && current.complete_requested_by!=null;
    if(manual && !manualCloseEnabled(config)) {await hsWrite(c,psql.P79,now+900000,row.id);return null}
    // UAT guard: outside the write allowlist the op waits, recoverably, before it is claimed or checked.
    if(manual ? !closeScopeAllows(config,await closeProjectIds(c,current)) : !writeScopeAllows(config,current.project_id)) {await hsWrite(c,psql.P47,now+900000,row.id);return null}
    // Many-to-one Spec §12: with its switch off, a Project write not yet sent waits (nothing is read, sent or blocked) and
    // goes on by itself, through every check below, when the switch is back.
    if(!featureEnabled(config,String(row.op))) {await hsWrite(c,psql.P79,now+900000,row.id);return null}
    const changed=await hsWrite(c,psql.P18,token,now+leaseMs,row.id,now);
    if(!changed.affectedRows) return null;
    const [link]=await hsRows(c,psql.P06,row.id);
    if(link?.op_lease_owner!==token) return null;
    // Old queued completions can be ineligible even for a preflight GET. Recheck under lock below.
    return {link,manual,skipRead:!manual && link.op==="project_complete" && !await automaticProjectCompletionEligibility(c,link)};
  });
  if(!claim) return false;
  const {link:claimed,skipRead,manual}=claim;
  const payload=JSON.parse(claimed.op_payload_json||"{}"),op=String(claimed.op);
  let before:HubSpotProject|undefined,matches:HubSpotProject[]=[],readError=skipRead;
  try {
    if(op==="project_create") {
      await transport.prepareProjectCreate?.(deadline());
      matches=transport.findProjectByAigcId ? await transport.findProjectByAigcId(String(claimed.project_id),deadline()) : [];
    }
    else if(!skipRead && transport.readProject) before=await transport.readProject(String(claimed.external_project_id),deadline(),manual?"close":undefined);
  } catch {readError=true}
  const decision=await db.transaction(async c=>{
    const {conn,now}=await ownedConnection(c,config,owner),[link]=await hsRows(c,psql.P06,claimed.id);
    if(!link || link.op_lease_owner!==token || link.op_state!=="running" || link.op_dispatched_ms!=null || Number(link.op_lease_until_ms)<=now) return null;
    const finish=async(state:string,code:string,next=now)=>{one(await hsWrite(c,psql.P20,state,code,next,link.id,token));return null};
    if(manual && (!manualCloseEnabled(config) || !config.projectCompleteEnabled)) return finish("retry","FEATURE_DISABLED",now+900000);
    if(!manual && op==="project_complete" && !await automaticProjectCompletionEligibility(c,link)) {
      await finish("blocked","COMPLETION_NOT_ELIGIBLE");
      const [fresh]=await hsRows(c,psql.P06,link.id);
      one(await hsWrite(c,psql.P41,fresh.id,fresh.revision));
      await hsAudit(c,"hubspot.project_complete_withdrawn",link.id,JSON.stringify({
        op,reason:"not_eligible",origin:link.origin,bindingModel:link.binding_model,
      }),new Date(now).toISOString());
      return null;
    }
    const enabled=op==="project_create" ? config.deseretProjectEnabled && config.uniqueProjectPropertyVerified && config.deseretCompanyId && config.deseretDealId && transport.createProject
      : config.projectCompleteEnabled && transport.patchProject && transport.readProject;
    if(!writesAllowed(conn) || !enabled || !["synced","outbox_pending"].includes(String(link.sync_state))) return finish("blocked","LOCAL_SCOPE_CHANGED");
    if(readError) return finish(Number(link.op_attempts)>=8?"blocked":"retry","PREFLIGHT_READ_FAILED",retryAt(now,Number(link.op_attempts)));
    if(manual) {
      const ids=await closeProjectIds(c,link);
      const reason=await manualProjectCompletionAuthorization(c,config,link,String(link.complete_requested_by),ids);
      if(reason==="WRITE_SCOPE_EXCLUDED") return finish("retry",reason,now+900000);
      if(reason) return finish("blocked",reason);
      if(!before || link.complete_requested_by!==claimed.complete_requested_by || link.op_payload_json!==claimed.op_payload_json)
        return finish("blocked","REMOTE_IDENTITY_CHANGED");
      const remote=closeRemoteReason(config,link,before,payload);
      if(remote) return finish("blocked",remote);
      one(await hsWrite(c,psql.P19,now,link.id,token,now));
      return {at:now,properties:{hs_pipeline_stage:hubspotProjectStageIds.Completed,actual_completion_date:String(payload.actualCompletionDate)}};
    }
    const [project]=await hsRows(c,liveProject,link.project_id);
    if(!project || project.client_id!==link.client_id || !(await hsRows(c,sql.B06,link.client_id)).length) return finish("blocked","LOCAL_SCOPE_CHANGED");
    // UAT guard: outside the allowlist the work waits (recoverable), nothing is sent.
    if(!writeScopeAllows(config,link.project_id)) return finish("retry","WRITE_SCOPE_EXCLUDED",now+900000);
    if(op==="project_create") {
      // A book is created only for the customer, company, deal and pipeline recorded when it was queued.
      const target:CreateTarget=payload.target;
      if(!target || target.clientId!==config.deseretClientId || target.companyId!==config.deseretCompanyId || target.dealId!==config.deseretDealId ||
        project.client_id!==target.clientId || !validHubSpotId(target.companyId) || !validHubSpotId(target.dealId) ||
        target.pipelineId!==(config.projectPipelineId ?? hubspotProjectPipelineId) || !mappedCompany(config,target.companyId,target.clientId)) return finish("blocked","CREATE_TARGET_CHANGED");
      if(matches.length>1) return finish("blocked","CREATE_ID_AMBIGUOUS");
      if(matches.length===1) {
        if(!ownsCreatedProject(matches[0],config,link.project_id,payload.target)) return finish("blocked","CREATE_ID_CONFLICT");
        await finish("applied","ALREADY_CREATED");
        const [fresh]=await hsRows(c,psql.P06,link.id);
        await recordProject(c,fresh,matches[0]);
        await hsAudit(c,"hubspot.project_written",link.id,JSON.stringify({op,result:"ALREADY_CREATED",externalProjectId:matches[0].id}),new Date(now).toISOString());
        return null;
      }
      const owners=Object.keys(config.ownerEmails).filter(id=>config.ownerEmails[id]===project.project_owner_email);
      if(owners.length!==1 || !validHubSpotId(owners[0])) return finish("blocked","CREATE_OWNER_UNMAPPED");
      one(await hsWrite(c,psql.P19,now,link.id,token,now));
      return {at:now,properties:createProperties(config,project,owners[0]) as Record<string,string>};
    }
    if(before && before.properties.aigc_project_id!==String(link.project_id)) return finish("blocked","REMOTE_IDENTITY_CHANGED");
    const date=String(payload.actualCompletionDate||"");
    const completion=await projectCompletion(c,link,config.timeZone,before?.ticketIds);
    if(!completion.ready || completion.actualCompletionDate!==date) return finish("blocked","COMPLETION_CHANGED");
    if(!before || before.id!==link.external_project_id || before.archived || before.properties.hs_pipeline!==(config.projectPipelineId ?? hubspotProjectPipelineId) ||
      before.primaryCompanyId!==payload.companyId || !companyForLink(config,link,before.primaryCompanyId,link.client_id)) {
      await finish("blocked","REMOTE_SCOPE_CHANGED");
      const [fresh]=await hsRows(c,psql.P06,link.id);
      if(before) await review(c,fresh,"ownership_changed",{remote:safeProject(before)});
      return null;
    }
    if(completionMatches(before,date,config.timeZone)) {
      await finish("applied","ALREADY_COMPLETED");
      const [fresh]=await hsRows(c,psql.P06,link.id);
      await recordProject(c,fresh,before);
      await hsAudit(c,"hubspot.project_written",link.id,JSON.stringify({op,result:"ALREADY_COMPLETED",externalProjectId:before.id}),new Date(now).toISOString());
      return null;
    }
    const stage=hubspotProjectStageName(before.properties.hs_pipeline_stage);
    if(stage!=="Planning" && stage!=="Execution" && stage!=="Review") {
      await finish("blocked","REMOTE_STAGE_CHANGED");
      const [fresh]=await hsRows(c,psql.P06,link.id);
      await review(c,fresh,"external_stage_changed",{remote:safeProject(before)});
      return null;
    }
    one(await hsWrite(c,psql.P19,now,link.id,token,now));
    return {at:now,properties:{hs_pipeline_stage:hubspotProjectStageIds.Completed,actual_completion_date:date}};
  });
  if(!decision) return true;
  let rejected:unknown,resultId:string|null=null,observed:HubSpotProject|undefined;
  try {
    if(op==="project_create") {
      resultId=(await transport.createProject!(decision.properties,deadline(),String(payload.target.companyId),String(payload.target.dealId))).id;
      // Kept with this dispatch at once, so a lost lease or a failed readback never loses which Project HubSpot made.
      if(validHubSpotId(resultId)) {const id=resultId;for(let attempt=0;attempt<3;attempt++) {try {await db.transaction(c=>hsWrite(c,psql.P48,id,claimed.id,decision.at));break} catch {/* the final transaction writes it again */}}}
    }
    else await transport.patchProject!(String(claimed.external_project_id),decision.properties,deadline());
  } catch(error) {rejected=error}
  if(!rejected) try {
    if(op==="project_create" && validHubSpotId(resultId)) {
      const found=await transport.findProjectByAigcId!(String(claimed.project_id),deadline());
      if(found.length===1 && found[0].id===resultId && ownsCreatedProject(found[0],config,claimed.project_id,payload.target)) observed=found[0];
    } else if(op==="project_complete") {
      const project=await transport.readProject!(String(claimed.external_project_id),deadline());
      if(provesProjectCompletion(project,config,decision.at,String(payload.actualCompletionDate),payload.companyId ?? null,manual ? payload:undefined)) observed=project;
    }
  } catch {observed=undefined}
  await db.transaction(async c=>{
    const conn=await hsConnection(c,config),now=Number((await hsRows(c,sql.K01))[0].now_ms),[link]=await hsRows(c,psql.P06,claimed.id);
    void conn;
    if(!link || link.op_lease_owner!==token || link.op_state!=="running" || Number(link.op_dispatched_ms)!==decision.at || Number(link.op_lease_until_ms)<=now) return;
    if(rejected && confirmedRejection(rejected)) {
      // A confirmed refusal proves nothing was written: clear the dispatch marker (as J13) and retry or block.
      const state=rejected.status===429?"retry":"blocked";
      one(await hsWrite(c,"UPDATE hubspot_project_links SET op_state=?,op_result_code=?,op_next_ms=?,op_dispatched_ms=NULL,op_lease_owner=NULL,op_lease_until_ms=NULL WHERE id=? AND op_state='running' AND op_lease_owner=? AND op_dispatched_ms=?",
        state,"HTTP_"+rejected.status,retryAt(now,Number(link.op_attempts),rejected.retryAfter),link.id,token,decision.at));
      await hsAudit(c,"hubspot.project_write_rejected",link.id,JSON.stringify({op,status:rejected.status,code:rejected.code,correlationId:rejected.correlationId}),new Date(now).toISOString());
      return;
    }
    if(observed && op==="project_create") {
      // The same ownership checks as reconciliation: the customer still owns the company and the local project.
      if(!(await stillOwned(c,config,link,payload.target as CreateTarget))) observed=undefined;
    }
    // The ID HubSpot returned stays with this dispatch, so a later reconciliation claims only that Project.
    if(op==="project_create" && validHubSpotId(resultId)) one(await hsWrite(c,psql.P48,resultId,link.id,decision.at));
    one(await hsWrite(c,psql.P20,observed?"applied":"uncertain",observed?"APPLIED_VERIFIED":"REMOTE_OUTCOME_UNKNOWN",now,link.id,token));
    if(observed) {
      const [fresh]=await hsRows(c,psql.P06,link.id);
      await recordProject(c,fresh,observed);
      await hsAudit(c,"hubspot.project_written",link.id,JSON.stringify({op,externalProjectId:observed.id}),new Date(now).toISOString());
    }
  });
  return true;
}
/** Due work in any mode: writes only under controlled_bidirectional; uncertain results are always reconciled read-only. */
export async function dispatchHubSpotProjectOps(options:HubSpotWorkerOptions,owner:string) {
  const {db,config}=options;
  const due=await db.transaction(async c=>{
    const {conn,now}=await ownedConnection(c,config,owner);
    return writesAllowed(conn) ? hsRows(c,psql.P21,conn.id,now,now,now) : hsRows(c,psql.P21R,conn.id,now,now);
  });
  let handled=0;
  for(const row of due) if(await dispatchProjectOp(options,owner,row)) handled++;
  return handled;
}
