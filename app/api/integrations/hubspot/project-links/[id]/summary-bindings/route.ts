import { hubspotEndpoint } from "../../../_operations";

/** Round 10 (design §11.12.3): the AIGC projects linked to one HubSpot Project, as the list's expanded row shows them. */
export async function GET(request:Request,{params}:{params:Promise<{id:string}>}) {
  return hubspotEndpoint(request,"summaryBindings",(await params).id);
}
