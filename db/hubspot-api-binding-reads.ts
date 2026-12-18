// Many-to-one Spec §10 (requirements R1, R5, R6): what the "HubSpot Projects" page and the project selector read, and
// taking one HubSpot Project into the ledger by its ID. Everything is filtered on the server by what the account may see:
// other PMs' shared projects have read-only summaries. Lists use the stored snapshot; only taking a Project in reads
// HubSpot. Raw snapshots never leave the server.
import { randomUUID } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import type { HubSpotLedgerProject, HubSpotOtherBindingSummary, HubSpotOwnBindingSummary, HubSpotProjectBindingSummaries, HubSpotProjectCandidate, HubSpotProjectDetail,
  HubSpotProjectListView, HubSpotProjectStageFilter, HubSpotSyncState, HubSpotTicketMeta } from "../lib/hubspot-contract.ts";
import { hubspotProjectBusinessLines, hubspotProjectIdPattern, hubspotProjectStageName, hubspotStageName, hubspotTicketOverflowFlag } from "../lib/hubspot-contract.ts";
import { hubspotSql as sql } from "./hubspot-sql.ts";
import { hubspotProjectSql as psql } from "./hubspot-project-sql.ts";
import { companyForLink, hsNow, hsRows, hsWrite, one, validHubSpotId, type HubSpotConfig } from "./hubspot-integration.ts";
import { projectReviewChanges, verifiedProjectIntake } from "./hubspot-project.ts";
import { audit, forbidden, hidden, invalidField, localId, recheck, type Actor } from "./hubspot-api-access.ts";
import { baselineDigest, bindingEnabled, disabled, HubSpotBindRefused, linkable, readLinkableProject, settled, sharedTicketGroups, ticketsOfAigc, unavailable, unsettledCreate, type BindingDeps } from "./hubspot-api-bindings.ts";
import { companySetting, visibleProjectLink } from "./hubspot-platform.ts";
import { manualCloseEnabled,manualCloseTarget } from "./hubspot-manual-close.ts";
import { PublicError } from "../lib/security-controls.ts";

export type ProjectListView=HubSpotProjectListView;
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
    const shaped=candidates.map(candidate=>{
      const tickets=listed.get(candidate.id);
      if(!tickets) return candidate;
      const free=tickets.filter(ticketId=>!theirs.has(ticketId));
      if(free.length && unsettled) return {...candidate,ticketIds:[],ticketsElsewhere:0};
      return {...candidate,ticketIds:free.slice(0,50),ticketsElsewhere:tickets.length-free.length,baselineDigest:baselineDigest(free)};
    });
    // 2026-12-18 (Gemini review): the first-link confirmation names each Ticket by its title and language, not its number only.
    const asking=shaped.filter(candidate=>candidate.binding==="unlinked" && candidate.ticketIds?.length);
    const facts=await preLinkMeta(c,String(conn.id),asking.map(candidate=>({externalProjectId:candidate.externalProjectId,ticketIds:candidate.ticketIds!,
      company:candidate.companyId ?? null,mappedClientId:candidate.needsCompanyConfirmation ? null : clientId})));
    const factsOf=new Map(asking.map((candidate,index)=>[candidate.id,facts[index]]));
    return {candidates:shaped.map(candidate=>factsOf.has(candidate.id) ? {...candidate,ticketFacts:factsOf.get(candidate.id)} : candidate),truncated};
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

function listQuery(query:{view?:unknown;stage?:unknown;ready?:unknown;q?:unknown;page?:unknown;deseret?:unknown}) {
  // Round 10 (design §11.12.1): "all" is the default view; a stage filter; `ready` only with the unlinked view.
  const view=query.view ?? "all",stage=query.stage ?? "all",ready=query.ready ?? "0",page=query.page ?? 1,deseret=query.deseret ?? "0";
  if(view!=="all" && view!=="linked" && view!=="unlinked" && view!=="dismissed") throw invalidField();
  if(stage!=="all" && stage!=="active" && stage!=="completed") throw invalidField();
  if((ready!=="0" && ready!=="1") || (ready==="1" && view!=="unlinked")) throw invalidField();
  const pageNumber=typeof page==="number" ? page : typeof page==="string" && /^[1-9]\d{0,3}$/.test(page) ? Number(page) : NaN;
  if(!Number.isSafeInteger(pageNumber) || pageNumber<1 || pageNumber>9999) throw invalidField();
  if(deseret!=="0" && deseret!=="1" && typeof deseret!=="boolean") throw invalidField();
  return {view:view as ProjectListView,stage:stage as HubSpotProjectStageFilter,ready:ready as "0"|"1",page:pageNumber,q:searchTerm(query.q),deseret:deseret===true || deseret==="1" ? "1" : "0"};
}
type StageCounts={all:number;active:number;completed:number};
/** The counts of the list (design §11.12.2): of each view, and of each stage within the view asked for. `linked`,
 * `unlinked` and `dismissed` stay for a page of before round 10. Neither the search nor the stage filter changes them. */
