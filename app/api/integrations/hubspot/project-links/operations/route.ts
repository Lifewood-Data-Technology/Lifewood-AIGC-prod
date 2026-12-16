import { hubspotEndpoint } from "../../_operations";

/** Design §6.5: the latest attempt to link one of the PM's projects, and what the project is linked to now. Changes nothing. */
export async function GET(request:Request) {
  return hubspotEndpoint(request,"linkOperation");
}
/** Design §6.5: opens an attempt to link the PM's projects to one HubSpot Project, before the link is sent. Never writes HubSpot. */
export async function POST(request:Request) {
  return hubspotEndpoint(request,"linkOpen");
}
