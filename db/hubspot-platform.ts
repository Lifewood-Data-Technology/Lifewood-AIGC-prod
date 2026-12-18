import type { NativeReader } from "./database";
import type { RowDataPacket } from "mysql2/promise";
import { calendarDay, intakeScoped, type HubSpotConfig, type HubSpotDatabase } from "./hubspot-integration";
import type { HubSpotAction, HubSpotIntakeState, HubSpotLinkSummary, HubSpotPlatformSummary, HubSpotProjectLinkSummary } from "../lib/hubspot-contract";
import { describeHubSpotTicket, hubspotProjectStageName, hubspotStageName } from "../lib/hubspot-contract";
import { hubspotSql as sql } from "./hubspot-sql";
import { hubspotProjectSql as psql } from "./hubspot-project-sql";
import { boundCreates, pendingProjectTickets, projectReviewChanges, ticketOwnership, ticketShown } from "./hubspot-project";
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

/** Plan v2 §6: why a staged Project waits and what this account may do. Reads local state only (no network). */
/** Plan v3 §3.2: what the settings say about a company (Deseret fixed; stored rows first; environment fallback). */
export function companySetting(company:string|null,config:Partial<HubSpotConfig>|null,stored:ReadonlyMap<string,{kind:string;clientId:string|null;name?:string|null}>):{kind:"customer"|"shared"|"deseret"|"none";clientId:string|null} {
  if(!company) return {kind:"none",clientId:null};
  if(config?.deseretCompanyId && config.deseretClientId && company===config.deseretCompanyId) return {kind:"deseret",clientId:config.deseretClientId};
  const row=stored.get(company);
  if(row) return row.kind==="shared" ? {kind:"shared",clientId:null} : {kind:"customer",clientId:row.clientId};
  const env=config?.companyClients ?? {};
  if(Object.hasOwn(env,company)) return {kind:"customer",clientId:env[company]};
  return config?.sharedCompanies?.includes(company) ? {kind:"shared",clientId:null} : {kind:"none",clientId:null};
}
/** Plan v3 §2.3: the actions a person may take on a reviewed change of the Project's Primary company. */
function companyReview(row:RowDataPacket,raw:{primaryCompanyId?:unknown},config:Partial<HubSpotConfig>|null,stored:ReadonlyMap<string,{kind:string;clientId:string|null;name?:string|null}>,
  actor:Actor,canBind:boolean,writable:boolean):HubSpotProjectLinkSummary["companyReview"] {
  const flags:string[]=JSON.parse(row.intake_flags_json);
  if(row.sync_state!=="pending_review" || !flags.includes("ownership_changed")) return undefined;
  const current=textValue(raw.primaryCompanyId),confirmed=textValue(row.confirmed_company_id);
  // Display names: the stored settings first, then the names HubSpot gave with the snapshots (base = before the change).
  const base=(()=>{try {return JSON.parse(String(row.conflict_snapshot_json ?? "null"))?.base ?? null} catch {return null}})();
  const nameOf=(id:string|null,fallback:unknown)=>id ? stored.get(id)?.name ?? textValue(fallback) : null;
  const setting=companySetting(current,config,stored),sameCustomer=Boolean(setting.clientId && setting.clientId===row.client_id);
  const accepted=Boolean(row.project_id),allowed=actor.role==="project" && canBind;
  const actions:("accept_new_company"|"restore_hubspot"|"reassign_request")[]=[];
  if(allowed && current && sameCustomer) actions.push("accept_new_company");
  // Not for a shared Project (db/hubspot-api-review.ts): its company is put right in HubSpot itself.
  if(allowed && writable && row.binding_model!=="shared" && current && confirmed && current!==confirmed && (!config?.writeProjectAllowlist?.length || (row.project_id && config.writeProjectAllowlist.includes(String(row.project_id))))) actions.push("restore_hubspot");
  if(allowed && current && !sameCustomer && !accepted && row.request_id) actions.push("reassign_request");
  return {fromCompanyId:confirmed,toCompanyId:current,fromCompanyName:nameOf(confirmed,base?.primaryCompanyId===confirmed?base?.primaryCompanyName:null),
    toCompanyName:nameOf(current,(raw as {primaryCompanyName?:unknown}).primaryCompanyName),toKind:setting.kind,toClientId:setting.clientId,sameCustomer,accepted,actions};
}
async function intakeState(c:NativeReader,row:RowDataPacket,raw:{primaryCompanyId?:unknown;properties?:Record<string,unknown>},
  config:Partial<HubSpotConfig>|null,stored:ReadonlyMap<string,{kind:string;clientId:string|null;name?:string|null}>,actor:Actor,canBind:boolean,manageCustomers:boolean):Promise<HubSpotIntakeState> {
  const flags:string[]=JSON.parse(row.intake_flags_json),props=raw.properties ?? {};
  const stage=hubspotProjectStageName(props.hs_pipeline_stage),company=textValue(raw.primaryCompanyId);
  const setting=companySetting(company,config,stored);
  const mapped=setting.clientId,shared=setting.kind==="shared";
  const owner=textValue(props.hubspot_owner_id),ownerEmails=config?.ownerEmails ?? {};
  const suggestedSalesEmail=owner && Object.hasOwn(ownerEmails,owner) ? ownerEmails[owner] : null;
  let situation:HubSpotIntakeState["situation"]="other",knownClientId:string|null=null,salesEmail:string|null=null;
  const elsewhere=!company || row.sync_state!=="staging" || !(stage==="Planning" || stage==="Execution") ||
    flags.some(flag=>["legacy_ticket_intake","remote_project_missing","customer_locked"].includes(flag));
  if(!elsewhere && mapped) {
    const [[client]]=await c.execute<RowDataPacket[]>("SELECT id,owner_email FROM clients WHERE id=? AND deleted_at IS NULL AND status<>'Disabled'",[mapped]);
    if(client) {
      knownClientId=String(client.id);salesEmail=textValue(client.owner_email);
      const [[sales]]=salesEmail ? await c.execute<RowDataPacket[]>("SELECT email FROM accounts WHERE email=? AND access_group='client' AND status='active' AND must_change_password=0 AND NOT EXISTS (SELECT 1 FROM account_permissions d WHERE d.account_email=accounts.email AND d.permission_key='requests.create' AND d.allowed=0)",[salesEmail]) : [[]];
      // 2026-12-09: a Project made by hand under the Deseret company always waits for a PM to confirm it (due date or not).
      situation=!sales ? "sales" : setting.kind==="deseret" ? "deseret" : flags.includes("missing_due_date") ? "due" : "other";
    }
  } else if(!elsewhere) situation=flags.includes("missing_due_date") ? "both" : "client";
  const canComplete=actor.role==="project" && canBind && (situation==="due" || situation==="client" || situation==="both" || situation==="deseret");
  return {situation,knownClientId,salesEmail,suggestedSalesEmail,canComplete,shared,needsDue:flags.includes("missing_due_date"),
    canRemember:canComplete && manageCustomers && Boolean(company) && !mapped && !shared};
}

