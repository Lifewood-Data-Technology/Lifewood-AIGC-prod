// Many-to-one Spec §6 (requirements R1, R2, R7, R11): linking AIGC projects to a HubSpot Project, taking them off again, and
// the automatic-Ticket switch of one link. Nothing in this file writes HubSpot: linking reads the Project once, outside any
// transaction, and everything else is local.
import { createHash } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { hubspotSql as sql } from "./hubspot-sql.ts";
import { hubspotProjectSql as psql } from "./hubspot-project-sql.ts";
import { dateInstant, hintHubSpotOutbound, hsConnection, hsNow, hsRows, hsWrite, ledgerIntake, one, releaseProjectBindings, validHubSpotId, type HubSpotConfig, type HubSpotDatabase } from "./hubspot-integration.ts";
import { createKnownTicketIds, hashHubSpotProject, safeProject, ticketAliases, verifiedProjectIntake, type HubSpotProject } from "./hubspot-project.ts";
import { activeProject, audit, conflict, forbidden, hidden, invalidField, localId, recheck, type Actor } from "./hubspot-api-access.ts";
import { companyDecision } from "./hubspot-companies.ts";
import { hubspotProjectScope, HubSpotScopeConflict } from "./hubspot-project-scope.ts";
import { visibleProjectLink } from "./hubspot-platform.ts";
import { hubspotProjectBusinessLines, hubspotProjectStageName, hubspotTicketOverflowFlag } from "../lib/hubspot-contract.ts";
import { PublicError } from "../lib/security-controls.ts";
import { endOperation, holdRequest, HubSpotLinkInProgress, HubSpotLinkOperationEnded, insertOperation, latestOperation, linkRequestDigest, lockedOperation, operationConflict,
  operationIdPattern, operationSuperseded, stillOpen, voidExpiredOperations, linkOperationSql as osql, type LinkOperation, type LinkOperationState } from "./hubspot-link-operations.ts";

export type BindingDeps={db:HubSpotDatabase;config:HubSpotConfig;readProject?:(externalProjectId:string)=>Promise<HubSpotProject>};
/** Why one AIGC project of a selection cannot be linked. `tickets` lists its Tickets that are not the chosen Project's. */
export type BindRejection={projectId:string;code:"PROJECT_UNAVAILABLE"|"PROJECT_PAUSED"|"DESERET_PROJECT"|"ALREADY_LINKED"|"CUSTOMER_MISMATCH"|"OPEN_WRITES"|"FOREIGN_TICKETS";tickets?:string[]};
/** What a first link would leave alone, as the PM is shown it before confirming (design §11.4): the number of Tickets the
 * HubSpot Project has, the ones that belong to no AIGC project (at most 50 named), how many belong to one, and what
 * stands for all of the first (`digest`), which the confirmation is sent back with. */
export type FirstLinkFacts={ticketCount:number;ticketIds:string[];ticketsElsewhere:number;digest:string};
/** What a first-link confirmation is held to: every Ticket the link would leave alone, in whatever order they are read.
 * The page never computes it: it sends back the one it was given with the Tickets it showed. */
export const baselineDigest=(ticketIds:readonly string[])=>createHash("sha256").update([...ticketIds].sort().join(",")).digest("hex");
/** A refused link. `rejected` is about the AIGC projects, `reasons` about the HubSpot Project, `company` is the Primary
 * company HubSpot has now when the PM is asked to confirm it, `firstLink` is what a first link has to be confirmed for
 * now; all go to the caller so the page can say what to do (R7.5). */
export class HubSpotBindRefused extends PublicError {
  constructor(message:string,code:string,public readonly rejected:readonly {projectId:string;code:string;tickets?:string[]}[]=[],public readonly reasons:readonly string[]=[],
    public readonly company:{id:string;name:string|null}|null=null,public readonly firstLink:FirstLinkFacts|null=null) {super(message,409,code)}
}
export const ineligible=(reasons:string[])=>new HubSpotBindRefused("This HubSpot Project cannot take AIGC projects: "+reasons.join(", ")+".","HUBSPOT_BIND_PROJECT_INELIGIBLE",[],reasons);
export const onHold=()=>new PublicError("This HubSpot Project is waiting for a review or could not be read in full. Settle that first.",409,"HUBSPOT_PROJECT_ON_HOLD");
export const disabled=()=>new PublicError("Linking AIGC projects to HubSpot Projects is switched off.",409,"HUBSPOT_BINDING_DISABLED");
export const unavailable=()=>new PublicError("HubSpot is unavailable. Try again later.",503,"HUBSPOT_UNAVAILABLE");
/** The PM confirmed turning automatic Tickets on for a number of Tickets that is no longer the number: `candidates` is it now. */
export class HubSpotPreviewChanged extends PublicError {
  constructor(public readonly candidates:number) {super("The number of Tickets that would be created has changed. Check it and confirm again.",409,"HUBSPOT_TICKET_PREVIEW_CHANGED")}
}
const maxSelection=20;

const revisionOf=(value:unknown)=>{
  if(typeof value!=="number" || !Number.isSafeInteger(value) || value<1) throw invalidField();
  return value;
};
/** A lost race for a row another transaction took first is a "reload and try again", never a server error. */
export async function settled<T>(work:Promise<T>):Promise<T> {
  try {return await work}
  catch(error) {
    if(["ER_DUP_ENTRY","ER_LOCK_DEADLOCK","ER_LOCK_WAIT_TIMEOUT"].includes(String((error as {code?:string})?.code))) throw conflict();
    // one() of a guarded write that matched nothing: the row changed under this request.
    if(!(error instanceof PublicError) && (error as {status?:number})?.status===409) throw conflict();
    throw error;
  }
}
const flagsOf=(link:Readonly<Record<string,unknown>>)=>JSON.parse(String(link.intake_flags_json || "[]")) as string[];
/** The ledger row a link may be made on: recorded from HubSpot, unlinked or already shared, at the revision the PM saw, and
 * not waiting for a person. Returns the HubSpot Project ID. */
