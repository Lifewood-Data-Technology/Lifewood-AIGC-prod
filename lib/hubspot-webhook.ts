import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { boundedIntegrationBody } from "./integration-body";
import { PublicError } from "./security-controls";

export type WebhookConfig = { portalId: string; appId: string; secret: string; mode: "v3" | "v2" };
export type HubSpotReceipt = { objectId: string; key: string; hash: Buffer };
export const hubSpotWebhookPath = "/api/integrations/hubspot/webhook";
const hex = (value: string) => createHash("sha256").update(value).digest("hex");
const invalid = () => new PublicError("Invalid Ticket event.", 422, "HUBSPOT_INVALID_EVENT");
const auth = () => new PublicError("Webhook authentication failed.", 401, "HUBSPOT_SIGNATURE");

export function hubSpotWebhookConfig(values: NodeJS.ProcessEnv): WebhookConfig {
  const mode = values.HUBSPOT_WEBHOOK_MODE || "v3";
  const { HUBSPOT_WEBHOOK_SECRET: secret, HUBSPOT_APP_ID: appId, HUBSPOT_PORTAL_ID: portalId } = values;
  if (!secret || !appId || !portalId || !/^\d+$/.test(appId) || !/^\d+$/.test(portalId) || !["v3","v2"].includes(mode))
    throw new PublicError("Ticket webhook configuration is unavailable.", 503);
  return { portalId, appId, secret, mode: mode as WebhookConfig["mode"] };
}

export function verifyWebhookBytes(request: Request, body: Uint8Array, config: WebhookConfig, now: number) {
  const {headers, method, url} = request;
  let expected: string, supplied: string | null;
  if (config.mode === "v3") {
    supplied = headers.get("x-hubspot-signature-v3");
    const stamp = headers.get("x-hubspot-request-timestamp");
    if (!stamp || !/^\d{13}$/.test(stamp) || Math.abs(now - Number(stamp)) > 300_000) throw auth();
    const uri = url.replace(/%(?:3A|2F|3F|40|21|24|27|28|29|2A|2C|3B)/gi, code => String.fromCharCode(parseInt(code.slice(1), 16)));
    expected = createHmac("sha256", config.secret).update(method).update(uri).update(body).update(stamp).digest("base64");
  } else {
    if (headers.get("x-hubspot-signature-version") !== "v2" || headers.has("x-hubspot-signature-v3") || headers.has("x-hubspot-request-timestamp")) throw auth();
    supplied = headers.get("x-hubspot-signature");
    expected = createHash("sha256").update(config.secret).update(method).update(url).update(body).digest("hex");
  }
  if (!supplied || Buffer.byteLength(supplied) !== expected.length || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) throw auth();
}

function field(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value)) throw invalid();
  return value;
}
function decimal(value: unknown): string {
  if (typeof value !== "string" || !/^[1-9]\d{0,38}$/.test(value)) throw invalid();
  return value;
}
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([k,v]) => [k,canonicalValue(v)]));
  return value;
}

export async function verifiedWebhookReceipts(request: Request, config: WebhookConfig, now = Date.now()): Promise<HubSpotReceipt[]> {
  if (request.method !== "POST" || !request.url.startsWith("https://") || new URL(request.url).pathname !== hubSpotWebhookPath) throw auth();
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(request.headers.get("content-type") ?? "") || request.headers.has("content-encoding"))
    throw new PublicError("Uncompressed JSON metadata is required.", 415);
  const bytes = await boundedIntegrationBody(request, 1_048_576);
  verifyWebhookBytes(request, bytes, config, now);
  let input: unknown;
  try {
    // Node 24 supplies the source token to JSON revivers. Preserve wire integers
    // exactly, including Ticket IDs outside JavaScript's safe integer range.
    input = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes),
      (key: string, value: unknown, context?: {source?: string}) => typeof value === "number" && /^(?:objectId|portalId|appId|subscriptionId|eventId|workflowId|executionId)$/.test(key) ? context?.source : value);
  } catch { throw invalid(); }
  const events = config.mode === "v2" && !Array.isArray(input) ? [input] : input;
  if (!Array.isArray(events) || !events.length || events.length > 100) throw invalid();
  const receipts: HubSpotReceipt[] = [];
  for (const value of events) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
    const event = value as Record<string, unknown>;
    if (Buffer.byteLength(JSON.stringify(event)) > 65_536) throw invalid();
    if (event.portalId !== config.portalId || event.appId !== config.appId) throw invalid();
    const type = field(event.subscriptionType ?? event.objectType);
    if ((event.objectTypeId !== undefined && event.objectTypeId !== "0-5") ||
        !(type === "ticket" || type.startsWith("ticket.") || (event.objectTypeId === "0-5" && type.startsWith("object.")))) throw invalid();
    const objectId = decimal(event.objectId);
    const subscription = config.mode === "v2" ? event.workflowId : event.subscriptionId;
    const change = config.mode === "v2" ? event.executionId : event.eventId;
    // Without a stable identity periodic discovery is the only source of work.
    if (change == null || subscription == null) continue;
    const key = hex(JSON.stringify([config.mode,config.portalId,config.appId,field(subscription),objectId,type,field(change)]));
    const stable = {...event};
    delete stable.attemptNumber;
    const hash = Buffer.from(hex(JSON.stringify(canonicalValue(stable))), "hex");
    receipts.push({objectId, key, hash});
  }
  return receipts;
}
