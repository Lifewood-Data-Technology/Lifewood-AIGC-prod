import { createHash, randomUUID } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import { env } from "../runtime/node-environment";
import { getAccount, mutationAuthority } from "./backend";
import { filePreviewKind } from "../lib/request-security";
import { liveLogicalFileSql } from "./file-integrity";
import { ReviewError, reviewCommentInput, reviewId, reviewListInput, reviewNotesInput, reviewSubmissionId,
  type ReviewAuth, type ReviewValues } from "../lib/share-review";

type Value = string | number | null;
type Row = Record<string, string | number | null>;
type Actor = { role: "customer" | "pm" | "sales"; email: string | null; name: string };
type Context = Actor & { auth: ReviewAuth; projectId: string; taskId: string; clientId: string; shareId: string | null;
  projectName: string; clientName: string; language: string; taskStatus: string; kind: string | null;
  expiresAt: string | null; prefill: boolean };

async function rows(c: PoolConnection, sql: string, values: Value[] = []): Promise<Row[]> {
  const [result] = await c.execute<RowDataPacket[]>(sql, values);
  return result;
}

function unavailable(): never { throw new ReviewError(404, "REVIEW_ITEM_UNAVAILABLE"); }
function forbidden(): never { throw new ReviewError(403, "FORBIDDEN"); }

