// Many-to-one Spec §10 (requirements R1, R5, R6): what the "HubSpot Projects" page and the project selector read, and
// taking one HubSpot Project into the ledger by its ID. Everything is filtered on the server by what the account may see:
// the AIGC projects of other PMs are counted, never listed. Lists use the stored snapshot; only taking a Project in reads
// HubSpot. Raw snapshots never leave the server.
import { randomUUID } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import type { HubSpotLedgerProject, HubSpotProjectCandidate, HubSpotProjectDetail, HubSpotSyncState } from "../lib/hubspot-contract.ts";
import { hubspotProjectBusinessLines, hubspotProjectIdPattern, hubspotProjectStageName, hubspotTicketOverflowFlag } from "../lib/hubspot-contract.ts";
import { hubspotSql as sql } from "./hubspot-sql.ts";
import { hubspotProjectSql as psql } from "./hubspot-project-sql.ts";
import { hsNow, hsRows, hsWrite, one, validHubSpotId, type HubSpotConfig } from "./hubspot-integration.ts";
import { projectReviewChanges, verifiedProjectIntake } from "./hubspot-project.ts";
import { audit, forbidden, hidden, invalidField, localId, recheck, type Actor } from "./hubspot-api-access.ts";
import { baselineDigest, bindingEnabled, disabled, HubSpotBindRefused, linkable, readLinkableProject, settled, sharedTicketGroups, ticketsOfAigc, unavailable, unsettledCreate, type BindingDeps } from "./hubspot-api-bindings.ts";
import { companySetting, visibleProjectLink } from "./hubspot-platform.ts";
import { PublicError } from "../lib/security-controls.ts";

export type ProjectListView="linked"|"unlinked"|"dismissed";
const pageSize=50,candidateLimit=50,candidateBatch=300,candidateScan=3000;
const text=(value:unknown)=>typeof value==="string" && value.trim()!=="" ? value : null;
const flagsOf=(row:Readonly<Record<string,unknown>>)=>JSON.parse(String(row.intake_flags_json || "[]")) as string[];
/** After a change of company that nobody reviewed, the new company's details stay on the server (as in the workspace summary). */
const remoteHidden=(row:Readonly<Record<string,unknown>>)=>flagsOf(row).includes("ownership_changed");
const snapshotOf=(row:Readonly<Record<string,unknown>>)=>(remoteHidden(row) ? {} : JSON.parse(String(row.raw_snapshot_json || "{}"))) as
  {primaryCompanyId?:unknown;primaryCompanyName?:unknown;ticketIds?:unknown;properties?:Record<string,unknown>};
/** The Ticket IDs a Project that is not shared lists, where they may be told; null where there is no list to go by. */
const ticketsListed=(row:Readonly<Record<string,unknown>>):string[]|null=>{
  const listed=row.binding_model!=="shared" && !remoteHidden(row) ? snapshotOf(row).ticketIds : null;
  return Array.isArray(listed) ? listed.map(String) : null;
};
const searchTerm=(value:unknown)=>{
  if(value===undefined || value===null) return "";
  if(typeof value!=="string" || value.length>100) throw invalidField();
  return value.trim();
};
/** The open connection (the singleton row, locked like every HubSpot request does), or null while HubSpot is off or the
 * stored connection is not the configured one (the same identity the writes hold it to: portal and Ticket pipeline). */
