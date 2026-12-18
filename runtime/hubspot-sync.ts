import { randomUUID } from "node:crypto";
import { hubspotProjectSql } from "../db/hubspot-project-sql.ts";
import { hubspotProjectScope } from "../db/hubspot-project-scope.ts";
import { publicScopeConflict } from "../db/hubspot-api-access.ts";
import type { PoolConnection,RowDataPacket } from "mysql2/promise";
import { hubspotSql as sql } from "../db/hubspot-sql.ts";
import { setHubSpotOutboundWaker,hsConnection,hsNow,hsRows,hsWrite,hsAudit,ingestHubSpotTicket,mergeStoredCompanyClients,one,ownedConnection,requestSnapshot,updateHubSpotLink,dateInstant,ticketIds,validHubSpotId,type HubSpotConfig,type HubSpotTicket } from "../db/hubspot-integration.ts";
import { dispatchHubSpotHead,enqueueHubSpotReworks,enqueueHubSpotStartDates,reconcileLink,retryAt,type HubSpotWorkerOptions } from "./hubspot-jobs.ts";
export {HubSpotRejectedWrite,type HubSpotTransport,type HubSpotWorkerOptions} from "./hubspot-jobs.ts";
export type {HubSpotConfig,HubSpotTicket} from "../db/hubspot-integration.ts";
import type { HubSpotDatabase } from "../db/hubspot-integration.ts";
import { advanceProjectCursor,ingestHubSpotProject,ticketOverflowFlag,type HubSpotProject } from "../db/hubspot-project.ts";
import { dispatchHubSpotProjectOps,enqueueHubSpotProjectWork } from "./hubspot-project-jobs.ts";
import { storedCompanyClients } from "../db/hubspot-api-intake.ts";
import { importEnvCompanies } from "../db/hubspot-companies.ts";
import { PublicError } from "../lib/security-controls.ts";
/** `unread` (Project cursor only): Projects the search found that could not be read in full (a Ticket list too long,
 * recorded as "ticket_list_too_long", or a part of the Project answering 404, recorded as "read_incomplete") and that the
 * ledger does not hold yet. They are read again by ID each run, so one is not lost when the search window has moved past it. */