export function linkable(link:RowDataPacket|undefined,revision:number) {
  if(!link || link.origin!=="hubspot" || !validHubSpotId(link.external_project_id)) throw hidden();
  if(Number(link.revision)!==revision) throw conflict();
  const shared=link.binding_model==="shared";
  if(!shared) {
    if(link.project_id) throw ineligible(["linked_one_to_one"]);
    if(link.request_id) throw ineligible(["request_intake"]);
    if(!["staging","pending_review"].includes(String(link.sync_state))) throw ineligible([link.sync_state==="history_only" ? "set_aside" : "recycled"]);
  }
  if((shared ? link.sync_state!=="synced" : link.sync_state!=="staging") || flagsOf(link).includes(hubspotTicketOverflowFlag)) throw onHold();
  return String(link.external_project_id);
}
/** The same, for a row this account may open at all. A HubSpot Project linked one-to-one to another PM's project (or made
 * by AIGC for one) does not exist for it: the answer is that of a missing row, whatever revision was sent. */
async function linkTarget(c:PoolConnection,actor:Actor,link:RowDataPacket|undefined,revision:number) {
  if(!link || !(await visibleProjectLink(c,actor,link,true))) throw hidden();
  return linkable(link,revision);
}
/** What HubSpot itself says about the Project, before any local row is locked (design §6.1 item 3). */
export function liveReasons(live:HubSpotProject,config:HubSpotConfig) {
  if(live.archived) return ["archived"];
  const p=live.properties,stage=hubspotProjectStageName(p.hs_pipeline_stage),reasons:string[]=[];
  if(p.hs_pipeline!==(config.projectPipelineId ?? "")) reasons.push("pipeline");
  // The lines the sync takes in (db/hubspot-project.ts projectIntakeFields): naming a Project by its ID does not widen them.
  if(!hubspotProjectBusinessLines.has(String(p.business_line ?? ""))) reasons.push("business_line");
  if(!(stage==="Planning" || stage==="Execution" || stage==="Review")) reasons.push("stage");
  if(!validHubSpotId(live.primaryCompanyId)) reasons.push("company");
  if(p.aigc_project_id) reasons.push("aigc_created");
  return reasons;
}
/** The project row (locked) of a PM's own project that is not under a deletion lock, whatever its status. */
async function ownProject(c:PoolConnection,actor:Actor,projectId:string) {
  const [project]=await hsRows(c,sql.B07,projectId);
  if(!project || project.project_owner_email!==actor.email) throw hidden();
  const [lock]=await hsRows(c,"SELECT scope_id FROM business_deletion_locks WHERE scope_id IN (?,?,?,?) LIMIT 1","project:"+projectId,"customer:"+project.client_id,"","");
  if(lock) throw hidden();
  return project;
}
/** The Ticket links of one project (locked) with every Ticket ID each answers to. */
async function ticketLinks(c:PoolConnection,projectId:string) {
  const links=await hsRows(c,psql.P84,projectId),aliases=await hsRows(c,psql.P85,projectId);
  return links.map(link=>({link,ids:[...new Set([link.external_object_id,...aliases.filter(alias=>alias.link_id===link.id).map(alias=>alias.external_object_id)]
    .filter((id):id is string=>typeof id==="string" && id.length>0))]}));
}
/** Every Ticket ID a create of ours that is still being confirmed has been told of: the ID HubSpot returned to it and,
 * where the Ticket was read back and could not be claimed yet, that Ticket's own ID and the IDs merged into it (the
 * aliases are only stored once the Ticket is claimed). An ID counts as linked only if every unsettled create that knows
 * it belongs to this HubSpot Project. If any belongs elsewhere, the ID counts as elsewhere regardless of row order. */
async function createdTickets(c:PoolConnection,linkId:string,connectionId:unknown) {
  const direct=new Map<string,boolean>();
  for(const row of await hsRows(c,psql.P100,linkId))
    for(const ticketId of createKnownTicketIds(row)) direct.set(ticketId,Boolean(Number(row.here)) && direct.get(ticketId)!==false);
  // Codex review 5 (N02): the Ticket a create knows by one ID is that create's by every ID AIGC recorded for it.
  const same=await ticketAliases(c,String(connectionId),[...direct.keys()]),known=new Map<string,boolean>();
  // A Ticket that is a project's own is that project's, whatever the create says of it (decided 2026-12-15).
  for(const [ticketId,here] of direct) if(!same.owned.has(ticketId))
    for(const other of same.ids.get(ticketId) ?? [ticketId]) known.set(other,here && known.get(other)!==false);
  return known;
}
/** A create that was sent and whose Ticket is not known yet, anywhere on this connection (P102). */
export const unsettledCreate=async(c:PoolConnection,connectionId:unknown)=>(await hsRows(c,psql.P102,String(connectionId))).length>0;
/** Of these Ticket IDs, the ones that are the Ticket of an AIGC project or request, by any ID the Ticket answers to. */
const ownedTickets=async(c:PoolConnection,connectionId:unknown,ticketIds:string[])=>
  new Set(ticketIds.length ? (await hsRows(c,psql.P101,JSON.stringify(ticketIds),String(connectionId))).map(row=>String(row.external_object_id)) : []);
/** Of these Ticket IDs, the ones a PM who is about to link a project is not told of: the Ticket of an AIGC project or
 * request, and a Ticket a create of ours is still being confirmed for. A first link does not record them as its baseline. */
export async function ticketsOfAigc(c:PoolConnection,connectionId:unknown,ticketIds:string[]) {
  if(!ticketIds.length) return new Set<string>();
  return new Set([...(await ownedTickets(c,connectionId,ticketIds)),...(await createdTickets(c,"",connectionId)).keys()]);
}
/** The Tickets HubSpot lists for a shared Project (as last synced), sorted by what AIGC knows of each: `linked` belong to
 * a linked AIGC project (by any ID they answer to) or are being confirmed for a create of one; `elsewhere` are Tickets of
 * AIGC projects that are not linked to this Project, a create still being confirmed included (nobody here is told which);
 * `baseline` were there before the first link; `released` were set aside by a PM; `added` appeared since and belong to
 * none. `unsettled`: a create was sent and its Ticket is not known yet, so an added Ticket may be that one, of whichever
 * project: until it is settled the added Tickets are counted, not named, and not set aside. */
