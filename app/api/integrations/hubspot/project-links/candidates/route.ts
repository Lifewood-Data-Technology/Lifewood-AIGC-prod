import { hubspotEndpoint } from "../../_operations";

/** HubSpot Projects a project of one customer could be linked to (?clientId=&q=). */
export async function GET(request:Request) {
  return hubspotEndpoint(request,"candidates");
}
