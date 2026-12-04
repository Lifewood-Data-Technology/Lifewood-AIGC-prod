import { reviewEndpoint } from "../../../../_share-review";

export async function GET(request: Request, context: { params: Promise<{ taskId: string }> }) {
  const { taskId } = await context.params;
  return reviewEndpoint(request, "comments", taskId);
}

export async function POST(request: Request, context: { params: Promise<{ taskId: string }> }) {
  const { taskId } = await context.params;
  return reviewEndpoint(request, "comments", taskId);
}