async function openConnection(c:PoolConnection,config:HubSpotConfig) {
  const [conn]=await hsRows(c,sql.C01);
  return !conn || conn.mode==="off" || conn.portal_id!==config.portalId || conn.pipeline_id!==config.pipelineId ? null : conn;
}
// The watermark of the last finished Project poll, not the time a user last edited a Project.
function syncedThrough(conn:RowDataPacket) {
  const {watermark}=JSON.parse(String(conn.project_cursor_json || "{}"));
  return Number.isSafeInteger(watermark) && watermark>0 ? watermark as number : null;
}
function ledgerProject(row:RowDataPacket,config:HubSpotConfig):HubSpotLedgerProject {
  const raw=snapshotOf(row),props=raw.properties ?? {},owner=text(props.hubspot_owner_id);
  const stats=remoteHidden(row) ? null : typeof row.ticket_stats==="string" ? JSON.parse(row.ticket_stats) : row.ticket_stats;
  return {...(config.projectIntakeMode==="ledger" && config.sharedTicketEnabled===false ? {sharedTicketsPaused:true as const} : {}),
    ...(stats ? {closedTicketCount:Number(stats.closed),knownTicketCount:Number(stats.known),
    nonAigcCount:Number(stats.nonAigc)} : {}),
    id:String(row.id),externalProjectId:String(row.external_project_id),name:text(props.hs_name),stage:hubspotProjectStageName(props.hs_pipeline_stage),
    serviceType:text(props.aigc_service_type),dueDate:text(props.hs_target_due_date),ownerEmail:owner && Object.hasOwn(config.ownerEmails,owner) ? config.ownerEmails[owner] : null,
    companyId:text(raw.primaryCompanyId),companyName:text(raw.primaryCompanyName),clientId:row.client_id==null ? null : String(row.client_id),clientName:text(row.client_name),
    binding:row.binding_model==="shared" ? "shared" : row.project_id || row.request_id ? "exclusive" : "unlinked",aigcCreated:row.origin!=="hubspot",
    bindingCount:row.project_id?1:Number(row.binding_count ?? 0),ownBindingCount:row.project_id?1:Number(row.own_count ?? 0),ticketCount:Array.isArray(raw.ticketIds) ? raw.ticketIds.length : 0,
    syncState:String(row.sync_state) as HubSpotSyncState,flags:flagsOf(row),revision:Number(row.revision),remoteModifiedMs:row.remote_modified_ms==null ? null : Number(row.remote_modified_ms)};
}
/** Why a ledger row cannot take a project now, as a code the page can word (null: it can). */
function bindBlocked(row:RowDataPacket,config:HubSpotConfig) {
  if(!bindingEnabled(config)) return "HUBSPOT_BINDING_DISABLED";
  try {linkable(row,Number(row.revision));return null}
  catch(error) {
    if(error instanceof HubSpotBindRefused && error.reasons.length) return error.reasons[0];
    if(error instanceof PublicError) return error.code;
    throw error;
  }
}
/** As last synced, a Project a project could be linked to (what liveReasons will ask of HubSpot when the link is made, as
 * far as the stored snapshot can say): in the Project pipeline, in Planning, Execution or Review (R1.2), of a business
 * line the sync takes in, and not one AIGC made. */
const offered=(row:RowDataPacket,config:HubSpotConfig)=>{
  const props=snapshotOf(row).properties ?? {},stage=hubspotProjectStageName(props.hs_pipeline_stage);
  return props.hs_pipeline===(config.projectPipelineId ?? "") && (stage==="Planning" || stage==="Execution" || stage==="Review") &&
    hubspotProjectBusinessLines.has(String(props.business_line ?? "")) && !props.aigc_project_id;
};

/** HubSpot Projects a project of one customer could be linked to (design §11.3): the customer's shared Projects, and
 * unlinked ones whose company the settings give to this customer or to nobody in particular (then the PM confirms). */
