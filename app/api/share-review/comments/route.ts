import { reviewEndpoint } from "../../_share-review";

export async function GET(request: Request) {
  return reviewEndpoint(request, "comments");
}

export async function POST(request: Request) {
  return reviewEndpoint(request, "comments");
}
