import { createHash, randomBytes } from "node:crypto";
import { publicShareIdentity } from "../../db/backend";
import { createReviewComment, getReviewAsset, getReviewMetadata, getReviewReceipt, listReviewComments, updateReviewNotes } from "../../db/share-review";
import { fileResponsePolicy, readCookie } from "../../lib/request-security";
import { consumeRateLimit, PublicError, readBoundedJson } from "../../lib/security-controls";
import { safeIp } from "../../lib/account-access";
import { fileTransferRead, signedFileResponse } from "../../runtime/file-transfer";
import { env } from "../../runtime/node-environment";
import { apiError, authenticatedEmail } from "./_auth";

export const privateHeaders = {"cache-control":"private, no-store","referrer-policy":"no-referrer"};
function visitorName(shareId: string) {
  return "lifewood_review_visitor_" + createHash("sha256").update(shareId).digest("hex");
}
export function sessionName(identity:{id:string;task:boolean}) {
  return identity.task ? "lifewood_review_"+createHash("sha256").update(identity.id).digest("hex") : "lifewood_share_session";
}
export function setPrivateCookie(req:Request,name:string,value:string,maxAge:number) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${new URL(req.url).protocol==="https:"?"; Secure":""}`;
}
export function sameOrigin(req:Request) {
  const origin=new URL(req.url).origin, ref=req.headers.get("referer");
  let ok=req.headers.get("origin")===origin;
  try { if(ref && new URL(ref).origin!==origin)ok=false; } catch {ok=false;}
  if(!ok)throw new PublicError("Same-origin request required.",403,"FORBIDDEN");
}
export async function boundedObject(req:Request) {
  const body=await readBoundedJson(req);
  if(!body||typeof body!=="object"||Array.isArray(body))throw new PublicError("Invalid request.",400,"INVALID_FIELD");
  return body as Record<string,unknown>;
}
function parameters(req:Request) {
  const params=new URL(req.url).searchParams;
  for(const key of params.keys())if(params.getAll(key).length!==1)throw new PublicError("Ambiguous parameters.",400,"INVALID_FIELD");
  return Object.fromEntries(params.entries());
}
export async function publicAccess(req:Request,token:string) {
  const identity=await publicShareIdentity(token);
  const cookies=req.headers.get("cookie");
  const sessionToken=readCookie(cookies,sessionName(identity));
  const raw=readCookie(cookies,visitorName(identity.id));
  const visitorToken=/^[a-f0-9]{64}$/.test(raw)?raw:"";
  return {identity,auth:{kind:"public" as const,token,sessionToken,visitorToken}};
}
export function metadataResponse(req:Request,data:unknown,visitor:string,shareId:string) {
  const response=Response.json(data,{headers:privateHeaders});
  if(!visitor)response.headers.append("set-cookie",setPrivateCookie(req,visitorName(shareId),randomBytes(32).toString("hex"),90*86400));
  return response;
}
export async function reviewError(error:unknown,submission?:unknown) {
  if(error instanceof Error && error.message==="LINK_INVALID")return Response.json({error:"Link unavailable.",code:"LINK_INVALID"},{status:410,headers:privateHeaders});
  if(error instanceof PublicError){
    const fieldErrors="fieldErrors" in error?error.fieldErrors:undefined;
    return Response.json({error:error.message,code:error.code,fieldErrors,...(typeof submission==="string"&&/^[a-f0-9-]{36}$/i.test(submission)?{submissionId:submission,outcome:"rejected"}:{})},
      {status:error.status,headers:{...privateHeaders,...("retryAfter" in error?{"retry-after":String(error.retryAfter)}:{})}});
  }
  const response = apiError(error, "The review is temporarily unavailable.");
  if (typeof submission !== "string" || !/^[a-f0-9-]{36}$/i.test(submission)) return response;
  return Response.json({ ...await response.json(), submissionId: submission,
    outcome: response.status >= 500 ? "unconfirmed" : "rejected" }, { status: response.status, headers: privateHeaders });
}
type Auth=Parameters<typeof getReviewMetadata>[0];
export async function reviewMedia(req:Request,auth:Auth){
  const p=parameters(req);
  if((p.fileId && p.versionId && p.fileId!==p.versionId)||p.download!==undefined || p.disposition!==undefined)
    throw new PublicError("Invalid media request.",400,"INVALID_FIELD");
  const versionId=p.versionId||p.fileId,asset=p.asset??"video",intent=p.intent??"play";
  if(!versionId || !["video","thumbnail"].includes(asset) || !["play","download"].includes(intent))
    throw new PublicError("Invalid media request.",400,"INVALID_FIELD");
  const media=await getReviewAsset(auth,versionId,asset as "video"|"thumbnail",intent as "play"|"download");
  const download=media.disposition==="attachment";
  if(!download && fileResponsePolicy(media.mimeType,false).disposition!=="inline")
    throw new PublicError("Media unavailable.",404,"REVIEW_ITEM_UNAVAILABLE");
  return fileTransferRead(req,()=>signedFileResponse(env.FILES,media.key,media.name,media.mimeType,download));
}
export async function reviewEndpoint(req:Request,action:"meta"|"comments"|"receipt"|"notes"|"media",taskId?:string,versionId?:string){
  let submission:unknown;
  try {
    const query=parameters(req),writing=req.method!=="GET";
    if(writing)sameOrigin(req);
    const body=writing?await boundedObject(req):{};
    submission=body.submissionId;
    let auth:Auth;
    if(taskId!==undefined) auth={kind:"internal",taskId,email:authenticatedEmail(req)};
    else{
      const token=String(body.token??query.token??"");
      const access=await publicAccess(req,token);
      if(!access.identity.task)throw new PublicError("Review unavailable.",404,"REVIEW_ITEM_UNAVAILABLE");
      auth=access.auth;
      if(writing){
        if(!access.auth.visitorToken)throw new PublicError("Reload this review before posting.",401,"VISITOR_REQUIRED");
        await consumeRateLimit(env.DB,"public-review-comment",safeIp(req.headers.get("x-lifewood-client-ip"))||"unknown-edge",60,60000);
      }
    }
    if(action==="media")return await reviewMedia(req,auth);
    if(action==="meta")return Response.json(await getReviewMetadata(auth),{headers:privateHeaders});
    if(action==="receipt")return Response.json(await getReviewReceipt(auth,query.submissionId),{headers:privateHeaders});
    if(action==="notes")return Response.json(await updateReviewNotes(auth,versionId!,body),{headers:privateHeaders});
    if(writing)return Response.json(await createReviewComment(auth,body),{status:201,headers:privateHeaders});
    return Response.json(await listReviewComments(auth,query),{headers:privateHeaders});
  }catch(error){return reviewError(error,submission)}
}
