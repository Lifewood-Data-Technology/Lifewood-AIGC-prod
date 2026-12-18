// Many-to-one Spec, round 4 (design §6, requirements R1, R2, R7, R11): linking AIGC projects to a HubSpot Project, taking
// them off again, and the automatic-Ticket switch of a link. Nothing here writes HubSpot.
import test from "node:test";
import assert from "node:assert/strict";
import type {PoolConnection} from "mysql2/promise";
import {hubspotSql as sql} from "../db/hubspot-sql.ts";
import {HUBSPOT_WAKE_DELAY_MS,setHubSpotOutboundWaker,type HubSpotConfig} from "../db/hubspot-integration.ts";
import {hubspotProjectSql as psql,safeProject,type HubSpotProject} from "../db/hubspot-project.ts";
import {bindProjects as bindRaw,baselineDigest,setProjectAutoTicket,projectLinkState,unbindProject,HubSpotBindRefused,openLinkOperation,settleLinkOperation,linkOperationOf} from "../db/hubspot-api-bindings.ts";
import {linkOperationSql as osql,linkOperationTtlMs,projectsDigest} from "../db/hubspot-link-operations.ts";
import {hubspotProjectDetail,hubspotProjectList,ingestProjectById,projectBindingSummaries,projectCandidates} from "../db/hubspot-api-binding-reads.ts";
import {releaseExistingTickets} from "../db/hubspot-api-project.ts";
import {readHubSpotConfig} from "../runtime/hubspot-transport.ts";
import {hubspotProjectPipelineId,hubspotProjectStageIds,hubspotStageIds} from "../lib/hubspot-contract.ts";

type Row=Record<string,unknown>;
const config:HubSpotConfig={portalId:"700",pipelineId:"31",timeZone:"Asia/Shanghai",companyClients:{"22":"client","30":"other"},ownerEmails:{"91":"sales"},
  intakeUnit:"project",projectPipelineId:hubspotProjectPipelineId,projectIntakeMode:"ledger",sharedBindingEnabled:true,sharedCompanies:["40"]} as HubSpotConfig;
const modified="2026-12-01T00:00:00.000Z",now=Date.parse("2026-12-02T00:00:00.000Z"),time=new Date(now).toISOString();
function project(overrides:Record<string,string|null>={},rest:Partial<HubSpotProject>={}):HubSpotProject {
  return {id:"5001",portalId:"700",archived:false,primaryCompanyId:"22",ticketIds:["9001","9002"],...rest,properties:{
    hs_name:"Clinic package",hs_pipeline:hubspotProjectPipelineId,hs_pipeline_stage:hubspotProjectStageIds.Execution,
    hs_target_due_date:"2026-12-20T00:00:00Z",hs_description:"Six episodes",language:"Chinese - Mandarin",
    business_line:"AIGC",hs_lastmodifieddate:modified,...overrides}};
}
const unlinked=(extra:Row={}):Row=>({id:"L",connection_id:"conn",external_project_id:"5001",origin:"hubspot",binding_model:"exclusive",client_id:null,request_id:null,project_id:null,
  confirmed_company_id:null,client_source:null,sync_state:"staging",raw_snapshot_json:JSON.stringify(safeProject(project())),intake_flags_json:"[]",conflict_snapshot_json:null,
  inbound_sync_hash:null,remote_modified_ms:Date.parse(modified),released_ticket_ids:"[]",baseline_ticket_ids:"[]",complete_requested_by:null,complete_request_json:null,
  op:null,op_state:null,op_dispatched_ms:null,revision:3,...extra});
const shared=(extra:Row={}):Row=>unlinked({binding_model:"shared",client_id:"client",confirmed_company_id:"22",client_source:"mapping",sync_state:"synced",baseline_ticket_ids:'["9001"]',...extra});
const binding=(projectId:string,extra:Row={}):Row=>({project_id:projectId,project_link_id:"L",connection_id:"conn",client_id:"client",auto_ticket:1,bound_by:"pm@example.test",bound_at:time,revision:1,...extra});
const local=(id:string,extra:Row={}):Row=>({id,client_id:"client",name:"Episode "+id,status:"进行中",project_owner_email:"pm@example.test",sales_email:"sales",deleted_at:null,...extra});
const ticket=(id:string,projectId:string,extra:Row={}):Row=>({id,connection_id:"conn",client_id:"client",request_id:null,project_id:projectId,language_project_id:"lp-"+id,
  external_object_id:"90"+id,sync_state:"synced",head_sequence_no:null,revision:1,...extra});

interface State {links:Row[];bindings:Row[];projects:Row[];clients:Row[];deseret:string[];tickets:Row[];jobs:Row[];aliases:{link_id:string;external_object_id:string}[];
  companies:Row[];languages:Row[];requests:Row[];locks:string[];audits:{action:string;subject:unknown;details:Row}[];writes:string[];trace:string[];mode:string;
  /** Design §6.5: the rows of hubspot_link_operations, and the writes to them (kept apart from `writes`, which the tests of
   * what a link writes compare whole). */
  ops:Row[];opWrites:string[];
  /** The list statements are checked on real MySQL; here they answer with these rows and record what they were asked. */
  listRows:Row[];listAsked:[string,unknown[]][];counts:Row;
  /** Round 10: project_videos rows, and the names of accounts by e-mail. */
  videos:Row[];owners:Record<string,string>}
/** In-memory stand-in for the statements the link API uses. Unknown statements fail loudly; a ledger row is held to the shape
 * rule of ck_hs_project_model (migration 0020) after every change. */
function fakeDb(patch:Partial<State>={}) {
  const s:State={links:[],bindings:[],projects:[],clients:[{id:"client",owner_email:"sales",status:"Active"},{id:"other",owner_email:"sales",status:"Active"}],deseret:[],tickets:[],
    jobs:[],aliases:[],companies:[],languages:[],requests:[],locks:[],audits:[],writes:[],trace:[],mode:"controlled_bidirectional",listRows:[],listAsked:[],counts:{linked:0,unlinked:0,dismissed:0},
    ops:[],opWrites:[],videos:[],owners:{},...patch};
  // As in P98: while a change of company waits for a review (ownership_changed) the name is not searched by.
  const nameOf=(l:Row)=>String(l.intake_flags_json ?? "").includes('"ownership_changed"') ? "" : String(JSON.parse(String(l.raw_snapshot_json)).properties?.hs_name ?? "").toLowerCase();
  const counted=(l:Row)=>({...l,client_name:s.clients.find(client=>client.id===l.client_id)?.name ?? null,binding_count:s.bindings.filter(b=>b.project_link_id===l.id).length,own_count:0});
  const boundTickets=(linkId:unknown)=>s.tickets.filter(t=>t.external_object_id && s.bindings.some(b=>b.project_link_id===linkId && b.project_id===t.project_id));
  // Design §7.1: the language versions of a project linked to a shared HubSpot Project that a Ticket is due for.
  const due=(projectId:unknown)=>{
    const owner=s.projects.find(p=>p.id===projectId);
    if(!owner || ["已终止","已暂停","已归档"].includes(String(owner.status))) return 0;
    const own=s.tickets.filter(t=>t.project_id===projectId);
    return s.languages.filter(l=>l.project_id===projectId && !["已终止","已暂停","已交付","已归档"].includes(String(l.status)) &&
      !own.some(t=>t.language_project_id==null || t.language_project_id===l.id)).length;
  };
  const sentOpen=(j:Row)=>j.dispatched_ms!=null && ["running","uncertain"].includes(String(j.state));
  const ok=(n=1)=>[{affectedRows:n}];
  const copy=(rows:Row[])=>[rows.map(row=>({...row}))];
  const versioned=(id:unknown,revision:unknown)=>s.links.find(l=>l.id===id && l.revision===revision);
  const change=(l:Row|undefined,values:Row)=>{
    if(!l) return ok(0);
    Object.assign(l,values,{revision:Number(l.revision)+1});
    if(l.binding_model==="shared" && !(l.client_id && l.confirmed_company_id && !l.project_id && !l.request_id && ["synced","pending_review","paused_recycled"].includes(String(l.sync_state))))
      throw Error("ck_hs_project_model violated");
    return ok();
  };
  const c={
    async execute(statement:string,args:unknown[]=[]) {
      s.trace.push(statement);
      if(statement===sql.C01) return [[{id:"conn",mode:s.mode,portal_id:"700",pipeline_id:"31",revision:1,outbound_milestones:1}]];
      if(statement===sql.K01) return [[{now_ms:now}]];
      if(statement===psql.P06 || statement===psql.P72) return copy(s.links.filter(l=>l.id===args[0]));
      if(statement===psql.P14 || statement===psql.P71) return copy(s.links.filter(l=>l.project_id===args[0]));
      if(statement===psql.P69 || statement===psql.P70) return copy(s.bindings.filter(b=>b.project_id===args[0]));
      if(statement===psql.P74) return copy(s.bindings.filter(b=>b.project_link_id===args[0]).sort((a,b)=>String(a.project_id).localeCompare(String(b.project_id))));
      if(statement===psql.P83) return [s.deseret.filter(id=>id===args[0]).map(id=>({id}))];
      if(statement===psql.P84) return copy(s.tickets.filter(t=>t.project_id===args[0]).sort((a,b)=>String(a.id).localeCompare(String(b.id))));
      if(statement===psql.P85) return [s.aliases.filter(a=>s.tickets.some(t=>t.id===a.link_id && t.project_id===args[0])).map(a=>({link_id:a.link_id,external_object_id:a.external_object_id}))];
      if(statement===psql.P43) return [s.jobs.filter(j=>j.operation==="create" && j.remote_object_id===args[0] && ["running","uncertain"].includes(String(j.state))).map(j=>({sequence_no:j.sequence_no}))];
      if(statement===psql.P89) return [s.jobs.filter(j=>j.link_id===args[0] && j.dispatched_ms!=null && ["running","uncertain"].includes(String(j.state))).slice(0,1).map(j=>({sequence_no:j.sequence_no}))];
      if(statement===psql.P52) return copy(s.companies.filter(row=>row.company_id===args[0]));
      if(statement===psql.P30) return [s.languages.filter(l=>l.project_id===args[0] && l.status!=="已终止").map(l=>({status:l.status}))];
      if(statement===psql.P90) return [[{n:due(args[0])}]];
      // As the statement does: a create without its link row is not returned.
      if(statement===psql.P100) return [s.jobs.filter(j=>j.operation==="create" && ["running","uncertain"].includes(String(j.state))).flatMap(j=>{
        const owner=s.tickets.find(t=>t.id===j.link_id);
        return owner ? [{remote_object_id:j.remote_object_id ?? null,conflict_snapshot_json:owner.conflict_snapshot_json ?? null,
          here:s.bindings.some(b=>b.project_link_id===args[0] && b.project_id===owner.project_id) ? 1 : 0}] : [];
      })];
      if(statement===psql.P101) {
        const listed=JSON.parse(String(args[0])) as string[];
        return [listed.flatMap(id=>s.tickets.filter(t=>(t.project_id || t.request_id) && (t.external_object_id===id || s.aliases.some(a=>a.link_id===t.id && a.external_object_id===id)))
          .map(t=>({external_object_id:id,project_id:t.project_id ?? null})))];
      }
      if(statement===psql.P32) return [s.tickets.filter(t=>t.project_id===args[0] && t.external_object_id).map(t=>({external_object_id:t.external_object_id}))];
      if(statement===psql.P49) return [s.aliases.filter(a=>s.tickets.some(t=>t.id===a.link_id && t.project_id===args[0])).map(a=>({external_object_id:a.external_object_id}))];
      // As the statements do: every owner of a Ticket by any ID it answers to, and whether that project is linked many-to-one;
      // the creates of such projects that are still being confirmed.
      if(statement===psql.P112) {
        const listed=JSON.parse(String(args[0])) as string[];
        return [listed.flatMap(id=>s.tickets.filter(t=>(t.project_id || t.request_id) && (t.external_object_id===id || s.aliases.some(a=>a.link_id===t.id && a.external_object_id===id)))
          .map(t=>({external_object_id:id,project_id:t.project_id ?? null,request_id:t.request_id ?? null,bound:s.bindings.some(b=>b.project_id===t.project_id) ? 1 : 0})))];
      }
      if(statement===psql.P113) return [s.jobs.filter(j=>j.operation==="create" && ["running","uncertain"].includes(String(j.state))).flatMap(j=>{
        const owner=s.tickets.find(t=>t.id===j.link_id && t.connection_id===args[0]);
        return owner && s.bindings.some(b=>b.project_id===owner.project_id) ? [{remote_object_id:j.remote_object_id ?? null,dispatched_ms:j.dispatched_ms ?? null,
          conflict_snapshot_json:owner.conflict_snapshot_json ?? null,project_id:owner.project_id}] : [];
      })];
      // As P115: for each ID, the Ticket link that holds it as an alias, with that link's own ID and each of its aliases.
      if(statement===psql.P115) {
        const asked=JSON.parse(String(args[0])) as string[];
        return [asked.flatMap(id=>s.tickets.filter(t=>s.aliases.some(a=>a.link_id===t.id && a.external_object_id===id))
          .flatMap(t=>s.aliases.filter(a=>a.link_id===t.id).map(a=>({claimed_id:id,link_id:t.id,external_object_id:t.external_object_id ?? null,alias_id:a.external_object_id,
            project_id:t.project_id || null,request_id:t.request_id || null}))))];
      }
      if(statement===psql.P102) return [s.jobs.filter(j=>j.operation==="create" && sentOpen(j) && j.remote_object_id==null &&
        s.tickets.some(t=>t.id===j.link_id && t.connection_id===args[0])).slice(0,1).map(j=>({sequence_no:j.sequence_no}))];
      if(statement===sql.B06) return copy(s.clients.filter(client=>client.id===args[0] && client.status!=="Disabled"));
      if(statement===sql.B07) return copy(s.projects.filter(p=>p.id===args[0] && !p.deleted_at));
      if(statement===sql.L02) return copy(s.tickets.filter(t=>t.id===args[0]));
      if(statement===sql.J12) return [s.jobs.filter(j=>j.link_id===args[0] && Number(j.sequence_no)>Number(args[1]) && !["applied","superseded","blocked","not_applied"].includes(String(j.state))).slice(0,1).map(j=>({sequence_no:j.sequence_no}))];
      if(statement===psql.P01) return copy(s.links.filter(l=>l.connection_id===args[0] && l.external_project_id===args[1]));
      if(statement===psql.P51) return copy(s.companies);
      if(statement===psql.P99) return [s.clients.filter(client=>client.id===args[0] && !client.deleted_at && client.status!=="Disabled" && !s.locks.includes("customer:"+client.id)).map(client=>({id:client.id,name:client.name ?? null}))];
      if(statement===psql.P98) return [s.links.filter(l=>l.origin==="hubspot" && ((l.binding_model==="shared" && l.client_id===args[1]) ||
        (l.binding_model==="exclusive" && !l.client_id && !l.request_id && !l.project_id && l.sync_state==="staging")) &&
        (args[2]==="" || l.external_project_id===args[3] || nameOf(l).includes(String(args[4])))).sort((a,b)=>Number(b.binding_model==="shared")-Number(a.binding_model==="shared"))
        .slice(Number(args[5]),Number(args[5])+300).map(counted)];
      if(statement===psql.P110) return [s.links.filter(l=>l.origin==="hubspot" && ((l.binding_model==="shared" && l.client_id===args[1]) ||
        (l.binding_model==="exclusive" && !l.client_id && !l.request_id && !l.project_id && l.sync_state==="staging")) && l.connection_id===args[2] && l.external_project_id===args[3]).slice(0,1).map(counted)];
      if(statement===psql.P91 || statement===psql.P92 || statement===psql.P93) {s.listAsked.push([statement,args]);return copy(s.listRows);}
      if(statement===psql.P94) return [[s.counts]];
      // Round 10: the "All" view chooses its page by ID (P116), then reads those rows (P117 linked, P118 unlinked).
      if(statement===psql.P116) {s.listAsked.push([statement,args]);return [s.listRows.map(row=>({seg:row.binding_model==="shared" || row.project_id || row.request_id ? "linked" : "unlinked",id:row.id}))];}
      if(statement===psql.P117 || statement===psql.P118) {s.listAsked.push([statement,args]);const ids=JSON.parse(String(args.at(-1))) as string[];return copy(s.listRows.filter(row=>ids.includes(String(row.id))).reverse());}
      if(statement===psql.P119 || statement===psql.P120) {
        const ids=statement===psql.P119 ? s.bindings.filter(b=>b.project_link_id===args[0]).map(b=>b.project_id) : [args[0]];
        return [s.projects.filter(p=>ids.includes(p.id) && !p.deleted_at).map(p=>({project_id:p.id,name:p.name,status:p.status,project_owner_email:p.project_owner_email,
          owner_name:s.owners[String(p.project_owner_email)] ?? null,locked:s.locks.includes("project:"+p.id) || s.locks.includes("customer:"+p.client_id) ? 1 : 0,
          video_count:s.videos.filter(v=>v.project_id===p.id).length,language_count:String(s.languages.filter(l=>l.project_id===p.id && l.status!=="已终止").length),
          delivered_count:String(s.languages.filter(l=>l.project_id===p.id && ["已交付","已归档"].includes(String(l.status))).length)}))];
      }
      // As P121: the Ticket link each ID belongs to on this connection (by any ID it answers to), with its snapshot.
      if(statement===psql.P121) return [(JSON.parse(String(args[0])) as string[]).flatMap(ticketId=>{
        const linkId=s.aliases.find(a=>a.external_object_id===ticketId)?.link_id,t=s.tickets.find(row=>row.id===linkId);
        if(!t) return [];
        const raw=JSON.parse(String(t.raw_snapshot_json ?? "{}"));
        return [{ticket_id:ticketId,primary_company_id:raw.primaryCompanyId,connection_id:t.connection_id,client_id:t.client_id,project_id:t.project_id,request_id:t.request_id,sync_state:t.sync_state,
          intake_flags_json:t.intake_flags_json ?? "[]",external_object_id:t.external_object_id,subject:raw.properties?.subject ?? null,stage_id:raw.properties?.hs_pipeline_stage ?? null,
          project_ids:raw.projectIds===undefined ? null : JSON.stringify(raw.projectIds),alias_ids:JSON.stringify(s.aliases.filter(a=>a.link_id===t.id).map(a=>a.external_object_id)),
          creating:s.jobs.some(j=>j.link_id===t.id && j.operation==="create" && ["pending","retry","running","uncertain"].includes(String(j.state))) ? 1 : 0}];
      })];
      if(statement===psql.P95) return [s.bindings.filter(b=>b.project_link_id===args[0]).map(b=>({b,p:s.projects.find(project=>project.id===b.project_id && !project.deleted_at)})).filter(row=>row.p).map(({b,p})=>({
        project_id:b.project_id,auto_ticket:b.auto_ticket,revision:b.revision,bound_at:b.bound_at,name:p!.name,status:p!.status,project_owner_email:p!.project_owner_email,
        locked:s.locks.includes("project:"+b.project_id) ? 1 : 0,language_count:s.languages.filter(l=>l.project_id===b.project_id && l.status!=="已终止").length,
        delivered_count:s.languages.filter(l=>l.project_id===b.project_id && ["已交付","已归档"].includes(String(l.status))).length,
        ticket_count:s.tickets.filter(t=>t.project_id===b.project_id && t.external_object_id).length,candidate_count:due(b.project_id),
        terminated_open_tickets:s.tickets.filter(t=>t.project_id===b.project_id && t.external_object_id && s.languages.some(lp=>lp.id===t.language_project_id && lp.status==="已终止") &&
          JSON.parse(String(t.raw_snapshot_json??"{}")).properties?.hs_pipeline_stage!=="4243065539").length,
        open_writes:s.jobs.filter(j=>sentOpen(j) && s.tickets.some(t=>t.id===j.link_id && t.project_id===b.project_id)).length})).sort((a,b)=>String(a.project_id).localeCompare(String(b.project_id)))];
      if(statement===psql.P96) return copy(boundTickets(args[0]));
      if(statement===psql.P97) return [s.aliases.filter(a=>boundTickets(args[0]).some(t=>t.id===a.link_id))];
      if(statement.startsWith("SELECT 1 FROM business_deletion_locks")) return [s.locks.filter(lock=>args.includes(lock)).map(()=>({1:1}))];
      if(statement.startsWith("SELECT sales_email,project_owner_email,client_id FROM projects")) return copy(s.projects.filter(project=>project.id===args[0] && !project.deleted_at));
      if(statement.startsWith("SELECT sales_email,pm_email,client_id FROM project_requests")) return copy(s.requests.filter(request=>request.id===args[0]));
      if(statement.startsWith("SELECT id,revision,video_id,status FROM language_projects")) return [[]];
      if(statement.startsWith("SELECT scope_id FROM business_deletion_locks")) return [s.locks.filter(lock=>args.includes(lock)).map(scope_id=>({scope_id}))];
      if(statement.startsWith("SELECT email FROM accounts")) return [[{email:args[0]}]];
      if(statement.startsWith("SELECT 1 AS locked")) return [s.locks.filter(lock=>lock===args[0]).map(()=>({locked:1}))];
      // Design §6.5, as migration 0022 and the statements of db/hubspot-link-operations.ts have them.
      const latestFirst=(a:Row,b:Row)=>Number(b.opened_ms)-Number(a.opened_ms) || String(b.operation_id).localeCompare(String(a.operation_id));
      if(statement===osql.O01) return copy(s.ops.filter(o=>o.operation_id===args[0]).sort((a,b)=>String(a.project_id).localeCompare(String(b.project_id))));
      if(statement===osql.O02 || statement===osql.O02.replace(/ FOR UPDATE$/,"")) return copy(s.ops.filter(o=>o.project_id===args[0]).sort(latestFirst).slice(0,1));
      if(statement===osql.O03) return [s.ops.filter(o=>o.project_id===args[0] && o.state==="open").map(o=>({operation_id:o.operation_id,expires_ms:o.expires_ms}))];
      if(statement===osql.O07) return [s.ops.filter(o=>o.operation_id===args[0]).map(o=>({project_id:o.project_id})).sort((a,b)=>String(a.project_id).localeCompare(String(b.project_id)))];
      if(statement===osql.O08) return [[...new Set(s.ops.filter(o=>o.project_id===args[0] && o.state==="open").map(o=>o.operation_id))].map(operation_id=>({operation_id}))];
      if(statement===osql.O04) {
        s.opWrites.push(statement);
        const [operation_id,project_id,project_link_id,connection_id,actor_email,project_count,projects_digest,opened_ms,expires_ms]=args;
        // The primary key, and uq_hs_link_op_open: one open row per project.
        if(s.ops.some(o=>(o.operation_id===operation_id && o.project_id===project_id) || (o.project_id===project_id && o.state==="open")))
          throw Object.assign(Error("Duplicate entry"),{code:"ER_DUP_ENTRY"});
        s.ops.push({operation_id,project_id,project_link_id,connection_id,actor_email,project_count,projects_digest,request_digest:null,state:"open",opened_ms,expires_ms,ended_ms:null});
        return ok();
      }
      if(statement===osql.O05) {
        s.opWrites.push(statement);
        const rows=s.ops.filter(o=>o.operation_id===args[2] && o.state==="open");
        for(const o of rows) Object.assign(o,{state:args[0],ended_ms:args[1]});
        return ok(rows.length);
      }
      if(statement===osql.O06) {
        s.opWrites.push(statement);
        const rows=s.ops.filter(o=>o.operation_id===args[1] && o.request_digest==null);
        for(const o of rows) o.request_digest=args[0];
        return ok(rows.length);
      }
      if(statement.startsWith("SELECT")) throw Error("Unexpected read: "+statement);
      s.writes.push(statement);
      if(statement===psql.P86) {
        const l=versioned(args[8],args[9]);
        return change(l && l.origin==="hubspot" && l.binding_model==="exclusive" && l.sync_state==="staging" && !l.client_id && !l.request_id && !l.project_id ? l : undefined,
          {binding_model:"shared",client_id:args[0],client_source:args[1],confirmed_company_id:args[2],sync_state:"synced",raw_snapshot_json:args[3],intake_flags_json:args[4],
            inbound_sync_hash:args[5],remote_modified_ms:args[6],baseline_ticket_ids:args[7],conflict_snapshot_json:null});
      }
      if(statement===psql.P02) {
        if(s.links.some(l=>l.connection_id===args[1] && l.external_project_id===args[2])) throw Object.assign(Error("Duplicate entry"),{code:"ER_DUP_ENTRY"});
        s.links.push(unlinked({id:args[0],connection_id:args[1],external_project_id:args[2],client_id:args[3],request_id:args[4],sync_state:args[5],raw_snapshot_json:args[6],
          intake_flags_json:args[7],inbound_sync_hash:args[8],remote_modified_ms:args[9],revision:1}));return ok();
      }
      if(statement===psql.P34) return change(versioned(args[1],args[2]),{released_ticket_ids:args[0]});
      if(statement===psql.P87) {
        if(s.bindings.some(b=>b.project_id===args[0])) throw Object.assign(Error("Duplicate entry"),{code:"ER_DUP_ENTRY"});
        s.bindings.push({project_id:args[0],project_link_id:args[1],connection_id:args[2],client_id:args[3],auto_ticket:args[4],bound_by:args[5],bound_at:args[6],revision:1});return ok();
      }
      if(statement===psql.P88) {const b=s.bindings.find(x=>x.project_id===args[1] && x.revision===args[2]);if(!b) return ok(0);Object.assign(b,{auto_ticket:args[0],revision:Number(b.revision)+1});return ok();}
      if(statement===psql.P81) {const l=versioned(args[0],args[1]);return change(l?.binding_model==="shared" ? l : undefined,{});}
      if(statement===psql.P76) {const at=s.bindings.findIndex(b=>b.project_id===args[0] && b.revision===args[1]);if(at<0) return ok(0);s.bindings.splice(at,1);return ok();}
      if(statement===psql.P77) {const l=versioned(args[1],args[2]);return change(l?.binding_model==="shared" ? l : undefined,{binding_model:"exclusive",client_id:null,client_source:null,
        confirmed_company_id:null,sync_state:"staging",conflict_snapshot_json:null,intake_flags_json:args[0],released_ticket_ids:"[]",baseline_ticket_ids:"[]",complete_requested_by:null,
        complete_request_json:null,op:null,op_state:null,op_dispatched_ms:null});}
      if(statement===sql.J06) {for(const j of s.jobs) if(j.link_id===args[0] && j.dispatched_ms==null && ["pending","retry","blocked","running"].includes(String(j.state))) Object.assign(j,{state:"superseded",result_code:"SUPERSEDED_BEFORE_SEND"});return ok();}
      if(statement===sql.J09) {for(const j of s.jobs) if(j.link_id===args[0] && j.state==="running" && j.dispatched_ms!=null) Object.assign(j,{state:"uncertain",result_code:"RECONCILE_DISPATCH"});return ok();}
      if(statement===sql.J07) {s.jobs=s.jobs.filter(j=>!(j.link_id===args[0] && ["applied","superseded","not_applied"].includes(String(j.state))));return ok();}
      if(statement===sql.L11) {const t=s.tickets.find(x=>x.id===args[2]);if(t) Object.assign(t,{head_sequence_no:args[0],sync_state:args[1]});return ok();}
      if(statement===sql.L08) {const at=s.tickets.findIndex(t=>t.id===args[0] && t.revision===args[1]);if(at<0) return ok(0);s.tickets.splice(at,1);return ok();}
      if(statement===sql.A04) {s.aliases=s.aliases.filter(a=>a.link_id!==args[0]);return ok();}
      if(statement.includes("INTO audit_logs")) {s.audits.push({action:String(args[0]),subject:args[2],details:JSON.parse(String(args[3]))});return ok();}
      throw Error("Unexpected write: "+statement);
    },
  } as unknown as PoolConnection;
  return {s,c,db:{state:s,transaction:<T>(work:(conn:PoolConnection)=>Promise<T>)=>work(c)}};
}
const pm={email:"pm@example.test",role:"project" as const,guards:[]} as never;
const stranger={email:"other@example.test",role:"project" as const,guards:[]} as never;
type Fake=ReturnType<typeof fakeDb>;
const deps=(f:Fake,live:HubSpotProject|(()=>Promise<HubSpotProject>)=project(),extra:Partial<HubSpotConfig>={})=>{
  const calls:string[]=[];
  return {calls,db:f.db,config:{...config,...extra},readProject:async(id:string)=>{calls.push(id);return typeof live==="function" ? live() : live}};
};
/** Design §6.5: a link is sent for an attempt the server recorded first. The tests of what a link checks send it as the
 * page does, for an attempt opened for exactly these projects and this HubSpot Project, put straight into the fake (as
 * though opened a moment before, when nothing stood in its way). A request that names its own `operationId` goes as it is. */
