import { hubspotEndpoint } from "../../../../_operations";

export async function POST(request:Request,context:{params:Promise<{id:string}>}) {
  return hubspotEndpoint(request,"adjudicate",(await context.params).id);
}