export function reviewRequestHash(parts: readonly unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
export function reviewActorHash(auth: ReviewAuth, shareId: string | null) {
  if (auth.kind === "internal") return reviewRequestHash(["internal", auth.email.trim().toLowerCase()]);
  if (!auth.visitorToken || !shareId) throw new ReviewError(401, "AUTH_REQUIRED");
  return reviewRequestHash(["visitor", shareId, auth.visitorToken]);
}

// Native SQL uses explicit CONCAT on both the read and write connections.
const liveTaskFrom = `FROM language_projects lp JOIN projects p ON p.id=lp.project_id
  JOIN clients cl ON cl.id=p.client_id`;
const liveTask = `p.deleted_at IS NULL AND cl.deleted_at IS NULL AND cl.status<>'Disabled'
  AND p.status<>'已终止' AND lp.status<>'已终止'
  AND NOT EXISTS (SELECT 1 FROM business_deletion_locks b
    WHERE b.scope_id IN (CONCAT('project:',p.id),CONCAT('customer:',cl.id)))`;
const taskFields = `lp.id AS task_id,p.id AS project_id,cl.id AS client_id,cl.name AS client_name,
  p.name AS project_name,lp.language,lp.status AS task_status`;

// An approved QC decision is evidence for older clients that submitted their render
// through production.submit_qc before production_final_submissions was introduced.
export const reviewEligibleVersionsSql = `SELECT pf.id AS version_id,pf.project_id,pf.language_project_id,
  v.version_number,v.original_name,v.created_at AS published_at,pf.status,v.mime_type,
  COALESCE(NULLIF(obj.object_key,''),pf.object_key) AS video_key,
  thumb.object_key AS thumbnail_key,thumb.mime_type AS thumbnail_type
  FROM project_files pf JOIN language_projects lp ON lp.id=pf.language_project_id AND lp.project_id=pf.project_id
  JOIN aigc_file_versions v ON v.id=pf.id
  JOIN aigc_files f ON f.id=v.file_id AND f.language_project_id=lp.id
  JOIN aigc_folders folder ON folder.id=f.folder_id AND folder.language_project_id=lp.id
  LEFT JOIN aigc_storage_objects obj ON obj.id=v.storage_object_id
  LEFT JOIN aigc_file_previews thumb ON thumb.file_version_id=v.id
  WHERE pf.project_id=? AND lp.id=? AND pf.deleted_at IS NULL AND ${liveLogicalFileSql("f")}
    AND (folder.project_id IS NULL OR folder.project_id=lp.project_id)
    AND folder.folder_code IN ('03.render.video','05.final') AND f.file_kind='video'
    AND v.mime_type LIKE 'video/%' AND pf.mime_type LIKE 'video/%'
    AND pf.status IN ('qc_approved','customer_revision_requested','final','delivered')
    AND (EXISTS (SELECT 1 FROM production_final_submissions sub WHERE sub.language_project_id=lp.id AND sub.final_version_id=pf.id)
      OR EXISTS (SELECT 1 FROM deliveries d WHERE d.project_id=lp.project_id AND d.language_project_id=lp.id AND d.file_id=pf.id)
      OR EXISTS (SELECT 1 FROM quality_rounds qr WHERE qr.project_id=lp.project_id AND qr.language_project_id=lp.id
          AND qr.file_id=pf.id AND qr.result='approved'))`;

async function authority(auth: ReviewAuth, manageShares: boolean) {
  if (auth.kind === "public") return null;
  const account = await getAccount(auth.email);
  if (!account || (account.access !== "project" && account.access !== "client") || account.mustChangePassword) forbidden();
  const guard = await mutationAuthority(env.DB, account, account.access === "project" && !manageShares ? "projects.manage" : "delivery.manage");
  return { account, sql: guard.sql.replaceAll("WHERE key =", "WHERE `key` ="), values: guard.values };
}

async function context(c: PoolConnection, auth: ReviewAuth, guard: Awaited<ReturnType<typeof authority>>, write: boolean): Promise<Context> {
  let row: Row | undefined;
  let actor: Actor;
  const lock = write ? " FOR UPDATE" : "";
  if (auth.kind === "public") {
    [row] = await rows(c, `SELECT ${taskFields},s.id AS share_id,s.kind,s.expires_at,
      s.password_hash IS NOT NULL AS protected_link,s.prefill_contact
      ${liveTaskFrom} JOIN share_links s ON s.language_project_id=lp.id AND s.project_id=p.id AND s.scope_type='language_task'
      JOIN project_files anchor ON anchor.id=s.file_id AND anchor.project_id=p.id AND anchor.language_project_id=lp.id
      JOIN aigc_file_versions av ON av.id=anchor.id JOIN aigc_files af ON af.id=av.file_id AND af.language_project_id=lp.id
      WHERE s.token=? AND s.enabled=1 AND s.expires_at>? AND anchor.deleted_at IS NULL AND anchor.status<>'deleted'
        AND ${liveLogicalFileSql("af")} AND ${liveTask}${lock}`, [auth.token, new Date().toISOString()]);
    if (!row || !["preview","delivery"].includes(String(row.kind))) throw new ReviewError(410, "LINK_INVALID");
    if (Number(row.protected_link)) {
      const sessionHash = createHash("sha256").update(auth.sessionToken || "").digest("hex");
      if (!auth.sessionToken || !(await rows(c, `SELECT share_id FROM share_access_sessions WHERE share_id=? AND token_hash=? AND expires_at>? ${lock}`,
        [row.share_id, sessionHash, new Date().toISOString()])).length) throw new ReviewError(401,"PASSWORD_REQUIRED");
    }
    actor = { role: "customer", email: null, name: "" };
  } else {
    if (!guard) forbidden();
    const {account} = guard;
    if (!(await rows(c, `SELECT 1 AS allowed WHERE ${guard.sql}`, guard.values)).length) forbidden();
    [row] = await rows(c, `SELECT ${taskFields},a.name AS actor_name ${liveTaskFrom}
      JOIN accounts a ON a.email=? AND a.access_group=? AND a.status='active' AND a.must_change_password=0
      WHERE lp.id=? AND ${liveTask} AND (a.access_group='project' OR p.sales_email=a.email)${lock}`,
      [account.email,account.access,auth.taskId]);
    if (!row) unavailable();
    actor = { role: account.access === "project" ? "pm" : "sales", email: account.email, name: String(row.actor_name) };
  }
  return { ...actor, auth, projectId:String(row.project_id), taskId:String(row.task_id), clientId:String(row.client_id),
    projectName:String(row.project_name), clientName:String(row.client_name), language:String(row.language), taskStatus:String(row.task_status),
    shareId:row.share_id == null ? null : String(row.share_id), kind:row.kind == null ? null : String(row.kind),
    expiresAt:row.expires_at == null ? null : String(row.expires_at), prefill:!!Number(row.protected_link) && Number(row.prefill_contact) === 1 };
}

async function withReview<T>(auth: ReviewAuth, write: boolean, work: (c: PoolConnection, ctx: Context) => Promise<T>, manageShares = false) {
  const guard = await authority(auth, manageShares);
  const run = async (c: PoolConnection) => work(c, await context(c,auth,guard,write));
  if (write) return env.DB.transaction(run);
  const c = await env.DB.pool.getConnection();
  try {
    await c.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await c.query("START TRANSACTION READ ONLY");
    const result = await run(c);
    await c.commit();
    return result;
  } catch (error) {
    await c.rollback();
    throw error;
  } finally { c.release(); }
}

async function eligibleVersion(c: PoolConnection, ctx: Context, versionId: string, write = false) {
  const [version] = await rows(c, `${reviewEligibleVersionsSql} AND pf.id=?${write ? " FOR UPDATE" : ""}`,
    [ctx.projectId,ctx.taskId,versionId]);
  if (!version) unavailable();
  return version;
}

function mayDownload(ctx: Context, status: string) {
  return ctx.role === "pm" || ((ctx.kind === "delivery" || ctx.role === "sales") && status === "delivered");
}

export async function getReviewAsset(auth: ReviewAuth, versionId: string, asset: "video"|"thumbnail", intent:"play"|"download") {
  return withReview(auth,false,async(c,ctx) => {
    if (!["video","thumbnail"].includes(asset) || !["play","download"].includes(intent)) throw new ReviewError(400,"INVALID_FIELD");
    const version = await eligibleVersion(c,ctx,reviewId(versionId,"versionId"));
    const thumbnail = asset === "thumbnail";
    if (intent === "download" && (thumbnail || !mayDownload(ctx,String(version.status)))) forbidden();
    const key = thumbnail ? version.thumbnail_key : version.video_key;
    const mimeType = String(thumbnail ? version.thumbnail_type ?? "" : version.mime_type);
    if (!key || (intent === "play" && filePreviewKind(mimeType) !== (thumbnail ? "image" : "video"))) unavailable();
    return { key:String(key), name:thumbnail ? "thumbnail.jpg" : String(version.original_name),
      mimeType,
      disposition:intent === "download" ? "attachment" as const : "inline" as const };
  });
}

// Every count and page uses the same parent and version predicate. A deleted
// root hides the entire thread and audiences cannot cross a parent boundary.
function commentSet(ctx: Context, versionId: string|null, audience: string) {
  const visibility = ctx.role === "customer" ? "AND cm.visibility='public'" :
    audience === "public" ? "AND cm.visibility='public'" :
    audience === "internal" ? "AND cm.visibility='internal'" : "AND cm.visibility IN ('public','internal')";
  const fields = ctx.role === "customer" ? "" : ",cm.visibility,cm.author_contact_email";
  return { sql: `WITH eligible AS (${reviewEligibleVersionsSql}), visible AS (
    SELECT cm.id,cm.file_version_id,cm.parent_comment_id,cm.author_type,cm.author_display_name,
      cm.created_at,cm.timecode_seconds,cm.body${fields}
    FROM share_review_comments cm JOIN eligible e ON e.version_id=cm.file_version_id
      AND cm.project_id=e.project_id AND cm.language_project_id=e.language_project_id
    WHERE cm.deleted_at IS NULL ${visibility} ${versionId ? "AND cm.file_version_id=?" : ""}
      AND (cm.parent_comment_id IS NULL OR EXISTS (SELECT 1 FROM share_review_comments root
        WHERE root.id=cm.parent_comment_id AND root.parent_comment_id IS NULL AND root.deleted_at IS NULL
        AND root.file_version_id=cm.file_version_id AND root.project_id=cm.project_id
        AND root.language_project_id=cm.language_project_id AND root.visibility=cm.visibility)))`,
    values:[ctx.projectId,ctx.taskId,...(versionId ? [versionId] : [])] };
}

export async function getReviewMetadata(auth: ReviewAuth) {
  return withReview(auth,false,async (c,ctx) => {
    const set = commentSet(ctx,null,"all");
    const result = await rows(c, `${set.sql} SELECT e.version_id,e.version_number,e.original_name,e.status,e.published_at,
      e.thumbnail_key IS NOT NULL AND e.thumbnail_key<>'' AS has_thumbnail, r.client_release_notes,r.revision,
      (SELECT COUNT(*) FROM visible cm WHERE cm.file_version_id=e.version_id) AS comment_count
      FROM eligible e LEFT JOIN share_review_releases r ON r.file_version_id=e.version_id
        AND r.project_id=e.project_id AND r.language_project_id=e.language_project_id
      ORDER BY e.version_number DESC,e.published_at DESC,e.version_id DESC`,set.values);
    const versions = result.map(v => ({versionId:String(v.version_id),number:Number(v.version_number),title:String(v.original_name),
      status:String(v.status),publishedAt:String(v.published_at),releaseNotes:String(v.client_release_notes ?? ""),
      revision:Number(v.revision || 0),hasThumbnail:!!Number(v.has_thumbnail),commentCount:Number(v.comment_count),
      canDownload:mayDownload(ctx,String(v.status))}));
    let prefill: { displayName: string; contactEmail: string } | undefined;
    if (ctx.prefill) {
      const [profile] = await rows(c,"SELECT contact_name,contact_email FROM client_profiles WHERE client_id=?", [ctx.clientId]);
      if (profile) prefill={displayName:String(profile.contact_name || ""),contactEmail:String(profile.contact_email || "")};
    }
    return {scopeType:"language_task" as const,role:ctx.role,taskId:ctx.taskId,projectName:ctx.projectName,
      clientName:ctx.clientName,kind:ctx.kind,expiresAt:ctx.expiresAt, taskStatus:ctx.taskStatus,language:ctx.language,
      latestVersionId:versions[0]?.versionId ?? null,versions,...(prefill ? {prefill} : {})};
  });
}

function dto(row: Row, ctx: Context) {
  return {id:String(row.id),versionId:String(row.file_version_id),parentId:row.parent_comment_id == null ? null : String(row.parent_comment_id),
    authorType:String(row.author_type),displayName:String(row.author_display_name),createdAt:String(row.created_at),
    timecodeSeconds:row.timecode_seconds == null ? null : Number(row.timecode_seconds),body:String(row.body),
    ...(ctx.role === "customer" ? {} : {visibility:String(row.visibility),contactEmail:row.author_contact_email == null ? null : String(row.author_contact_email)})};
}
const pageSize = 20;
function pageCursor(row: Row) {
  return Buffer.from(JSON.stringify([row.created_at,row.id])).toString("base64url");
}
function afterCursor(cursor: string|null, ascending: boolean) {
  if (!cursor) return {sql:"",values:[] as string[]};
  let value: unknown;
  try { value=JSON.parse(Buffer.from(cursor,"base64url").toString("utf8")); } catch { /* Invalid cursor below. */ }
  if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== "string" ||
    value[0].length > 255 || !value[0] || typeof value[1] !== "string" || !value[1] || value[1].length > 255)
    throw new ReviewError(400,"INVALID_FIELD","cursor");
  return {sql:` AND (created_at,id) ${ascending ? ">" : "<"} (?,?)`,values:[String(value[0]),String(value[1])]};
}