function listCounts(row:RowDataPacket|undefined,view:ProjectListView,enabled:boolean) {
  const n=(key:string)=>Number(row?.[key] ?? 0);
  const of=(prefix:string):StageCounts=>({all:n(prefix),active:n(prefix+"_active"),completed:n(prefix+"_completed")});
  const linked=of("linked"),unlinked=of("unlinked"),dismissed=of("dismissed");
  const all={all:linked.all+unlinked.all,active:linked.active+unlinked.active,completed:linked.completed+unlinked.completed};
  return {linked:linked.all,unlinked:unlinked.all,dismissed:dismissed.all,views:{all:all.all,linked:linked.all,unlinked:unlinked.all,dismissed:dismissed.all},
    stages:{all,linked,unlinked,dismissed}[view],ready:enabled ? n("ready") : 0};
}
/** One page of the "HubSpot Projects" list (design §11.6, §11.12): four views with their counts, a stage filter, a search
 * over name, customer and Project ID, 50 rows a page, read from the stored snapshot. */
export async function hubspotProjectList(actor:Actor,query:{view?:unknown;stage?:unknown;ready?:unknown;q?:unknown;page?:unknown;deseret?:unknown},deps:BindingDeps) {
  if(actor.role!=="project") throw forbidden();
  const {view,stage,ready,page,q,deseret}=listQuery(query),{config}=deps,enabled=bindingEnabled(config);
  const empty={syncedThroughMs:null,view,stage,ready:ready==="1",page,pageSize,hasMore:false,counts:listCounts(undefined,view,enabled),rows:[] as HubSpotLedgerProject[],bindingEnabled:enabled};
  if(config.intakeUnit!=="project") return empty;
  return deps.db.transaction(async c=>{
    await recheck(c,actor);
    const conn=await openConnection(c,config);
    if(!conn) return empty;
    const lower=q.toLowerCase(),offset=String((page-1)*pageSize),pipeline=config.projectPipelineId ?? "";
    let rows:RowDataPacket[],hasMore:boolean;
    if(ready==="1" && !enabled) { rows=[];hasMore=false; }
    else if(view==="all") {
      // Design §11.12.1: the page is chosen by ID over both parts first; only its rows are then read and counted for.
      const chosen=await hsRows(c,psql.P116,conn.id,deseret,actor.email,q,q,lower,lower,stage,stage,conn.id,q,q,lower,stage,stage,offset);
      const shown=chosen.slice(0,pageSize),ids=(seg:string)=>JSON.stringify(shown.filter(row=>row.seg===seg).map(row=>String(row.id)));
      const read=new Map<string,RowDataPacket>();
      if(shown.some(row=>row.seg==="linked")) for(const row of await hsRows(c,psql.P117,actor.email,conn.id,deseret,actor.email,ids("linked"))) read.set(String(row.id),row);
      if(shown.some(row=>row.seg==="unlinked")) for(const row of await hsRows(c,psql.P118,conn.id,ids("unlinked"))) read.set(String(row.id),row);
      // The order is the page's (P116): a join does not keep it.
      rows=shown.map(row=>read.get(String(row.id))).filter((row):row is RowDataPacket=>Boolean(row));
      hasMore=chosen.length>pageSize;
    }
    else {
      rows=view==="linked" ? await hsRows(c,psql.P91,actor.email,conn.id,deseret,actor.email,q,q,lower,lower,stage,stage,offset)
        : view==="unlinked" ? await hsRows(c,psql.P92,conn.id,q,q,lower,stage,stage,ready,pipeline,offset)
        : await hsRows(c,psql.P93,conn.id,q,q,lower,stage,stage,offset);
      hasMore=rows.length>pageSize;
    }
    const [counts]=await hsRows(c,psql.P94,conn.id,deseret,actor.email,pipeline,conn.id,conn.id);
    return {...empty,syncedThroughMs:syncedThrough(conn),hasMore,rows:rows.slice(0,pageSize).map(row=>ledgerProject(row,config)),
      counts:listCounts(counts,view,enabled)};
  });
}

