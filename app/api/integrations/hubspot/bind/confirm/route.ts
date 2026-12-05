import { hubspotEndpoint } from "../../_operations";

export async function POST(request:Request) {
  return hubspotEndpoint(request,"confirm");
}
