import type { NativeReader } from "./database";
import { randomUUID } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { env } from "../runtime/node-environment";
import type { getAccount, mutationAuthority } from "./backend";
import { hubspotSql as sql } from "./hubspot-sql";
import { PublicError } from "../lib/security-controls";
import { visibleCustomerSql } from "./business-visibility";
import { HubSpotScopeConflict } from "./hubspot-project-scope";
import { hubspotProjectSql as psql } from "./hubspot-project-sql";

export function publicScopeConflict(error:unknown):never {
  if(error instanceof HubSpotScopeConflict) throw new PublicError("Conflicting HubSpot Project links.",409,error.code);
  throw error;
}

export const conflict = () => new PublicError("The Ticket or local record changed. Reload and review.",409,"HUBSPOT_CONFLICT");
export const hidden = () => new PublicError("The record is unavailable.",404,"HUBSPOT_NOT_FOUND");
export const forbidden = () => new PublicError("This action requires business authorization.",403,"HUBSPOT_FORBIDDEN");
export const invalidField = () => new PublicError("Invalid Ticket action fields.",422,"HUBSPOT_INVALID_FIELD");
type Guard = Awaited<ReturnType<typeof mutationAuthority>>;
export type Actor = {email:string;role:"client"|"project";guards:Guard[]};
type AuthorizationBackend = {getAccount:typeof getAccount;guard:(account:Parameters<typeof mutationAuthority>[1],permission:Parameters<typeof mutationAuthority>[2])=>Promise<Guard>};
export async function actorFor(email:string,action:"read"|"manage"|"bind",loadAuthorities:()=>Promise<AuthorizationBackend>=async()=>{
  const {getAccount,mutationAuthority}=await import("./backend");
  return {getAccount,guard:(account,permission)=>mutationAuthority(env.DB,account,permission)};
},extra:readonly Parameters<typeof mutationAuthority>[2][]=[]):Promise<Actor> {
  const {getAccount,guard}=await loadAuthorities();
  const account=await getAccount(email);
  if(!account) throw new PublicError("Authentication is required.",401);
  if(account.access!=="project" && (action!=="read" || account.access!=="client")) throw forbidden();
  const guards=[await guard(account,account.access==="project"?"projects.manage":"requests.create")];
  if(action==="bind") guards.push(await guard(account,"integrations.hubspot.bind"));
  // Plan v2 §4.3: remembering a company or choosing an outbound primary also needs customer management, rechecked in the transaction.
  for(const permission of extra) guards.push(await guard(account,permission));
  return {email:account.email,role:account.access,guards};
}
export async function recheck(c:NativeReader, actor:Actor) {
  for(const guard of actor.guards) {
    // The shared driver quotes SQLite's settings.key when converting to MySQL.
    // This native transaction executes the identical fixed authority predicate.
    const [[ok]]=await c.execute<RowDataPacket[]>("SELECT 1 AS ok WHERE "+guard.sql.replaceAll("WHERE key =", "WHERE `key` ="),guard.values);
    if(!ok) throw forbidden();
  }
}
export function canResolveTicketDiff(state:string, data:{base?:unknown;remote?:unknown;changeRequest?:unknown}|null, flags:string[]) {
  return state === "pending_review" && Boolean(data?.base && data?.remote) && !data?.changeRequest &&
    !flags.some(flag => ["ownership_changed","merged_collision","verify_completion_receipt","unknown_stage","remote_ticket_missing"].includes(flag));
}
export async function connectionFor(c:PoolConnection, portalId:string, pipelineId:string) {
  const [[row]]=await c.execute<RowDataPacket[]>(sql.C01);
  if(!row || row.mode==="off" || row.portal_id!==portalId || row.pipeline_id!==pipelineId) throw new PublicError("Ticket connection unavailable.",503);
  return row;
}
// Only the consistent snapshot projection opts out of row locks. Mutation callers keep them.
export function linkReadSql(sql:string, lock:boolean) {
  return lock ? sql : sql.replace(/ FOR UPDATE$/, "");
}
/** `closedToo`: the project may be archived or terminated (who manages it is asked, not whether it still runs). */
export async function activeProject(c:NativeReader,actor:Actor,id:string,languageId:string|null,lock=true,closedToo=false) {
  const [[project]]=await c.execute<RowDataPacket[]>(linkReadSql(sql.B07,lock),[id]);
  if(!project || (actor.role==="project"?project.project_owner_email!==actor.email:project.sales_email!==actor.email)) throw hidden();
  if(!closedToo && ["已归档","已终止"].includes(String(project.status))) throw conflict();
  const [[client]]=await c.execute<RowDataPacket[]>(linkReadSql(sql.B06,lock),[project.client_id]);
  if(!client || (actor.role==="client" && client.owner_email!==actor.email)) throw hidden();
  const [[language]]=await c.execute<RowDataPacket[]>(linkReadSql("SELECT id,revision,video_id,status FROM language_projects WHERE id=? AND project_id=? FOR UPDATE",lock),[languageId,id]);
  if(languageId && !language) throw hidden();
  if(language && String(language.status)==="已终止") throw conflict();
  const [locks]=await c.execute<RowDataPacket[]>("SELECT scope_id FROM business_deletion_locks WHERE scope_id IN (?,?,?,?) LIMIT 1",[
    "project:"+id,"customer:"+project.client_id,languageId ? "language:"+languageId : "",language?.video_id ? "video:"+language.video_id : ""
  ]);
  if(locks.length) throw hidden();
  return {project,client,language};
}
/** Many-to-one Spec §5: a HubSpot Project shared by several AIGC projects is reviewed by the PM of any one of them. The ledger
 * row is locked by the caller first; its links are locked here. Returns every link and the projects this actor manages;
 * an actor who manages none of them is told the record is unavailable. A project counts whatever its status (decision 6
 * names the PM of any linked project): were only running projects counted, a HubSpot Project whose projects are all
 * archived could be reviewed by nobody. A project under a deletion lock does not count. */
