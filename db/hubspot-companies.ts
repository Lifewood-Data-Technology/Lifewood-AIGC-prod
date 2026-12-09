import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { hubspotProjectSql as psql } from "./hubspot-project-sql.ts";
import { companyForClient, hsConnection, hsNow, hsRows, hsWrite, mergeStoredCompanyClients, one, validHubSpotId, type HubSpotConfig, type HubSpotDatabase } from "./hubspot-integration.ts";
import { audit, conflict, forbidden, hidden, invalidField, recheck, type Actor } from "./hubspot-api-access.ts";
import { visibleCustomerSql } from "./business-visibility.ts";
import { PublicError } from "../lib/security-controls.ts";

/** 2026-12-09 plan v3 §2.4/§3.2: HubSpot company → AIGC customer settings, kept in hubspot_company_clients and maintained by
 * customer managers on the settings page. The environment mapping is only a fallback for companies not listed (it is imported
 * at start); the configured Deseret company is fixed to the Deseret customer and never stored. */
export type CompanyDecision = {kind:"deseret"|"customer"|"shared"|"none";clientId:string|null;row:RowDataPacket|null;fromEnv:boolean};

const locked = () => new PublicError("The Deseret Book system company is fixed and cannot be changed here.",409,"HUBSPOT_COMPANY_LOCKED");
const envIds = (config:HubSpotConfig) => config.envCompanyIds ?? Object.keys(config.companyClients);

/** The truth for one company inside a transaction (the stored row is locked), never the in-memory merge alone. */
export async function companyDecision(c:PoolConnection,config:HubSpotConfig,connectionId:string,companyId:string):Promise<CompanyDecision> {
  if(config.deseretCompanyId && config.deseretClientId && companyId===config.deseretCompanyId) return {kind:"deseret",clientId:config.deseretClientId,row:null,fromEnv:false};
  const [row]=await hsRows(c,psql.P52,companyId);
  if(row && row.connection_id===connectionId) return {kind:row.kind==="shared"?"shared":"customer",clientId:row.kind==="shared"?null:String(row.client_id),row,fromEnv:false};
  if(envIds(config).includes(companyId) && Object.hasOwn(config.companyClients,companyId)) return {kind:"customer",clientId:config.companyClients[companyId],row:null,fromEnv:true};
  if(config.sharedCompanies?.includes(companyId)) return {kind:"shared",clientId:null,row:null,fromEnv:true};
  return {kind:"none",clientId:null,row:null,fromEnv:false};
}

/** Plan v3 §2.4: a customer's only company is its outbound default; when a second one arrives the first keeps it. */
async function settleOutboundPrimary(c:PoolConnection,clientId:string) {
  const rows=await hsRows(c,psql.P58,clientId);
  if(rows.length===1 && Number(rows[0].outbound_primary)!==1) await hsWrite(c,psql.P54,rows[0].company_id,clientId,rows[0].company_id);
}
/** Adds a customer company. The customer's existing single company becomes (stays) its outbound default; a first company is it.
 * The customer's environment companies not stored yet are imported first, so a new company never displaces them. */
export async function insertCustomerCompany(c:PoolConnection,config:HubSpotConfig,connectionId:string,companyId:string,clientId:string,companyName:string|null,source:"settings"|"intake"|"env_import",actor:string,time:string) {
  const envSiblings=[...envIds(config)].sort().filter(id=>id!==companyId && id!==config.deseretCompanyId && validHubSpotId(id) && config.companyClients[id]===clientId);
  const missing:string[]=[];
  for(const id of envSiblings) if(!(await hsRows(c,psql.P52,id)).length) missing.push(id);
  if(missing.length) {
    // Same rule as the start-up import: a customer's only environment company is its default; several leave it to a manager.
    const stored=await hsRows(c,psql.P58,clientId);
    for(const id of missing) one(await hsWrite(c,psql.P53,id,connectionId,"customer",clientId,!stored.length && envSiblings.length===1 ? 1 : 0,null,"env_import","hubspot:import",time));
  }
  const existing=await hsRows(c,psql.P58,clientId);
  if(existing.length) await settleOutboundPrimary(c,clientId);
  try {
    one(await hsWrite(c,psql.P53,companyId,connectionId,"customer",clientId,existing.length?0:1,companyName,source,actor,time));
  } catch(error) {
    // Two people remembering the same company at once: the second sees a conflict, not a server error.
    if(["ER_DUP_ENTRY","ER_LOCK_DEADLOCK"].includes(String((error as {code?:string})?.code))) throw conflict();
    throw error;
  }
}
async function visibleCustomer(c:PoolConnection,clientId:unknown) {
  if(typeof clientId!=="string" || !clientId || clientId.length>255) throw invalidField();
  const [[client]]=await c.execute<RowDataPacket[]>(`SELECT c.id,c.name FROM clients c WHERE c.id=? AND c.status<>'Disabled' AND ${visibleCustomerSql("c")} FOR UPDATE`,[clientId]);
  if(!client) throw hidden();
  return String(client.id);
}

