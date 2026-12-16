import { randomUUID } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { hubspotProjectSql as psql } from "./hubspot-project-sql.ts";
import { hubspotSql as sql } from "./hubspot-sql.ts";
import { carryHubSpotDocuments, hsConnection, hsNow, hsRows, hsWrite, one, validHubSpotId, writeScopeAllows, type HubSpotConfig, type HubSpotDatabase } from "./hubspot-integration.ts";
import type { HubSpotProject } from "./hubspot-project.ts";
import { hubspotProjectReviewFlags as sticky } from "../lib/hubspot-contract.ts";
import { activeProject, audit, conflict, forbidden, hidden, invalidField, recheck, sharedProjectPm, type Actor } from "./hubspot-api-access.ts";
import { companyDecision } from "./hubspot-companies.ts";
import { visibleCustomerSql } from "./business-visibility.ts";
import { PublicError } from "../lib/security-controls.ts";

const liveSales="SELECT email FROM accounts WHERE email=? AND access_group='client' AND status='active' AND must_change_password=0 AND NOT EXISTS (SELECT 1 FROM account_permissions d WHERE d.account_email=accounts.email AND d.permission_key='requests.create' AND d.allowed=0) FOR UPDATE";
type Action="accept_new_company"|"restore_hubspot"|"reassign_request";
type NewCustomer={name:string;legalName:string;salesEmail:string;region:string;industry:string};
type Input={revision:number;action:Action;client:{mode:"keep"}|{mode:"existing";clientId:string}|{mode:"new";customer:NewCustomer}|null};
const text=(value:unknown)=>typeof value==="string" && value.trim().length>0 && value.length<=255;
function parse(raw:Record<string,unknown>):Input {
  const {revision,action,client}=raw;
  if(typeof revision!=="number" || !Number.isSafeInteger(revision) || revision<1) throw invalidField();
  if(!["accept_new_company","restore_hubspot","reassign_request"].includes(String(action))) throw invalidField();
  if(action!=="reassign_request") {if(client!==undefined) throw invalidField();return {revision,action:action as Action,client:null};}
  const c=(client ?? {mode:"keep"}) as Record<string,unknown>;
  if(c.mode==="keep") return {revision,action:"reassign_request",client:{mode:"keep"}};
  if(c.mode==="existing" && text(c.clientId)) return {revision,action:"reassign_request",client:{mode:"existing",clientId:c.clientId as string}};
  if(c.mode==="new" && [c.name,c.legalName,c.salesEmail,c.region,c.industry].every(text))
    return {revision,action:"reassign_request",client:{mode:"new",customer:{name:c.name as string,legalName:c.legalName as string,salesEmail:c.salesEmail as string,region:c.region as string,industry:c.industry as string}}};
  throw invalidField();
}
export type ReviewDeps={db:HubSpotDatabase;config:HubSpotConfig;canManageCustomers:boolean;
  setPrimaryCompany?:(externalProjectId:string,companyId:string)=>Promise<void>;
  createCustomer?:(c:PoolConnection,actorEmail:string,input:NewCustomer,now:string)=>Promise<{clientId:string}>;
  wake?:()=>Promise<unknown>};

/** The link under review for a company change, authorized like acknowledgeProjectReview (the project's PM, or the request's;
 * for a HubSpot Project shared by several AIGC projects, the PM of any of them). `projects` are the AIGC projects whose
 * Tickets belong to this HubSpot Project. */
async function reviewedLink(c:PoolConnection,actor:Actor,linkId:string,revision:number) {
  await recheck(c,actor);
  const [link]=await hsRows(c,psql.P06,linkId);
  if(!link || link.origin!=="hubspot" || !link.external_project_id) throw hidden();
  const [request]=link.request_id ? await hsRows(c,sql.B01,link.request_id) : [];
  let projects:string[]=link.project_id ? [String(link.project_id)] : [],managed=projects;
  if(link.binding_model==="shared") {
    const members=await sharedProjectPm(c,actor,String(link.id));
    projects=members.bindings.map(binding=>String(binding.project_id));managed=members.managed;
  }
  else if(link.project_id) await activeProject(c,actor,String(link.project_id),null);
  else if(request) {if(request.pm_email!=null && request.pm_email!==actor.email) throw hidden();}
  else throw hidden();
  const flags=JSON.parse(String(link.intake_flags_json)) as string[];
  if(link.sync_state!=="pending_review" || !flags.includes("ownership_changed") || Number(link.revision)!==revision) throw conflict();
  const current=(JSON.parse(String(link.raw_snapshot_json)) as HubSpotProject).primaryCompanyId;
  return {link,request,flags,projects,managed,current:validHubSpotId(current)?current:null,confirmed:typeof link.confirmed_company_id==="string" && link.confirmed_company_id ? String(link.confirmed_company_id) : null};
}
function afterReview(link:RowDataPacket,flags:string[]) {
  const remaining=flags.filter(flag=>flag!=="ownership_changed");
  // A Project HubSpot no longer has stays in review whatever else is settled: only a read that finds it again releases it.
  const stillReview=remaining.some(flag=>sticky.has(flag) || flag==="remote_project_missing");
  return {flags:JSON.stringify(remaining),state:stillReview?"pending_review":"synced",conflict:stillReview?link.conflict_snapshot_json:null};
}

