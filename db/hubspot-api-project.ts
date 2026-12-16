import type { PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { env } from "../runtime/node-environment";
import { hubspotProjectSql as psql } from "./hubspot-project-sql";
import { dateInstant, hsConnection, hsNow, hsRows, one, validHubSpotId, type HubSpotConfig, type HubSpotDatabase } from "./hubspot-integration";
import { hubspotSql as sql } from "./hubspot-sql";
import { boundCreates, hashHubSpotProject, pendingProjectTickets, safeProject, ticketOwnership, ticketShown, verifiedProjectIntake, type HubSpotProject } from "./hubspot-project";
import { activeProject, audit, conflict, forbidden, hidden, invalidField, recheck, sharedProjectPm, type Actor } from "./hubspot-api-access";
import { PublicError } from "../lib/security-controls";
import { sharedTicketGroups } from "./hubspot-api-bindings";
import { hubspotTicketOverflowFlag } from "../lib/hubspot-contract";

/** D-SYNC-1 §9.11 (S2): the project's PM confirms that the remaining existing HubSpot Tickets need no link. Exactly the
 * Tickets pending at that revision are released; a Ticket added later gates creation again. Idempotent.
 * Many-to-one Spec §10 (T4.5): on a HubSpot Project shared by several AIGC projects, the PM of any linked project sets aside
 * the Tickets that appeared after the first link, all of them or the ones named in `ticketIds`. Naming Tickets is for a
 * shared Project only: a one-to-one link takes the request it always took. While a create of a linked project was sent and
 * its Ticket is not known yet, nothing is set aside: a Ticket that has just appeared may be that one. */
export async function releaseExistingTickets(actor:Actor,linkId:string,input:Record<string,unknown>,db:HubSpotDatabase=env.DB) {
  if(actor.role!=="project") throw forbidden();
  const revision=input.revision,only=input.ticketIds;
  if(typeof revision!=="number" || !Number.isSafeInteger(revision) || revision<1) throw invalidField();
  if(only!==undefined && (!Array.isArray(only) || !only.length || only.length>100 || !only.every(validHubSpotId) || new Set(only).size!==only.length)) throw invalidField();
  return db.transaction(async c=>{
    await recheck(c,actor);
    const [[link]]=await c.execute<RowDataPacket[]>(psql.P06,[linkId]);
    const shared=link?.binding_model==="shared";
    if(!link || (!shared && !link.project_id)) throw hidden();
    if(shared) await sharedProjectPm(c,actor,String(link.id));
    else await activeProject(c,actor,String(link.project_id),null);
    if(only && !shared) throw invalidField();
    const waiting:string[]=[];
    if(shared) {
      const flags:string[]=JSON.parse(String(link.intake_flags_json || "[]"));
      if(link.sync_state!=="synced" || flags.includes(hubspotTicketOverflowFlag) || flags.includes("ownership_changed")) throw conflict();
      const groups=await sharedTicketGroups(c,link);
      if(groups.unsettled && groups.added.length)
        throw new PublicError("A Ticket create was sent and its result is not known yet. Try again once it is settled.",409,"HUBSPOT_RELEASE_OPEN_WRITES");
      waiting.push(...groups.added);
    }
    // A Ticket an open AIGC create already received is that create's, not a manual Ticket to release.
    else for(const id of await pendingProjectTickets(c,link)) if(!(await hsRows(c,psql.P43,id)).length) waiting.push(id);
    // A named Ticket that is not waiting (already linked, set aside, or no longer listed): the page is out of date.
    if(only && (only as string[]).some(id=>!waiting.includes(id))) throw conflict();
    const pending=only ? only as string[] : waiting;
    if(!pending.length) return {linkId:link.id,revision:Number(link.revision),released:[] as string[]};
    if(Number(link.revision)!==revision || link.sync_state!=="synced") throw conflict();
    const released=[...new Set([...JSON.parse(String(link.released_ticket_ids||"[]")) as string[],...pending])].sort();
    one((await c.execute<ResultSetHeader>(psql.P34,[JSON.stringify(released),link.id,link.revision]))[0]);
    await audit(c,actor,"hubspot.project.release_tickets",String(link.id),{projectId:link.project_id,externalProjectId:link.external_project_id,released:pending});
    if(shared) return {linkId:link.id,revision:Number(link.revision)+1,released:pending};
    // Codex review 4 (N02): all of them are released and recorded, and the answer names only what the summary names: a
    // Ticket of another project linked many-to-one, or one whose owner is not settled, is counted.
    const ownership=await ticketOwnership(c,String(link.connection_id),pending,await boundCreates(c,String(link.connection_id)));
    const shown=(as:string)=>pending.filter(id=>ticketShown(ownership,link.project_id,id)===as);
    const elsewhere=shown("elsewhere").length,unsettled=shown("unsettled").length;
    return {linkId:link.id,revision:Number(link.revision)+1,released:shown("named"),...(elsewhere ? {releasedElsewhere:elsewhere} : {}),...(unsettled ? {releasedUnsettled:unsettled} : {})};
  });
}

/** 2026-12-10: a staged HubSpot Project a PM decided not to handle in AIGC. It leaves the staged list only: the link becomes
 * history only (Project sync ignores it), carries this flag and keeps the reason. HubSpot is never written. */
export const dismissedProjectFlag="dismissed_in_aigc";
export type StagedProjectDeps={db:HubSpotDatabase;config:HubSpotConfig;
  /** The live Project, read outside any transaction; rejects with `projectMissing` when the Project itself is not found. */
  readProject?:(externalProjectId:string)=>Promise<HubSpotProject>};
const closedFlags=["external_cancelled","external_completed","remote_project_missing"];
const stagedLink=(link:RowDataPacket|undefined,revision:number) => {
  if(!link || link.origin!=="hubspot" || !link.external_project_id) throw hidden();
  if(link.request_id || link.project_id || link.client_id || Number(link.revision)!==revision) throw conflict();
  return link;
};
const linkRevision=(input:Record<string,unknown>) => {
  const revision=input.revision;
  if(typeof revision!=="number" || !Number.isSafeInteger(revision) || revision<1) throw invalidField();
  return revision;
};
const projectNameOf=(link:RowDataPacket) => {
  try {const name=JSON.parse(String(link.raw_snapshot_json))?.properties?.hs_name;return typeof name==="string" && name ? name : null} catch {return null}
};
/** As for completing a staged Project: the connection must be on, and the link must belong to it. The Project queue
 * exists only while HubSpot Projects are the intake unit, as in the workspace summary. */
async function liveConnection(c:PoolConnection,config:HubSpotConfig,link:RowDataPacket) {
  if(config.intakeUnit!=="project") throw new PublicError("HubSpot Project intake is off.",503,"HUBSPOT_UNAVAILABLE");
  const conn=await hsConnection(c,config);
  if(conn.mode==="off") throw new PublicError("HubSpot is disabled.",503,"HUBSPOT_UNAVAILABLE");
  if(link.connection_id!==conn.id) throw conflict();
}
/** Set a staged Project aside with a short reason. Needs the same rights as completing it (a PM with the HubSpot link permission). */
export async function dismissStagedProject(actor:Actor,linkId:string,input:Record<string,unknown>,deps:StagedProjectDeps) {
  if(actor.role!=="project") throw forbidden();
  const revision=linkRevision(input),reason=typeof input.reason==="string" ? input.reason.trim() : "";
  if(!reason || reason.length>200) throw invalidField();
  return deps.db.transaction(async c=>{
    await recheck(c,actor);
    const link=stagedLink((await c.execute<RowDataPacket[]>(psql.P06,[linkId]))[0][0],revision);
    if(link.sync_state!=="staging") throw conflict();
    await liveConnection(c,deps.config,link);
    const at=new Date().toISOString();
    one((await c.execute<ResultSetHeader>(psql.P13,[JSON.stringify([...new Set([...flags0(link),dismissedProjectFlag])]),"history_only",
      JSON.stringify({dismissed:{reason,by:actor.email,at}}),link.id,link.revision]))[0]);
    await audit(c,actor,"hubspot.project.dismiss",String(link.id),{externalProjectId:link.external_project_id,name:projectNameOf(link),reason});
    return {linkId:String(link.id),revision:revision+1,syncState:"history_only"};
  });
}
/** Put a Project that was set aside back in the staged list. 2026-12-11: this one Project is first read from HubSpot (a
 * read, never a write, and no sync run is started), so the list shows its company and stage as they are now. A Project
 * that HubSpot closed meanwhile is restored too, but stays out of the list until HubSpot reopens it (`listed` is false).
 * No request is created here: the next scheduled run admits the Project if it qualifies. */
export async function restoreDismissedProject(actor:Actor,linkId:string,input:Record<string,unknown>,deps:StagedProjectDeps) {
  if(actor.role!=="project") throw forbidden();
  const revision=linkRevision(input),{config}=deps;
  if(!deps.readProject) throw new PublicError("HubSpot is unavailable.",503,"HUBSPOT_UNAVAILABLE");
  const dismissed=(link:RowDataPacket|undefined) => {
    const row=stagedLink(link,revision);
    if(row.sync_state!=="history_only" || !flags0(row).includes(dismissedProjectFlag)) throw conflict();
    return row;
  };
  const external=await deps.db.transaction(async c=>{
    await recheck(c,actor);
    const link=dismissed((await c.execute<RowDataPacket[]>(psql.P06,[linkId]))[0][0]);
    await liveConnection(c,config,link);
    return String(link.external_project_id);
  });
  // Network never inside a transaction. Only "the Project itself was not found" counts as gone; any other failure changes nothing.
  let live:HubSpotProject|null=null;
  try {live=await deps.readProject(external);}
  catch(error) {
    if((error as {projectMissing?:boolean})?.projectMissing!==true) throw new PublicError("HubSpot could not be read. Try again shortly.",503,"HUBSPOT_UNAVAILABLE");
  }
  if(live && (live.portalId!==config.portalId || live.id!==external)) throw conflict();
  return deps.db.transaction(async c=>{
    await recheck(c,actor);
    const link=dismissed((await c.execute<RowDataPacket[]>(psql.P06,[linkId]))[0][0]);
    if(String(link.external_project_id)!==external) throw conflict();
    await liveConnection(c,config,link);
    let flags:string[],archived=false;
    if(live) {
      const mtime=dateInstant(live.properties.hs_lastmodifieddate);
      // As in the sync and in completing a Project: an answer older than what is stored is refused, nothing changes.
      if(!Number.isFinite(mtime) || mtime<Number(link.remote_modified_ms ?? 0)) throw conflict();
      const fresh=await verifiedProjectIntake(c,live,config,await hsNow(c));
      flags=[...new Set(fresh.flags)];archived=live.archived;
      // The name of an unmapped company is read apart and may fail; the one stored for the same company is kept then.
      let prior:{primaryCompanyId?:unknown;primaryCompanyName?:unknown}={};
      try {prior=JSON.parse(String(link.raw_snapshot_json))} catch {/* no usable snapshot */}
      const named=live.primaryCompanyName==null && typeof prior.primaryCompanyName==="string" && prior.primaryCompanyName && prior.primaryCompanyId===live.primaryCompanyId
        ? {...live,primaryCompanyName:prior.primaryCompanyName} : live;
      one((await c.execute<ResultSetHeader>(psql.P03,[null,null,"staging",JSON.stringify(safeProject(named)),null,JSON.stringify(flags),await hashHubSpotProject(live),mtime,null,null,link.id,link.revision]))[0]);
    } else {
      flags=[...new Set([...flags0(link).filter(flag=>flag!==dismissedProjectFlag),"remote_project_missing"])];
      one((await c.execute<ResultSetHeader>(psql.P13,[JSON.stringify(flags),"staging",null,link.id,link.revision]))[0]);
    }
    const listed=!archived && !flags.some(flag=>closedFlags.includes(flag));
    await audit(c,actor,"hubspot.project.restore",String(link.id),{externalProjectId:external,name:live?.properties.hs_name ?? projectNameOf(link),listed});
    return {linkId:String(link.id),revision:revision+1,syncState:"staging",listed};
  });
}

/** Review reasons a PM may acknowledge after checking HubSpot and the local request or project. A company change or a
 * missing local request is never acknowledged here; it needs the owner of the data to correct HubSpot first. */
const acknowledgeable=new Set(["remote_changed_after_planning","remote_changed_after_acceptance","legacy_ticket_intake","task_added_after_completion","external_stage_changed"]);
/** D-SYNC-1 §9.12 (round-2 #7/#8): keep the local version and continue. A legacy Ticket intake becomes history only. */
const flags0=(link:RowDataPacket)=>JSON.parse(String(link.intake_flags_json)) as string[];
export async function acknowledgeProjectReview(actor:Actor,linkId:string,input:Record<string,unknown>,db:HubSpotDatabase=env.DB) {
  if(actor.role!=="project") throw forbidden();
  const revision=input.revision;
  if(typeof revision!=="number" || !Number.isSafeInteger(revision) || revision<1) throw invalidField();
  return db.transaction(async c=>{
    await recheck(c,actor);
    const [[link]]=await c.execute<RowDataPacket[]>(psql.P06,[linkId]);
    if(!link) throw hidden();
    const [request]=link.request_id ? await hsRows(c,sql.B01,link.request_id) : [];
    // Many-to-one Spec §5: a shared Project is acknowledged by the PM of any linked project, and stays linked.
    const shared=link.binding_model==="shared";
    if(shared) await sharedProjectPm(c,actor,String(link.id));
    else if(link.project_id) await activeProject(c,actor,String(link.project_id),null);
    else if(request) { if(request.pm_email!=null && request.pm_email!==actor.email) throw hidden(); }
    else if(link.request_id) throw hidden();
    if(link.sync_state!=="pending_review") {
      // A Project write frozen by a policy change or an explicit refusal (never sent) is cleared for a fresh check (round-3 #4).
      if(link.op_state==="blocked" && link.op_dispatched_ms==null && Number(link.revision)===revision) {
        one((await c.execute<ResultSetHeader>(psql.P41,[link.id,link.revision]))[0]);
        await audit(c,actor,"hubspot.project.clear_blocked_write",String(link.id),{op:link.op,resultCode:link.op_result_code});
        return {linkId:link.id,revision:Number(link.revision)+1,syncState:String(link.sync_state)};
      }
      return {linkId:link.id,revision:Number(link.revision),syncState:String(link.sync_state)};
    }
    if(flags0(link).includes("remote_project_missing")) throw conflict();
    const flags:string[]=JSON.parse(String(link.intake_flags_json));
    if(flags.includes("ownership_changed") || flags.includes("local_request_missing")) throw conflict();
    if(Number(link.revision)!==revision) throw conflict();
    const remaining=flags.filter(flag=>!acknowledgeable.has(flag));
    const state=shared ? "synced" : flags.includes("legacy_ticket_intake") && !request && !link.project_id ? "history_only" : request || link.project_id ? "synced" : "staging";
    one((await c.execute<ResultSetHeader>(psql.P40,[JSON.stringify(remaining),state,null,request ? Number(request.revision) : link.base_request_revision ?? null,
      request ? Number(request.plan_version) : link.base_plan_version ?? null,link.id,link.revision]))[0]);
    await audit(c,actor,"hubspot.project.acknowledge_review",String(link.id),{cleared:flags.filter(flag=>acknowledgeable.has(flag)),syncState:state});
    return {linkId:link.id,revision:Number(link.revision)+1,syncState:state};
  });
}