export async function sharedTicketGroups(c:PoolConnection,link:Readonly<Record<string,unknown>>) {
  const listed=(JSON.parse(String(link.raw_snapshot_json || "{}")) as {ticketIds?:unknown}).ticketIds,ticketIds=Array.isArray(listed) ? listed.map(String) : [];
  const links=ticketIds.length ? await hsRows(c,psql.P96,String(link.id)) : [],aliases=links.length ? await hsRows(c,psql.P97,String(link.id)) : [];
  const known=new Set<string>([...links.map(row=>String(row.external_object_id)),...aliases.map(row=>String(row.external_object_id))]);
  const owned=await ownedTickets(c,link.connection_id,ticketIds),created=ticketIds.length ? await createdTickets(c,String(link.id),link.connection_id) : new Map<string,boolean>();
  const before=new Set(JSON.parse(String(link.baseline_ticket_ids || "[]")) as string[]),aside=new Set(JSON.parse(String(link.released_ticket_ids || "[]")) as string[]);
  const linked:string[]=[],elsewhere:string[]=[],baseline:string[]=[],released:string[]=[],added:string[]=[];
  for(const ticketId of ticketIds) {
    if(known.has(ticketId)) linked.push(ticketId);
    else if(owned.has(ticketId)) elsewhere.push(ticketId);
    else if(created.has(ticketId)) (created.get(ticketId) ? linked : elsewhere).push(ticketId);
    else if(before.has(ticketId)) baseline.push(ticketId);
    else if(aside.has(ticketId)) released.push(ticketId);
    else added.push(ticketId);
  }
  const unsettled=await unsettledCreate(c,link.connection_id);
  return {ticketIds,links,linked,elsewhere,baseline,released,added,unsettled};
}
/** Withdraws the Ticket creates of a project that were never sent: the job is superseded and its link row removed, so the
 * language version has no Ticket and no trace of one. A create that was sent is left for reconciliation and reported by
 * `sent`; with `strict` nothing is withdrawn while any exists. */
async function withdrawUnsentCreates(c:PoolConnection,projectId:string,strict:boolean) {
  const open=(await ticketLinks(c,projectId)).filter(({link})=>!link.external_object_id);
  const unsent:RowDataPacket[]=[];let sent=0;
  for(const {link} of open) if((await hsRows(c,psql.P89,link.id)).length) sent++; else unsent.push(link);
  if(strict && sent) return {withdrawn:0,sent};
  let withdrawn=0;
  for(const link of unsent) {
    await hsWrite(c,sql.J06,link.id);
    // Anything still unfinished after that is not an unsent job: the link stays with it and is reported as sent.
    if((await hsRows(c,sql.J12,link.id,"0")).length) {sent++;continue}
    await hsWrite(c,sql.J07,link.id);await hsWrite(c,sql.A04,link.id);
    one(await hsWrite(c,sql.L08,link.id,link.revision));
    withdrawn++;
  }
  return {withdrawn,sent};
}

/** Whether new links may be made at all (design §12): the switch, and the ledger mode it depends on. */
export const bindingEnabled=(config:HubSpotConfig)=>config.sharedBindingEnabled===true && ledgerIntake(config);
/** One HubSpot Project read live, outside any transaction, and found fit to take AIGC projects. A failed read decides
 * nothing; a Project HubSpot no longer has, or one that does not qualify, is refused with the reason. */
export async function readLinkableProject(deps:BindingDeps,external:string) {
  if(!deps.readProject) throw unavailable();
  let live:HubSpotProject;
  try {live=await deps.readProject(external)}
  catch(error) {
    const e=error as {projectMissing?:boolean;associationOverflow?:boolean;status?:number};
    if(e?.projectMissing===true) throw ineligible(["missing"]);
    if(e?.associationOverflow) throw onHold();
    if(e?.status===409) throw conflict();
    throw unavailable();
  }
  if(live.portalId!==deps.config.portalId || live.id!==external) throw conflict();
  if(live.ticketIds.length>1000) throw onHold();
  if(!live.ticketIds.every(validHubSpotId)) throw unavailable();
  const mtime=dateInstant(live.properties.hs_lastmodifieddate);
  if(!Number.isFinite(mtime)) throw conflict();
  const reasons=liveReasons(live,deps.config);
  if(reasons.length) throw ineligible(reasons);
  return {live,mtime,snapshot:JSON.stringify(safeProject(live)),hash:await hashHubSpotProject(live)};
}

/** `confirmCompanyId`: the HubSpot company the PM confirmed as this customer's, by its ID. A confirmation is of one
 * company: if HubSpot has another one by the time the link is made, the PM is asked again, about that one.
 * `autoTicket` (one project only): what the PM chose for automatic Tickets, written with the link instead of the default;
 * turning them on is for the number of Tickets the PM was shown (`confirmedCandidates`), as in setProjectAutoTicket.
 * `firstLink`: what the page showed before the link. `null`: a Project that already had AIGC projects. Otherwise the
 * Tickets a first link would leave alone, as confirmed: their number and what stands for all of them (baselineDigest).
 * Left out, a first link is made only where there is no such Ticket to confirm. */
type BindInput={operationId:string;revision:number;projectIds:string[];confirmCompanyId:string|null;autoTicket?:boolean;confirmedCandidates?:number;firstLink?:{baselineCount:number;digest:string}|null};
const firstLinkTickets=50;
function parseBind(input:Record<string,unknown>):BindInput {
  const {operationId,projectIds,confirmCompanyId,autoTicket,confirmedCandidates:confirmed,firstLink}=input;
  // Design §6.5: a link is sent for an attempt the server recorded first; there is no other way in.
  if(typeof operationId!=="string" || !operationIdPattern.test(operationId)) throw invalidField();
  if(!Array.isArray(projectIds) || projectIds.length<1 || projectIds.length>maxSelection) throw invalidField();
  const ids=projectIds.map(localId);
  if(new Set(ids).size!==ids.length || (confirmCompanyId!==undefined && !validHubSpotId(confirmCompanyId))) throw invalidField();
  if(autoTicket!==undefined && (typeof autoTicket!=="boolean" || ids.length!==1)) throw invalidField();
  if(autoTicket===true ? !(typeof confirmed==="number" && Number.isSafeInteger(confirmed) && confirmed>=0) : confirmed!==undefined) throw invalidField();
  let shown:BindInput["firstLink"];
  if(firstLink===null) shown=null;
  else if(firstLink!==undefined) {
    if(typeof firstLink!=="object" || Array.isArray(firstLink) || Object.keys(firstLink).some(key=>key!=="baselineCount" && key!=="digest")) throw invalidField();
    const {baselineCount,digest}=firstLink as {baselineCount?:unknown;digest?:unknown};
    if(typeof baselineCount!=="number" || !Number.isSafeInteger(baselineCount) || baselineCount<0 || typeof digest!=="string" || !/^[0-9a-f]{64}$/.test(digest)) throw invalidField();
    shown={baselineCount,digest};
  }
  // Locked and reported in one order whatever the order of the selection.
  return {operationId,revision:revisionOf(input.revision),projectIds:ids.sort(),confirmCompanyId:typeof confirmCompanyId==="string" ? confirmCompanyId : null,
    ...(typeof autoTicket==="boolean" ? {autoTicket,...(autoTicket ? {confirmedCandidates:confirmed as number} : {})} : {}),...(shown!==undefined ? {firstLink:shown} : {})};
}

