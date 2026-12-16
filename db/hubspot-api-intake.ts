import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { hubspotProjectSql as psql } from "./hubspot-project-sql.ts";
import { calendarDay, dateInstant, hsConnection, hsNow, hsRows, hsWrite, ledgerIntake, one, validHubSpotId, type HubSpotConfig, type HubSpotDatabase } from "./hubspot-integration.ts";
import { createProjectRequest, hashHubSpotProject, safeProject, verifiedProjectIntake, type HubSpotProject } from "./hubspot-project.ts";
import { audit, conflict, forbidden, hidden, invalidField, recheck, type Actor } from "./hubspot-api-access.ts";
import { companyDecision, insertCustomerCompany } from "./hubspot-companies.ts";
import { visibleCustomerSql } from "./business-visibility.ts";
import { PublicError } from "../lib/security-controls.ts";

/** Reasons a person cannot clear here (stage, lock, sales owner): the request is refused with them, nothing is written. */
const blocked = (flags:string[]) => Object.assign(new PublicError("The HubSpot Project cannot go to the PM pool yet: "+flags.join(", ")+".",409,"HUBSPOT_INTAKE_BLOCKED"),{flags});
const validDay = (value:unknown):value is string => typeof value==="string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  new Date(value+"T00:00:00Z").toISOString().slice(0,10)===value;

type NewCustomer = {name:string;legalName:string;salesEmail:string;region:string;industry:string};
type Input = {revision:number;client:{mode:"keep"}|{mode:"existing";clientId:string}|{mode:"new";customer:NewCustomer};plannedDueDate:string|null;scope:"project"|"remember"};
const text = (value:unknown,max=255) => typeof value==="string" && value.trim().length>0 && value.length<=max;
function parse(input:Record<string,unknown>):Input {
  const {revision,client,plannedDueDate,scope}=input;
  if(typeof revision!=="number" || !Number.isSafeInteger(revision) || revision<1) throw invalidField();
  if(!client || typeof client!=="object" || Array.isArray(client)) throw invalidField();
  const c=client as Record<string,unknown>;
  let parsed:Input["client"];
  if(c.mode==="keep" && Object.keys(c).length===1) parsed={mode:"keep"};
  else if(c.mode==="existing" && Object.keys(c).every(k=>["mode","clientId"].includes(k)) && text(c.clientId)) parsed={mode:"existing",clientId:c.clientId as string};
  else if(c.mode==="new" && Object.keys(c).every(k=>["mode","name","legalName","salesEmail","region","industry"].includes(k)) &&
    [c.name,c.legalName,c.salesEmail,c.region,c.industry].every(value=>text(value)))
    parsed={mode:"new",customer:{name:c.name as string,legalName:c.legalName as string,salesEmail:c.salesEmail as string,region:c.region as string,industry:c.industry as string}};
  else throw invalidField();
  if(plannedDueDate!==undefined && plannedDueDate!==null && !validDay(plannedDueDate)) throw invalidField();
  if(scope!==undefined && scope!=="project" && scope!=="remember") throw invalidField();
  return {revision,client:parsed,plannedDueDate:(plannedDueDate as string|undefined) ?? null,scope:scope==="remember"?"remember":"project"};
}
export type IntakeDeps = {db:HubSpotDatabase;config:HubSpotConfig;readProject:(externalProjectId:string)=>Promise<HubSpotProject>;canManageCustomers:boolean;
  /** Creates a customer inside this transaction with the checks of client.create (db/backend.ts createCustomerInTransaction). */
  createCustomer?:(c:PoolConnection,actorEmail:string,input:NewCustomer,now:string)=>Promise<{clientId:string}>};

/** 2026-12-09 plan v3 §2.2/§4: complete a staged HubSpot Project (customer — existing or new — sales owner, planned due date)
 * and send it to the PM pool. The live Project is read before the transaction and must still match the staged snapshot; the
 * company decision is read from the database inside the transaction. Every other admission rule (stage, scope, lock, live
 * sales owner) is unchanged. The link records the company it was confirmed for, which every later check holds to (§3.3). */