let attempts=0;
function opened(state:State,actor:{email:string},linkId:string,projectIds:readonly string[],extra:Row={}) {
  const operationId="op-test-"+String(++attempts).padStart(4,"0"),ids=[...projectIds].sort();
  for(const projectId of ids) state.ops.push({operation_id:operationId,project_id:projectId,project_link_id:linkId,connection_id:"conn",actor_email:actor.email,project_count:ids.length,
    projects_digest:projectsDigest(ids),request_digest:null,state:"open",opened_ms:now-60_000+attempts,expires_ms:now+linkOperationTtlMs,ended_ms:null,...extra});
  return operationId;
}
const stateOfDeps=(d:{db:unknown})=>(d.db as {state:State}).state;
const bindOnce:typeof bindRaw=async(actor,linkId,input,d)=>{
  if(!input || typeof input!=="object" || "operationId" in input || !Array.isArray((input as {projectIds?:unknown}).projectIds)) return bindRaw(actor,linkId,input,d);
  const operationId=opened(stateOfDeps(d),actor as {email:string},String(linkId),((input as {projectIds:unknown[]}).projectIds).map(String));
  return bindRaw(actor,linkId,{...(input as object),operationId} as never,d);
};
/** Links as the page does (round 7A, review 2): a first link of a Project that has Tickets is refused until what the PM
 * confirmed is sent with it, so a request that says nothing of a first link is sent again with what the refusal showed.
 * A request that names `firstLink` itself goes through as it is. */
const bindProjects:typeof bindOnce=async(actor,linkId,input,d)=>{
  try {return await bindOnce(actor,linkId,input,d)}
  catch(error) {
    const e=error as {code?:string;firstLink?:{ticketCount:number;ticketsElsewhere:number;digest:string}};
    if(e.code!=="HUBSPOT_BIND_FIRST_LINK_CHANGED" || !e.firstLink || !input || typeof input!=="object" || "firstLink" in input) throw error;
    return bindOnce(actor,linkId,{...(input as object),firstLink:{baselineCount:e.firstLink.ticketCount-e.firstLink.ticketsElsewhere,digest:e.firstLink.digest}} as never,d);
  }
};
/** The refusal as the API returns it: its code, the reasons about the HubSpot Project and the refusal of each AIGC project. */
const refusal=async(work:Promise<unknown>)=>{
  try {await work} catch(error) {
    const e=error as {status?:number;code?:string;rejected?:{projectId:string;code:string;tickets?:string[]}[];reasons?:string[];company?:{id:string;name:string|null}|null;firstLink?:unknown};
    return {status:e.status,code:e.code,rejected:(e.rejected ?? []).map(r=>[r.projectId,r.code,...(r.tickets ? [r.tickets] : [])]),reasons:e.reasons ?? [],...(e.company ? {company:e.company} : {}),
      ...(e.firstLink ? {firstLink:e.firstLink} : {})};
  }
  throw Error("accepted");
};
const stateOf=(l:Row)=>[l.binding_model,l.sync_state,l.client_id,l.confirmed_company_id,l.baseline_ticket_ids,l.revision];

test("binding and turning on automatic Tickets hint only after commit",async t=>{
  const f=fakeDb({links:[unlinked()],projects:[local("p1")]}),d=deps(f);
  t.mock.timers.enable({apis:["setTimeout"]});
  let wakes=0;
  setHubSpotOutboundWaker(()=>{wakes++});
  t.after(()=>setHubSpotOutboundWaker(null));
  const tick=()=>t.mock.timers.tick(HUBSPOT_WAKE_DELAY_MS);
  d.db.transaction=async work=>{const before=wakes,result=await work(f.c);tick();assert.equal(wakes,before);return result};
  await bindProjects(pm,"L",{revision:3,projectIds:["p1"]},d);tick();assert.equal(wakes,1);
  await setProjectAutoTicket(pm,"L","p1",{revision:4,autoTicket:false},d);tick();assert.equal(wakes,1);
  await assert.rejects(setProjectAutoTicket(pm,"L","p1",{revision:5,autoTicket:true,confirmedCandidates:1},d));tick();assert.equal(wakes,1);
  await setProjectAutoTicket(pm,"L","p1",{revision:5,autoTicket:true,confirmedCandidates:0},d);tick();assert.equal(wakes,2);
});

test("the first link turns an unlinked HubSpot Project into a shared one and records the Tickets it already has",async()=>{
  const f=fakeDb({links:[unlinked()],projects:[local("p1")]}),d=deps(f);
  // As the page sends it: with the first-link confirmation for the two Tickets the Project has.
  const result=await bindOnce(pm,"L",{revision:3,projectIds:["p1"],firstLink:{baselineCount:2,digest:baselineDigest(["9001","9002"])}} as never,d);
  assert.deepEqual(result,{linkId:"L",revision:4,bindingModel:"shared",first:true,bound:[{projectId:"p1",autoTicket:true}],baselineTicketIds:["9001","9002"]});
  assert.deepEqual(stateOf(f.s.links[0]),["shared","synced","client","22",'["9001","9002"]',4]);
  assert.equal(f.s.links[0].client_source,"mapping");
  assert.deepEqual(f.s.bindings.map(b=>[b.project_id,b.project_link_id,b.connection_id,b.client_id,b.auto_ticket,b.bound_by]),[["p1","L","conn","client",1,"pm@example.test"]]);
  assert.deepEqual(d.calls,["5001"]);
  // The audit keeps structured essentials only: who, which objects, before and after, no row snapshot.
  assert.deepEqual(f.s.audits.map(a=>[a.action,a.subject,a.details]),[["hubspot.project.bind","L",
    {externalProjectId:"5001",projectId:"p1",clientId:"client",companyId:"22",first:true,autoTicket:true,baselineTickets:2,revision:{from:3,to:4}}]]);
});

test("one HubSpot Project takes any number of projects of the same customer; its baseline is recorded once",async()=>{
  const f=fakeDb({links:[unlinked()],projects:[local("p3"),local("p1"),local("p2"),local("p4")]});
  const first=await bindOnce(pm,"L",{revision:3,projectIds:["p3","p1","p2"],firstLink:{baselineCount:2,digest:baselineDigest(["9001","9002"])}} as never,deps(f));
  assert.deepEqual(first.bound.map(b=>b.projectId),["p1","p2","p3"]);
  assert.deepEqual(f.s.bindings.map(b=>b.project_id).sort(),["p1","p2","p3"]);
  // Projects are locked in ID order, before the ledger row, its link rows and the Ticket links (design §6.1).
  const order=f.s.trace.filter(statement=>[sql.B07,psql.P06,psql.P74,psql.P84].includes(statement as never));
  assert.deepEqual(order.slice(order.indexOf(psql.P06)-3),[sql.B07,sql.B07,sql.B07,psql.P06,psql.P74,psql.P84,psql.P84,psql.P84]);
  // A later link: HubSpot has a new Ticket by then. The baseline stays as it was first recorded; the revision moves.
  const later=await bindProjects(pm,"L",{revision:4,projectIds:["p4"]},deps(f,project({},{ticketIds:["9001","9002","9003"]})));
  assert.deepEqual([later.first,later.revision,later.baselineTicketIds],[false,5,[]]);
  assert.deepEqual(stateOf(f.s.links[0]),["shared","synced","client","22",'["9001","9002"]',5]);
  assert.equal(f.s.bindings.length,4);
});

test("a selection is linked whole or not at all, and each refused project says why",async()=>{
  const cases:[string,Partial<State>,string[],unknown[][]][]=[
    ["another PM's project, a missing one, an archived one and one under a deletion lock are all just unavailable",
      {projects:[local("p1"),local("p2",{project_owner_email:"other@example.test"}),local("p4",{status:"已归档"}),local("p5")],locks:["project:p5"]},
      ["p1","p2","p3","p4","p5"],[["p2","PROJECT_UNAVAILABLE"],["p3","PROJECT_UNAVAILABLE"],["p4","PROJECT_UNAVAILABLE"],["p5","PROJECT_UNAVAILABLE"]]],
    ["a paused project",{projects:[local("p1",{status:"已暂停"})]},["p1"],[["p1","PROJECT_PAUSED"]]],
    ["a project pushed by Deseret",{projects:[local("p1")],deseret:["p1"]},["p1"],[["p1","DESERET_PROJECT"]]],
    ["a project with a one-to-one link",{projects:[local("p1")],links:[unlinked(),unlinked({id:"M",external_project_id:"5002",project_id:"p1",client_id:"client",sync_state:"synced"})]},["p1"],[["p1","ALREADY_LINKED"]]],
    ["a project linked to another HubSpot Project",{projects:[local("p1")],links:[unlinked(),shared({id:"M",external_project_id:"5002"})],bindings:[binding("p1",{project_link_id:"M"})]},["p1"],[["p1","ALREADY_LINKED"]]],
    ["projects of two customers",{projects:[local("p1"),local("p2",{client_id:"other"})]},["p1","p2"],[["p2","CUSTOMER_MISMATCH"]]],
  ];
  for(const [name,patch,ids,rejected] of cases) {
    const f=fakeDb({links:[unlinked()],...patch});
    assert.deepEqual(await refusal(bindProjects(pm,"L",{revision:3,projectIds:ids},deps(f))),{status:409,code:"HUBSPOT_BIND_REFUSED",rejected,reasons:[]},name);
    assert.deepEqual([f.s.writes,f.s.bindings.filter(b=>b.project_link_id==="L")],[[],[]],name);
  }
  // A shared Project belongs to one customer: a project of another customer is refused (R2.2).
  const f=fakeDb({links:[shared()],bindings:[binding("p1")],projects:[local("p1"),local("p2",{client_id:"other"})]});
  assert.deepEqual((await refusal(bindProjects(pm,"L",{revision:3,projectIds:["p2"]},deps(f)))).rejected,[["p2","CUSTOMER_MISMATCH"]]);
  // A project is linked once: the same project twice in one selection is a malformed request.
  await assert.rejects(bindProjects(pm,"L",{revision:3,projectIds:["p1","p1"]},deps(fakeDb({links:[unlinked()],projects:[local("p1")]}))),{status:422});
  await assert.rejects(bindProjects(pm,"L",{revision:3,projectIds:[]},deps(fakeDb({links:[unlinked()]}))),{status:422});
  await assert.rejects(bindProjects(stranger,"L",{revision:3,projectIds:["p1"]},deps(fakeDb({links:[unlinked()],projects:[local("p1")]}))),{code:"HUBSPOT_BIND_REFUSED"});
});

test("the HubSpot Project is read live and must be one that can take projects",async()=>{
  const cases:[string,HubSpotProject,string[]][]=[
    ["archived",project({},{archived:true,primaryCompanyId:null,ticketIds:[]}),["archived"]],
    ["another pipeline",project({hs_pipeline:"2504432326"}),["pipeline"]],
    ["completed",project({hs_pipeline_stage:hubspotProjectStageIds.Completed}),["stage"]],
    ["on hold",project({hs_pipeline_stage:hubspotProjectStageIds["On Hold"]}),["stage"]],
    ["cancelled",project({hs_pipeline_stage:hubspotProjectStageIds.Cancelled}),["stage"]],
    ["no single Primary company",project({},{primaryCompanyId:null}),["company"]],
    ["created by AIGC",project({aigc_project_id:"deseret-1"}),["aigc_created"]],
    ["several at once",project({hs_pipeline:"2504432326",aigc_project_id:"x"},{primaryCompanyId:null}),["pipeline","company","aigc_created"]],
  ];
  for(const [name,live,reasons] of cases) {
    const f=fakeDb({links:[unlinked()],projects:[local("p1")]});
    assert.deepEqual(await refusal(bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(f,live))),{status:409,code:"HUBSPOT_BIND_PROJECT_INELIGIBLE",rejected:[],reasons},name);
    assert.deepEqual(f.s.writes,[],name);
  }
  // Planning and Review are fine, like Execution.
  for(const stage of ["Planning","Review"] as const) {
    const f=fakeDb({links:[unlinked()],projects:[local("p1")]});
    await bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(f,project({hs_pipeline_stage:hubspotProjectStageIds[stage]})));
    assert.equal(f.s.bindings.length,1);
  }
  // HubSpot no longer has it; HubSpot cannot be read (nothing is decided on a failed read); an answer older than the ledger.
  const gone=fakeDb({links:[unlinked()],projects:[local("p1")]});
  assert.deepEqual((await refusal(bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(gone,()=>Promise.reject(Object.assign(Error("gone"),{status:404,projectMissing:true})))))).reasons,["missing"]);
  const down=fakeDb({links:[unlinked()],projects:[local("p1")]});
  await assert.rejects(bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(down,()=>Promise.reject(Error("timeout")))),{status:503,code:"HUBSPOT_UNAVAILABLE"});
  const stale=fakeDb({links:[unlinked()],projects:[local("p1")]});
  await assert.rejects(bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(stale,project({hs_lastmodifieddate:"2026-11-30T00:00:00.000Z"}))),{status:409,code:"HUBSPOT_CONFLICT"});
  assert.deepEqual([gone.s.writes,down.s.writes,stale.s.writes],[[],[],[]]);
});

test("only an unlinked or shared HubSpot-origin ledger row at the revision the PM saw takes a link",async()=>{
  const cases:[string,Row,number,object][]=[
    ["a stale revision",unlinked(),2,{status:409,code:"HUBSPOT_CONFLICT"}],
    ["the PM's own one-to-one row",unlinked({project_id:"p9",client_id:"client",sync_state:"synced"}),3,{status:409,code:"HUBSPOT_BIND_PROJECT_INELIGIBLE"}],
    ["a request intake the PM may see",unlinked({request_id:"r1",client_id:"client",sync_state:"synced"}),3,{status:409,code:"HUBSPOT_BIND_PROJECT_INELIGIBLE"}],
    ["a Project set aside",unlinked({sync_state:"history_only"}),3,{status:409,code:"HUBSPOT_BIND_PROJECT_INELIGIBLE"}],
    ["an unlinked row in review",unlinked({sync_state:"pending_review"}),3,{status:409,code:"HUBSPOT_PROJECT_ON_HOLD"}],
    ["a Project AIGC created",unlinked({origin:"aigc_origin"}),3,{status:404}],
    ["no such row",unlinked({id:"X"}),3,{status:404}],
    ["a shared Project waiting for a person",shared({sync_state:"pending_review"}),3,{status:409,code:"HUBSPOT_PROJECT_ON_HOLD"}],
    ["a shared Project paused with its customer",shared({sync_state:"paused_recycled"}),3,{status:409,code:"HUBSPOT_PROJECT_ON_HOLD"}],
    ["a shared Project not read in full",shared({intake_flags_json:'["remote_ticket_overflow"]'}),3,{status:409,code:"HUBSPOT_PROJECT_ON_HOLD"}],
  ];
  for(const [name,row,revision,expected] of cases) {
    const f=fakeDb({links:[row],projects:[local("p1"),local("p9")],requests:[{id:"r1",sales_email:"sales",pm_email:null,client_id:"client"}]});
    await assert.rejects(bindProjects(pm,"L",{revision,projectIds:["p1"]},deps(f)),expected,name);
    assert.deepEqual(f.s.writes,[],name);
  }
  // The row changes between the read of HubSpot and the write: refused, to be done again on what is there now.
  const moved=fakeDb({links:[unlinked()],projects:[local("p1")]});
  await assert.rejects(bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(moved,async()=>{moved.s.links[0].revision=4;return project()})),{status:409,code:"HUBSPOT_CONFLICT"});
  assert.deepEqual(moved.s.writes,[]);
  // Malformed input.
  for(const input of [{projectIds:["p1"]},{revision:0,projectIds:["p1"]},{revision:3,projectIds:"p1"},{revision:3,projectIds:["p 1"]},{revision:3,projectIds:["p1"],confirmCompanyId:"yes"},{revision:3,projectIds:["p1"],confirmCompanyId:true},
    {revision:3,projectIds:Array.from({length:21},(_,i)=>"p"+i)}])
    await assert.rejects(bindProjects(pm,"L",input as never,deps(fakeDb({links:[unlinked()]}))),{status:422});
});

test("the customer of the first link comes from the Project's company, or from the PM's explicit confirmation",async()=>{
  // A company the settings give to this customer: nothing to confirm.
  const stored=fakeDb({links:[unlinked()],projects:[local("p1")],companies:[{company_id:"55",connection_id:"conn",kind:"customer",client_id:"client"}]});
  await bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(stored,project({},{primaryCompanyId:"55"})));
  assert.deepEqual([stored.s.links[0].confirmed_company_id,stored.s.links[0].client_source],["55","mapping"]);
  // A company of another customer: refused, confirmed or not.
  for(const confirmCompanyId of [undefined,"30"]) {
    const f=fakeDb({links:[unlinked()],projects:[local("p1")]});
    assert.deepEqual((await refusal(bindProjects(pm,"L",{revision:3,projectIds:["p1"],confirmCompanyId},deps(f,project({},{primaryCompanyId:"30"}))))).code,"HUBSPOT_BIND_COMPANY_MISMATCH");
    assert.deepEqual(f.s.writes,[]);
  }
  // A company the settings do not know, or one several customers share: the PM must confirm; then it is the link's own.
  for(const company of ["77","40"]) {
    const f=fakeDb({links:[unlinked()],projects:[local("p1")]});
    assert.deepEqual((await refusal(bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(f,project({},{primaryCompanyId:company}))))).code,"HUBSPOT_BIND_CONFIRM_COMPANY");
    assert.deepEqual(f.s.writes,[]);
    await bindProjects(pm,"L",{revision:3,projectIds:["p1"],confirmCompanyId:company},deps(f,project({},{primaryCompanyId:company})));
    assert.deepEqual([f.s.links[0].client_id,f.s.links[0].confirmed_company_id,f.s.links[0].client_source],["client",company,"project"]);
  }
  // A shared Project is held to the company it was confirmed for: a different live company needs the review first.
  const changed=fakeDb({links:[shared()],bindings:[binding("p1")],projects:[local("p1"),local("p2")]});
  assert.deepEqual((await refusal(bindProjects(pm,"L",{revision:3,projectIds:["p2"],confirmCompanyId:"23"},deps(changed,project({},{primaryCompanyId:"23"}))))).reasons,["company_changed"]);
  assert.deepEqual(changed.s.writes,[]);
});

test("a project's own Tickets must be the chosen Project's; they and Tickets being created are not baseline",async()=>{
  // p1 already has two Tickets: one is the Project's (also known by a merged ID), one is not.
  const foreign=fakeDb({links:[unlinked()],projects:[local("p1")],tickets:[ticket("01","p1"),ticket("77","p1")]});
  assert.deepEqual(await refusal(bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(foreign,project({},{ticketIds:["9001","9002"]})))),
    {status:409,code:"HUBSPOT_BIND_REFUSED",rejected:[["p1","FOREIGN_TICKETS",["9077"]]],reasons:[]});
  assert.deepEqual(foreign.s.writes,[]);
  // A Ticket link still being created (no Ticket ID yet) cannot be judged: refused.
  const open=fakeDb({links:[unlinked()],projects:[local("p1")],tickets:[ticket("01","p1",{external_object_id:null,head_sequence_no:5})]});
  assert.deepEqual((await refusal(bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(open)))).rejected,[["p1","OPEN_WRITES"]]);
  // Own Tickets (by primary ID or alias) and a Ticket an open create already received are left out of the baseline.
  // (The create is another project's, p9: a job always has its link row.)
  const f=fakeDb({links:[unlinked()],projects:[local("p1"),local("p9",{project_owner_email:"other@example.test"})],
    tickets:[ticket("01","p1"),ticket("08","p9",{external_object_id:null,head_sequence_no:8})],aliases:[{link_id:"01",external_object_id:"9001"},{link_id:"01",external_object_id:"9004"}],
    jobs:[{sequence_no:8,link_id:"08",operation:"create",remote_object_id:"9005",state:"uncertain",dispatched_ms:1}]});
  const result=await bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(f,project({},{ticketIds:["9001","9002","9003","9004","9005"]})));
  assert.deepEqual(result.baselineTicketIds,["9002","9003"]);
  assert.equal(f.s.links[0].baseline_ticket_ids,'["9002","9003"]');
});

test("a project that already has language versions is linked with automatic Tickets off",async()=>{
  const f=fakeDb({links:[unlinked()],projects:[local("p1"),local("p2"),local("p3")],languages:[{project_id:"p1",status:"进行中"},{project_id:"p3",status:"已终止"}]});
  const result=await bindProjects(pm,"L",{revision:3,projectIds:["p1","p2","p3"]},deps(f));
  assert.deepEqual(result.bound,[{projectId:"p1",autoTicket:false},{projectId:"p2",autoTicket:true},{projectId:"p3",autoTicket:true}]);
  assert.deepEqual(f.s.bindings.map(b=>[b.project_id,b.auto_ticket]),[["p1",0],["p2",1],["p3",1]]);
});

test("with the switch off no new link is made and HubSpot is not read; with HubSpot off nothing is linked either",async()=>{
  for(const extra of [{sharedBindingEnabled:false},{sharedBindingEnabled:undefined}]) {
    const f=fakeDb({links:[unlinked()],projects:[local("p1")]}),d=deps(f,project(),extra);
    await assert.rejects(bindProjects(pm,"L",{revision:3,projectIds:["p1"]},d),{status:409,code:"HUBSPOT_BINDING_DISABLED"});
    assert.deepEqual([d.calls,f.s.writes],[[],[]]);
  }
  const off=fakeDb({links:[unlinked()],projects:[local("p1")],mode:"off"});
  await assert.rejects(bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(off)),{status:503,code:"HUBSPOT_UNAVAILABLE"});
  const tickets=fakeDb({links:[unlinked()],projects:[local("p1")]});
  await assert.rejects(bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(tickets,project(),{intakeUnit:"ticket"})),{status:503,code:"HUBSPOT_UNAVAILABLE"});
  assert.deepEqual([off.s.writes,tickets.s.writes],[[],[]]);
  await assert.rejects(bindProjects({email:"sales",role:"client",guards:[]} as never,"L",{revision:3,projectIds:["p1"]},deps(fakeDb({links:[unlinked()],projects:[local("p1")]}))),{status:403});
});

test("taking a project off: one of several leaves the Project shared; the last one makes it unlinked again",async()=>{
  const f=fakeDb({links:[shared()],bindings:[binding("p1"),binding("p2")],projects:[local("p1"),local("p2")]});
  // Works with the switch off and while the Project waits for a person: taking off never writes HubSpot.
  f.s.links[0].sync_state="pending_review";
  const d=deps(f,project(),{sharedBindingEnabled:false});
  assert.deepEqual(await unbindProject(pm,"L","p1",{revision:3},d),{linkId:"L",revision:4,bindingModel:"shared",unlinked:false,withdrawn:0});
  assert.deepEqual([f.s.bindings.map(b=>b.project_id),stateOf(f.s.links[0])],[["p2"],["shared","pending_review","client","22",'["9001"]',4]]);
  assert.deepEqual(await unbindProject(pm,"L","p2",{revision:4},d),{linkId:"L",revision:5,bindingModel:"exclusive",unlinked:true,withdrawn:0});
  assert.deepEqual([f.s.bindings,stateOf(f.s.links[0])],[[],["exclusive","staging",null,null,"[]",5]]);
  assert.deepEqual(d.calls,[]);
  assert.deepEqual(f.s.audits.map(a=>[a.action,a.subject,a.details]),[
    ["hubspot.project.unbind","L",{externalProjectId:"5001",projectId:"p1",clientId:"client",last:false,withdrawnCreates:0,revision:{from:3,to:4}}],
    ["hubspot.project.unbind","L",{externalProjectId:"5001",projectId:"p2",clientId:"client",last:true,withdrawnCreates:0,revision:{from:4,to:5}}]]);
  // Linked again afterwards: a new baseline is recorded.
  const again=await bindProjects(pm,"L",{revision:5,projectIds:["p1"]},deps(f,project({},{ticketIds:["9007"]})));
  assert.deepEqual([again.first,again.baselineTicketIds,f.s.links[0].baseline_ticket_ids],[true,["9007"],'["9007"]']);
});