export type CompanySetting = {companyId:string;companyName:string|null;kind:"customer"|"shared"|"deseret";clientId:string|null;outboundPrimary:boolean;
  source:"settings"|"intake"|"env_import"|"env"|"deseret";revision:number|null;editable:boolean};
/** The settings page list: stored rows, environment rows not imported yet (read-only) and the fixed Deseret company. */
export async function listCompanySettings(actor:Actor,deps:{db:HubSpotDatabase;config:HubSpotConfig}) {
  if(actor.role!=="project") throw forbidden();
  return deps.db.transaction(async c=>{
    await recheck(c,actor);
    const conn=await hsConnection(c,deps.config);
    const rows=(await hsRows(c,psql.P51)).filter(row=>validHubSpotId(String(row.company_id)));
    const deseret=deps.config.deseretCompanyId && deps.config.deseretClientId ? deps.config.deseretCompanyId : null;
    const listed=new Set(rows.map(row=>String(row.company_id)));
    const companies:CompanySetting[]=rows.filter(row=>String(row.company_id)!==deseret).map(row=>({companyId:String(row.company_id),companyName:row.company_name??null,
      kind:row.kind==="shared"?"shared":"customer",clientId:row.client_id??null,outboundPrimary:Number(row.outbound_primary)===1,source:row.source,revision:Number(row.revision),editable:true}));
    for(const id of envIds(deps.config)) if(!listed.has(id) && id!==deseret && Object.hasOwn(deps.config.companyClients,id))
      companies.push({companyId:id,companyName:null,kind:"customer",clientId:deps.config.companyClients[id],outboundPrimary:false,source:"env",revision:null,editable:false});
    if(deseret) companies.push({companyId:deseret,companyName:"Deseret Book",kind:"deseret",clientId:deps.config.deseretClientId!,outboundPrimary:true,source:"deseret",revision:null,editable:false});
    return {connectionMode:String(conn.mode),companies};
  });
}

type ChangeInput = {op:"add"|"update"|"default"|"delete";companyId:string;revision:number|null;kind:"customer"|"shared"|null;clientId:string|null;companyName:string|null};
function parseChange(raw:Record<string,unknown>):ChangeInput {
  const {op,companyId,revision,kind,clientId,companyName}=raw;
  if(!["add","update","default","delete"].includes(String(op)) || !validHubSpotId(companyId)) throw invalidField();
  if(op!=="add" && (typeof revision!=="number" || !Number.isSafeInteger(revision) || revision<1)) throw invalidField();
  if((op==="add" || op==="update") && kind!=="customer" && kind!=="shared") throw invalidField();
  if((op==="add" || op==="update") && kind==="customer" && (typeof clientId!=="string" || !clientId)) throw invalidField();
  if(companyName!==undefined && companyName!==null && (typeof companyName!=="string" || companyName.length>255)) throw invalidField();
  return {op:op as ChangeInput["op"],companyId:companyId as string,revision:typeof revision==="number"?revision:null,kind:(kind as ChangeInput["kind"]) ?? null,
    clientId:kind==="customer"?clientId as string:null,companyName:typeof companyName==="string" && companyName.trim() ? companyName.trim() : null};
}
/** Plan v3 §2.4: add, change, mark shared, set the outbound default or delete one company. A change affects Projects that
 * arrive afterwards only: links keep the company and customer they were confirmed for (§3.3). Every change is audited. */