/** Links the PM's own AIGC projects to one HubSpot Project (design §6.1). All of the selection is linked or none of it.
 * The first link of a Project makes its ledger row shared and records the Tickets the Project already had.
 *
 * Design §6.5 (round 7A, 2026-12-16): the link is sent for an attempt the server recorded first (`operationId`, opened by
 * openLinkOperation for exactly these projects and this HubSpot Project). It is written only while that attempt is open,
 * and the attempt ends with it in the same transaction: linked, or refused with what refused it. A request of an attempt
 * that has ended is told so (HUBSPOT_LINK_OPERATION_ENDED) and writes nothing; the page settles it to learn how it ended.
 * A request that is not one of the attempt's own (another account, HubSpot Project, connection or selection) ends nothing
 * (Codex design review D02). */
export async function bindProjects(actor:Actor,linkId:string,raw:Record<string,unknown>,deps:BindingDeps) {
  if(actor.role!=="project") throw forbidden();
  const id=localId(linkId),input=parseBind(raw),{config}=deps;
  if(config.intakeUnit!=="project" || !deps.readProject) throw unavailable();
  if(!bindingEnabled(config)) throw disabled();
  const digest=linkRequestDigest(input);
  /** The attempt this request is sent for, with its projects locked first (Codex design review §2.3): this account's, of
   * this HubSpot Project and connection, for exactly these projects, whole, open and in time. */
  const attempt=async(c:PoolConnection,conn:RowDataPacket,now:number):Promise<{operation:LinkOperation}|{ended:LinkOperationState}>=>{
    const operation=await lockedOperation(c,input.operationId);
    if(!operation || operation.actorEmail!==actor.email) throw hidden();
    if(operation.linkId!==id || operation.connectionId!==String(conn.id) || operation.projectIds.join("\n")!==input.projectIds.join("\n")) throw operationConflict();
    if(!(await stillOpen(c,operation,now))) return {ended:operation.state};
    return {operation};
  };
  // Before HubSpot is asked: the right, the connection, the attempt and the ledger row as it is now. What the request asks for
  // is held to the attempt (Codex design review §3.2). A refusal here ends the attempt in this same transaction, and is told
  // once that is written (D02).
  const before=await settled(deps.db.transaction(async c=>{
    await recheck(c,actor);
    const conn=await hsConnection(c,config),now=await hsNow(c);
    for(const projectId of input.projectIds) await hsRows(c,sql.B07,projectId);
    const held=await attempt(c,conn,now);
    if("ended" in held) return held;
    await holdRequest(c,held.operation,digest);
    try {
      if(conn.mode==="off") throw unavailable();
      return {external:await linkTarget(c,actor,(await hsRows(c,psql.P72,id))[0],input.revision)};
    } catch(error) {
      if(!(error instanceof PublicError)) throw error;
      await endOperation(c,input.operationId,"refused",now);
      return {refused:error};
    }
  }));
  if("ended" in before) throw new HubSpotLinkOperationEnded(before.ended);
  if("refused" in before) throw before.refused;
  const external=before.external;
  // Network never inside a transaction. A read that fails has written nothing: the attempt ends refused, if it is still
  // open. One that another request of the same attempt linked meanwhile is told as ended, never as refused (D02).
  let read:Awaited<ReturnType<typeof readLinkableProject>>;
  try {read=await readLinkableProject(deps,external)}
  catch(error) {
    const ended=await settled(deps.db.transaction(async c=>{
      await recheck(c,actor);
      const conn=await hsConnection(c,config),now=await hsNow(c);
      for(const projectId of input.projectIds) await hsRows(c,sql.B07,projectId);
      const held=await attempt(c,conn,now);
      if("ended" in held) return held.ended;
      await endOperation(c,input.operationId,"refused",now);
      return null;
    }));
    if(ended) throw new HubSpotLinkOperationEnded(ended);
    throw error;
  }
  const {live,mtime,snapshot,hash}=read;
  const company=live.primaryCompanyId as string;
  const outcome=await settled(deps.db.transaction(async c=>{
    await recheck(c,actor);
    const conn=await hsConnection(c,config),now=await hsNow(c),time=new Date(now).toISOString();
    // Lock order (design §6.1, §6.5): projects by ID, then the attempt's rows, then the ledger row, its link rows, and last
    // the Ticket links. What a project's links are is asked only once the attempt is known to stand.
    const rejected:BindRejection[]=[],projects:RowDataPacket[]=[],found:RowDataPacket[]=[];
    for(const projectId of input.projectIds) {
      try {found.push((await activeProject(c,actor,projectId,null)).project)}
      catch(error) {
        // Not this PM's, missing, archived, terminated or under a deletion lock: one answer, so nothing is learnt about it.
        if(!(error instanceof PublicError)) throw error;
        rejected.push({projectId,code:"PROJECT_UNAVAILABLE"});
      }
    }
    const held=await attempt(c,conn,now);
    if("ended" in held) return held;
    if(held.operation.requestDigest!==digest) throw operationConflict();
    // Every check below writes nothing until all of them have passed: a refusal ends the attempt as refused and is committed
    // with it; a failure once writing has begun takes all of it back, the attempt included, for the page to settle.
    let writing=false;
    try {
    if(conn.mode==="off") throw unavailable();
    for(const project of found) {
      const projectId=String(project.id);
      if(project.status==="已暂停") {rejected.push({projectId,code:"PROJECT_PAUSED"});continue}
      // A project Deseret pushed is written with its Deseret row in one transaction, and this is a locking read made after
      // the project row is locked: a project seen here without the row never gets one.
      if((await hsRows(c,psql.P83,projectId)).length) {rejected.push({projectId,code:"DESERET_PROJECT"});continue}
      // Design §3.4: with the project row locked, both link tables are asked.
      const scope=await hubspotProjectScope(c,projectId,{lock:true}).catch(error=>{if(error instanceof HubSpotScopeConflict) return false as const;throw error});
      if(scope!==null) {rejected.push({projectId,code:"ALREADY_LINKED"});continue}
      projects.push(project);
    }
    const [link]=await hsRows(c,psql.P06,id);
    if(await linkTarget(c,actor,link,input.revision)!==external || link.connection_id!==conn.id || mtime<Number(link.remote_modified_ms ?? 0)) throw conflict();
    const first=link.binding_model!=="shared",bindings=await hsRows(c,psql.P74,id);
    // A shared Project is held to the company it was confirmed for; a different one is reviewed before anything is added.
    if(!first && company!==link.confirmed_company_id) throw ineligible(["company_changed"]);
    // One HubSpot Project, one customer (R2.2): the customer it already has; for a first link the customer its company
    // belongs to (read under lock, design §6.1 item 5), and only where the settings name none, that of the selection.
    const decision=first ? await companyDecision(c,config,String(conn.id),company) : null;
    const mapped=decision && (decision.kind==="customer" || decision.kind==="deseret") ? decision.clientId : null;
    const clientId=first ? mapped ?? projects[0]?.client_id : link.client_id,fit:RowDataPacket[]=[];
    for(const project of projects) if(project.client_id!==clientId) rejected.push({projectId:String(project.id),code:"CUSTOMER_MISMATCH"}); else fit.push(project);
    // The company is another customer's than every project that could be judged: said as such, with the projects.
    const otherCustomer=Boolean(mapped) && !fit.length && rejected.some(r=>r.code==="CUSTOMER_MISMATCH");
    // Design §6.1 item 6: Tickets a project already has must be this Project's own. Every project that can still be judged
    // is, so that one refusal names all that stands in the way (R7.3).
    const liveTickets=new Set(live.ticketIds),own=new Set<string>();
    for(const project of fit) {
      const links=await ticketLinks(c,String(project.id));
      if(links.some(({link:ticket})=>!ticket.external_object_id)) {rejected.push({projectId:String(project.id),code:"OPEN_WRITES"});continue}
      const foreign=links.filter(({ids})=>!ids.some(ticketId=>liveTickets.has(ticketId))).map(({link:ticket})=>String(ticket.external_object_id));
      if(foreign.length) {rejected.push({projectId:String(project.id),code:"FOREIGN_TICKETS",tickets:foreign});continue}
      for(const {ids} of links) for(const ticketId of ids) own.add(ticketId);
    }
    if(rejected.length) throw new HubSpotBindRefused(otherCustomer ? "The HubSpot Project's company belongs to another customer. Nothing was linked." :
      "Some of the selected projects cannot be linked. Nothing was linked.",otherCustomer ? "HUBSPOT_BIND_COMPANY_MISMATCH" : "HUBSPOT_BIND_REFUSED",
      [...rejected].sort((a,b)=>a.projectId.localeCompare(b.projectId)));
    let source:"mapping"|"project"=String(link.client_source)==="project" ? "project" : "mapping";
    if(first) {
      if(mapped) source="mapping";
      else {
        // The PM confirmed one company. The one HubSpot has now is told back, so the page asks about that one.
        if(input.confirmCompanyId!==company) throw new HubSpotBindRefused("Confirm that the HubSpot Project's company is this customer's.","HUBSPOT_BIND_CONFIRM_COMPANY",[],[],
          {id:company,name:typeof live.primaryCompanyName==="string" && live.primaryCompanyName ? live.primaryCompanyName : null});
        source="project";
      }
    }
    // The baseline is what the Project had before AIGC linked anything: not a selected project's own Tickets, not a Ticket
    // of any other AIGC project or request, and not a Ticket a create of ours is still being confirmed for. It is recorded
    // once, by the first link.
    const baseline:string[]=[];
    if(first) {
      const owned=await ownedTickets(c,conn.id,live.ticketIds),created=await createdTickets(c,id,conn.id);
      for(const ticketId of live.ticketIds) if(!own.has(ticketId) && !owned.has(ticketId) && !created.has(ticketId)) baseline.push(ticketId);
      // One of these may be the Ticket of a create that was sent and is not settled, of any project: the baseline is
      // recorded once, so it is not recorded on a guess.
      if(baseline.length && await unsettledCreate(c,conn.id))
        throw new PublicError("A Ticket is being created in HubSpot and is not confirmed yet. Try again in a moment.",409,"HUBSPOT_BIND_TICKETS_UNSETTLED");
      // R11: the PM confirms a first link for the Tickets the Project already has. They are read from HubSpot here, all of
      // them, so a Ticket added, removed or replaced since the page showed them (one of those past the 50 it names
      // included), or a Project that had AIGC projects when it was chosen and has none now, goes back to be confirmed. A
      // request that says nothing of a first link makes one only where there is no such Ticket.
      const shown=input.firstLink,digest=baselineDigest(baseline);
      if(shown===null || (shown===undefined ? baseline.length>0 : shown.baselineCount!==baseline.length || shown.digest!==digest))
        throw new HubSpotBindRefused("The Tickets this HubSpot Project already has are not the ones that were confirmed. Confirm again.","HUBSPOT_BIND_FIRST_LINK_CHANGED",[],[],null,
          {ticketCount:live.ticketIds.length,ticketIds:baseline.slice(0,firstLinkTickets),ticketsElsewhere:live.ticketIds.length-baseline.length,digest});
    }
    // Before anything is written: what each link starts with for automatic Tickets.
    const plan:{project:RowDataPacket;autoTicket:boolean}[]=[];
    for(const project of projects) {
      // R7.2: a project that already has language versions starts with automatic Tickets off; the PM turns them on.
      let autoTicket=!(await hsRows(c,psql.P30,project.id)).length;
      if(input.autoTicket!==undefined) {
        // The PM's own choice. The project row is locked: the number read here is the number at the moment of the link.
        if(input.autoTicket) {
          const candidates=Number((await hsRows(c,psql.P90,project.id))[0]?.n ?? 0);
          if(candidates!==input.confirmedCandidates) throw new HubSpotPreviewChanged(candidates);
        }
        autoTicket=input.autoTicket;
      }
      plan.push({project,autoTicket});
    }
    writing=true;
    const from=Number(link.revision),to=from+1;
    if(first) {
      const f=await verifiedProjectIntake(c,live,config,now,{client_id:clientId,confirmed_company_id:company});
      one(await hsWrite(c,psql.P86,clientId,source,company,snapshot,JSON.stringify([...new Set(f.flags)]),hash,mtime,JSON.stringify(baseline),id,from));
    } else {
      if(!bindings.length) throw conflict();
      one(await hsWrite(c,psql.P81,id,from));
    }
    const bound:{projectId:string;autoTicket:boolean}[]=[];
    for(const {project,autoTicket} of plan) {
      one(await hsWrite(c,psql.P87,project.id,id,conn.id,clientId,autoTicket ? 1 : 0,actor.email,time));
      bound.push({projectId:String(project.id),autoTicket});
      await audit(c,actor,"hubspot.project.bind",id,{externalProjectId:external,projectId:String(project.id),clientId,companyId:company,first,autoTicket,
        baselineTickets:baseline.length,revision:{from,to}});
    }
    await endOperation(c,input.operationId,"linked",now);
    return {linked:{linkId:id,revision:to,bindingModel:"shared" as const,first,bound,baselineTicketIds:baseline}};
    } catch(error) {
      if(writing || !(error instanceof PublicError)) throw error;
      await endOperation(c,input.operationId,"refused",now);
      return {refused:error};
    }
  }));
  if("ended" in outcome) throw new HubSpotLinkOperationEnded(outcome.ended);
  if("refused" in outcome) throw outcome.refused;
  if(outcome.linked.bound.some(b=>b.autoTicket)) hintHubSpotOutbound();
  return outcome.linked;
}