export async function listReviewComments(auth: ReviewAuth, query: ReviewValues) {
  return withReview(auth,false,async (c,ctx) => {
    const {versionId,audience,rootId,cursor} = reviewListInput(auth,query);
    if (versionId) await eligibleVersion(c,ctx,versionId);
    const set=commentSet(ctx,versionId,audience);
    const list=(tail:string,values:Value[]=[]) => rows(c,`${set.sql} SELECT * FROM visible ${tail}`,[...set.values,...values]);
    const after=afterCursor(cursor,!!rootId);
    const [{count}] = await rows(c,`${set.sql} SELECT COUNT(*) AS count FROM visible`,set.values);
    if (rootId && !(await list("WHERE id=? AND parent_comment_id IS NULL",[rootId])).length) unavailable();
    const order=rootId ? "ASC" : "DESC";
    const result=await list(`WHERE ${rootId ? "parent_comment_id=?" : "parent_comment_id IS NULL"}${after.sql}
      ORDER BY created_at ${order},id ${order} LIMIT ${pageSize+1}`,[...(rootId?[rootId]:[]),...after.values]);
    const page=result.slice(0,pageSize);
    const nextCursor=result.length>pageSize ? pageCursor(page[page.length-1]) : null;
    type Comment = ReturnType<typeof dto> & {replyCursor?:string|null};
    const comments:Comment[]=[];
    if (rootId || !page.length) return {comments:page.map(row=>dto(row,ctx)),total:Number(count),nextCursor};
    // Rank per root before limiting so a single busy thread cannot starve the others.
    const replies=await rows(c,`${set.sql}, ranked AS (
      SELECT visible.*, ROW_NUMBER() OVER (PARTITION BY parent_comment_id ORDER BY created_at,id) AS n
      FROM visible WHERE parent_comment_id IN (${page.map(()=>"?").join(",")}))
      SELECT * FROM ranked WHERE n<=${pageSize+1} ORDER BY parent_comment_id,n`,[...set.values,...page.map(row=>row.id)]);
    for (const root of page) {
      const thread=replies.filter(reply=>reply.parent_comment_id===root.id);
      comments.push({...dto(root,ctx), replyCursor:thread.length>pageSize ? pageCursor(thread[pageSize-1]) : null});
      comments.push(...thread.slice(0,pageSize).map(reply=>dto(reply,ctx)));
    }
    return {comments,total:Number(count),nextCursor};
  });
}

