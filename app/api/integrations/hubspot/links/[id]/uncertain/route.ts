import { hubspotEndpoint } from "../../../_operations";

export async function GET(request:Request,context:{params:Promise<{id:string}>}) {
  return hubspotEndpoint(request,"uncertain",(await context.params).id);
}

export async function POST(request:Request,context:{params:Promise<{id:string}>}) {
  return hubspotEndpoint(request,"reconcile",(await context.params).id);
}