/** The shared ledger row and the link of one of the PM's own projects on it, all locked (project, ledger row, link rows). */
async function ownBinding(c:PoolConnection,actor:Actor,linkId:string,projectId:string,revision:number) {
  await ownProject(c,actor,projectId);
  const [link]=await hsRows(c,psql.P06,linkId);
  if(!link || link.origin!=="hubspot" || link.binding_model!=="shared") throw hidden();
  const all=await hsRows(c,psql.P74,linkId),binding=all.find(row=>row.project_id===projectId);
  if(!binding) throw hidden();
  if(Number(link.revision)!==revision) throw conflict();
  return {link,all,binding};
}

/** Takes one of the PM's projects off a HubSpot Project (design §6.2, R7.4–R7.6). Allowed while the project has no Ticket in
 * HubSpot and no write that was sent and is still open; creates never sent are withdrawn. Never writes HubSpot, and works
 * with linking switched off and while the Project waits for a review. */
export async function unbindProject(actor:Actor,linkId:string,projectIdRaw:string,raw:Record<string,unknown>,deps:BindingDeps) {
  if(actor.role!=="project") throw forbidden();
  const id=localId(linkId),projectId=localId(projectIdRaw),revision=revisionOf(raw.revision);
  return settled(deps.db.transaction(async c=>{
    await recheck(c,actor);
    await hsConnection(c,deps.config);
    const {link,all,binding}=await ownBinding(c,actor,id,projectId,revision);
    // The Ticket's identity in HubSpot holds the language version only, so a project with Tickets stays where it is.
    if((await ticketLinks(c,projectId)).some(({link:ticket})=>ticket.external_object_id))
      throw new PublicError("This project has Tickets in HubSpot, so it cannot be taken off the HubSpot Project.",409,"HUBSPOT_UNBIND_HAS_TICKETS");
    const openWrites=()=>new PublicError("A write to HubSpot was sent and its result is not known yet. Try again once it is settled.",409,"HUBSPOT_UNBIND_OPEN_WRITES");
    const last=all.length===1;
    if(last && link.op_dispatched_ms!=null && link.op_state!=="applied") throw openWrites();
    const {withdrawn,sent}=await withdrawUnsentCreates(c,projectId,true);
    if(sent) throw openWrites();
    await releaseProjectBindings(c,link,[binding],all);
    const from=Number(link.revision),to=from+1;
    await audit(c,actor,"hubspot.project.unbind",id,{externalProjectId:String(link.external_project_id),projectId,clientId:String(link.client_id),last,withdrawnCreates:withdrawn,revision:{from,to}});
    return {linkId:id,revision:to,bindingModel:last ? "exclusive" as const : "shared" as const,unlinked:last,withdrawn};
  }));
}

