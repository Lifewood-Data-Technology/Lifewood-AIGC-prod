import { getWorkspaceScopeDetail, getWorkspaceScopeState, getWorkspaceSyncState } from "../../../db/backend";
import { authenticatedEmail } from "../_auth";

export async function GET(request: Request) {
  const view = new URL(request.url).searchParams.get("view");
  const email = authenticatedEmail(request);
  const state = view === "scope" ? await getWorkspaceScopeState(email)
    : view === "scope-detail" ? await getWorkspaceScopeDetail(email)
    : await getWorkspaceSyncState(email, view === "core" ? "core" : "all");
  return state
    ? Response.json(state, { headers: { "cache-control": "no-store, max-age=0" } })
    : Response.json({ error: "Workspace is not available." }, { status: 401 });
}
