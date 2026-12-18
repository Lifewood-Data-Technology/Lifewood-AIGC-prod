import { createHash } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { env } from "../runtime/node-environment";
import { getHubSpotConfig, readHubSpotTicket } from "../runtime/hubspot-sync";
import { hashHubSpotProperties, hubspotPropertyNames } from "../lib/hubspot-contract";
import { companyForLink, ticketInLinkScope, dateInstant, hsConnection, hsRows, localReworkEcho, matchesLegacyInbound, requestSnapshot, resumeQueuedJobsAfterReview, reviseFromHubSpot, safeTicket, sameTicketProperties, ticketIds, updateHubSpotLink, validHubSpotId, type HubSpotConfig, type HubSpotDatabase, type HubSpotTicket } from "./hubspot-integration";
import { hubspotSql as sql } from "./hubspot-sql";
import { hubspotProjectSql as psql } from "./hubspot-project-sql";
import type { HubSpotHeldElsewhere } from "../lib/hubspot-contract";
import { hubspotProjectScope } from "./hubspot-project-scope";
import { audit, canResolveTicketDiff, connectionFor, conflict, hidden, invalidField, priorReceipt, publicScopeConflict, recheck, recordReceipt, visibleLink, type Actor } from "./hubspot-api-access";
import { boundCreates } from "./hubspot-project";

type Ticket=HubSpotTicket;
interface DiffService {config:HubSpotConfig;db:HubSpotDatabase;read:(id:string)=>Promise<Ticket>}
function runtimeService():DiffService { return {config:getHubSpotConfig(),db:env.DB,read:readHubSpotTicket}; }
const snapshotProperties=(ticket:Ticket|undefined) => Object.fromEntries(hubspotPropertyNames
  .filter(key=>ticket?.properties && Object.hasOwn(ticket.properties,key)).map(key=>[key,ticket!.properties[key]]));
const localProperties=(request:RowDataPacket|null) => request ? requestSnapshot(request) : {};
/** The IDs a stored Ticket snapshot answers to: its own and the ones merged into it. */
function snapshotIds(snapshot:unknown) {
  const ticket=snapshot as {id?:unknown;properties?:{hs_merged_object_ids?:unknown}}|null|undefined;
  const merged=typeof ticket?.properties?.hs_merged_object_ids==="string" ? ticket.properties.hs_merged_object_ids.split(";").map(id=>id.trim()) : [];
  return [ticket?.id,...merged];
}
/** Round 7A, Codex review 7 (N02-B): a Ticket that a project's or a request's link holds is theirs, by every ID it has
 * (decided 2026-12-15), whatever a create of another link received or read back. Its number and content are for those
 * who can see the link that holds it. Per ID of these: `held`, another such link holds it; `hidden`, and the caller cannot
 * see that link. One read for all of them (P115). */
