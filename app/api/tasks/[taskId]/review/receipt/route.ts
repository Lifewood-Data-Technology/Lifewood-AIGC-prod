import { reviewEndpoint } from "../../../../_share-review";

export async function GET(request: Request, context: { params: Promise<{ taskId: string }> }) {
  const { taskId } = await context.params;
  return reviewEndpoint(request, "receipt", taskId);
}