export async function projectCandidates(actor:Actor,query:{clientId?:unknown;q?:unknown;id?:unknown},deps:BindingDeps):Promise<{candidates:HubSpotProjectCandidate[];truncated:boolean}> {
  if(actor.role!=="project") throw forbidden();
  const clientId=localId(query.clientId),{config}=deps;
  // `id` (Codex review 3, N10): the Project of that ID and no other, however short the number. The search box takes a
  // short number for a word of a name; the page asks by `id` once the PM has asked for the Project of that ID.
  const exact=query.id!==undefined;
  if(exact && (query.q!==undefined || !validHubSpotId(query.id) || query.id.length>38)) throw invalidField();
  const q=exact ? String(query.id) : searchTerm(query.q);
  if(config.intakeUnit!=="project" || (exact && !bindingEnabled(config))) return {candidates:[],truncated:false};
  return deps.db.transaction(async c=>{
    await recheck(c,actor);
    const conn=await openConnection(c,config);
    if(!conn) return {candidates:[],truncated:false};
    if(!(await hsRows(c,psql.P99,clientId)).length) throw hidden();
    const stored=new Map((await hsRows(c,psql.P51)).map(row=>[String(row.company_id),{kind:String(row.kind),clientId:row.client_id==null ? null : String(row.client_id)}]));
    // `open` can be chosen now; `held` are the customer's too but wait for a review or a complete read, and are shown as
    // not selectable after the others. A Project that is closed or of another business line is not offered at all.
    const open:HubSpotProjectCandidate[]=[],held:HubSpotProjectCandidate[]=[],listed=new Map<string,string[]>();
    // Design §11.3: a typed Project ID is that Project and no other (hubspotProjectIdPattern, as on the page). While
    // linking is switched off a number is searched as before round 7A.
    const linking=bindingEnabled(config),byId=linking && (exact || hubspotProjectIdPattern.test(q));
    // A create that was sent and whose Ticket is not known yet (P102), of any project: a Ticket that looks like nobody's
    // may be that one. Until it is settled none is named, there is nothing to confirm, and a Project with such a Ticket
    // cannot be chosen (the link itself is refused for the same reason: HUBSPOT_BIND_TICKETS_UNSETTLED).
    const unsettled=linking && await unsettledCreate(c,conn.id);
    const theirs=new Set<string>();
    // Whose company an unlinked Project has, and whether a Project can take a project, is decided here, so the rows are
    // read in batches until enough can be chosen: neither the Projects of other customers nor closed ones crowd them out.
    let exhausted=false;
    for(let offset=0;offset<candidateScan && open.length<=candidateLimit && !exhausted;offset+=candidateBatch) {
      const rows=byId ? await hsRows(c,psql.P110,conn.id,clientId,conn.id,q) : await hsRows(c,psql.P98,conn.id,clientId,q,q,q.toLowerCase(),String(offset));
      exhausted=byId || rows.length<candidateBatch;
      // Codex review 3 (M03): while a Ticket is unsettled, which Projects wait for it is decided here, with the rest of
      // what decides who can be chosen, so the ones that wait do not take the places of the ones that can be.
      if(unsettled) for(const ticketId of await ticketsOfAigc(c,conn.id,[...new Set(rows.flatMap(row=>ticketsListed(row) ?? []))])) theirs.add(ticketId);
      for(const row of rows) {
        const wait=flagsOf(row).includes(hubspotTicketOverflowFlag) || (row.binding_model==="shared" && row.sync_state!=="synced");
        // A shared Project whose change of company waits for a review shows none of its details (remoteHidden), so there is
        // nothing to judge it by: it is the customer's, and it is listed as waiting.
        if(!(row.binding_model==="shared" && remoteHidden(row)) && !offered(row,config)) continue;
        let needsCompanyConfirmation=false;
        if(row.binding_model!=="shared") {
          const company=text(snapshotOf(row).primaryCompanyId);
          if(!company) continue;
          const setting=companySetting(company,config,stored);
          // A company that belongs to another customer is never offered for this one.
          if(setting.clientId ? setting.clientId!==clientId : setting.kind==="customer" || setting.kind==="deseret") continue;
          needsCompanyConfirmation=!setting.clientId;
        }
        const tickets=ticketsListed(row);
        if(tickets) listed.set(String(row.id),tickets);
        const waitsForTicket=unsettled && Boolean(tickets?.some(ticketId=>!theirs.has(ticketId)));
        (wait || waitsForTicket ? held : open).push({...ledgerProject(row,config),needsCompanyConfirmation,blocked:wait ? "on_hold" : waitsForTicket ? "tickets_unsettled" : null});
      }
    }
    const candidates=[...open,...held].slice(0,candidateLimit),truncated=open.length+held.length>candidateLimit || !exhausted;
    // While linking is switched off the answer is the one of before round 7A.
    if(!linking) return {candidates,truncated};
    // Design §11.4: before a first link the PM is shown the Tickets the Project already has, as that link would record
    // them: a Ticket of an AIGC project or request, or one still being created, is another project's and is only counted.
    if(!unsettled) for(const ticketId of await ticketsOfAigc(c,conn.id,[...new Set(candidates.flatMap(candidate=>listed.get(candidate.id) ?? []))])) theirs.add(ticketId);
    return {candidates:candidates.map(candidate=>{
      const tickets=listed.get(candidate.id);
      if(!tickets) return candidate;
      const free=tickets.filter(ticketId=>!theirs.has(ticketId));
      if(free.length && unsettled) return {...candidate,ticketIds:[],ticketsElsewhere:0};
      return {...candidate,ticketIds:free.slice(0,50),ticketsElsewhere:tickets.length-free.length,baselineDigest:baselineDigest(free)};
    }),truncated};
  });
}

/** Takes one HubSpot Project into the ledger by its ID (design §11.3, §11.6), unlinked, so that a project can then be
 * linked to it. The Project must be one that could be linked. The go-live cut-off does not apply: it bounds what the sync
 * discovers by itself, and here a PM names the Project. The UAT list of Project IDs and the business lines do apply. A
 * Project already in the ledger is returned as it is, if this account may open it; otherwise it is not found, as on its
 * detail page. Never writes HubSpot. */