type Cursor={watermark:number;windowStart:number;upper:number;after:string|null;boundAfter:string;phase:"search"|"bound"|"idle";unread?:string[]};
const unreadLimit=200;
const leaseMs=60000;
function isNotFoundError(error:unknown) {
  return typeof error==="object" && error!==null && (error as {status?:unknown}).status===404;
}
async function markMissingRemoteLink(db:HubSpotDatabase,config:HubSpotConfig,owner:string,linkId:string,externalId:string) {
  await db.transaction(async c=>{
    const {conn,now}=await ownedConnection(c,config,owner),[l]=await hsRows(c,sql.L02,linkId);
    if(!l || l.connection_id!==conn.id || String(l.external_object_id||"")!==externalId) return;
    const flags:string[]=JSON.parse(l.intake_flags_json);
    const nextFlags=flags.includes("remote_ticket_missing") ? flags : [...flags,"remote_ticket_missing"];
    const prev=l.conflict_snapshot_json ? JSON.parse(l.conflict_snapshot_json) : null;
    const raw=JSON.parse(l.raw_snapshot_json);
    const [local]=l.request_id ? await hsRows(c,sql.B01,l.request_id) : [];
    const keepState=["history_only","staging","paused_recycled","paused_scope_mismatch"].includes(String(l.sync_state));
    const nextState=keepState ? String(l.sync_state) : "pending_review";
    if(nextFlags.length===flags.length && String(l.sync_state)===nextState && prev?.missingRemoteId===externalId) return;
    await updateHubSpotLink(c,l,{
      sync_state:nextState,
      intake_flags_json:JSON.stringify(nextFlags),
      conflict_snapshot_json:JSON.stringify({...prev,base:prev?.base??raw,local:requestSnapshot(local),remote:prev?.remote??raw,missingRemoteId:externalId})
    });
    await hsAudit(c,"hubspot.remote_missing",l.id,JSON.stringify({externalObjectId:externalId}),new Date(now).toISOString());
  });
}
export function parseHubSpotCursor(raw:string,now:number):Cursor {
  const v=JSON.parse(raw);
  const watermark=v.watermark??0;
  if(!Number.isSafeInteger(watermark) || watermark<0) throw Error("Invalid HubSpot watermark");
  if(v.unread!==undefined && (!Array.isArray(v.unread) || v.unread.length>unreadLimit || !v.unread.every(validHubSpotId))) throw Error("Invalid HubSpot cursor");
  if(v.phase==="search" || v.phase==="bound") {
    if(!Number.isSafeInteger(v.windowStart) || v.windowStart<0 || !Number.isSafeInteger(v.upper) || v.upper<v.windowStart ||
      (v.after!==null && typeof v.after!=="string") || typeof v.boundAfter!=="string") throw Error("Invalid HubSpot cursor");
    return v;
  }
  if(v.phase!==undefined && v.phase!=="idle") throw Error("Unknown HubSpot cursor phase");
  return {watermark,windowStart:Math.max(0,watermark-60000),upper:Math.max(watermark,now),after:null,boundAfter:"",phase:"search",...(v.unread?.length ? {unread:v.unread} : {})};
}
/** Plan v3 §3.4: a company's display name is read only for companies the settings do not know (staged, project-only). */
async function withCompanyName(transport:HubSpotWorkerOptions["transport"],config:HubSpotConfig,project:HubSpotProject):Promise<HubSpotProject> {
  const id=project.primaryCompanyId;
  if(!id || Object.hasOwn(config.companyClients,id) || !transport.readCompanyName) return project;
  return {...project,primaryCompanyName:await transport.readCompanyName(id,AbortSignal.timeout(10000))};
}
/** What a failed read of one Project means. "gone": HubSpot no longer has the Project itself. "overflow" and "partial": the
 * Project is there, but its association list is too long, or a company, Deal or Ticket read made with it answered 404 (the
 * transport reports the association lists as an unavailable read). These belong to that one Project and never stop a run.
 * null: not about one Project (credentials, rate limits, the lease, a malformed answer), handled as it always was. */