export async function changeCompanySetting(actor:Actor,raw:Record<string,unknown>,deps:{db:HubSpotDatabase;config:HubSpotConfig}) {
  if(actor.role!=="project") throw forbidden();
  const input=parseChange(raw);
  if(deps.config.deseretCompanyId && input.companyId===deps.config.deseretCompanyId) throw locked();
  try {return await changeCompanyInTransaction(actor,input,deps);}
  catch(error) {
    // Two managers changing one customer's companies at once: the later one is asked to reload, not shown a server error.
    if(["ER_DUP_ENTRY","ER_LOCK_DEADLOCK"].includes(String((error as {code?:string})?.code))) throw conflict();
    throw error;
  }
}
async function changeCompanyInTransaction(actor:Actor,input:ChangeInput,deps:{db:HubSpotDatabase;config:HubSpotConfig}) {
  return deps.db.transaction(async c=>{
    await recheck(c,actor);
    const conn=await hsConnection(c,deps.config),time=new Date(await hsNow(c)).toISOString();
    const [row]=await hsRows(c,psql.P52,input.companyId);
    const before=row ? {kind:row.kind,clientId:row.client_id??null,outboundPrimary:Number(row.outbound_primary)===1} : null;
    if(input.op==="add") {
      if(row) throw conflict();
      if(input.kind==="customer") await insertCustomerCompany(c,deps.config,conn.id,input.companyId,await visibleCustomer(c,input.clientId),input.companyName,"settings",actor.email,time);
      else one(await hsWrite(c,psql.P53,input.companyId,conn.id,"shared",null,0,input.companyName,"settings",actor.email,time));
    } else {
      if(!row || row.connection_id!==conn.id) throw hidden();
      if(Number(row.revision)!==input.revision) throw conflict();
      if(input.op==="default") {
        if(row.kind!=="customer") throw conflict();
        await hsWrite(c,psql.P54,input.companyId,row.client_id,input.companyId);
      } else if(input.op==="delete") {
        const previous=row.client_id==null ? null : String(row.client_id);
        one(await hsWrite(c,psql.P59,input.companyId,row.revision));
        if(previous) await settleOutboundPrimary(c,previous);
      } else {
        const clientId=input.kind==="customer" ? await visibleCustomer(c,input.clientId) : null;
        const previous=row.client_id==null ? null : String(row.client_id),moving=previous!==clientId;
        const others=clientId && moving ? await hsRows(c,psql.P58,clientId) : [];
        if(others.length) await settleOutboundPrimary(c,clientId!);
        const primary=input.kind==="customer" && (moving ? others.length===0 : Number(row.outbound_primary)===1) ? 1 : 0;
        one(await hsWrite(c,psql.P57,input.kind,clientId,primary,actor.email,time,input.companyName,input.companyId,row.revision));
        if(moving && previous) await settleOutboundPrimary(c,previous);
      }
    }
    const [after]=await hsRows(c,psql.P52,input.companyId);
    await audit(c,actor,"hubspot.company."+input.op,input.companyId,{before,after:after?{kind:after.kind,clientId:after.client_id??null,outboundPrimary:Number(after.outbound_primary)===1}:null});
    return {companyId:input.companyId,revision:after?Number(after.revision):null};
  });
}

/** Plan v3 §3.2/§6: at start, environment mappings and shared companies not stored yet are imported once (idempotent). A
 * customer whose only environment company is imported gets it as outbound default, so its AIGC-created Tickets keep working. */
export async function importEnvCompanies(db:HubSpotDatabase,config:HubSpotConfig) {
  return db.transaction(async c=>{
    const conn=await hsConnection(c,config),time=new Date(await hsNow(c)).toISOString();
    const deseret=config.deseretCompanyId && config.deseretClientId ? config.deseretCompanyId : null;
    let imported=0;
    const ids=[...envIds(config)].sort().filter(id=>id!==deseret && validHubSpotId(id) && Object.hasOwn(config.companyClients,id));
    const perClient=new Map<string,number>();
    for(const id of ids) perClient.set(config.companyClients[id],(perClient.get(config.companyClients[id]) ?? 0)+1);
    for(const id of ids) {
      if((await hsRows(c,psql.P52,id)).length) continue;
      const clientId=config.companyClients[id];
      // A mapping to a customer that no longer exists is not imported (it would fail the relationship check).
      if(!(await hsRows(c,"SELECT id FROM clients WHERE id=? FOR UPDATE",clientId)).length) continue;
      // A customer with several environment companies had no default before either: it stays for a manager to choose.
      if((perClient.get(clientId) ?? 0)>1) one(await hsWrite(c,psql.P53,id,conn.id,"customer",clientId,0,null,"env_import","hubspot:import",time));
      else await insertCustomerCompany(c,config,conn.id,id,clientId,null,"env_import","hubspot:import",time);
      imported++;
    }
    for(const id of config.sharedCompanies ?? []) {
      if(id===deseret || !validHubSpotId(id) || (await hsRows(c,psql.P52,id)).length) continue;
      one(await hsWrite(c,psql.P53,id,conn.id,"shared",null,0,null,"env_import","hubspot:import",time));imported++;
    }
    // Review blocker 1: links taken in before 0018 record their company now, under the settings as they stand.
    const settings=mergeStoredCompanyClients(config,await hsRows(c,psql.P51));
    let recorded=0;
    for(const link of await hsRows(c,psql.P63,conn.id)) {
      let company:unknown=null;
      try {company=JSON.parse(String(link.raw_snapshot_json))?.primaryCompanyId;} catch {company=null;}
      if(validHubSpotId(company) && companyForClient(settings,company,link.client_id)) {await hsWrite(c,psql.P64,company,link.id);recorded++;}
    }
    if(imported || recorded) await hsWrite(c,"INSERT INTO audit_logs (action,actor_email,subject,details,created_at) VALUES (?,'hubspot:import',?,?,?)",
      "hubspot.company.import","hubspot_company_clients",JSON.stringify({imported,recordedLinks:recorded}),time);
    return imported;
  });
}
