import { hubspotEndpoint } from "../../../_operations";

/** Links one or several of the PM's AIGC projects to this HubSpot Project: all of them or none. */
export async function POST(request:Request,{params}:{params:Promise<{id:string}>}) {
  return hubspotEndpoint(request,"link",(await params).id);
}