function projectReadFailure(error:unknown):"gone"|"overflow"|"partial"|null {
  const failure=error as {projectMissing?:boolean;associationMissing?:boolean;accountUnavailable?:boolean}|null;
  // The account check made before the read failed: that says nothing about this Project, whatever its status code.
  if(failure?.accountUnavailable===true) return null;
  if(failure?.projectMissing===true) return "gone";
  if(isOverflowError(error)) return "overflow";
  return failure?.associationMissing===true || isNotFoundError(error) ? "partial" : null;
}
/** Projects recorded as "not kept for another read" by this process, so that the record is written once and not each run. */
const unkept=new Set<string>();
/** D-SYNC-1 §9.3 item 2: the Project search window, with the same overlap, page-commit and saturation rules as Tickets. */
export async function pollProjects(state:{opts:HubSpotWorkerOptions},owner:string,check:()=>void) {
  const {db,config,transport}=state.opts;
  if(!transport.projectPage || !transport.readProject) throw Error("HubSpot Project transport unavailable");
  const loaded=await db.transaction(async c=>{
    const {conn,now}=await ownedConnection(c,config,owner),raw=String(conn.project_cursor_json??"{}");
    return {raw,cursor:parseHubSpotCursor(raw,now)};
  });
  let previous=loaded.raw,cursor:Cursor=loaded.cursor;
  const unread=new Set(cursor.unread ?? []);
  const save=async(change:Cursor)=>{
    check();
    const next:Cursor={...change};
    if(unread.size) next.unread=[...unread]; else delete next.unread;
    const text=JSON.stringify(next);
    await db.transaction(c=>advanceProjectCursor(c,config,owner,previous,text));
    previous=text;cursor=next;
  };
  if(JSON.stringify(cursor)!==previous) await save(cursor);
  // 2026-12-11: the link revision as it is before a Project is read from HubSpot. The ingest drops the read if a person
  // changed the link meanwhile (set aside, restored, completed), instead of applying an answer that is older than their action.
  const seenLink=(externalId:string)=>db.transaction(async c=>{const {conn}=await ownedConnection(c,config,owner);
    const [row]=await hsRows(c,hubspotProjectSql.P01,conn.id,externalId);return {revision:row ? Number(row.revision) : null}});
  // Many-to-one Spec §5: a Project that cannot be read in full stops that one Project only; the page, the cursor and every
  // other Project go on. One the ledger holds is marked there (too many associations) or simply read again by the round
  // of known Projects. One the ledger does not hold has no row to mark, so its ID is kept with the cursor and read again
  // each run (it may never come back through the search window). The ID and its one audit record are committed together,
  // so a run that fails afterwards neither loses the ID nor records it twice.
  const listed=(externalId:string)=>!config.intakeProjectAllowlist?.length || config.intakeProjectAllowlist.includes(externalId);
  const keepUnread=async(externalId:string,reason:"ticket_list_too_long"|"read_incomplete")=>{
    if(unread.has(externalId)) return;
    const full=unread.size>=unreadLimit;
    // Recorded once as not kept while the list stays full; kept as soon as there is room again.
    if(full && unkept.has(externalId)) return;
    if(!full) unread.add(externalId);
    const next:Cursor={...cursor,unread:[...unread]},text=JSON.stringify(next);
    check();
    await db.transaction(async c=>{
      if(!full) await advanceProjectCursor(c,config,owner,previous,text);
      const {now}=await ownedConnection(c,config,owner);
      // More waiting than are kept (never seen in practice): not read again by itself, so the record says so.
      await hsAudit(c,"hubspot.project_read_skipped",externalId,JSON.stringify({externalProjectId:externalId,reason,known:false,kept:!full}),new Date(now).toISOString());
    });
    if(full) unkept.add(externalId);
    else {unkept.delete(externalId);previous=text;cursor=next;}
  };
  /** A Project found by the search or the allowlist: read and taken in; false when it could not be read this run. */
  const take=async(id:string,seen:{revision:number|null})=>{
    try {
      const project=await transport.readProject!(id,AbortSignal.timeout(10000));
      if(project.id!==id) throw Error("HubSpot read returned another Project");
      check();
      await ingestHubSpotProject(db,config,owner,await withCompanyName(transport,config,project),seen);
      return project;
    } catch(err) {
      const kind=projectReadFailure(err);
      if(kind===null) throw err;
      if(kind==="gone") return null;
      if(seen.revision===null) await keepUnread(id,kind==="overflow" ? "ticket_list_too_long" : "read_incomplete");
      else await markIncompleteRead(db,config,owner,id,seen.revision,kind);
      return null;
    }
  };
  for(const id of [...unread]) {
    check();
    const seen=await seenLink(id);
    // In the ledger by now (taken in, or linked by a person): the round of known Projects reads it from here on. Outside
    // an allowlist set since: no longer this application's to read.
    if(seen.revision!==null || !listed(id)) {unread.delete(id);continue;}
    try {
      const project=await transport.readProject(id,AbortSignal.timeout(10000));
      if(project.id!==id) throw Error("HubSpot read returned another Project");
      await ingestHubSpotProject(db,config,owner,await withCompanyName(transport,config,project),seen);
      unread.delete(id);
    } catch(err) {
      // Only the Project itself answering 404 proves it is gone. Still unreadable in part: it stays for the next run.
      const kind=projectReadFailure(err);
      if(kind===null) throw err;
      if(kind==="gone") unread.delete(id);
      else console.warn("HubSpot Project still unread",{externalProjectId:id});
    }
  }
  if(unread.size!==(cursor.unread?.length ?? 0)) await save(cursor);
  // Spec §9.17: an allowlisted Project not taken in yet is read by ID each run, so adding it to the list needs no edit in HubSpot.
  for(const id of config.intakeProjectAllowlist ?? []) {
    check();
    const known=await db.transaction(async c=>{const {conn}=await ownedConnection(c,config,owner);return (await hsRows(c,hubspotProjectSql.P01,conn.id,id)).length>0});
    // One kept for another read has just been read again above.
    if(known || unread.has(id)) continue;
    await take(id,{revision:null});
  }
  const offsets=new Set<string>();
  while(cursor.phase==="search") {
    check();
    const page=await transport.projectPage({windowStart:cursor.windowStart,upper:cursor.upper,after:cursor.after},AbortSignal.timeout(10000));
    if(page.ids.length>100 || page.after!==null && (page.after===cursor.after || offsets.has(page.after) || page.after.length>255)) throw Error("HubSpot Project page boundary is ambiguous");
    if(page.after!==null) offsets.add(page.after);
    const times=new Set<number>();
    let readable=0;
    for(const id of page.ids) {
      check();
      if(!validHubSpotId(id)) throw Error("Invalid Project ID in poll");
      // Under an allowlist a Project neither listed nor already linked is never read: its faults cannot hold up the page.
      if(config.intakeProjectAllowlist?.length && !config.intakeProjectAllowlist.includes(id) &&
        !(await db.transaction(async c=>{const {conn}=await ownedConnection(c,config,owner);return (await hsRows(c,hubspotProjectSql.P01,conn.id,id)).length>0}))) continue;
      // One kept for another read was read at the start of this run and is still unread: not asked a second time.
      if(unread.has(id)) continue;
      const project=await take(id,await seenLink(id));
      if(!project) continue;
      times.add(dateInstant(project.properties.hs_lastmodifieddate));readable++;
    }
    if(page.after!==null && readable>=50 && times.size===1) throw Error("HubSpot Project timestamp page requires ID slicing");
    await save(page.after===null ? {...cursor,phase:"bound",after:null,boundAfter:""} : {...cursor,after:page.after});
  }
  // Review #6: known Projects are re-read by ID, so a Project moved out of the pipeline, archived or deleted is noticed.
  while(cursor.phase==="bound") {
    check();
    const links=await db.transaction(async c=>{const {conn}=await ownedConnection(c,config,owner);
      return hsRows(c,hubspotProjectSql.P80,conn.id,cursor.boundAfter)});
    for(const link of links) {
      check();
      const seen=await seenLink(String(link.external_project_id));
      try {
        const project=await transport.readProject(String(link.external_project_id),AbortSignal.timeout(10000));
        if(project.id!==String(link.external_project_id)) throw Error("HubSpot read returned another Project");
        await ingestHubSpotProject(db,config,owner,await withCompanyName(transport,config,project),seen);
      } catch(err) {
        // Only the Project itself answering 404 proves it is gone. A known Project whose company, Deal or Ticket list answers
        // 404 (the transport reports that as an unavailable read), or anything else read with it, is left for the next round:
        // one Project must not hold up the others, the cursor or the Ticket poll.
        const kind=projectReadFailure(err);
        if(kind===null) throw err;
        if(kind==="gone") await markMissingProject(db,config,owner,String(link.id),seen.revision);
        else await markIncompleteRead(db,config,owner,String(link.external_project_id),seen.revision,kind);
      }
    }
    await save(links.length===50 ? {...cursor,boundAfter:String(links.at(-1)!.id)} : {...cursor,watermark:cursor.upper,phase:"idle",after:null,boundAfter:""});
  }
}
async function markMissingProject(db:HubSpotDatabase,config:HubSpotConfig,owner:string,linkId:string,seenRevision:number|null) {
  await db.transaction(async c=>{
    const {now}=await ownedConnection(c,config,owner);
    const [link]=await hsRows(c,"SELECT * FROM hubspot_project_links WHERE id=? FOR UPDATE",linkId);
    // A person changed the link while HubSpot was being read: their action is newer than this answer.
    if(link && Number(link.revision)!==seenRevision) return;
    // A history-only link (a legacy intake kept as history, or a Project a PM set aside) has nothing waiting on HubSpot.
    if(!link || link.sync_state==="paused_recycled" || link.sync_state==="history_only") return;
    const flags:string[]=JSON.parse(link.intake_flags_json);
    if(flags.includes("remote_project_missing") && (link.sync_state==="pending_review" || link.sync_state==="staging")) return;
    // Unaccepted staging stays staging (nothing local depends on it); anything with local work goes to review. A Project
    // shared by several AIGC projects has local work too: it is reviewed and stays linked (many-to-one Spec §5).
    const state=link.request_id || link.project_id || link.binding_model==="shared" ? "pending_review" : "staging";
    one(await hsWrite(c,"UPDATE hubspot_project_links SET intake_flags_json=?,sync_state=?,revision=revision+1 WHERE id=? AND revision=?",
      JSON.stringify([...new Set([...flags,"remote_project_missing"])]),state,link.id,link.revision));
    await hsAudit(c,"hubspot.project_missing",link.id,JSON.stringify({externalProjectId:link.external_project_id}),new Date(now).toISOString());
  });
}
const isOverflowError=(error:unknown)=>(error as {associationOverflow?:boolean}|null)?.associationOverflow===true;
/** Many-to-one Spec §5: a known Project whose Ticket list could not be read in full is marked once (and audited once); its
 * state and everything else on the row stay as they are. The next complete read removes the mark. A Project not yet in the
 * ledger leaves no row; pollProjects keeps its ID with the cursor instead. */
