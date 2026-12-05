import { apiError } from "../../../_auth";
import { env } from "../../../../../runtime/node-environment";
import { verifiedIngress } from "../../../../../runtime/verified-ingress";
import { hubSpotWebhookConfig, verifiedWebhookReceipts } from "../../../../../lib/hubspot-webhook";
import { acknowledgeWebhookReceipts } from "../../../../../db/hubspot-webhook";
import { PublicError } from "../../../../../lib/security-controls";

export async function POST(request: Request) {
  try {
    if (!verifiedIngress.getStore()) throw new PublicError("Verified public ingress is required.",403);
    const config = hubSpotWebhookConfig(process.env);
    const receipts = await verifiedWebhookReceipts(request,config);
    return await acknowledgeWebhookReceipts(env.DB,config,process.env.HUBSPOT_PIPELINE_ID || "2539430644",receipts);
  } catch (error) { return apiError(error,"Ticket webhook failed."); }
}