/** 2026-12-09 plan v3 §2.3: a person resolves a reviewed change of a Project's Primary company in AIGC.
 * - accept_new_company: the new company belongs to the same customer (settings); it becomes the confirmed company.
 * - restore_hubspot: HubSpot is put back to the confirmed company; the next poll sees it restored and resumes the link.
 * - reassign_request: a request not accepted yet moves to the customer of the new company (mapped, chosen or new).
 * An accepted project never changes customer here (user decision 6: a separate feature). */
export async function resolveCompanyChange(actor:Actor,linkId:string,raw:Record<string,unknown>,deps:ReviewDeps) {
  if(actor.role!=="project") throw forbidden();
  const input=parse(raw),{config}=deps;
  if(input.client?.mode==="new" && (!deps.canManageCustomers || !deps.createCustomer)) throw forbidden();
  if(input.action==="restore_hubspot") {
    if(!deps.setPrimaryCompany) throw new PublicError("HubSpot is unavailable.",503,"HUBSPOT_UNAVAILABLE");
    const target=await deps.db.transaction(async c=>{
      const r=await reviewedLink(c,actor,linkId,input.revision);
      // Many-to-one Spec §6.4: this write is recorded nowhere while it is under way. A shared Project can be taken off and
      // linked for another customer in that time, and the write would still land on it. Until the write is a recorded
      // operation that taking off and linking wait for, the company of a shared Project is put right in HubSpot itself.
      if(r.link.binding_model==="shared")
        throw new PublicError("Correct the company of this HubSpot Project in HubSpot itself; AIGC resumes at the next sync.",409,"HUBSPOT_RESTORE_SHARED");
      if(!r.confirmed || !r.current || r.current===r.confirmed) throw conflict();
      // Review finding 3: a HubSpot write like any other — only with controlled writes on, inside the write scope.
      const conn=await hsConnection(c,config);
      if(conn.mode!=="controlled_bidirectional" || !writeScopeAllows(config,r.link.project_id ? String(r.link.project_id) : null))
        throw new PublicError("Writing to HubSpot is switched off. Correct the company in HubSpot instead.",409,"HUBSPOT_WRITES_OFF");
      return {external:String(r.link.external_project_id),company:r.confirmed,from:r.current};
    });
    // Network outside any transaction; the link itself changes only when the next poll reads the restored company.
    await deps.setPrimaryCompany(target.external,target.company);
    await deps.db.transaction(async c=>{await audit(c,actor,"hubspot.project.restore_company",linkId,{externalProjectId:target.external,from:target.from,to:target.company});});
    await deps.wake?.().catch(()=>undefined);
    return {linkId,action:input.action,restoredCompanyId:target.company};
  }
  return deps.db.transaction(async c=>{
    const r=await reviewedLink(c,actor,linkId,input.revision);
    const conn=await hsConnection(c,config),time=new Date(await hsNow(c)).toISOString();
    if(!r.current) throw new PublicError("The HubSpot project has no primary company. Set one in HubSpot first.",409,"HUBSPOT_INTAKE_BLOCKED");
    const decision=await companyDecision(c,config,String(conn.id),r.current);
    const mapped=decision.kind==="customer" || decision.kind==="deseret" ? decision.clientId : null;
    const next=afterReview(r.link,r.flags);
    if(input.action==="accept_new_company") {
      // Same customer only: another customer's company is never accepted silently.
      if(!mapped || mapped!==r.link.client_id) throw conflict();
      // Review finding 2: a company change does not move the Project's Tickets in HubSpot. While any linked Ticket still
      // carries another company it would fall out of scope, so they are listed to be moved first. For a shared Project
      // that means the Tickets of every linked project, not only the reviewer's own (many-to-one Spec §5). The reviewer is
      // told the numbers of their own projects' Tickets, and only how many belong to other project managers (R6.5).
      if(r.projects.length) {
        const left:string[]=[];
        let others=0;
        for(const projectId of r.projects) for(const row of await hsRows(c,psql.P65,projectId)) {
          let company:unknown=null;
          try {company=JSON.parse(String(row.raw_snapshot_json))?.primaryCompanyId;} catch {company=null;}
          if(company===r.current) continue;
          if(r.managed.includes(projectId)) left.push(String(row.external_object_id)); else others++;
        }
        if(left.length || others) {
          const mine=left.length ? "Move these HubSpot Tickets to the new company first: "+left.join(", ")+"." : "";
          const theirs=others ? (left.length ? " " : "")+others+" Ticket"+(others===1 ? "" : "s")+" of projects managed by other project managers must be moved to the new company first." : "";
          throw Object.assign(new PublicError(mine+theirs,409,"HUBSPOT_TICKETS_ON_OLD_COMPANY"),{tickets:left,otherTickets:others});
        }
      }
      one(await hsWrite(c,psql.P60,r.current,next.flags,next.state,next.conflict,r.link.id,r.link.revision));
      await audit(c,actor,"hubspot.project.accept_company",String(r.link.id),{from:r.confirmed,to:r.current,clientId:mapped});
      return {linkId:String(r.link.id),action:input.action,syncState:next.state,revision:Number(r.link.revision)+1};
    }
    // reassign_request
    const request=r.request;
    if(!r.link.project_id && request && request.status!=="submitted" && !(request.project_id && request.project_id!==""))
      throw new PublicError("Only a request waiting for acceptance can move to another customer.",409,"HUBSPOT_REQUEST_CLOSED");
    if(r.link.project_id || !request || request.status!=="submitted" || (request.project_id && request.project_id!==""))
      throw new PublicError("The project is already accepted. Moving it to another customer is not supported yet; contact an administrator.",409,"HUBSPOT_PROJECT_ACCEPTED");
    let clientId:string;
    if(mapped) {
      if(input.client && input.client.mode!=="keep" && !(input.client.mode==="existing" && input.client.clientId===mapped)) throw conflict();
      clientId=mapped;
    } else if(input.client?.mode==="existing") {
      const [[visible]]=await c.execute<RowDataPacket[]>(`SELECT c.id FROM clients c WHERE c.id=? AND c.status<>'Disabled' AND ${visibleCustomerSql("c")} FOR UPDATE`,[input.client.clientId]);
      if(!visible) throw hidden();
      clientId=input.client.clientId;
    } else if(input.client?.mode==="new") clientId=(await deps.createCustomer!(c,actor.email,input.client.customer,time)).clientId;
    else throw invalidField();
    if(clientId===r.link.client_id) throw conflict();
    const [client]=await hsRows(c,sql.B06,clientId);
    const [sales]=client?.owner_email ? await hsRows(c,liveSales,client.owner_email) : [];
    if(!client || !sales) throw Object.assign(new PublicError("The HubSpot Project cannot go to the PM pool yet: missing_owner.",409,"HUBSPOT_INTAKE_BLOCKED"),{flags:["missing_owner"]});
    if((await hsRows(c,"SELECT 1 AS locked FROM business_deletion_locks WHERE scope_id=? LIMIT 1 FOR UPDATE","customer:"+clientId)).length) throw conflict();
    const old=Number(request.revision),rev=old+1;
    one(await hsWrite(c,psql.P62,clientId,String(sales.email),time,request.id,old));
    one(await hsWrite(c,psql.B10,randomUUID(),request.id,rev,request.title,request.title_zh,request.title_en,request.language_codes,request.videos_json,request.requirements,request.due_date,"hubspot_company_reassigned",time));
    await carryHubSpotDocuments(c,String(request.id),old,rev,time);
    one(await hsWrite(c,psql.P61,clientId,r.current,mapped?"mapping":"project",next.flags,next.state,next.conflict,rev,r.link.id,r.link.revision));
    await audit(c,actor,"hubspot.project.reassign_request",String(r.link.id),{requestId:request.id,from:r.link.client_id,to:clientId,companyId:r.current,newCustomer:input.client?.mode==="new"});
    return {linkId:String(r.link.id),action:input.action,clientId,syncState:next.state,revision:Number(r.link.revision)+1};
  });
}