async function markIncompleteRead(db:HubSpotDatabase,config:HubSpotConfig,owner:string,externalId:string,seenRevision:number|null,kind:"overflow"|"partial") {
  const reason=kind==="partial"?"read_incomplete":"ticket_list_too_long";
  console.warn("HubSpot Project skipped",{externalProjectId:externalId,reason});
  await db.transaction(async c=>{
    const {conn,now}=await ownedConnection(c,config,owner);
    const [link]=await hsRows(c,hubspotProjectSql.P01,conn.id,externalId);
    if(!link || Number(link.revision)!==seenRevision || link.sync_state==="paused_recycled" || link.sync_state==="history_only") return;
    // Reuse the incomplete-list hold for shared Projects. Leave one-to-one reads unchanged.
    if(kind==="partial" && link.binding_model!=="shared")return;
    const flags:string[]=JSON.parse(link.intake_flags_json);
    if(flags.includes(ticketOverflowFlag)) return;
    one(await hsWrite(c,hubspotProjectSql.P13,JSON.stringify([...flags,ticketOverflowFlag]),String(link.sync_state),link.conflict_snapshot_json ?? null,link.id,link.revision));
    await hsAudit(c,"hubspot.project_read_skipped",link.id,JSON.stringify({externalProjectId:externalId,reason}),new Date(now).toISOString());
  });
}
type State={opts:HubSpotWorkerOptions;base:HubSpotConfig;imported?:boolean;refresher?:ReturnType<typeof setInterval>;stopping:boolean;timer?:ReturnType<typeof setTimeout>;launch?:Promise<string>;running?:Promise<void>;id?:string;failures:number;again?:boolean};
const symbol=Symbol.for("lifewood.hubspot.sync");
const shared=globalThis as typeof globalThis & {[symbol]?:State};
function service() {
  const s=shared[symbol];
  if(!s || s.stopping) throw Object.assign(Error("HubSpot integration is unavailable"),{status:503});
  return s;
}
export function getHubSpotConfig():HubSpotConfig {return service().opts.config}
/** Plan v3 §3.2: the company settings (hubspot_company_clients) are read before every run and right after a person changes
 * them; environment mappings are imported into them once per start. Ticket intake mode reads none. */