export async function completeProjectIntake(actor:Actor,linkId:string,raw:Record<string,unknown>,deps:IntakeDeps) {
  if(actor.role!=="project") throw forbidden();
  const input=parse(raw),{config}=deps;
  // Many-to-one Spec §5 (R9.2): in ledger mode a HubSpot Project never becomes a request, whoever calls this and however.
  // Refused before HubSpot or the database is touched.
  if(ledgerIntake(config)) throw new PublicError("HubSpot Projects are only recorded here. Create the project in AIGC and link it to the HubSpot Project.",409,"HUBSPOT_LEDGER_MODE");
  if((input.client.mode==="new" || input.scope==="remember") && !deps.canManageCustomers) throw forbidden();
  if(input.client.mode==="new" && !deps.createCustomer) throw new PublicError("Customer creation is unavailable.",503,"HUBSPOT_UNAVAILABLE");
  const staged=(link:RowDataPacket|undefined) => {
    if(!link || link.origin!=="hubspot" || !link.external_project_id) throw hidden();
    if(link.sync_state!=="staging" || link.request_id || link.project_id || Number(link.revision)!==input.revision) throw conflict();
    return String(link.external_project_id);
  };
  const external=await deps.db.transaction(async c=>{await recheck(c,actor);return staged((await hsRows(c,psql.P06,linkId))[0]);});
  // Network never inside a transaction: read first, then require the stored link and snapshot to be unchanged.
  const live=await deps.readProject(external);
  return deps.db.transaction(async c=>{
    await recheck(c,actor);
    const conn=await hsConnection(c,config),now=await hsNow(c),time=new Date(now).toISOString();
    if(conn.mode==="off") throw new PublicError("HubSpot is disabled.",503,"HUBSPOT_UNAVAILABLE");
    const [link]=await hsRows(c,psql.P06,linkId);
    if(staged(link)!==external || link.connection_id!==conn.id) throw conflict();
    const prior=JSON.parse(String(link.raw_snapshot_json)) as HubSpotProject,p=live.properties,q=prior.properties ?? {};
    const mtime=dateInstant(p.hs_lastmodifieddate);
    if(live.portalId!==config.portalId || live.id!==external || live.archived || live.primaryCompanyId!==prior.primaryCompanyId ||
      p.hs_pipeline!==q.hs_pipeline || p.hs_pipeline_stage!==q.hs_pipeline_stage || (p.business_line??null)!==(q.business_line??null) ||
      !Number.isFinite(mtime) || mtime<Number(link.remote_modified_ms ?? 0)) throw conflict();
    const company=live.primaryCompanyId;
    if(!validHubSpotId(company)) throw blocked(["missing_company"]);
    for(const id of live.ticketIds) if((await hsRows(c,psql.P31,conn.id,id)).length) throw blocked(["legacy_ticket_intake"]);
    // Plan v3 §3.2: what this company is, read under lock (not the in-memory settings, which may be a run old).
    const decision=await companyDecision(c,config,String(conn.id),company);
    const mapped=decision.kind==="customer" || decision.kind==="deseret" ? decision.clientId : null;
    if(input.scope==="remember" && decision.kind!=="none") throw conflict();
    let clientId:string;
    if(input.client.mode==="keep") {
      if(!mapped) throw conflict();
      clientId=mapped;
    } else if(mapped) {
      // A company that already belongs to a customer is not moved here (that is an ownership change, reviewed elsewhere).
      if(input.client.mode!=="existing" || input.client.clientId!==mapped) throw conflict();
      clientId=mapped;
    } else if(input.client.mode==="existing") {
      const [[visible]]=await c.execute<RowDataPacket[]>(`SELECT c.* FROM clients c WHERE c.id=? AND c.status<>'Disabled' AND ${visibleCustomerSql("c")} FOR UPDATE`,[input.client.clientId]);
      if(!visible) throw hidden();
      clientId=input.client.clientId;
    } else clientId=(await deps.createCustomer!(c,actor.email,input.client.customer,time)).clientId;
    // Plan v3 §2.2: HubSpot's due date wins; a planned date is required only without it, from today up to two years ahead.
    const hubspotDue=calendarDay(p.hs_target_due_date,config.timeZone),today=calendarDay(time,config.timeZone)!;
    let planned:string|null=null;
    if(!hubspotDue) {
      const limit=String(Number(today.slice(0,4))+2)+today.slice(4);
      if(!input.plannedDueDate || input.plannedDueDate<today || input.plannedDueDate>limit) throw invalidField();
      planned=input.plannedDueDate;
    }
    const f=await verifiedProjectIntake(c,live,config,now,{client_id:clientId,confirmed_company_id:company,planned_due_date:planned});
    if(f.scope!=="intake" || !f.admissible || f.client!==clientId) throw blocked(f.flags.filter(flag=>!["missing_language","unmapped_language","default_region_assumed"].includes(flag)));
    let source:"mapping"|"project"=mapped ? "mapping" : "project";
    if(input.scope==="remember") {
      await insertCustomerCompany(c,config,String(conn.id),company,clientId,live.primaryCompanyName ?? null,"intake",actor.email,time);
      source="mapping";
    }
    const requestId=await createProjectRequest(c,f,time);
    one(await hsWrite(c,psql.P50,clientId,requestId,JSON.stringify(safeProject(live)),JSON.stringify([...new Set(f.flags)]),await hashHubSpotProject(live),mtime,
      source,company,planned,1,0,link.id,link.revision));
    await audit(c,actor,"hubspot.project.complete_intake",String(link.id),{externalProjectId:external,companyId:company,clientId,clientSource:source,
      newCustomer:input.client.mode==="new",scope:input.scope,dueSource:planned?"planned":"hubspot",requestId});
    return {linkId:String(link.id),requestId,clientId,revision:Number(link.revision)+1,remembered:input.scope==="remember"};
  });
}
/** Company settings of the current connection (plan v3 §3.2), merged at the start of every run. */
export async function storedCompanyClients(db:HubSpotDatabase) {
  return db.transaction(c=>hsRows(c,psql.P51));
}
