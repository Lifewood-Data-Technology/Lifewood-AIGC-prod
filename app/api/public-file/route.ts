import { fileTransferRead } from "../../../runtime/file-transfer";
import { resolvePublicShare, streamPublicShare } from "../../../db/backend";
import { publicAccess, reviewMedia, reviewError } from "../_share-review";
import { PublicError } from "../../../lib/security-controls";


export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const {identity,auth}=await publicAccess(request,url.searchParams.get("token")??"");
    if(identity.task)return await reviewMedia(request,auth);
    const versionIds=[...url.searchParams.getAll("versionId"),...url.searchParams.getAll("fileId")];
    if(versionIds.length || ["asset","intent","download","disposition"].some(k=>url.searchParams.has(k))) {
      const file=await resolvePublicShare(auth.token,auth.sessionToken);
      if(file.locked)throw new PublicError("PASSWORD_REQUIRED",401,"PASSWORD_REQUIRED");
      if(versionIds.some(id=>id!==file.fileId) || url.searchParams.has("asset") || url.searchParams.has("disposition") ||
        ((url.searchParams.has("download")||url.searchParams.get("intent")==="download")&&file.kind!=="delivery"))
        throw new PublicError("File unavailable.",404,"REVIEW_ITEM_UNAVAILABLE");
    }
    return await fileTransferRead(request, () => streamPublicShare(auth.token,auth.sessionToken));
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (["PASSWORD_REQUIRED", "SIMULATED_FILE", "LINK_INVALID", "FILE_NOT_FOUND"].includes(message)) {
      const status = message === "PASSWORD_REQUIRED" ? 401 : message === "SIMULATED_FILE" ? 404 : 410;
      return Response.json({ error: message }, { status, headers: { "cache-control": "no-store" } });
    }
    return reviewError(error);
  }
}