type Receipt = { id: string; projectId:string; taskId:string; versionId:string|null; shareId:string|null; actorHash:string;
  action:string; requestHash:string; resultId:string; resultRevision:number|null };
export async function reserveReviewReceipt(c:PoolConnection, receipt:Receipt) {
  const id = reviewSubmissionId(receipt.id);
  try {
    await c.execute(`INSERT INTO share_review_receipts
      (id,project_id,language_project_id,file_version_id,share_link_id,actor_hash,action,request_hash,result_id,result_revision,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,[id,receipt.projectId,receipt.taskId,receipt.versionId,receipt.shareId,receipt.actorHash,
      receipt.action,receipt.requestHash,receipt.resultId,receipt.resultRevision,new Date().toISOString()]);
    return {replay:false,resultId:receipt.resultId,resultRevision:receipt.resultRevision};
  } catch(error) {
    if ((error as {code?:string})?.code !== "ER_DUP_ENTRY") throw error;
  }
  const [row] = await rows(c,`SELECT result_id,result_revision FROM share_review_receipts WHERE id=?
    AND project_id=? AND language_project_id=? AND file_version_id <=> ? AND share_link_id <=> ?
    AND actor_hash=? AND action=? AND request_hash=? FOR UPDATE`,
    [id,receipt.projectId,receipt.taskId,receipt.versionId,receipt.shareId,receipt.actorHash,receipt.action,receipt.requestHash]);
  if (!row) throw new ReviewError(409,"SUBMISSION_CONFLICT");
  return {replay:true,resultId:String(row.result_id),resultRevision:row.result_revision == null ? null : Number(row.result_revision)};
}

async function visibleComment(c:PoolConnection,ctx:Context,versionId:string,id:string) {
  const set=commentSet(ctx,versionId,"all");
  const [comment]=await rows(c,`${set.sql} SELECT * FROM visible WHERE id=?`,[...set.values,id]);
  if (!comment) unavailable();
  return dto(comment,ctx);
}

export async function createReviewComment(auth: ReviewAuth,input:ReviewValues) {
  return withReview(auth,true,async(c,ctx)=>{
    const parsed=reviewCommentInput(auth,input);
    const {submissionId,versionId,parentId,body,timecodeSeconds,displayName,contactEmail,visibility}=parsed;
    const actorHash=reviewActorHash(auth,ctx.shareId);
    await eligibleVersion(c,ctx,versionId,true);
    if (parentId) {
      const [parent]=await rows(c,`SELECT id FROM share_review_comments WHERE id=? AND project_id=?
        AND language_project_id=? AND file_version_id=? AND visibility=? AND deleted_at IS NULL AND parent_comment_id IS NULL FOR UPDATE`,
        [parentId,ctx.projectId,ctx.taskId,versionId,visibility]);
      if (!parent) unavailable();
    }
    const reserved=await reserveReviewReceipt(c,{id:submissionId,projectId:ctx.projectId,taskId:ctx.taskId,versionId,
      shareId:ctx.shareId,actorHash,action:"comment.create",requestHash:reviewRequestHash([parentId,body,timecodeSeconds,displayName,contactEmail,visibility]),
      resultId:randomUUID(),resultRevision:null});
    if (!reserved.replay) {
      const now=new Date().toISOString();
      await c.execute(`INSERT INTO share_review_comments
        (id,project_id,language_project_id,file_version_id,parent_comment_id,share_link_id,author_type,author_account_email,
         author_display_name,author_contact_email,visibility,timecode_seconds,body,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,[reserved.resultId,ctx.projectId,ctx.taskId,versionId,parentId,ctx.shareId,
        ctx.role,ctx.email,displayName ?? ctx.name,contactEmail,visibility,timecodeSeconds,body,now,now]);
    }
    return visibleComment(c,ctx,versionId,reserved.resultId);
  });
}

