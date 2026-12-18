import { createHash, randomUUID } from "node:crypto";
import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { env } from "../runtime/node-environment";
import { getHubSpotConfig, readHubSpotProjectMembers, readHubSpotTicket } from "../runtime/hubspot-sync";
import { companyForLink, intakeScoped, dateInstant, lockTicketAliases, one, persistTicketAliases, safeTicket, ticketIds, verifiedIntake, type HubSpotConfig, type HubSpotDatabase, type HubSpotTicket } from "./hubspot-integration";
import { hubspotSql as sql } from "./hubspot-sql";
import { hubspotProjectSql as psql } from "./hubspot-project-sql";
import { hubspotProjectScope } from "./hubspot-project-scope";
import { openCreateTickets } from "./hubspot-project";
import { hashHubSpotProperties, hubspotStageName, hubspotTicketOverflowFlag, mapHubSpotLanguage, sameHubSpotLanguage } from "../lib/hubspot-contract";
import { issueBindingTicket, verifyBindingTicket, type BindScope, type BindingClaims } from "../lib/hubspot-bind-ticket";
import { PublicError } from "../lib/security-controls";
import { activeProject, audit, conflict, connectionFor, forbidden, hidden, invalidField, localId, priorReceipt, publicScopeConflict, recheck, recordReceipt, type Actor } from "./hubspot-api-access";

