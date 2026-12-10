import type { NativeReader } from "./database";
import { randomUUID } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { hubspotSql as sql } from "./hubspot-sql.ts";
import { hubspotProjectSql } from "./hubspot-project-sql.ts";
import { hubspotProjectBusinessLines, hubspotProjectPropertyNames, hubspotProjectStageName, mapHubSpotProjectLanguage } from "../lib/hubspot-contract.ts";
import { calendarDay, carryHubSpotDocuments, companyForLink, dateInstant, projectIntakeAllows, hsAudit, hsRows, hsWrite, one, ownedConnection, validHubSpotId, type HubSpotConfig, type HubSpotDatabase, type HubSpotHistoryEntry } from "./hubspot-integration.ts";

/** D-SYNC-1 (spec §9.3): a HubSpot Project read with its Primary company and associated Ticket IDs. */
export interface HubSpotProject {
  id:string;portalId:string;archived:boolean;properties:Record<string,string|null>;primaryCompanyId:string|null;ticketIds:string[];
  /** Display name of an unmapped Primary company (plan v2 §6); never hashed and never used to authorize. */
  primaryCompanyName?:string|null;
  /** Deals associated with type 1238; undefined when not read. */
  dealIds?:string[];
  propertiesWithHistory?:Record<string,HubSpotHistoryEntry[]>;
}
export { hubspotProjectSql } from "./hubspot-project-sql.ts";
const psql = hubspotProjectSql;

const liveSales="SELECT email FROM accounts WHERE email=? AND access_group='client' AND status='active' AND must_change_password=0 AND NOT EXISTS (SELECT 1 FROM account_permissions d WHERE d.account_email=accounts.email AND d.permission_key='requests.create' AND d.allowed=0) FOR UPDATE";
const reviewPm="SELECT account.email FROM accounts account WHERE account.access_group='project' AND account.status='active' AND account.must_change_password=0 AND NOT EXISTS (SELECT 1 FROM account_permissions denied WHERE denied.account_email=account.email AND denied.permission_key='projects.manage' AND denied.allowed=0) ORDER BY account.email";
const notifyPm="INSERT INTO notifications(id,recipient_email,type,title_zh,title_en,body_zh,body_en,target_type,target_id,is_read,created_at,actor_email,actor_name,actor_role,event_action) VALUES(?,?,'project_request','新项目需求待受理','New project request','请核对 HubSpot 项目。','Review the incoming HubSpot project.','request',?,0,?,'hubspot:project','HubSpot','integration','project_request.submitted')";
const scopeLock="SELECT 1 AS locked FROM business_deletion_locks WHERE scope_id=? LIMIT 1 FOR UPDATE";

