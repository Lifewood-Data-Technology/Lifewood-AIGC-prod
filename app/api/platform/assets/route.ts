import { getAssetBrowser } from "../../../../db/backend";
import { PublicError } from "../../../../lib/security-controls";
import { authenticatedEmail } from "../../_auth";

export async function GET(request: Request) {
  const headers = {"cache-control": "private, no-store"};
  try {
    const page = await getAssetBrowser(authenticatedEmail(request), new URL(request.url).searchParams);
    return page ? Response.json(page, {headers}) : Response.json({error:"Workspace is not available."}, {status:401, headers});
  } catch (error) {
    if (error instanceof PublicError) return Response.json({error:error.message}, {status:error.status, headers});
    throw error;
  }
}
