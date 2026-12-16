import { hubspotEndpoint } from "../../../../_operations";

type Context={params:Promise<{operationId:string}>};
/** Design §6.5: settles an attempt whose result is not known: it is voided if it is still open, and how it ended is told.
 * Never reads or writes HubSpot. */
export async function POST(request:Request,{params}:Context) {
  const {operationId}=await params;
  return hubspotEndpoint(request,"linkSettle",operationId);
}