const unlinkedProject=(row:RowDataPacket)=>!row.client_id && !row.request_id && !row.project_id;
/** A staged or reviewed Project with no customer, request or project, and nothing left to do in AIGC: cancelled or completed
 * in HubSpot, archived, or gone. Mirrors the SQL of P11, which leaves these out before its limit. */
export function stagedProjectClosed(row:RowDataPacket,flags:string[],raw:{archived?:unknown}) {
  return (row.sync_state==="staging" || row.sync_state==="pending_review") && unlinkedProject(row) &&
    (raw.archived===true || flags.some(flag=>flag==="external_cancelled" || flag==="external_completed" || flag==="remote_project_missing"));
}
/** The reason a PM gave when setting a staged Project aside ("not handled in AIGC"), with who and when. */
function dismissedProject(row:RowDataPacket,flags:string[]):HubSpotProjectLinkSummary["dismissed"] {
  if(row.sync_state!=="history_only" || !unlinkedProject(row) || !flags.includes("dismissed_in_aigc")) return undefined;
  let note:{reason?:unknown;by?:unknown;at?:unknown}={};
  try {note=JSON.parse(String(row.conflict_snapshot_json ?? "null"))?.dismissed ?? {}} catch {/* shown without a reason */}
  return {reason:textValue(note.reason) ?? "",by:textValue(note.by),at:textValue(note.at)};
}