export async function updateReviewNotes(auth: ReviewAuth,versionId:string,input:ReviewValues) {
  return withReview(auth,true,async(c,ctx)=>{
    if (ctx.role !== "pm") forbidden();
    const {submissionId,expectedRevision,body}=reviewNotesInput(input);
    await eligibleVersion(c,ctx,reviewId(versionId,"versionId"),true);
    const receipt=await reserveReviewReceipt(c,{id:submissionId,projectId:ctx.projectId,taskId:ctx.taskId,versionId,
      shareId:null,actorHash:reviewActorHash(auth,null),action:"notes.update",requestHash:reviewRequestHash([expectedRevision,body]),
      resultId:versionId,resultRevision:expectedRevision+1});
    if (!receipt.replay) {
      const [existing]=await rows(c,`SELECT revision FROM share_review_releases WHERE file_version_id=?
        AND project_id=? AND language_project_id=? FOR UPDATE`,[versionId,ctx.projectId,ctx.taskId]);
      if (Number(existing?.revision ?? 0) !== expectedRevision) throw new ReviewError(409,"REVISION_CHANGED");
      const now=new Date().toISOString();
      if (existing) await c.execute(`UPDATE share_review_releases SET client_release_notes=?,revision=?,updated_by=?,updated_at=?
        WHERE file_version_id=? AND project_id=? AND language_project_id=? AND revision=?`,
        [body,expectedRevision+1,ctx.email,now,versionId,ctx.projectId,ctx.taskId,expectedRevision]);
      else await c.execute(`INSERT INTO share_review_releases
        (file_version_id,project_id,language_project_id,client_release_notes,revision,updated_by,updated_at)
        VALUES (?,?,?,?,1,?,?)`,[versionId,ctx.projectId,ctx.taskId,body,ctx.email,now]);
    }
    return {versionId,revision:receipt.resultRevision,releaseNotes:body};
  });
}

