import type {RowDataPacket} from "mysql2/promise";
import {authenticatedEmail,apiError} from "../../../_auth";
import {getAccount,mutationAuthority} from "../../../../../db/backend";
import {changeHubSpotPolicy,readHubSpotApproverKeys} from "../../../../../db/hubspot-policy";
import {consumeRateLimit,PublicError,readBoundedJson} from "../../../../../lib/security-controls";
import {getHubSpotConfig} from "../../../../../runtime/hubspot-sync";
import {env} from "../../../../../runtime/node-environment";

export async function POST(request:Request) {
  try {
    const email=authenticatedEmail(request);
    if(request.headers.get("origin")!==new URL(request.url).origin) throw new PublicError("Same-origin request required.",403);
    const actor=await getAccount(email);
    if(actor?.access!=="system") throw new PublicError("System administration permission required.",403);
    if(request.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="application/json") throw new PublicError("JSON metadata required.",415);
    const guard=await mutationAuthority(env.DB,actor,"system.manage");
    await consumeRateLimit(env.DB,"hubspot.connection",email,6,60000);
    const result=await changeHubSpotPolicy(env.DB,getHubSpotConfig(),actor.email,await readBoundedJson(request),readHubSpotApproverKeys(),async c=>{
      const [[ok]]=await c.execute<RowDataPacket[]>("SELECT 1 AS ok WHERE "+guard.sql.replaceAll("WHERE key =","WHERE `key` ="),guard.values);
      if(!ok) throw new PublicError("System administration permission required.",403);
    });
    return Response.json(result,{headers:{"cache-control":"private, no-store"}});
  } catch(error) {return apiError(error,"HubSpot configuration change failed.")}
}