export async function ingestProjectById(actor:Actor,input:Record<string,unknown>,deps:BindingDeps):Promise<{linkId:string;created:boolean;project:HubSpotLedgerProject}> {
  if(actor.role!=="project") throw forbidden();
  const external=input.externalProjectId,{config}=deps;
  if(Object.keys(input).some(key=>key!=="externalProjectId") || !validHubSpotId(external) || external.length>38) throw invalidField();
  if(config.intakeUnit!=="project" || !deps.readProject) throw unavailable();
  if(!bindingEnabled(config)) throw disabled();
  if(config.intakeProjectAllowlist?.length && !config.intakeProjectAllowlist.includes(external))
    throw new PublicError("This HubSpot Project is outside the Projects this environment takes in.",409,"HUBSPOT_OUT_OF_SCOPE");
  const known=async(c:PoolConnection)=>{
    await recheck(c,actor);
    const conn=await openConnection(c,config);
    if(!conn) throw unavailable();
    const [row]=await hsRows(c,psql.P01,conn.id,external);
    if(row && !(await visibleProjectLink(c,actor,row,true))) throw hidden();
    return {conn,found:row ? {linkId:String(row.id),created:false,project:ledgerProject(row,config)} : null};
  };
  const before=await deps.db.transaction(known);
  if(before.found) return before.found;
  const {live,mtime,snapshot,hash}=await readLinkableProject(deps,external);
  return settled(deps.db.transaction(async c=>{
    const {conn,found}=await known(c);
    // The sync recorded it in the meantime: that row is the one.
    if(found) return found;
    const now=await hsNow(c),linkId=randomUUID();
    const f=await verifiedProjectIntake(c,live,config,now);
    one(await hsWrite(c,psql.P02,linkId,conn.id,external,null,null,"staging",snapshot,JSON.stringify([...new Set(f.flags)]),hash,mtime,null,null));
    await audit(c,actor,"hubspot.project.ingest",linkId,{externalProjectId:external});
    const [row]=await hsRows(c,psql.P72,linkId);
    return {linkId,created:true,project:ledgerProject(row,config)};
  }));
}

function listQuery(query:{view?:unknown;q?:unknown;page?:unknown;deseret?:unknown}) {
  const view=query.view ?? "linked",page=query.page ?? 1,deseret=query.deseret ?? "0";
  if(view!=="linked" && view!=="unlinked" && view!=="dismissed") throw invalidField();
  const pageNumber=typeof page==="number" ? page : typeof page==="string" && /^[1-9]\d{0,3}$/.test(page) ? Number(page) : NaN;
  if(!Number.isSafeInteger(pageNumber) || pageNumber<1 || pageNumber>9999) throw invalidField();
  if(deseret!=="0" && deseret!=="1" && typeof deseret!=="boolean") throw invalidField();
  return {view:view as ProjectListView,page:pageNumber,q:searchTerm(query.q),deseret:deseret===true || deseret==="1" ? "1" : "0"};
}
/** One page of the "HubSpot Projects" list (design §11.6): three views with their counts, a search over name, customer
 * and Project ID, 50 rows a page, read from the stored snapshot. */
export async function hubspotProjectList(actor:Actor,query:{view?:unknown;q?:unknown;page?:unknown;deseret?:unknown},deps:BindingDeps) {
  if(actor.role!=="project") throw forbidden();
  const {view,page,q,deseret}=listQuery(query),{config}=deps,enabled=bindingEnabled(config);
  const empty={syncedThroughMs:null,view,page,pageSize,hasMore:false,counts:{linked:0,unlinked:0,dismissed:0} as Record<ProjectListView,number>,rows:[] as HubSpotLedgerProject[],bindingEnabled:enabled};
  if(config.intakeUnit!=="project") return empty;
  return deps.db.transaction(async c=>{
    await recheck(c,actor);
    const conn=await openConnection(c,config);
    if(!conn) return empty;
    const lower=q.toLowerCase(),offset=String((page-1)*pageSize);
    const rows=view==="linked" ? await hsRows(c,psql.P91,actor.email,conn.id,deseret,actor.email,q,q,lower,lower,offset)
      : await hsRows(c,view==="unlinked" ? psql.P92 : psql.P93,conn.id,q,q,lower,offset);
    const [counts]=await hsRows(c,psql.P94,conn.id,deseret,actor.email,conn.id,conn.id);
    return {...empty,syncedThroughMs:syncedThrough(conn),hasMore:rows.length>pageSize,rows:rows.slice(0,pageSize).map(row=>ledgerProject(row,config)),
      counts:{linked:Number(counts?.linked ?? 0),unlinked:Number(counts?.unlinked ?? 0),dismissed:Number(counts?.dismissed ?? 0)}};
  });
}