test("a project with Tickets, or with a sent write of unknown outcome, cannot be taken off; unsent creates are withdrawn",async()=>{
  // A Ticket in HubSpot: the Ticket's identity holds only the language version, so the project stays where it is (design §6.2).
  const has=fakeDb({links:[shared()],bindings:[binding("p1")],projects:[local("p1")],tickets:[ticket("01","p1")]});
  await assert.rejects(unbindProject(pm,"L","p1",{revision:3},deps(has)),{status:409,code:"HUBSPOT_UNBIND_HAS_TICKETS"});
  // A create that was sent and not yet confirmed.
  const sent=fakeDb({links:[shared()],bindings:[binding("p1")],projects:[local("p1")],tickets:[ticket("01","p1",{external_object_id:null,head_sequence_no:5})],
    jobs:[{sequence_no:5,link_id:"01",operation:"create",state:"uncertain",dispatched_ms:9}]});
  await assert.rejects(unbindProject(pm,"L","p1",{revision:3},deps(sent)),{status:409,code:"HUBSPOT_UNBIND_OPEN_WRITES"});
  // The last project while a Project write (a close) was sent and is unresolved.
  const closing=fakeDb({links:[shared({op:"project_complete",op_state:"uncertain",op_dispatched_ms:9,complete_requested_by:"pm@example.test",complete_request_json:"{}"})],bindings:[binding("p1")],projects:[local("p1")]});
  await assert.rejects(unbindProject(pm,"L","p1",{revision:3},deps(closing)),{status:409,code:"HUBSPOT_UNBIND_OPEN_WRITES"});
  for(const f of [has,sent,closing]) assert.deepEqual([f.s.writes,f.s.bindings.length],[[],1]);
  // Creates that were never sent (pending, or blocked) go with the project: job superseded, link row removed.
  const queued=fakeDb({links:[shared()],bindings:[binding("p1"),binding("p2")],projects:[local("p1"),local("p2")],
    tickets:[ticket("01","p1",{external_object_id:null,head_sequence_no:5}),ticket("02","p1",{external_object_id:null,head_sequence_no:null}),ticket("03","p2",{external_object_id:null,head_sequence_no:7})],
    jobs:[{sequence_no:5,link_id:"01",operation:"create",state:"pending",dispatched_ms:null},{sequence_no:6,link_id:"02",operation:"create",state:"blocked",dispatched_ms:null},
      {sequence_no:7,link_id:"03",operation:"create",state:"pending",dispatched_ms:null}]});
  assert.deepEqual(await unbindProject(pm,"L","p1",{revision:3},deps(queued)),{linkId:"L",revision:4,bindingModel:"shared",unlinked:false,withdrawn:2});
  assert.deepEqual([queued.s.tickets.map(t=>t.id),queued.s.jobs.map(j=>[j.sequence_no,j.state])],[["03"],[[7,"pending"]]]);
});

test("taking off is the project's PM's, on the Project and revision they saw",async()=>{
  const fresh=()=>fakeDb({links:[shared(),shared({id:"M",external_project_id:"5002"})],bindings:[binding("p1"),binding("p2",{project_link_id:"M"})],
    projects:[local("p1"),local("p2"),local("p3",{project_owner_email:"other@example.test"})]});
  const cases:[string,Parameters<typeof unbindProject>,object][]=[
    ["another PM",[stranger,"L","p1",{revision:3},deps(fresh())],{status:404}],
    ["a project that is not linked",[pm,"L","p3",{revision:3},deps(fresh())],{status:404}],
    ["a project linked to another Project",[pm,"L","p2",{revision:3},deps(fresh())],{status:404}],
    ["a stale revision",[pm,"L","p1",{revision:2},deps(fresh())],{status:409,code:"HUBSPOT_CONFLICT"}],
    ["a malformed revision",[pm,"L","p1",{},deps(fresh())],{status:422}],
    ["Sales",[{email:"sales",role:"client",guards:[]} as never,"L","p1",{revision:3},deps(fresh())],{status:403}],
  ];
  for(const [name,args,expected] of cases) await assert.rejects(unbindProject(...args),expected,name);
  // A paused or archived project can still be taken off by its PM; one under a deletion lock is unavailable.
  for(const status of ["已暂停","已归档"]) {
    const f=fakeDb({links:[shared()],bindings:[binding("p1")],projects:[local("p1",{status})]});
    assert.equal((await unbindProject(pm,"L","p1",{revision:3},deps(f))).unlinked,true);
  }
  const locked=fakeDb({links:[shared()],bindings:[binding("p1")],projects:[local("p1")],locks:["project:p1"]});
  await assert.rejects(unbindProject(pm,"L","p1",{revision:3},deps(locked)),{status:404});
});

test("the automatic-Ticket switch of a link: off withdraws creates not yet sent and leaves the rest alone",async()=>{
  const f=fakeDb({links:[shared()],bindings:[binding("p1",{auto_ticket:0}),binding("p2")],projects:[local("p1"),local("p2")],
    languages:[{project_id:"p1",status:"进行中"},{project_id:"p1",status:"待分配"},{project_id:"p1",status:"已交付"},{project_id:"p1",status:"已终止"}]});
  // On: the answer says for how many language versions a Ticket would be created (R7.2): the one in production and the
  // one still to be assigned (R3.1, design §7.1). Delivered and terminated ones get none (R7.3).
  assert.deepEqual(await setProjectAutoTicket(pm,"L","p1",{revision:3,autoTicket:true,confirmedCandidates:2},deps(f)),{linkId:"L",revision:4,projectId:"p1",autoTicket:true,withdrawn:0,candidates:2});
  assert.deepEqual([f.s.bindings[0].auto_ticket,f.s.bindings[0].revision,f.s.links[0].revision],[1,2,4]);
  // The same value again changes nothing.
  assert.deepEqual(await setProjectAutoTicket(pm,"L","p1",{revision:4,autoTicket:true,confirmedCandidates:2},deps(f)),{linkId:"L",revision:4,projectId:"p1",autoTicket:true,withdrawn:0,candidates:2});
  assert.equal(f.s.bindings[0].revision,2);
  // Off: an unsent create is withdrawn; a sent one stays to be reconciled; an existing Ticket keeps syncing.
  f.s.tickets.push(ticket("01","p1",{external_object_id:null,head_sequence_no:5}),ticket("02","p1",{external_object_id:null,head_sequence_no:6}),ticket("03","p1"));
  f.s.jobs.push({sequence_no:5,link_id:"01",operation:"create",state:"pending",dispatched_ms:null},{sequence_no:6,link_id:"02",operation:"create",state:"uncertain",dispatched_ms:9});
  assert.deepEqual(await setProjectAutoTicket(pm,"L","p1",{revision:4,autoTicket:false},deps(f)),{linkId:"L",revision:5,projectId:"p1",autoTicket:false,withdrawn:1,candidates:0});
  assert.deepEqual([f.s.tickets.map(t=>t.id),f.s.jobs.map(j=>[j.sequence_no,j.state])],[["02","03"],[[6,"uncertain"]]]);
  assert.deepEqual(f.s.audits.map(a=>[a.action,a.details.autoTicket,a.details.withdrawnCreates]),[["hubspot.project.auto_ticket",true,0],["hubspot.project.auto_ticket",false,1]]);
  // Rights and versions as for taking off; turning it on needs the switch, turning it off does not.
  await assert.rejects(setProjectAutoTicket(stranger,"L","p2",{revision:5,autoTicket:false},deps(f)),{status:404});
  await assert.rejects(setProjectAutoTicket(pm,"L","p2",{revision:4,autoTicket:false},deps(f)),{status:409,code:"HUBSPOT_CONFLICT"});
  await assert.rejects(setProjectAutoTicket(pm,"L","p2",{revision:5,autoTicket:"no"},deps(f)),{status:422});
  await assert.rejects(setProjectAutoTicket(pm,"L","p1",{revision:5,autoTicket:true,confirmedCandidates:0},deps(f,project(),{sharedBindingEnabled:false})),{status:409,code:"HUBSPOT_BINDING_DISABLED"});
  assert.equal((await setProjectAutoTicket(pm,"L","p2",{revision:5,autoTicket:false},deps(f,project(),{sharedBindingEnabled:false}))).autoTicket,false);
});

test("the refusal names what it is about",()=>{
  const error=new HubSpotBindRefused("refused","HUBSPOT_BIND_REFUSED",[{projectId:"p1",code:"ALREADY_LINKED"}]);
  assert.deepEqual([error.status,error.code,error.rejected,error.reasons],[409,"HUBSPOT_BIND_REFUSED",[{projectId:"p1",code:"ALREADY_LINKED"}],[]]);
});

// --- Reads: candidates, taking a Project in by its ID, the list and the detail (design §10) ---
const snapshot=(external:string,company:string|null,overrides:Record<string,string|null>={},tickets:string[]=[])=>
  JSON.stringify(safeProject(project({hs_name:"Project "+external,...overrides},{id:external,primaryCompanyId:company,ticketIds:tickets})));
const sales={email:"sales",role:"client" as const,guards:[]} as never;

test("candidates for a customer: its shared Projects, and unlinked ones whose company is its own or is confirmed by the PM",async()=>{
  const open=(id:string,external:string,company:string|null,overrides:Record<string,string|null>={})=>unlinked({id,external_project_id:external,raw_snapshot_json:snapshot(external,company,overrides)});
  const f=fakeDb({links:[
    open("U1","6101","22"),open("U2","6102","77"),open("U3","6103","40"),open("U4","6104","30"),open("U5","6105",null),
    open("U6","6106","22",{hs_pipeline_stage:hubspotProjectStageIds["On Hold"]}),
    shared({id:"S1",external_project_id:"6001",raw_snapshot_json:snapshot("6001","22")}),
    shared({id:"S2",external_project_id:"6002",raw_snapshot_json:snapshot("6002","22"),sync_state:"pending_review"}),
    shared({id:"S3",external_project_id:"6003",raw_snapshot_json:snapshot("6003","30"),client_id:"other",confirmed_company_id:"30"}),
    unlinked({id:"X1",external_project_id:"6201",sync_state:"history_only"}),unlinked({id:"X2",external_project_id:"6202",project_id:"p9",client_id:"client",sync_state:"synced"}),
  ],bindings:[binding("p1",{project_link_id:"S1"}),binding("p2",{project_link_id:"S1"})]});
  const result=await projectCandidates(pm,{clientId:"client"},deps(f));
  // Another customer's company (U4), no company (U5), another customer's shared Project (S3) and a Project that is not in
  // Planning, Execution or Review (U6, R1.2) are not offered. One that waits for a review is listed last, as not selectable.
  assert.deepEqual(result.candidates.map(c=>[c.id,c.binding,c.bindingCount,c.needsCompanyConfirmation,c.blocked]),[
    ["S1","shared",2,false,null],["U1","unlinked",0,false,null],["U2","unlinked",0,true,null],["U3","unlinked",0,true,null],["S2","shared",0,false,"on_hold"]]);
  assert.equal(result.truncated,false);
  assert.deepEqual([result.candidates[0].externalProjectId,result.candidates[0].name,result.candidates[0].stage,result.candidates[0].companyId,result.candidates[0].clientId,result.candidates[0].revision],
    ["6001","Project 6001","Execution","22","client",3]);
  // A Project ID or part of a name narrows the list.
  assert.deepEqual((await projectCandidates(pm,{clientId:"client",q:"6102"},deps(f))).candidates.map(c=>c.id),["U2"]);
  assert.deepEqual((await projectCandidates(pm,{clientId:"client",q:" PROJECT 600 "},deps(f))).candidates.map(c=>c.id),["S1","S2"]);
  // Who may ask, and for which customer.
  await assert.rejects(projectCandidates(sales,{clientId:"client"},deps(f)),{status:403});
  await assert.rejects(projectCandidates(pm,{clientId:"gone"},deps(f)),{status:404});
  await assert.rejects(projectCandidates(pm,{clientId:"client"},deps(fakeDb({locks:["customer:client"]}))),{status:404});
  for(const query of [{},{clientId:7},{clientId:"client",q:7},{clientId:"client",q:"x".repeat(101)}]) await assert.rejects(projectCandidates(pm,query as never,deps(f)),{status:422});
  // HubSpot switched off, or Ticket intake: nothing to offer.
  assert.deepEqual(await projectCandidates(pm,{clientId:"client"},deps(fakeDb({links:f.s.links,mode:"off"}))),{candidates:[],truncated:false});
  assert.deepEqual(await projectCandidates(pm,{clientId:"client"},deps(f,project(),{intakeUnit:"ticket"})),{candidates:[],truncated:false});
});

// Round 7A (T7A.4, design §11.4).
test("candidates: an unlinked Project lists the Tickets it already has (at most 50); a hidden name is found by ID only",async()=>{
  const many=Array.from({length:60},(_,i)=>String(8000+i));
  const f=fakeDb({links:[
    unlinked({id:"U1",external_project_id:"6101",raw_snapshot_json:snapshot("6101","22",{},["9101","9102"])}),
    unlinked({id:"U2",external_project_id:"6102",raw_snapshot_json:snapshot("6102","22",{},many)}),
    shared({id:"S1",external_project_id:"6001",raw_snapshot_json:snapshot("6001","22",{},["9001","9002"])}),
    shared({id:"S2",external_project_id:"6002",raw_snapshot_json:snapshot("6002","22",{},["9003"]),sync_state:"pending_review",intake_flags_json:'["ownership_changed"]'}),
  ]});
  const byId=new Map((await projectCandidates(pm,{clientId:"client"},deps(f))).candidates.map(c=>[c.id,c]));
  assert.deepEqual(byId.get("U1")?.ticketIds,["9101","9102"]);
  assert.deepEqual([byId.get("U2")?.ticketCount,byId.get("U2")?.ticketIds?.length,byId.get("U2")?.ticketIds?.[49]],[60,50,"8049"]);
  // A linked Project's Tickets are sorted by who may see them on its own page; the candidate only counts them.
  assert.deepEqual([byId.get("S1")?.ticketCount,"ticketIds" in byId.get("S1")!],[2,false]);
  assert.deepEqual([byId.get("S2")?.name,byId.get("S2")?.ticketCount,"ticketIds" in byId.get("S2")!,byId.get("S2")?.blocked],[null,0,false,"on_hold"]);
  assert.deepEqual((await projectCandidates(pm,{clientId:"client",q:"project 6002"},deps(f))).candidates.map(c=>c.id),[],"a hidden name does not find the Project");
  assert.deepEqual((await projectCandidates(pm,{clientId:"client",q:"6002"},deps(f))).candidates.map(c=>c.id),["S2"]);
  assert.deepEqual((await projectCandidates(pm,{clientId:"client",q:"project 6001"},deps(f))).candidates.map(c=>c.id),["S1"]);
});


test("a HubSpot Project is taken into the ledger by its ID: read once, recorded unlinked, never twice",async()=>{
  const f=fakeDb(),d=deps(f,project({hs_name:"By ID",createdate:"2020-01-01T00:00:00Z"},{id:"7001"}),{projectIntakeSince:Date.parse("2026-12-01T00:00:00Z")});
  // Older than the go-live cut-off: the cut-off bounds what the sync discovers by itself, not what a PM names.
  const result=await ingestProjectById(pm,{externalProjectId:"7001"},d);
  assert.deepEqual([result.created,result.project.externalProjectId,result.project.binding,result.project.name,result.project.companyId,result.project.revision],[true,"7001","unlinked","By ID","22",1]);
  assert.deepEqual(f.s.links.map(l=>[l.id,l.origin,l.binding_model,l.sync_state,l.client_id,l.request_id,l.project_id]),[[result.linkId,"hubspot","exclusive","staging",null,null,null]]);
  assert.deepEqual(f.s.audits.map(a=>[a.action,a.subject,a.details]),[["hubspot.project.ingest",result.linkId,{externalProjectId:"7001"}]]);
  // Asked again: the row that is there, and HubSpot is not read a second time.
  const again=await ingestProjectById(pm,{externalProjectId:"7001"},d);
  assert.deepEqual([again.created,again.linkId,d.calls,f.s.links.length],[false,result.linkId,["7001"],1]);
  // A Project that was set aside is found, not recorded again (the page offers to restore it).
  const aside=fakeDb({links:[unlinked({external_project_id:"7001",sync_state:"history_only",intake_flags_json:'["dismissed_in_aigc"]'})]});
  assert.deepEqual([(await ingestProjectById(pm,{externalProjectId:"7001"},deps(aside))).project.syncState,aside.s.writes],["history_only",[]]);
});

test("a Project that could not be linked is not taken in, and the reason is said",async()=>{
  const cases:[string,HubSpotProject|(()=>Promise<HubSpotProject>),string[]][]=[
    ["archived",project({},{id:"7001",archived:true,primaryCompanyId:null}),["archived"]],
    ["another pipeline",project({hs_pipeline:"2504432326"},{id:"7001"}),["pipeline"]],
    ["completed",project({hs_pipeline_stage:hubspotProjectStageIds.Completed},{id:"7001"}),["stage"]],
    ["created by AIGC",project({aigc_project_id:"deseret-1"},{id:"7001"}),["aigc_created"]],
    ["no Primary company",project({},{id:"7001",primaryCompanyId:null}),["company"]],
    ["not in HubSpot",()=>Promise.reject(Object.assign(Error("gone"),{status:404,projectMissing:true})),["missing"]],
  ];
  for(const [name,live,reasons] of cases) {
    const f=fakeDb();
    assert.deepEqual(await refusal(ingestProjectById(pm,{externalProjectId:"7001"},deps(f,live))),{status:409,code:"HUBSPOT_BIND_PROJECT_INELIGIBLE",rejected:[],reasons},name);
    assert.deepEqual([f.s.writes,f.s.links],[[],[]],name);
  }
  // Outside the UAT list of Project IDs: refused before HubSpot is read.
  const scoped=fakeDb(),d=deps(scoped,project({},{id:"7001"}),{intakeProjectAllowlist:["5001"]});
  await assert.rejects(ingestProjectById(pm,{externalProjectId:"7001"},d),{status:409,code:"HUBSPOT_OUT_OF_SCOPE"});
  assert.deepEqual([d.calls,scoped.s.writes],[[],[]]);
  // HubSpot unreachable, the switch off, request mode, HubSpot off, a malformed ID, Sales.
  await assert.rejects(ingestProjectById(pm,{externalProjectId:"7001"},deps(fakeDb(),()=>Promise.reject(Error("timeout")))),{status:503,code:"HUBSPOT_UNAVAILABLE"});
  await assert.rejects(ingestProjectById(pm,{externalProjectId:"7001"},deps(fakeDb(),project(),{sharedBindingEnabled:false})),{status:409,code:"HUBSPOT_BINDING_DISABLED"});
  await assert.rejects(ingestProjectById(pm,{externalProjectId:"7001"},deps(fakeDb(),project(),{projectIntakeMode:"request"})),{status:409,code:"HUBSPOT_BINDING_DISABLED"});
  await assert.rejects(ingestProjectById(pm,{externalProjectId:"7001"},deps(fakeDb({mode:"off"}))),{status:503,code:"HUBSPOT_UNAVAILABLE"});
  for(const input of [{},{externalProjectId:7001},{externalProjectId:"07001"},{externalProjectId:"7001",extra:1}]) await assert.rejects(ingestProjectById(pm,input as never,deps(fakeDb())),{status:422});
  await assert.rejects(ingestProjectById(sales,{externalProjectId:"7001"},deps(fakeDb())),{status:403});
});

test("the detail lists the AIGC projects the account manages, counts the others, and sorts the Tickets into three groups",async()=>{
  const state=():Partial<State>=>({
    links:[shared({raw_snapshot_json:snapshot("5001","22",{},["9001","9002","9003","9004","9005","9006"]),baseline_ticket_ids:'["9001","9002","9099"]'}),
      unlinked({id:"M",external_project_id:"5002",project_id:"p8",client_id:"client",sync_state:"synced",raw_snapshot_json:snapshot("5002","22")}),
      unlinked({id:"N",external_project_id:"5003",project_id:"p9",client_id:"client",sync_state:"synced",raw_snapshot_json:snapshot("5003","22")})],
    bindings:[binding("p1"),binding("p2",{auto_ticket:0}),binding("p3")],
    projects:[local("p1"),local("p2"),local("p3",{project_owner_email:"other@example.test"}),local("p8"),local("p9",{project_owner_email:"other@example.test"})],
    languages:[{project_id:"p1",status:"进行中"},{project_id:"p1",status:"已交付"},{id:"lp-03",project_id:"p1",status:"已终止"},{id:"lp-04",project_id:"p3",status:"已终止"}],
    // 9003 is p1's; 9005 is the same Ticket under a merged ID; 9004 is a Ticket of another PM's project.
    tickets:[ticket("03","p1"),ticket("04","p3"),ticket("05","p2",{external_object_id:null})],aliases:[{link_id:"03",external_object_id:"9003"},{link_id:"03",external_object_id:"9005"}]});
  const f=fakeDb(state()),detail=await hubspotProjectDetail(pm,"L",deps(f));
  assert.deepEqual([detail.project.id,detail.project.externalProjectId,detail.project.name,detail.project.binding,detail.project.clientId,detail.project.companyId,detail.project.revision],
    ["L","5001","Project 5001","shared","client","22",3]);
  assert.deepEqual([detail.bindingModel,detail.bindingCount,detail.hiddenBindingCount],["shared",3,1]);
  assert.deepEqual(detail.visibleBindings,[
    {projectId:"p1",name:"Episode p1",status:"进行中",autoTicket:true,revision:1,boundAt:time,languageCount:2,deliveredCount:1,ticketCount:1,terminatedOpenTickets:1,remoteTicketsRemain:true,ticketCandidates:1,unbindBlocked:"HAS_TICKETS"},
    {projectId:"p2",name:"Episode p2",status:"进行中",autoTicket:false,revision:1,boundAt:time,languageCount:0,deliveredCount:0,ticketCount:0,terminatedOpenTickets:0,remoteTicketsRemain:false,ticketCandidates:0,unbindBlocked:null}]);
  // The Ticket of the other PM's project is counted as linked and not shown; a baseline Ticket HubSpot no longer lists is left out.
  assert.deepEqual(detail.ticketSummary,{total:6,linked:3,elsewhere:0,baseline:2,added:1,released:0,unsettled:false,baselineTicketIds:["9001","9002"],addedTicketIds:["9006"]});
  assert.deepEqual(detail.tickets,[{ticketId:"9003",projectId:"p1",languageProjectId:"lp-03",syncState:"synced"}]);
  assert.deepEqual([detail.actions,detail.bindBlocked,f.s.writes],[["bind"],null,[]]);
  // Why nothing can be linked right now.
  assert.deepEqual([(await hubspotProjectDetail(pm,"L",deps(f,project(),{sharedBindingEnabled:false}))).actions,(await hubspotProjectDetail(pm,"L",deps(f,project(),{sharedBindingEnabled:false}))).bindBlocked],[[],"HUBSPOT_BINDING_DISABLED"]);
  f.s.links[0].sync_state="pending_review";
  assert.deepEqual([(await hubspotProjectDetail(pm,"L",deps(f))).actions,(await hubspotProjectDetail(pm,"L",deps(f))).bindBlocked],[[],"HUBSPOT_PROJECT_ON_HOLD"]);
  // After a change of company nobody reviewed, what HubSpot says is left out; the linked projects stay listed.
  f.s.links[0].intake_flags_json='["ownership_changed"]';
  const hiddenRemote=await hubspotProjectDetail(pm,"L",deps(f));
  assert.deepEqual([hiddenRemote.project.name,hiddenRemote.project.companyId,hiddenRemote.project.ticketCount,hiddenRemote.ticketSummary,hiddenRemote.tickets,hiddenRemote.visibleBindings.length],
    [null,null,0,{total:0,linked:0,elsewhere:0,baseline:0,added:0,released:0,unsettled:false,baselineTicketIds:[],addedTicketIds:[]},[],2]);
  // One-to-one links: the PM's own is shown without a list of links; another PM's does not exist for this account.
  const own=await hubspotProjectDetail(pm,"M",deps(f));
  assert.deepEqual([own.bindingModel,own.project.binding,own.bindingCount,own.visibleBindings,own.actions,own.bindBlocked],["exclusive","exclusive",0,[],[],"linked_one_to_one"]);
  await assert.rejects(hubspotProjectDetail(pm,"N",deps(f)),{status:404});
  await assert.rejects(hubspotProjectDetail(pm,"nope",deps(f)),{status:404});
  await assert.rejects(hubspotProjectDetail(sales,"L",deps(f)),{status:403});
  await assert.rejects(hubspotProjectDetail(pm,"L",deps(fakeDb({...state(),locks:["customer:client"]}))),{status:404});
  await assert.rejects(hubspotProjectDetail(pm,"L",deps(fakeDb({...state(),mode:"off"}))),{status:404});
});

test("detail supplies review changes beyond the staged queue but never a held company's snapshot",async()=>{
  const conflict=JSON.stringify({base:{properties:{hs_name:"Old"}},remote:{properties:{hs_name:"New",extra:"private"}}});
  const f=fakeDb({links:[unlinked({sync_state:"pending_review",intake_flags_json:'["legacy_ticket_intake"]',conflict_snapshot_json:conflict})]});
  const detail=await hubspotProjectDetail(pm,"L",deps(f));
  assert.deepEqual(detail.reviewChanges,[{field:"hs_name",before:"Old",after:"New"}]);
  assert.ok(!JSON.stringify(detail).includes("private"));
  f.s.links[0].intake_flags_json='["ownership_changed"]';
  assert.equal((await hubspotProjectDetail(pm,"L",deps(f))).reviewChanges,undefined);
});

test("a held shared snapshot cannot be used to release a ticket",async()=>{
  const f=fakeDb({links:[shared({intake_flags_json:'["remote_ticket_overflow"]'})],bindings:[binding("p1")],projects:[local("p1")]});
  await assert.rejects(releaseExistingTickets(pm,"L",{revision:3},f.db),{status:409});
  assert.deepEqual(f.s.writes,[]);
});

test("the list counts a direct project, but not a request, as one AIGC project",async()=>{
  const f=fakeDb({listRows:[unlinked({project_id:"p1",binding_count:0}),unlinked({request_id:"r1",binding_count:0})]});
  assert.deepEqual((await hubspotProjectList(pm,{view:"linked"},deps(f))).rows.map(row=>row.bindingCount),[1,0]);
});

