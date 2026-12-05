import { createHash } from "node:crypto";
import type { PoolConnection, RowDataPacket } from "mysql2/promise";
import type { MySqlDatabase } from "./mysql/driver";
import { hubspotSql as sql } from "./hubspot-sql";
import type { HubSpotReceipt, WebhookConfig } from "../lib/hubspot-webhook";
import { PublicError } from "../lib/security-controls";

const receiptId = (connection: string, key: string) => createHash("sha256").update(JSON.stringify([connection,key])).digest("hex");
async function record(c: PoolConnection, connectionId: string, receipt: HubSpotReceipt, now: number) {
  const id = receiptId(connectionId, receipt.key);
  try {
    await c.execute(sql.E01, [id,connectionId,receipt.objectId,receipt.key,receipt.hash,now,now]);
  } catch (err) {
    if ((err as {code?:string}).code !== "ER_DUP_ENTRY") throw err;
    const [[previous]] = await c.execute<RowDataPacket[]>(sql.E02,[connectionId,receipt.key]);
    if (!previous) throw err;
    if (receipt.hash.equals(previous.payload_hash)) return;
    await c.execute(sql.E04,["conflict",now,id]);
    // Preserve collision evidence even when the original receipt already finished.
    const conflictKey = receipt.key + "." + receipt.hash.toString("hex");
    const evidenceId = receiptId(connectionId, conflictKey);
    const [[existing]] = await c.execute<RowDataPacket[]>(sql.E02,[connectionId,conflictKey]);
    if (!existing) {
      await c.execute(sql.E01,[evidenceId,connectionId,receipt.objectId,conflictKey,receipt.hash,now,now]);
      await c.execute(sql.E04,["conflict",now,evidenceId]);
    }
  }
}
export async function persistWebhookReceipts(db: MySqlDatabase, config: WebhookConfig, pipeline: string, receipts: HubSpotReceipt[]) {
  await db.transaction(async c => {
    const [[connection]] = await c.execute<RowDataPacket[]>(sql.C01);
    if (!connection || connection.portal_id !== config.portalId || connection.pipeline_id !== pipeline || connection.mode === "off")
      throw new PublicError("Ticket connection unavailable.", 503);
    const [[clock]] = await c.execute<RowDataPacket[]>(sql.K01);
    for (const receipt of receipts) await record(c, connection.id, receipt, Number(clock.now_ms));
  }, 2);
}

export async function acknowledgeWebhookReceipts(db: MySqlDatabase, config: WebhookConfig, pipeline: string, receipts: HubSpotReceipt[]) {
  try {
    await persistWebhookReceipts(db, config, pipeline, receipts);
    return new Response(null, {status:204, headers:{"cache-control":"no-store"}});
  } catch {
    return Response.json({code:"HUBSPOT_RECEIPT_RETRY"}, {
      status:503, headers:{"retry-after":"2","cache-control":"no-store"},
    });
  }
}