/** Properties that shape the request. A change in any other property (for example the stage) never revises the request. */
const projectInputKeys=["hs_name","hs_description","hs_target_due_date","language"] as const;
export function projectInputsChanged(a:HubSpotProject|undefined,b:HubSpotProject) {
  return projectInputKeys.filter(k=>!a?.properties || Object.hasOwn(a.properties,k)!==Object.hasOwn(b.properties,k) || a.properties[k]!==b.properties[k]);
}
/** UAT S2-B8: the Project inputs that differ between the reviewed base and the latest remote, so a PM sees what changed. */
export function projectReviewChanges(conflictJson:unknown) {
  if(typeof conflictJson!=="string" || !conflictJson) return [];
  let snapshot:{base?:{properties?:Record<string,unknown>};remote?:{properties?:Record<string,unknown>}};
  try {snapshot=JSON.parse(conflictJson)} catch {return []}
  const before=snapshot?.base?.properties,after=snapshot?.remote?.properties;
  if(!before || !after) return [];
  const text=(value:unknown)=>typeof value==="string" && value!=="" ? value : null;
  return projectInputKeys.filter(k=>text(before[k])!==text(after[k])).map(field=>({field,before:text(before[field]),after:text(after[field])}));
}
export function safeProject(project:HubSpotProject) {
  const keys=[...hubspotProjectPropertyNames,"hs_lastmodifieddate","aigc_project_id"];
  const properties=Object.fromEntries(keys.filter(k=>Object.hasOwn(project.properties,k)).map(k=>[k,project.properties[k]]));
  return {id:project.id,portalId:project.portalId,archived:project.archived,primaryCompanyId:project.primaryCompanyId,ticketIds:[...project.ticketIds],
    ...(project.dealIds?{dealIds:[...project.dealIds]}:{}),...(project.primaryCompanyName!==undefined?{primaryCompanyName:project.primaryCompanyName}:{}),properties};
}
export async function hashHubSpotProject(project:HubSpotProject) {
  const p=project.properties;
  const fields=[...hubspotProjectPropertyNames,"aigc_project_id"].map(key=>Object.hasOwn(p,key) ? [key,1,p[key]] : [key,0]);
  const bytes=new TextEncoder().encode(JSON.stringify([1,fields,project.primaryCompanyId,[...project.ticketIds].sort()]));
  return Buffer.from(await crypto.subtle.digest("SHA-256",bytes));
}
/** Multi-select language values are semicolon-delimited. Unmapped values stay as flags; PM decides languages at acceptance. */
export function projectLanguages(raw:string|null|undefined) {
  const codes:string[]=[],flags=new Set<string>();
  for(const value of (raw??"").split(";").map(v=>v.trim()).filter(Boolean)) {
    const {code,flag}=mapHubSpotProjectLanguage(value);
    if(flag) flags.add(flag);
    if(code && !codes.includes(code)) codes.push(code);
  }
  if(!codes.length) flags.add("missing_language");
  return {codes,flags:[...flags]};
}
function describeProject(p:Record<string,string|null>,codes:string[],due:string|null) {
  const original=typeof p.hs_description==="string" && p.hs_description.trim() ? p.hs_description : null;
  if(original) return original;
  return "[系统按项目字段拼装] "+[["项目",p.hs_name],["语种",codes.join("、")],["交期",due]].map(([label,value])=>label+"："+(String(value??"").trim()||"待核定")).join("；");
}
export type ProjectScope = "intake"|"excluded"|"hold";
/** Spec §9.3 items 3–4. Exclusion applies on first discovery; an existing link keeps tracking the Project. */
export function projectIntakeFields(project:HubSpotProject,config:HubSpotConfig,now:number) {
  const p=project.properties,flags:string[]=[],stage=hubspotProjectStageName(p.hs_pipeline_stage);
  const due=calendarDay(p.hs_target_due_date,config.timeZone),languages=projectLanguages(p.language);
  flags.push(...languages.flags);
  if(!due) flags.push("missing_due_date");
  if(due && due<calendarDay(new Date(now).toISOString(),config.timeZone)!) flags.push("past_due_date");
  if(!stage) flags.push("unknown_stage");
  if(stage==="On Hold") flags.push("external_hold");
  if(stage==="Cancelled") flags.push("external_cancelled");
  if(stage==="Completed") flags.push("external_completed");
  const pipelineMatches=p.hs_pipeline===(config.projectPipelineId ?? "");
  const businessLine=hubspotProjectBusinessLines.has(String(p.business_line??""));
  const aigcOrigin=Boolean(p.aigc_project_id);
  const scope:ProjectScope=project.archived || !pipelineMatches || !businessLine || aigcOrigin || stage==="Completed" || stage==="Cancelled" ? "excluded"
    : stage==="On Hold" || !stage ? "hold" : "intake";
  const client=project.primaryCompanyId && Object.hasOwn(config.companyClients,project.primaryCompanyId) ? config.companyClients[project.primaryCompanyId] : null;
  const title=(p.hs_name||"").trim() || `HubSpot Project ${project.id}`;
  return {flags,stage,due,languages:languages.codes,title,requirements:describeProject(p,languages.codes,due),client,scope,
    active:stage==="Planning" || stage==="Execution"};
}
/** What a person confirmed for one Project link (plan v2 §4.1–4.2): its customer for the company it then had, and a planned
 * due date used only while HubSpot has none. */
