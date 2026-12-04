import { randomBytes, randomUUID } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { env } from "../runtime/node-environment";
import { checkReviewKeys, reviewSubmissionId } from "../lib/share-review";
import { PublicError } from "../lib/security-controls";
import { currentAuditRequestId } from "./audit-context";
import { getAccount, mutationAuthority } from "./backend";
import { visibleProjectSql } from "./business-visibility";
import { derivePasswordHash } from "./password-kdf";
import { reserveReviewReceipt, reviewActorHash, reviewEligibleVersionsSql, reviewRequestHash } from "./share-review";

type Body = Record<string, unknown>;
function invalid(): never { throw new PublicError("Invalid share settings.", 400, "INVALID_FIELD"); }
function forbidden(): never { throw new PublicError("Share management is unavailable.", 403, "FORBIDDEN"); }
async function manager(email: string) {
  const actor = await getAccount(email);
  if (!actor || !["client","project"].includes(actor.access)) forbidden();
  return { actor, authority: await mutationAuthority(env.DB, actor, "delivery.manage") };
}
async function authorizedTask(c: PoolConnection, taskId: string, user: Awaited<ReturnType<typeof manager>>) {
  const { actor, authority } = user;
  // mutationAuthority returns the application's commit-time role and account guard.
  const guard = authority.sql.replaceAll("WHERE key =", "WHERE `key` =");
  const [rows] = await c.execute<RowDataPacket[]>(`SELECT lp.status, p.id AS project_id
    FROM language_projects lp JOIN projects p ON p.id=lp.project_id JOIN clients customer ON customer.id=p.client_id
    WHERE lp.id=? AND (${guard}) AND (${visibleProjectSql("p")}) AND customer.status<>'Disabled'
    AND lp.status<>'已终止' AND p.status<>'已终止' AND (?='project' OR p.sales_email=?) FOR UPDATE`,
    [taskId,...authority.values,actor.access,actor.email]);
  if (!rows[0]) forbidden();
  return {projectId:String(rows[0].project_id),stage:String(rows[0].status)};
}
async function audit(c: PoolConnection, action: string, email: string, id: string, details: string) {
  await c.execute("INSERT INTO audit_logs(request_id,action,actor_email,subject,details,created_at) VALUES (?,?,?,?,?,?)",
    [currentAuditRequestId(),action,email,id,details,new Date().toISOString()]);
}
export async function createTaskShare(email: string, body: Body) {
  checkReviewKeys(body, ["scopeType", "taskId", "fileId", "kind", "password", "expiresInDays", "prefillContact", "submissionId"]);
  const {taskId,fileId,kind,password="",expiresInDays=7,prefillContact=false}=body;
  const submissionId=reviewSubmissionId(body.submissionId);
  if (typeof taskId!=="string" || !taskId || taskId.length>255 || typeof fileId!=="string" || !fileId || fileId.length>255 ||
      (kind!=="preview" && kind!=="delivery") || typeof expiresInDays!=="number" || !Number.isInteger(expiresInDays) ||
      expiresInDays<1 || expiresInDays>90 || typeof password!=="string" || (password!=="" && (password.length<12 || password.length>128)) ||
      typeof prefillContact!=="boolean" || (prefillContact && !password)) invalid();
  const user=await manager(email);
  const salt=randomBytes(16);
  const digest=password ? `pbkdf2:600000:${salt.toString("hex")}:${await derivePasswordHash(password,salt,600000)}` : null;
  const proof=password ? await derivePasswordHash(password,Buffer.from(submissionId),600000) : null;
  const requestHash=reviewRequestHash([taskId,fileId,kind,expiresInDays,prefillContact,proof]);
  const actorHash=reviewActorHash({kind:"internal",email:user.actor.email,taskId},null);
  return env.DB.transaction(async c=>{
    const {projectId,stage}=await authorizedTask(c,taskId,user);
    const [files]=await c.execute<RowDataPacket[]>(`SELECT version_id,status FROM (${reviewEligibleVersionsSql}) eligible WHERE version_id=?`,[projectId,taskId,fileId]);
    if (!files.length) forbidden();
    const id=randomUUID();
    const receipt=await reserveReviewReceipt(c,{id:submissionId,projectId,taskId,versionId:fileId,shareId:null,actorHash,
      action:"share.create",requestHash,resultId:id,resultRevision:null});
    if (receipt.replay) {
      const [rows]=await c.execute<RowDataPacket[]>("SELECT id,token,expires_at FROM share_links WHERE id=? AND scope_type='language_task' AND language_project_id=? AND enabled=1 AND expires_at>?",[receipt.resultId,taskId,new Date().toISOString()]);
      if (!rows.length) throw new PublicError("Link unavailable.",410,"LINK_INVALID");
      return {ok:true,id:rows[0].id,token:rows[0].token,expiresAt:rows[0].expires_at};
    }
    const stages=kind==="preview"?["待客户预览","待交付","已交付"]:["待交付","已交付"];
    if (!stages.includes(stage) || !["qc_approved","final","delivered"].includes(String(files[0].status))) forbidden();
    const now=new Date(), expiresAt=new Date(now.getTime()+expiresInDays*86400000).toISOString(), token=randomBytes(32).toString("hex");
    await c.execute(`INSERT INTO share_links(id,project_id,file_id,scope_type,language_project_id,kind,token,password_hash,prefill_contact,
      enabled,expires_at,creator_email,access_count,created_at) VALUES (?,?,?,'language_task',?,?,?,?,?,1,?,?,0,?)`,
      [id,projectId,fileId,taskId,kind,token,digest,Number(prefillContact),expiresAt,user.actor.email,now.toISOString()]);
    await audit(c,"share.created",user.actor.email,id,`${kind} task link expires ${expiresAt}`);
    return {ok:true,id,token,expiresAt};
  });
}
export async function revokeManagedShare(email:string,shareId:string,submission:unknown) {
  const id=reviewSubmissionId(submission), user=await manager(email);
  return env.DB.transaction(async c=>{
    const [links]=await c.execute<RowDataPacket[]>("SELECT scope_type,language_project_id,file_id FROM share_links WHERE id=? FOR UPDATE",[shareId]);
    if (!links[0] || links[0].scope_type!=="language_task") forbidden();
    const taskId=String(links[0].language_project_id),{projectId}=await authorizedTask(c,taskId,user);
    const receipt=await reserveReviewReceipt(c,{id,projectId,taskId,versionId:String(links[0].file_id),shareId,
      actorHash:reviewActorHash({kind:"internal",email:user.actor.email,taskId},null),requestHash:reviewRequestHash([shareId]),
      action:"share.revoke",resultId:shareId,resultRevision:null});
    if (!receipt.replay) {
      await c.execute("UPDATE share_links SET enabled=0 WHERE id=?",[shareId]);
      await c.execute("DELETE FROM share_access_sessions WHERE share_id=?",[shareId]);
      await audit(c,"share.revoked",user.actor.email,shareId,"Public access disabled");
    }
    return {ok:true,id:shareId};
  });
}
