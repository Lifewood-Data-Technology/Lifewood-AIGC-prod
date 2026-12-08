import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { env } from "../runtime/node-environment";
import { hubspotProjectSql as psql } from "./hubspot-project-sql";
import { hsRows, one, type HubSpotDatabase } from "./hubspot-integration";
import { hubspotSql as sql } from "./hubspot-sql";
import { pendingProjectTickets } from "./hubspot-project";
import { activeProject, audit, conflict, forbidden, hidden, invalidField, recheck, type Actor } from "./hubspot-api-access";

/** D-SYNC-1 §9.11 (S2): the project's PM confirms that the remaining existing HubSpot Tickets need no link. Exactly the
 * Tickets pending at that revision are released; a Ticket added later gates creation again. Idempotent. */
export async function releaseExistingTickets(actor:Actor,linkId:string,input:Record<string,unknown>,db:HubSpotDatabase=env.DB) {
  if(actor.role!=="project") throw forbidden();
  const revision=input.revision;
  if(typeof revision!=="number" || !Number.isSafeInteger(revision) || revision<1) throw invalidField();
  return db.transaction(async c=>{
    await recheck(c,actor);
    const [[link]]=await c.execute<RowDataPacket[]>(psql.P06,[linkId]);
    if(!link || !link.project_id) throw hidden();
    await activeProject(c,actor,String(link.project_id),null);
    const pending:string[]=[];
    // A Ticket an open AIGC create already received is that create's, not a manual Ticket to release.
    for(const id of await pendingProjectTickets(c,link)) if(!(await hsRows(c,psql.P43,id)).length) pending.push(id);
    if(!pending.length) return {linkId:link.id,revision:Number(link.revision),released:[] as string[]};
    if(Number(link.revision)!==revision || link.sync_state!=="synced") throw conflict();
    const released=[...new Set([...JSON.parse(String(link.released_ticket_ids||"[]")) as string[],...pending])].sort();
    one((await c.execute<ResultSetHeader>(psql.P34,[JSON.stringify(released),link.id,link.revision]))[0]);
    await audit(c,actor,"hubspot.project.release_tickets",String(link.id),{projectId:link.project_id,externalProjectId:link.external_project_id,released:pending});
    return {linkId:link.id,revision:Number(link.revision)+1,released:pending};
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
    if(link.project_id) await activeProject(c,actor,String(link.project_id),null);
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
    const state=flags.includes("legacy_ticket_intake") && !request && !link.project_id ? "history_only" : request || link.project_id ? "synced" : "staging";
    one((await c.execute<ResultSetHeader>(psql.P40,[JSON.stringify(remaining),state,null,request ? Number(request.revision) : link.base_request_revision ?? null,
      request ? Number(request.plan_version) : link.base_plan_version ?? null,link.id,link.revision]))[0]);
    await audit(c,actor,"hubspot.project.acknowledge_review",String(link.id),{cleared:flags.filter(flag=>acknowledgeable.has(flag)),syncState:state});
    return {linkId:link.id,revision:Number(link.revision)+1,syncState:state};
  });
}