test("a missing ticket snapshot is not proof of a missing AIGC origin key",async()=>{
  const f=fakeDb({listRows:[shared({ticket_stats:'{"closed":0,"known":0,"created":0,"nonAigc":0}'})]});
  const {rows}=await hubspotProjectList(pm,{view:"linked"},deps(f));
  assert.equal(rows[0].nonAigcCount,0);
  for(const statement of [psql.P91,psql.P92,psql.P93])assert.match(statement,/properties\.aigc_origin_key/);
});

test("ticket counts collate JSON strings before comparing them with MySQL connection literals",()=>{
  for(const [id,statement] of Object.entries({P91:psql.P91,P92:psql.P92,P93:psql.P93,P95:psql.P95})){
    const counts=statement.split(" AS ticket_stats,")[0];
    const values=counts.match(/JSON_(?:TYPE|UNQUOTE)\s*\(\s*JSON_EXTRACT\([^)]*\)\s*\)(?:\s+COLLATE\s+\w+)?/gi);
    assert.ok(values,id);
    for(const value of values)assert.match(value,/\sCOLLATE\s+utf8mb4_0900_bin$/i,id+" "+value);
  }
});

test("ledger page reads sync coverage, customer match and ticket counts without returning snapshots",async()=>{
  const f=fakeDb({links:[unlinked()],listRows:[shared({ticket_stats:'{"closed":1,"known":1,"nonAigc":1}'})]});
  const detail=await hubspotProjectDetail(pm,"L",deps(f)), list=await hubspotProjectList(pm,{view:"linked"},deps(f));
  assert.deepEqual([detail.portalId,detail.project.matchedClientId,detail.syncedThroughMs],["700","client",null]);
  assert.deepEqual([list.rows[0].closedTicketCount,list.rows[0].knownTicketCount,list.rows[0].nonAigcCount],[1,1,1]);
  assert.ok(!JSON.stringify(list).includes("raw_snapshot"));
});

test("PMs can distinguish a saved automatic-ticket preference from globally paused creates",async()=>{
  const f=fakeDb({links:[shared()],bindings:[binding("p1")],projects:[local("p1")]});
  const detail=await hubspotProjectDetail(pm,"L",deps(f,project(),{sharedTicketEnabled:false}));
  assert.equal(Reflect.get(detail.project,"sharedTicketsPaused"),true);
});

