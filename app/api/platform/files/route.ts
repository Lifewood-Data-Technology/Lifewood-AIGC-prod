import { getPlatformDirectory, getPlatformFiles } from "../../../../db/backend";
import { PublicError } from "../../../../lib/security-controls";
import { authenticatedEmail } from "../../_auth";
import { readFileExplorer } from "../../../../db/platform-file-explorer";
import { env } from "../../../../runtime/node-environment";

export async function GET(request: Request) {
  const email = authenticatedEmail(request);
  const params = new URL(request.url).searchParams;
  try {
    if (["children", "versions"].includes(params.get("view") || "")) {
      const page = await readFileExplorer(env.DB, email, params);
      return page ? Response.json(page, { headers: { "cache-control": "no-store" } })
        : Response.json({ error: "Workspace is not available." }, { status: 401 });
    }
    const directory = params.get("view") === "directory";
    const offset = Number(params.get("offset") ?? 0);
    if (directory && (!Number.isSafeInteger(offset) || offset < 0)) {
      return Response.json({ error: "Invalid directory offset." }, { status: 400 });
    }
    const files = directory ? await getPlatformDirectory(email, offset) : await getPlatformFiles(email);
    return files
      ? Response.json(files, { headers: { "cache-control": "no-store" } })
      : Response.json({ error: "Workspace is not available." }, { status: 401 });
  } catch (error) {
    if (error instanceof PublicError) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
}