/** The automatic-Ticket switch of one link (design §6.3, R7.2–R7.3). Off: no new Ticket for the project, creates not yet
 * sent are withdrawn, sent ones are still reconciled and existing Tickets keep syncing. On: `candidates` says for how many
 * language versions a Ticket is due now, by the rule for shared Projects (design §7.1). The detail of the HubSpot Project
 * shows that number before the switch is turned on, and the PM turns it on for that number (`confirmedCandidates`): a
 * language version added or closed in between does not move the HubSpot Project's revision, so the number itself is held. */
export async function setProjectAutoTicket(actor:Actor,linkId:string,projectIdRaw:string,raw:Record<string,unknown>,deps:BindingDeps) {
  if(actor.role!=="project") throw forbidden();
  const id=localId(linkId),projectId=localId(projectIdRaw),revision=revisionOf(raw.revision),autoTicket=raw.autoTicket,confirmed=raw.confirmedCandidates;
  if(typeof autoTicket!=="boolean") throw invalidField();
  if(autoTicket ? !(typeof confirmed==="number" && Number.isSafeInteger(confirmed) && confirmed>=0) : confirmed!==undefined) throw invalidField();
  if(autoTicket && !bindingEnabled(deps.config)) throw disabled();
  const result=await settled(deps.db.transaction(async c=>{
    await recheck(c,actor);
    await hsConnection(c,deps.config);
    const {link,binding}=await ownBinding(c,actor,id,projectId,revision);
    // The project row is locked: the number read here is the number at the moment the switch is turned.
    const candidates=autoTicket ? Number((await hsRows(c,psql.P90,projectId))[0]?.n ?? 0) : 0;
    if(Boolean(Number(binding.auto_ticket))===autoTicket) return {linkId:id,revision,projectId,autoTicket,withdrawn:0,candidates};
    if(autoTicket && candidates!==confirmed) throw new HubSpotPreviewChanged(candidates);
    const withdrawn=autoTicket ? 0 : (await withdrawUnsentCreates(c,projectId,false)).withdrawn;
    one(await hsWrite(c,psql.P88,autoTicket ? 1 : 0,projectId,binding.revision));
    one(await hsWrite(c,psql.P81,id,revision));
    await audit(c,actor,"hubspot.project.auto_ticket",id,{externalProjectId:String(link.external_project_id),projectId,autoTicket,withdrawnCreates:withdrawn,revision:{from:revision,to:revision+1}});
    return {linkId:id,revision:revision+1,projectId,autoTicket,withdrawn,candidates};
  }));
  if(autoTicket && result.revision!==revision) hintHubSpotOutbound();
  return result;
}