export async function refreshStoredCompanyClients(s:State=service()) {
  if(s.base.intakeUnit!=="project") return;
  // The one-time import is idempotent; a failure (another instance importing at the same moment) is retried next time.
  if(!s.imported) {
    try {await importEnvCompanies(s.opts.db,s.base);s.imported=true;}
    catch(error) {console.warn("HubSpot company import deferred",{error:String(error)});}
  }
  s.opts={...s.opts,config:mergeStoredCompanyClients(s.base,await storedCompanyClients(s.opts.db))};
}
/** Plan v3 §2.3: put a reviewed Project's Primary company back in HubSpot (outside any transaction). */
export async function setHubSpotProjectPrimaryCompany(externalId:string,companyId:string) {
  if(!validHubSpotId(externalId) || !validHubSpotId(companyId)) throw Object.assign(Error("Invalid HubSpot ID"),{status:422});
  const {transport}=service().opts;
  if(!transport.setProjectPrimaryCompany) throw Object.assign(Error("HubSpot Project transport unavailable"),{status:503});
  try {await transport.setProjectPrimaryCompany(externalId,companyId,AbortSignal.timeout(15000));}
  catch(error) {
    // Review finding 4: say why HubSpot did not take the change, instead of a generic server error.
    const status=Number((error as {status?:unknown})?.status);
    if(status>=400 && status<500) throw new PublicError("HubSpot refused the change ("+status+"). Check the integration's HubSpot permissions, or correct the company in HubSpot.",409,"HUBSPOT_WRITE_REFUSED");
    if(status===502) throw new PublicError("HubSpot did not confirm the restored company. Check the project's companies in HubSpot.",502,"HUBSPOT_RESTORE_UNVERIFIED");
    throw error;
  }
}
/** Plan v2 §7: the live HubSpot Project behind a staged link, read outside any transaction. */
export async function readHubSpotProjectLive(externalId:string,purpose?:"close"):Promise<HubSpotProject> {
  if(!validHubSpotId(externalId)) throw Object.assign(Error("Invalid HubSpot Project ID"),{status:422});
  const {config,transport}=service().opts;
  if(!transport.readProject) throw Object.assign(Error("HubSpot Project transport unavailable"),{status:503});
  const project=await transport.readProject(externalId,AbortSignal.timeout(10000),purpose);
  if(project.portalId!==config.portalId || project.id!==externalId) throw Object.assign(Error("HubSpot Project changed"),{status:409});
  return purpose==="close"?project:withCompanyName(transport,config,project);
}
export async function readHubSpotTicket(id:string):Promise<HubSpotTicket> {
  if(!validHubSpotId(id)) throw Object.assign(Error("Invalid ticket ID"),{status:422});
  const {config,db,transport}=service().opts;
  await db.transaction(async c=>{if((await hsConnection(c,config)).mode==="off") throw Object.assign(Error("HubSpot is disabled"),{status:503})});
  const ticket=await transport.read(id,AbortSignal.timeout(10000));
  if(ticket.portalId!==config.portalId || !ticketIds(ticket).includes(id)) throw Object.assign(Error("Ticket identity changed"),{status:409});
  return ticket;
}
/** D-SYNC-1 review #5: live Ticket IDs of the HubSpot Project bound to a local project (null when none is bound), with the
 * Project they were read from: a project can be taken off one HubSpot Project and linked to another while HubSpot is being
 * read (many-to-one Spec, round 4), and the caller holds the list to the Project the project is linked to by then. */