/** A Project that was set aside, as the ignored list shows it. */
function dismissedLinkSummary(row:RowDataPacket):HubSpotProjectLinkSummary {
  const flags:string[]=JSON.parse(row.intake_flags_json),raw=JSON.parse(row.raw_snapshot_json),props=raw.properties ?? {};
  return {id:row.id,externalProjectId:row.external_project_id,requestId:null,projectId:null,clientId:null,name:textValue(props.hs_name),
    stage:hubspotProjectStageName(props.hs_pipeline_stage),syncState:row.sync_state,flags,externalDueDate:textValue(props.hs_target_due_date),languages:textValue(props.language),
    ticketCount:Array.isArray(raw.ticketIds)?raw.ticketIds.length:0,revision:Number(row.revision),ticketIds:[],pendingTicketIds:[],outbound:null,
    companyId:textValue(raw.primaryCompanyId),companyName:textValue(raw.primaryCompanyName),plannedDueDate:null,clientSource:null,dismissed:dismissedProject(row,flags)};
}
/** 2026-12-11: the ignored Projects after a given link ID (200 a page), for a PM with the HubSpot link permission, so every
 * Project that was set aside can be reached and restored however many there are. */
export async function dismissedProjectPage(db:HubSpotDatabase,actor:Actor,config:Pick<HubSpotConfig,"intakeUnit">,after:string):Promise<{links:HubSpotProjectLinkSummary[]}> {
  if(actor.role!=="project") throw new PublicError("This action requires business authorization.",403,"HUBSPOT_FORBIDDEN");
  // The same conditions as the list in the workspace summary: Project intake, and a connection that is on.
  if(config.intakeUnit!=="project") return {links:[]};
  return db.transaction(async c=>{
    await recheck(c,actor);
    const [conn]=(await c.execute<RowDataPacket[]>(sql.C01))[0];
    if(!conn || conn.mode==="off") return {links:[]};
    const [rows]=await c.execute<RowDataPacket[]>(psql.P68,[conn.id,after]);
    return {links:rows.map(dismissedLinkSummary)};
  });
}

/** Read-only projection for the sign-off (delivery) scope: only what the delivery close card and
 * its blocking reasons need. No request link, ticket content or intake fields; never any action. */
function deliveryLinkSummary(row:RowDataPacket):HubSpotLinkSummary {
  const snapshot=JSON.parse(row.raw_snapshot_json);
  const props=(JSON.parse(row.intake_flags_json) as string[]).includes("ownership_changed") ? {} : snapshot.properties ?? {};
  return {id:row.id,ticketId:row.external_object_id,requestId:null,projectId:row.project_id,languageProjectId:row.language_project_id,
    bindingMode:row.binding_mode,clientId:row.client_id,subject:null,serviceType:null,sourceLanguage:null,duration:null,style:null,
    plannedQuantity:null,startDate:null,externalDueDate:null,holdReason:textValue(props.hold_reason),reworkReason:textValue(props.rework_reason),
    ...(hubspotStageName(props.hs_pipeline_stage)==="Rework" && snapshot.localRework===true ? {localRework:true}:{}),
    reworkStatus:textValue(props.rework_status),reworkNotes:textValue(props.rework_notes),acceptanceStatus:null,acceptanceDate:null,
    actualCompletionDate:null,remoteModifiedMs:null,syncState:row.sync_state,revision:Number(row.revision),flags:JSON.parse(row.intake_flags_json),
    stage:hubspotStageName(props.hs_pipeline_stage),description:describeHubSpotTicket({}),actions:[]};
}

/** A Project link is visible when its request or project is: Sales sees their own requests and projects; a PM sees requests
 * assigned to them or unassigned, and projects they manage; unaccepted staging is a binding PM's intake queue only. */