/** Whether one project of the PM is linked to one HubSpot Project, read under the locks a link is written under (the
 * project, then the HubSpot Project), so the answer is that of one moment. `elsewhere`: the project has a link, and it
 * is not to this Project (which one is not said). Works with linking switched off. Never reads or writes HubSpot, and
 * changes nothing. A link that was sent and not answered is settled by its attempt (settleLinkOperation, design §6.5). */
export async function projectLinkState(actor:Actor,linkId:string,projectIdRaw:string,deps:BindingDeps) {
  if(actor.role!=="project") throw forbidden();
  const id=localId(linkId),projectId=localId(projectIdRaw);
  return settled(deps.db.transaction(async c=>{
    await recheck(c,actor);
    const conn=await hsConnection(c,deps.config);
    // Lock order as in bindProjects: the project and its own links, then the HubSpot Project.
    const project=await ownProject(c,actor,projectId);
    const scope=await hubspotProjectScope(c,projectId,{lock:true}).catch(error=>{if(error instanceof HubSpotScopeConflict) return false as const;throw error});
    const [link]=await hsRows(c,psql.P06,id);
    // A HubSpot Project the PM could have chosen for this project: one this account may open, and, where it already has
    // projects, of the project's own customer. Any other does not exist for this question.
    if(!link || link.origin!=="hubspot" || link.connection_id!==conn.id || !(await visibleProjectLink(c,actor,link,true))) throw hidden();
    if(link.binding_model==="shared" && link.client_id!==project.client_id) throw hidden();
    // Both link tables name the project, or its link row points nowhere: nothing can be said of it.
    if(scope===false) throw conflict();
    if(scope && scope.binding && String(scope.binding.project_link_id)===id)
      return {linkId:id,projectId,linked:true as const,autoTicket:Boolean(Number(scope.binding.auto_ticket))};
    // The project's own one-to-one HubSpot Project (no page asks this): it is linked, and one-to-one always makes Tickets.
    if(scope && !scope.binding && String(scope.projectLink.id)===id) return {linkId:id,projectId,linked:true as const,autoTicket:true};
    return scope ? {linkId:id,projectId,linked:false as const,elsewhere:true as const} : {linkId:id,projectId,linked:false as const};
  }));
}

// --- Design §6.5 (round 7A, 2026-12-16): link attempts recorded by the server -----------------------------------------
// The page opens an attempt before it reads the HubSpot Project again and sends the link; any page can then find an attempt
// whose result is unknown and settle it. What an attempt says is only ever this account's own, of projects it manages now,
// and of a HubSpot Project it may see now (Codex design review D04).

/** A HubSpot Project as this account may be told of it: one it may open now, without its name while a change of its
 * company waits for a review. */
async function attemptTarget(c:PoolConnection,actor:Actor,linkId:string) {
  const [link]=await hsRows(c,psql.P72,linkId);
  if(!link || link.origin!=="hubspot" || !(await visibleProjectLink(c,actor,link,true))) return null;
  const props=flagsOf(link).includes("ownership_changed") ? {} : (JSON.parse(String(link.raw_snapshot_json || "{}")).properties ?? {}) as Record<string,unknown>;
  return {linkId:String(link.id),externalProjectId:String(link.external_project_id),name:typeof props.hs_name==="string" && props.hs_name ? props.hs_name : null};
}
/** What one project is linked to now: `linked` whether or not this account may see the HubSpot Project it is linked to
 * (Codex design review re-check 5); its ledger row only where it may. */
async function linkNow(c:PoolConnection,actor:Actor,projectId:string,lock:boolean) {
  const scope=await hubspotProjectScope(c,projectId,{lock}).catch(error=>{if(error instanceof HubSpotScopeConflict) return false as const;throw error});
  if(scope===false) throw conflict();
  if(!scope) return {status:"unlinked" as const,linkId:null,autoTicket:false,visible:false};
  const linkId=String(scope.binding ? scope.binding.project_link_id : scope.projectLink.id),autoTicket=scope.binding ? Boolean(Number(scope.binding.auto_ticket)) : true;
  return {status:"linked" as const,linkId,autoTicket,visible:Boolean(await attemptTarget(c,actor,linkId))};
}
/** The same, as it is told: the ledger row only where this account may see it. */
const linkView=(now:Awaited<ReturnType<typeof linkNow>>)=>now.status==="unlinked" ? {status:"unlinked" as const}
  : {status:"linked" as const,autoTicket:now.autoTicket,...(now.visible ? {linkId:now.linkId} : {})};
/** A project's version (design §6.5): when its latest attempt was opened, 0 before any. It says which choice is the latest,
 * and nothing of whose or of what. */
const versionOf=(latest:{openedMs:number}|null)=>latest ? latest.openedMs : 0;
type OpenInput={operationId:string;linkId:string;projectIds:string[];versions:Record<string,number>};
function parseOpen(input:Record<string,unknown>):OpenInput {
  const {operationId,linkId,projectIds,versions}=input;
  if(typeof operationId!=="string" || !operationIdPattern.test(operationId)) throw invalidField();
  if(!Array.isArray(projectIds) || projectIds.length<1 || projectIds.length>maxSelection) throw invalidField();
  const ids=projectIds.map(localId);
  if(new Set(ids).size!==ids.length || !versions || typeof versions!=="object" || Array.isArray(versions) || Object.keys(versions).length!==ids.length) throw invalidField();
  const read:Record<string,number>={};
  for(const projectId of ids) {
    const version=(versions as Record<string,unknown>)[projectId];
    if(typeof version!=="number" || !Number.isSafeInteger(version) || version<0) throw invalidField();
    read[projectId]=version;
  }
  return {operationId,linkId:localId(linkId),projectIds:ids.sort(),versions:read};
}
/** Opens an attempt to link the PM's own projects to one HubSpot Project (design §6.5), before the page reads it again and
 * sends the link. The same attempt asked again (its answer was lost) is told as it is now: never opened again, never given
 * more time (D01). Refused while another attempt of a project is open (HUBSPOT_LINK_IN_PROGRESS), or when an attempt was
 * opened since the page read the project (HUBSPOT_LINK_SUPERSEDED, D03). Never reads or writes HubSpot. */
