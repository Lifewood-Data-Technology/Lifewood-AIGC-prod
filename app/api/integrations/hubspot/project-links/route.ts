import { hubspotEndpoint } from "../_operations";

/** Many-to-one Spec §10: one page of the HubSpot Projects list (?view=linked|unlinked|dismissed&q=&page=&deseret=). */
export async function GET(request:Request) {
  return hubspotEndpoint(request,"projects");
}