interface BindingService {
  db:HubSpotDatabase;
  read:(id:string)=>Promise<HubSpotTicket>;
  /** D-SYNC-1 review #5: the live Ticket IDs of the HubSpot Project bound to a local project, or null when none is bound. */
  projectMembers?:(projectId:string)=>Promise<{externalProjectId:string;ticketIds:string[]}|null>;
  config:HubSpotConfig;
  key:string;
}
export function parseBindScope(input:Record<string,unknown>):BindScope {
  if(typeof input.ticketId!=="string" || !/^[1-9]\d{0,38}$/.test(input.ticketId) || !Object.hasOwn(input,"languageProjectId")) throw invalidField();
  return {ticketId:input.ticketId,projectId:localId(input.projectId),languageProjectId:input.languageProjectId===null?null:localId(input.languageProjectId)};
}
function remoteInfo(ticket:HubSpotTicket,scope:BindScope,config:HubSpotConfig) {
  const p=ticket.properties, stage=hubspotStageName(p.hs_pipeline_stage);
  if(ticket.id!==scope.ticketId || ticket.archived || ticket.portalId!==config.portalId || p.hs_pipeline!==config.pipelineId || p.service_type!=="video_generation" ||
     !stage || stage==="Draft" || !ticket.primaryCompanyId) throw hidden();
  const modifiedAt=dateInstant(p.hs_lastmodifieddate);
  if(!Number.isSafeInteger(modifiedAt)) throw conflict();
  return {config,stage,modifiedAt,companyId:ticket.primaryCompanyId,clientId:"",aliases:ticketIds(ticket)};
}
async function bindState(c:PoolConnection,actor:Actor,scope:BindScope,ticket:HubSpotTicket,config:HubSpotConfig,overrideReason?:string,liveMembers?:{externalProjectId:string;ticketIds:string[]}|null) {
  const remote=remoteInfo(ticket,scope,config);
  const connection=await connectionFor(c,remote.config.portalId,remote.config.pipelineId);
  await recheck(c,actor);
  const {project,client,language}=await activeProject(c,actor,scope.projectId,scope.languageProjectId);
  // D-SYNC-1 §9.11 (S2): a project bound to a HubSpot Project only accepts that Project's own Tickets, as last synced.
  const projectLink=(await hubspotProjectScope(c,project.id,{lock:true}).catch(publicScopeConflict))?.projectLink;
  // The live Tickets were read before this transaction, from the HubSpot Project the project was linked to then. If it is
  // linked to another one by now (or to none, or only now), that list says nothing about this link: read again.
  if(liveMembers!==undefined && (liveMembers?.externalProjectId ?? null)!==(projectLink?.external_project_id ? String(projectLink.external_project_id) : null)) throw conflict();
  // Plan v3 §3.3: the Ticket's company must be the one this project was confirmed for (or, without one, mapped to its customer).
  if(!companyForLink(remote.config,projectLink,remote.companyId,client.id)) throw hidden();
  remote.clientId=String(client.id);
  // Spec §9.17: with an intake scope, a Ticket is bound by hand only to a project already linked to its HubSpot Project
  // (checked below against that Project's members), so a manual bind never takes in a Ticket outside the scope.
  if(remote.config.intakeUnit==="project" && intakeScoped(remote.config) && (!projectLink || ["paused_recycled","history_only"].includes(String(projectLink.sync_state))))
    throw new PublicError("This project is not linked to a HubSpot Project in the sync scope.",409,"TICKET_OUT_OF_SCOPE");
  // A Ticket carrying the origin key of an AIGC create belongs to that create (its reconciliation claims it).
  const originKey=ticket.properties.aigc_origin_key;
  if(typeof originKey==="string" && originKey.length>0) throw conflict();
  if(projectLink) {
    // Live association (read before this transaction) wins over the last synced snapshot.
    const members:unknown=liveMembers!==undefined ? liveMembers?.ticketIds : JSON.parse(String(projectLink.raw_snapshot_json)).ticketIds;
    if(!Array.isArray(members) || !remote.aliases.some(id=>members.includes(id)))
      throw new PublicError("This Ticket does not belong to the linked HubSpot Project. Sync and check the Project in HubSpot.",409,"TICKET_NOT_IN_PROJECT");
    // A language task only takes a Ticket of the same production language.
    const source=ticket.properties.aigc_language ?? "",code=mapHubSpotLanguage(source).code;
    if(scope.languageProjectId && source) {
      // A set but unmapped language (for example Burmese) never matches a mapped task (round-2 review #5).
      const [[task]]=await c.execute<RowDataPacket[]>("SELECT language_code FROM language_projects WHERE id=? AND project_id=?",[scope.languageProjectId,project.id]);
      if(!task || !code || !sameHubSpotLanguage(task.language_code,code))
        throw new PublicError("The Ticket language differs from the selected language task.",409,"TICKET_LANGUAGE_MISMATCH");
    }
  }
  const {links}=await lockTicketAliases(c,connection.id,remote.aliases);
  const [existing]=links;
  if(links.length>1 || existing && existing.external_object_id!==ticket.id) throw conflict();
  let previousAliases:RowDataPacket[]=[];
  if(existing) {
    if(existing.binding_mode!=="auto_intake" || existing.sync_state!=="staging" || existing.client_id && existing.client_id!==client.id ||
       existing.project_id || existing.language_project_id || existing.head_sequence_no!=null || existing.request_id || existing.last_outbound_hash ||
       existing.base_request_revision!=null || existing.base_plan_version!=null || existing.conflict_snapshot_json) throw conflict();
    const flags:unknown=JSON.parse(existing.intake_flags_json);
    if(!Array.isArray(flags) || flags.some(f=>f==="merged_collision" || f==="ownership_changed")) throw conflict();
    const [openJobs]=await c.execute<RowDataPacket[]>(sql.J12,[existing.id,0]);
    if(openJobs.length) throw conflict();
    [previousAliases]=await c.execute<RowDataPacket[]>(sql.A03,[existing.id]);
    if(previousAliases.filter(a=>a.alias_kind==="primary").length!==1 ||
      !previousAliases.some(a=>a.external_object_id===ticket.id && a.alias_kind==="primary")) throw conflict();
  }
  // Previously learned merged IDs are still local aliases if a subsequent GET omits them.
  const ids=[ticket.id,...[...new Set([...remote.aliases,...previousAliases.map(a=>String(a.external_object_id))])].filter(id=>id!==ticket.id).sort()];
  if(ids.length>256) throw conflict();
  // An ID HubSpot returned to an open AIGC create belongs to that create, and a Ticket the PM released stays released,
  // through any alias known now or earlier. Codex review 5: so does a Ticket an open create knows only by what was read
  // back of it, by any ID AIGC recorded for that Ticket.
  const released=new Set((JSON.parse(String(projectLink?.released_ticket_ids || "[]")) as unknown[]).map(String));
  if(projectLink?.binding_model==="shared") {
    const flags:string[]=JSON.parse(String(projectLink.intake_flags_json || "[]"));
    if(projectLink.sync_state!=="synced" || flags.includes(hubspotTicketOverflowFlag) || flags.includes("ownership_changed") ||
      (await c.execute<RowDataPacket[]>(psql.P102,[connection.id]))[0].length) throw conflict();
    // 2026-12-18 (Louie): a Ticket the Project had before its first link is bound by hand like an added one.
  }
  // 2026-12-18 (Louie): a Ticket Completed in HubSpot is linked (as history) only when AIGC has finished the same work:
  // the language version, or every language version of a whole-project link, is delivered or archived. Otherwise HubSpot
  // would say done while the work goes on, and a later rework could not be written to a history link.
  if(remote.stage==="Completed") {
    const [rows]=scope.languageProjectId
      ? await c.execute<RowDataPacket[]>("SELECT status FROM language_projects WHERE id=? AND project_id=?",[scope.languageProjectId,project.id])
      : await c.execute<RowDataPacket[]>("SELECT status FROM language_projects WHERE project_id=? AND status<>'已终止'",[project.id]);
    if(!rows.length || rows.some(row=>!["已交付","已归档"].includes(String(row.status))))
      throw new PublicError("This Ticket is completed in HubSpot, but the work is not delivered in AIGC.",409,"TICKET_STAGE_MISMATCH");
  }
  const creating=await openCreateTickets(c,String(connection.id));
  for(const id of ids) if(released.has(id) || creating.has(id) || (await c.execute<RowDataPacket[]>(psql.P43,[id]))[0].length) throw conflict();
  const aliases:{externalId:string;deletedAt:string|null}[]=[];
  for(const externalId of ids) {
    const [[row]]=await c.execute<RowDataPacket[]>(sql.T01,[externalId]);
    aliases.push({externalId,deletedAt:row ? String(row.deleted_at):null});
  }
  const tombstoned=aliases.some(a=>a.deletedAt!==null);
  if(tombstoned && !overrideReason) throw new PublicError("This Ticket or a merged alias was previously deleted. Provide a tombstone review reason.",409,"TOMBSTONE_OVERRIDE_REQUIRED");
  if(!tombstoned && overrideReason) throw conflict();
  const overrideReview=overrideReason ? {reason:overrideReason,aliases}:null;
  const [occupied]=await c.execute<RowDataPacket[]>(sql.L04,[project.id]);
  if(occupied.some(row=>scope.languageProjectId===null || row.language_project_id===null || row.language_project_id===scope.languageProjectId)) throw conflict();
  const claims:BindingClaims={...scope,actor:actor.email,portalId:connection.portal_id,connectionRevision:Number(connection.revision),
    projectRevision:Number(project.revision),clientRevision:Number(client.revision),languageRevision:language?Number(language.revision):null,
    identityHash:createHash("sha256").update(JSON.stringify([ticket.primaryCompanyId,[...remote.aliases].sort(),existing?.id ?? null,previousAliases.map(a=>[a.external_object_id,a.alias_kind]),aliases,
      ...(projectLink?.binding_model==="shared" ? [projectLink.id,projectLink.external_project_id] : [])])).digest("hex"),...(overrideReason?{tombstoneOverrideReason:overrideReason}:{}),remoteHash:await hashHubSpotProperties(ticket.properties),modifiedAt:remote.modifiedAt,linkRevision:existing?Number(existing.revision):null};
  return {connection,existing,claims,remote,ids,overrideReview,previousAliases};
}
async function verifiedPrior(c:PoolConnection,actor:Actor,scope:BindScope,proof:ReturnType<typeof verifyBindingTicket>|null) {
  await recheck(c,actor);
  const {project,client,language}=await activeProject(c,actor,scope.projectId,scope.languageProjectId);
  if(!proof) return null;
  if(Number(project.revision)!==proof.projectRevision || Number(client.revision)!==proof.clientRevision ||
    (language?Number(language.revision):null)!==proof.languageRevision) throw conflict();
  const prior=await priorReceipt(c,actor,"hubspot.bind.confirm",proof.nonce);
  if(prior) {
    const [[link]]=await c.execute<RowDataPacket[]>(sql.L02,[prior.result.linkId]);
    if(!link || link.project_id!==scope.projectId || link.language_project_id!==scope.languageProjectId ||
      link.external_object_id!==scope.ticketId || link.client_id!==client.id || Number(link.revision)!==prior.result.linkRevision) throw conflict();
  }
  return prior;
}
export async function bindTicket(actor:Actor,input:Record<string,unknown>,confirm:boolean,service:BindingService={
  db:env.DB,read:readHubSpotTicket,projectMembers:readHubSpotProjectMembers,config:getHubSpotConfig(),key:process.env.HUBSPOT_BIND_HMAC_KEY || "",
}) {
  if(actor.role!=="project") throw forbidden();
  const scope=parseBindScope(input), key=service.key;
  const overrideReason=input.tombstoneOverrideReason;
  if(overrideReason!==undefined && (typeof overrideReason!=="string" || !overrideReason.trim() || overrideReason.length>240 ||
    overrideReason!==overrideReason.trim() || Array.from(overrideReason).some(ch=>ch.charCodeAt(0)<32 || ch.charCodeAt(0)===127))) throw invalidField();
  const proof=confirm?verifyBindingTicket(input.confirmationTicket,key,actor.email,scope,Date.now()):null;
  if(proof && proof.tombstoneOverrideReason!==overrideReason) throw conflict();
  const replay=await service.db.transaction(c=>verifiedPrior(c,actor,scope,proof));
  if(replay) return replay.result;
  const ticket=await service.read(scope.ticketId);
  const liveMembers=service.projectMembers ? await service.projectMembers(scope.projectId) : undefined;
  return service.db.transaction(async c=>{
    // A concurrent success can become visible while the read-only CRM GET is running.
    const prior=await verifiedPrior(c,actor,scope,proof);
    if(prior) return prior.result;
    const {connection,existing,claims,remote,ids,overrideReview,previousAliases}=await bindState(c,actor,scope,ticket,service.config,overrideReason,liveMembers);
    const [[clock]]=await c.execute<RowDataPacket[]>(sql.K01);
    if(overrideReview && remote.stage!=="Completed") {
      const intake=await verifiedIntake(c,ticket,service.config,Number(clock.now_ms));
      if(!intake.client || !intake.owner || !intake.language || !intake.due || intake.client!==remote.clientId) throw conflict();
    }
    if(!proof) {
      const issued=issueBindingTicket(claims,key,Number(clock.now_ms));
      await audit(c,actor,"hubspot.bind.lookup",issued.ticket.nonce,{...scope,remoteHash:claims.remoteHash,expiresAt:issued.ticket.expiresAt,...(overrideReview?{overrideReview,result:"looked_up"}:{})});
      return {confirmationTicket:issued.confirmationTicket,expiresAt:issued.ticket.expiresAt,...(overrideReview?{overrideReview}:{}),ticket:{id:ticket.id,stage:remote.stage,
        subject:ticket.properties.subject ?? null,language:ticket.properties.aigc_language ?? null,modifiedAt:remote.modifiedAt}};
    }
    verifyBindingTicket(input.confirmationTicket,key,actor.email,scope,Number(clock.now_ms));
    if(connection.lease_owner && Number(connection.lease_until_ms)>Number(clock.now_ms)) throw conflict();
    for(const field of Object.keys(claims) as (keyof BindingClaims)[]) if(claims[field]!==proof[field]) throw conflict();
    const id=randomUUID(), hash=Buffer.from(claims.remoteHash,"hex");
    const state=remote.stage==="Completed"?"history_only":remote.stage==="Rework" || remote.stage==="On Hold"?"pending_review":"synced";
    const flags=remote.stage==="On Hold"?["external_hold"]:remote.stage==="Rework"?["external_rework"]:[];
    // Round-2 review #11: a task delivered before this link existed needs its Ticket closed by a person in HubSpot.
    if(scope.languageProjectId && remote.stage!=="Completed") {
      const [[task]]=await c.execute<RowDataPacket[]>("SELECT status FROM language_projects WHERE id=? AND project_id=?",[scope.languageProjectId,scope.projectId]);
      if(task && ["已交付","已归档"].includes(String(task.status))) flags.push("delivered_before_link");
    }
    if(existing) {
      // J12 excluded unresolved work. J07 doubles as a transactional assertion
      // that there are no terminal receipts: rollback restores any rows found.
      const [history]=await c.execute<ResultSetHeader>(sql.J07,[existing.id]);
      if(history.affectedRows!==0) throw conflict();
      const [removed]=await c.execute<ResultSetHeader>(sql.A04,[existing.id]);
      if(removed.affectedRows!==previousAliases.length) throw conflict();
      one((await c.execute<ResultSetHeader>(sql.L08,[existing.id,claims.linkRevision]))[0]);
    }
    if(overrideReview) for(const alias of overrideReview.aliases) {
      if(alias.deletedAt!==null) one((await c.execute<ResultSetHeader>(sql.T03,[alias.externalId,alias.deletedAt]))[0]);
    }
    one((await c.execute<ResultSetHeader>(sql.L05,[id,connection.id,ticket.id,remote.clientId,null,scope.projectId,scope.languageProjectId,"manual_bind",
      state,ticket.properties.target_completion_date ?? null,JSON.stringify(safeTicket(ticket)),JSON.stringify(flags),hash,remote.modifiedAt,null,null]))[0]);
    const aliases=ids.slice(1);
    const [changed]=await c.execute<ResultSetHeader>(sql.L06,[ticket.id,JSON.stringify(aliases),remote.clientId,null,scope.projectId,scope.languageProjectId,state,
      ticket.properties.target_completion_date ?? null,JSON.stringify(safeTicket(ticket)),null,JSON.stringify(flags),hash,null,remote.modifiedAt,null,null,id,1]);
    if(changed.affectedRows!==1) throw conflict();

    await persistTicketAliases(c,connection.id,id,ids,[]);
    const result={receiptId:proof.nonce,linkId:id,linkRevision:2,syncState:state};
    const receipt={...scope,result,...(overrideReview?{overrideReview}:{}),...(existing?{replacedStagingId:existing.id}:{})};
    await recordReceipt(c,actor,"hubspot.bind.confirm",proof.nonce,receipt);
    await audit(c,actor,"hubspot.bind.confirm",proof.nonce,receipt);
    return result;
  });
}