test("P91–P93 expand tickets from a local base row, never the outer derived table",()=>{
  for(const statement of [psql.P91,psql.P92,psql.P93]){
    const stats=statement.split(" AS ticket_stats,")[0].replace(/\s+/g," ");
    assert.match(stats,/FROM hubspot_project_links b CROSS JOIN JSON_TABLE\(b\.raw_snapshot_json,/);
    assert.match(stats,/JSON_ARRAY\(b\.connection_id,'ticket',jt\.ticket_id\)/);
    assert.match(stats,/WHERE b\.id=l\.id\)$/);
    assert.doesNotMatch(stats,/JSON_TABLE\(\s*l\./i);
  }
});
test("counts use visible stages only and require a visible completion to clear a terminated ticket warning",()=>{
  assert.match(psql.P95,/ownership_changed/);
  assert.match(psql.P95,/OR COALESCE\(JSON_UNQUOTE/);
  for(const statement of [psql.P91,psql.P92,psql.P93]){
    assert.match(statement,/'closed',COUNT\(CASE WHEN NOT JSON_CONTAINS\(o.intake_flags_json/);
    assert.match(statement,/'known',COUNT\(CASE WHEN NOT JSON_CONTAINS\(o.intake_flags_json/);
    assert.doesNotMatch(statement,/o.id=a.link_id AND NOT JSON_CONTAINS/);
  }
});

test("both unlinked lists search the mapped customer as well as the snapshot company, hiding held companies",async()=>{
  for(const statement of [psql.P92,psql.P93]){
    assert.match(statement,/hubspot_company_clients/);
    assert.match(statement,/primaryCompanyName/);
    assert.match(statement,/ownership_changed/);
    assert.match(statement,/LOWER\(l\.client_name\)/);
  }
  const f=fakeDb({listRows:[shared({intake_flags_json:'["ownership_changed"]',ticket_stats:'{"closed":1,"known":1,"created":1}'})]});
  const {rows}=await hubspotProjectList(pm,{view:"linked"},deps(f));
  assert.equal(rows[0].closedTicketCount,undefined);
});

test("the list asks for one view, one page and one search, and says whether another page follows",async()=>{
  const rows=Array.from({length:51},(_,i)=>({...shared({id:"R"+String(i).padStart(2,"0"),external_project_id:String(8000+i),raw_snapshot_json:snapshot(String(8000+i),"22",{},["1","2"])}),client_name:"Clinic",binding_count:3,own_count:1}));
  const f=fakeDb({listRows:rows,counts:{linked:"60",unlinked:"3",dismissed:"1"}});
  const first=await hubspotProjectList(pm,{view:"linked"},deps(f));
  assert.deepEqual([first.view,first.page,first.pageSize,first.hasMore,first.rows.length,first.counts,first.bindingEnabled],["linked",1,50,true,50,{linked:60,unlinked:3,dismissed:1,views:{all:63,linked:60,unlinked:3,dismissed:1},stages:{all:60,active:0,completed:0},ready:0},true]);
  assert.deepEqual(first.rows[0],{id:"R00",externalProjectId:"8000",name:"Project 8000",stage:"Execution",serviceType:null,dueDate:"2026-12-20T00:00:00Z",ownerEmail:null,companyId:"22",companyName:null,
    clientId:"client",clientName:"Clinic",binding:"shared",aigcCreated:false,bindingCount:3,ownBindingCount:1,ticketCount:2,syncState:"synced",flags:[],revision:3,remoteModifiedMs:Date.parse(modified)});
  // Linked view: Projects AIGC made for Deseret only on request; own count and one-to-one links by this account.
  assert.deepEqual(f.s.listAsked[0],[psql.P91,["pm@example.test","conn","0","pm@example.test","","","","","all","all","0"]]);
  f.s.listRows=rows.slice(0,2);
  const second=await hubspotProjectList(pm,{view:"linked",q:" Clinic ",page:"3",deseret:"1"},deps(f,project(),{sharedBindingEnabled:false}));
  assert.deepEqual([second.page,second.hasMore,second.rows.length,second.bindingEnabled],[3,false,2,false]);
  assert.deepEqual(f.s.listAsked[1],[psql.P91,["pm@example.test","conn","1","pm@example.test","Clinic","Clinic","clinic","clinic","all","all","100"]]);
  await hubspotProjectList(pm,{view:"unlinked",q:"8001",page:2},deps(f));
  await hubspotProjectList(pm,{view:"dismissed"},deps(f));
  assert.deepEqual(f.s.listAsked.slice(2),[[psql.P92,["conn","8001","8001","8001","all","all","0",hubspotProjectPipelineId,"50"]],[psql.P93,["conn","","","","all","all","0"]]]);
  for(const query of [{view:"everything"},{stage:"done"},{ready:"1"},{view:"linked",ready:"1"},{view:"unlinked",ready:"yes"},{page:0},{page:"1.5"},{page:"x"},{q:"x".repeat(101)},{q:5},{deseret:"yes"}]) await assert.rejects(hubspotProjectList(pm,query as never,deps(f)),{status:422});
  await assert.rejects(hubspotProjectList(sales,{},deps(f)),{status:403});
  const off=await hubspotProjectList(pm,{},deps(fakeDb({listRows:rows,mode:"off"})));
  assert.deepEqual([off.view,off.rows,off.counts,off.hasMore],["all",[],{linked:0,unlinked:0,dismissed:0,views:{all:0,linked:0,unlinked:0,dismissed:0},stages:{all:0,active:0,completed:0},ready:0},false]);
});

// Round 10 (design §11.12.1–2): the "All" view, the stage filter and the two layers of counts.
const listCounts={linked:"5",linked_active:"3",linked_completed:"1",unlinked:"4",unlinked_active:"4",unlinked_completed:"0",ready:"2",dismissed:"1",dismissed_active:"0",dismissed_completed:"1"};
test("the All view chooses its page by ID over linked and unlinked rows, keeps that order, and reads only those rows",async()=>{
  const row=(id:string,linked:boolean)=>({...(linked ? shared({id,external_project_id:"8"+id}) : unlinked({id,external_project_id:"8"+id})),client_name:linked ? "Clinic" : null,binding_count:linked ? 2 : 0,own_count:linked ? 1 : 0});
  const f=fakeDb({listRows:[row("A",true),row("B",false),row("C",true),row("D",false)],counts:listCounts});
  const all=await hubspotProjectList(pm,{stage:"active",q:" Clinic "},deps(f));
  assert.deepEqual([all.view,all.stage,all.ready,all.hasMore],["all","active",false,false]);
  // P117 and P118 answer in another order; the page keeps the order P116 chose.
  assert.deepEqual(all.rows.map(r=>[r.id,r.binding]),[["A","shared"],["B","unlinked"],["C","shared"],["D","unlinked"]]);
  assert.deepEqual(f.s.listAsked.map(([statement,args])=>[statement===psql.P116 ? "P116" : statement===psql.P117 ? "P117" : "P118",args]),[
    ["P116",["conn","0","pm@example.test","Clinic","Clinic","clinic","clinic","active","active","conn","Clinic","Clinic","clinic","active","active","0"]],
    ["P117",["pm@example.test","conn","0","pm@example.test",'["A","C"]']],["P118",["conn",'["B","D"]']]]);
  // Counts: of each view, and of each stage within the view asked for; neither the search nor the stage changes them.
  assert.deepEqual(all.counts,{linked:5,unlinked:4,dismissed:1,views:{all:9,linked:5,unlinked:4,dismissed:1},stages:{all:9,active:7,completed:1},ready:2});
  assert.deepEqual((await hubspotProjectList(pm,{view:"linked"},deps(f))).counts.stages,{all:5,active:3,completed:1});
  assert.deepEqual((await hubspotProjectList(pm,{view:"dismissed",stage:"completed"},deps(f))).counts.stages,{all:1,active:0,completed:1});
  // What could be linked is not offered while linking is switched off.
  assert.equal((await hubspotProjectList(pm,{},deps(f,project(),{sharedBindingEnabled:false}))).counts.ready,0);
  const disabled=await hubspotProjectList(pm,{view:"unlinked",ready:"1"},deps(f,project(),{sharedBindingEnabled:false}));
  assert.deepEqual([disabled.counts.ready,disabled.counts.unlinked,disabled.rows,disabled.hasMore],[0,4,[],false]);
  // The unlinked view asks for the Projects that could be linked now with the same condition as the count.
  f.s.listAsked=[];
  await hubspotProjectList(pm,{view:"unlinked",ready:"1"},deps(f));
  assert.deepEqual(f.s.listAsked[0],[psql.P92,["conn","","","","all","all","1",hubspotProjectPipelineId,"0"]]);
  // 51 rows chosen: 50 shown, and another page follows; nothing is read for the 51st.
  const many=Array.from({length:51},(_,i)=>row("R"+String(i).padStart(2,"0"),i%2===0));
  const g=fakeDb({listRows:many,counts:listCounts}),page=await hubspotProjectList(pm,{},deps(g));
  assert.deepEqual([page.rows.length,page.hasMore],[50,true]);
  assert.ok(!g.s.listAsked.slice(1).some(([,args])=>String(args.at(-1)).includes("R50")));
});

test("the stage of a Project whose company changed is not filtered or counted by, and what could be linked is decided as the selector does",()=>{
  const hiddenStage="IF(JSON_CONTAINS(l.intake_flags_json,'\"ownership_changed\"'),NULL,JSON_UNQUOTE(JSON_EXTRACT(l.raw_snapshot_json,'$.properties.hs_pipeline_stage')) COLLATE utf8mb4_0900_bin)";
  for(const [id,statement] of Object.entries({P91:psql.P91,P92:psql.P92,P93:psql.P93,P94:psql.P94,P116:psql.P116})) {
    assert.ok(statement.includes(hiddenStage),id);
    // No other reading of the Project's stage.
    assert.equal(statement.split("l.raw_snapshot_json,'$.properties.hs_pipeline_stage'").length-1,statement.split(hiddenStage).length-1,id);
  }
  // One condition for the count and the filter: not on hold, not over the Ticket limit, an AIGC business line, the
  // Project pipeline, not made by AIGC, a primary company.
  const ready=psql.P92.slice(psql.P92.indexOf("(?='0' OR ")+10,psql.P92.lastIndexOf(") ORDER BY"));
  assert.ok(psql.P94.includes("COUNT(CASE WHEN "+ready+" THEN 1 END) AS ready"));
  for(const part of ["l.sync_state='staging'","remote_ticket_overflow","'$.properties.hs_pipeline')) COLLATE utf8mb4_0900_bin=?","IN ('AIGC','AEO / GEO')","$.properties.aigc_project_id","$.primaryCompanyId"])
    assert.ok(ready.includes(part),part);
  for(const statement of [psql.P92,psql.P94]){
    assert.match(statement,/m\.company_id IS NULL OR c\.id IS NOT NULL/);
    assert.match(statement,/c\.deleted_at IS NULL AND c\.status<>'Disabled'/);
    assert.match(statement,/CONCAT\('customer:',c\.id\)/);
  }
  assert.ok(ready.includes("l.mapping_available"));
  // The All view: the page is chosen before anything is counted for its rows, which are then read from a base row each.
  const chooser=psql.P116.slice(0,psql.P116.indexOf(") u ORDER BY"));
  assert.doesNotMatch(chooser,/ticket_stats|JSON_TABLE/);
  for(const statement of [psql.P117,psql.P118]) assert.match(statement.replace(/\s+/g," "),/FROM hubspot_project_links b CROSS JOIN JSON_TABLE\(b\.raw_snapshot_json,/);
});

test("the expanded row lists the account's projects first, other PMs' read only by name, and nothing of their Tickets",async()=>{
  const state=():Partial<State>=>({links:[shared(),unlinked({id:"M",external_project_id:"5002",project_id:"p8",client_id:"client",sync_state:"synced"}),
      unlinked({id:"N",external_project_id:"5003",project_id:"p9",client_id:"client",sync_state:"synced"}),unlinked({id:"U",external_project_id:"5004"}),
      unlinked({id:"Q",external_project_id:"5005",request_id:"r1",client_id:"client",sync_state:"synced"})],
    bindings:[binding("p1"),binding("p3"),binding("p4"),binding("p5"),binding("p2")],
    projects:[local("p1",{name:"Zeta"}),local("p2",{name:"Alpha"}),local("p3",{name:"Beta",project_owner_email:"other@example.test"}),local("p4",{name:"Gamma",project_owner_email:"gone@example.test"}),
      local("p5",{project_owner_email:"other@example.test"}),local("p8"),local("p9",{project_owner_email:"other@example.test"})],
    requests:[{id:"r1",client_id:"client",pm_email:null,sales_email:"sales"}],
    languages:[{project_id:"p3",status:"进行中"},{project_id:"p3",status:"已交付"},{project_id:"p3",status:"已终止"}],videos:[{project_id:"p3"},{project_id:"p3"},{project_id:"p1"}],
    owners:{"other@example.test":"Olivia","pm@example.test":"Pat"},locks:["project:p5"]});
  const f=fakeDb(state()),summary=await projectBindingSummaries(pm,"L",deps(f));
  assert.deepEqual(summary,{linkId:"L",lockedCount:1,total:4,truncated:false,
    mine:[{projectId:"p2",name:"Alpha",status:"进行中",videoCount:0,languageCount:0,deliveredCount:0},{projectId:"p1",name:"Zeta",status:"进行中",videoCount:1,languageCount:0,deliveredCount:0}],
    others:[{projectId:"p3",name:"Beta",status:"进行中",videoCount:2,languageCount:2,deliveredCount:1,ownerName:"Olivia"},
      {projectId:"p4",name:"Gamma",status:"进行中",videoCount:0,languageCount:0,deliveredCount:0,ownerName:null}]});
  // Never an e-mail, a switch, a revision or anything about Tickets.
  assert.doesNotMatch(JSON.stringify(summary),/@|autoTicket|auto_ticket|revision|ticket/i);
  // Q16 (2026-12-17): a PM with no project on the Project sees the projects of every PM on it.
  const third={email:"third@example.test",role:"project" as const,guards:[]} as never;
  const theirs=await projectBindingSummaries(third,"L",deps(f));
  assert.deepEqual([theirs.mine,theirs.others.map(o=>[o.projectId,o.ownerName])],[[],[["p2","Pat"],["p3","Olivia"],["p4",null],["p1","Pat"]]]);
  f.s.owners["other@example.test"]="  display@example.test ";
  assert.equal((await projectBindingSummaries(pm,"L",deps(f))).others[0].ownerName,null);
  assert.equal((await hubspotProjectDetail(pm,"L",deps(f))).otherBindings?.[0].ownerName,null);
  // One-to-one: the PM's own shows that one project; another PM's does not exist for this account. A request or nothing: none.
  assert.deepEqual((await projectBindingSummaries(pm,"M",deps(f))).mine.map(m=>m.projectId),["p8"]);
  await assert.rejects(projectBindingSummaries(pm,"N",deps(f)),{status:404});
  assert.deepEqual(await projectBindingSummaries(pm,"U",deps(f)),{linkId:"U",mine:[],others:[],lockedCount:0,total:0,truncated:false});
  assert.deepEqual(await projectBindingSummaries(pm,"Q",deps(f)),{linkId:"Q",mine:[],others:[],lockedCount:0,total:0,truncated:false});
  // Who may ask is who may open the detail.
  await assert.rejects(projectBindingSummaries(sales,"L",deps(f)),{status:403});
  await assert.rejects(projectBindingSummaries(pm,"nope",deps(f)),{status:404});
  await assert.rejects(projectBindingSummaries(pm,"L",deps(fakeDb({...state(),locks:["customer:client"]}))),{status:404});
  await assert.rejects(projectBindingSummaries(pm,"L",deps(fakeDb({...state(),mode:"off"}))),{status:404});
  assert.deepEqual(f.s.writes,[]);
  // At most 200, the account's own first.
  const crowd=fakeDb({links:[shared()],bindings:Array.from({length:202},(_,i)=>binding("x"+String(i).padStart(3,"0"))),
    projects:Array.from({length:202},(_,i)=>local("x"+String(i).padStart(3,"0"),{project_owner_email:i===201 ? "pm@example.test" : "other@example.test"}))});
  const capped=await projectBindingSummaries(pm,"L",deps(crowd));
  assert.deepEqual([capped.mine.length,capped.others.length,capped.total,capped.truncated,capped.mine[0].projectId],[1,199,202,true,"x201"]);
});

// 2026-12-18 (Louie, Codex + Gemini review): before its first link, a Project lists the Tickets that belong to nobody.
test("a Project not linked yet lists its Tickets of nobody, by title, and only counts the others",async()=>{
  const snap=(subject:string,company:string|null="22",projectIds:string[]=["5001"])=>JSON.stringify({primaryCompanyId:company,properties:{subject,hs_pipeline_stage:hubspotStageIds["In Progress"]},projectIds});
  const free=(id:string,external:string,extra:Row={})=>ticket(id,"",{sync_state:"staging",client_id:null,project_id:null,language_project_id:null,external_object_id:external,raw_snapshot_json:snap("Ticket "+external),...extra});
  const state=(company:string|null="22"):Partial<State>=>({links:[unlinked({raw_snapshot_json:snapshot("5001",company,{},["9001","9002","9003","9004","9005"])})],
    tickets:[free("t1","9001"),ticket("t2","p9",{external_object_id:"9002"}),free("t3","9003",{raw_snapshot_json:snap("Other company","33")}),
      free("t4","9004",{client_id:"client"}),free("t5","9005",{client_id:"other"})],
    projects:[local("p9",{project_owner_email:"other@example.test"})],
    aliases:[1,2,3,4,5].map(i=>({link_id:"t"+i,external_object_id:String(9000+i)}))});
  const detail=await hubspotProjectDetail(pm,"L",deps(fakeDb(state())));
  // 9002 is another PM's: counted, never named. 9003 answers to another company, 9005 to another customer.
  assert.deepEqual(detail.preLink,{ticketIds:["9001","9003","9004","9005"],elsewhere:1,unsettled:false,incomplete:false});
  assert.deepEqual(detail.ticketMeta,{"9001":{subject:"Ticket 9001",stage:"In Progress"},"9003":{hidden:true},"9004":{subject:"Ticket 9004",stage:"In Progress"},"9005":{hidden:true}});
  // A company mapped to no customer: only Tickets of no customer are named.
  const open=await hubspotProjectDetail(pm,"L",deps(fakeDb(state()),project(),{companyClients:{}}));
  assert.deepEqual([open.ticketMeta?.["9001"],open.ticketMeta?.["9004"]],[{subject:"Ticket 9001",stage:"In Progress"},{hidden:true}]);
  for(const patch of [{connection_id:"other"},{sync_state:"synced"},{intake_flags_json:'["ownership_changed"]'},{intake_flags_json:'["merged_collision"]'},
    {raw_snapshot_json:snap("No association","22",["5999"])},{raw_snapshot_json:snap("No company",null)}]){
    const bad=fakeDb(state());Object.assign(bad.s.tickets[0],patch);
    assert.deepEqual((await hubspotProjectDetail(pm,"L",deps(bad))).ticketMeta?.["9001"],{hidden:true},JSON.stringify(patch));
  }
  const creating=fakeDb({...state(),jobs:[{operation:"create",link_id:"t1",state:"pending"}]});
  assert.deepEqual((await hubspotProjectDetail(pm,"L",deps(creating))).ticketMeta?.["9001"],{hidden:true});
  // A create that is not settled: none is named.
  const unsettled=fakeDb(state());
  unsettled.s.tickets.push(ticket("other","p9",{external_object_id:null}));
  unsettled.s.jobs.push({link_id:"other",operation:"create",state:"uncertain",dispatched_ms:1,remote_object_id:null});
  const waiting=await hubspotProjectDetail(pm,"L",deps(unsettled));
  assert.deepEqual([waiting.preLink,waiting.ticketMeta],[{ticketIds:[],elsewhere:0,unsettled:true,incomplete:false},{}]);
  // A change of company waiting for a review: nothing at all.
  const moved=fakeDb(state());moved.s.links[0].intake_flags_json='["ownership_changed"]';
  const hiddenDetail=await hubspotProjectDetail(pm,"L",deps(moved));
  assert.deepEqual([hiddenDetail.preLink,hiddenDetail.ticketMeta],[undefined,{}]);
  // The first-link confirmation names the same Tickets.
  const offered=await projectCandidates(pm,{clientId:"client"},deps(fakeDb(state())));
  const mine=offered.candidates.find(candidate=>candidate.id==="L");
  assert.deepEqual(mine?.ticketFacts,{"9001":{subject:"Ticket 9001",stage:"In Progress"},"9003":{hidden:true},"9004":{subject:"Ticket 9004",stage:"In Progress"},"9005":{hidden:true}});
  assert.equal(fakeDb(state()).s.writes.length,0);
});

test("the detail names other PMs' projects read only, and the titles of baseline and added Tickets it may show",async()=>{
  const snap=(subject:string,projectIds?:string[])=>JSON.stringify({primaryCompanyId:"22",properties:{subject,hs_pipeline_stage:hubspotStageIds["In Progress"]},...(projectIds ? {projectIds} : {})});
  const free=(id:string,external:string,extra:Row={})=>ticket(id,"",{sync_state:"staging",client_id:"client",project_id:null,language_project_id:null,external_object_id:external,raw_snapshot_json:snap("Ticket "+external,["5001"]),...extra});
  const state=():Partial<State>=>({
    links:[shared({raw_snapshot_json:snapshot("5001","22",{},["9001","9002","9006","9007","9008","9009","9011","9012"]),baseline_ticket_ids:'["9001","9002"]',released_ticket_ids:'["9010"]'})],
    bindings:[binding("p1"),binding("p3")],projects:[local("p1"),local("p3",{name:"Theirs",project_owner_email:"other@example.test"})],owners:{"other@example.test":"Olivia"},videos:[{project_id:"p1"}],
    tickets:[free("t1","9001"),free("t6","9006"),free("t7","9007",{intake_flags_json:'["ownership_changed"]'}),free("t8","9008",{raw_snapshot_json:snap("No association")}),
      free("t9","9009"),free("t11","9011",{client_id:"other"}),free("t12","9012",{raw_snapshot_json:snap("Elsewhere",["5999"])})],
    // 9009 is, by another of its IDs, a Ticket a PM set aside.
    aliases:[...[1,6,7,8,9,11,12].map(i=>({link_id:"t"+i,external_object_id:String(9000+i)})),{link_id:"t9",external_object_id:"9010"}]});
  const f=fakeDb(state()),detail=await hubspotProjectDetail(pm,"L",deps(f));
  assert.deepEqual([detail.otherBindings,detail.otherBindingTotal,detail.videoCounts,detail.hiddenBindingCount],
    [[{projectId:"p3",name:"Theirs",status:"进行中",videoCount:0,languageCount:0,deliveredCount:0,ownerName:"Olivia"}],1,{p1:1},1]);
  assert.deepEqual(detail.ticketSummary.baselineTicketIds,["9001","9002"]);
  assert.deepEqual(detail.ticketSummary.addedTicketIds,["9006","9007","9008","9009","9011","9012"]);
  // 9002 has no local snapshot and is not listed; the others are shown only after the checks a Ticket read is held to.
  assert.deepEqual(detail.ticketMeta,{"9001":{subject:"Ticket 9001",stage:"In Progress"},"9006":{subject:"Ticket 9006",stage:"In Progress"},
    "9007":{hidden:true},"9008":{hidden:true},"9009":{hidden:true},"9011":{hidden:true},"9012":{hidden:true}});
  for(const patch of [{client_id:null},{client_id:"other"},{connection_id:"other"},{sync_state:"synced"},
    {sync_state:"paused_scope_mismatch"},{sync_state:"paused_recycled"},{intake_flags_json:'["merged_collision"]'},
    ...[null,"33"].map(primaryCompanyId=>({raw_snapshot_json:JSON.stringify({...JSON.parse(snap("Private",["5001"])),primaryCompanyId})}))]){
    const bad=fakeDb(state());Object.assign(bad.s.tickets[0],patch);
    assert.deepEqual((await hubspotProjectDetail(pm,"L",deps(bad,project(),{companyClients:{"22":"client","33":"client"}}))).ticketMeta?.["9001"],{hidden:true},JSON.stringify(patch));
  }
  for(const clients of [[],[{id:"client",status:"Disabled"}],[{id:"client",status:"Active",deleted_at:time}]]){
    const bad=fakeDb({...state(),clients});
    assert.deepEqual((await hubspotProjectDetail(pm,"L",deps(bad))).ticketMeta?.["9001"],{hidden:true});
  }
  const locked=fakeDb({...state(),locks:["customer:client"]});
  await assert.rejects(hubspotProjectDetail(pm,"L",deps(locked)),{status:404});
  const creating=fakeDb({...state(),jobs:[{operation:"create",link_id:"t1",state:"pending"}]});
  assert.deepEqual((await hubspotProjectDetail(pm,"L",deps(creating))).ticketMeta?.["9001"],{hidden:true});
  for(const id of ["9001","9006"])for(const other of ["9002","9010"])for(const primary of [id,other]){
    const merged=fakeDb(state()),link_id=id==="9001"?"t1":"t6";
    merged.s.tickets.find(t=>t.id===link_id)!.external_object_id=primary;
    merged.s.aliases.push({link_id,external_object_id:other});
    assert.deepEqual((await hubspotProjectDetail(pm,"L",deps(merged))).ticketMeta?.[id],{hidden:true},[id,other,primary].join("/"));
  }
  for(const remote_object_id of ["9006",null]){
    const other=fakeDb(state());
    other.s.tickets.push(ticket("other","p3",{external_object_id:null}));
    other.s.jobs.push({link_id:"other",operation:"create",state:"uncertain",dispatched_ms:1,remote_object_id});
    const result=await hubspotProjectDetail(pm,"L",deps(other));
    assert.equal(result.ticketSummary.unsettled,!remote_object_id);
    assert.doesNotMatch(JSON.stringify(result),/9006/);
  }
  // While a create is unsettled the added Tickets are not named, nor their titles given.
  const g=fakeDb({...state(),jobs:[{sequence_no:1,link_id:"t6",operation:"create",remote_object_id:null,state:"uncertain",dispatched_ms:1}]});
  assert.deepEqual(Object.keys((await hubspotProjectDetail(pm,"L",deps(g))).ticketMeta ?? {}),["9001"]);
  // After a change of the Project's company nobody reviewed, none.
  const h=fakeDb(state());h.s.links[0].intake_flags_json='["ownership_changed"]';
  assert.deepEqual((await hubspotProjectDetail(pm,"L",deps(h))).ticketMeta,{});
  // A one-to-one link has no other PMs' projects.
  const own=fakeDb({links:[unlinked({id:"M",external_project_id:"5002",project_id:"p8",client_id:"client",sync_state:"synced"})],projects:[local("p8")]});
  const one=await hubspotProjectDetail(pm,"M",deps(own));
  assert.deepEqual([one.otherBindings,one.otherBindingTotal,one.ticketMeta],[[],0,{}]);
});

test("unlinked detail withholds unavailable mapped customers",async()=>{
  for(const patch of [{locks:["customer:client"]},{clients:[]},{clients:[{id:"client",status:"Disabled"}]},{clients:[{id:"client",deleted_at:time,status:"Active"}]}]){
    const f=fakeDb({links:[unlinked()],companies:[{company_id:"22",kind:"customer",client_id:"client"}],...patch});
    const {project}=await hubspotProjectDetail(pm,"L",deps(f));
    assert.deepEqual([project.clientId,project.matchedClientId],[null,null]);
  }
});

test("Tickets that appeared after the first link are set aside by the PM of any linked project, one by one or all at once",async()=>{
  const f=fakeDb({links:[shared({raw_snapshot_json:snapshot("5001","22",{},["9001","9003","9005","9006","9007","9008"]),baseline_ticket_ids:'["9001"]'})],
    bindings:[binding("p1"),binding("p3")],projects:[local("p1"),local("p3",{project_owner_email:"other@example.test"})],
    tickets:[ticket("03","p3"),ticket("08","p3",{external_object_id:null,head_sequence_no:8})],aliases:[{link_id:"03",external_object_id:"9003"},{link_id:"03",external_object_id:"9005"}],
    jobs:[{sequence_no:8,link_id:"08",operation:"create",remote_object_id:"9008",state:"uncertain",dispatched_ms:1}]});
  // Waiting: 9006 and 9007. 9001 was there before the first link, 9003/9005 are a linked project's Ticket, 9008 is a Ticket
  // a create of a linked project is still being confirmed for.
  assert.deepEqual(await releaseExistingTickets(pm,"L",{revision:3,ticketIds:["9007"]},f.db),{linkId:"L",revision:4,released:["9007"]});
  assert.equal(f.s.links[0].released_ticket_ids,'["9007"]');
  for(const id of ["9001","9003","9008","9007","9999"]) await assert.rejects(releaseExistingTickets(pm,"L",{revision:4,ticketIds:[id]},f.db),{status:409},id);
  // The PM of another linked project sets the rest aside in one go.
  assert.deepEqual(await releaseExistingTickets(stranger,"L",{revision:4},f.db),{linkId:"L",revision:5,released:["9006"]});
  assert.equal(f.s.links[0].released_ticket_ids,'["9006","9007"]');
  assert.deepEqual(f.s.audits.map(a=>[a.action,a.subject,a.details.externalProjectId,a.details.released]),[
    ["hubspot.project.release_tickets","L","5001",["9007"]],["hubspot.project.release_tickets","L","5001",["9006"]]]);
  // Nothing waits any more: asking again changes nothing, whatever revision is sent.
  assert.deepEqual(await releaseExistingTickets(pm,"L",{revision:1},f.db),{linkId:"L",revision:5,released:[]});
  assert.deepEqual((await hubspotProjectDetail(pm,"L",deps(f))).ticketSummary,{total:6,linked:3,elsewhere:0,baseline:1,added:0,released:2,unsettled:false,baselineTicketIds:["9001"],addedTicketIds:[]});
  // Not for a PM without a linked project, not on a stale page, not while the Project waits for a review, and only well-formed IDs.
  f.s.links[0].raw_snapshot_json=snapshot("5001","22",{},["9001","9010"]);
  await assert.rejects(releaseExistingTickets({email:"third@example.test",role:"project",guards:[]} as never,"L",{revision:5},f.db),{status:404});
  await assert.rejects(releaseExistingTickets(pm,"L",{revision:4},f.db),{status:409});
  for(const ticketIds of [[],"9010",["x"],["9010","9010"],Array.from({length:101},(_,i)=>String(10000+i))]) await assert.rejects(releaseExistingTickets(pm,"L",{revision:5,ticketIds} as never,f.db),{status:422});
  f.s.links[0].sync_state="pending_review";
  await assert.rejects(releaseExistingTickets(pm,"L",{revision:5},f.db),{status:409});
  assert.equal(f.s.links[0].released_ticket_ids,'["9006","9007"]');
});

test("linking is switched on by its own setting, and only on top of ledger mode",()=>{
  const base={HUBSPOT_ENABLED:"1",HUBSPOT_PORTAL_ID:"700",HUBSPOT_PIPELINE_ID:"31",HUBSPOT_INTAKE_UNIT:"project",HUBSPOT_PROJECT_INTAKE_SINCE:"2026-12-09T00:00:00+08:00"};
  const ledger={...base,HUBSPOT_PROJECT_INTAKE_MODE:"ledger"};
  assert.equal(readHubSpotConfig(ledger)!.sharedBindingEnabled,false);
  assert.equal(readHubSpotConfig({...ledger,HUBSPOT_SHARED_BINDING_ENABLED:"0"})!.sharedBindingEnabled,false);
  assert.equal(readHubSpotConfig({...ledger,HUBSPOT_SHARED_BINDING_ENABLED:"1"})!.sharedBindingEnabled,true);
  // In request mode a HubSpot Project still becomes a request; linking on top of that would give one Project two roles.
  assert.throws(()=>readHubSpotConfig({...base,HUBSPOT_SHARED_BINDING_ENABLED:"1"}),/HUBSPOT_SHARED_BINDING_ENABLED requires HUBSPOT_PROJECT_INTAKE_MODE=ledger/);
  // A misspelt value is a configuration mistake, never silently on or off.
  for(const value of ["true","on","yes"," 1",""]) assert.throws(()=>readHubSpotConfig({...ledger,HUBSPOT_SHARED_BINDING_ENABLED:value}),/Invalid HUBSPOT_SHARED_BINDING_ENABLED/,value);
});

test("the routes: reads take no body, writes are same-origin JSON with known fields, and a refusal carries its reasons",async()=>{
  const {readFile}=await import("node:fs/promises");
  const at=(path:string)=>readFile(new URL("../app/api/integrations/hubspot/"+path,import.meta.url),"utf8");
  const operations=await at("_operations.ts");
  assert.match(operations,/const query=reads \|\| op==="projects" \|\| op==="project" \|\| op==="candidates"/);
  assert.match(operations,/if\(!query && request\.headers\.get\("origin"\)!==new URL\(request\.url\)\.origin\)/);
  // Design §6.5 (round 7A, 2026-12-16): a link names the attempt it is sent for.
  assert.match(operations,/ingest:\["externalProjectId"\],link:\["operationId","revision","projectIds","confirmCompanyId","autoTicket","confirmedCandidates","firstLink"\],unlink:\["revision"\],autoTicket:\["revision","autoTicket","confirmedCandidates"\]/);
  assert.match(operations,/release:\["revision","ticketIds"\]/);
  // Every one of them is authorised as "bind": a PM with integrations.hubspot.bind (the same line as before).
  assert.match(operations,/actorFor\(email,op==="sync" \|\| op==="diff"\?"read":op==="resolve"\?"manage":"bind"/);
  const added=operations.slice(operations.indexOf('case "projects":'),operations.indexOf("return Response.json(result"));
  for(const call of ["hubspotProjectList(actor,","hubspotProjectDetail(actor,localId(linkId),binding())","projectBindingSummaries(actor,localId(linkId),binding())","projectCandidates(actor,","ingestProjectById(actor,input,binding())",
    "bindProjects(actor,localId(linkId),input,binding())","unbindProject(actor,localId(linkId),localId(projectId),input,binding())","setProjectAutoTicket(actor,localId(linkId),localId(projectId),input,binding())"])
    assert.ok(added.includes(call),call);
  // None of them starts a sync run or writes HubSpot.
  assert.doesNotMatch(added,/requestHubSpotSync|setHubSpotProjectPrimaryCompany|reconcileHubSpotLink/);
  assert.match(operations,/if\(error instanceof HubSpotBindRefused\)\s+return Response\.json\(\{error:error\.message,code:error\.code,rejected:error\.rejected,reasons:error\.reasons,company:error\.company,\.\.\.\(error\.firstLink \? \{firstLink:error\.firstLink\} : \{\}\)\}/);
  assert.match(operations,/driver==="MYSQL_BATCH_BUSY"/);
  assert.match(operations,/driver==="ER_LOCK_DEADLOCK"/);
  const routes:[string,RegExp[]][]=[
    ["project-links/route.ts",[/export async function GET[^]*hubspotEndpoint\(request,"projects"\)/]],
    ["project-links/candidates/route.ts",[/export async function GET[^]*hubspotEndpoint\(request,"candidates"\)/]],
    ["project-links/ingest/route.ts",[/export async function POST[^]*hubspotEndpoint\(request,"ingest"\)/]],
    ["project-links/[id]/route.ts",[/export async function GET[^]*hubspotEndpoint\(request,"project",\(await params\)\.id\)/]],
    ["project-links/[id]/summary-bindings/route.ts",[/export async function GET[^]*hubspotEndpoint\(request,"summaryBindings",\(await params\)\.id\)/]],
    ["project-links/[id]/bindings/route.ts",[/export async function POST[^]*hubspotEndpoint\(request,"link",\(await params\)\.id\)/]],
    ["project-links/[id]/bindings/[projectId]/route.ts",[/export async function PATCH[^]*hubspotEndpoint\(request,"autoTicket",id,projectId\)/,/export async function DELETE[^]*hubspotEndpoint\(request,"unlink",id,projectId\)/]],
  ];
  for(const [path,patterns] of routes) {const source=await at(path);for(const pattern of patterns) assert.match(source,pattern,path);}
});

// --- Round 4, Codex review 1: what the first version let through ---
const theirs=()=>unlinked({id:"T",external_project_id:"5009",project_id:"p9",client_id:"client",sync_state:"synced",raw_snapshot_json:snapshot("5009","22")});

test("another PM's one-to-one HubSpot Project does not exist for this account: not as a link target, not by its Project ID",async()=>{
  const state=():Partial<State>=>({links:[theirs(),unlinked({id:"D",external_project_id:"5010",origin:"aigc_origin",project_id:"p9",client_id:"client",sync_state:"synced"}),
    unlinked({id:"O",external_project_id:"5011",project_id:"p8",client_id:"client",sync_state:"synced",raw_snapshot_json:snapshot("5011","22")})],
    projects:[local("p1"),local("p8"),local("p9",{project_owner_email:"other@example.test"})]});
  // Linking: the same answer as for a row that is not there, whatever revision is sent (nothing to probe).
  for(const revision of [3,2]) await assert.rejects(bindProjects(pm,"T",{revision,projectIds:["p1"]},deps(fakeDb(state()))),{status:404});
  await assert.rejects(bindProjects(pm,"nope",{revision:3,projectIds:["p1"]},deps(fakeDb(state()))),{status:404});
  // Taking in by ID: a row the account cannot open is not handed over, and HubSpot is not asked.
  for(const external of ["5009","5010"]) {
    const f=fakeDb(state()),d=deps(f);
    await assert.rejects(ingestProjectById(pm,{externalProjectId:external},d),{status:404},external);
    assert.deepEqual([d.calls,f.s.writes],[[],[]]);
  }
  // The PM's own one-to-one row is found, as before.
  assert.deepEqual([(await ingestProjectById(pm,{externalProjectId:"5011"},deps(fakeDb(state())))).linkId],["O"]);
  // The UAT list of Project IDs comes first, for rows that are already there too.
  await assert.rejects(ingestProjectById(pm,{externalProjectId:"5011"},deps(fakeDb(state()),project(),{intakeProjectAllowlist:["5001"]})),{status:409,code:"HUBSPOT_OUT_OF_SCOPE"});
});

test("the PM confirms one company, by its ID; if HubSpot shows another company by then, that one is asked about",async()=>{
  // The page showed company 77; HubSpot has 88 now and the sync has not seen it yet.
  const f=fakeDb({links:[unlinked({raw_snapshot_json:snapshot("5001","77")})],projects:[local("p1")]});
  const live=project({},{primaryCompanyId:"88",primaryCompanyName:"Eighty-Eight Ltd"});
  assert.deepEqual(await refusal(bindProjects(pm,"L",{revision:3,projectIds:["p1"],confirmCompanyId:"77"},deps(f,live))),
    {status:409,code:"HUBSPOT_BIND_CONFIRM_COMPANY",rejected:[],reasons:[],company:{id:"88",name:"Eighty-Eight Ltd"}});
  assert.deepEqual([f.s.writes,f.s.links[0].confirmed_company_id],[[],null]);
  // Confirmed for the company HubSpot has: linked, and that company is the one recorded.
  await bindProjects(pm,"L",{revision:3,projectIds:["p1"],confirmCompanyId:"88"},deps(f,live));
  assert.deepEqual([f.s.links[0].confirmed_company_id,f.s.links[0].client_source],["88","project"]);
});

test("every project of a refused selection is reported, whatever was found first",async()=>{
  // p1 has a Ticket of another HubSpot Project, p2 is another PM's, p3 is another customer's, p4 has a create under way.
  const f=fakeDb({links:[unlinked()],projects:[local("p1"),local("p2",{project_owner_email:"other@example.test"}),local("p3",{client_id:"other"}),local("p4"),local("p5")],
    tickets:[ticket("77","p1"),ticket("04","p4",{external_object_id:null,head_sequence_no:5})]});
  assert.deepEqual(await refusal(bindProjects(pm,"L",{revision:3,projectIds:["p1","p2","p3","p4","p5"]},deps(f))),{status:409,code:"HUBSPOT_BIND_REFUSED",
    rejected:[["p1","FOREIGN_TICKETS",["9077"]],["p2","PROJECT_UNAVAILABLE"],["p3","CUSTOMER_MISMATCH"],["p4","OPEN_WRITES"]],reasons:[]});
  assert.deepEqual([f.s.writes,f.s.bindings],[[],[]]);
});

test("a Ticket of an AIGC project that is not linked to this HubSpot Project is neither baseline nor shown",async()=>{
  // 9004 is the Ticket of p9 (another PM's project, not linked here); 9005 was recorded from HubSpot and belongs to nobody.
  const state=():Partial<State>=>({links:[unlinked()],projects:[local("p1"),local("p9",{project_owner_email:"other@example.test"})],
    tickets:[ticket("04","p9"),ticket("05","",{project_id:null,language_project_id:null,sync_state:"staging"})]});
  const f=fakeDb(state()),live=project({},{ticketIds:["9001","9004","9005"]});
  const result=await bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(f,live));
  assert.deepEqual([result.baselineTicketIds,f.s.links[0].baseline_ticket_ids],[["9001","9005"],'["9001","9005"]']);
  // The detail counts it apart and never names it; it cannot be set aside either.
  f.s.links[0].raw_snapshot_json=snapshot("5001","22",{},["9001","9004","9005","9006"]);
  const detail=await hubspotProjectDetail(pm,"L",deps(f));
  assert.deepEqual(detail.ticketSummary,{total:4,linked:0,elsewhere:1,baseline:2,added:1,released:0,unsettled:false,baselineTicketIds:["9001","9005"],addedTicketIds:["9006"]});
  assert.deepEqual(detail.tickets,[]);
  await assert.rejects(releaseExistingTickets(pm,"L",{revision:4,ticketIds:["9004"]},f.db),{status:409});
});

test("while a create of a linked project was sent and its Ticket is not known yet, new Tickets are not set aside",async()=>{
  const f=fakeDb({links:[shared({raw_snapshot_json:snapshot("5001","22",{},["9001","9006"])})],bindings:[binding("p1")],projects:[local("p1")],
    tickets:[ticket("01","p1",{external_object_id:null,head_sequence_no:5})],jobs:[{sequence_no:5,link_id:"01",operation:"create",state:"uncertain",dispatched_ms:9,remote_object_id:null}]});
  // 9006 may be the Ticket that create made: it waits until the create is settled.
  const detail=await hubspotProjectDetail(pm,"L",deps(f));
  assert.deepEqual([detail.ticketSummary.added,detail.ticketSummary.unsettled,detail.visibleBindings[0].unbindBlocked],[1,true,"OPEN_WRITES"]);
  for(const input of [{revision:3},{revision:3,ticketIds:["9006"]}]) await assert.rejects(releaseExistingTickets(pm,"L",input,f.db),{status:409,code:"HUBSPOT_RELEASE_OPEN_WRITES"});
  assert.equal(f.s.links[0].released_ticket_ids,"[]");
  // Settled: the Ticket can be set aside.
  f.s.jobs=[];f.s.tickets=[];
  assert.deepEqual((await releaseExistingTickets(pm,"L",{revision:3},f.db)).released,["9006"]);
});

test("the Tickets due for a linked project follow the rule for shared Projects, and are known before the switch is turned on",async()=>{
  const languages=(projectId:string)=>[{id:projectId+"-a",project_id:projectId,status:"制作中"},{id:projectId+"-b",project_id:projectId,status:"待分配"},{id:projectId+"-c",project_id:projectId,status:"待补充资料"},
    {id:projectId+"-d",project_id:projectId,status:"已暂停"},{id:projectId+"-e",project_id:projectId,status:"已交付"},{id:projectId+"-f",project_id:projectId,status:"已归档"},{id:projectId+"-g",project_id:projectId,status:"已终止"}];
  const f=fakeDb({links:[shared()],bindings:["p1","p2","p3","p4"].map(id=>binding(id,{auto_ticket:0})),
    projects:[local("p1"),local("p2"),local("p3"),local("p4",{status:"已暂停"})],languages:["p1","p2","p3","p4"].flatMap(languages),
    // p2: one version has its Ticket. p3: a Ticket for the whole project, so no version gets its own.
    tickets:[ticket("21","p2",{language_project_id:"p2-a"}),ticket("31","p3",{language_project_id:null})]});
  // Read first: the page asks nothing of the server to show the number in its confirmation.
  const detail=await hubspotProjectDetail(pm,"L",deps(f));
  assert.deepEqual(detail.visibleBindings.map(b=>[b.projectId,b.autoTicket,b.ticketCandidates]),[["p1",false,3],["p2",false,2],["p3",false,0],["p4",false,0]]);
  assert.deepEqual([f.s.writes,f.s.bindings.map(b=>b.auto_ticket)],[[],[0,0,0,0]]);
  // Turned on: the same numbers.
  let revision=3;
  for(const [projectId,candidates] of [["p1",3],["p2",2],["p3",0],["p4",0]] as const) {
    const result=await setProjectAutoTicket(pm,"L",projectId,{revision,autoTicket:true,confirmedCandidates:candidates},deps(f));
    assert.deepEqual([result.candidates,result.autoTicket],[candidates,true],projectId);revision=result.revision;
  }
});

test("a HubSpot Project of another business line is neither linked nor taken in",async()=>{
  for(const line of ["Data Services",null,""]) {
    const f=fakeDb({links:[unlinked()],projects:[local("p1")]});
    assert.deepEqual((await refusal(bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(f,project({business_line:line}))))).reasons,["business_line"],String(line));
    const empty=fakeDb();
    assert.deepEqual((await refusal(ingestProjectById(pm,{externalProjectId:"7001"},deps(empty,project({business_line:line},{id:"7001"}))))).reasons,["business_line"],String(line));
    assert.deepEqual([f.s.writes,empty.s.links],[[],[]]);
  }
  const geo=fakeDb({links:[unlinked()],projects:[local("p1")]});
  await bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(geo,project({business_line:"AEO / GEO"})));
  assert.equal(geo.s.bindings.length,1);
});

test("naming Tickets to set aside is for a shared Project only; a one-to-one link keeps its own request",async()=>{
  const f=fakeDb({links:[unlinked({id:"M",external_project_id:"5002",project_id:"p8",client_id:"client",sync_state:"synced",raw_snapshot_json:snapshot("5002","22",{},["9001"])})],projects:[local("p8")]});
  await assert.rejects(releaseExistingTickets(pm,"M",{revision:3,ticketIds:["9001"]},f.db),{status:422});
  assert.deepEqual(f.s.writes,[]);
});

test("a connection whose stored pipeline is not the configured one is closed to the reads as it is to the writes",async()=>{
  const f=fakeDb({links:[unlinked()]}),other=deps(f,project({},{id:"7001"}),{pipelineId:"32"});
  assert.deepEqual((await hubspotProjectList(pm,{view:"unlinked"},other)).rows,[]);
  await assert.rejects(ingestProjectById(pm,{externalProjectId:"7001"},other),{status:503,code:"HUBSPOT_UNAVAILABLE"});
  await assert.rejects(hubspotProjectDetail(pm,"L",other),{status:404});
  assert.deepEqual([other.calls,f.s.writes],[[],[]]);
});

test("candidates are looked for past the first batch of unlinked Projects",async()=>{
  // 300 unlinked Projects of another customer's company were changed more recently than the one that fits.
  const links=Array.from({length:300},(_,i)=>unlinked({id:"A"+i,external_project_id:String(60000+i),raw_snapshot_json:snapshot(String(60000+i),"30")}));
  links.push(unlinked({id:"FIT",external_project_id:"61000",raw_snapshot_json:snapshot("61000","22")}));
  const result=await projectCandidates(pm,{clientId:"client"},deps(fakeDb({links})));
  assert.deepEqual([result.candidates.map(c=>c.id),result.truncated],[["FIT"],false]);
});

// --- Round 4, Codex review 2 ---
const summaryOf=async(f:Fake)=>(await hubspotProjectDetail(pm,"L",deps(f))).ticketSummary;
const sentCreate=(linkId:string,extra:Row={}):Row=>({sequence_no:5,link_id:linkId,operation:"create",state:"uncertain",dispatched_ms:9,remote_object_id:null,...extra});

test("a Ticket with a queued Start Date update still prevents unbinding",async()=>{
  const f=fakeDb({links:[shared()],bindings:[binding("p1")],projects:[local("p1")],tickets:[ticket("01","p1",{head_sequence_no:5,sync_state:"outbox_pending"})],
    jobs:[{sequence_no:5,link_id:"01",operation:"update",state:"pending",dispatched_ms:null}]});
  await assert.rejects(unbindProject(pm,"L","p1",{revision:3},deps(f)),{status:409,code:"HUBSPOT_UNBIND_HAS_TICKETS"});
  assert.equal(f.s.jobs.length,1);
});

for(const [first,second,linked] of [["p1","p2",1],["p1","p9",0],["p9","p1",0]] as const)
  test("two unsettled creates know one Ticket ID: "+first+" then "+second,async()=>{
    const f=fakeDb({links:[shared({raw_snapshot_json:snapshot("5001","22",{},["9006"])})],bindings:[binding("p1"),binding("p2"),binding("p9",{project_link_id:"other"})],
      projects:[local("p1"),local("p2"),local("p9")],
      tickets:[first,second].map((project,i)=>ticket(String(i),project,{external_object_id:null,head_sequence_no:5+i})),
      jobs:[0,1].map(i=>sentCreate(String(i),{sequence_no:5+i,remote_object_id:"9006"}))});
    const summary=await summaryOf(f);
    assert.deepEqual([summary.total,summary.linked,summary.elsewhere,summary.added],[1,linked,1-linked,0]);
  });

test("the customer of a first link is the one the Project's company belongs to, and every project that is not its own is told",async()=>{
  // Company 22 is customer "client" by the settings. p1 and p2 are of customer "other"; p1 also has a Ticket of another Project.
  const f=fakeDb({links:[unlinked()],projects:[local("p1",{client_id:"other"}),local("p2",{client_id:"other"})],tickets:[ticket("77","p1")]});
  assert.deepEqual(await refusal(bindProjects(pm,"L",{revision:3,projectIds:["p1","p2"]},deps(f))),{status:409,code:"HUBSPOT_BIND_COMPANY_MISMATCH",
    rejected:[["p1","CUSTOMER_MISMATCH"],["p2","CUSTOMER_MISMATCH"]],reasons:[]});
  // Not the project that sorts first: pa is the one that does not fit, pz is fine.
  const g=fakeDb({links:[unlinked()],projects:[local("pa",{client_id:"other"}),local("pz")]});
  assert.deepEqual(await refusal(bindProjects(pm,"L",{revision:3,projectIds:["pz","pa"]},deps(g))),{status:409,code:"HUBSPOT_BIND_REFUSED",rejected:[["pa","CUSTOMER_MISMATCH"]],reasons:[]});
  assert.deepEqual([f.s.writes,g.s.writes],[[],[]]);
});

test("automatic Tickets are turned on for the number of Tickets the PM saw; if it changed, the PM is asked again",async()=>{
  const f=fakeDb({links:[shared()],bindings:[binding("p1",{auto_ticket:0})],projects:[local("p1")]});
  assert.equal((await hubspotProjectDetail(pm,"L",deps(f))).visibleBindings[0].ticketCandidates,0);
  // A language version is added before the PM confirms. That does not move the revision of the HubSpot Project.
  f.s.languages.push({id:"p1-a",project_id:"p1",status:"待分配"});
  const changed=await setProjectAutoTicket(pm,"L","p1",{revision:3,autoTicket:true,confirmedCandidates:0},deps(f)).then(()=>null,error=>[error.status,error.code,error.candidates]);
  assert.deepEqual(changed,[409,"HUBSPOT_TICKET_PREVIEW_CHANGED",1]);
  assert.deepEqual([f.s.writes,f.s.bindings[0].auto_ticket],[[],0]);
  assert.deepEqual(await setProjectAutoTicket(pm,"L","p1",{revision:3,autoTicket:true,confirmedCandidates:1},deps(f)),{linkId:"L",revision:4,projectId:"p1",autoTicket:true,withdrawn:0,candidates:1});
  // The number belongs to turning it on, and to nothing else.
  for(const input of [{revision:4,autoTicket:true},{revision:4,autoTicket:true,confirmedCandidates:-1},{revision:4,autoTicket:true,confirmedCandidates:"1"},{revision:4,autoTicket:false,confirmedCandidates:0}])
    await assert.rejects(setProjectAutoTicket(pm,"L","p1",input,deps(f)),{status:422},JSON.stringify(input));
});

test("while the Ticket of a create is not known, a new Ticket nobody owns is counted and not named",async()=>{
  // p9 is another PM's project linked to the same HubSpot Project. Its create was sent; 9006 may be that Ticket.
  const f=fakeDb({links:[shared({raw_snapshot_json:snapshot("5001","22",{},["9001","9006"])})],bindings:[binding("p1"),binding("p9")],
    projects:[local("p1"),local("p9",{project_owner_email:"other@example.test"})],tickets:[ticket("09","p9",{external_object_id:null,head_sequence_no:5})],jobs:[sentCreate("09")]});
  assert.deepEqual(await summaryOf(f),{total:2,linked:0,elsewhere:0,baseline:1,added:1,released:0,unsettled:true,baselineTicketIds:["9001"],addedTicketIds:[]});
  // Settled: it is p9's Ticket, and this PM was never given its ID.
  f.s.tickets[0].external_object_id="9006";f.s.jobs=[];
  assert.deepEqual(await summaryOf(f),{total:2,linked:1,elsewhere:0,baseline:1,added:0,released:0,unsettled:false,baselineTicketIds:["9001"],addedTicketIds:[]});
  // No Ticket is listed yet and a create is under way: that is unsettled too.
  const empty=fakeDb({links:[shared({raw_snapshot_json:snapshot("5001","22",{},[])})],bindings:[binding("p1")],projects:[local("p1")],
    tickets:[ticket("01","p1",{external_object_id:null,head_sequence_no:5})],jobs:[sentCreate("01")]});
  assert.deepEqual([(await summaryOf(empty)).total,(await summaryOf(empty)).unsettled],[0,true]);
});

test("a create of a project that is not linked to this HubSpot Project is told apart from the Project's own",async()=>{
  const state=(owner:string,job:Row):Partial<State>=>({links:[shared({raw_snapshot_json:snapshot("5001","22",{},["9001","9006"])})],bindings:[binding("p1")],
    projects:[local("p1"),local("p9",{project_owner_email:"other@example.test"})],tickets:[ticket("09",owner,{external_object_id:null,head_sequence_no:5})],jobs:[job]});
  // HubSpot returned the Ticket's ID and the create is still being confirmed: the Ticket is that project's already.
  const known=sentCreate("09",{state:"running",remote_object_id:"9006"});
  assert.deepEqual(await summaryOf(fakeDb(state("p9",known))),{total:2,linked:0,elsewhere:1,baseline:1,added:0,released:0,unsettled:false,baselineTicketIds:["9001"],addedTicketIds:[]});
  assert.deepEqual(await summaryOf(fakeDb(state("p1",known))),{total:2,linked:1,elsewhere:0,baseline:1,added:0,released:0,unsettled:false,baselineTicketIds:["9001"],addedTicketIds:[]});
  // The ID is not known yet: whose Ticket 9006 is cannot be said, so it is not named and not set aside.
  const far=fakeDb(state("p9",sentCreate("09")));
  assert.deepEqual(await summaryOf(far),{total:2,linked:0,elsewhere:0,baseline:1,added:1,released:0,unsettled:true,baselineTicketIds:["9001"],addedTicketIds:[]});
  await assert.rejects(releaseExistingTickets(pm,"L",{revision:3},far.db),{status:409,code:"HUBSPOT_RELEASE_OPEN_WRITES"});
});

test("a first link does not record as its baseline a Ticket that may be a create's still under way",async()=>{
  const state=():Partial<State>=>({links:[unlinked()],projects:[local("p1"),local("p9",{project_owner_email:"other@example.test"})],
    tickets:[ticket("09","p9",{external_object_id:null,head_sequence_no:5})],jobs:[sentCreate("09")]});
  // 9001 and 9002 belong to nobody AIGC knows, and a create was sent whose Ticket is not known: try again once it is settled.
  const f=fakeDb(state());
  assert.deepEqual(await refusal(bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(f))),{status:409,code:"HUBSPOT_BIND_TICKETS_UNSETTLED",rejected:[],reasons:[]});
  assert.deepEqual([f.s.writes,f.s.bindings],[[],[]]);
  // A Project without Tickets has nothing to mistake: it is linked.
  const none=fakeDb(state());
  assert.deepEqual((await bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(none,project({},{ticketIds:[]})))).baselineTicketIds,[]);
  // Settled: linked, and the Tickets are the baseline.
  const later=fakeDb(state());later.s.jobs=[];later.s.tickets=[];
  assert.deepEqual((await bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(later))).baselineTicketIds,["9001","9002"]);
});

test("HubSpot Projects that cannot take a project do not use up the list of candidates",async()=>{
  // 50 of the customer's shared Projects are Completed in HubSpot; the one in production comes after them.
  const done=Array.from({length:50},(_,i)=>shared({id:"S"+i,external_project_id:String(70000+i),raw_snapshot_json:snapshot(String(70000+i),"22",{hs_pipeline_stage:hubspotProjectStageIds.Completed})}));
  const result=await projectCandidates(pm,{clientId:"client"},deps(fakeDb({links:[...done,
    shared({id:"HELD",external_project_id:"71001",sync_state:"pending_review",raw_snapshot_json:snapshot("71001","22")}),
    shared({id:"OPEN",external_project_id:"71000",raw_snapshot_json:snapshot("71000","22")}),
    // Another business line (as last synced): it could not be linked, so it is not offered.
    shared({id:"LINE",external_project_id:"71002",raw_snapshot_json:snapshot("71002","22",{business_line:"Data Services"})}),
    unlinked({id:"ULINE",external_project_id:"71003",raw_snapshot_json:snapshot("71003","22",{business_line:null})})]})));
  assert.deepEqual([result.candidates.map(c=>[c.id,c.blocked]),result.truncated],[[["OPEN",null],["HELD","on_hold"]],false]);
});

test("the PM of a linked project sets Tickets aside whatever state that project is in",async()=>{
  // R decision 6: any PM of a project under the HubSpot Project. The PM's only project here is archived.
  for(const status of ["已归档","已终止","已暂停"]) {
    const f=fakeDb({links:[shared({raw_snapshot_json:snapshot("5001","22",{},["9001","9006"])})],bindings:[binding("p1")],projects:[local("p1",{status})]});
    assert.deepEqual((await releaseExistingTickets(pm,"L",{revision:3},f.db)).released,["9006"],status);
  }
  // Not a PM of any project here, or the project is being deleted: unavailable as before.
  const f=fakeDb({links:[shared({raw_snapshot_json:snapshot("5001","22",{},["9001","9006"])})],bindings:[binding("p1")],projects:[local("p1",{status:"已归档"})]});
  await assert.rejects(releaseExistingTickets(stranger,"L",{revision:3},f.db),{status:404});
  f.s.locks.push("project:p1");
  await assert.rejects(releaseExistingTickets(pm,"L",{revision:3},f.db),{status:404});
});

// --- Round 4, Codex review 3 ---
test("every Ticket ID a create still being confirmed has been told of is that create's: the ID returned and the Tickets merged into it",async()=>{
  // p9 is another PM's project, linked to another HubSpot Project. HubSpot answered its create with 777; read back, the
  // Ticket is 9006 with 777 merged into it (or 777 with 9006 merged), and it could not be claimed yet.
  for(const [returned,primary,merged] of [["777","9006","777"],["777","777","9006"]]) {
    const held=(owner:string):Partial<State>=>({projects:[local("p1"),local("p9",{project_owner_email:"other@example.test"})],
      tickets:[ticket("09",owner,{external_object_id:null,head_sequence_no:5,sync_state:"pending_review",
        conflict_snapshot_json:JSON.stringify({remote:{id:primary,properties:{aigc_origin_key:"task:t-1",hs_merged_object_ids:merged}},writeResult:"REMOTE_OUTCOME_UNKNOWN"})})],
      jobs:[sentCreate("09",{remote_object_id:returned})]});
    const listed=shared({raw_snapshot_json:snapshot("5001","22",{},["9001","9006"])});
    // Seen under this HubSpot Project: counted as another project's, not named, not set aside.
    const f=fakeDb({...held("p9"),links:[listed],bindings:[binding("p1")]});
    assert.deepEqual(await summaryOf(f),{total:2,linked:0,elsewhere:1,baseline:1,added:0,released:0,unsettled:false,baselineTicketIds:["9001"],addedTicketIds:[]},primary);
    await assert.rejects(releaseExistingTickets(pm,"L",{revision:3,ticketIds:["9006"]},f.db),{status:409},primary);
    assert.deepEqual((await releaseExistingTickets(pm,"L",{revision:3},f.db)).released,[],primary);
    // A create of a project linked here: the Ticket is that project's.
    const own=fakeDb({...held("p1"),links:[listed],bindings:[binding("p1")]});
    assert.deepEqual([(await summaryOf(own)).linked,(await summaryOf(own)).elsewhere,(await summaryOf(own)).added],[1,0,0],primary);
    // A first link does not take it for a Ticket the HubSpot Project had of its own.
    const first=fakeDb({...held("p9"),links:[unlinked()]});
    assert.deepEqual((await bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(first,project({},{ticketIds:["9001","9006"]})))).baselineTicketIds,["9001"],primary);
  }
  // What is stored of the read is not trusted beyond well-formed Ticket IDs.
  const odd=fakeDb({links:[shared({raw_snapshot_json:snapshot("5001","22",{},["9001","9006"])})],bindings:[binding("p1")],projects:[local("p1")],
    tickets:[ticket("09","p1",{external_object_id:null,head_sequence_no:5,conflict_snapshot_json:JSON.stringify({remote:{id:"x",properties:{hs_merged_object_ids:"; 9006 ;abc;"}}})})],
    jobs:[sentCreate("09",{remote_object_id:"777"})]});
  assert.deepEqual([(await summaryOf(odd)).linked,(await summaryOf(odd)).added],[1,0]);
});

test("a shared Project whose company change waits for a review stays in the list of candidates, as not selectable and without its details",async()=>{
  const waiting=shared({id:"W",external_project_id:"71005",sync_state:"pending_review",intake_flags_json:'["ownership_changed"]',raw_snapshot_json:snapshot("71005","30")});
  // As last synced, neither of these could be linked: another pipeline, and a Project AIGC made.
  const result=await projectCandidates(pm,{clientId:"client"},deps(fakeDb({links:[waiting,
    unlinked({id:"PIPE",external_project_id:"71006",raw_snapshot_json:snapshot("71006","22",{hs_pipeline:"other-pipeline"})}),
    unlinked({id:"MADE",external_project_id:"71007",raw_snapshot_json:snapshot("71007","22",{aigc_project_id:"p-made"})}),
    unlinked({id:"FINE",external_project_id:"71008",raw_snapshot_json:snapshot("71008","22")})]})));
  assert.deepEqual(result.candidates.map(c=>[c.id,c.blocked,c.name,c.companyId]),[["FINE",null,"Project 71008","22"],["W","on_hold",null,null]]);
});

// --- Round 7A, Codex review 1 ---
test("candidates: a Ticket of another AIGC project, or of a create still being confirmed, is counted and never named",async()=>{
  // As in the round-4 case above: 9004 is the Ticket of p9 (another PM's project), 9005 was recorded and belongs to nobody,
  // 9007 was returned to a create that is not settled.
  const f=fakeDb({links:[unlinked({raw_snapshot_json:snapshot("5001","22",{},["9001","9004","9005","9007"])})],projects:[local("p9",{project_owner_email:"other@example.test"})],
    tickets:[ticket("04","p9"),ticket("05","",{project_id:null,language_project_id:null,sync_state:"staging"}),ticket("07","p9",{external_object_id:null,head_sequence_no:5})],
    jobs:[{sequence_no:5,link_id:"07",operation:"create",state:"uncertain",dispatched_ms:9,remote_object_id:"9007"}]});
  const [candidate]=(await projectCandidates(pm,{clientId:"client"},deps(f))).candidates;
  assert.deepEqual([candidate.ticketCount,candidate.ticketIds,candidate.ticketsElsewhere,candidate.baselineDigest],[4,["9001","9005"],2,baselineDigest(["9005","9001"])]);
  // What the candidate lists is what a first link would record as the baseline.
  f.s.jobs=[];f.s.tickets=f.s.tickets.filter(t=>t.id!=="07");f.s.projects.push(local("p1"));
  assert.deepEqual((await bindProjects(pm,"L",{revision:3,projectIds:["p1"]},deps(f,project({},{ticketIds:["9001","9004","9005"]})))).baselineTicketIds,["9001","9005"]);
});

test("candidates: with linking switched off no Ticket of a Project is listed, as before this round",async()=>{
  const f=fakeDb({links:[unlinked()]});
  const [off]=(await projectCandidates(pm,{clientId:"client"},deps(f,project(),{sharedBindingEnabled:false}))).candidates;
  assert.deepEqual([off.ticketCount,"ticketIds" in off,"ticketsElsewhere" in off,"baselineDigest" in off],[2,false,false,false]);
  const [on]=(await projectCandidates(pm,{clientId:"client"},deps(f))).candidates;
  assert.deepEqual([on.ticketIds,on.ticketsElsewhere],[["9001","9002"],0]);
});

test("candidates: a typed Project ID finds that Project and no other, whatever the names of the rest contain",async()=>{
  const f=fakeDb({links:[
    shared({id:"S1",external_project_id:"6009999",raw_snapshot_json:snapshot("6009999","22",{hs_name:"Batch 6001234 follow-up"})}),
    unlinked({id:"U1",external_project_id:"6001234",raw_snapshot_json:snapshot("6001234","22",{hs_name:"Alpha"})}),
    unlinked({id:"U2",external_project_id:"6001235",raw_snapshot_json:snapshot("6001235","22",{hs_name:"Plan 2026"})}),
  ]});
  const found=async(q:string)=>(await projectCandidates(pm,{clientId:"client",q},deps(f))).candidates.map(c=>c.id);
  assert.deepEqual(await found("6001234"),["U1"]);
  // Not recorded: nothing is offered in its place, so the page offers to read that ID from HubSpot.
  f.s.links.splice(1,1);
  assert.deepEqual(await found("6001234"),[]);
  // A short number is still a word of a name.
  assert.deepEqual(await found("2026"),["U2"]);
  assert.deepEqual(await found("6001234 follow"),["S1"]);
});

test("the link carries the PM's choice for automatic Tickets, in the same transaction, for the number of Tickets the PM saw",async()=>{
  const state=():Partial<State>=>({links:[unlinked()],projects:[local("p1"),local("p2")],languages:[{id:"a",project_id:"p2",status:"待分配"},{id:"b",project_id:"p2",status:"进行中"}]});
  // Off for a project without language versions (the default would be on).
  let f=fakeDb(state());
  assert.deepEqual((await bindProjects(pm,"L",{revision:3,projectIds:["p1"],autoTicket:false},deps(f))).bound,[{projectId:"p1",autoTicket:false}]);
  assert.deepEqual(f.s.bindings.map(b=>[b.project_id,b.auto_ticket]),[["p1",0]]);
  // On for a project that has language versions (the default would be off), for the number the PM was shown.
  f=fakeDb(state());
  assert.deepEqual((await bindProjects(pm,"L",{revision:3,projectIds:["p2"],autoTicket:true,confirmedCandidates:2},deps(f))).bound,[{projectId:"p2",autoTicket:true}]);
  assert.deepEqual(f.s.bindings.map(b=>[b.project_id,b.auto_ticket]),[["p2",1]]);
  // The number changed: nothing is linked, and the number now goes back.
  f=fakeDb(state());
  const changed=await bindProjects(pm,"L",{revision:3,projectIds:["p2"],autoTicket:true,confirmedCandidates:1},deps(f)).then(()=>null,error=>[error.status,error.code,error.candidates]);
  assert.deepEqual([changed,f.s.writes,f.s.bindings,stateOf(f.s.links[0])],[[409,"HUBSPOT_TICKET_PREVIEW_CHANGED",2],[],[],["exclusive","staging",null,null,"[]",3]]);
  // The choice is of one project; the number belongs to turning it on, and to nothing else.
  for(const input of [{revision:3,projectIds:["p1","p2"],autoTicket:false},{revision:3,projectIds:["p1"],autoTicket:true},{revision:3,projectIds:["p1"],autoTicket:"1"},
    {revision:3,projectIds:["p1"],autoTicket:false,confirmedCandidates:0},{revision:3,projectIds:["p1"],confirmedCandidates:0},{revision:3,projectIds:["p1"],autoTicket:true,confirmedCandidates:-1}])
    await assert.rejects(bindProjects(pm,"L",input as never,deps(f)),{status:422},JSON.stringify(input));
  assert.deepEqual([f.s.writes,f.s.bindings],[[],[]]);
});

test("a first link is made for the Tickets the PM was shown; if they changed, or no first link was shown, the PM is asked again",async()=>{
  const facts={ticketCount:2,ticketIds:["9001","9002"],ticketsElsewhere:0,digest:baselineDigest(["9001","9002"])};
  const confirmed=(ids:string[])=>({baselineCount:ids.length,digest:baselineDigest(ids)});
  const asked=(f:Fake,firstLink:unknown,live=project())=>refusal(bindOnce(pm,"L",{revision:3,projectIds:["p1"],firstLink} as never,deps(f,live)));
  // The PM chose a Project that had projects, and the last one was taken off since: this would be a first link nobody confirmed.
  let f=fakeDb({links:[unlinked()],projects:[local("p1")]});
  assert.deepEqual(await asked(f,null),{status:409,code:"HUBSPOT_BIND_FIRST_LINK_CHANGED",rejected:[],reasons:[],firstLink:facts});
  // A Ticket was added in HubSpot after the PM confirmed one.
  assert.deepEqual(await asked(f,confirmed(["9001"])),{status:409,code:"HUBSPOT_BIND_FIRST_LINK_CHANGED",rejected:[],reasons:[],firstLink:facts});
  // Same number, another Ticket.
  assert.deepEqual((await asked(f,confirmed(["9001","9003"]))).code,"HUBSPOT_BIND_FIRST_LINK_CHANGED");
  // Review 2 (N05): the right number alone confirms nothing, and neither does saying nothing of a first link at all.
  assert.deepEqual((await asked(f,{baselineCount:2,digest:baselineDigest([])})).code,"HUBSPOT_BIND_FIRST_LINK_CHANGED");
  assert.deepEqual(await refusal(bindOnce(pm,"L",{revision:3,projectIds:["p1"]},deps(f))),{status:409,code:"HUBSPOT_BIND_FIRST_LINK_CHANGED",rejected:[],reasons:[],firstLink:facts});
  assert.deepEqual(await refusal(bindOnce(pm,"L",{revision:3,projectIds:["p1"],autoTicket:true,confirmedCandidates:0},deps(f))),{status:409,code:"HUBSPOT_BIND_FIRST_LINK_CHANGED",rejected:[],reasons:[],firstLink:facts});
  assert.deepEqual([f.s.writes,f.s.bindings],[[],[]]);
  // More than the 50 that are listed: all of them are what was confirmed, in whatever order they are read. A Ticket of
  // another AIGC project is counted apart.
  const many=Array.from({length:60},(_,i)=>String(8000+i));
  const others=()=>fakeDb({links:[unlinked()],projects:[local("p1"),local("p9",{project_owner_email:"other@example.test"})],tickets:[ticket("04","p9")]});
  f=others();
  assert.deepEqual((await asked(f,confirmed(many.slice(0,59)),project({},{ticketIds:[...many,"9004"]}))).firstLink,{ticketCount:61,ticketIds:many.slice(0,50),ticketsElsewhere:1,digest:baselineDigest(many)});
  // One of the Tickets that were not listed was replaced by another: the same number, and not what was confirmed.
  assert.deepEqual((await asked(f,confirmed(many),project({},{ticketIds:[...many.slice(0,59),"8999","9004"]}))).code,"HUBSPOT_BIND_FIRST_LINK_CHANGED");
  assert.deepEqual([f.s.writes,f.s.bindings],[[],[]]);
  assert.equal((await bindOnce(pm,"L",{revision:3,projectIds:["p1"],firstLink:confirmed(many)} as never,deps(f,project({},{ticketIds:["9004",...[...many].reverse()]})))).first,true);
  // As confirmed: linked.
  f=fakeDb({links:[unlinked()],projects:[local("p1")]});
  assert.deepEqual((await bindOnce(pm,"L",{revision:3,projectIds:["p1"],firstLink:confirmed(["9002","9001"])} as never,deps(f))).baselineTicketIds,["9001","9002"]);
  // A Project without Tickets of its own to leave alone has nothing to confirm: a request that says nothing of a first
  // link is taken (the Tickets of other AIGC projects are not this link's to confirm).
  f=others();
  assert.deepEqual((await bindOnce(pm,"L",{revision:3,projectIds:["p1"]},deps(f,project({},{ticketIds:["9004"]})))).baselineTicketIds,[]);
  // ... but a page that showed a Project with projects is still asked: it showed no first link.
  f=others();
  assert.deepEqual((await asked(f,null,project({},{ticketIds:["9004"]}))).firstLink,{ticketCount:1,ticketIds:[],ticketsElsewhere:1,digest:baselineDigest([])});
  // A Project that already has projects has no first link to confirm, whatever the page believed.
  for(const firstLink of [undefined,null,confirmed(["9001","9002"])]) {
    f=fakeDb({links:[shared()],bindings:[binding("p0")],projects:[local("p0"),local("p1")]});
    assert.equal((await bindOnce(pm,"L",{revision:3,projectIds:["p1"],...(firstLink===undefined ? {} : {firstLink})} as never,deps(f))).first,false);
  }
  for(const firstLink of [{},{baselineCount:2},{baselineCount:"2",digest:baselineDigest([])},{baselineCount:1,digest:"x"},{baselineCount:-1,digest:baselineDigest([])},{baselineCount:1.5,digest:baselineDigest([])},
    {baselineCount:2,ticketIds:["9001","9002"]},{baselineCount:2,digest:baselineDigest([]),ticketIds:[]},[],"x"])
    await assert.rejects(bindOnce(pm,"L",{revision:3,projectIds:["p1"],firstLink} as never,deps(fakeDb({links:[unlinked()],projects:[local("p1")]}))),{status:422},JSON.stringify(firstLink));
});

// --- Round 7A, Codex review 2 ---
test("candidates: while a create was sent and its Ticket is not known, no Ticket of an unlinked Project is named and its first link waits (N01)",async()=>{
  // p9's create was sent and nothing came back. HubSpot made Ticket 9008, which the Project's list already shows.
  const f=fakeDb({links:[unlinked({raw_snapshot_json:snapshot("5001","22",{},["9001","9008"])}),unlinked({id:"E",external_project_id:"5002",raw_snapshot_json:snapshot("5002","22")})],
    projects:[local("p9",{project_owner_email:"other@example.test"})],tickets:[ticket("07","p9",{external_object_id:null,head_sequence_no:5})],
    jobs:[{sequence_no:5,link_id:"07",operation:"create",state:"queued",dispatched_ms:null,remote_object_id:null}]});
  const read=async()=>Object.fromEntries((await projectCandidates(pm,{clientId:"client"},deps(f))).candidates.map(c=>[c.id,[c.ticketCount,c.ticketIds,c.ticketsElsewhere,c.baselineDigest ?? null,c.blocked]]));
  // Not sent yet: HubSpot has nothing of it, and what is listed is the Project's own.
  f.s.links[0].raw_snapshot_json=snapshot("5001","22",{},["9001"]);
  assert.deepEqual(await read(),{L:[1,["9001"],0,baselineDigest(["9001"]),null],E:[0,[],0,baselineDigest([]),null]});
  // Sent, the Ticket not known: 9008 may be that Ticket. Nothing is named, nothing is there to confirm, and the Project
  // cannot be chosen until it is settled. A Project without Tickets is not held back.
  f.s.links[0].raw_snapshot_json=snapshot("5001","22",{},["9001","9008"]);
  Object.assign(f.s.jobs[0],{state:"uncertain",dispatched_ms:9});
  assert.deepEqual(await read(),{L:[2,[],0,null,"tickets_unsettled"],E:[0,[],0,baselineDigest([]),null]});
  assert.equal(JSON.stringify((await projectCandidates(pm,{clientId:"client"},deps(f))).candidates).includes("9008"),false);
  // Settled: the Ticket is p9's, counted and not named.
  f.s.jobs[0].remote_object_id="9008";
  assert.deepEqual(await read(),{L:[2,["9001"],1,baselineDigest(["9001"]),null],E:[0,[],0,baselineDigest([]),null]});
});

test("candidates: a Project ID is a number HubSpot could have given, and with linking off a number is searched as before (N10, N12)",async()=>{
  const f=fakeDb({links:[
    shared({id:"S1",external_project_id:"6009999",raw_snapshot_json:snapshot("6009999","22",{hs_name:"Batch 6001234 follow-up 0600123"})}),
    unlinked({id:"U1",external_project_id:"6001234",raw_snapshot_json:snapshot("6001234","22",{hs_name:"Alpha"})}),
  ]});
  const found=async(q:string,extra:Partial<HubSpotConfig>={})=>(await projectCandidates(pm,{clientId:"client",q},deps(f,project(),extra))).candidates.map(c=>c.id);
  assert.deepEqual(await found("6001234"),["U1"]);
  // No HubSpot ID starts with 0 (reading one by its ID refuses it): such a number is a word of a name.
  assert.deepEqual(await found("0600123"),["S1"]);
  // Linking off: the answer of before round 7A, the Project of that ID and the ones named with the number.
  assert.deepEqual(await found("6001234",{sharedBindingEnabled:false}),["S1","U1"]);
});

// --- Round 7A, design §6.5 (2026-12-16): link attempts recorded by the server ---
// These replace the settling of round 7A reviews 3–7, which moved the HubSpot Project's revision on. A link that was sent and
// not answered is now settled by its attempt: an attempt that is still open is voided, so no request of it can be written
// after that, and the answer says how it ended and what the project has now. No revision moves, so the links other PMs are
// sending to the same HubSpot Project are not touched.
const settleOf=async(work:Promise<unknown>)=>{
  try {await work} catch(error) {const e=error as {status?:number;code?:string};return [e.status,e.code ?? null]}
  throw Error("accepted");
};
/** What the page read of each project: the opened time of its latest attempt, 0 before any. */
const versionsOf=(state:State,projectIds:readonly string[])=>Object.fromEntries(projectIds.map(id=>[id,
  Number(state.ops.filter(o=>o.project_id===id).sort((a,b)=>Number(b.opened_ms)-Number(a.opened_ms))[0]?.opened_ms ?? 0)]));
/** Opens an attempt as the page does, with what it read of the projects. */
const open=async(f:Fake,actor:unknown,linkId:string,projectIds:string[],operationId=`op-${linkId}-${++attempts}-test`,extra:Partial<HubSpotConfig>={})=>
  ({...await openLinkOperation(actor as never,{operationId,linkId,projectIds,versions:versionsOf(f.s,projectIds)},deps(f,project(),extra)),operationId});

test("settling an attempt whose link was written: it says so with the setting, and writes nothing more (design §6.5)",async()=>{
  const f=fakeDb({links:[shared()],bindings:[binding("p0")],projects:[local("p0",{project_owner_email:"other@example.test"}),local("p1")]});
  const {operationId,openedMs}=await open(f,pm,"L",["p1"]);
  await bindRaw(pm,"L",{operationId,revision:3,projectIds:["p1"],firstLink:null,autoTicket:false} as never,deps(f));
  const writes=[...f.s.writes],opWrites=f.s.opWrites.length;
  assert.deepEqual(await settleLinkOperation(pm,operationId,{projectId:"p1"},deps(f)),{operationId,projectId:"p1",operationState:"linked",version:openedMs,
    current:{status:"linked",autoTicket:false},target:{linkId:"L",externalProjectId:"5001",name:"Clinic package"}});
  assert.deepEqual([f.s.writes,f.s.opWrites.length,f.s.links[0].revision,f.s.audits.filter(a=>a.action==="hubspot.project.bind_settle").length],[writes,opWrites,4,0]);
  // With linking switched off what is there is still told.
  assert.equal((await settleLinkOperation(pm,operationId,{projectId:"p1"},deps(f,project(),{sharedBindingEnabled:false}))).operationState,"linked");
});

test("settling an attempt that is still open voids it: its request is told so when it arrives late, and no revision moves (design §6.5)",async()=>{
  // A HubSpot Project that already has a project of another PM, and one nobody is linked to yet.
  for(const [make,others] of [[shared,[binding("p0")]],[unlinked,[]]] as [()=>Row,Row[]][]) {
    const row=make(),f=fakeDb({links:[row],bindings:others.map(b=>({...b})),projects:[local("p0",{project_owner_email:"other@example.test"}),local("p1")]}),d=deps(f);
    const mine=()=>f.s.bindings.filter(b=>b.project_id==="p1");
    const {operationId}=await open(f,pm,"L",["p1"]);
    const answer=await settleLinkOperation(pm,operationId,{projectId:"p1"},d);
    assert.deepEqual([answer.operationState,answer.current],["voided",{status:"unlinked"}]);
    assert.deepEqual([f.s.links[0].revision,mine(),f.s.writes.filter(statement=>!statement.includes("audit_logs"))],[3,[],[]]);
    assert.deepEqual(f.s.audits.map(a=>[a.action,a.subject,a.details]),[["hubspot.project.bind_settle","L",{operationId,projectIds:["p1"]}]]);
    // The request that was not answered arrives late, as it was sent: the attempt has ended, and nothing is linked.
    const request={operationId,revision:3,projectIds:["p1"],firstLink:row.binding_model==="shared" ? null : {baselineCount:2,digest:baselineDigest(["9001","9002"])}};
    assert.deepEqual(await settleOf(bindRaw(pm,"L",request as never,d)),[409,"HUBSPOT_LINK_OPERATION_ENDED"]);
    assert.deepEqual(mine(),[]);
    // The same request of an attempt nobody settled is written: it is the settling that ended this one.
    const g=fakeDb({links:[make()],bindings:others.map(b=>({...b})),projects:[local("p0",{project_owner_email:"other@example.test"}),local("p1")]});
    const other=await open(g,pm,"L",["p1"]);
    await bindRaw(pm,"L",{...request,operationId:other.operationId} as never,deps(g));
    assert.equal(g.s.bindings.filter(b=>b.project_id==="p1").length,1);
    // Settling again is the same answer and changes nothing more.
    assert.equal((await settleLinkOperation(pm,operationId,{projectId:"p1"},d)).operationState,"voided");
    assert.deepEqual([f.s.links[0].revision,f.s.audits.length],[3,1]);
  }
});

test("settling while the request is still reading HubSpot: that request writes nothing; written first, settling finds it (design §6.5)",async()=>{
  const others=()=>({bindings:[binding("p0")],projects:[local("p0",{project_owner_email:"other@example.test"}),local("p1")]});
  const f=fakeDb({links:[shared()],...others()});
  const {operationId}=await open(f,pm,"L",["p1"]);
  // The request has passed its first check and is reading HubSpot; the PM settles meanwhile.
  let settledAs:unknown;
  const late=deps(f,async()=>{settledAs=(await settleLinkOperation(pm,operationId,{projectId:"p1"},deps(f))).operationState;return project()});
  assert.deepEqual(await settleOf(bindRaw(pm,"L",{operationId,revision:3,projectIds:["p1"],firstLink:null} as never,late)),[409,"HUBSPOT_LINK_OPERATION_ENDED"]);
  assert.deepEqual([settledAs,f.s.bindings.map(b=>b.project_id),f.s.links[0].revision],["voided",["p0"],3]);
  // The other order: the request was written first. Settling finds the link and writes nothing.
  const g=fakeDb({links:[shared()],...others()});
  const second=await open(g,pm,"L",["p1"]);
  await bindRaw(pm,"L",{operationId:second.operationId,revision:3,projectIds:["p1"],firstLink:null} as never,deps(g));
  const writes=g.s.writes.length;
  const found=await settleLinkOperation(pm,second.operationId,{projectId:"p1"},deps(g));
  assert.deepEqual([found.operationState,found.current,g.s.writes.length,g.s.links[0].revision],["linked",{status:"linked",autoTicket:true},writes,4]);
});

test("settling writes nothing but the attempt: the HubSpot Project's revision and a review it waits for stay as they are (design §6.5)",async()=>{
  let f=fakeDb({links:[shared({revision:5})],projects:[local("p1")]});
  let operationId=opened(f.s,pm,"L",["p1"]);
  assert.equal((await settleLinkOperation(pm,operationId,{projectId:"p1"},deps(f))).operationState,"voided");
  assert.deepEqual([f.s.writes.filter(w=>!w.includes("audit_logs")),f.s.links[0].revision,f.s.opWrites],[[],5,[osql.O05]]);
  // The HubSpot Project waits for a review: an attempt opened before that is voided all the same, and the review is left alone.
  f=fakeDb({links:[shared({sync_state:"pending_review",conflict_snapshot_json:"{}"})],projects:[local("p1")]});
  operationId=opened(f.s,pm,"L",["p1"]);
  assert.equal((await settleLinkOperation(pm,operationId,{projectId:"p1"},deps(f))).operationState,"voided");
  assert.deepEqual([f.s.writes.filter(w=>!w.includes("audit_logs")),f.s.links[0].revision,f.s.links[0].sync_state],[[],3,"pending_review"]);
});

test("settling says when the project is linked to another HubSpot Project, names none, and still ends the attempt (design §6.5)",async()=>{
  // An attempt to link p1 to L, while p1 is linked to M.
  let f=fakeDb({links:[shared(),shared({id:"M",external_project_id:"5002"})],bindings:[binding("p1",{project_link_id:"M"})],projects:[local("p1")]});
  let operationId=opened(f.s,pm,"L",["p1"]);
  const answer=await settleLinkOperation(pm,operationId,{projectId:"p1"},deps(f));
  assert.deepEqual([answer.operationState,answer.current],["voided",{status:"elsewhere"}]);
  assert.ok(!JSON.stringify(answer.current).includes("M") && !JSON.stringify(answer).includes("5002"),"the other Project is not named");
  assert.deepEqual([f.s.writes.filter(w=>!w.includes("audit_logs")),f.s.links.map(l=>l.revision)],[[],[3,3]]);
  // Linked one-to-one.
  f=fakeDb({links:[shared(),unlinked({id:"O",external_project_id:"5003",project_id:"p1",client_id:"client",sync_state:"synced"})],projects:[local("p1")]});
  operationId=opened(f.s,pm,"L",["p1"]);
  assert.deepEqual((await settleLinkOperation(pm,operationId,{projectId:"p1"},deps(f))).current,{status:"elsewhere"});
  // What the edit form reads says the project is linked (to its own one-to-one Project), and that the attempt ended.
  const read=await linkOperationOf(pm,{projectId:"p1"},deps(f));
  assert.deepEqual([read.current,read.operation?.state,read.operation?.live,read.operation?.mine],[{status:"linked",autoTicket:true,linkId:"O"},"voided",false,true]);
});

test("while an attempt is open no other attempt of the project starts; once settled, its late request is refused even after the project was linked elsewhere and taken off again (design §6.5)",async()=>{
  const state=():Partial<State>=>({links:[shared(),shared({id:"M",external_project_id:"5002"})],bindings:[binding("p0"),binding("p9",{project_link_id:"M"})],
    projects:[local("p0",{project_owner_email:"other@example.test"}),local("p9",{project_owner_email:"other@example.test"}),local("p1")]});
  const f=fakeDb(state());
  const toL=await open(f,pm,"L",["p1"]);
  // While the request to L is reading HubSpot: an attempt to M cannot start. Once L's attempt is settled, p1 is linked to M
  // and taken off M again.
  let refusedM:unknown;
  const late=deps(f,async()=>{
    refusedM=await settleOf(open(f,pm,"M",["p1"]));
    await settleLinkOperation(pm,toL.operationId,{projectId:"p1"},deps(f));
    const toM=await open(f,pm,"M",["p1"]);
    await bindRaw(pm,"M",{operationId:toM.operationId,revision:3,projectIds:["p1"],firstLink:null} as never,deps(f,project({},{id:"5002"})));
    await unbindProject(pm,"M","p1",{revision:4},deps(f));
    return project();
  });
  assert.deepEqual(await settleOf(bindRaw(pm,"L",{operationId:toL.operationId,revision:3,projectIds:["p1"],firstLink:null} as never,late)),[409,"HUBSPOT_LINK_OPERATION_ENDED"]);
  assert.deepEqual(refusedM,[409,"HUBSPOT_LINK_IN_PROGRESS"]);
  assert.deepEqual([f.s.bindings.filter(b=>b.project_id==="p1"),f.s.links.find(l=>l.id==="L")!.revision],[[],3],"p1 is linked to neither, and L never moved");
  // Without the settling nothing else could start, and the request to L is written.
  const g=fakeDb(state());
  const again=await open(g,pm,"L",["p1"]);
  await bindRaw(pm,"L",{operationId:again.operationId,revision:3,projectIds:["p1"],firstLink:null} as never,deps(g));
  assert.deepEqual(g.s.bindings.filter(b=>b.project_id==="p1").map(b=>b.project_link_id),["L"]);
});

// N02 (Codex review 4): what the release of a one-to-one Project's Tickets answers is held to what the summary names.
test("releasing the Tickets of a one-to-one HubSpot Project answers with the ones the page may name; the others are released and only counted (N02)",async()=>{
  // p1 is linked one-to-one to O, whose Project lists: 9001, the Ticket of p9 (linked many-to-one to L), with 9003 merged into
  // it; 9002, the Ticket of p8 (linked one-to-one elsewhere); 9004, what was read back of a create of p9 that is still being
  // confirmed; 9005, nobody's.
  const snapshotOf=JSON.stringify(safeProject(project({},{id:"5003",ticketIds:["9001","9002","9003","9004","9005"]})));
  const state=(extra:Partial<State>={}):Partial<State>=>({links:[shared(),unlinked({id:"O",external_project_id:"5003",project_id:"p1",client_id:"client",sync_state:"synced",raw_snapshot_json:snapshotOf})],
    bindings:[binding("p9")],projects:[local("p1"),local("p8",{project_owner_email:"other@example.test"}),local("p9",{project_owner_email:"other@example.test"})],
    tickets:[ticket("01","p9",{external_object_id:"9001"}),ticket("02","p8",{external_object_id:"9002"}),
      ticket("06","p9",{external_object_id:null,head_sequence_no:5,conflict_snapshot_json:JSON.stringify({remote:{id:"9004"}})})],
    aliases:[{link_id:"01",external_object_id:"9001"},{link_id:"01",external_object_id:"9003"},{link_id:"02",external_object_id:"9002"}],
    jobs:[{sequence_no:5,link_id:"06",operation:"create",state:"uncertain",dispatched_ms:9,remote_object_id:null}],...extra});
  let f=fakeDb(state());
  const answer=await releaseExistingTickets(pm,"O",{revision:3},f.db);
  assert.deepEqual(answer,{linkId:"O",revision:4,released:["9002","9005"],releasedElsewhere:3});
  const sent=JSON.stringify(answer);
  for(const secret of ["9001","9003","9004","p9"]) assert.ok(!sent.includes(secret),secret);
  // What is released, and what is recorded, is all of it: the project waits for none of them any more.
  assert.deepEqual(JSON.parse(String(f.s.links.find(l=>l.id==="O")!.released_ticket_ids)),["9001","9002","9003","9004","9005"]);
  assert.deepEqual(f.s.audits.map(a=>[a.action,a.details.released]),[["hubspot.project.release_tickets",["9001","9002","9003","9004","9005"]]]);
  // A create of a project linked many-to-one was sent and nothing of its Ticket is known: a Ticket nobody owns may be that
  // one, so it is released and counted, not named.
  f=fakeDb(state({tickets:[ticket("01","p9",{external_object_id:"9001"}),ticket("02","p8",{external_object_id:"9002"}),ticket("06","p9",{external_object_id:null,head_sequence_no:5})]}));
  assert.deepEqual(await releaseExistingTickets(pm,"O",{revision:3},f.db),{linkId:"O",revision:4,released:["9002"],releasedElsewhere:2,releasedUnsettled:2});
  // Nobody else's Ticket among them: the answer is the one of before.
  f=fakeDb(state({bindings:[],tickets:[ticket("02","p8",{external_object_id:"9002"})],aliases:[],jobs:[]}));
  assert.deepEqual(await releaseExistingTickets(pm,"O",{revision:3},f.db),{linkId:"O",revision:4,released:["9001","9002","9003","9004","9005"]});
});

test("settling is only for the PM's own attempt, on projects it manages now; anything else is a missing attempt (design §6.5, D04)",async()=>{
  const state=():Partial<State>=>({links:[shared(),theirs()],projects:[local("p1"),local("p8",{project_owner_email:"other@example.test"})],locks:[]});
  const cases:[string,(f:Fake)=>Promise<unknown>,unknown[]][]=[
    ["sales",f=>settleLinkOperation(sales,opened(f.s,pm,"L",["p1"]),{projectId:"p1"},deps(f)),[403,"HUBSPOT_FORBIDDEN"]],
    ["another PM's attempt",f=>settleLinkOperation(pm,opened(f.s,stranger,"L",["p8"]),{projectId:"p8"},deps(f)),[404,"HUBSPOT_NOT_FOUND"]],
    ["another PM's attempt on its own project",f=>{const id=opened(f.s,stranger,"L",["p1"]);return settleLinkOperation(pm,id,{projectId:"p1"},deps(f))},[404,"HUBSPOT_NOT_FOUND"]],
    ["a project not of the attempt",f=>settleLinkOperation(pm,opened(f.s,pm,"L",["p1"]),{projectId:"p8"},deps(f)),[404,"HUBSPOT_NOT_FOUND"]],
    ["no such attempt",f=>settleLinkOperation(pm,"op-missing-0001",{projectId:"p1"},deps(f)),[404,"HUBSPOT_NOT_FOUND"]],
    ["no project",f=>settleLinkOperation(pm,opened(f.s,pm,"L",["p1"]),{},deps(f)),[422,"HUBSPOT_INVALID_FIELD"]],
    ["a field of another kind",f=>settleLinkOperation(pm,opened(f.s,pm,"L",["p1"]),{projectId:"p1",revision:3},deps(f)),[422,"HUBSPOT_INVALID_FIELD"]],
    ["an ID that is not one",f=>settleLinkOperation(pm,"x",{projectId:"p1"},deps(f)),[422,"HUBSPOT_INVALID_FIELD"]],
  ];
  for(const [name,work,expected] of cases) {
    const f=fakeDb(state());
    assert.deepEqual(await settleOf(work(f)),expected,name);
    assert.deepEqual([f.s.writes,f.s.opWrites,f.s.ops.every(o=>o.state==="open")],[[],[],true],name);
  }
  // A project that was deleted, or is under a deletion lock, is nobody's to settle.
  for(const patch of [{projects:[local("p1",{deleted_at:time})]},{locks:["project:p1"]}] as Partial<State>[]) {
    const f=fakeDb({...state(),...patch});
    assert.deepEqual(await settleOf(settleLinkOperation(pm,opened(f.s,pm,"L",["p1"]),{projectId:"p1"},deps(f))),[404,"HUBSPOT_NOT_FOUND"]);
    assert.deepEqual(f.s.opWrites,[]);
  }
});

test("settling locks the project before the attempt's rows, as a link does (design §6.5)",async()=>{
  const f=fakeDb({links:[shared()],projects:[local("p1")]});
  await settleLinkOperation(pm,opened(f.s,pm,"L",["p1"]),{projectId:"p1"},deps(f));
  const order=f.s.trace.filter(statement=>[sql.B07,osql.O01,osql.O05].includes(statement as never));
  assert.deepEqual(order,[sql.B07,osql.O01,osql.O05]);
});

test("the attempt routes: opening and settling are same-origin JSON writes with their own fields, reading is a read, and the revision settle is gone (design §6.5)",async()=>{
  const {readFile}=await import("node:fs/promises");
  const at=(path:string)=>readFile(new URL("../app/api/integrations/hubspot/"+path,import.meta.url),"utf8");
  const operations=await at("_operations.ts");
  assert.match(operations,/linkOpen:\["operationId","linkId","projectIds","versions"\]/);
  assert.match(operations,/linkOperation:\[\],linkSettle:\["projectId"\]/);
  assert.match(operations,/link:\["operationId","revision","projectIds","confirmCompanyId","autoTicket","confirmedCandidates","firstLink"\]/);
  assert.ok(!operations.includes("settleLinkAttempt") && !/settle:\["revision"\]/.test(operations));
  assert.match(operations,/op==="linkState" \|\| op==="linkOperation" \|\| op==="summaryBindings";/);
  assert.ok(operations.includes('case "linkOpen": result=await openLinkOperation(actor,input,binding());break;'));
  assert.ok(operations.includes('case "linkSettle": result=await settleLinkOperation(actor,String(linkId ?? ""),input,binding());break;'));
  assert.match(await at("project-links/operations/route.ts"),/export async function GET[^]*"linkOperation"[^]*export async function POST[^]*"linkOpen"/);
  assert.match(await at("project-links/operations/[operationId]/settle/route.ts"),/export async function POST[^]*hubspotEndpoint\(request,"linkSettle",operationId\)/);
  assert.doesNotMatch(await at("project-links/[id]/bindings/[projectId]/route.ts"),/export async function POST/);
});

// Opening (design §6.5): who may, for what, and what the same attempt asked again is told.
test("opening an attempt: one row per project with one time, ten minutes to send it, and the same attempt asked again is told as it is (design §6.5, D01)",async()=>{
  const f=fakeDb({links:[shared()],projects:[local("p2"),local("p1")]});
  const first=await open(f,pm,"L",["p2","p1"],"op-pair-0001");
  assert.deepEqual(first,{operationId:"op-pair-0001",linkId:"L",projectIds:["p1","p2"],state:"open",openedMs:now,expiresMs:now+linkOperationTtlMs});
  assert.deepEqual(f.s.ops.map(o=>[o.project_id,o.state,o.opened_ms,o.expires_ms,o.project_count,o.projects_digest,o.actor_email]),
    [["p1","open",now,now+linkOperationTtlMs,2,projectsDigest(["p1","p2"]),"pm@example.test"],["p2","open",now,now+linkOperationTtlMs,2,projectsDigest(["p1","p2"]),"pm@example.test"]]);
  // Asked again (its answer was lost): the same, in any order, no new row and no more time.
  assert.deepEqual(await openLinkOperation(pm,{operationId:"op-pair-0001",linkId:"L",projectIds:["p1","p2"],versions:{p1:0,p2:0}},deps(f)),{...first});
  assert.equal(f.s.ops.length,2);
  // Ended, it stays ended: asked again it is told as it ended, never opened again.
  await settleLinkOperation(pm,"op-pair-0001",{projectId:"p1"},deps(f));
  const again=await openLinkOperation(pm,{operationId:"op-pair-0001",linkId:"L",projectIds:["p1","p2"],versions:{p1:now,p2:now}},deps(f));
  assert.deepEqual([again.state,f.s.ops.map(o=>o.state)],["voided",["voided","voided"]]);
  // The same ID with anything else is another attempt's: refused, and nothing changes.
  for(const [name,input] of [["another HubSpot Project",{linkId:"M",projectIds:["p1","p2"]}],["other projects",{linkId:"L",projectIds:["p1"]}]] as [string,Row][]) {
    const g=fakeDb({links:[shared(),shared({id:"M",external_project_id:"5002"})],projects:[local("p2"),local("p1")]});
    await open(g,pm,"L",["p1","p2"],"op-pair-0002");
    const ids=input.projectIds as string[];
    assert.deepEqual(await settleOf(openLinkOperation(pm,{operationId:"op-pair-0002",...input,versions:Object.fromEntries(ids.map(id=>[id,now]))},deps(g))),[409,"HUBSPOT_LINK_OPERATION_CONFLICT"],name);
    assert.deepEqual(g.s.ops.map(o=>[o.project_id,o.state,o.project_link_id]),[["p1","open","L"],["p2","open","L"]],name);
  }
  const h=fakeDb({links:[shared()],projects:[local("p1"),local("p8",{project_owner_email:"other@example.test"})]});
  opened(h.s,stranger,"L",["p8"],{operation_id:"op-theirs-0001"});
  assert.deepEqual(await settleOf(openLinkOperation(pm,{operationId:"op-theirs-0001",linkId:"L",projectIds:["p1"],versions:{p1:0}},deps(h))),[409,"HUBSPOT_LINK_OPERATION_CONFLICT"]);
});

test("opening is refused while another attempt of the project is open, told of only where it is the PM's own; one past its time is voided and holds nothing (design §6.5, D04, D05)",async()=>{
  const f=fakeDb({links:[shared(),shared({id:"M",external_project_id:"5002",raw_snapshot_json:JSON.stringify(safeProject(project({hs_name:"Other package"},{id:"5002"})))})],projects:[local("p1")]});
  const first=await open(f,pm,"L",["p1"]);
  const refused=await openLinkOperation(pm,{operationId:"op-second-0001",linkId:"M",projectIds:["p1"],versions:{p1:first.openedMs}},deps(f)).catch(error=>error);
  assert.deepEqual([refused.status,refused.code,refused.operation,refused.expiresMs],[409,"HUBSPOT_LINK_IN_PROGRESS",
    {operationId:first.operationId,linkId:"L",externalProjectId:"5001",name:"Clinic package"},first.expiresMs]);
  // Another PM's attempt on the project (its PM changed since): only until when.
  const g=fakeDb({links:[shared()],projects:[local("p1")]});
  const theirsId=opened(g.s,stranger,"L",["p1"]);
  const busy=await openLinkOperation(pm,{operationId:"op-second-0002",linkId:"L",projectIds:["p1"],versions:versionsOf(g.s,["p1"])},deps(g)).catch(error=>error);
  assert.deepEqual([busy.code,busy.operation,busy.expiresMs],["HUBSPOT_LINK_IN_PROGRESS",null,now+linkOperationTtlMs]);
  assert.ok(!JSON.stringify(busy).includes(theirsId));
  // Past its time it holds nothing: it is voided whole, and the new attempt is opened strictly after it.
  const h=fakeDb({links:[shared()],projects:[local("p1")]});
  opened(h.s,pm,"L",["p1"],{opened_ms:now-linkOperationTtlMs-5,expires_ms:now});
  const next=await openLinkOperation(pm,{operationId:"op-after-0001",linkId:"L",projectIds:["p1"],versions:versionsOf(h.s,["p1"])},deps(h));
  assert.deepEqual([h.s.ops.map(o=>o.state),next.openedMs],[["voided","open"],now]);
  // Two attempts in the same millisecond still have an order: the later is opened after the earlier.
  await settleLinkOperation(pm,"op-after-0001",{projectId:"p1"},deps(h));
  const third=await openLinkOperation(pm,{operationId:"op-after-0002",linkId:"L",projectIds:["p1"],versions:versionsOf(h.s,["p1"])},deps(h));
  assert.equal(third.openedMs,now+1);
});

test("opening is refused when another attempt was opened since the page read the project: the latest choice stands (design §6.5, D03)",async()=>{
  const f=fakeDb({links:[shared(),shared({id:"M",external_project_id:"5002"})],projects:[local("p1")]});
  // Two forms read the project before either opened anything.
  const read=versionsOf(f.s,["p1"]);
  const b=await openLinkOperation(pm,{operationId:"op-form-b-0001",linkId:"M",projectIds:["p1"],versions:read},deps(f));
  await settleLinkOperation(pm,b.operationId,{projectId:"p1"},deps(f));
  // The first form's opening arrives late: B came after what it read, so it is refused, and nothing of it is written.
  assert.deepEqual(await settleOf(openLinkOperation(pm,{operationId:"op-form-a-0001",linkId:"L",projectIds:["p1"],versions:read},deps(f))),[409,"HUBSPOT_LINK_SUPERSEDED"]);
  assert.deepEqual(f.s.ops.map(o=>o.operation_id),["op-form-b-0001"]);
  // Read again, it opens.
  assert.equal((await openLinkOperation(pm,{operationId:"op-form-a-0002",linkId:"L",projectIds:["p1"],versions:versionsOf(f.s,["p1"])},deps(f))).state,"open");
});

test("opening is for the PM's own projects of one customer and a HubSpot Project it may see that can take them now (design §6.5, D04)",async()=>{
  const state=():Partial<State>=>({links:[shared(),theirs(),shared({id:"W",sync_state:"pending_review",conflict_snapshot_json:"{}"})],
    projects:[local("p1"),local("p2",{client_id:"other"}),local("p8",{project_owner_email:"other@example.test"}),local("p7",{deleted_at:time})],locks:[]});
  const cases:[string,unknown,Row,Partial<HubSpotConfig>,unknown[]][]=[
    ["sales",sales,{linkId:"L",projectIds:["p1"]},{},[403,"HUBSPOT_FORBIDDEN"]],
    ["another PM's project",pm,{linkId:"L",projectIds:["p8"]},{},[404,"HUBSPOT_NOT_FOUND"]],
    ["a deleted project",pm,{linkId:"L",projectIds:["p7"]},{},[404,"HUBSPOT_NOT_FOUND"]],
    ["projects of two customers",pm,{linkId:"L",projectIds:["p1","p2"]},{},[422,"HUBSPOT_INVALID_FIELD"]],
    ["a HubSpot Project it may not see",pm,{linkId:"T",projectIds:["p1"]},{},[404,"HUBSPOT_NOT_FOUND"]],
    ["no such HubSpot Project",pm,{linkId:"missing",projectIds:["p1"]},{},[404,"HUBSPOT_NOT_FOUND"]],
    ["one waiting for a review",pm,{linkId:"W",projectIds:["p1"]},{},[409,"HUBSPOT_PROJECT_ON_HOLD"]],
    ["linking switched off",pm,{linkId:"L",projectIds:["p1"]},{sharedBindingEnabled:false},[409,"HUBSPOT_BINDING_DISABLED"]],
  ];
  for(const [name,who,input,extra,expected] of cases) {
    const f=fakeDb(state()),ids=input.projectIds as string[];
    assert.deepEqual(await settleOf(openLinkOperation(who as never,{operationId:"op-case-0001",...input,versions:Object.fromEntries(ids.map(id=>[id,0]))},deps(f,project(),extra))),expected,name);
    assert.deepEqual(f.s.ops,[],name);
  }
  const f=fakeDb({...state(),locks:["project:p1"]});
  assert.deepEqual(await settleOf(openLinkOperation(pm,{operationId:"op-case-0002",linkId:"L",projectIds:["p1"],versions:{p1:0}},deps(f))),[404,"HUBSPOT_NOT_FOUND"]);
  // What is asked must be whole and well formed.
  for(const input of [{operationId:"short",linkId:"L",projectIds:["p1"],versions:{p1:0}},{operationId:"op-case-0003",linkId:"L",projectIds:["p1","p1"],versions:{p1:0}},
    {operationId:"op-case-0003",linkId:"L",projectIds:["p1"]},{operationId:"op-case-0003",linkId:"L",projectIds:["p1"],versions:{p1:-1}},
    {operationId:"op-case-0003",linkId:"L",projectIds:["p1"],versions:{p1:0,p2:0}},{operationId:"op-case-0003",linkId:"L",projectIds:[],versions:{}}])
    assert.deepEqual(await settleOf(openLinkOperation(pm,input,deps(fakeDb(state())))),[422,"HUBSPOT_INVALID_FIELD"],JSON.stringify(input));
});

// Linking (design §6.5): only for the attempt it was opened as, and ending it.
test("a link is sent for its own open attempt only; a request that is not the attempt's ends nothing (design §6.5, D02)",async()=>{
  const state=():Partial<State>=>({links:[shared(),shared({id:"M",external_project_id:"5002"})],bindings:[binding("p0")],
    projects:[local("p0",{project_owner_email:"other@example.test"}),local("p1"),local("p2")]});
  const send=(f:Fake,operationId:string,linkId="L",projectIds=["p1"],more:Row={})=>settleOf(bindRaw(pm,linkId,{operationId,revision:3,projectIds,firstLink:null,...more} as never,deps(f)));
  let f=fakeDb(state());
  assert.deepEqual(await settleOf(bindRaw(pm,"L",{revision:3,projectIds:["p1"],firstLink:null} as never,deps(f))),[422,"HUBSPOT_INVALID_FIELD"],"no attempt");
  assert.deepEqual(await send(f,"op-missing-0001"),[404,"HUBSPOT_NOT_FOUND"],"no such attempt");
  const theirsId=opened(f.s,stranger,"L",["p1"]);
  assert.deepEqual(await send(f,theirsId),[404,"HUBSPOT_NOT_FOUND"],"another PM's attempt");
  f=fakeDb(state());
  let operationId=opened(f.s,pm,"L",["p1"]);
  assert.deepEqual(await send(f,operationId,"M"),[409,"HUBSPOT_LINK_OPERATION_CONFLICT"],"another HubSpot Project");
  assert.deepEqual(await send(f,operationId,"L",["p1","p2"]),[409,"HUBSPOT_LINK_OPERATION_CONFLICT"],"other projects");
  // A request of the attempt asking for something else than its first request did (§3.2).
  f.s.ops[0].request_digest="0".repeat(64);
  assert.deepEqual(await send(f,operationId),[409,"HUBSPOT_LINK_OPERATION_CONFLICT"],"another choice");
  assert.deepEqual([f.s.ops.map(o=>[o.state,o.request_digest]),f.s.bindings.filter(b=>b.project_id==="p1")],[[["open","0".repeat(64)]],[]],"none of them ended it");
  // Past its time: voided there, and told so.
  f=fakeDb(state());
  operationId=opened(f.s,pm,"L",["p1"],{expires_ms:now});
  assert.deepEqual([await send(f,operationId),f.s.ops[0].state,f.s.bindings.filter(b=>b.project_id==="p1")],[[409,"HUBSPOT_LINK_OPERATION_ENDED"],"voided",[]]);
  // One of a selection deleted since: the attempt is not whole any more, and nothing of it is written.
  f=fakeDb(state());
  operationId=opened(f.s,pm,"L",["p1","p2"]);
  f.s.ops=f.s.ops.filter(o=>o.project_id!=="p2");
  assert.deepEqual([await send(f,operationId,"L",["p1"]),f.s.bindings.filter(b=>b.project_id==="p1")],[[409,"HUBSPOT_LINK_OPERATION_ENDED"],[]]);
});

test("a link ends its attempt: linked when written, refused when refused, and a read of HubSpot that fails ends it refused unless another request of it linked meanwhile (design §6.5, D02)",async()=>{
  const state=():Partial<State>=>({links:[shared(),shared({id:"M",external_project_id:"5002"})],bindings:[binding("p0")],
    projects:[local("p0",{project_owner_email:"other@example.test"}),local("p1")]});
  let f=fakeDb(state());
  let operationId=opened(f.s,pm,"L",["p1"]);
  await bindRaw(pm,"L",{operationId,revision:3,projectIds:["p1"],firstLink:null} as never,deps(f));
  assert.deepEqual(f.s.ops.map(o=>[o.state,o.ended_ms]),[["linked",now]]);
  // Refused: the project is linked to M already. The refusal is told, and the attempt ended with it.
  f=fakeDb({...state(),bindings:[binding("p0"),binding("p1",{project_link_id:"M"})]});
  operationId=opened(f.s,pm,"L",["p1"]);
  const refused=await refusal(bindRaw(pm,"L",{operationId,revision:3,projectIds:["p1"],firstLink:null} as never,deps(f)));
  assert.deepEqual([refused.code,refused.rejected,f.s.ops.map(o=>o.state)],["HUBSPOT_BIND_REFUSED",[["p1","ALREADY_LINKED"]],["refused"]]);
  // Refused before HubSpot was read (another revision): the same.
  f=fakeDb(state());
  operationId=opened(f.s,pm,"L",["p1"]);
  assert.deepEqual([await settleOf(bindRaw(pm,"L",{operationId,revision:2,projectIds:["p1"],firstLink:null} as never,deps(f))),f.s.ops.map(o=>o.state)],[[409,"HUBSPOT_CONFLICT"],["refused"]]);
  // HubSpot cannot be read: nothing was written, so the attempt ends refused and the failure is told.
  f=fakeDb(state());
  operationId=opened(f.s,pm,"L",["p1"]);
  const down=deps(f,async()=>{throw Object.assign(Error("down"),{status:503})});
  assert.deepEqual([await settleOf(bindRaw(pm,"L",{operationId,revision:3,projectIds:["p1"],firstLink:null} as never,down)),f.s.ops.map(o=>o.state)],[[503,"HUBSPOT_UNAVAILABLE"],["refused"]]);
  // The same, while another request of the same attempt linked meanwhile: that is what is told, never a refusal.
  f=fakeDb(state());
  operationId=opened(f.s,pm,"L",["p1"]);
  const twice=deps(f,async()=>{
    await bindRaw(pm,"L",{operationId,revision:3,projectIds:["p1"],firstLink:null} as never,deps(f));
    throw Object.assign(Error("down"),{status:503});
  });
  assert.deepEqual([await settleOf(bindRaw(pm,"L",{operationId,revision:3,projectIds:["p1"],firstLink:null} as never,twice)),f.s.ops.map(o=>o.state),
    f.s.bindings.filter(b=>b.project_id==="p1").length],[[409,"HUBSPOT_LINK_OPERATION_ENDED"],["linked"],1]);
});

// Reading (design §6.5, D05): what the edit form goes by.
test("reading what the edit form goes by: the project's link now, its version and its latest attempt, told of only where it is the PM's own (design §6.5, D05)",async()=>{
  const f=fakeDb({links:[shared(),theirs()],bindings:[binding("p0")],projects:[local("p0",{project_owner_email:"other@example.test"}),local("p1"),local("p9",{project_owner_email:"other@example.test"})]});
  assert.deepEqual(await linkOperationOf(pm,{projectId:"p1"},deps(f)),{projectId:"p1",current:{status:"unlinked"},version:0,operation:null});
  const {operationId,openedMs,expiresMs}=await open(f,pm,"L",["p1"]);
  assert.deepEqual(await linkOperationOf(pm,{projectId:"p1"},deps(f)),{projectId:"p1",current:{status:"unlinked"},version:openedMs,
    operation:{state:"open",mine:true,live:true,expiresMs,endedMs:null,operationId,target:{linkId:"L",externalProjectId:"5001",name:"Clinic package"}}});
  // Past its time: not live, though nothing was written yet (a read writes nothing).
  f.s.ops[0].expires_ms=now;
  const past=await linkOperationOf(pm,{projectId:"p1"},deps(f));
  assert.deepEqual([past.operation?.state,past.operation?.live,f.s.opWrites.length],["open",false,1]);
  // Another PM's attempt on the project: how it stands and until when, not which one nor to what.
  const g=fakeDb({links:[shared()],projects:[local("p1")]});
  opened(g.s,stranger,"L",["p1"]);
  const theirsRead=await linkOperationOf(pm,{projectId:"p1"},deps(g));
  assert.deepEqual(theirsRead.operation,{state:"open",mine:false,live:true,expiresMs:now+linkOperationTtlMs,endedMs:null});
  // Linked to a HubSpot Project the PM may not see: linked all the same, without which.
  const h=fakeDb({links:[unlinked({id:"T2",external_project_id:"5010",project_id:"p1",client_id:"client",sync_state:"synced"})],projects:[local("p1")],locks:[]});
  const hiddenRow=h.s.links[0];
  // The row is p1's own one-to-one link: visible. Made not visible: another customer's.
  hiddenRow.client_id="other";
  assert.deepEqual((await linkOperationOf(pm,{projectId:"p1"},deps(h))).current,{status:"linked",autoTicket:true});
  // Who may read: the PM of the project only.
  for(const [who,projectId,status] of [[sales,"p1",403],[pm,"p9",404],[pm,"missing",404]] as [unknown,string,number][])
    assert.equal((await settleOf(linkOperationOf(who as never,{projectId},deps(f))))[0],status,projectId);
});

// M03: a Project that cannot be chosen yet does not take the place of one that can.
test("candidates: Projects that wait for a Ticket to be settled do not crowd out the ones that can be chosen (M03)",async()=>{
  // 50 unlinked Projects, each with a Ticket that may be the one being created; then one without any.
  const links=Array.from({length:50},(_,i)=>unlinked({id:"W"+String(i).padStart(2,"0"),external_project_id:String(70000+i),raw_snapshot_json:snapshot(String(70000+i),"22",{},[String(880000+i)])}));
  links.push(unlinked({id:"FREE",external_project_id:"71000",raw_snapshot_json:snapshot("71000","22")}));
  const f=fakeDb({links,projects:[local("p9",{project_owner_email:"other@example.test"})],tickets:[ticket("07","p9",{external_object_id:null,head_sequence_no:5})],jobs:[sentCreate("07")]});
  const {candidates,truncated}=await projectCandidates(pm,{clientId:"client"},deps(f));
  const free=candidates.filter(c=>!c.blocked).map(c=>c.id);
  assert.deepEqual(free,["FREE"],"the one that can be chosen is listed");
  assert.equal(candidates[0].id,"FREE","and before the ones that wait");
  assert.deepEqual([candidates.length,truncated,candidates.slice(1).every(c=>c.blocked==="tickets_unsettled" && !c.ticketIds?.length && c.baselineDigest===undefined)],[50,true,true]);
});

test("candidates: 300 Projects that wait do not hide the 301st, which can be chosen and is listed first (M03, Codex review 4)",async()=>{
  const links=Array.from({length:300},(_,i)=>unlinked({id:"W"+String(i).padStart(3,"0"),external_project_id:String(700000+i),raw_snapshot_json:snapshot(String(700000+i),"22",{},[String(8800000+i)])}));
  links.push(unlinked({id:"FREE",external_project_id:"710000",raw_snapshot_json:snapshot("710000","22")}));
  const f=fakeDb({links,projects:[local("p9",{project_owner_email:"other@example.test"})],tickets:[ticket("07","p9",{external_object_id:null,head_sequence_no:5})],jobs:[sentCreate("07")]});
  const {candidates,truncated}=await projectCandidates(pm,{clientId:"client"},deps(f));
  assert.deepEqual([candidates[0].id,candidates.filter(c=>!c.blocked).map(c=>c.id),candidates.length,truncated],["FREE",["FREE"],50,true]);
});

// N10: a number shorter than the IDs the search box takes for one is still read as an ID when the PM asks for exactly that.
test("candidates: a Project is read by its ID alone when the page asks for that ID, however short (N10)",async()=>{
  const f=fakeDb({links:[
    shared({id:"S1",external_project_id:"6009999",raw_snapshot_json:snapshot("6009999","22",{hs_name:"Batch 5001 follow-up"})}),
    unlinked({id:"U1",external_project_id:"5001",raw_snapshot_json:snapshot("5001","22",{hs_name:"Alpha"})}),
  ]});
  const found=async(query:Row,extra:Partial<HubSpotConfig>={})=>(await projectCandidates(pm,{clientId:"client",...query},deps(f,project(),extra))).candidates.map(c=>c.id);
  // Typed in the box: a word of a name, and the Project of that ID with it.
  assert.deepEqual(await found({q:"5001"}),["S1","U1"]);
  // Asked for by its ID: that Project and no other.
  assert.deepEqual(await found({id:"5001"}),["U1"]);
  assert.deepEqual(await found({id:"6009999"}),["S1"]);
  assert.deepEqual(await found({id:"7777"}),[]);
  // 38 digits is the longest ID that is read; 39 is not one (Codex review 4: spelt out, not a number turned into text).
  assert.deepEqual(await found({id:"1".repeat(38)}),[]);
  for(const id of ["0501","abc","5001 ","","1".repeat(39)]) assert.deepEqual(await settleOf(projectCandidates(pm,{clientId:"client",id},deps(f))),[422,"HUBSPOT_INVALID_FIELD"],JSON.stringify(id));
  await assert.rejects(projectCandidates(pm,{clientId:"client",id:"5001",q:"x"},deps(f)),{status:422});
  // With linking off there is nothing to read by ID.
  assert.deepEqual(await found({id:"5001"},{sharedBindingEnabled:false}),[]);
});

// N07: after "this project already has a link" nothing was sent that could still arrive, so what is there is only read.
test("the link of one project to one HubSpot Project is read without changing anything (N07)",async()=>{
  let f=fakeDb({links:[shared()],bindings:[binding("p1",{auto_ticket:0})],projects:[local("p1")]});
  assert.deepEqual(await projectLinkState(pm,"L","p1",deps(f)),{linkId:"L",projectId:"p1",linked:true,autoTicket:false});
  // Not linked: the revision stays, so a request that is on its way is not ended by a read.
  f=fakeDb({links:[shared()],projects:[local("p1")]});
  assert.deepEqual(await projectLinkState(pm,"L","p1",deps(f)),{linkId:"L",projectId:"p1",linked:false});
  assert.deepEqual([f.s.writes,f.s.audits,f.s.links[0].revision],[[],[],3]);
  f=fakeDb({links:[shared(),shared({id:"M",external_project_id:"5002"})],bindings:[binding("p1",{project_link_id:"M"})],projects:[local("p1")]});
  assert.deepEqual(await projectLinkState(pm,"L","p1",deps(f)),{linkId:"L",projectId:"p1",linked:false,elsewhere:true});
  // The same people as settling: the PM's own project, and a HubSpot Project it could be linked to.
  const hiddenFrom:[unknown,string,string,number][]=[[sales,"L","p1",403],[pm,"L","p8",404],[pm,"missing","p1",404],[pm,"X","p1",404]];
  for(const [who,linkId,projectId,status] of hiddenFrom) {
    f=fakeDb({links:[shared(),shared({id:"X",external_project_id:"5004",client_id:"other",confirmed_company_id:"30"})],projects:[local("p1"),local("p8",{project_owner_email:"other@example.test"})]});
    assert.equal((await settleOf(projectLinkState(who as never,linkId,projectId,deps(f))))[0],status,`${linkId}/${projectId}`);
    assert.deepEqual(f.s.writes,[]);
  }
  const {readFile}=await import("node:fs/promises");
  const at=(path:string)=>readFile(new URL("../app/api/integrations/hubspot/"+path,import.meta.url),"utf8");
  const operations=await at("_operations.ts");
  assert.match(operations,/const query=reads \|\| op==="projects" \|\| op==="project" \|\| op==="candidates" \|\| op==="linkState" \|\| op==="linkOperation" \|\| op==="summaryBindings";/);
  assert.ok(operations.includes('case "linkState": result=await projectLinkState(actor,localId(linkId),localId(projectId),binding());break;'));
  assert.match(await at("project-links/[id]/bindings/[projectId]/route.ts"),/export async function GET[^]*hubspotEndpoint\(request,"linkState",id,projectId\)/);
});

// --- Round 7A, Codex review 5 (N02): a Ticket is one Ticket by every ID AIGC recorded for it ---
// Link 41 is a Ticket nobody has taken: 9041, with 9006 merged into it (a merge in HubSpot). A create of p9 is still being
// confirmed, and what it knows of its Ticket names 9006. So 9041 is that create's Ticket too, wherever it is listed.
const merged=(create:Row={}):Partial<State>=>({
  tickets:[ticket("41","",{project_id:null,language_project_id:null,external_object_id:"9041",sync_state:"staging"}),
    ticket("06","p9",{external_object_id:null,head_sequence_no:5,conflict_snapshot_json:JSON.stringify({remote:{id:"9005",properties:{hs_merged_object_ids:"9006"}}})})],
  aliases:[{link_id:"41",external_object_id:"9041"},{link_id:"41",external_object_id:"9006"}],
  jobs:[{sequence_no:5,link_id:"06",operation:"create",state:"uncertain",dispatched_ms:9,remote_object_id:"9005",...create}]});

test("N02 (review 5): the release of a one-to-one Project's Tickets names none of a create's Ticket, by any of its IDs",async()=>{
  const listing=JSON.stringify(safeProject(project({},{id:"5003",ticketIds:["9041","9006"]})));
  const f=fakeDb({links:[shared(),unlinked({id:"O",external_project_id:"5003",project_id:"p1",client_id:"client",sync_state:"synced",raw_snapshot_json:listing})],
    bindings:[binding("p9")],projects:[local("p1"),local("p9",{project_owner_email:"other@example.test"})],...merged()});
  const answer=await releaseExistingTickets(pm,"O",{revision:3},f.db);
  assert.deepEqual(answer,{linkId:"O",revision:4,released:[],releasedElsewhere:2});
  // Released in full, as before: the project waits for neither.
  assert.deepEqual(JSON.parse(String(f.s.links.find(l=>l.id==="O")!.released_ticket_ids)),["9006","9041"]);
});

test("N02 (review 5): candidates, a first link and a shared Project's groups take a create's Ticket for that create's by any of its IDs",async()=>{
  const state=(extra:Partial<State>={}):Partial<State>=>({links:[unlinked({raw_snapshot_json:snapshot("5001","22",{},["9041","9001"])})],
    projects:[local("p1"),local("p9",{project_owner_email:"other@example.test"})],...merged(),...extra});
  // The candidate names 9001 only; 9041 is counted as another project's.
  let f=fakeDb(state());
  const [offered]=(await projectCandidates(pm,{clientId:"client"},deps(f))).candidates;
  assert.deepEqual([offered.ticketCount,offered.ticketIds,offered.ticketsElsewhere,offered.baselineDigest],[2,["9001"],1,baselineDigest(["9001"])]);
  // A first link leaves 9001 alone, and not 9041: what the PM confirmed is what is recorded.
  f=fakeDb(state());
  const linked=await bindOnce(pm,"L",{revision:3,projectIds:["p1"],firstLink:{baselineCount:1,digest:baselineDigest(["9001"])}} as never,deps(f,project({},{ticketIds:["9041","9001"]})));
  assert.deepEqual([linked.baselineTicketIds,f.s.links[0].baseline_ticket_ids],[["9001"],'["9001"]']);
  // A shared Project that lists 9041: another project's Ticket, not one added by hand.
  f=fakeDb(state({links:[shared({raw_snapshot_json:snapshot("5001","22",{},["9001","9041"])})],bindings:[binding("p1")]}));
  const {ticketSummary}=await hubspotProjectDetail(pm,"L",deps(f));
  assert.deepEqual([ticketSummary.total,ticketSummary.baseline,ticketSummary.elsewhere,ticketSummary.added,ticketSummary.addedTicketIds],[2,1,1,0,[]]);
});

// --- Codex review 6 (N02), decided 2026-12-15: a Ticket that is a project's own stays that project's ---
test("N02 (review 6): a Ticket another project owns is not taken for a create's by an ID merged into it; the release answers as before",async()=>{
  // Link 41 is p8's Ticket (linked one-to-one elsewhere): 9041, with 9006 merged into it. A create of p9 (linked many-to-one)
  // read back a Ticket that 9006 was merged into. The Ticket stays p8's: told as before (one-to-one rows name each other's).
  const listing=JSON.stringify(safeProject(project({},{id:"5003",ticketIds:["9041","9006"]})));
  const f=fakeDb({links:[shared(),unlinked({id:"O",external_project_id:"5003",project_id:"p1",client_id:"client",sync_state:"synced",raw_snapshot_json:listing})],
    bindings:[binding("p9")],projects:[local("p1"),local("p8",{project_owner_email:"other@example.test"}),local("p9",{project_owner_email:"other@example.test"})],
    ...merged(),tickets:[ticket("41","p8",{language_project_id:null,external_object_id:"9041"}),merged().tickets![1]]});
  assert.deepEqual(await releaseExistingTickets(pm,"O",{revision:3},f.db),{linkId:"O",revision:4,released:["9041","9006"]});
});

test("only linked PMs see manual close, the last binding stays while its PATCH is in flight",async()=>{
  const link=shared(),f=fakeDb({links:[link],bindings:[binding("p1")],projects:[local("p1")]});
  const d=deps(f,project(),{manualCloseEnabled:true});
  assert.equal((await hubspotProjectDetail(pm,"L",deps(f))).manualClose,undefined);
  assert.equal((await hubspotProjectDetail(stranger,"L",d)).manualClose,undefined);
  assert.deepEqual((await hubspotProjectDetail(pm,"L",d)).manualClose,{state:"ready"});
  Object.assign(link,{op:"project_complete",op_state:"running",op_dispatched_ms:9,complete_requested_by:"pm@example.test",complete_request_json:"{}"});
  assert.equal((await hubspotProjectDetail(pm,"L",d)).manualClose?.state,"processing");
  await assert.rejects(unbindProject(pm,"L","p1",{revision:3},d),{code:"HUBSPOT_UNBIND_OPEN_WRITES"});
  Object.assign(link,{op_state:"blocked",op_dispatched_ms:null,op_result_code:"REMOTE_STAGE_CHANGED"});
  assert.deepEqual((await hubspotProjectDetail(pm,"L",d)).manualClose,{state:"blocked",reason:"REMOTE_STAGE_CHANGED"});
  Object.assign(link,{origin:"aigc_origin",binding_model:"exclusive",project_id:"p1"});
  assert.equal((await hubspotProjectDetail(pm,"L",d)).manualClose,undefined);
});
