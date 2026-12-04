import { AsyncLocalStorage } from "node:async_hooks";

/** Server-only context. The runtime shell and the built route bundle share one store. */
export type AuditRequestContext = { requestId: string; actorEmail: string; ipAddress: string | null; active: boolean; assignment?: {action:"project.schedule"; roles:("editor"|"reviewer")[]; targets:{id:string;revision:number;currentRevision?:number}[]} };
const storeKey = Symbol.for("lifewood.audit-request-context.v1");
const stores = globalThis as typeof globalThis & { [key: symbol]: AsyncLocalStorage<AuditRequestContext> | undefined };
export const auditRequestContext = stores[storeKey] ??= new AsyncLocalStorage<AuditRequestContext>();
export function currentAuditRequestId(): string | null {
  const context = auditRequestContext.getStore();
  return context?.active ? context.requestId : null;
}

/** Only canonical task IDs and integer revisions may cross into request audit details. */
export function captureAssignmentAudit(input: unknown) {
  const context = auditRequestContext.getStore();
  if (!context?.active || !input || typeof input !== "object" || !("action" in input) || input.action !== "project.schedule") return;
  const details: NonNullable<AuditRequestContext["assignment"]> = {action:"project.schedule",roles:[],targets:[]};
  context.assignment = details;
  if (!("payload" in input) || !input.payload || typeof input.payload !== "object") return;
  const payload = input.payload as Record<string,unknown>;
  try {
    const roles: unknown = typeof payload.assignments === "string" ? JSON.parse(payload.assignments) : [payload];
    if (Array.isArray(roles) && roles.length <= 2) {
      for (const row of roles) if ((row?.role === "editor" || row?.role === "reviewer") && !details.roles.includes(row.role)) details.roles.push(row.role);
    }
    const targets: unknown = typeof payload.targets === "string" ? JSON.parse(payload.targets) : [];
    if (Array.isArray(targets) && targets.length <= 20) {
      for (const row of targets) if (typeof row?.id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.id) && Number.isSafeInteger(row.revision))
        details.targets.push({id:row.id,revision:row.revision});
    }
  } catch { /* Invalid inputs retain only the validated fields above. */ }
}