/** One HubSpot Project as its detail page shows it (design §11.7). */
export async function hubspotProjectDetail(actor:Actor,linkId:string,deps:BindingDeps):Promise<HubSpotProjectDetail> {
  if(actor.role!=="project") throw forbidden();
  const id=localId(linkId),{config}=deps;
  if(config.intakeUnit!=="project") throw hidden();
  return deps.db.transaction(async c=>{
    await recheck(c,actor);
    const conn=await openConnection(c,config);
    const [row]=conn ? await hsRows(c,psql.P72,id) : [];
    if(!row || row.connection_id!==conn!.id || !row.external_project_id || !(await visibleProjectLink(c,actor,row,true))) throw hidden();
    const shared=row.binding_model==="shared",all=shared ? await hsRows(c,psql.P95,id) : [];
    const mine=all.filter(binding=>binding.project_owner_email===actor.email && !Number(binding.locked));
    const [client]=row.client_id ? await hsRows(c,psql.P99,row.client_id) : [];
    const project=ledgerProject(Object.assign(row,{client_name:client?.name ?? null,binding_count:all.length,own_count:mine.length}),config);
    // The Tickets HubSpot lists for the Project. A one-to-one link shows their number only (its page is the project's).
    const hide=remoteHidden(row),listed=snapshotOf(row).ticketIds;
    const groups=shared && !hide ? await sharedTicketGroups(c,row)
      : {ticketIds:Array.isArray(listed) ? listed.map(String) : [],links:[] as RowDataPacket[],linked:[] as string[],elsewhere:[] as string[],baseline:[] as string[],
        released:[] as string[],added:[] as string[],unsettled:false};
    const own=new Set(mine.map(binding=>String(binding.project_id)));
    const blocked=bindBlocked(row,config);
    // What taking a project off would be refused for (unbindProject): its Tickets, a create that was sent and is not
    // settled, or, for the last linked project, a write to the Project itself that was sent and is not settled.
    const projectWrite=all.length===1 && row.op_dispatched_ms!=null && row.op_state!=="applied";
    const unbindBlocked=(binding:RowDataPacket)=>Number(binding.ticket_count)>0 ? "HAS_TICKETS" as const : Number(binding.open_writes)>0 || projectWrite ? "OPEN_WRITES" as const : null;
    let matchedClientId=project.clientId;
    if(project.binding==="unlinked" && project.companyId) {
      const stored=new Map((await hsRows(c,psql.P51)).map(r=>[String(r.company_id),{kind:String(r.kind),clientId:r.client_id==null ? null : String(r.client_id)}]));
      matchedClientId=companySetting(project.companyId,config,stored).clientId;
    }
    return {project:{...project,matchedClientId},portalId:config.portalId,syncedThroughMs:syncedThrough(conn!),bindingModel:shared ? "shared" : "exclusive",bindingCount:all.length,hiddenBindingCount:all.length-mine.length,
      // The staged queue in the workspace summary is capped. Its absence cannot block a review here.
      ...(project.syncState==="pending_review" && !hide && (!shared || mine.length)
        ? {reviewChanges:projectReviewChanges(row.conflict_snapshot_json)} : {}),
      visibleBindings:mine.map(binding=>({projectId:String(binding.project_id),name:String(binding.name),status:String(binding.status),autoTicket:Boolean(Number(binding.auto_ticket)),
        revision:Number(binding.revision),boundAt:String(binding.bound_at),languageCount:Number(binding.language_count),deliveredCount:Number(binding.delivered_count),
        ticketCount:Number(binding.ticket_count),remoteTicketsRemain:Number(binding.ticket_count)>0,terminatedOpenTickets:Number(binding.terminated_open_tickets),
        ticketCandidates:Number(binding.candidate_count),unbindBlocked:unbindBlocked(binding)})),
      ticketSummary:{total:groups.ticketIds.length,linked:groups.linked.length,elsewhere:groups.elsewhere.length,baseline:groups.baseline.length,added:groups.added.length,
        // While a create is unsettled a new Ticket may be another PM's: it is counted, and named once that is known.
        released:groups.released.length,unsettled:groups.unsettled,baselineTicketIds:groups.baseline,addedTicketIds:groups.unsettled ? [] : groups.added},
      tickets:groups.links.filter(link=>own.has(String(link.project_id))).map(link=>({ticketId:String(link.external_object_id),projectId:String(link.project_id),
        languageProjectId:link.language_project_id==null ? null : String(link.language_project_id),syncState:String(link.sync_state) as HubSpotSyncState})),
      actions:blocked ? [] : ["bind"],bindBlocked:blocked};
  });
}
