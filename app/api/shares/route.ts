import { createShareLink, resolvePublicShare, revokeShareLink } from "../../../db/backend";
import { apiError, authenticatedEmail } from "../_auth";
import { getReviewMetadata } from "../../../db/share-review";
import { createTaskShare, revokeManagedShare } from "../../../db/task-share-links";
import { env } from "../../../runtime/node-environment";
import { boundedObject, metadataResponse, privateHeaders, publicAccess, reviewError, sameOrigin } from "../_share-review";
import { PublicError } from "../../../lib/security-controls";

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    if (request.headers.has("x-lifewood-share-password")) return Response.json({ error: "Use the secure unlock form." }, { status: 405 });
    const tokens = url.searchParams.getAll("token");
    if (tokens.length !== 1) throw new PublicError("LINK_INVALID",410,"LINK_INVALID");
    const {identity,auth} = await publicAccess(request,tokens[0]);
    const share = await resolvePublicShare(auth.token,auth.sessionToken,true);
    if(identity.task && !share.locked) {
      const meta=await getReviewMetadata(auth);
      return metadataResponse(request,{...meta,locked:false},auth.visitorToken,identity.id);
    }
    const publicData = share.locked ? { locked: true } : { locked: false, kind: share.kind, projectName: share.projectName,
      clientName: share.clientName, language: share.language, originalName: share.originalName, sizeBytes: share.sizeBytes, expiresAt: share.expiresAt };
    return Response.json(publicData, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return reviewError(error);
  }
}

export async function POST(request: Request) {
  let submission: unknown;
  try {
    const body=await boundedObject(request);
    if(body.scopeType==="language_task"){
      submission = body.submissionId;
      sameOrigin(request);
      return Response.json(await createTaskShare(authenticatedEmail(request),body),{headers:privateHeaders});
    }
    if((body.scopeType!==undefined && body.scopeType!=="file") || body.taskId!==undefined || body.prefillContact) throw new PublicError("Invalid share scope.");
    if (!body || typeof body.fileId !== "string" || body.fileId.length > 96 || (body.password !== undefined && typeof body.password !== "string") || (body.expiresInDays !== undefined && (typeof body.expiresInDays!=="number" || !Number.isFinite(body.expiresInDays) || body.expiresInDays < 1 || body.expiresInDays > 90))) throw new PublicError("Invalid share settings.");
    if (body.kind!=="preview" && body.kind!=="delivery") return Response.json({ error: "Invalid link type." }, { status: 400 });
    return Response.json(await createShareLink(authenticatedEmail(request), body.fileId ?? "", body.kind, Number(body.expiresInDays ?? 7), typeof body.password==="string"?body.password:undefined));
  } catch (error) {
    return submission !== undefined ? reviewError(error, submission) : apiError(error, "Share link could not be created.");
  }
}

export async function DELETE(request: Request) {
  let submission: unknown;
  try {
    const body=await boundedObject(request);
    const actor=authenticatedEmail(request);
    if(typeof body.shareId!=="string" || body.shareId.length>255) throw new PublicError("Invalid share.");
    const target=await env.DB.prepare("SELECT scope_type FROM share_links WHERE id=?").bind(body.shareId).first<{scope_type:string}>();
    if(target?.scope_type==="language_task"){
      submission = body.submissionId;
      sameOrigin(request);
      return Response.json(await revokeManagedShare(actor,body.shareId,body.submissionId),{headers:privateHeaders});
    }
    return Response.json(await revokeShareLink(authenticatedEmail(request), body.shareId ?? ""));
  } catch (error) {
    return submission !== undefined ? reviewError(error, submission) : apiError(error, "Share link could not be revoked.");
  }
}
