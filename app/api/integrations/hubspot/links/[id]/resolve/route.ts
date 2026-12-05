import { hubspotEndpoint } from "../../../_operations";

export async function POST(request:Request,context:{params:Promise<{id:string}>}) {
  return hubspotEndpoint(request,"resolve",(await context.params).id);
}
