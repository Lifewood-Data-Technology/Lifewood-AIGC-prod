import type {PoolConnection} from "mysql2/promise";
import {hubspotStageName,type HubSpotClosePreview} from "../lib/hubspot-contract.ts";
import {PublicError} from "../lib/security-controls.ts";
import {audit,conflict,forbidden,hidden,invalidField,localId,priorReceipt,recheck,recordReceipt,type Actor} from "./hubspot-api-access.ts";
import {settled,unavailable,type BindingDeps} from "./hubspot-api-bindings.ts";
import {calendarDay,hintHubSpotOutbound,hsConnection,hsNow,hsRows,hsWrite,one} from "./hubspot-integration.ts";
import {closeProjectIds,closeRemoteReason,manualCloseEnabled,manualCloseTarget,manualProjectCompletionAuthorization} from "./hubspot-manual-close.ts";
import {hubspotProjectSql as psql,type HubSpotProject} from "./hubspot-project.ts";

const action="hubspot.project.close";
const ineligible=()=>new PublicError("This Project is not eligible for manual close.",409,"HUBSPOT_CLOSE_NOT_ELIGIBLE");
export class HubSpotCloseChanged extends PublicError {
  constructor(public readonly preview:HubSpotClosePreview) {
    super("Check the latest Project details before closing.",409,preview.blocked?"HUBSPOT_CLOSE_BLOCKED":"HUBSPOT_CLOSE_PREVIEW_CHANGED");
  }
}
function parse(input:Record<string,unknown>){
  if(input.mode==="preview" && Object.keys(input).length===1) return null;
  const {requestId,revision,actualCompletionDate,note="",acknowledgedWarnings}=input;
  if(input.mode!=="submit" || typeof revision!=="number" || !Number.isSafeInteger(revision) || revision<1 ||
    typeof actualCompletionDate!=="string" || !/^\d{4}-\d\d-\d\d$/.test(actualCompletionDate) || !calendarDay(actualCompletionDate,"UTC") ||
    typeof note!=="string" || note.length>1000 || !Array.isArray(acknowledgedWarnings) || acknowledgedWarnings.length>7 ||
    !acknowledgedWarnings.every(w=>typeof w==="string" && w.length<=64)) throw invalidField();
  return {requestId:localId(requestId),revision,actualCompletionDate,note:note.trim(),acknowledgedWarnings:acknowledgedWarnings as string[]};
}

