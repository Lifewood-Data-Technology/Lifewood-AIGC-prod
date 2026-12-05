import type { RowDataPacket } from "mysql2/promise";
import type { HubSpotConfig, HubSpotDatabase } from "./hubspot-integration";
import type { HubSpotAction, HubSpotLinkSummary, HubSpotPlatformSummary } from "../lib/hubspot-contract";
import { describeHubSpotTicket, hubspotStageName } from "../lib/hubspot-contract";
import { hubspotSql as sql } from "./hubspot-sql";
import { canResolveTicketDiff, visibleLink, type Actor, recheck } from "./hubspot-api-access";
import { PublicError } from "../lib/security-controls";

function textValue(value:unknown):string|null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}
function nonnegativeInteger(value:unknown):number|null {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

/** Seed from already visible customers, then reauthorize each link under its own
 * business scope. Never serialize raw snapshots, transport metadata or credentials. */
export async function hubSpotPlatformSummary(db:HubSpotDatabase,actor:Actor,clientIds:string[],canBind:boolean,
  config:Pick<HubSpotConfig,"createEnabled"|"uniqueRequestPropertyVerified">|null=null):Promise<HubSpotPlatformSummary>{
  const [conn]=await db.transaction(async c=>(await c.execute<RowDataPacket[]>(sql.C01))[0]);
  if(!conn || conn.mode==="off")return {mode:"off",createEnabled:false,completedWriteback:false,links:[],actions:[]};
  const links:HubSpotLinkSummary[]=[];
  for(const id of clientIds){
    const refs=await db.transaction(async c=>{
      await recheck(c,actor);
      return (await c.execute<RowDataPacket[]>(sql.L07,[id,null,null]))[0];
    });
    for(const ref of refs){
      const entry=await db.transaction(async c=>{
        await recheck(c,actor);
        let row:RowDataPacket;
        try { row=(await visibleLink(c,actor,ref.id)).link; }
        catch(err){if(err instanceof PublicError && err.status===404) return null;throw err;}
        if(row.connection_id!==conn.id || row.client_id!==id) return null;
        const props=JSON.parse(row.raw_snapshot_json).properties ?? {};
        const flags:string[]=JSON.parse(row.intake_flags_json);
        const actions:HubSpotAction[]=[];
        if(row.sync_state==="pending_review" && row.conflict_snapshot_json) {
          actions.push("diff");
          if(actor.role==="project" && canResolveTicketDiff(row.sync_state,JSON.parse(row.conflict_snapshot_json),flags)) actions.push("resolve");
        }
        if(actor.role==="project" && canBind && row.head_sequence_no!=null){
          const [jobs]=await c.execute<RowDataPacket[]>(sql.J10,[row.id]);
          if(jobs.length) actions.push("reconcile");
        }
        return {id:row.id,ticketId:row.external_object_id,requestId:row.request_id,projectId:row.project_id,
          bindingMode:row.binding_mode,clientId:row.client_id,
          subject:textValue(props.subject),serviceType:textValue(props.service_type),sourceLanguage:textValue(props.aigc_language),
          duration:textValue(props.aigc_video_duration),style:textValue(props.aigc_video_style),
          plannedQuantity:nonnegativeInteger(props.planned_video_quantity),startDate:textValue(props.aigc_start_date),
          externalDueDate:textValue(row.external_due_date) ?? textValue(props.target_completion_date),
          holdReason:textValue(props.hold_reason),reworkReason:textValue(props.rework_reason),reworkStatus:textValue(props.rework_status),
          reworkNotes:textValue(props.rework_notes),acceptanceStatus:textValue(props.acceptance_status),
          acceptanceDate:textValue(props.acceptance_date),actualCompletionDate:textValue(props.actual_completion_date),
          remoteModifiedMs:nonnegativeInteger(row.remote_modified_ms),
          languageProjectId:row.language_project_id,syncState:row.sync_state,revision:Number(row.revision),flags,
          stage:hubspotStageName(props.hs_pipeline_stage),description:describeHubSpotTicket(props),actions};
      });
      if(entry) links.push(entry);
    }
  }
  return {mode:conn.mode,completedWriteback:conn.mode==="controlled_bidirectional" && (Number(conn.outbound_milestones)&1)===1,
    createEnabled:conn.mode==="controlled_bidirectional" && config?.createEnabled===true && config.uniqueRequestPropertyVerified===true,
    links,actions:actor.role==="project" && canBind?["sync","bind"]:["sync"]};
}
