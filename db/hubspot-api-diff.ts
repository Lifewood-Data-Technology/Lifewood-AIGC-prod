import { createHash } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { env } from "../runtime/node-environment";
import { getHubSpotConfig, readHubSpotTicket } from "../runtime/hubspot-sync";
import { hashHubSpotProperties, hubspotPropertyNames } from "../lib/hubspot-contract";
import { companyForLink, ticketInLinkScope, dateInstant, hsConnection, hsRows, requestSnapshot, resumeQueuedJobsAfterReview, reviseFromHubSpot, safeTicket, ticketIds, updateHubSpotLink, type HubSpotConfig, type HubSpotDatabase, type HubSpotTicket } from "./hubspot-integration";
import { hubspotSql as sql } from "./hubspot-sql";
import { hubspotProjectSql as psql } from "./hubspot-project-sql";
import { audit, canResolveTicketDiff, connectionFor, conflict, invalidField, priorReceipt, recheck, recordReceipt, visibleLink, type Actor } from "./hubspot-api-access";

type Ticket=HubSpotTicket;
interface DiffService {config:HubSpotConfig;db:HubSpotDatabase;read:(id:string)=>Promise<Ticket>}
function runtimeService():DiffService { return {config:getHubSpotConfig(),db:env.DB,read:readHubSpotTicket}; }
const snapshotProperties=(ticket:Ticket|undefined) => Object.fromEntries(hubspotPropertyNames
  .filter(key=>ticket?.properties && Object.hasOwn(ticket.properties,key)).map(key=>[key,ticket!.properties[key]]));
const localProperties=(request:RowDataPacket|null) => request ? requestSnapshot(request) : {};
async function prepare(c:PoolConnection,actor:Actor,id:string,config:HubSpotConfig) {

  const connection=await connectionFor(c,config.portalId,config.pipelineId);
  await recheck(c,actor);
  const {link,request}=await visibleLink(c,actor,id);
  if(link.connection_id!==connection.id) throw conflict();
  const data=link.conflict_snapshot_json ? JSON.parse(link.conflict_snapshot_json):null;
  const raw=JSON.parse(link.raw_snapshot_json);
  const base=data?.base ?? raw, remote=data?.remote ?? raw;
  const flags:string[]=JSON.parse(link.intake_flags_json);
  // D-SYNC-1 round-3 #1: never show another company's content; ownership is corrected in HubSpot first.
  if(flags.includes("ownership_changed") || !(await ticketInLinkScope(c,config,link,remote))) throw conflict();
  const businessConflict=canResolveTicketDiff(link.sync_state,data,flags);
  const view={base:snapshotProperties(base),local:localProperties(request),remote:snapshotProperties(remote),
    baseHash:await hashHubSpotProperties(base.properties || {}),remoteHash:await hashHubSpotProperties(remote.properties || {}),
    expectedRevision:Number(request?.revision ?? 0),expectedPlanVersion:Number(request?.plan_version ?? 0),
    linkRevision:Number(link.revision),actions:actor.role==="project" && businessConflict ? ["keep_local","accept_remote"] : []};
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
    const [scopeLink]=link.project_id ? (await c.execute<RowDataPacket[]>(psql.P14,[link.project_id]))[0] : [];
    if(fresh.archived || fresh.id!==link.external_object_id || fresh.portalId!==config.portalId || fresh.properties.hs_pipeline!==config.pipelineId ||
       fresh.properties.service_type!=="video_generation" || freshHash!==view.remoteHash || dateInstant(fresh.properties.hs_lastmodifieddate)!==Number(link.remote_modified_ms) ||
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
    await updateHubSpotLink(c,link,{sync_state:state,raw_snapshot_json:JSON.stringify(safeTicket(fresh)),conflict_snapshot_json:needsReview ? JSON.stringify({...data,...(changeRequest?{changeRequest}:{}),decisionReceipt:receiptId}):null,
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
    const {link}=await visibleLink(c,actor,id);
    if(link.connection_id!==connection.id) throw conflict();
    const [jobs]=await c.execute<RowDataPacket[]>(sql.J10,[link.id]);
    return {linkId:id,executor:actor.email,portalId:connection.portal_id,pipelineId:connection.pipeline_id,items:jobs.map(job=>({sequence:String(job.sequence_no),operation:job.operation,
      dispatchedMs:Number(job.dispatched_ms),oldResultCode:job.result_code,resultCode:job.result_code,remoteObjectId:job.remote_object_id ?? null}))};
  });
}