export async function sharedProjectPm(c:PoolConnection,actor:Actor,projectLinkId:string) {
  const [bindings]=await c.execute<RowDataPacket[]>(psql.P74,[projectLinkId]);
  const managed:string[]=[];
  for(const binding of bindings) {
    try {await activeProject(c,actor,String(binding.project_id),null,true,true);managed.push(String(binding.project_id));}
    catch(error) {if(!(error instanceof PublicError)) throw error;}
  }
  if(!managed.length) throw hidden();
  return {bindings,managed};
}
export async function visibleLink(c:NativeReader,actor:Actor,id:string,lock=true) {
  const [[link]]=await c.execute<RowDataPacket[]>(linkReadSql(sql.L02,lock),[id]);
  if(!link || link.sync_state==="paused_recycled") throw hidden();
  if(link.request_id) {
    const [[visible]]=actor.role==="client"
      ? await c.execute<RowDataPacket[]>(sql.L09,[id,actor.email,actor.email])
      : await c.execute<RowDataPacket[]>(sql.L10,[id,actor.email]);
    if(!visible) throw hidden();
    const [[request]]=await c.execute<RowDataPacket[]>(linkReadSql(sql.B01,lock),[link.request_id]);
    if(!request || (link.client_id && link.client_id!==request.client_id)) throw hidden();
    const projectId=link.project_id || request.project_id;
    if(link.project_id && request.project_id && link.project_id!==request.project_id) throw hidden();
    if(projectId) {
      const {client}=await activeProject(c,actor,projectId,link.language_project_id,lock);
      if(client.id!==request.client_id) throw hidden();
    }
    return {link,request};
  }
  if(link.project_id) {
    const {client}=await activeProject(c,actor,link.project_id,link.language_project_id,lock);
    if(client.id!==link.client_id) throw hidden();
  }
  else {
    if(actor.role!=="project" || !link.client_id || link.sync_state!=="staging") throw hidden();
    const [[client]]=await c.execute<RowDataPacket[]>(`SELECT c.id FROM clients c WHERE c.id=? AND c.status<>'Disabled' AND ${visibleCustomerSql("c")}`,[link.client_id]);
    if(!client) throw hidden();
  }
  return {link,request:null};
}
export async function syncScope(c:PoolConnection,actor:Actor) {
  const [[client]]=await c.execute<RowDataPacket[]>(`SELECT c.id FROM clients c WHERE c.status<>'Disabled' AND ${visibleCustomerSql("c")} AND (?='project' OR c.owner_email=?) LIMIT 1`,[actor.role,actor.email]);
  if(!client) throw hidden();
}
export async function audit(c:PoolConnection, actor:Actor, action:string, subject:string, details:object) {
  await c.execute("INSERT INTO audit_logs (action,actor_email,subject,details,created_at) VALUES (?,?,?,?,?)",
    [action,actor.email,subject,JSON.stringify(details),new Date().toISOString()]);
}
export async function priorReceipt(c:PoolConnection,actor:Actor,action:string,receiptId:string) {
  const [[row]]=await c.execute<RowDataPacket[]>(sql.R02,[action,actor.email,receiptId]);
  return row ? JSON.parse(String(row.details_json)) : null;
}
export async function recordReceipt(c:PoolConnection,actor:Actor,action:string,receiptId:string,details:object) {
  await c.execute(sql.R01,[randomUUID(),action,actor.email,receiptId,JSON.stringify(details),new Date().toISOString()]);
}
export const localId = (value:unknown) => {
  if(typeof value!=="string" || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(value)) throw invalidField();
  return value;
};
