import { hubspotEndpoint } from "../../../_operations";

export async function GET(request:Request,context:{params:Promise<{id:string}>}) {
  return hubspotEndpoint(request,"diff",(await context.params).id);
}
