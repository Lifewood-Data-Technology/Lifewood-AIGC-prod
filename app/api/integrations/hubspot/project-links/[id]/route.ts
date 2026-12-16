import { hubspotEndpoint } from "../../_operations";

/** One HubSpot Project as its detail page shows it. */
export async function GET(request:Request,{params}:{params:Promise<{id:string}>}) {
  return hubspotEndpoint(request,"project",(await params).id);
}