export async function visibleProjectLink(c:NativeReader,actor:Actor,row:RowDataPacket,canBind:boolean) {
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
  access:{intake?:boolean;delivery?:boolean;manageCustomers?:boolean}={}):Promise<HubSpotPlatformSummary>{
  const intake=access.intake!==false,delivery=access.delivery===true && actor.role==="client";
  const timeZone=(config && "timeZone" in config && config.timeZone) ? config.timeZone : "Asia/Singapore";
  const serverBusinessDate=calendarDay(new Date().toISOString(),timeZone) || new Date().toISOString().slice(0,10);
  const lock = 'transaction' in db;
  const read = async (c:NativeReader):Promise<HubSpotPlatformSummary>=>{
    const [conn]=(await c.execute<RowDataPacket[]>(linkReadSql(sql.C01,lock)))[0];
    if(!conn || conn.mode==="off")return {mode:"off",createEnabled:false,completedWriteback:false,serverBusinessDate,links:[],actions:[],requestsAccess:intake};
    await recheck(c,actor);
    // Codex reviews 3–5 (N02): a Ticket of a project that is linked many-to-one is named to that project's own people only.
    // `creates`: what the creates of such projects that are still being confirmed know of their Tickets, by every ID AIGC
    // recorded for each, and the Ticket links that hold one of them (boundCreates). Asked once, and only where something
    // could be one of them.
    let creates:ReturnType<typeof boundCreates>|undefined;
    const known=()=>creates ??= boundCreates(c,conn.id);
    const links:HubSpotLinkSummary[]=[];
    for(const id of intake?clientIds:[]){
      const refs=(await c.execute<RowDataPacket[]>(linkReadSql(sql.L07,lock),[id,null,null]))[0];
      for(const ref of refs){
        let row:RowDataPacket;
        try { row=(await visibleLink(c,actor,ref.id,lock)).link; }
        catch(err){if(err instanceof PublicError && (err.status===404 || err.status===409)) continue;throw err;}
        if(row.connection_id!==conn.id || row.client_id!==id) continue;
        // A Ticket nobody has taken yet is offered to every PM of the customer. One that a create of a project linked
        // many-to-one is being confirmed for is that project's Ticket, read from HubSpot before the create was settled:
        // it is not offered (N02), whether that create knows it by the ID it has here or by one merged into it (review 4).
        // Once the create is settled the Ticket is recorded with its project.
        if(!row.project_id && !row.request_id && row.external_object_id) {
          const pending=await known();
          // A sent create without any known ID can be any unclaimed Ticket.
          // Do not disclose its number or subject via links while projectLinks withholds it.
          if(pending.unknown || pending.claimed.has(String(row.external_object_id)) || pending.links.has(String(row.id))) continue;
        }
        const flags:string[]=JSON.parse(row.intake_flags_json);
        // Round-3 #1: a Ticket moved to another company shows no remote content to the old customer's people.
        const snapshot=JSON.parse(row.raw_snapshot_json);
        const props=flags.includes("ownership_changed") ? {} : snapshot.properties ?? {};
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
          ...(hubspotStageName(props.hs_pipeline_stage)==="Rework" && snapshot.localRework===true ? {localRework:true}:{}),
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
    let projectQueue:HubSpotPlatformSummary["stagedCounts"];
    if(intake && projectMode){
      const rows:RowDataPacket[]=[];
      const hubspotConfig=config as Partial<HubSpotConfig>|null;
      // New links can be made (db/hubspot-api-bindings.ts bindingEnabled).
      const linking=hubspotConfig?.sharedBindingEnabled===true && hubspotConfig.projectIntakeMode==="ledger";
      const [storedRows]=await c.execute<RowDataPacket[]>(psql.P51);
      const stored=new Map(storedRows.map(row=>[String(row.company_id),{kind:String(row.kind),clientId:row.client_id==null?null:String(row.client_id),name:textValue(row.company_name)}]));
      for(const id of clientIds) rows.push(...(await c.execute<RowDataPacket[]>(psql.P10,[conn.id,id]))[0]);
      if(actor.role==="project" && canBind) {
        rows.push(...(await c.execute<RowDataPacket[]>(psql.P11,[conn.id]))[0],...(await c.execute<RowDataPacket[]>(psql.P66,[conn.id]))[0]);
        const [[counts]]=await c.execute<RowDataPacket[]>(psql.P67,[conn.id,conn.id]);
        projectQueue={waiting:Number(counts?.waiting ?? 0),dismissed:Number(counts?.dismissed ?? 0)};
      }
      // N02: who owns the Tickets these rows list (ticketOwnership: one read for the whole list). A shared Project sends no
      // Ticket ID at all.
      const listedBy=(row:RowDataPacket):string[]=>{
        if(row.binding_model==="shared") return [];
        try {const listed=(JSON.parse(String(row.raw_snapshot_json || "{}")) as {ticketIds?:unknown}).ticketIds;return Array.isArray(listed) ? listed.map(String) : []} catch {return []}
      };
      const listedIds=[...new Set(rows.flatMap(listedBy))];
      const ownership=listedIds.length ? await ticketOwnership(c,conn.id,listedIds,await known()) : null;
      const shownAs=(row:RowDataPacket,ticketId:string)=>ownership ? ticketShown(ownership,row.project_id,ticketId) : "named" as const;
      /** The IDs of these Tickets that may be named on the row, and how many of the others are another project's or not settled. */
      const told=(row:RowDataPacket,ids:string[])=>({named:ids.filter(id=>shownAs(row,id)==="named"),
        elsewhere:ids.filter(id=>shownAs(row,id)==="elsewhere").length,unsettled:ids.filter(id=>shownAs(row,id)==="unsettled").length});
      for(const row of rows){
        // Many-to-one Spec §11.5 (T7A.2): a shared Project is shown with the linked projects this account manages or signs
        // off. A PM who may link also sees one that has none of theirs (to add a project to it); nobody else does.
        const shared=row.binding_model==="shared";
        let boundProjects:{projectId:string;autoTicket:boolean}[]|undefined,bindingCount=0;
        if(shared) {
          const [bindings]=await c.execute<RowDataPacket[]>(psql.P109,[row.id]);
          bindingCount=bindings.length;
          boundProjects=bindings.filter(b=>!Number(b.locked) && (actor.role==="client" ? b.sales_email : b.project_owner_email)===actor.email)
            .map(b=>({projectId:String(b.project_id),autoTicket:Boolean(Number(b.auto_ticket))}));
          if(!boundProjects.length && !(actor.role==="project" && canBind)) continue;
          const [locks]=await c.execute<RowDataPacket[]>("SELECT 1 FROM business_deletion_locks WHERE scope_id=? OR scope_id=? LIMIT 1",["customer:"+String(row.client_id??""),"project:"]);
          if(locks.length) continue;
        }
        // Review #1: the same per-record business scope as requests and projects, not just the customer.
        else if(!(await visibleProjectLink(c,actor,row,canBind))) continue;
        // Round-2 review #1/#2: after a company change, the new company's details stay hidden until a person resolves it.
        const flagsNow:string[]=JSON.parse(row.intake_flags_json);
        const hideRemote=flagsNow.includes("ownership_changed");
        const mayReview=!shared || (actor.role==="project" && canBind && Boolean(boundProjects?.length));
        const raw=hideRemote ? {} : JSON.parse(row.raw_snapshot_json),props=raw.properties ?? {};
        // 2026-12-10: a staged Project that HubSpot cancelled, completed, archived or deleted leaves the list by itself.
        // The link stays staged, so it returns when HubSpot reopens the Project.
        if(stagedProjectClosed(row,flagsNow,raw)) continue;
        const dismissed=dismissedProject(row,flagsNow);
        // T7A.2: the Ticket IDs of a shared Project belong to several PMs' projects; its own page sorts them by who may see
        // them. While projects can be linked, a Project nobody is linked to yet is a candidate, and one of its Tickets may
        // be another AIGC project's: its IDs stay here too (the candidates name the ones a first link would leave alone).
        // With linking off a row that is not shared is sent as before, less the Tickets of projects linked many-to-one and,
        // while a create of such a project knows nothing of its Ticket, those nobody owns (N02): those are counted, on a
        // one-to-one and a request row as well, whatever the switch says.
        const sendsIds=!shared && !(linking && !row.project_id && !row.request_id) && !hideRemote;
        const listed=told(row,sendsIds && Array.isArray(raw.ticketIds) ? raw.ticketIds.map(String) : []);
        // What blocks the project is unchanged (pendingProjectTickets); the page is told how many of them it cannot name.
        const waiting=told(row,!hideRemote && row.project_id ? await pendingProjectTickets(c,row) : []);
        projectLinks.push({id:row.id,externalProjectId:row.external_project_id,requestId:row.request_id,projectId:row.project_id,clientId:row.client_id,
          name:textValue(props.hs_name),stage:hubspotProjectStageName(props.hs_pipeline_stage),syncState:row.sync_state,flags:JSON.parse(row.intake_flags_json),
          externalDueDate:textValue(props.hs_target_due_date),languages:textValue(props.language),
          ticketCount:Array.isArray(raw.ticketIds)?raw.ticketIds.length:0,revision:Number(row.revision),
          // A one-to-one row is sent exactly as before: only a shared Project says what it is.
          ...(shared ? {bindingModel:"shared" as const,boundProjects,bindingCount} : {}),
          ticketIds:listed.named,...(listed.elsewhere ? {ticketsElsewhere:listed.elsewhere} : {}),...(listed.unsettled ? {ticketsUnsettled:listed.unsettled} : {}),
          pendingTicketIds:waiting.named,...(waiting.elsewhere ? {pendingElsewhere:waiting.elsewhere} : {}),...(waiting.unsettled ? {pendingUnsettled:waiting.unsettled} : {}),
          ...(mayReview && !hideRemote && row.sync_state==="pending_review" ? {reviewChanges:projectReviewChanges(row.conflict_snapshot_json)} : {}),
          outbound:row.op?{op:row.op,state:String(row.op_state),resultCode:row.op_result_code??null}:null,
          companyId:hideRemote ? null : textValue(raw.primaryCompanyId),companyName:hideRemote ? null : textValue(raw.primaryCompanyName),
          plannedDueDate:textValue(row.planned_due_date),clientSource:row.client_source==="mapping" || row.client_source==="project" ? row.client_source : null,
          ...(row.sync_state==="staging" && !row.client_id ? {intake:await intakeState(c,row,raw,hubspotConfig,stored,actor,canBind,access.manageCustomers===true)} : {}),
          ...(dismissed ? {dismissed} : {}),
          // The remote stays hidden after an ownership change; only a binding PM sees which company it moved to, to resolve it.
          ...(mayReview && row.sync_state==="pending_review" && actor.role==="project" && canBind ? {companyReview:companyReview(row,JSON.parse(row.raw_snapshot_json),hubspotConfig,stored,actor,canBind,conn.mode==="controlled_bidirectional")} : {})});
      }
    }
    if(delivery){
      const known=new Set(links.map(link=>link.id));
      for(const row of (await c.execute<RowDataPacket[]>(sql.L12,[conn.id,actor.email]))[0])
        if(!known.has(row.id)){known.add(row.id);links.push(deliveryLinkSummary(row));}
    }
    const sharedTicketsUnsettled=intake && canBind && actor.role==="project" &&
      projectLinks.some(link=>link.boundProjects?.length) && (await c.execute<RowDataPacket[]>(psql.P102,[conn.id]))[0].length>0;
    return {mode:conn.mode,completedWriteback:conn.mode==="controlled_bidirectional" && (Number(conn.outbound_milestones)&1)===1,
      createEnabled:intake && conn.mode==="controlled_bidirectional" && config?.createEnabled===true && config.uniqueRequestPropertyVerified===true &&
        !(config && "writeProjectAllowlist" in config && config.writeProjectAllowlist?.length),
      ...(projectMode && intakeScoped(config as HubSpotConfig) ? {requiresProjectLink:true as const} : {}),
      ...(sharedTicketsUnsettled ? {sharedTicketsUnsettled:true as const} : {}),
      serverBusinessDate,links,...(projectMode?{projectLinks}:{}),
      // The page links a HubSpot Project number to its record in HubSpot.
      ...(projectMode && /^\d+$/.test(String(conn.portal_id ?? "")) ? {portalId:String(conn.portal_id)} : {}),...(projectQueue?{stagedCounts:projectQueue}:{}),
      ...(config && "writeProjectAllowlist" in config && config.writeProjectAllowlist?.length ? {writeProjects:config.writeProjectAllowlist.filter(id=>links.some(link=>link.projectId===id))} : {}),actions:!intake?[]:actor.role==="project" && canBind?["sync","bind"]:["sync"],requestsAccess:intake,
      ...(config && "intakeUnit" in config && config.intakeUnit==="project" ? {intakeUnit:"project" as const} : {}),
      ...(intake && projectMode && actor.role==="project" && canBind && (config as Partial<HubSpotConfig>).sharedBindingEnabled===true &&
        (config as Partial<HubSpotConfig>).projectIntakeMode==="ledger" ? {sharedBinding:true as const} : {})};
  };
  return 'transaction' in db ? db.transaction(read) : read(db);
}
