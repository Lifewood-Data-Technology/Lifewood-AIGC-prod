import { apiError, authenticatedEmail } from "../../../_auth";
import { consumeRateLimit, PublicError, readBoundedJson } from "../../../../../lib/security-controls";
import { actorFor } from "../../../../../db/hubspot-api-access";
import { changeCompanySetting, listCompanySettings } from "../../../../../db/hubspot-companies";
import { env } from "../../../../../runtime/node-environment";
import { getHubSpotConfig, refreshStoredCompanyClients } from "../../../../../runtime/hubspot-sync";

/** 2026-12-09 plan v3 §2.4: the settings page "HubSpot 公司与客户" (customer managers only). */
const fields=["op","companyId","revision","kind","clientId","companyName"];

export async function GET(request:Request) {
  try {
    const actor=await actorFor(authenticatedEmail(request),"read",undefined,["customers.manage"]);
    return Response.json(await listCompanySettings(actor,{db:env.DB,config:getHubSpotConfig()}),{headers:{"cache-control":"private, no-store"}});
  } catch(error) {
    return apiError(error,"HubSpot company settings are unavailable.");
  }
}

export async function POST(request:Request) {
  try {
    const email=authenticatedEmail(request);
    if(request.headers.get("origin")!==new URL(request.url).origin) throw new PublicError("Same-origin request required.",403);
    if(request.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="application/json") throw new PublicError("JSON metadata required.",415);
    const decoded=await readBoundedJson(request);
    if(!decoded || typeof decoded!=="object" || Array.isArray(decoded) || Object.keys(decoded).some(k=>!fields.includes(k))) throw new PublicError("Invalid company setting.",422,"HUBSPOT_INVALID_FIELD");
    const actor=await actorFor(email,"read",undefined,["customers.manage"]);
    await consumeRateLimit(env.DB,"hubspot.company",email,30,60_000);
    const result=await changeCompanySetting(actor,decoded as Record<string,unknown>,{db:env.DB,config:getHubSpotConfig()});
    // Committed: a failed refresh only delays the change to the next run.
    await refreshStoredCompanyClients().catch(error=>console.warn("HubSpot company settings refresh deferred",{error:String(error)}));
    return Response.json(result,{headers:{"cache-control":"private, no-store"}});
  } catch(error) {
    return apiError(error,"The company setting was not saved.");
  }
}
