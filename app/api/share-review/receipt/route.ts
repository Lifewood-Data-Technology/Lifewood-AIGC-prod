import { reviewEndpoint } from "../../_share-review";

export async function GET(request: Request) {
  return reviewEndpoint(request, "receipt");
}