async function heldElsewhere(c:PoolConnection,actor:Actor,link:RowDataPacket,ids:unknown[]) {
  const wanted=[...new Set(ids.filter(validHubSpotId))],holders=new Map<string,string>();
  if(wanted.length) for(const row of (await c.execute<RowDataPacket[]>(psql.P115,[JSON.stringify(wanted),link.connection_id]))[0])
    if(String(row.link_id)!==String(link.id) && (row.project_id!=null || row.request_id!=null)) holders.set(String(row.claimed_id),String(row.link_id));
  const seen=new Map<string,boolean>(),hidden=new Set<string>();
  for(const [id,holder] of holders) {
    if(!seen.has(holder)) seen.set(holder,await visibleLink(c,actor,holder,false).then(()=>true,()=>false));
    if(!seen.get(holder)) hidden.add(id);
  }
  const said:HubSpotHeldElsewhere|undefined=hidden.size ? "hidden" : holders.size ? "visible" : undefined;
  return {held:new Set(holders.keys()),hidden,said};
}
// A previously listed staging link may since have been claimed by a shared project's create.
// Match the platform list even when a PM retained the old link ID. Existing owners still take priority.
async function visibleTicket(c:PoolConnection,actor:Actor,id:string) {
  const result=await visibleLink(c,actor,id),{link}=result;
  if(!link.project_id && !link.request_id) {
    const creates=await boundCreates(c,String(link.connection_id));
    if(creates.links.has(id) || creates.claimed.has(String(link.external_object_id))) throw hidden();
  }
  return result;
}
async function prepare(c:PoolConnection,actor:Actor,id:string,config:HubSpotConfig) {

  const connection=await connectionFor(c,config.portalId,config.pipelineId);
  await recheck(c,actor);
  const {link,request}=await visibleTicket(c,actor,id);
  if(link.connection_id!==connection.id) throw conflict();
  const data=link.conflict_snapshot_json ? JSON.parse(link.conflict_snapshot_json):null;
  const raw=JSON.parse(link.raw_snapshot_json);
  const base=data?.base ?? raw, remote=data?.remote ?? raw;
  const flags:string[]=JSON.parse(link.intake_flags_json);
  // D-SYNC-1 round-3 #1: never show another company's content; ownership is corrected in HubSpot first.
  if(flags.includes("ownership_changed") || !(await ticketInLinkScope(c,config,link,remote,publicScopeConflict))) throw conflict();
  // N02-B (Codex review 7): what a create received or read back can be another project's own Ticket. It is never this
  // link's to decide on, and where the caller cannot see the project it belongs to, nothing of it is shown.
  const owned=await heldElsewhere(c,actor,link,[...snapshotIds(remote),...snapshotIds(base)]),hide=owned.hidden.size>0;
  const businessConflict=canResolveTicketDiff(link.sync_state,data,flags) && !owned.said;
  const view={base:hide ? {} : snapshotProperties(base),local:localProperties(request),remote:hide ? {} : snapshotProperties(remote),
    baseHash:await hashHubSpotProperties(hide ? {} : base.properties || {}),remoteHash:await hashHubSpotProperties(hide ? {} : remote.properties || {}),
    expectedRevision:Number(request?.revision ?? 0),expectedPlanVersion:Number(request?.plan_version ?? 0),
    linkRevision:Number(link.revision),actions:actor.role==="project" && businessConflict ? ["keep_local","accept_remote"] : [],...(owned.said ? {heldElsewhere:owned.said} : {})};
  return {config,link,request,base,remote,view,data,flags};
}
export async function diffTicket(actor:Actor,id:string,service=runtimeService()) {return service.db.transaction(async c=>(await prepare(c,actor,id,service.config)).view);}
export async function resolveTicket(actor:Actor,id:string,input:Record<string,unknown>,service=runtimeService()) {
  if(input.decision!=="keep_local" && input.decision!=="accept_remote" || typeof input.receiptId!=="string" ||
    !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.receiptId) ||
    !["baseHash","remoteHash"].every(k=>typeof input[k]==="string" && /^[a-f0-9]{64}$/.test(String(input[k]))) ||
    !["linkRevision","expectedRevision","expectedPlanVersion"].every(k=>Number.isSafeInteger(input[k]) && Number(input[k])>=0)) throw invalidField();
  const {receiptId,decision}=input;
  const fingerprint=createHash("sha256").update(JSON.stringify([id,decision,input.baseHash,input.remoteHash,input.linkRevision,input.expectedRevision,input.expectedPlanVersion])).digest("hex");
  const inspect=async(c:PoolConnection)=>{
    const state=await prepare(c,actor,id,service.config);
    const prior=await priorReceipt(c,actor,"hubspot.diff.resolve",receiptId);
    if(prior && prior.fingerprint!==fingerprint) throw conflict();
    if(!prior) {
      if(!state.view.actions.includes(decision)) throw conflict();
      for(const k of ["baseHash","remoteHash","linkRevision","expectedRevision","expectedPlanVersion"] as const)
        if(state.view[k]!==input[k]) throw conflict();
    }
    return {...state,prior};
  };
  const pre=await service.db.transaction(inspect);
  if(pre.prior) return pre.prior.result;
  const fresh=await service.read(pre.link.external_object_id);
  const freshHash=await hashHubSpotProperties(fresh.properties);
  return service.db.transaction(async c=>{
    const {config,link,request,view,data,base,remote,flags,prior}=await inspect(c);
    if(prior) return prior.result;
    // Plan v3 §3.3 (review blocker): the same company rule as every other Ticket check, including a project confirmed in AIGC.
    const scopeLink=link.project_id ? (await hubspotProjectScope(c,link.project_id,{lock:true}).catch(publicScopeConflict))?.projectLink : undefined;
    if(fresh.archived || fresh.id!==link.external_object_id || fresh.portalId!==config.portalId || fresh.properties.hs_pipeline!==config.pipelineId ||
       fresh.properties.service_type!=="video_generation" || !remote.properties || !await sameTicketProperties(remote,fresh) || dateInstant(fresh.properties.hs_lastmodifieddate)!==Number(link.remote_modified_ms) ||
       JSON.stringify(ticketIds(fresh).slice(1).sort())!==JSON.stringify((JSON.parse(link.hs_merged_object_ids) as string[]).sort()) || fresh.primaryCompanyId!==remote.primaryCompanyId ||
       !fresh.primaryCompanyId || !companyForLink(config,scopeLink,fresh.primaryCompanyId,link.client_id)) throw conflict();
    let revision=view.expectedRevision,planVersion=view.expectedPlanVersion;
    const projectId=link.project_id || request?.project_id;
    const changeRequest=decision==="accept_remote" && projectId ? {id:receiptId,projectId,actor:actor.email,status:"requested",baseHash:view.baseHash,remoteHash:view.remoteHash,base:view.base,proposed:view.remote,local:view.local}:null;
    if(decision==="accept_remote" && !changeRequest) {
      if(!request || link.head_sequence_no!=null) throw conflict();
      const [[clock]]=await c.execute<RowDataPacket[]>(sql.K01);
      ({revision,planVersion}=await reviseFromHubSpot(c,request,fresh,config,Number(clock.now_ms),base));
    }
    const hasUncertain=link.head_sequence_no!=null && (await hsRows(c,sql.J10,link.id)).length>0;
    const needsReview=Boolean(changeRequest || hasUncertain || data?.writeResult || data?.writeOnly ||
      flags.some(f=>f===f.toUpperCase() || ["external_rework","external_hold","missing_company","missing_owner","missing_due_date","unmapped_language","missing_quantity","invalid_quantity","remote_ticket_missing","verify_completion_receipt"].includes(f)));
    const state=needsReview?"pending_review":"synced";
    const stored=JSON.parse(link.raw_snapshot_json) as HubSpotTicket;
    const snapshot:HubSpotTicket=safeTicket(fresh);
    if(localReworkEcho(stored,fresh)) snapshot.localRework=true;
    const hash=Buffer.from(freshHash,"hex");
    const upgrade=link.last_outbound_hash && stored.properties && await matchesLegacyInbound(link,stored,fresh) &&
      Buffer.from(link.last_outbound_hash).equals(link.inbound_sync_hash);
    await updateHubSpotLink(c,link,{sync_state:state,inbound_sync_hash:hash,...(upgrade?{last_outbound_hash:hash}:{}),
      raw_snapshot_json:JSON.stringify(snapshot),conflict_snapshot_json:needsReview ? JSON.stringify({...data,...(changeRequest?{changeRequest}:{}),decisionReceipt:receiptId}):null,
      base_request_revision:request?revision:null,base_plan_version:request?planVersion:null});
    if(!needsReview && link.head_sequence_no!=null) await resumeQueuedJobsAfterReview(c,link.id,view.linkRevision+1,fresh);
    const result={receiptId,decision,revision,planVersion,linkRevision:view.linkRevision+1,syncState:state,...(changeRequest?{changeRequestId:receiptId}:{})};
    const receipt={id,fingerprint,result};
    await recordReceipt(c,actor,"hubspot.diff.resolve",receiptId,receipt);
    await audit(c,actor,"hubspot.diff.resolve",receiptId,receipt);
    return result;
  });
}
export async function uncertainJobs(actor:Actor,id:string,service=runtimeService()) {
  return service.db.transaction(async c=>{
    const connection=await hsConnection(c,service.config);
    await recheck(c,actor);
    const {link}=await visibleTicket(c,actor,id);
    if(link.connection_id!==connection.id) throw conflict();
    const [jobs]=await c.execute<RowDataPacket[]>(sql.J10,[link.id]);
    // N02-B (Codex review 7): a Ticket a create received that another project or request holds is named only to those who
    // can see that one; that it is held elsewhere is said, also where it is only in what was read back of it.
    const remote=link.conflict_snapshot_json ? JSON.parse(link.conflict_snapshot_json)?.remote : null;
    const owned=await heldElsewhere(c,actor,link,[...jobs.map(job=>job.remote_object_id==null ? null : String(job.remote_object_id)),...snapshotIds(remote)]);
    return {linkId:id,executor:actor.email,portalId:connection.portal_id,pipelineId:connection.pipeline_id,...(owned.said ? {heldElsewhere:owned.said} : {}),items:jobs.map(job=>{
      const received=job.remote_object_id==null ? null : String(job.remote_object_id),held=received!==null && owned.held.has(received);
      return {sequence:String(job.sequence_no),operation:job.operation,dispatchedMs:Number(job.dispatched_ms),oldResultCode:job.result_code,resultCode:job.result_code,
        remoteObjectId:held && owned.hidden.has(received) ? null : received,...(held ? {heldElsewhere:owned.hidden.has(received) ? "hidden" : "visible"} : {})};
    })};
  });
}
