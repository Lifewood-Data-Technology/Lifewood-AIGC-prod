import type { PoolConnection } from "mysql2/promise";
import { hubspotSql as sql } from "./hubspot-sql";
import { ticketRework, writeScopeAllows, carryHubSpotDocuments,hsRows,hsWrite,one,updateHubSpotLink,enqueueHubSpotCompletion,enqueueHubSpotNote,type HubSpotConfig,type HubSpotDatabase } from "./hubspot-integration";
import { recheck, type Actor } from "./hubspot-api-access";
import { validCalendarDate } from "../lib/employee-workflow";
import { hubspotStageName,canCloseHubSpotStage,mapHubSpotLanguage,sameHubSpotLanguage,hubspotProjectStageName } from "../lib/hubspot-contract";
import { hubspotProjectSql as psql } from "./hubspot-project-sql";
import { hubspotProjectScope, scopeUnavailable } from "./hubspot-project-scope";
import { readHubSpotDeliveryProof } from "./hubspot-delivery";
import { PublicError } from "../lib/security-controls";

export async function reviseSubmittedHubSpot(db:HubSpotDatabase,email:string,guard:Actor["guards"][number],input:Record<string,string>) {
  const versions=[input.expectedRevision,input.expectedPlanVersion,input.expectedRecycleRevision];
  if(versions.some(v=>!/^\d+$/.test(v)||!Number.isSafeInteger(Number(v)))) throw new PublicError("Current request versions are required.",422);
  return db.transaction(async c=>{
    await recheck(c,{email,role:"client",guards:[guard]});
    const [ref]=await hsRows(c,sql.L07,null,input.requestId,null);
    const [link]=ref?await hsRows(c,sql.L09,ref.id,email,email):[];
    if(!link)throw new PublicError("Ticket request is unavailable.",404);
    const [req]=await hsRows(c,sql.B01,input.requestId);
    if(!req || req.status!=="submitted" || req.project_id || req.creation_mode==="pm_direct" || link.sync_state!=="synced" ||
      link.head_sequence_no!=null || [req.revision,req.plan_version,req.recycle_revision].some((v,i)=>Number(v)!==Number(versions[i])))
      throw new PublicError("Review the latest request before saving.",409);
    const title=input.name?.trim(),body=input.requirements?.trim(),due=input.dueDate;
    if(!title || !body || title.length>255 || body.length>20000 || !validCalendarDate(due) || (input.languages && input.languages!==req.language_codes))
      throw new PublicError("Provide a valid title, brief and date within length limits. Ticket language requires a separate scope review.",422);
    const plan=JSON.parse(req.planning_json||"{}");
    const oldPlan=JSON.stringify(plan);
    if(title!==req.title || body!==req.requirements || due!==req.due_date){
      delete plan.analysisToken;delete plan.decisions;
      if(due!==req.due_date && plan.projectDueDate===req.due_date)delete plan.projectDueDate;
    }
    const revision=Number(req.revision)+1,now=new Date().toISOString();
    if(Object.hasOwn(plan,"requestRevision"))plan.requestRevision=revision;
    const newPlan=JSON.stringify(plan),changed=Number(oldPlan!==newPlan);
    const sameTitle=title===req.title;
    const fields=[title,input.nameZh?.trim()||(sameTitle&&req.title_zh?String(req.title_zh):title),input.nameEn?.trim()||(sameTitle&&req.title_en?String(req.title_en):title),req.language_codes,req.videos_json,body,due];
    one(await hsWrite(c,sql.B03,...fields,newPlan,changed,now,req.id,req.revision,req.plan_version,req.recycle_revision));
    await c.execute("INSERT INTO project_request_revisions(id,request_id,revision_number,title,title_zh,title_en,language_codes,videos_json,requirements,due_date,submitted_by,change_notes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      [crypto.randomUUID(),req.id,revision,...fields,email,input.changeNotes?.trim()||"Sales revision",now]);
    await carryHubSpotDocuments(c,req.id,Number(req.revision),revision,now);
    await c.execute("INSERT INTO audit_logs(action,actor_email,subject,details,created_at) VALUES(?,?,?,?,?)",
      ["hubspot.request.revise_submitted",email,req.id,JSON.stringify({revision}),now]);
    return {ok:true,requestId:req.id,revision,planVersion:Number(req.plan_version)+changed};
  });
}

/** D-SYNC-1 §9.4: accepting a Project-sourced request binds the HubSpot Project to the new AIGC project, one to one.
 * Returns false when the request did not come from a HubSpot Project. */
async function acceptHubSpotProject(c:PoolConnection,requestId:string,projectId:string) {
  const [link]=await hsRows(c,psql.P08,requestId);
  if(!link)return false;
  const stage=hubspotProjectStageName(JSON.parse(link.raw_snapshot_json).properties?.hs_pipeline_stage);
  if(link.sync_state!=="synced" || link.project_id || !(stage==="Planning" || stage==="Execution"))
    throw new PublicError("Resolve the HubSpot Project intake before accepting.",409);
  if(await hubspotProjectScope(c,projectId,{lock:true}).catch(scopeUnavailable)!==null)
    throw new PublicError("This project is already linked to a HubSpot Project.",409);
  one(await hsWrite(c,psql.P09,projectId,link.id,link.revision));
  // §9.11 (S2): existing HubSpot Tickets gate automatic creation dynamically (pendingProjectTickets); nothing to store here.
  await c.execute("INSERT INTO audit_logs(action,actor_email,subject,details,created_at) VALUES(?,?,?,?,?)",
    ["hubspot.project_accepted","hubspot:project",link.id,JSON.stringify({requestId,projectId,externalProjectId:link.external_project_id}),new Date().toISOString()]);
  return true;
}
export async function acceptedHubSpotScope(c:PoolConnection,requestId:string,projectId:string,mode:unknown,choice:string|undefined,explicitTask:string|undefined,confirmedQuantity:number) {
  const [ref]=await hsRows(c,sql.L07,null,requestId,null);
  // Iteration A (2026-12-10): no Ticket is created at acceptance any more (tasks wait for assignment), so nothing to wake here.
  if(!ref && mode==="hubspot_intake" && await acceptHubSpotProject(c,requestId,projectId))return;
  if(!ref && mode!=="hubspot_intake")return;
  // Iteration A (2026-12-10): "plan videos later" (no video confirmed) is not available to a Ticket-bound request.
  if(ref && confirmedQuantity===0)throw new PublicError("Plan at least one video for this request before accepting.",409,"PLANNING_REQUIRED");
  const [link]=ref?await hsRows(c,sql.L02,ref.id):[];
  if(!link || !["synced","outbox_pending"].includes(link.sync_state))throw new PublicError("Resolve Ticket intake before accepting.",409);
  const props=JSON.parse(link.raw_snapshot_json).properties;
  if(!props && link.binding_mode==="aigc_origin" && !link.external_object_id){
    await updateHubSpotLink(c,link,{project_id:projectId});
    return;
  }
  const code=mapHubSpotLanguage(props?.aigc_language).code;
  if(!code || !Number.isSafeInteger(confirmedQuantity) || confirmedQuantity < 1 || ["Draft","Rework","On Hold","Completed"].includes(hubspotStageName(props?.hs_pipeline_stage)??"Draft"))
    throw new PublicError("Confirm production language, quantity and Ticket stage.",409);
  const tasks=await hsRows(c,"SELECT id,language_code FROM language_projects WHERE project_id=? ORDER BY id FOR UPDATE",projectId);
  const eligible=tasks.filter(t=>sameHubSpotLanguage(t.language_code,code));
  let languageProjectId:string|null;
  if(choice==="project" && tasks.length && eligible.length===tasks.length) languageProjectId=null;
  else if(explicitTask && eligible.some(t=>t.id===explicitTask)) languageProjectId=explicitTask;
  else if(eligible.length===1) languageProjectId=eligible[0].id;
  else throw new PublicError("Select the language task or confirm the whole-project scope.",409);
  const scopes=await hsRows(c,sql.L04,projectId);
  if(scopes.some(s=>s.id!==link.id && (!languageProjectId || !s.language_project_id || s.language_project_id===languageProjectId)))
    throw new PublicError("Ticket scope overlaps an existing binding.",409);
  await updateHubSpotLink(c,link,{project_id:projectId,language_project_id:languageProjectId});
}

export async function recordHubSpotDelivery(c:PoolConnection,config:HubSpotConfig,projectId:string,taskId:string,receiptId:string,status:string|undefined,acceptanceDate:string|undefined) {
  const [conn]=await hsRows(c,sql.C01);
  if(!conn || conn.portal_id!==config.portalId || conn.pipeline_id!==config.pipelineId)return;
  const canWrite=conn.mode==="controlled_bidirectional" && (conn.outbound_milestones&1) && writeScopeAllows(config,projectId);
  for(const scope of await hsRows(c,sql.L04,projectId)){
    if(scope.language_project_id && scope.language_project_id!==taskId)continue;
    const [link]=await hsRows(c,sql.L02,scope.id);
    // Store the operator's input only on a dispatched shared create. A queued create has no remote effect to close.
    if(link && !link.external_object_id && link.language_project_id===taskId && link.head_sequence_no!=null) {
      await hsWrite(c,psql.P106,JSON.stringify({receiptId,status,acceptanceDate}),link.id,link.head_sequence_no);
    }
    if(!canWrite || !link?.external_object_id || !["synced","outbox_pending"].includes(link.sync_state))continue;
    // An unfinished scope (other language tasks still open) never blocks the local delivery.
    const proof=await readHubSpotDeliveryProof(c,projectId,scope.language_project_id);
    if(!proof)continue;
    // Remote stage decides before acceptance input: a Completed ticket needs no write (inbound
    // polling verifies its receipt), and a held/reworked/draft ticket goes to PM review.
    const snapshot=JSON.parse(link.raw_snapshot_json),stageId=snapshot.properties?.hs_pipeline_stage;
    if(hubspotStageName(stageId)==="Completed")continue;
    const ownReturn=hubspotStageName(stageId)==="Rework" && snapshot.localRework===true &&
      (await ticketRework(c,config,link))?.rework_status==="Rework Completed";
    if(!canCloseHubSpotStage(stageId) && !ownReturn){
      const base=link.conflict_snapshot_json || JSON.stringify({base:snapshot,local:{receiptId,...proof},remote:snapshot});
      await updateHubSpotLink(c,link,{sync_state:"pending_review",conflict_snapshot_json:base});
      continue;
    }
    if(status==="Partially Accepted"){
      await updateHubSpotLink(c,link,{sync_state:"pending_review",conflict_snapshot_json:JSON.stringify({
        base:snapshot,remote:snapshot,local:{receiptId,acceptance_status:status},changeRequest:"partial_acceptance"})});
      continue;
    }
    // Automatic close is ready: the operator must state the acceptance explicitly. Throwing rolls
    // back the whole delivery transaction, so the task stays in its previous state.
    if(!status)throw new PublicError("Choose the customer's acceptance status before closing the HubSpot ticket.",422,"HUBSPOT_ACCEPTANCE_REQUIRED");
    if(status!=="Accepted" || acceptanceDate && (!validCalendarDate(acceptanceDate) || acceptanceDate<proof.actualCompletionDate))throw new PublicError("Confirm acceptance and use a date on or after delivery.",422);
    // The original sign-off guard already requires customer acceptance and current-version delivery.
    await enqueueHubSpotCompletion(c,config,link.id,receiptId,{...proof,...(acceptanceDate?{acceptanceDate}:{})});
    if(config.noteEnabled)await enqueueHubSpotNote(c,config,link.id,receiptId);
  }
}
