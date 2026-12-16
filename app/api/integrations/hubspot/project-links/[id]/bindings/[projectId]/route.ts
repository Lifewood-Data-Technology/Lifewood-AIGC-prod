import { hubspotEndpoint } from "../../../../_operations";

type Context={params:Promise<{id:string;projectId:string}>};
/** Whether the project is linked to the HubSpot Project. Changes nothing. */
export async function GET(request:Request,{params}:Context) {
  const {id,projectId}=await params;
  return hubspotEndpoint(request,"linkState",id,projectId);
}
/** The automatic-Ticket switch of one link. */
export async function PATCH(request:Request,{params}:Context) {
  const {id,projectId}=await params;
  return hubspotEndpoint(request,"autoTicket",id,projectId);
}
/** Takes the project off the HubSpot Project. Never writes HubSpot. */
export async function DELETE(request:Request,{params}:Context) {
  const {id,projectId}=await params;
  return hubspotEndpoint(request,"unlink",id,projectId);
}