export type ProjectConfirmation=Readonly<Record<string,unknown>>;
export async function verifiedProjectIntake(c:PoolConnection,project:HubSpotProject,config:HubSpotConfig,now:number,confirmed?:ProjectConfirmation|null) {
  const f=projectIntakeFields(project,config,now);
  // The confirmed customer holds for its own company only; a different Primary company falls back to the mappings.
  if(confirmed?.client_id && project.primaryCompanyId && confirmed.confirmed_company_id===project.primaryCompanyId) f.client=String(confirmed.client_id);
  if(!f.due && typeof confirmed?.planned_due_date==="string" && confirmed.planned_due_date) {
    f.due=confirmed.planned_due_date;
    f.flags.splice(0,f.flags.length,...f.flags.filter(flag=>flag!=="missing_due_date"));
    f.requirements=describeProject(project.properties,f.languages,f.due);
  }
  const [client]=f.client ? await hsRows(c,sql.B06,f.client) : [];
  let sales:string|null=null;
  // A Project made by hand under the Deseret company waits for a PM to confirm it (2026-12-09), so it carries its own reason
  // instead of "missing_company" (its customer is known: Deseret Book).
  const deseret=Boolean(config.deseretCompanyId && config.deseretClientId && project.primaryCompanyId===config.deseretCompanyId);
  if(!client) {f.flags.push(deseret && !f.client ? "deseret_confirm_required" : "missing_company");f.client=null}
  else {
    const [owner]=client.owner_email ? await hsRows(c,liveSales,client.owner_email) : [];
    if(owner) sales=String(owner.email); else f.flags.push("missing_owner");
    if((await hsRows(c,scopeLock,"customer:"+client.id)).length) {f.flags.push("customer_locked");f.client=null}
  }
  return {...f,sales,admissible:Boolean(f.active && f.client && sales && f.due)};
}
export async function createProjectRequest(c:PoolConnection,f:Awaited<ReturnType<typeof verifiedProjectIntake>>,time:string) {
  const id=randomUUID(),values=[f.title,null,null,JSON.stringify(f.languages),"[]",f.requirements,f.due];
  // 2026-12-09 go-live rule: the request goes to the PM pool (pm_email NULL), so every PM sees it and whoever accepts it
  // owns it (the claim keeps COALESCE(pm_email, actor)). Every eligible PM is notified.
  const pms=await hsRows(c,reviewPm);
  one(await hsWrite(c,sql.B02,id,f.client,f.sales,...values,null,time,time));
  one(await hsWrite(c,psql.B10,randomUUID(),id,1,...values,"hubspot_project",time));
  await hsAudit(c,"hubspot.project_request_submitted",id,JSON.stringify({revision:1}),time);
  for(const pm of pms) one(await hsWrite(c,notifyPm,randomUUID(),pm.email,id,time));
  return id;
}
async function reviseProjectRequest(c:PoolConnection,request:RowDataPacket,f:Awaited<ReturnType<typeof verifiedProjectIntake>>,changed:string[],time:string) {
  const old=Number(request.revision),rev=old+1,originalPlan=JSON.parse(request.planning_json || "{}"),plan={...originalPlan};
  // Same invalidation rule as Ticket revisions (§3.1 item 4): analysis decisions are bound to one token.
  if(changed.length && Object.hasOwn(plan,"analysisToken")) {delete plan.analysisToken;delete plan.decisions}
  if(changed.includes("hs_target_due_date") && plan.projectDueDate===request.due_date) delete plan.projectDueDate;
  if(Object.hasOwn(plan,"requestRevision")) plan.requestRevision=rev;
  const planChanged=JSON.stringify(plan)!==JSON.stringify(originalPlan);
  const language=changed.includes("language") ? JSON.stringify(f.languages) : request.language_codes;
  const title=changed.includes("hs_name") ? f.title : String(request.title);
  const requirements=changed.includes("hs_description") ? f.requirements : String(request.requirements);
  const due=changed.includes("hs_target_due_date") ? f.due : String(request.due_date);
  const titleZh=title===request.title ? request.title_zh : null,titleEn=title===request.title ? request.title_en : null;
  const values=[title,titleZh,titleEn,language,request.videos_json,requirements,due];
  one(await hsWrite(c,sql.B03,...values,JSON.stringify(plan),Number(planChanged),time,request.id,old,request.plan_version,request.recycle_revision));
  one(await hsWrite(c,psql.B10,randomUUID(),request.id,rev,...values,"hubspot_project",time));
  await carryHubSpotDocuments(c,request.id,old,rev,time);
  await hsAudit(c,"hubspot.project_request_revised",request.id,JSON.stringify({revision:rev}),time);
  return {revision:rev,planVersion:Number(request.plan_version)+Number(planChanged)};
}
export type ProjectIngestResult = "applied"|"staged"|"conflict"|"ignored_scope"|"ignored_echo";
/** Spec §9.11: Tickets of this Project that already became a request or a project in Ticket intake mode. */
async function legacyTicketIntake(c:PoolConnection,connectionId:string,ticketIds:string[]) {
  for(const id of ticketIds) if((await hsRows(c,psql.P31,connectionId,id)).length) return true;
  return false;
}
/** Review reasons that stay until a person resolves them; stage and admission flags are recomputed on every read. */
const stickyFlags=new Set(["legacy_ticket_intake","remote_changed_after_acceptance","remote_changed_after_planning","ownership_changed","external_stage_changed","local_request_missing","task_added_after_completion"]);
/** One short transaction per Project (spec §3.1 item 1, §9.3). Never reads the network. */
/** `seen` is the link revision the poll saw before it read the Project from HubSpot (null = no link yet). If a person set the
 * Project aside, restored or completed it while that read was in flight, the link has moved on and the read is dropped;
 * the next run reads it again (2026-12-11). */