const summaryLimit=200;
const parsed=(value:unknown)=>value==null ? null : typeof value==="string" ? JSON.parse(value) as unknown : value;
const byName=(a:{name:string;projectId:string},b:{name:string;projectId:string})=>a.name<b.name ? -1 : a.name>b.name ? 1 : a.projectId<b.projectId ? -1 : a.projectId>b.projectId ? 1 : 0;
/** Design §11.12.3: the linked projects of P119/P120, built field by field (no row is passed on as it is). The account's
 * own come first and take their places first; a project under a deletion lock is only counted. */
function bindingSummaries(rows:RowDataPacket[],email:string) {
  const live=rows.filter(row=>!Number(row.locked));
  const own=(row:RowDataPacket):HubSpotOwnBindingSummary=>({projectId:String(row.project_id),name:String(row.name),status:String(row.status),
    videoCount:Number(row.video_count),languageCount:Number(row.language_count),deliveredCount:Number(row.delivered_count)});
  const mine=live.filter(row=>row.project_owner_email===email).map(own).sort(byName);
  // Q14: the PM's name only; with no account of that e-mail, none (never the e-mail instead).
  const others=live.filter(row=>row.project_owner_email!==email).map((row):HubSpotOtherBindingSummary=>({...own(row),ownerName:String(row.owner_name).includes("@") ? null : text(row.owner_name)})).sort(byName);
  const keptMine=mine.slice(0,summaryLimit),keptOthers=others.slice(0,summaryLimit-keptMine.length);
  return {mine:keptMine,others:keptOthers,otherTotal:others.length,lockedCount:rows.length-live.length,total:live.length,truncated:live.length>keptMine.length+keptOthers.length,
    videos:Object.fromEntries(mine.map(binding=>[binding.projectId,binding.videoCount]))};
}
/** The linked AIGC projects of one HubSpot Project, as the list's expanded row shows them (design §11.12.3). Read only;
 * who may ask is who may open the Project's detail. Of a shared Project every PM who may link sees the projects of other
 * PMs too (Q16, decided 2026-12-17: "PM 能看到所有的项目"), without anything about their Tickets. */
export async function projectBindingSummaries(actor:Actor,linkId:string,deps:BindingDeps):Promise<HubSpotProjectBindingSummaries> {
  if(actor.role!=="project") throw forbidden();
  const id=localId(linkId),{config}=deps;
  if(config.intakeUnit!=="project") throw hidden();
  return deps.db.transaction(async c=>{
    await recheck(c,actor);
    const conn=await openConnection(c,config);
    const [row]=conn ? await hsRows(c,psql.P72,id) : [];
    if(!row || row.connection_id!==conn!.id || !row.external_project_id || !(await visibleProjectLink(c,actor,row,true))) throw hidden();
    // A one-to-one link is seen by the PM of its project only, and shows that project; a request or nothing shows none.
    const rows=row.binding_model==="shared" ? await hsRows(c,psql.P119,id,id,id)
      : row.project_id ? (await hsRows(c,psql.P120,row.project_id,row.project_id,row.project_id)).filter(project=>project.project_owner_email===actor.email) : [];
    const {mine,others,lockedCount,total,truncated}=bindingSummaries(rows,actor.email);
    return {linkId:id,mine,others,lockedCount,total,truncated};
  });
}
/** Design §11.12.5: the title and stage of the baseline and added Tickets the detail names, from their local snapshots.
 * Keyed by the ID the detail names, and only after the same checks a Ticket read is held to: this connection, no AIGC
 * project or request and no create of one, the Project's active customer, no deletion lock, no change of company
 * waiting for a review, and HubSpot associating it with this Project. Anything else is hidden, not left out: the page
 * then says it is not shown, rather than that there is no snapshot. */
