import type { NativeReader } from "./database";
import { randomUUID } from "node:crypto";
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { hubspotSql as sql } from "./hubspot-sql.ts";
import { reworkReasons, hubspotStageIds, canCloseHubSpotStage, describeHubSpotTicket, hashHubSpotProperties, hubspotProjectReviewFlags, hubspotProjectStageName, hubspotPropertyNames, hubspotStageName, hubspotTicketOverflowFlag, mapHubSpotLanguage } from "../lib/hubspot-contract.ts";
import { hubspotProjectSql as psql, ticketUpdateStages, ticketWriteBlockers } from "./hubspot-project-sql.ts";
import { hubspotProjectScope, scopeUnavailable } from "./hubspot-project-scope.ts";
import { deleteLinkOperations } from "./hubspot-link-operations.ts";
export interface HubSpotConfig {
  portalId:string;pipelineId:string;timeZone:string;
  companyClients:Readonly<Record<string,string>>;ownerEmails:Readonly<Record<string,string>>;
  integrationSourceId?:string;createEnabled?:boolean;uniqueRequestPropertyVerified?:boolean;noteEnabled?:boolean;workbenchOrigin?:string;
  /** D-SYNC-1 §9.3: "project" makes HubSpot Projects the intake unit; Tickets then never create requests. */
  intakeUnit?:"ticket"|"project";projectPipelineId?:string;
  /** Many-to-one Spec §5 (HUBSPOT_PROJECT_INTAKE_MODE): "request" turns an admissible HubSpot Project into a request for the
   * PM pool (the behaviour before the Spec, kept for a rollback); "ledger" only records the Project and never makes a request. */
  projectIntakeMode?:"request"|"ledger";
  /** Many-to-one Spec §12 (HUBSPOT_SHARED_BINDING_ENABLED): whether AIGC projects may be newly linked to a HubSpot Project.
   * Off: no new link is made; existing links are still read, synced, reviewed and can be taken off. */
  sharedBindingEnabled?:boolean;
  sharedTicketEnabled?:boolean;
  ticketUpdateEnabled?:boolean;
  reworkWriteEnabled?:boolean;
  /** D-SYNC-1 §9.11: Project completion writeback and Deseret Project creation, each off unless explicitly enabled. */
  projectCompleteEnabled?:boolean;manualCloseEnabled?:boolean;deseretProjectEnabled?:boolean;uniqueProjectPropertyVerified?:boolean;
  deseretCompanyId?:string;deseretDealId?:string;deseretClientId?:string;
  /** Intake scope, first discovery only (spec §9.17): UAT allowlist of HubSpot Project IDs (HUBSPOT_INTAKE_PROJECT_ALLOWLIST) and
   * the go-live cut-off on a Project's create time (HUBSPOT_PROJECT_INTAKE_SINCE, epoch ms). Links already stored keep syncing. */
  intakeProjectAllowlist?:readonly string[];projectIntakeSince?:number;
  /** UAT guard (HUBSPOT_WRITE_PROJECT_ALLOWLIST): when set, outbound writes only for links of these local AIGC projects. */
  writeProjectAllowlist?:readonly string[];
  /** HubSpot companies shared by unrelated customers (HUBSPOT_SHARED_COMPANIES, e.g. "Individual"): never remembered. */
  sharedCompanies?:readonly string[];
  /** Companies whose mapping comes from the environment; mergeStoredCompanyClients adds stored ones to companyClients. */
  envCompanyIds?:readonly string[];
  /** Per customer, the stored company explicitly chosen as the target of AIGC-originated Tickets. */
  outboundPrimary?:Readonly<Record<string,string>>;
}
/** Many-to-one Spec §5: HubSpot Projects are only recorded; a request is never made from one. */
export const ledgerIntake=(config:HubSpotConfig)=>config.intakeUnit==="project" && config.projectIntakeMode==="ledger";
/** Many-to-one Spec §12: the environment switch of one outbound operation. While it is off nothing new is queued, work not
 * yet sent waits with FEATURE_DISABLED (and goes on by itself once the switch is back), and work already sent is still
 * reconciled by reading. Closing a Ticket has no switch here: it follows the connection's milestone mask. */
