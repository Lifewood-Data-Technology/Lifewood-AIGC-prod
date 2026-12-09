import { hubspotEndpoint } from "../../../_operations";

export async function POST(request:Request,{params}:{params:Promise<{id:string}>}) {
  return hubspotEndpoint(request,"complete",(await params).id);
}