async function ticketMetaOf(c:PoolConnection,row:RowDataPacket,config:HubSpotConfig,client:RowDataPacket|undefined,baselineIds:string[],addedIds:string[]) {
  const wanted=[...baselineIds,...addedIds],meta:Record<string,HubSpotTicketMeta>={};
  if(!wanted.length) return meta;
  const asked=new Set(wanted),connectionId=String(row.connection_id);
  const before=new Set(JSON.parse(String(row.baseline_ticket_ids || "[]")) as string[]),aside=new Set(JSON.parse(String(row.released_ticket_ids || "[]")) as string[]);
  for(const ticket of await hsRows(c,psql.P121,JSON.stringify(wanted),connectionId)) {
    const ticketId=String(ticket.ticket_id);
    if(!asked.has(ticketId)) continue;
    const flags=parsed(ticket.intake_flags_json),projects=parsed(ticket.project_ids),aliases=parsed(ticket.alias_ids);
    const ids=[String(ticket.external_object_id ?? ""),...(Array.isArray(aliases) ? aliases.map(String) : [])];
    // A merge into a baseline or released ID is ambiguous in either direction.
    const merged=ids.some(other=>other!==ticketId && (before.has(other) || aside.has(other)));
    const shown=ticket.connection_id===connectionId && ticket.project_id==null && ticket.request_id==null && Number(ticket.creating)===0 &&
      ticket.sync_state==="staging" && client?.id && ticket.client_id===client.id && ticket.client_id===row.client_id &&
      companyForLink(config,row,text(ticket.primary_company_id),ticket.client_id) &&
      Array.isArray(flags) && Array.isArray(aliases) && aliases.includes(ticketId) && !!ticket.external_object_id &&
      !flags.includes("ownership_changed") && !flags.includes("merged_collision") &&
      Array.isArray(projects) && projects.map(String).includes(String(row.external_project_id)) && !merged;
    const language=text(ticket.language),dueDate=text(ticket.due_date)?.slice(0,10);
    meta[ticketId]=shown ? {subject:text(ticket.subject),stage:hubspotStageName(ticket.stage_id),...(language?{language}:{}),...(dueDate?{dueDate}:{})} : {hidden:true};
  }
  return meta;
}

/** 2026-12-18 (Louie, Codex + Gemini review): the title, language, due date and stage of the Tickets a Project not linked
 * yet lists, where they belong to nobody. Held to the checks of ticketMetaOf with the customer check replaced, as the
 * Project has no customer yet: the Ticket answers to the Project's primary company, and its customer, if it has one, is
 * the customer that company maps to. Anything else is hidden. One read for all the Projects asked about. */
type PreLinkAsk={externalProjectId:string;ticketIds:string[];company:string|null;mappedClientId:string|null};
async function preLinkMeta(c:PoolConnection,connectionId:string,asks:PreLinkAsk[]) {
  const ids=[...new Set(asks.flatMap(ask=>ask.ticketIds))],found=new Map<string,RowDataPacket>();
  if(ids.length) for(const ticket of await hsRows(c,psql.P121,JSON.stringify(ids),connectionId)) found.set(String(ticket.ticket_id),ticket);
  return asks.map(({externalProjectId,ticketIds,company,mappedClientId})=>{
    const meta:Record<string,HubSpotTicketMeta>={};
    for(const ticketId of ticketIds) {
      const ticket=found.get(ticketId);
      const flags=parsed(ticket?.intake_flags_json),projects=parsed(ticket?.project_ids),aliases=parsed(ticket?.alias_ids);
      const shown=!!ticket && ticket.connection_id===connectionId && ticket.project_id==null && ticket.request_id==null && Number(ticket.creating)===0 &&
        ticket.sync_state==="staging" && !!company && text(ticket.primary_company_id)===company &&
        (ticket.client_id==null || (mappedClientId!==null && String(ticket.client_id)===mappedClientId)) &&
        Array.isArray(flags) && Array.isArray(aliases) && aliases.includes(ticketId) && !!ticket.external_object_id &&
        !flags.includes("ownership_changed") && !flags.includes("merged_collision") &&
        Array.isArray(projects) && projects.map(String).includes(externalProjectId);
      const language=shown ? text(ticket.language) : null,dueDate=shown ? text(ticket.due_date)?.slice(0,10) : null;
      meta[ticketId]=shown ? {subject:text(ticket.subject),stage:hubspotStageName(ticket.stage_id),...(language?{language}:{}),...(dueDate?{dueDate}:{})} : {hidden:true};
    }
    return meta;
  });
}

/** 2026-12-18 (Louie): what one of the account's own linked Tickets is, so the page says more than its number. Nothing after
 * a change of company (that content is the new customer's). */