export async function ingestHubSpotProject(db:HubSpotDatabase,config:HubSpotConfig,owner:string,project:HubSpotProject,seen?:{revision:number|null}):Promise<ProjectIngestResult> {
  if(project.portalId!==config.portalId) throw Error("Unexpected HubSpot portal");
  if(!validHubSpotId(project.id) || project.ticketIds.length>1000 || !project.ticketIds.every(validHubSpotId)) throw Error("Invalid HubSpot Project identity");
  const mtime=dateInstant(project.properties.hs_lastmodifieddate);
  if(!Number.isFinite(mtime)) throw Error("Project modification time unavailable");
  const raw=safeProject(project),json=JSON.stringify(raw),hash=await hashHubSpotProject(project);
  return db.transaction(async c=>{
    const {conn,now}=await ownedConnection(c,config,owner),time=new Date(now).toISOString();
    const [link]=await hsRows(c,psql.P01,conn.id,project.id);
    if(seen && (link ? Number(link.revision) : null)!==seen.revision) return "ignored_scope";
    if(link && (Number(link.remote_modified_ms)>mtime || link.sync_state==="history_only")) return "ignored_scope";
    // A deleted business record keeps only its external ID (a tombstone); a recycled one resumes once its request is live again.
    // Round-3 review #10: resume only when the request or project is live again and its customer is active.
    if(link?.sync_state==="paused_recycled") {
      const live=(link.request_id && (await hsRows(c,sql.B01,link.request_id)).length) || (link.project_id && (await hsRows(c,"SELECT id FROM projects WHERE id=? AND deleted_at IS NULL AND status NOT IN ('已暂停','已终止')",link.project_id)).length);
      if(!live || !link.client_id || !(await hsRows(c,sql.B06,link.client_id)).length) return "ignored_scope";
    }
    const f=await verifiedProjectIntake(c,project,config,now,link);
    if(!link && f.scope==="excluded") return "ignored_scope";
    // Spec §9.17: outside the intake scope a new Project leaves no row at all; a stored link keeps syncing whatever the scope.
    if(!link && !projectIntakeAllows(config,project)) return "ignored_scope";
    if(!link) {
      const legacy=f.scope==="intake" && await legacyTicketIntake(c,conn.id,project.ticketIds);
      if(legacy) f.flags.push("legacy_ticket_intake");
      const requestId=f.scope==="intake" && f.admissible && !legacy ? await createProjectRequest(c,f,time) : null;
      const state=requestId ? "synced" : legacy ? "pending_review" : "staging";
      const linkId=randomUUID();
      one(await hsWrite(c,psql.P02,linkId,conn.id,project.id,requestId?f.client:null,requestId,state,json,JSON.stringify(f.flags),hash,mtime,requestId?1:null,requestId?0:null));
      // Plan v3 §3.3: a Project taken in through the mapping records its company too, so any later change is reviewed.
      if(requestId && project.primaryCompanyId) one(await hsWrite(c,psql.P56,project.primaryCompanyId,linkId));
      return requestId ? "applied" : state==="staging" ? "staged" : "conflict";
    }
    // Staging and review re-evaluate local state (restored sales account, new mapping, a cleared reason) even when the remote is unchanged.
    const prior=JSON.parse(link.raw_snapshot_json) as HubSpotProject;
    // 2026-12-11: archiving is not part of the hash and may leave the modification time alone, so it is compared by itself.
    const archiveUnchanged=Boolean(prior.archived)===project.archived;
    // The display name of an unmapped company is not in the hash either. A name this read brought and the snapshot lacks is
    // stored; a read that brought none (the name could not be read) keeps the one stored for the same company.
    const nameGained=typeof project.primaryCompanyName==="string" && project.primaryCompanyName!==(prior.primaryCompanyName ?? null);
    const snapshot=project.primaryCompanyName==null && prior.primaryCompanyName && prior.primaryCompanyId===project.primaryCompanyId
      ? JSON.stringify({...raw,primaryCompanyName:prior.primaryCompanyName}) : json;
    if(!["staging","paused_recycled","pending_review"].includes(String(link.sync_state)) && archiveUnchanged && link.inbound_sync_hash && Buffer.from(link.inbound_sync_hash).equals(hash) && Number(link.remote_modified_ms)===mtime) return "ignored_echo";
    const [request]=link.request_id ? await hsRows(c,sql.B01,link.request_id) : [];
    let requestId:string|null=link.request_id ?? null,state=link.sync_state==="paused_recycled" ? (link.conflict_snapshot_json ? "pending_review" : "synced") : String(link.sync_state);
    let conflict=link.conflict_snapshot_json ? JSON.parse(link.conflict_snapshot_json) : null;
    let client=link.client_id ?? null,baseRevision=link.base_request_revision ?? null,basePlan=link.base_plan_version ?? null;
    // A company corrected back to the linked customer releases the ownership review (round-3 #11).
    const companyRestored=Boolean(link.client_id) && companyForLink(config,link,project.primaryCompanyId,link.client_id);
    // Likewise a request that is live again (restored, or repaired) releases the missing-request review (2026-12-09 audit).
    f.flags.push(...(JSON.parse(link.intake_flags_json) as string[]).filter(flag=>stickyFlags.has(flag) &&
      !(flag==="ownership_changed" && companyRestored) && !(flag==="local_request_missing" && request)));
    const review=(reason:string)=>{
      state="pending_review";
      if(!f.flags.includes(reason)) f.flags.push(reason);
      conflict={...conflict,base:conflict?.base??prior,remote:raw};
    };
    // Round-3 #1: a new Primary company is an ownership change first, whatever else changed with it.
    if(link.client_id && project.primaryCompanyId!==prior.primaryCompanyId && !companyForLink(config,link,project.primaryCompanyId,link.client_id)) review("ownership_changed");
    if(link.project_id) {
      // Accepted (S2): remote changes never overwrite the AIGC project. A state this application wrote itself (Deseret
      // creation, completion) is an echo; a new Primary company, a content change or an inactive stage needs review.
      const ours=Boolean(link.last_outbound_hash && Buffer.from(link.last_outbound_hash).equals(hash));
      const stage=f.stage,pipelineMoved=project.archived || project.properties.hs_pipeline!==(config.projectPipelineId ?? "");
      if(!ours && projectInputsChanged(prior,project).length) review("remote_changed_after_acceptance");
      else if(!ours && (pipelineMoved || !stage || stage==="On Hold" || stage==="Cancelled" || (stage==="Completed" && hubspotProjectStageName(prior.properties?.hs_pipeline_stage)!=="Completed")))
        review("external_stage_changed");
    } else if(!requestId) {
      if(state==="pending_review") {/* a legacy Ticket intake waits for a person */}
      else if(f.scope==="intake" && f.admissible) {
        if(await legacyTicketIntake(c,conn.id,project.ticketIds)) review("legacy_ticket_intake");
        else {requestId=await createProjectRequest(c,f,time);state="synced";client=f.client;baseRevision=1;basePlan=0}
      } else {state="staging";client=null}
    } else if(!request) {
      review("local_request_missing");
    } else if(f.scope!=="intake" || !f.admissible || f.client!==request.client_id || f.sales!==request.sales_email) {
      review(f.scope!=="intake" ? "external_stage_changed" : "ownership_changed");
    } else {
      const changed=projectInputsChanged(prior,project);
      if(changed.length) {
        // §3.1 item 4: only an untouched request is revised; a PM planning save since the last sync goes to review.
        if(request.status!=="submitted" || request.project_id || state==="pending_review" ||
          Number(request.revision)!==Number(baseRevision) || Number(request.plan_version)!==Number(basePlan)) review("remote_changed_after_planning");
        else {
          const revised=await reviseProjectRequest(c,request,f,changed,time);
          baseRevision=revised.revision;basePlan=revised.planVersion;
        }
      }
    }
    // A review with no remaining reason (a corrected company, a Project readable again) returns to normal sync.
    if(state==="pending_review" && !f.flags.some(flag=>stickyFlags.has(flag)) && (link.project_id || (requestId && f.scope==="intake"))) {state="synced";conflict=null}
    const flagsJson=JSON.stringify([...new Set(f.flags)]);
    // Nothing changed (a reviewed or staged link re-evaluated to the same result): no write, no revision churn.
    if(state===link.sync_state && archiveUnchanged && !nameGained && flagsJson===link.intake_flags_json && client===(link.client_id??null) && requestId===(link.request_id??null) &&
      Number(link.remote_modified_ms)===mtime && link.inbound_sync_hash && Buffer.from(link.inbound_sync_hash).equals(hash) &&
      baseRevision===(link.base_request_revision??null) && basePlan===(link.base_plan_version??null)) return "ignored_echo";
    one(await hsWrite(c,psql.P03,client,requestId,state,snapshot,conflict?JSON.stringify(conflict):null,flagsJson,hash,mtime,baseRevision,basePlan,link.id,link.revision));
    if(requestId && !link.request_id && !link.confirmed_company_id && project.primaryCompanyId) one(await hsWrite(c,psql.P56,project.primaryCompanyId,link.id));
    return state==="pending_review" ? "conflict" : state==="staging" ? "staged" : "applied";
  });
}
/** Spec §9.11 (S2): Tickets of the HubSpot Project that are neither linked to this AIGC project nor knowingly released by
 * the PM. While any remain, AIGC creates no Ticket for the project, so a manual Ticket is never duplicated. */
export async function pendingProjectTickets(c:NativeReader,projectLink:RowDataPacket,liveMembers?:string[]) {
  const members:unknown=liveMembers ?? JSON.parse(String(projectLink.raw_snapshot_json)).ticketIds;
  if(!Array.isArray(members) || !members.length || !projectLink.project_id) return [];
  const linked=new Set([...(await hsRows(c,psql.P32,projectLink.project_id)),...(await hsRows(c,psql.P49,projectLink.project_id))].map(row=>String(row.external_object_id)));
  const released=new Set(JSON.parse(String(projectLink.released_ticket_ids || "[]")) as string[]);
  return members.map(String).filter(id=>!linked.has(id) && !released.has(id));
}
/** Cursor CAS for the Project search phase. */
export async function advanceProjectCursor(c:PoolConnection,config:HubSpotConfig,owner:string,previous:string,next:string) {
  const {conn,now}=await ownedConnection(c,config,owner);
  if(String(conn.project_cursor_json)!==previous) throw Error("HubSpot Project cursor changed");
  one(await hsWrite(c,psql.P04,next,conn.id,owner,now));
}