export function featureEnabled(config:HubSpotConfig,operation:string) {
  if(operation==="update") return config.ticketUpdateEnabled===true;
  if(operation==="create") return config.createEnabled===true && config.uniqueRequestPropertyVerified===true;
  // The same five settings that let a Deseret book be queued (enqueueDeseretProjects).
  if(operation==="project_create") return Boolean(config.deseretProjectEnabled && config.uniqueProjectPropertyVerified && config.deseretCompanyId && config.deseretDealId && config.deseretClientId);
  if(operation==="project_complete") return config.projectCompleteEnabled===true;
  return true;
}
export interface HubSpotHistoryEntry {value:string|null;timestamp:string;sourceType:string;sourceId:string}
export interface HubSpotTicket {
  id:string;portalId:string;archived:boolean;properties:Record<string,string|null>;primaryCompanyId:string|null;
  /** HubSpot Projects (0-970) this Ticket is associated with; undefined when not read. */
  projectIds?:string[];
  /** Only stored on a verified outbound update. safeTicket strips any untrusted input. */
  localRework?:boolean;
  propertiesWithHistory?:Record<string,HubSpotHistoryEntry[]>;
}
export interface HubSpotDatabase {transaction<T>(work:(c:PoolConnection)=>Promise<T>):Promise<T>}
type Bind=string|number|Buffer|null;
export async function hsRows(c:NativeReader,statement:string,...values:Bind[]) {
  return (await c.execute<RowDataPacket[]>(statement,values))[0];
}
export async function hsWrite(c:PoolConnection,statement:string,...values:Bind[]) {
  return (await c.execute<ResultSetHeader>(statement,values))[0];
}
export function one(header:ResultSetHeader) {
  if(header.affectedRows!==1) throw Object.assign(Error("HubSpot version changed"),{status:409});
}
export async function hsNow(c:PoolConnection) {return Number((await hsRows(c,sql.K01))[0].now_ms)}
export async function hsConnection(c:PoolConnection,config:HubSpotConfig) {
  const [row]=await hsRows(c,sql.C01);
  if(!row || row.portal_id!==config.portalId || row.pipeline_id!==config.pipelineId) throw Object.assign(Error("HubSpot connection identity mismatch"),{status:503});
  return row;
}
export async function ownedConnection(c:PoolConnection,config:HubSpotConfig,owner:string) {
  const conn=await hsConnection(c,config),now=await hsNow(c);
  if(conn.mode==="off" || conn.lease_owner!==owner || Number(conn.lease_until_ms)<=now) throw Object.assign(Error("HubSpot lease expired"),{status:409});
  return {conn,now};
}
export async function hsAudit(c:PoolConnection,action:string,subject:string,details:string,at:string) {
  await hsWrite(c,"INSERT INTO audit_logs (action,actor_email,subject,details,created_at) VALUES (?,'hubspot:ticket',?,?,?)",action,subject,details,at);
}
export function validHubSpotId(id:unknown):id is string {return typeof id==="string" && /^[1-9]\d{0,254}$/.test(id)}
export function ticketIds(ticket:HubSpotTicket) {
  const ids=[ticket.id,...(ticket.properties.hs_merged_object_ids||"").split(";").map(s=>s.trim()).filter(Boolean)];
  if(ids.length>256 || !ids.every(validHubSpotId)) throw Error("Invalid HubSpot aliases");
  return [...new Set(ids)];
}
export function dateInstant(raw:unknown) {
  if(typeof raw!=="string" || !raw) return NaN;
  if(/^\d{13}$/.test(raw)) return Number(raw);
  const match=/^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(raw);
  if(!match) return NaN;
  const day=Date.parse(match[1]);
  return Number.isFinite(day) && new Date(day).toISOString().slice(0,10)===match[1] ? Date.parse(raw):NaN;
}
export function calendarDay(raw:string|null|undefined,zone:string) {
  const ms=dateInstant(raw);
  if(!Number.isFinite(ms)) return null;
  if(raw?.length===10) return raw;
  const parts=new Intl.DateTimeFormat("en-CA",{timeZone:zone,year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(ms);
  return ["year","month","day"].map(k=>parts.find(p=>p.type===k)!.value).join("-");
}
function mapValue(mapping:Readonly<Record<string,string>>,key:string|null|undefined) {
  return key && Object.hasOwn(mapping,key) ? mapping[key]:null;
}
export function intakeFields(ticket:HubSpotTicket,config:HubSpotConfig,now:number) {
  const p=ticket.properties,flags:string[]=[],language=mapHubSpotLanguage(p.aigc_language??""),due=calendarDay(p.target_completion_date,config.timeZone);
  if(language.flag) flags.push(language.flag);
  if(!language.code && !p.aigc_language) flags.push("missing_language");
  if(!due) flags.push("missing_due_date");
  if(due && due<calendarDay(new Date(now).toISOString(),config.timeZone)!) flags.push("past_due_date");
  const q=p.planned_video_quantity;
  if(q==null || q==="" || Number(q)===0) flags.push("missing_quantity");
  else if(!/^\d+$/.test(q) || Number(q)>30) flags.push("invalid_quantity");
  const stage=hubspotStageName(p.hs_pipeline_stage??"");
  if(!stage) flags.push("unknown_stage");
  if(stage==="On Hold") flags.push("external_hold");
  if(stage==="Rework") flags.push("external_rework");
  return {flags,stage,due,language:language.code,title:p.subject||`Ticket ${ticket.id}`,requirements:describeHubSpotTicket(p).text,
    client:mapValue(config.companyClients,ticket.primaryCompanyId),owner:mapValue(config.ownerEmails,p.hubspot_owner_id)};
}
const scopeLock="SELECT 1 AS locked FROM business_deletion_locks WHERE scope_id=? OR scope_id=? LIMIT 1 FOR UPDATE";
const liveSales="SELECT email FROM accounts WHERE email=? AND access_group='client' AND status='active' AND must_change_password=0 AND NOT EXISTS (SELECT 1 FROM account_permissions d WHERE d.account_email=accounts.email AND d.permission_key='requests.create' AND d.allowed=0) FOR UPDATE";
const reviewPm="SELECT account.email FROM accounts account WHERE account.access_group='project' AND account.status='active' AND account.must_change_password=0 AND NOT EXISTS (SELECT 1 FROM account_permissions denied WHERE denied.account_email=account.email AND denied.permission_key='projects.manage' AND denied.allowed=0) ORDER BY account.last_sign_in DESC,account.email LIMIT 1";
const notifyPm="INSERT INTO notifications(id,recipient_email,type,title_zh,title_en,body_zh,body_en,target_type,target_id,is_read,created_at,actor_email,actor_name,actor_role,event_action) VALUES(?,?,'project_request','新项目需求待受理','New project request','请核对 HubSpot 工单。','Review the incoming HubSpot ticket.','request',?,0,?,'hubspot:ticket','HubSpot','integration','project_request.submitted')";
export async function carryHubSpotDocuments(c:PoolConnection,requestId:string,oldRevision:number,newRevision:number,time:string) {
  for(const doc of await hsRows(c,sql.B05,requestId,oldRevision))
    one(await hsWrite(c,sql.B09,randomUUID(),newRevision,time,doc.id,requestId,oldRevision));
}
export function requestSnapshot(row:RowDataPacket|undefined) {
  if(!row) return null;
  return Object.fromEntries(["title","requirements","due_date","language_codes","videos_json","revision","plan_version"].map(key=>[key,row[key]]));
}
export function safeTicket(ticket:HubSpotTicket) {
  const keys=[...hubspotPropertyNames,"hs_lastmodifieddate","hs_merged_object_ids","createdate","aigc_origin_key"];
  const properties=Object.fromEntries(keys.filter(k=>Object.hasOwn(ticket.properties,k)).map(k=>[k,ticket.properties[k]]));
  return {id:ticket.id,portalId:ticket.portalId,archived:ticket.archived,primaryCompanyId:ticket.primaryCompanyId,...(ticket.projectIds?{projectIds:[...ticket.projectIds]}:{}),properties};
}
/** D-SYNC-1 round 4: a Ticket snapshot still belongs to this link's customer and, when its project is bound to a HubSpot
 * Project, to that Project. Unknown association (not read) never counts as a match. */
export async function ticketInLinkScope(c:PoolConnection,config:HubSpotConfig,link:RowDataPacket,ticket:{primaryCompanyId?:string|null;projectIds?:string[]},onConflict=scopeUnavailable) {
  const scope=link.project_id ? await hubspotProjectScope(c,link.project_id,{lock:true}).catch(onConflict) : null;
  if(scope===false) return false;
  const projectLink=scope?.projectLink;
  // Plan v2 §4.1: a Project completed in AIGC authorizes its confirmed company for its own Tickets.
  if(!companyForLink(config,projectLink,ticket.primaryCompanyId,link.client_id)) return false;
  if(!link.project_id) return true;
  return !projectLink?.external_project_id || (Array.isArray(ticket.projectIds) && ticket.projectIds.includes(String(projectLink.external_project_id)));
}
const currentState=(state:string,head:unknown)=>(state==="synced" || state==="outbox_pending") ? (head==null ? "synced":"outbox_pending"):state;
export async function updateHubSpotLink(c:PoolConnection,link:RowDataPacket,patch:Record<string,Bind>) {
  const n={...link,...patch};
  one(await hsWrite(c,sql.L06,n.external_object_id,n.hs_merged_object_ids,n.client_id,n.request_id,n.project_id,n.language_project_id,currentState(n.sync_state,link.head_sequence_no),n.external_due_date,n.raw_snapshot_json,n.conflict_snapshot_json,n.intake_flags_json,n.inbound_sync_hash,n.last_outbound_hash,n.remote_modified_ms,n.base_request_revision,n.base_plan_version,link.id,link.revision));
}
export async function resumeQueuedJobsAfterReview(c:PoolConnection,linkId:string,expectedRevision:number,reviewedTicket?:HubSpotTicket,previousRevision?:number) {
  // An automatic snapshot upgrade can only carry forward jobs valid immediately before it.
  const eligible=previousRevision===undefined ? "state IN ('pending','retry')" : "state IN ('pending','retry','running') AND expected_revision=?";
  const jobs=await hsRows(c,`SELECT sequence_no,operation,payload_json FROM hubspot_sync_jobs WHERE link_id=? AND dispatched_ms IS NULL AND ${eligible} ORDER BY sequence_no FOR UPDATE`,linkId,...(previousRevision===undefined?[]:[previousRevision]));
  const snapshot=reviewedTicket ? safeTicket(reviewedTicket) : undefined;
  for(const job of jobs) {
    let payloadJson=String(job.payload_json);
    if(snapshot && job.operation!=="create") {
      const payload=JSON.parse(payloadJson) as Record<string,unknown>;
      payload.before=snapshot;
      payloadJson=JSON.stringify(payload);
    }
    one(await hsWrite(c,"UPDATE hubspot_sync_jobs SET expected_revision=?,payload_json=? WHERE sequence_no=? AND link_id=? AND dispatched_ms IS NULL AND state IN ('pending','retry','running')",expectedRevision,payloadJson,job.sequence_no,linkId));
  }
}
export async function lockTicketAliases(c:PoolConnection,connectionId:string,ids:string[]) {
  const owners=new Set<string>();
  let tombstone=false;
  for(const id of ids) {
    if((await hsRows(c,sql.T01,id)).length) tombstone=true;
    const [a]=await hsRows(c,sql.L01,connectionId,"ticket",id);
    if(a) owners.add(a.link_id);
  }
  const links:RowDataPacket[]=[];
  for(const id of [...owners].sort()) {
    const [link]=await hsRows(c,sql.L02,id);
    if(!link || link.connection_id!==connectionId) throw Error("HubSpot alias ownership mismatch");
    links.push(link);
  }
  return {links,tombstone};
}
export async function persistTicketAliases(c:PoolConnection,conn:string,linkId:string,ids:string[],old:RowDataPacket[]) {
  for(const a of old) if(a.alias_kind==="primary" && a.external_object_id!==ids[0]) one(await hsWrite(c,sql.A02,"merged",a.id,linkId,"primary"));
  for(const id of ids) {
    const a=old.find(o=>o.external_object_id===id),kind=id===ids[0]?"primary":"merged";
    if(!a) one(await hsWrite(c,sql.A01,randomUUID(),conn,id,linkId,kind));
    else if(kind==="primary" && a.alias_kind!=="primary") one(await hsWrite(c,sql.A02,kind,a.id,linkId,a.alias_kind));
  }
}
export async function advanceHubSpotHead(c:PoolConnection,link:RowDataPacket,state=String(link.sync_state)) {
  const lowerBound = link.head_sequence_no == null ? "0" : (BigInt(link.head_sequence_no) - BigInt(1)).toString();
  const [next]=await hsRows(c,sql.J12,link.id,lowerBound),head=next?.sequence_no??null;
  one(await hsWrite(c,sql.L11,head,currentState(state,head),link.id,link.head_sequence_no));
}
export async function freezeHubSpotJobs(c:PoolConnection,link:RowDataPacket,state:string) {
  await hsWrite(c,sql.J06,link.id); await hsWrite(c,sql.J09,link.id);
  await advanceHubSpotHead(c,link,state);
}
/** Many-to-one Spec §5/§6.2: take AIGC projects off a shared HubSpot Project. `leaving` are their link rows, `all` every
 * link row of that ledger row; both are locked by the caller after the ledger row. When the last link goes, the ledger row
 * becomes an unlinked one again (customer, company, baseline, review reasons and any unsent Project write cleared), unless a
 * sent Project write is still unresolved: its record would be lost, so that is refused. */
export async function releaseProjectBindings(c:PoolConnection,link:RowDataPacket,leaving:readonly RowDataPacket[],all:readonly RowDataPacket[],commit=true) {
  const last=leaving.length===all.length;
  if(last && link.op_dispatched_ms!=null && link.op_state!=="applied")
    throw Object.assign(Error("Reconcile the dispatched HubSpot Project write before removing its last linked project"),{status:409});
  if(!commit) return last;
  for(const binding of leaving) one(await hsWrite(c,psql.P76,binding.project_id,binding.revision));
  if(last) {
    const flags=(JSON.parse(String(link.intake_flags_json || "[]")) as string[]).filter(flag=>!hubspotProjectReviewFlags.has(flag));
    one(await hsWrite(c,psql.P77,JSON.stringify(flags),link.id,link.revision));
  // The row keeps everything but its revision, which moves with every change of the linked set.
  } else if(leaving.length) one(await hsWrite(c,psql.P81,link.id,link.revision));
  return last;
}
/** Business lifecycle (spec §4 recycle/delete): Project links keep their external ID as a re-import guard, never their local references.
 * Called by applyHubSpotLifecycle after it has verified that the 0015 table exists; `bindings` says whether the 0020 table
 * (links of several AIGC projects to one HubSpot Project) exists too. */
export async function applyHubSpotProjectLifecycle(c:PoolConnection,scope:{clientId?:string,requestId?:string,projectId?:string},action:"pause"|"prepare_delete"|"delete",time=new Date().toISOString(),bindings=false) {
  const own=new Set((await hsRows(c,psql.P05,scope.clientId??null,scope.requestId??null,scope.projectId??null)).map(row=>String(row.id)));
  // A project linked to a shared HubSpot Project is not named on the ledger row. Ledger rows are locked before link rows (the
  // order of hubspotProjectScope), so the link is first read without a lock, only to learn which ledger row to lock.
  const [hint]=bindings && scope.projectId ? await hsRows(c,psql.P69,scope.projectId) : [];
  const locked=new Map<string,RowDataPacket>();
  for(const id of [...new Set([...own,...(hint ? [String(hint.project_link_id)] : [])])].sort()) {
    const [link]=await hsRows(c,psql.P06,id);
    if(link) locked.set(id,link);
  }
  // The project's link as it is now, whatever the unlocked read said: that read can be older than a link another session
  // committed, or still show one that is gone. If the link is on a ledger row not locked yet, that row is locked after it;
  // at worst MySQL reports a deadlock, never a wrong result.
  const [current]=bindings && scope.projectId ? await hsRows(c,psql.P70,scope.projectId) : [];
  if(current && !locked.has(String(current.project_link_id))) {
    const [link]=await hsRows(c,psql.P06,current.project_link_id);
    if(link) locked.set(String(link.id),link);
  }
  for(const [id,link] of locked) {
    if(link.binding_model==="shared") {
      if(!bindings) throw new Error("Incomplete HubSpot 0020 schema for business lifecycle");
      // Many-to-one Spec §5. Customer scope: the customer's whole shared Project pauses, and goes with the customer.
      // Project scope: only that project's link goes; the other linked projects and the ledger row stay as they are.
      const all=await hsRows(c,psql.P74,link.id);
      const whole=Boolean(scope.clientId) && link.client_id===scope.clientId;
      const leaving=whole ? all : all.filter(binding=>binding.project_id===scope.projectId);
      const pause=async()=>{if(link.sync_state!=="paused_recycled") one(await hsWrite(c,psql.P07,link.client_id,null,null,"paused_recycled",link.id,link.revision))};
      if(action==="pause") {if(whole) await pause();continue;}
      if(!whole && !leaving.length) continue;
      await releaseProjectBindings(c,link,leaving,all,action==="delete");
      if(action==="prepare_delete" && whole) await pause();
      continue;
    }
    // A ledger row reached only through the project's link, and no longer shared: the link is gone (the unlocked read was
    // older), and the row has nothing to do with this project any more.
    if(!own.has(id)) continue;
    // Review #10: a dispatched Project write must be reconciled first; unsent work is frozen by the paused state.
    if(action!=="pause" && link.op_dispatched_ms!=null && link.op_state!=="applied")
      throw Object.assign(Error("Reconcile the dispatched HubSpot Project write before deletion"),{status:409});
    if(action==="delete" && !link.external_project_id) one(await hsWrite(c,psql.P28,link.id,link.revision));
    else if(action==="delete") one(await hsWrite(c,psql.P33,time,link.id,link.revision));
    else if(link.sync_state!=="paused_recycled") one(await hsWrite(c,psql.P07,link.client_id,link.request_id,link.project_id,"paused_recycled",link.id,link.revision));
  }
}
export async function applyHubSpotLifecycle(c:PoolConnection,scope:{clientId?:string,requestId?:string,projectId?:string,taskIds?:ReadonlySet<string>},action:"pause"|"prepare_delete"|"delete",time:string) {
  // Historical schemas also run this hook. Use the text protocol so the schema
  // probe does not allocate a prepared statement on every pooled connection.
  const [tables] = await c.query<RowDataPacket[]>(`SELECT TABLE_NAME AS name,TABLE_TYPE AS kind FROM information_schema.TABLES
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('hubspot_connections','hubspot_object_links','hubspot_project_links','hubspot_company_clients','hubspot_project_bindings','hubspot_link_operations')`);
  if (tables.length === 0) return;
  const base = (name:string) => tables.some(table => table.name === name && table.kind === "BASE TABLE");
  if (!base("hubspot_connections") || !base("hubspot_object_links") || tables.some(table => table.kind !== "BASE TABLE"))
    throw new Error("Incomplete HubSpot 0014 schema for business lifecycle");
  // 0020's table belongs to the ledger table: without it the links could not be cleaned up, and that is never skipped.
  if (base("hubspot_project_bindings") && !base("hubspot_project_links")) throw new Error("Incomplete HubSpot 0020 schema for business lifecycle");
  await hsRows(c,sql.C01);
  // 0015 (D-SYNC-1): Project links follow the same pause/delete scope; their Ticket links are handled below.
  // 0020: links of several AIGC projects to one HubSpot Project follow the project and the customer they belong to.
  if (base("hubspot_project_links") && !scope.taskIds) await applyHubSpotProjectLifecycle(c,scope,action,time,base("hubspot_project_bindings"));
  // 0022 (many-to-one design §6.5): attempts to link a project go with the project, or the customer, deleted for good; an
  // open attempt the project is part of is voided whole first. Deleting videos or language versions, pausing and recycling
  // leave them as they are.
  if (base("hubspot_link_operations") && action==="delete" && !scope.taskIds && !scope.requestId && (scope.projectId || scope.clientId))
    await deleteLinkOperations(c,scope.projectId ? {projectId:scope.projectId} : {clientId:scope.clientId},Date.parse(time));
  // 0018: a permanently deleted customer takes its remembered HubSpot companies with it (plan v2 §5).
  if (base("hubspot_company_clients") && action==="delete" && scope.clientId && !scope.requestId && !scope.projectId) await hsWrite(c,psql.P55,scope.clientId);
  for(const ref of await hsRows(c,sql.L07,scope.clientId??null,scope.requestId??null,scope.projectId??null)) {
    const [link]=await hsRows(c,sql.L02,ref.id);
    if(scope.taskIds && link.language_project_id && !scope.taskIds.has(link.language_project_id))continue;
    if(action==="pause" && link.sync_state==="history_only")continue;
    if(scope.taskIds && !link.language_project_id){
      if(action==="prepare_delete"){
        if(link.sync_state!=="history_only")await freezeHubSpotJobs(c,link,"pending_review");
        if((await hsRows(c,sql.J10,link.id)).length)throw Object.assign(Error("Reconcile the whole-project Ticket before changing its scope"),{status:409});
      }
      continue;
    }
    await freezeHubSpotJobs(c,link,"paused_recycled");
    if(action==="pause") continue;
    if((await hsRows(c,sql.J10,link.id)).length) throw Object.assign(Error("Reconcile dispatched HubSpot work before deletion"),{status:409});
    if(action==="prepare_delete")continue;
    for(const alias of await hsRows(c,sql.A03,link.id)) {
      await hsWrite(c,sql.T02,alias.external_object_id,time);
      await hsWrite(c,sql.E05,link.connection_id,alias.external_object_id);
    }
    await hsWrite(c,sql.J07,link.id); await hsWrite(c,sql.A04,link.id);
    one(await hsWrite(c,sql.L08,link.id,link.revision));
  }
}

export async function verifiedIntake(c:PoolConnection,ticket:HubSpotTicket,config:HubSpotConfig,now:number) {
  const f=intakeFields(ticket,config,now);
  const [client]=f.client ? await hsRows(c,sql.B06,f.client):[];
  const [sales]=f.owner ? await hsRows(c,liveSales,f.owner):[];
  if(!client) {f.flags.push("missing_company");f.client=null}
  if(!sales || (client && client.owner_email!==f.owner)) {f.flags.push("missing_owner");f.owner=null}
  return f;
}
const inputKeys=["subject","content","aigc_language","aigc_video_duration","aigc_video_style","planned_video_quantity","target_completion_date","aigc_start_date","hs_ticket_priority","hubspot_owner_id"] as const;
export function changedInputs(a:HubSpotTicket|undefined,b:HubSpotTicket) {
  return inputKeys.filter(k=>!a || Object.hasOwn(a.properties,k)!==Object.hasOwn(b.properties,k) || a.properties[k]!==b.properties[k]);
}
export async function reviseFromHubSpot(c:PoolConnection,request:RowDataPacket,ticket:HubSpotTicket,config:HubSpotConfig,nowMs:number,priorTicket?:HubSpotTicket) {
  const f=await verifiedIntake(c,ticket,config,nowMs);
  if(!f.client || !f.owner || !f.due || !f.language || f.client!==request.client_id || f.owner!==request.sales_email || request.project_id || request.status!=="submitted") throw Object.assign(Error("HubSpot intake requires review"),{status:409});
  const old=Number(request.revision),rev=old+1,now=new Date(nowMs).toISOString(),changed=changedInputs(priorTicket,ticket);
  const originalPlan=JSON.parse(request.planning_json || "{}");
  const plan={...originalPlan};
  // The existing review model binds all analysis decisions to one token. A content change invalidates that token as a unit.
  if(changed.length && Object.hasOwn(plan,"analysisToken")) { delete plan.analysisToken; delete plan.decisions }
  if(changed.includes("target_completion_date") && plan.projectDueDate===request.due_date) delete plan.projectDueDate;
  if(Object.hasOwn(plan,"requestRevision")) plan.requestRevision=rev;
  const planChanged=JSON.stringify(plan)!==JSON.stringify(originalPlan);
  const language=priorTicket && !changed.includes("aigc_language") ? request.language_codes:JSON.stringify([f.language]);
  const titleZh=f.title===request.title ? request.title_zh:null,titleEn=f.title===request.title ? request.title_en:null;
  const values:Bind[]=[f.title,titleZh,titleEn,language,request.videos_json,f.requirements,f.due];
  one(await hsWrite(c,sql.B03,...values,JSON.stringify(plan),Number(planChanged),now,request.id,old,request.plan_version,request.recycle_revision));
  one(await hsWrite(c,sql.B04,randomUUID(),request.id,rev,...values,describeHubSpotTicket(ticket.properties).source,now));
  await carryHubSpotDocuments(c,request.id,old,rev,now);
  await hsAudit(c,"hubspot.request_revised",request.id,JSON.stringify({revision:rev}),now);
  return {revision:rev,planVersion:Number(request.plan_version)+Number(planChanged)};
}
const newTicketFields=["rework_count","rework_completion_date"];
function legacySnapshot(prior:HubSpotTicket) {
  return !newTicketFields.some(key=>Object.hasOwn(prior.properties,key));
}
// Values that predate the old snapshot are a baseline, but a newer edit is evidence of a change.
function newFieldsChangedSince(current:HubSpotTicket,since:number) {
  return newTicketFields.some(key=>current.propertiesWithHistory?.[key]?.some(e=>!(dateInstant(e.timestamp)<=since)));
}
export async function matchesLegacyInbound(link:RowDataPacket,prior:HubSpotTicket,current:HubSpotTicket) {
  return Boolean(link.inbound_sync_hash && legacySnapshot(prior) && !newFieldsChangedSince(current,Number(link.remote_modified_ms)) &&
    Buffer.from(await hashHubSpotProperties(current.properties,1),"hex").equals(link.inbound_sync_hash));
}
export async function sameTicketProperties(prior:HubSpotTicket,current:HubSpotTicket) {
  const p=prior.properties;
  const version=legacySnapshot(prior)?1:2;
  if(version===1 && newFieldsChangedSince(current,dateInstant(p.hs_lastmodifieddate))) return false;
  return await hashHubSpotProperties(p,version)===await hashHubSpotProperties(current.properties,version);
}
export function localReworkEcho(prior:HubSpotTicket|undefined,current:HubSpotTicket) {
  if(!prior?.localRework || prior.id!==current.id || prior.properties.hs_pipeline_stage!==hubspotStageIds.Rework ||
    current.properties.hs_pipeline_stage!==hubspotStageIds.Rework) return false;
  const since=dateInstant(prior.properties.hs_lastmodifieddate);
  // A manual move away and back is external even if all final property values match.
  const history=current.propertiesWithHistory?.hs_pipeline_stage;
  if(!Number.isFinite(since)) return false;
  if(!history?.length) return dateInstant(current.properties.hs_lastmodifieddate)===since;
  return history.every(e=>dateInstant(e.timestamp)<=since);
}
export async function workflowEcho(prior:HubSpotTicket,current:HubSpotTicket) {
  if(!localReworkEcho(prior,current) || prior.properties.aigc_rework_required==="true" ||
    current.properties.aigc_rework_required!=="true") return false;
  return await hashHubSpotProperties({...prior.properties,aigc_rework_required:"true"})===await hashHubSpotProperties(current.properties);
}
export async function ingestHubSpotTicket(db:HubSpotDatabase,config:HubSpotConfig,owner:string,ticket:HubSpotTicket) {
  const ids=ticketIds(ticket);
  if(ticket.portalId!==config.portalId) throw Error("Unexpected HubSpot portal");
  const raw:HubSpotTicket=safeTicket(ticket),p=ticket.properties;
  const hash=Buffer.from(await hashHubSpotProperties(p),"hex"),mtime=dateInstant(p.hs_lastmodifieddate);
  if(!Number.isFinite(mtime)) throw Error("Ticket modification time unavailable");
  return db.transaction(async c=>{
    const {conn,now}=await ownedConnection(c,config,owner),time=new Date(now).toISOString();
    const {links,tombstone}=await lockTicketAliases(c,conn.id,ids);
    if(tombstone) return "ignored_tombstone";
    let conflictingOrigin=false;
    // Search/webhooks can discover a successful POST before its readback. Its
    // signed-off local request already exists. Only the sending job or J11 may
    // attach that external identity after validating its unique request key.
    const originKey=p.aigc_origin_key;
    // Recognised whatever the current switch says: a create dispatched earlier must never be taken in as a new Ticket.
    if(typeof originKey==="string" && originKey.length>0 && originKey.length<=255) {
      // D-SYNC-1 §9.11: a task-scoped AIGC Ticket carries the language task ID as its unique key.
      const [ref]=originKey.startsWith("task:") ? await hsRows(c,psql.P15,originKey.slice(5)) : await hsRows(c,sql.L07,null,originKey,null);
      const [origin]=ref ? await hsRows(c,sql.L02,ref.id):[];
      if(origin?.binding_mode==="aigc_origin" && origin.connection_id===conn.id) {
        if(!origin.external_object_id && !links.length) return "ignored_scope";
        if(!links.some(existing=>existing.id===origin.id)) {
          links.push(origin);
          conflictingOrigin=true;
        }
      }
    }
    // Spec §9.17: with an intake scope, a new Ticket is taken in only through a Project already taken in. A Ticket with no
    // Project is taken in only under the cut-off (by its own create time); an unknown association never is.
    if(!links.length && !conflictingOrigin && config.intakeUnit==="project" && intakeScoped(config)) {
      const projects=Array.isArray(ticket.projectIds) ? ticket.projectIds : null;
      let admitted=false;
      if(projects?.length) {for(const id of projects) if(await projectTakenIn(c,conn.id,id)) {admitted=true;break}}
      else if(projects && !config.intakeProjectAllowlist?.length) admitted=dateInstant(p.createdate)>=Number(config.projectIntakeSince);
      if(!admitted) return "ignored_scope";
    }
    if(links.length>1 || conflictingOrigin) {
      for(const l of links) {
        const flags:string[]=JSON.parse(l.intake_flags_json);
        if(!flags.includes("merged_collision")) await updateHubSpotLink(c,l,{sync_state:l.sync_state==="staging"?"staging":"pending_review",intake_flags_json:JSON.stringify([...flags,"merged_collision"])});
      }
      return "conflict";
    }
    let link:RowDataPacket|undefined=links[0];
    const stage=hubspotStageName(p.hs_pipeline_stage??""),mismatch=ticket.archived || p.hs_pipeline!==config.pipelineId || p.service_type!=="video_generation" || stage==="Draft";
    if(!link && (mismatch || stage==="Completed" || !stage)) return "ignored_scope";
    if(link && (link.sync_state==="history_only" || Number(link.remote_modified_ms)>mtime)) return "ignored_scope";
    const oldAliases=link ? await hsRows(c,sql.A03,link.id):[];
    for(const a of oldAliases) if(!ids.includes(a.external_object_id) && (await hsRows(c,sql.T01,a.external_object_id)).length) return "ignored_tombstone";
    const f=await verifiedIntake(c,ticket,config,now);
    const [request]=link?.request_id ? await hsRows(c,sql.B01,link.request_id):[];
    const locked=await hsRows(c,scopeLock,"customer:"+(link?.client_id||f.client||""),"project:"+(link?.project_id||""));
    const [project]=link?.project_id ? await hsRows(c,sql.B07,link.project_id):[];
    // The HubSpot Project link of a project-scoped Ticket, read once: its confirmed company decides ownership (plan v3 §3.3).
    const scope=config.intakeUnit==="project" && link?.project_id ? await hubspotProjectScope(c,link.project_id,{lock:true}).catch(scopeUnavailable) : null;
    if(scope===false) return "ignored_scope";
    const scopeLink=scope?.projectLink;
    // A recycled link resumes only while its company still belongs to its customer (review finding 3: confirmed links too).
    // The Project review needs fresh evidence from every Ticket. Accept a read for that
    // review only, leaving the confirmed company unchanged and the Ticket on ownership hold.
    const movedTogether=link?.sync_state==="paused_recycled" && scope?.bindingModel==="shared" &&
      scopeLink?.sync_state==="pending_review" && scopeLink.client_id===link.client_id && f.client===link.client_id &&
      ticket.primaryCompanyId && JSON.parse(scopeLink.intake_flags_json).includes("ownership_changed") &&
      JSON.parse(scopeLink.raw_snapshot_json).primaryCompanyId===ticket.primaryCompanyId &&
      ticket.projectIds?.includes(String(scopeLink.external_project_id));
    const resumable=scopeLink ? movedTogether || companyForLink(config,scopeLink,ticket.primaryCompanyId,link?.client_id) : Boolean(f.client);
    if(locked.length || (link?.request_id && !request) || (link?.project_id && !project) || (link?.sync_state==="paused_recycled" && !resumable)) {
      if(link && link.sync_state!=="paused_recycled") await freezeHubSpotJobs(c,link,"paused_recycled");
      return "ignored_scope";
    }
    const oldRaw=link ? JSON.parse(link.raw_snapshot_json) as HubSpotTicket:undefined;
    const ours=localReworkEcho(oldRaw,ticket);
    // A failed readback stays under receipt review. A matching dispatch and
    // integration stage history prevent an extra external dispute. Only the
    // full reconciliation proof can set localRework or resume writes.
    let awaitingProof=false;
    if(!ours && stage==="Rework" && link?.head_sequence_no!=null && config.integrationSourceId) {
      const head=String(link.head_sequence_no);
      // A crashed worker may have sent the update but never recorded its readback.
      // J03 cannot reap this lease once the incoming Rework puts the link in review.
      if(link.sync_state==="outbox_pending") await hsWrite(c,sql.J09+" AND sequence_no=? AND lease_until_ms<=?",link.id,head,now);
      const job=(await hsRows(c,sql.J10,link.id)).find(row=>String(row.sequence_no)===head);
      const payload=job?.operation==="update" && job.dispatched_ms!=null && JSON.parse(job.payload_json);
      if(payload?.rework && payload.properties?.hs_pipeline_stage===p.hs_pipeline_stage &&
        payload.before?.id===ticket.id && await matchesRework(ticket,payload.properties)) {
        const changes=ticket.propertiesWithHistory?.hs_pipeline_stage?.filter(e=>dateInstant(e.timestamp)>dateInstant(payload.before.properties.hs_lastmodifieddate) && dateInstant(e.timestamp)>=Number(job!.dispatched_ms))??[];
        awaitingProof=changes.length===1 && changes[0].sourceType==="INTEGRATION" &&
          changes[0].sourceId===config.integrationSourceId && changes[0].value===p.hs_pipeline_stage;
      }
    }
    if(ours) raw.localRework=true;
    if(ours || awaitingProof) {
      f.flags=f.flags.filter(flag=>flag!=="external_rework");
    }
    const json=JSON.stringify(raw);
    const legacy=link && oldRaw?.properties && await matchesLegacyInbound(link,oldRaw,ticket);
    const workflow=oldRaw && await workflowEcho(oldRaw,ticket);
    const upgrade=Boolean((legacy || workflow) && link?.last_outbound_hash && Buffer.from(link.last_outbound_hash).equals(link.inbound_sync_hash??Buffer.alloc(0)));
    const outbound=upgrade ? hash : link?.last_outbound_hash;
    const priorConflict=link?.conflict_snapshot_json ? JSON.parse(link.conflict_snapshot_json):
      awaitingProof && link?.sync_state==="outbox_pending" ? {writeOnly:true,writeResult:"REMOTE_OUTCOME_UNKNOWN"}:null;
    const existingFlags:string[]=link ? JSON.parse(link.intake_flags_json):[];
    // D-SYNC-1 §9.11: in Project intake mode a Ticket bound to a project is owned by production (or created by AIGC
    // for the PM). Sales ownership and intake fields belong to the HubSpot Project, not to this Ticket.
    const projectScoped=config.intakeUnit==="project" && Boolean(link?.project_id);
    if(projectScoped) f.flags=f.flags.filter(flag=>!["missing_owner","missing_company","missing_language","missing_due_date","missing_quantity","invalid_quantity","past_due_date"].includes(flag));
    const admissible=projectScoped ? Boolean(stage && !mismatch) : Boolean(f.due && f.language && f.owner && f.client && stage && !mismatch);
    // In Project scope a Ticket moved to another company is an ownership change too (round-2 review #1/#2).
    let ownershipChanged=projectScoped ? !companyForLink(config,scopeLink,ticket.primaryCompanyId,link?.client_id) : Boolean(link?.client_id && f.client!==link.client_id || request && request.sales_email!==f.owner);
    if(projectScoped && !ownershipChanged && Array.isArray(ticket.projectIds)) {
      const projectLink=scopeLink;
      if(projectLink?.external_project_id && !ticket.projectIds.includes(String(projectLink.external_project_id))) ownershipChanged=true;
    }
    // Association unknown on this read: an earlier ownership change stays, so moved content is never shown again by default.
    if(projectScoped && !ownershipChanged && !Array.isArray(ticket.projectIds) && existingFlags.includes("ownership_changed")) ownershipChanged=true;
    const diff=changedInputs(oldRaw?.properties ? oldRaw:undefined,ticket);
    let requestId=link?.request_id??null,baseRev=link?.base_request_revision??null,basePlan=link?.base_plan_version??null;
    let state="synced",conflict=priorConflict;
    if(mismatch) state="paused_scope_mismatch";
    else if(!request && !link?.project_id && !admissible) state="staging";
    else if(!admissible || ownershipChanged || (stage==="Rework" && !ours) || !stage || existingFlags.includes("merged_collision")) state="pending_review";
    if(existingFlags.includes("merged_collision")) f.flags.push("merged_collision");
    // D-SYNC-1 §9.3 item 7: in Project intake mode a Ticket never becomes a request. It waits, staged, for its
    // HubSpot Project to be accepted and is then bound to a language task (S2) instead of duplicating the work.
    if(config.intakeUnit==="project" && !mismatch && !request && !link?.project_id && !link?.request_id) {
      state="staging";
      // A Ticket already associated with an accepted HubSpot Project can be bound to one of its language tasks (S2).
      f.flags.push((await hsRows(c,psql.P27,conn.id,ticket.id)).length ? "bind_candidate" : "awaiting_project");
    }
    if((state==="synced" || state==="pending_review" && stage==="Rework" && admissible && !ownershipChanged) && !request && !link?.project_id) {
      if(stage==="Completed") {state="staging";f.flags.push("historical_completion")}
      else {
        requestId=randomUUID();baseRev=1;basePlan=0;
        const [pm]=await hsRows(c,reviewPm),values:Bind[]=[f.title,null,null,JSON.stringify([f.language]),"[]",f.requirements,f.due];
        one(await hsWrite(c,sql.B02,requestId,f.client,f.owner,...values,pm?.email??null,time,time));
        one(await hsWrite(c,sql.B04,randomUUID(),requestId,1,...values,describeHubSpotTicket(p).source,time));
        await hsAudit(c,"hubspot.request_submitted",requestId,JSON.stringify({revision:1}),time);
        if(pm) one(await hsWrite(c,notifyPm,randomUUID(),pm.email,requestId,time));
      }
    }
    if(link && state==="synced" && (request || link.project_id)) {
      if(priorConflict || (link.sync_state==="pending_review" && !existingFlags.includes("external_rework"))) state="pending_review";
      if(diff.length) {
        if(link.project_id || !request || request.status!=="submitted" || request.project_id || link.head_sequence_no!=null ||
          Number(request.revision)!==Number(baseRev) || Number(request.plan_version)!==Number(basePlan) || state==="pending_review") state="pending_review";
        else {
          const revised=await reviseFromHubSpot(c,request,ticket,config,now,oldRaw);
          baseRev=revised.revision;basePlan=revised.planVersion;
        }
      }
      if(stage==="Completed" && !hash.equals(outbound??Buffer.alloc(0))) {state="pending_review";f.flags.push("verify_completion_receipt")}
    }
    // A pending receipt check is cleared only by verifying the receipt (reconcileLink), never by a later read.
    if(link && existingFlags.includes("verify_completion_receipt") && !f.flags.includes("verify_completion_receipt")) {
      f.flags.push("verify_completion_receipt");
      if(state==="synced") state="pending_review";
    }
    // UAT S2-B3: a bind-time "delivered before link" notice stays until a person closes the Ticket in HubSpot.
    if(link?.project_id && existingFlags.includes("delivered_before_link") && stage!=="Completed" && !f.flags.includes("delivered_before_link")) f.flags.push("delivered_before_link");
    if(state==="pending_review") conflict={...priorConflict,base:priorConflict?.base??oldRaw??raw,local:requestSnapshot(request),remote:raw};
    if(ownershipChanged && link?.client_id) f.flags.push("ownership_changed");
    const client=link?.request_id || link?.project_id ? link.client_id:f.client;
    const patch={external_object_id:ticket.id,hs_merged_object_ids:JSON.stringify(ids.slice(1)),client_id:client,request_id:requestId,
      sync_state:state,external_due_date:p.target_completion_date??null,raw_snapshot_json:json,conflict_snapshot_json:conflict?JSON.stringify(conflict):null,
      ...(upgrade?{last_outbound_hash:hash}:{}),intake_flags_json:JSON.stringify(f.flags),inbound_sync_hash:hash,remote_modified_ms:mtime,base_request_revision:baseRev,base_plan_version:basePlan};
    const newLink=!link;
    if(!link) {
      const id=randomUUID();
      one(await hsWrite(c,sql.L05,id,conn.id,ticket.id,client,requestId,null,null,"auto_intake",state,patch.external_due_date,json,patch.intake_flags_json,hash,mtime,baseRev,basePlan));
      [link]=await hsRows(c,sql.L02,id);
    }
    await persistTicketAliases(c,conn.id,link.id,ids,oldAliases);
    const different=Object.entries(patch).some(([k,v])=>Buffer.isBuffer(v) ? !v.equals(link![k]??Buffer.alloc(0)) : k==="sync_state" ? currentState(String(v),link!.head_sequence_no)!==link![k] : link![k]!==v);
    if(different) {
      await updateHubSpotLink(c,link,patch);
      if(link.head_sequence_no!=null && state==="synced" && oldRaw && (workflow || (legacy && Number(link.remote_modified_ms)===mtime))
        && oldRaw.id===ticket.id && oldRaw.primaryCompanyId===ticket.primaryCompanyId &&
        oldRaw.properties.aigc_origin_key===p.aigc_origin_key &&
        JSON.stringify(ticketIds(oldRaw).sort())===JSON.stringify([...ids].sort()) &&
        JSON.stringify(oldRaw.projectIds?.slice().sort())===JSON.stringify(ticket.projectIds?.slice().sort())) {
        await resumeQueuedJobsAfterReview(c,link.id,Number(link.revision)+1,raw,Number(link.revision));
      }
    }
    if(link.head_sequence_no!=null && (mismatch || (stage==="On Hold" && !existingFlags.includes("external_hold")))) await freezeHubSpotJobs(c,link,state);
    if(state==="pending_review") return "conflict";
    if(!newLink && hash.equals(outbound??Buffer.alloc(0)) && !different) return "ignored_echo";
    return mismatch ? "ignored_scope":"applied";
  });
}
export interface HubSpotCompletion {actualCompletionDate:string;acceptanceStatus:"Accepted";acceptanceDate?:string}
export function completionProperties(proof:HubSpotCompletion) {
  if(proof.acceptanceStatus!=="Accepted" || !/^\d{4}-\d{2}-\d{2}$/.test(proof.actualCompletionDate) || !Number.isFinite(dateInstant(proof.actualCompletionDate))) throw Error("Invalid completion receipt");
  if(proof.acceptanceDate && (!/^\d{4}-\d{2}-\d{2}$/.test(proof.acceptanceDate) || !Number.isFinite(dateInstant(proof.acceptanceDate)) || proof.acceptanceDate<proof.actualCompletionDate)) throw Error("Invalid acceptance date");
  return {hs_pipeline_stage:"4243065539",actual_completion_date:proof.actualCompletionDate+"T00:00:00.000Z",acceptance_status:"Accepted",...(proof.acceptanceDate?{acceptance_date:proof.acceptanceDate+"T00:00:00.000Z"}:{})};
}
export function operationAllowed(config:HubSpotConfig,conn:RowDataPacket,link:RowDataPacket,op:string,rework=false) {
  if(conn.mode!=="controlled_bidirectional" || !["synced","outbox_pending"].includes(link.sync_state)) return false;
  if(!writeScopeAllows(config,link.project_id)) return false;
  const flags:string[]=JSON.parse(link.intake_flags_json);
  if(ticketWriteBlockers.some(f=>flags.includes(f))) return false;
  if(op==="create") return config.createEnabled===true && config.uniqueRequestPropertyVerified===true && link.binding_mode==="aigc_origin" && !link.external_object_id;
  const snapshot=JSON.parse(link.raw_snapshot_json),p=snapshot.properties;
  if(!p || p.service_type!=="video_generation" || p.hs_pipeline!==config.pipelineId || !link.external_object_id) return false;
  const ours=snapshot.localRework===true && p.hs_pipeline_stage===hubspotStageIds.Rework;
  if(op==="update" && rework) return featureEnabled(config,op) && config.reworkWriteEnabled===true && Boolean(link.project_id) &&
    (ours || ticketUpdateStages.includes(p.hs_pipeline_stage));
  if(op==="update") return featureEnabled(config,op) && Boolean(link.project_id && link.language_project_id) && ticketUpdateStages.includes(p.hs_pipeline_stage);
  const stage=hubspotStageName(p.hs_pipeline_stage);
  if(!stage || stage==="Draft" || stage==="On Hold" || (stage==="Rework" && (!ours || op!=="patch"))) return false;
  if(op==="note") return config.noteEnabled===true && Boolean(config.workbenchOrigin);
  return op==="patch" && (Number(conn.outbound_milestones)&1)===1 && Boolean(link.project_id) && (ours || canCloseHubSpotStage(p.hs_pipeline_stage) || stage==="Completed");
}
/** Iteration A (2026-12-10): an AIGC-side write to HubSpot wakes the sync at once instead of waiting for the 60-second poll.
 * The sync service registers the waker; hints are coalesced and fire after a short delay so the enclosing transaction has
 * committed (a hint from a rolled-back transaction only costs one ordinary sync round). Kept on globalThis because route
 * bundles and the server can hold separate copies of this module. */
export const HUBSPOT_WAKE_DELAY_MS=1500;
const wakeKey=Symbol.for("lifewood.hubspot.outboundWake");
type WakeStore={waker?:(()=>unknown)|null;timer?:ReturnType<typeof setTimeout>|null};
const wakeStore=():WakeStore=>{const g=globalThis as typeof globalThis & {[wakeKey]?:WakeStore};return g[wakeKey] ??= {}};
export function setHubSpotOutboundWaker(waker:(()=>unknown)|null) {
  const store=wakeStore();store.waker=waker;
  if(!waker && store.timer) {clearTimeout(store.timer);store.timer=null}
}
export function hintHubSpotOutbound() {
  const store=wakeStore();
  if(!store.waker || store.timer) return;
  store.timer=setTimeout(()=>{
    store.timer=null;
    try {void Promise.resolve(store.waker?.()).catch(()=>undefined)} catch {/* a wake failure never affects the business write */}
  },HUBSPOT_WAKE_DELAY_MS);
  store.timer.unref?.();
}
async function enqueue(c:PoolConnection,conn:RowDataPacket,link:RowDataPacket,config:HubSpotConfig,key:string,operation:string,payload:object,priorRows?:RowDataPacket[]) {
  if(!operationAllowed(config,conn,link,operation,"rework" in payload && payload.rework===true)) return null;
  const [prior]=priorRows ?? await hsRows(c,sql.J02,link.id,key);
  const json=JSON.stringify(payload);
  if(prior) {
    // A receipt binds business intent. Later polling and mode changes can
    // legitimately change the stored dispatch preconditions on a repeated call.
    const intent=(value:string)=>{
      const copy=JSON.parse(value);
      delete copy.before;
      delete copy.connectionRevision;
      if(operation==="create" && copy.sharedProjectLinkId) {
        // JSON_SET may reorder the object on MySQL. Compare the original intent independently of dispatch metadata.
        delete copy.target;
        delete copy.delivery;
        return JSON.stringify(copy,Object.keys(copy).sort());
      }
      return JSON.stringify(copy);
    };
    if(prior.operation!==operation || intent(prior.payload_json)!==intent(json)) throw Object.assign(Error("HubSpot receipt changed"),{status:409});
    return Number(prior.sequence_no);
  }
  const job=await hsWrite(c,sql.J01,link.id,key,operation,json,link.revision,await hsNow(c));
  one(job);
  if(link.head_sequence_no==null) one(await hsWrite(c,sql.L11,job.insertId,"outbox_pending",link.id,null));
  hintHubSpotOutbound();
  return job.insertId;
}
/** A Start Date represents a UTC calendar day. An unrecognised nonempty value is never safe to replace. */
export function compareHubSpotStartDate(remote:string|null|undefined,day:string):"empty"|"same"|"differs" {
  if(remote==null || remote==="") return "empty";
  return calendarDay(remote,"UTC")===day ? "same":"differs";
}

/** The complete allowlist for Ticket updates, including the only wire format we send. */
export function validTicketUpdate(properties:unknown):properties is Record<string,string> {
  if(properties && typeof properties==="object" && Object.hasOwn(properties,"rework_count")) {
    const p=properties as Record<string,unknown>;
    const inProgress=p.hs_pipeline_stage===hubspotStageIds.Rework;
    const keys=["hs_pipeline_stage","rework_count","rework_status","rework_reason","rework_notes"];
    if(!inProgress) keys.push("rework_completion_date");
    if(Object.keys(p).length!==keys.length || !keys.every(k=>Object.hasOwn(p,k) && typeof p[k]==="string") ||
      !/^[1-9]\d*$/.test(String(p.rework_count)) || !String(p.rework_reason).split(";").every(r=>reworkReasons.includes(r)) ||
      typeof p.rework_notes!=="string" || !p.rework_notes.trim()) return false;
    if(inProgress) return p.rework_status==="In Rework";
    return p.hs_pipeline_stage===hubspotStageIds["Client Review"] && p.rework_status==="Rework Completed" &&
      validTicketUpdate({aigc_start_date:p.rework_completion_date});
  }
  if(!properties || typeof properties!=="object" || Object.keys(properties).length!==1 || !Object.hasOwn(properties,"aigc_start_date")) return false;
  const value=(properties as Record<string,unknown>).aigc_start_date;
  if(typeof value!=="string" || !/^\d{4}-\d\d-\d\dT00:00:00\.000Z$/.test(value)) return false;
  const instant=Date.parse(value);
  return Number.isFinite(instant) && new Date(instant).toISOString()===value;
}

/** Recompute under the dispatch lock too. The latest PM decision supplies the single
 * reason/notes pair. Completion waits for the last covered language to return. */
export async function ticketRework(c:PoolConnection,config:HubSpotConfig,link:RowDataPacket):Promise<Record<string,string>|null> {
  const rounds=await hsRows(c,`SELECT f.rework_reasons,f.summary,f.rework_completed_at
    FROM language_projects lp JOIN feedback f ON f.language_project_id=lp.id AND f.project_id=lp.project_id
    WHERE lp.project_id=? AND (? IS NULL OR lp.id=?) AND f.rework_number IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM deseret_project_links d WHERE d.id=lp.project_id)
    ORDER BY f.rework_confirmed_at DESC,f.rework_number DESC,f.id DESC FOR UPDATE`,
    link.project_id,link.language_project_id,link.language_project_id);
  if(!rounds.length) return null;
  const fields={rework_count:String(rounds.length),rework_reason:rounds[0].rework_reasons,rework_notes:rounds[0].summary};
  if(rounds.some(row=>!row.rework_completed_at))
    return {...fields,hs_pipeline_stage:hubspotStageIds.Rework,rework_status:"In Rework"};
  const day=calendarDay(rounds.map(row=>String(row.rework_completed_at)).sort().at(-1),config.timeZone);
  return day ? {...fields,hs_pipeline_stage:hubspotStageIds["Client Review"],rework_status:"Rework Completed",
    rework_completion_date:day+"T00:00:00.000Z"} : null;
}
export async function matchesRework(ticket:HubSpotTicket,properties:Record<string,string>) {
  return await hashHubSpotProperties(ticket.properties)===await hashHubSpotProperties({...ticket.properties,...properties});
}
export async function enqueueTicketRework(c:PoolConnection,conn:RowDataPacket,config:HubSpotConfig,id:string) {
  const [link]=await hsRows(c,sql.L02,id);
  if(!link || link.connection_id!==conn.id || link.head_sequence_no!=null || !operationAllowed(config,conn,link,"update",true) ||
    await sharedProjectOnHold(c,link)) return;
  const properties=await ticketRework(c,config,link),before=JSON.parse(link.raw_snapshot_json);
  if(!properties || !validTicketUpdate(properties) || await matchesRework(before,properties)) return;
  const key="rework:"+link.revision+":"+await hashHubSpotProperties(properties);
  await enqueue(c,conn,link,config,key,"update",{rework:true,properties,projectId:link.project_id,languageProjectId:link.language_project_id,before});
}
export async function enqueueHubSpotStartDate(c:PoolConnection,config:HubSpotConfig,linkId:string):
  Promise<{queued:number}|{skipped:"no_ticket"|"no_date"|"same"|"differs"|"not_allowed"|"rejected"|"written"}> {
  const conn=await hsConnection(c,config),[link]=await hsRows(c,sql.L02,linkId);
  if(!link?.external_object_id || link.connection_id!==conn.id) return {skipped:"no_ticket"};
  const {project_id:projectId,language_project_id:languageProjectId}=link;
  const allowed=operationAllowed(config,conn,link,"update");
  if(!allowed && (link.sync_state!=="pending_review" || !projectId || !languageProjectId)) return {skipped:"not_allowed"};
  const [task]=await hsRows(c,psql.P29,languageProjectId,projectId);
  const day=task?.production_start_date,properties={aigc_start_date:day+"T00:00:00.000Z"};
  if(!validTicketUpdate(properties)) return {skipped:allowed?"no_date":"not_allowed"};
  const key="start:"+languageProjectId+":"+day;
  let priorRows=await hsRows(c,sql.J02,link.id,key);
  const [prior]=priorRows;
  // An unknown outcome puts the link in review. Return its receipt without authorizing any new work.
  if(prior?.operation==="update" && prior.state==="uncertain") return {queued:Number(prior.sequence_no)};
  if(prior?.operation==="update" && prior.state==="not_applied") return {skipped:"rejected"};
  if(!allowed) return {skipped:"not_allowed"};
  // Bulk supersession (J06) leaves the old receipt behind after the head advances.
  if(prior?.operation==="update" && prior.state==="superseded") {
    if(prior.dispatched_ms!=null || String(link.head_sequence_no)===String(prior.sequence_no)) return {skipped:"not_allowed"};
    one(await hsWrite(c,sql.J15,prior.sequence_no,link.id));
    priorRows=[];
  }
  const before=JSON.parse(link.raw_snapshot_json) as HubSpotTicket;
  const existing=compareHubSpotStartDate(before.properties.aigc_start_date,day);
  if(existing!=="empty") return {skipped:existing};
  if(prior?.operation==="update" && prior.state==="applied") return {skipped:"written"};
  const queued=await enqueue(c,conn,link,config,key,"update",{properties,projectId,languageProjectId,before},priorRows);
  if(prior?.state==="blocked") return {skipped:"rejected"};
  return queued==null ? {skipped:"not_allowed"}:{queued};
}

export async function enqueueHubSpotCompletion(c:PoolConnection,config:HubSpotConfig,linkId:string,receiptKey:string,proof:HubSpotCompletion) {
  const conn=await hsConnection(c,config),[link]=await hsRows(c,sql.L02,linkId);
  if(!link || link.connection_id!==conn.id) return null;
  completionProperties(proof);
  // Final delivery supersedes an unsent preview, including one frozen by the feature gate.
  // Never skip a dispatched or uncertain receipt.
  if(link.head_sequence_no!=null && operationAllowed(config,conn,link,"patch")) {
    const canceled=await hsWrite(c,`UPDATE hubspot_sync_jobs SET state='superseded',result_code='DELIVERED',lease_owner=NULL,lease_until_ms=NULL
      WHERE link_id=? AND sequence_no=? AND operation='update' AND idempotency_key LIKE 'rework:%'
      AND dispatched_ms IS NULL AND state IN ('pending','retry','running')`,link.id,link.head_sequence_no);
    if(canceled.affectedRows) {
      await advanceHubSpotHead(c,link);
      Object.assign(link,(await hsRows(c,sql.L02,link.id))[0]);
    }
  }
  return enqueue(c,conn,link,config,"deliver:"+receiptKey,"patch",{proof,connectionRevision:Number(conn.revision),projectId:link.project_id,languageProjectId:link.language_project_id,before:JSON.parse(link.raw_snapshot_json)});
}
export async function enqueueHubSpotNote(c:PoolConnection,config:HubSpotConfig,linkId:string,receiptId:string) {
  if(!/^[a-f\d-]{36}$/i.test(receiptId)) throw Error("Invalid HubSpot note receipt");
  const conn=await hsConnection(c,config),[link]=await hsRows(c,sql.L02,linkId);
  if(!link || link.connection_id!==conn.id) return null;
  return enqueue(c,conn,link,config,"note:"+receiptId,"note",{receiptId,before:JSON.parse(link.raw_snapshot_json)});
}
/** D-SYNC-1 §9.11 (S3): one AIGC-created Ticket per language task of a project bound to a HubSpot Project. */
export function projectStopsTicketCreation(link:Readonly<Record<string,unknown>>) {
  // A refused (blocked) close never happened: Tickets go on until a PM confirms the close again.
  return (link.complete_requested_by!=null && link.op_state!=="blocked") || hubspotProjectStageName(JSON.parse(String(link.raw_snapshot_json||"{}")).properties?.hs_pipeline_stage)==="Completed";
}
export async function enqueueHubSpotTaskOrigin(c:PoolConnection,config:HubSpotConfig,projectId:string,languageProjectId:string,clientId:string,expectedSharedLinkId?:string) {
  const conn=await hsConnection(c,config);
  if(conn.mode!=="controlled_bidirectional" || !config.createEnabled || !config.uniqueRequestPropertyVerified || !writeScopeAllows(config,projectId)) return null;
  const [ref]=await hsRows(c,psql.P15,languageProjectId);
  let [existing]=ref ? await hsRows(c,sql.L02,ref.id):[];
  const scope=await hubspotProjectScope(c,projectId,{lock:true}).catch(scopeUnavailable);
  if(scope===false) return null;
  const shared=scope?.bindingModel==="shared";
  if(scope && projectStopsTicketCreation(scope.projectLink)) return null;
  if(expectedSharedLinkId && (!shared || scope.projectLink.id!==expectedSharedLinkId)) return null;
  if(shared && (!config.sharedTicketEnabled || scope.projectLink.connection_id!==conn.id ||
    !companyForLink(config,scope.projectLink,JSON.parse(scope.projectLink.raw_snapshot_json).primaryCompanyId,clientId) ||
    !(await hsRows(c,psql.P104,conn.id,projectId,languageProjectId,scope.projectLink.id,existing?.id??"")).length)) return null;
  if(!existing) {
    const id=randomUUID();
    one(await hsWrite(c,sql.L05,id,conn.id,null,clientId,null,projectId,languageProjectId,"aigc_origin","synced",null,"{}","[]",null,null,null,null));
    [existing]=await hsRows(c,sql.L02,id);
  }
  if(existing.connection_id!==conn.id || existing.project_id!==projectId || existing.external_object_id) return null;
  return enqueue(c,conn,existing,config,"create:task:"+languageProjectId,"create",{requestId:"task:"+languageProjectId,projectId,languageProjectId,
    ...(shared?{sharedProjectLinkId:scope.projectLink.id}:{})});
}
/** D-SYNC-1 §9.12 #2: a HubSpot company belongs to a local customer only through the configured mapping, or as the
 * configured Deseret company for the Deseret customer. A Project snapshot alone never authorizes a company. */
export function companyForClient(config:HubSpotConfig,companyId:string|null|undefined,clientId:unknown) {
  if(!companyId) return false;
  if(Object.hasOwn(config.companyClients,companyId)) return config.companyClients[companyId]===clientId;
  return Boolean(config.deseretCompanyId && config.deseretClientId && companyId===config.deseretCompanyId && clientId===config.deseretClientId);
}
/** 2026-12-09 plan v3 §3.3 (user decision 4): a Project link that records the company it was confirmed for (completed in
 * AIGC, or taken in automatically) holds to exactly that company and customer, for itself and its Tickets. Any other company,
 * even one mapped to the same customer, is an ownership change for a person to review. Links without a recorded company
 * (before 0018) keep the mapping rule. */
export function companyForLink(config:HubSpotConfig,projectLink:Readonly<Record<string,unknown>>|null|undefined,companyId:string|null|undefined,clientId:unknown) {
  const confirmed=projectLink?.confirmed_company_id;
  if(typeof confirmed==="string" && confirmed) return Boolean(companyId && companyId===confirmed && clientId!=null && projectLink!.client_id===clientId);
  return companyForClient(config,companyId,clientId);
}
/** Many-to-one Spec §5: a HubSpot Project shared by several AIGC projects that waits for a person (its company changed, it
 * was archived or moved, HubSpot no longer has it), is paused with its customer, or could not be read in full on the last
 * run (so its company in the ledger may be out of date). Writes to the Tickets of its linked projects wait with it.
 * One-to-one links are not asked: their Ticket writes keep the rules they had. */
export async function sharedProjectOnHold(c:PoolConnection,link:Readonly<Record<string,unknown>>|null|undefined,lock=false) {
  if(!link?.project_id) return false;
  const scope=await hubspotProjectScope(c,String(link.project_id),{lock}).catch(scopeUnavailable);
  if(!scope || scope.bindingModel!=="shared") return false;
  return scope.projectLink.sync_state!=="synced" || (JSON.parse(String(scope.projectLink.intake_flags_json || "[]")) as string[]).includes(hubspotTicketOverflowFlag);
}
/** Plan v3 §3.2: the settings table (hubspot_company_clients) is the source of company → customer mappings and shared
 * companies. Environment mappings only fill companies the table does not list (they are imported at start). The configured
 * Deseret company is neither stored nor mapped for intake: it is fixed to the Deseret customer by companyForClient. */
export function mergeStoredCompanyClients(config:HubSpotConfig,rows:readonly Readonly<Record<string,unknown>>[]):HubSpotConfig {
  const envIds=config.envCompanyIds ?? Object.keys(config.companyClients);
  const env=Object.fromEntries(envIds.filter(id=>Object.hasOwn(config.companyClients,id)).map(id=>[id,config.companyClients[id]]));
  const deseret=config.deseretCompanyId && config.deseretClientId ? config.deseretCompanyId : null;
  const companyClients:Record<string,string>={},outboundPrimary:Record<string,string>={},shared:string[]=[],listed=new Set<string>();
  for(const row of rows) {
    const company=String(row.company_id);
    if(!validHubSpotId(company) || company===deseret) continue;
    listed.add(company);
    if(row.kind==="shared") {shared.push(company);continue;}
    const client=String(row.client_id);
    companyClients[company]=client;
    if(Number(row.outbound_primary)===1) outboundPrimary[client]=company;
  }
  for(const [company,client] of Object.entries(env)) if(!listed.has(company) && company!==deseret) companyClients[company]=client;
  // 2026-12-09 decision: a Project made by hand under the Deseret company is not taken in automatically (it may duplicate a book
  // the Deseret system already sent); it waits for a PM to confirm it as Deseret Book. The Deseret pair still holds wherever
  // companyForClient is asked (its own Deseret rule), so S5 creation, Tickets and completion are unchanged.
  const sharedCompanies=[...new Set([...shared,...(config.sharedCompanies ?? []).filter(id=>!listed.has(id))])].filter(id=>id!==deseret);
  return {...config,companyClients,envCompanyIds:envIds,outboundPrimary,sharedCompanies};
}
/** Plan v2 §4.3: the company an AIGC-originated Ticket (no HubSpot Project behind it) is created under. One candidate is used
 * as is; several need the customer's explicit outbound primary; otherwise null (CREATE_MAPPING_AMBIGUOUS). */
export function outboundCompanyFor(config:HubSpotConfig,clientId:unknown) {
  const candidates=Object.keys(config.companyClients).filter(id=>config.companyClients[id]===clientId);
  if(candidates.length===1) return candidates[0];
  const primary=typeof clientId==="string" ? config.outboundPrimary?.[clientId] : undefined;
  return primary && candidates.includes(primary) ? primary : null;
}
/** Spec §9.17: may a Project not seen before be taken in? The allowlist wins when set; otherwise the cut-off, by create time. */
export function projectIntakeAllows(config:HubSpotConfig,project:{id:string;properties:Record<string,string|null>}) {
  if(config.intakeProjectAllowlist?.length) return config.intakeProjectAllowlist.includes(project.id);
  if(config.projectIntakeSince!=null) return dateInstant(project.properties.hs_createdate)>=config.projectIntakeSince;
  return true;
}
export const intakeScoped=(config:HubSpotConfig)=>Boolean(config.intakeProjectAllowlist?.length) || config.projectIntakeSince!=null;
/** Spec §9.17: a HubSpot Project that can take in new Tickets: taken in and live (not deleted to a tombstone, not history only).
 * 2026-12-11: a Project a PM set aside ("not handled in AIGC") is not a legacy history record; it keeps taking in its Tickets
 * like a staged Project, so a Ticket that arrives meanwhile is there when the Project is restored. */
export async function projectTakenIn(c:PoolConnection,connectionId:string,externalProjectId:string) {
  return (await hsRows(c,psql.P01,connectionId,externalProjectId)).some(row=>row.sync_state!=="paused_recycled" &&
    (row.sync_state!=="history_only" || (JSON.parse(String(row.intake_flags_json || "[]")) as string[]).includes("dismissed_in_aigc")));
}
export const isTaskOrigin=(link:RowDataPacket|undefined)=>Boolean(link && link.binding_mode==="aigc_origin" && !link.request_id && link.language_project_id);
/** UAT guard: with HUBSPOT_WRITE_PROJECT_ALLOWLIST set, only links of the listed local AIGC projects may be written to HubSpot. */
export const writeScopeAllows=(config:HubSpotConfig,projectId:unknown)=>!config.writeProjectAllowlist?.length || (typeof projectId==="string" && config.writeProjectAllowlist.includes(projectId));
export async function enqueueHubSpotOrigin(c:PoolConnection,config:HubSpotConfig,requestId:string) {
  const conn=await hsConnection(c,config);
  if(conn.mode!=="controlled_bidirectional" || !config.createEnabled || !config.uniqueRequestPropertyVerified || !writeScopeAllows(config,null)) return null;
  const [req]=await hsRows(c,sql.B01,requestId);
  if(!req || req.status!=="submitted" || req.creation_mode==="hubspot_intake") return null;
  const [client]=await hsRows(c,sql.B06,req.client_id);
  if(!client || client.owner_email!==req.sales_email || !(await hsRows(c,liveSales,req.sales_email)).length ||
    (await hsRows(c,scopeLock,"customer:"+req.client_id,"project:"+(req.project_id||""))).length) return null;
  const [ref]=await hsRows(c,sql.L07,null,requestId,null);
  let [existing]=ref ? await hsRows(c,sql.L02,ref.id):[];
  if(existing && (existing.connection_id!==conn.id || existing.binding_mode!=="aigc_origin")) return null;
  if(!existing) {
    const id=randomUUID();
    one(await hsWrite(c,sql.L05,id,conn.id,null,req.client_id,requestId,null,null,"aigc_origin","synced",null,"{}","[]",null,null,req.revision,req.plan_version));
    [existing]=await hsRows(c,sql.L02,id);
  }
  return enqueue(c,conn,existing,config,"create:"+requestId,"create",{requestId,requestRevision:req.revision});
}