export async function openLinkOperation(actor:Actor,raw:Record<string,unknown>,deps:BindingDeps) {
  if(actor.role!=="project") throw forbidden();
  const input=parseOpen(raw),{config}=deps;
  if(config.intakeUnit!=="project") throw unavailable();
  if(!bindingEnabled(config)) throw disabled();
  return settled(deps.db.transaction(async c=>{
    await recheck(c,actor);
    const conn=await hsConnection(c,config),now=await hsNow(c);
    if(conn.mode==="off") throw unavailable();
    // The projects in ID order: this PM's own, none under a deletion lock, all of one customer.
    const projects:RowDataPacket[]=[];
    for(const projectId of input.projectIds) projects.push(await ownProject(c,actor,projectId));
    if(new Set(projects.map(project=>String(project.client_id))).size!==1) throw invalidField();
    // The HubSpot Project: one this account may open, on this connection (D04), before anything is said of an attempt.
    const [link]=await hsRows(c,psql.P72,input.linkId);
    if(!link || link.origin!=="hubspot" || link.connection_id!==conn.id || !(await visibleProjectLink(c,actor,link,true))) throw hidden();
    // The same attempt asked again: as it is now (re-check 2).
    const known=await lockedOperation(c,input.operationId);
    if(known) {
      if(known.actorEmail!==actor.email || known.linkId!==input.linkId || known.connectionId!==String(conn.id) || known.projectIds.join("\n")!==input.projectIds.join("\n")) throw operationConflict();
      if(known.state==="open") await stillOpen(c,known,now);
      return {operationId:known.operationId,linkId:known.linkId,projectIds:known.projectIds,state:known.state,openedMs:known.openedMs,expiresMs:known.expiresMs};
    }
    // It can take a project now (as the link will ask again): not waiting for a review, read in full, not linked one-to-one.
    linkable(link,Number(link.revision));
    let after=0;
    for(const projectId of input.projectIds) {
      // An attempt past its time is voided whole; it holds nothing any more (D05).
      await voidExpiredOperations(c,projectId,now);
      const latest=await latestOperation(c,projectId,true);
      if(versionOf(latest)!==input.versions[projectId]) throw operationSuperseded();
      if(latest && latest.state==="open") {
        // Said only of this account's own attempt, to a HubSpot Project it may still see (D04); otherwise when it ends.
        const target=latest.actorEmail===actor.email ? await attemptTarget(c,actor,latest.linkId) : null;
        throw new HubSpotLinkInProgress(target ? {operationId:latest.operationId,...target} : null,latest.expiresMs);
      }
      after=Math.max(after,versionOf(latest));
    }
    const times=await insertOperation(c,{operationId:input.operationId,projectIds:input.projectIds,linkId:input.linkId,connectionId:String(conn.id),actorEmail:actor.email},now,after);
    return {operationId:input.operationId,linkId:input.linkId,projectIds:input.projectIds,state:"open" as const,...times};
  }));
}
/** Settles an attempt of the PM's own (design §6.5): an attempt that is still open, or past its time, is voided whole, so
 * no request of it can be written after this. The answer says how the attempt ended, what the project has now in
 * respect of the attempt's HubSpot Project (`linked`, `elsewhere`, `unlinked`) and the project's version. The HubSpot
 * Project is described only where this account may see it now. Changes no revision and no automatic-Ticket setting, and
 * never reads or writes HubSpot; works with linking switched off (what is on its way must be able to end). */
export async function settleLinkOperation(actor:Actor,operationIdRaw:string,raw:Record<string,unknown>,deps:BindingDeps) {
  if(actor.role!=="project") throw forbidden();
  const operationId=operationIdRaw;
  if(typeof operationId!=="string" || !operationIdPattern.test(operationId) || Object.keys(raw).some(key=>key!=="projectId")) throw invalidField();
  const projectId=localId(raw.projectId);
  return settled(deps.db.transaction(async c=>{
    await recheck(c,actor);
    await hsConnection(c,deps.config);
    const now=await hsNow(c);
    // Its projects first, in ID order (all this PM's own now), then its rows.
    const members=(await hsRows(c,osql.O07,operationId)).map(row=>String(row.project_id));
    if(!members.includes(projectId)) throw hidden();
    for(const member of [...members].sort()) await ownProject(c,actor,member);
    const operation=await lockedOperation(c,operationId);
    if(!operation || operation.actorEmail!==actor.email || !operation.projectIds.includes(projectId)) throw hidden();
    if(operation.state==="open") {
      await endOperation(c,operationId,"voided",now);
      operation.state="voided";
      await audit(c,actor,"hubspot.project.bind_settle",operation.linkId,{operationId,projectIds:operation.projectIds});
    }
    // What the project has now, in respect of this attempt's HubSpot Project: never "not linked" for a project linked elsewhere.
    const current=await linkNow(c,actor,projectId,true),target=await attemptTarget(c,actor,operation.linkId);
    const status=current.status==="unlinked" ? "unlinked" as const : current.linkId===operation.linkId ? "linked" as const : "elsewhere" as const;
    return {operationId,projectId,operationState:operation.state,version:versionOf(await latestOperation(c,projectId,true)),
      current:{status,...(status==="linked" ? {autoTicket:current.autoTicket} : {})},...(target ? {target} : {})};
  }));
}
/** What the project's edit form goes by (design §6.5, D05): what the PM's own project is linked to now, its version, and
 * its latest attempt: how it stands, whether it is this account's own, and whether it still holds the project (`live`:
 * open and in time; one past its time holds nothing and is voided by the next attempt). The attempt's ID and HubSpot
 * Project are told only of this account's own attempt, and the HubSpot Project only where it may see it now. Read only. */
export async function linkOperationOf(actor:Actor,query:{projectId?:unknown},deps:BindingDeps) {
  if(actor.role!=="project") throw forbidden();
  const projectId=localId(query.projectId);
  return deps.db.transaction(async c=>{
    await recheck(c,actor);
    await hsConnection(c,deps.config);
    const now=await hsNow(c);
    await ownProject(c,actor,projectId);
    const current=linkView(await linkNow(c,actor,projectId,false)),latest=await latestOperation(c,projectId,false);
    if(!latest) return {projectId,current,version:0,operation:null};
    const mine=latest.actorEmail===actor.email,target=mine ? await attemptTarget(c,actor,latest.linkId) : null;
    return {projectId,current,version:versionOf(latest),operation:{state:latest.state,mine,live:latest.state==="open" && latest.expiresMs>now,expiresMs:latest.expiresMs,
      endedMs:latest.endedMs,...(mine ? {operationId:latest.operationId} : {}),...(target ? {target} : {})}};
  });
}
