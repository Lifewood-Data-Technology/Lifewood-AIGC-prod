import type { NativeReader } from "./database";
import type { RowDataPacket } from "mysql2/promise";
import { calendarDay, type HubSpotConfig, type HubSpotDatabase } from "./hubspot-integration";
import type { HubSpotAction, HubSpotLinkSummary, HubSpotPlatformSummary, HubSpotProjectLinkSummary } from "../lib/hubspot-contract";
import { describeHubSpotTicket, hubspotProjectStageName, hubspotStageName } from "../lib/hubspot-contract";
import { hubspotSql as sql } from "./hubspot-sql";
import { hubspotProjectSql as psql } from "./hubspot-project-sql";
import { pendingProjectTickets, projectReviewChanges } from "./hubspot-project";
import { canResolveTicketDiff, visibleLink, linkReadSql, type Actor, recheck } from "./hubspot-api-access";
import { PublicError } from "../lib/security-controls";

function textValue(value:unknown):string|null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}
function nonnegativeInteger(value:unknown):number|null {
  if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

/** Read-only projection for the sign-off (delivery) scope: only what the delivery close card and
 * its blocking reasons need. No request link, ticket content or intake fields; never any action. */
function deliveryLinkSummary(row:RowDataPacket):HubSpotLinkSummary {
  const props=(JSON.parse(row.intake_flags_json) as string[]).includes("ownership_changed") ? {} : JSON.parse(row.raw_snapshot_json).properties ?? {};
  return {id:row.id,ticketId:row.external_object_id,requestId:null,projectId:row.project_id,languageProjectId:row.language_project_id,
    bindingMode:row.binding_mode,clientId:row.client_id,subject:null,serviceType:null,sourceLanguage:null,duration:null,style:null,
    plannedQuantity:null,startDate:null,externalDueDate:null,holdReason:textValue(props.hold_reason),reworkReason:textValue(props.rework_reason),
    reworkStatus:textValue(props.rework_status),reworkNotes:textValue(props.rework_notes),acceptanceStatus:null,acceptanceDate:null,
    actualCompletionDate:null,remoteModifiedMs:null,syncState:row.sync_state,revision:Number(row.revision),flags:JSON.parse(row.intake_flags_json),
    stage:hubspotStageName(props.hs_pipeline_stage),description:describeHubSpotTicket({}),actions:[]};
}

/** A Project link is visible when its request or project is: Sales sees their own requests and projects; a PM sees requests
 * assigned to them or unassigned, and projects they manage; unaccepted staging is a binding PM's intake queue only. */
async function visibleProjectLink(c:NativeReader,actor:Actor,row:RowDataPacket,canBind:boolean) {
  // Round-2 review #1: a customer or project under a deletion lock is hidden, as in every business query.
  const [locks]=await c.execute<RowDataPacket[]>("SELECT 1 FROM business_deletion_locks WHERE scope_id=? OR scope_id=? LIMIT 1",["customer:"+String(row.client_id??""),"project:"+String(row.project_id??"")]);
  if(locks.length) return false;
  if(row.project_id) {
    const [[project]]=await c.execute<RowDataPacket[]>("SELECT sales_email,project_owner_email,client_id FROM projects WHERE id=? AND deleted_at IS NULL",[row.project_id]);
    if(!project || project.client_id!==row.client_id) return false;
    return actor.role==="client" ? project.sales_email===actor.email : project.project_owner_email===actor.email;
  }
  if(row.request_id) {
    const [[request]]=await c.execute<RowDataPacket[]>("SELECT sales_email,pm_email,client_id FROM project_requests WHERE id=? AND deleted_at IS NULL",[row.request_id]);
    if(!request || request.client_id!==row.client_id) return false;
    return actor.role==="client" ? request.sales_email===actor.email : request.pm_email==null || request.pm_email===actor.email;
  }
  return actor.role==="project" && canBind;
}
/** Seed from already visible customers and reauthorize each link inside one
 * transaction. Never serialize raw snapshots, transport metadata or credentials.
 * `access.intake` (default) is the request/intake view; `access.delivery` adds, for Sales, the
 * links of projects they sign off (projects.sales_email), even when another account owns the
 * customer. A delivery-only view gets no actions, no Ticket creation and no requests access. */
export async function hubSpotPlatformSummary(db:HubSpotDatabase|NativeReader,actor:Actor,clientIds:string[],canBind:boolean,
  config:Pick<HubSpotConfig,"createEnabled"|"uniqueRequestPropertyVerified">|{createEnabled?:boolean;uniqueRequestPropertyVerified?:boolean;timeZone?:string;intakeUnit?:"ticket"|"project";writeProjectAllowlist?:readonly string[]}|null=null,
  access:{intake?:boolean;delivery?:boolean}={}):Promise<HubSpotPlatformSummary>{
  const intake=access.intake!==false,delivery=access.delivery===true && actor.role==="client";
  const timeZone=(config && "timeZone" in config && config.timeZone) ? config.timeZone : "Asia/Singapore";
  const serverBusinessDate=calendarDay(new Date().toISOString(),timeZone) || new Date().toISOString().slice(0,10);
  const lock = 'transaction' in db;
  const read = async (c:NativeReader):Promise<HubSpotPlatformSummary>=>{
    const [conn]=(await c.execute<RowDataPacket[]>(linkReadSql(sql.C01,lock)))[0];
    if(!conn || conn.mode==="off")return {mode:"off",createEnabled:false,completedWriteback:false,serverBusinessDate,links:[],actions:[],requestsAccess:intake};
    await recheck(c,actor);
    const links:HubSpotLinkSummary[]=[];
    for(const id of intake?clientIds:[]){
      const refs=(await c.execute<RowDataPacket[]>(linkReadSql(sql.L07,lock),[id,null,null]))[0];
      for(const ref of refs){
        let row:RowDataPacket;
        try { row=(await visibleLink(c,actor,ref.id,lock)).link; }
        catch(err){if(err instanceof PublicError && (err.status===404 || err.status===409)) continue;throw err;}
        if(row.connection_id!==conn.id || row.client_id!==id) continue;
        const flags:string[]=JSON.parse(row.intake_flags_json);
        // Round-3 #1: a Ticket moved to another company shows no remote content to the old customer's people.
        const props=flags.includes("ownership_changed") ? {} : JSON.parse(row.raw_snapshot_json).properties ?? {};
        const actions:HubSpotAction[]=[];
        // UAT S2-B4: after an ownership change the diff is always refused (it would disclose moved content), so it is not offered.
        if(row.sync_state==="pending_review" && row.conflict_snapshot_json && !flags.includes("ownership_changed")) {
          actions.push("diff");
          if(actor.role==="project" && canResolveTicketDiff(row.sync_state,JSON.parse(row.conflict_snapshot_json),flags)) actions.push("resolve");
        }
        if(actor.role==="project" && canBind){
          if(flags.includes("verify_completion_receipt")) actions.push("reconcile");
          else if(row.head_sequence_no!=null){
            const [jobs]=await c.execute<RowDataPacket[]>(sql.J14,[row.id]);
            if(jobs.length) actions.push("reconcile");
          }
        }
        links.push({id:row.id,ticketId:row.external_object_id,requestId:row.request_id,projectId:row.project_id,
          bindingMode:row.binding_mode,clientId:row.client_id,
          subject:textValue(props.subject),serviceType:textValue(props.service_type),sourceLanguage:textValue(props.aigc_language),
          duration:textValue(props.aigc_video_duration),style:textValue(props.aigc_video_style),
          plannedQuantity:nonnegativeInteger(props.planned_video_quantity),startDate:textValue(props.aigc_start_date),
          externalDueDate:flags.includes("ownership_changed") ? null : textValue(row.external_due_date) ?? textValue(props.target_completion_date),
          holdReason:textValue(props.hold_reason),reworkReason:textValue(props.rework_reason),reworkStatus:textValue(props.rework_status),
          reworkNotes:textValue(props.rework_notes),acceptanceStatus:textValue(props.acceptance_status),
          acceptanceDate:textValue(props.acceptance_date),actualCompletionDate:textValue(props.actual_completion_date),
          remoteModifiedMs:nonnegativeInteger(row.remote_modified_ms),
          languageProjectId:row.language_project_id,syncState:row.sync_state,revision:Number(row.revision),flags,
          stage:hubspotStageName(props.hs_pipeline_stage),description:describeHubSpotTicket(props),actions});
      }
    }
    // D-SYNC-1 §9.3: Project links of visible customers; unmapped staging Projects only for a binding-capable PM.
    // Ticket intake mode reads nothing from 0015 and keeps its summary unchanged.
    const projectMode=Boolean(config && "intakeUnit" in config && config.intakeUnit==="project");
    const projectLinks:HubSpotProjectLinkSummary[]=[];
    if(intake && projectMode){
      const rows:RowDataPacket[]=[];
      for(const id of clientIds) rows.push(...(await c.execute<RowDataPacket[]>(psql.P10,[conn.id,id]))[0]);
      if(actor.role==="project" && canBind) rows.push(...(await c.execute<RowDataPacket[]>(psql.P11,[conn.id]))[0]);
      for(const row of rows){
        // Review #1: the same per-record business scope as requests and projects, not just the customer.
        if(!(await visibleProjectLink(c,actor,row,canBind))) continue;
        // Round-2 review #1/#2: after a company change, the new company's details stay hidden until a person resolves it.
        const flagsNow:string[]=JSON.parse(row.intake_flags_json);
        const hideRemote=flagsNow.includes("ownership_changed");
        const raw=hideRemote ? {} : JSON.parse(row.raw_snapshot_json),props=raw.properties ?? {};
        projectLinks.push({id:row.id,externalProjectId:row.external_project_id,requestId:row.request_id,projectId:row.project_id,clientId:row.client_id,
          name:textValue(props.hs_name),stage:hubspotProjectStageName(props.hs_pipeline_stage),syncState:row.sync_state,flags:JSON.parse(row.intake_flags_json),
          externalDueDate:textValue(props.hs_target_due_date),languages:textValue(props.language),
          ticketCount:Array.isArray(raw.ticketIds)?raw.ticketIds.length:0,revision:Number(row.revision),
          ticketIds:!hideRemote && Array.isArray(raw.ticketIds)?raw.ticketIds.map(String):[],
          pendingTicketIds:!hideRemote && row.project_id?await pendingProjectTickets(c,row):[],
          ...(!hideRemote && row.sync_state==="pending_review" ? {reviewChanges:projectReviewChanges(row.conflict_snapshot_json)} : {}),
          outbound:row.op?{op:row.op,state:String(row.op_state),resultCode:row.op_result_code??null}:null});
      }
    }
    if(delivery){
      const known=new Set(links.map(link=>link.id));
      for(const row of (await c.execute<RowDataPacket[]>(sql.L12,[conn.id,actor.email]))[0])
        if(!known.has(row.id)){known.add(row.id);links.push(deliveryLinkSummary(row));}
    }
    return {mode:conn.mode,completedWriteback:conn.mode==="controlled_bidirectional" && (Number(conn.outbound_milestones)&1)===1,
      createEnabled:intake && conn.mode==="controlled_bidirectional" && config?.createEnabled===true && config.uniqueRequestPropertyVerified===true &&
        !(config && "writeProjectAllowlist" in config && config.writeProjectAllowlist?.length),
      serverBusinessDate,links,...(projectMode?{projectLinks}:{}),
      ...(config && "writeProjectAllowlist" in config && config.writeProjectAllowlist?.length ? {writeProjects:config.writeProjectAllowlist.filter(id=>links.some(link=>link.projectId===id))} : {}),actions:!intake?[]:actor.role==="project" && canBind?["sync","bind"]:["sync"],requestsAccess:intake,
      ...(config && "intakeUnit" in config && config.intakeUnit==="project" ? {intakeUnit:"project" as const} : {})};
  };
  return 'transaction' in db ? db.transaction(read) : read(db);
}