export async function getReviewReceipt(auth:ReviewAuth,submissionId:string) {
  const read = (manageShares:boolean) => withReview(auth,false,async(c,ctx)=>{
    const isPublic = auth.kind === "public";
    const values:Value[]=[reviewSubmissionId(submissionId),reviewActorHash(auth,ctx.shareId),ctx.taskId,ctx.projectId];
    if (isPublic) values.push(ctx.shareId);
    // Public identity is specific to one source link. Management revocations
    // have an internal actor with a non-null target link on their receipt.
    const [receipt]=await rows(c,`SELECT action,file_version_id,result_id,result_revision FROM share_review_receipts
      WHERE id=? AND actor_hash=? AND language_project_id=? AND project_id=? ${isPublic ? "AND share_link_id=?" : ""}`,values);
    if (!receipt) return {status:"pending" as const};
    const shareAction=receipt.action === "share.create" || receipt.action === "share.revoke";
    if (shareAction && ctx.role === "pm" && !manageShares) return {status:"checkManagement" as const};
    if (receipt.file_version_id) {
      const versionId=String(receipt.file_version_id);
      await eligibleVersion(c,ctx,versionId);
      if (receipt.action === "comment.create") await visibleComment(c,ctx,versionId,String(receipt.result_id));
    }
    if (shareAction) {
      if (isPublic) forbidden();
      const [share]=await rows(c,`SELECT enabled,expires_at FROM share_links WHERE id=? AND project_id=?
        AND language_project_id=? AND scope_type='language_task'`,[receipt.result_id,ctx.projectId,ctx.taskId]);
      if (!share || (receipt.action === "share.create" && (!Number(share.enabled) || String(share.expires_at)<=new Date().toISOString())))
        throw new ReviewError(410,"LINK_INVALID");
    }
    if (receipt.action === "notes.update" && ctx.role !== "pm") forbidden();
    return {status:"confirmed" as const,action:String(receipt.action),resultId:String(receipt.result_id),
      resultRevision:receipt.result_revision == null ? null : Number(receipt.result_revision)};
  },manageShares);
  const result = await read(false);
  if (result.status !== "checkManagement") return result;
  const checked=await read(true);
  if (checked.status === "checkManagement") forbidden();
  return checked;
}