export async function readHubSpotProjectMembers(projectId:string):Promise<{externalProjectId:string;ticketIds:string[]}|null> {
  const {config,db,transport}=service().opts;
  const external=await db.transaction(async c=>{
    const link=(await hubspotProjectScope(c,projectId,{lock:false}).catch(publicScopeConflict))?.projectLink;
    return link?.external_project_id ? String(link.external_project_id) : null;
  });
  if(!external) return null;
  if(!transport.readProject) throw Object.assign(Error("HubSpot Project transport unavailable"),{status:503});
  const project=await transport.readProject(external,AbortSignal.timeout(10000));
  if(project.portalId!==config.portalId || project.id!==external || project.archived) throw Object.assign(Error("HubSpot Project changed"),{status:409});
  return {externalProjectId:external,ticketIds:project.ticketIds};
}
export function reconcileHubSpotLink(id:string,authorize:(c:PoolConnection,link:RowDataPacket)=>Promise<void>) {
  return reconcileLink(service().opts,id,authorize);
}
async function pollRun(state:State,owner:string) {
  const {db,config,transport}=state.opts;
  let running=true,renewFailure=false;
  const renewal=setInterval(()=>{
    if(!running) return;
    void db.transaction(async c=>{
      const {conn,now}=await ownedConnection(c,config,owner);
      one(await hsWrite(c,sql.C05,now+leaseMs,conn.id,owner,now));
    }).catch(()=>{renewFailure=true});
  },20000);
  renewal.unref();
  const check=()=>{if(state.stopping || renewFailure) throw Error("HubSpot synchronization interrupted")};
  async function read(id:string) {
    check();
    if(!validHubSpotId(id)) throw Error("Invalid ticket ID in poll");
    const ticket=await transport.read(id,AbortSignal.timeout(10000));
    if(!ticketIds(ticket).includes(id)) throw Error("HubSpot read returned another ticket");
    check();
    const result=await ingestHubSpotTicket(db,config,owner,ticket);
    return {result,modified:dateInstant(ticket.properties.hs_lastmodifieddate)};
  }
  async function cas(previous:string,next:Cursor) {
    check();
    await db.transaction(async c=>{
      const {conn,now}=await ownedConnection(c,config,owner);
      if(conn.cursor_json!==previous) throw Error("HubSpot cursor changed");
      one(await hsWrite(c,sql.C06,JSON.stringify(next),conn.id,owner,now));
    });
  }
  try {
    const initial=await db.transaction(async c=>{
      const {conn,now}=await ownedConnection(c,config,owner);
      return {raw:String(conn.cursor_json),cursor:parseHubSpotCursor(conn.cursor_json,now),events:await hsRows(c,sql.E03,conn.id,now)};
    });
    for(const e of initial.events) {
      check();
      let result:string="received";
      try {result=(await read(e.external_object_id)).result} catch(err) {if(isNotFoundError(err) || Number(e.attempts)>=7) result="failed"}
      await db.transaction(async c=>{
        const {now}=await ownedConnection(c,config,owner);
        await hsWrite(c,sql.E04,result,retryAt(now,Number(e.attempts)+1),e.id);
      });
    }
    if(config.intakeUnit==="project") await pollProjects(state,owner,check);
    let cursor=initial.cursor,previous=initial.raw;
    if(JSON.stringify(cursor)!==previous) {await cas(previous,cursor);previous=JSON.stringify(cursor)}
    const offsets=new Set<string>();
    while(cursor.phase!=="idle") {
      check();
      let next:Cursor;
      if(cursor.phase==="search") {
        const page=await transport.page({windowStart:cursor.windowStart,upper:cursor.upper,after:cursor.after},AbortSignal.timeout(10000));
        if(page.ids.length>100 || page.after!==null && (page.after===cursor.after || offsets.has(page.after) || page.after.length>255)) throw Error("HubSpot page boundary is ambiguous");
        if(page.after!==null) offsets.add(page.after);
        const times=new Set<number>();
        let readable=0;
        for(const id of page.ids) {
          try { times.add((await read(id)).modified); readable++; }
          catch(err) { if(!isNotFoundError(err)) throw err; }
        }
        // The provider search sorts on mtime only. A saturated millisecond needs ID slicing before this watermark can move.
        if(page.after!==null && readable>=50 && times.size===1) throw Error("HubSpot timestamp page requires ID slicing");
        next={...cursor,after:page.after,phase:page.after===null?"bound":"search"};
      } else {
        const links=await db.transaction(async c=>{const {conn}=await ownedConnection(c,config,owner);return hsRows(c,sql.L03,conn.id,cursor.boundAfter)});
        for(const link of links) {
          check();
          try {
            const flags:string[]=JSON.parse(String(link.intake_flags_json||"[]"));
            // Reconciliation reads may 404 (a returned ID not visible yet): that never marks this link's own Ticket missing.
            if(link.head_sequence_no!=null || flags.includes("verify_completion_receipt"))
              try {await reconcileLink(state.opts,link.id,async c=>{await ownedConnection(c,config,owner)})} catch(err) {if(!isNotFoundError(err)) throw err}
            if(link.external_object_id) await read(link.external_object_id);
          } catch(err) {
            if(!isNotFoundError(err)) throw err;
            await markMissingRemoteLink(db,config,owner,link.id,String(link.external_object_id||""));
          }
        }
        next=links.length===50 ? {...cursor,boundAfter:links[links.length-1].id} : {...cursor,watermark:cursor.upper,phase:"idle",after:null,boundAfter:""};
      }
      await cas(previous,next);cursor=next;previous=JSON.stringify(next);
    }
    // D-SYNC-1 §9.11: Project-mode outbound work is queued inside the same lease, after inbound state is current.
    if(config.intakeUnit==="project") {check();await enqueueHubSpotProjectWork(state.opts,owner)}
    if(config.ticketUpdateEnabled && config.reworkWriteEnabled) {check();await enqueueHubSpotReworks(state.opts,owner)}
    if(config.ticketUpdateEnabled) {check();await enqueueHubSpotStartDates(state.opts,owner)}
    for(let i=0;i<50;i++) {check();if(!await dispatchHubSpotHead(state.opts,owner)) break}
    if(config.intakeUnit==="project") {check();await dispatchHubSpotProjectOps(state.opts,owner)}
  } finally {
    running=false;clearInterval(renewal);
    await db.transaction(async c=>{const conn=await hsConnection(c,config);await hsWrite(c,sql.C07,conn.id,owner)});
  }
}
function schedule(s:State,ms:number) {
  if(s.stopping) return;
  if(s.timer) clearTimeout(s.timer);
  const waitMs=Math.min(900000,Math.max(0,ms));
  s.timer=setTimeout(()=>{void launch(s).catch(()=>{s.failures++;schedule(s,retryAt(Date.now(),s.failures)-Date.now())})},waitMs);
  s.timer.unref();
}
async function launch(s:State):Promise<string> {
  if(s.id) return s.id;
  if(s.launch) return s.launch;
  s.launch=(async()=>{
    const {config,db}=s.opts,owner=randomUUID();
    const elected=await db.transaction(async c=>{
      let [conn]=await hsRows(c,sql.C01);
      if(!conn) {
        one(await hsWrite(c,sql.C02,randomUUID(),config.portalId,config.pipelineId,"{}"));
        [conn]=await hsRows(c,sql.C01);
      }
      if(conn.portal_id!==config.portalId || conn.pipeline_id!==config.pipelineId || conn.mode==="off") throw Object.assign(Error("HubSpot connection unavailable"),{status:503});
      const now=await hsNow(c);
      if(conn.lease_owner && Number(conn.lease_until_ms)>now) return String(conn.lease_owner);
      one(await hsWrite(c,sql.C04,owner,now+leaseMs,conn.id,now));
      return owner;
    });
    if(elected!==owner) {schedule(s,60000);return elected}
    s.id=owner;
    s.running=refreshStoredCompanyClients(s).then(()=>pollRun(s,owner)).then(()=>{s.failures=0},()=>{s.failures++;console.warn("HubSpot synchronization incomplete",{runId:owner,attempt:s.failures})}).finally(()=>{
      // Iteration A: a wake that arrived during this run (its write may have missed the outbound step) runs again at once.
      const again=s.again;s.again=false;
      s.id=undefined;s.running=undefined;schedule(s,s.failures?retryAt(Date.now(),s.failures)-Date.now():again?0:60000);
    });
    return owner;
  })();
  try{return await s.launch}finally{s.launch=undefined}
}
export async function requestHubSpotSync() {
  const s=service();s.failures=0;
  if(s.id) s.again=true;
  return {runId:await launch(s)};
}
export function startHubSpotSync(opts:HubSpotWorkerOptions) {
  if(shared[symbol] && !shared[symbol]!.stopping) throw Error("HubSpot worker already started");
  const state:State={opts,base:opts.config,stopping:false,failures:0};
  shared[symbol]=state;schedule(state,0);
  // Iteration A: AIGC-side writes (Ticket create/close, accepted HubSpot Projects) wake the sync instead of waiting for the poll.
  setHubSpotOutboundWaker(()=>requestHubSpotSync());
  // Review finding 7: every instance (not only the poll leader) serves requests with the current company settings.
  const refresh=()=>void refreshStoredCompanyClients(state).catch(error=>console.warn("HubSpot company settings refresh failed",{error:String(error)}));
  if(opts.config.intakeUnit==="project") {refresh();state.refresher=setInterval(refresh,60000);state.refresher.unref();}
  return async()=>{
    state.stopping=true;setHubSpotOutboundWaker(null);if(state.timer) clearTimeout(state.timer);if(state.refresher) clearInterval(state.refresher);
    try {await state.launch}finally{await state.running;if(shared[symbol]===state) delete shared[symbol]}
  };
}