function linkedTicketFacts(link:RowDataPacket) {
  if(link.subject===undefined) return {};
  const flags=parsed(link.intake_flags_json);
  if(!Array.isArray(flags) || flags.includes("ownership_changed")) return {};
  const subject=text(link.subject),stage=hubspotStageName(link.stage_id),language=text(link.language),dueDate=text(link.due_date)?.slice(0,10);
  return {...(subject?{subject}:{}),...(stage?{stage}:{}),...(language?{language}:{}),...(dueDate?{dueDate}:{})};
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
    const clientId=project.binding==="unlinked" && !client ? null : project.clientId;
    let matchedClientId=clientId;
    if(project.binding==="unlinked" && project.companyId) {
      const stored=new Map((await hsRows(c,psql.P51)).map(r=>[String(r.company_id),{kind:String(r.kind),clientId:r.client_id==null ? null : String(r.client_id)}]));
      const mapped=companySetting(project.companyId,config,stored).clientId;
      matchedClientId=mapped && (await hsRows(c,psql.P99,mapped)).length ? mapped : null;
    }
    // Round 10 (design §11.12.4–5): the projects of other PMs, read only, and the titles of the Tickets named here.
    const summaries=shared ? bindingSummaries(await hsRows(c,psql.P119,id,id,id),actor.email) : null;
    const addedIds=groups.unsettled ? [] : groups.added;
    let ticketMeta=shared && !hide ? await ticketMetaOf(c,row,config,client,groups.baseline,addedIds) : {};
    // 2026-12-18: before the first link, the Tickets that belong to nobody, as the first link would record them.
    let preLink:HubSpotProjectDetail["preLink"];
    if(project.binding==="unlinked" && !all.length && !hide) {
      const listedIds=groups.ticketIds,unsettled=listedIds.length>0 && await unsettledCreate(c,conn!.id);
      const theirs=unsettled ? new Set<string>() : await ticketsOfAigc(c,conn!.id,listedIds);
      const free=unsettled ? [] : listedIds.filter(ticketId=>!theirs.has(ticketId));
      preLink={ticketIds:free.slice(0,200),elsewhere:unsettled ? 0 : listedIds.length-free.length,unsettled,incomplete:flagsOf(row).includes(hubspotTicketOverflowFlag) || free.length>200};
      [ticketMeta]=await preLinkMeta(c,String(row.connection_id),[{externalProjectId:String(row.external_project_id),ticketIds:preLink.ticketIds,
        company:text(snapshotOf(row).primaryCompanyId),mappedClientId:matchedClientId}]);
    }
    // The endpoint requires bind authority. visibleProjectLink already checked ownership for exclusive links.
    let manualClose:HubSpotProjectDetail["manualClose"];
    if(manualCloseEnabled(config) && manualCloseTarget(row) && (!shared || mine.length)){
      if(row.complete_requested_by && row.op==="project_complete"){
        if(row.op_state==="blocked") manualClose={state:"blocked",reason:String(row.op_result_code)};
        else if(row.op_state==="uncertain") manualClose={state:"uncertain"};
        else if(row.op_state!=="applied") manualClose={state:"processing"};
      } else if(project.stage!=="Completed") manualClose={state:"ready"};
    }
    return {...(manualClose?{manualClose}:{}),...(preLink?{preLink}:{}),project:{...project,clientId,matchedClientId},portalId:config.portalId,syncedThroughMs:syncedThrough(conn!),bindingModel:shared ? "shared" : "exclusive",bindingCount:all.length,hiddenBindingCount:all.length-mine.length,
      // The staged queue in the workspace summary is capped. Its absence cannot block a review here.
      ...(project.syncState==="pending_review" && !hide && (!shared || mine.length)
        ? {reviewChanges:projectReviewChanges(row.conflict_snapshot_json)} : {}),
      visibleBindings:mine.map(binding=>({projectId:String(binding.project_id),name:String(binding.name),status:String(binding.status),autoTicket:Boolean(Number(binding.auto_ticket)),
        revision:Number(binding.revision),boundAt:String(binding.bound_at),languageCount:Number(binding.language_count),deliveredCount:Number(binding.delivered_count),
        ticketCount:Number(binding.ticket_count),remoteTicketsRemain:Number(binding.ticket_count)>0,terminatedOpenTickets:Number(binding.terminated_open_tickets),
        ticketCandidates:Number(binding.candidate_count),unbindBlocked:unbindBlocked(binding)})),
      ticketSummary:{total:groups.ticketIds.length,linked:groups.linked.length,elsewhere:groups.elsewhere.length,baseline:groups.baseline.length,added:groups.added.length,
        // While a create is unsettled a new Ticket may be another PM's: it is counted, and named once that is known.
        released:groups.released.length,unsettled:groups.unsettled,baselineTicketIds:groups.baseline,addedTicketIds:addedIds},
      otherBindings:summaries?.others ?? [],otherBindingTotal:summaries?.otherTotal ?? 0,videoCounts:summaries?.videos ?? {},ticketMeta,
      tickets:groups.links.filter(link=>own.has(String(link.project_id))).map(link=>({ticketId:String(link.external_object_id),projectId:String(link.project_id),
        languageProjectId:link.language_project_id==null ? null : String(link.language_project_id),syncState:String(link.sync_state) as HubSpotSyncState,
        ...linkedTicketFacts(link)})),
      actions:blocked ? [] : ["bind"],bindBlocked:blocked};
  });
}
