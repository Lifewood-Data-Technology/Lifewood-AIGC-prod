import { hubspotEndpoint } from "../../_operations";

export async function GET(request:Request) {
  return hubspotEndpoint(request,"dismissed");
}
