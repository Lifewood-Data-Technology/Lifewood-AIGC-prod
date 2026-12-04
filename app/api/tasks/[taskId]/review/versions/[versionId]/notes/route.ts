import { reviewEndpoint } from "../../../../../../_share-review";

export async function PUT(request: Request, context: { params: Promise<{ taskId: string; versionId: string }> }) {
  const { taskId, versionId } = await context.params;
  return reviewEndpoint(request, "notes", taskId, versionId);
}