async function facts(c:PoolConnection,linkId:string,projects:number,live:HubSpotProject|null,today:string,zone:string) {
  const [counts]=await hsRows(c,psql.P127,linkId,linkId);
  const languages=Number(counts.languages),delivered=Number(counts.delivered);
  let linked=0,linkedOpen=0,otherOpen=0,terminated=0,unknown=0;
  const known=new Map<string,boolean>();
  for(const ticket of await hsRows(c,psql.P125,linkId,linkId)){
    for(const key of [ticket.external_object_id,ticket.alias_id]) if(key) known.set(String(key),ticket.status==="已终止");
  }
  const members=new Set(live?.ticketIds);
  for(const id of members) {
    const stage=hubspotStageName(live?.ticketStages?.[id]);
    if(known.has(id)) linked++;
    if(!stage) unknown++;
    else if(stage!=="Completed") {
      if(known.has(id)) {linkedOpen++;if(known.get(id)) terminated++}
      else otherOpen++;
    }
  }
  const dueDate=calendarDay(live?.properties.hs_target_due_date,zone);
  const warnings:string[]=[];
  if(linkedOpen) warnings.push("linked:"+linkedOpen);
  if(otherOpen) warnings.push("other:"+otherOpen);
  if(languages>delivered) warnings.push("undelivered:"+(languages-delivered));
  if(dueDate && dueDate>today) warnings.push("due:"+dueDate);
  if(live?.properties.aigc_service_type?.split(";").some(type=>type.trim() && type.trim()!=="video_generation")) warnings.push("services");
  if(terminated) warnings.push("terminated:"+terminated);
  if(unknown) warnings.push("unknown:"+unknown);
  return {projects,languages,delivered,linked,other:members.size-linked,linkedOpen,otherOpen,dueDate,warnings};
}
type Result={linkId:string;revision:number;queued:true};
export async function closeHubSpotProject(actor:Actor,linkId:string,input:Record<string,unknown>,deps:BindingDeps):Promise<HubSpotClosePreview|Result>{
  const {db,config}=deps,id=localId(linkId);
  if(!manualCloseEnabled(config)) throw new PublicError("Manual close is disabled.",409,"HUBSPOT_CLOSE_DISABLED");
  if(actor.role!=="project") throw forbidden();
  const submission=parse(input);
  // Acquire C01 before the first consistent read. A simultaneous retry sees the first receipt and
  // a dispatched Ticket create cannot move between the final check and P124.
  async function inspect(c:PoolConnection){
    const conn=await hsConnection(c,config);
    const [link]=await hsRows(c,psql.P06,id);
    await recheck(c,actor);
    if(!link || link.connection_id!==conn.id) throw hidden();
    if(submission) {
      const prior=await priorReceipt(c,actor,action,submission.requestId);
      if(prior){
        if(prior.linkId!==id) throw conflict();
        return {prior:prior.result as Result};
      }
    }
    if(!manualCloseTarget(link)) throw ineligible();
    const ids=await closeProjectIds(c,link);
    if(!ids.length) throw ineligible();
    let blocked=await manualProjectCompletionAuthorization(c,config,link,actor.email,ids);
    if(blocked==="CLOSE_OWNER_CHANGED" || blocked==="CLOSE_PERMISSION_CHANGED") throw forbidden();
    if(link.op && !(link.op==="project_complete" && link.complete_requested_by && link.op_state==="blocked" && link.op_dispatched_ms==null))
      blocked=link.op_state==="uncertain" ? "CLOSE_OPEN_WRITES":"CLOSE_BUSY";
    if(conn.mode!=="controlled_bidirectional" || !config.projectCompleteEnabled) blocked="CLOSE_WRITES_DISABLED";
    return {link,ids,blocked,off:conn.mode==="off"};
  }
  const start=await settled(db.transaction(inspect));
  if(start.prior) return start.prior;
  let live:HubSpotProject|null=null;
  if(!start.off) {
    if(!deps.readProject) throw unavailable();
    try {live=await deps.readProject(String(start.link.external_project_id))}
    catch(error){
      if(!(error as {projectMissing?:boolean})?.projectMissing) throw unavailable();
    }
  }
  const result=await settled(db.transaction(async c=>{
    const current=await inspect(c);
    if(current.prior) return current.prior;
    const {link,ids}=current;
    if(link.revision!==start.link.revision || link.external_project_id!==start.link.external_project_id) throw conflict();
    const now=await hsNow(c),at=new Date(now).toISOString(),today=calendarDay(at,config.timeZone)!;
    const remote=live ? closeRemoteReason(config,link,live):"REMOTE_SCOPE_CHANGED";
    // A read started while another write was unresolved may predate its effect.
    const blocked=current.blocked??start.blocked??remote;
    const preview:HubSpotClosePreview={revision:Number(link.revision),today,blocked,
      recovery:!blocked?null:blocked==="CLOSE_OPEN_WRITES"?"reconcile":blocked==="CLOSE_BUSY" || blocked==="LOCAL_SCOPE_CHANGED"?"wait":"reload",
      ...await facts(c,id,ids.length,remote?null:live,today,config.timeZone)};
    if(!submission) return preview;
    if(submission.actualCompletionDate>today) throw invalidField();
    if(blocked || !live || submission.revision!==preview.revision || preview.warnings.some(w=>!submission.acknowledgedWarnings.includes(w)))
      throw new HubSpotCloseChanged(preview);
    const payload={actualCompletionDate:submission.actualCompletionDate,externalProjectId:live.id,companyId:live.primaryCompanyId,
      clientId:link.client_id,stage:live.properties.hs_pipeline_stage,identity:live.properties.aigc_project_id||""};
    const request={...submission,...payload,linkId:id,requestedBy:actor.email,requestedAt:at,warnings:preview.warnings};
    one(await hsWrite(c,psql.P124,actor.email,JSON.stringify(request),JSON.stringify(payload),now,id,link.revision));
    const result:Result={linkId:id,revision:preview.revision+1,queued:true};
    await recordReceipt(c,actor,action,submission.requestId,{...request,result});
    await audit(c,actor,action,id,request);
    return result;
  }));
  if("queued" in result) hintHubSpotOutbound();
  return result;
}
